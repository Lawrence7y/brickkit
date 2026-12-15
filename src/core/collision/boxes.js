/**
 * @fileoverview 零件三维包围盒与精确多盒碰撞几何（needsExactBoxCheck / partBoxes / boxesCollide / unionBox）。
 */
import { normalizePose, poseForPart, posePartBoxes, POSES, STANDING_POSE } from '../part-pose.js';
import { PLATE, localToWorld } from '../geom/transforms.js';
import { PHASE26_COLLISION_BOXES } from './phase26-geometry-data.js';

/**
 * 多高度凸点 / 非整数层扣合：顶凸点 ly 可以不是整数（半片内腔凸点，如 28324 座舱槽 ly=0.5），
 * 扣在上面的零件 at[1] 因此是小数。这类「1/4 片粒度的小数层」只在确实扣到非整数高度凸点上时才合法：
 * validate 仍按 SNOT 口径放宽坐标校验，但会在连通图上二次确认，孤立的小数层照旧报 at 错误。
 */
export function quarterInteger(v) { return typeof v === 'number' && Number.isFinite(v) && Math.abs(v * 4 - Math.round(v * 4)) < 1e-9; }
export const isRaisedOffGrid = (p) => (!p.up || p.up === '+y') && Array.isArray(p.at) && quarterInteger(p.at[1]) && !Number.isInteger(p.at[1]);
export const isSnotLike = (p) => (p.up !== undefined && p.up !== '+y') || Boolean(p.mount) || Boolean(p.snot) || Boolean(p.subassembly) || isRaisedOffGrid(p);

/**
 * 斜面件（slope / cslope）的**台阶化**碰撞盒。
 *
 * 旧实现只有两盒：后排 1 格全高 + 前排整段半高，且 cslope 根本没有分支（掉到 else → 整块实心盒）。
 * 两处都不贴合真实几何，方向还相反：
 *   · 45° 斜面（3037/3039）前排**半高**是低估——真实斜面靠后边缘仍是全高，
 *     半高盒会放过一块本该被斜面挡住的板（假阴性）；
 *   · 曲线斜面（cslope：11477/15068/6091）整块实心是**高估**——斜面下方的空间全被判死，
 *     任何贴着斜面摆的装饰件都会误报穿模（假阳性）。
 *
 * 现在的口径（每个台阶取该段**后缘最高点**，保守方向：宁可多报不漏报）：
 *   · 后排 1 格是顶部平台，保持全高 H（斜面的凸点也在这一排，见 localCells）；
 *   · 其余深度按 n 段等分成台阶，第 i 段盒高 = H·(1 − i/n)；
 *   · n ≥ def.h（片数），保证最前一段高度 ≤ 1 片 —— 与实物「斜面尖端只有一个薄唇」一致。
 *   · **同高的顶层台阶合并进平台**：h=3 的 45° 斜面（3037/3039）切 3 段时第 0 段仍是全高 H，
 *     与平台同高，合并后总盒数从 h+1 降到 h —— 既少一次分离轴测试，也让「标准 4×2 斜面」
 *     保持 h 个盒（engine-v2.test.mjs 对 3039 断言 ≤3，这条约束也因此成立）。
 * 台阶数上限 16：再细也只是把斜线逼近得更平，差异已小于碰撞容差（0.04 格 / 0.10 片）。
 */
function pushSlopeStepBoxes(out, { sz, h, hx, hz, H }) {
  const plateau = 1;                       // 顶部平台进深（格）
  const depth = sz - plateau;
  if (!(depth > 0)) { out.push([-hx, hx, 0, H, -hz, hz]); return; }
  const n = Math.max(1, Math.min(16, Math.max(Math.ceil(h), Math.ceil(depth / 0.5))));
  const step = depth / n;
  // 平台与「高度恰好等于 H」的台阶合并成一块，从 z0 一路延伸到该台阶的末端
  let plateauEnd = -hz + plateau;
  let i0 = 0;
  while (i0 < n && Math.abs(H * (1 - i0 / n) - H) <= 1e-9) { plateauEnd += step; i0++; }
  out.push([-hx, hx, 0, H, -hz, plateauEnd]);
  for (let i = i0; i < n; i++) {
    const top = H * (1 - i / n);
    if (top <= 1e-9) continue;
    const z0 = -hz + plateau + i * step;
    out.push([-hx, hx, 0, top, z0, z0 + step]);
  }
}

/**
 * 哪些零件的实体**不能用整格占用表（occ）近似**、必须走 partBoxes 精确多盒检测。
 *
 * 判据是「occ 的口径与真实实体不一致」，不是「零件长什么样」：
 *   · bracket（99780/99781/36840…）：occ 只记 2×1 底座那一层；竖向臂（vH 片高、外挑 0.2 格）
 *     完全不在 occ 里。旧代码又因「没有 boxes 数组」在 3D 检查处被整对跳过 →
 *     竖臂穿砖 100% 漏检。这是本函数要修的第一个真实漏洞。
 *   · arch（3307/3659/6182）：occ 把整个 w×d×h 标成实心，拱洞被填死 →
 *     拱门下放一件整数格零件会误报 overlap。真实几何有洞，必须交给多盒。
 *   · slope / islope / cslope / corner：occ 记满格，实体是斜面 / L 形缺口，
 *     同样两个方向都会错（斜面下方误报、缺口格漏报）。
 *   · hollow / 显式 boxes：本来就是多盒语义。
 * 其余常规砖板：occ 与实体等价，保留旧的快速路径（行为与性能都不变）。
 */
const EXACT_BOX_KINDS = new Set(['bracket', 'arch', 'slope', 'islope', 'cslope', 'corner', 'wedge']);
export function needsExactBoxCheck(def) {
  if (!def) return false;
  // occupies:false remains empty unless this part has an explicit measured collision cover.
  // Still route it through the exact path so a registered cover cannot be hidden by occ.
  if (def.occupies === false) return true;
  if (Array.isArray(def.collisionBoxes) && def.collisionBoxes.length > 0) return true;
  if (def.needsExactBoxCheck === true) return true;
  if (Array.isArray(def.boxes) && def.boxes.length > 0) return true;
  if (def.hollow === true) return true;
  if (EXACT_BOX_KINDS.has(def.kind)) return true;
  if (def.kind === 'snot' && def.recessed) return true;
  return false;
}

function isPhase26CatalogDefinition(partId, def) {
  const expected = PHASE26_COLLISION_BOXES[String(partId)]?.definition;
  if (!expected || !def || typeof def !== 'object') return false;
  return def.name === expected.name
    && def.kind === expected.kind
    && def.category === expected.category
    && def.h === expected.h
    && def.auto === expected.auto
    && def.source === expected.source
    && def.occupies === expected.occupies
    && Array.isArray(def.size) && def.size.length === expected.size.length
    && def.size.every((value, index) => value === expected.size[index])
    && Array.isArray(def.ldrawOrigin) && def.ldrawOrigin.length === expected.ldrawOrigin.length
    && def.ldrawOrigin.every((value, index) => value === expected.ldrawOrigin[index]);
}

/**
 * 计算零件在世界坐标系中的 3D 实体包围盒数组 [{ x0, x1, y0, y1, z0, z1 }]
 * 其中 x0,x1,z0,z1 单位为格 (stud)，y0,y1 单位为片 (plate)。
 * 支持全部 6 向 SNOT 朝向 (up) 与多包围盒零件（L型转角、SNOT 支架）。
 * 目录条目带 boxes（本地坐标多盒分解：[x0,x1,y0,y1,z0,z1]，y 为片）时优先使用——
 * 凹形件（底盘座舱槽 / 轮拱 / 双阶斜坡）用多盒表达「四壁 + 底」，中间空腔留空，内饰件才能放进去；
 * 无 boxes 的旧条目走下方按 kind 分类的原路径（validate 结果不变）。
 */
const _partBoxesCache = new WeakMap();

export function partBoxes(p, def) {
  // Explicit per-definition geometry wins. The generated cover is only for the
  // matching official catalog record, never for a user's custom same-number def.
  const collisionBoxes = Array.isArray(def.collisionBoxes) && def.collisionBoxes.length
    ? def.collisionBoxes
    : null;
  const catalogBoxes = Array.isArray(def.boxes) && def.boxes.length ? def.boxes : null;
  const generatedCover = collisionBoxes || catalogBoxes ? null
    : (isPhase26CatalogDefinition(p?.part, def) ? PHASE26_COLLISION_BOXES[String(p.part)].boxes : null);
  const measuredCover = collisionBoxes || catalogBoxes || generatedCover;
  if (def.occupies === false && !measuredCover) return [];
  if (p && typeof p === 'object') {
    const cached = _partBoxesCache.get(p);
    const pAt = p.at || [0, 0, 0];
    const pRot = p.rot ?? 0;
    const pUp = p.up || '+y';
    const pSnot = p.snot ?? 0;
    const pPose = p.pose;
    if (cached &&
        cached.def === def &&
        cached.at0 === pAt[0] && cached.at1 === pAt[1] && cached.at2 === pAt[2] &&
        cached.rot === pRot && cached.up === pUp && cached.snot === pSnot &&
        cached.pose === pPose) {
      return cached.boxes;
    }
  }
  // 实例级姿态（pose）：站姿恒等；非站姿把目录多盒换成「姿势多盒」——与显示网格
  // （loader 派生 .dat）共用 part-pose.js 的 jointTransform，杜绝「网格坐了、盒还站着」。
  // 一处注入即覆盖本函数所有调用方（builder.js 也从这里 import partBoxes）。
  // 严格前置：任何未知 pose / 用错零件 / 该件缺 def.boxes 都必须抛中文错并被 validate
  // 的 part-schema 接住，绝不静默退站姿（对应「任何 pose 不支持必须 error」）。
  const poseId = normalizePose(p.pose);
  if (poseId !== STANDING_POSE) {
    poseForPart(p.part, poseId);   // 非登记件 / 未知 pose 在此抛错
    const spec = POSES[poseId];
    if (!Number.isFinite(def.ldrawOrigin?.[1])) {
      throw new Error(`零件 ${p.part} 声明 pose="${poseId}" 但目录缺 ldrawOrigin[1]（片），无法把目录盒帧换算到 LDU-L 施加关节变换`);
    }
    if (spec.measuredBoxes) {
      const measured = def.poseBoxes?.[poseId];
      if (!Array.isArray(measured) || !measured.length) throw new Error(`零件 ${p.part} 的 pose="${poseId}" 缺少由同一派生 DAT 测得的 poseBoxes`);
      def = { ...def, boxes: measured };
    } else {
      const expectedRoles = Array.isArray(def.boxRoles) ? def.boxRoles : spec.boxRoles;
      const poseBaseBoxes = collisionBoxes || catalogBoxes || generatedCover;
      if (!Array.isArray(poseBaseBoxes) || poseBaseBoxes.length !== expectedRoles.length) {
        throw new Error(`零件 ${p.part} 声明 pose="${poseId}" 但目录缺少 ${expectedRoles.length} 个 boxes（实际 ${Array.isArray(poseBaseBoxes) ? poseBaseBoxes.length : 0}）；姿势盒必须由真实目录多盒变换得到，不能凭空生成，拒绝为该件按站姿计算碰撞盒`);
      }
      def = { ...def, boxes: posePartBoxes(poseBaseBoxes, poseId, p.part, def.ldrawOrigin[1], def.boxRoles) };
    }
  }
  const [sx, sz] = def.size, hx = sx / 2, hz = sz / 2, H = def.h * PLATE;
  const localBoxes = [];
  // Pose handling above replaces def.boxes with the poseBoxes/posePartBoxes result.
  // Do not reuse the pre-pose source cover here, or collision reverts to standing geometry.
  let custom = poseId === STANDING_POSE
    ? measuredCover
    : (Array.isArray(def.boxes) && def.boxes.length ? def.boxes : null);
  // Pose-specific covers are already in the posed local frame. They overlap
  // existing material without extending its union; append AFTER articulation.
  // Keep original boxes first so legacy collision witness ordering is preserved.
  if (def.collisionCovers !== undefined) {
    if (!def.collisionCovers || typeof def.collisionCovers !== 'object' || Array.isArray(def.collisionCovers)) throw new Error(`零件 ${p.part} 的 collisionCovers 必须按 pose 名登记盒数组`);
    const cover = def.collisionCovers[poseId];
    if (cover !== undefined) {
      if (!custom || !Array.isArray(cover) || cover.some(b => !Array.isArray(b) || b.length !== 6 || !b.every(Number.isFinite) || b[0] >= b[1] || b[2] >= b[3] || b[4] >= b[5])) throw new Error(`零件 ${p.part} 的 collisionCovers.${poseId} 必须为依附真实 boxes 的有限、正尺寸多盒`);
      custom = custom.concat(cover);
    }
  }
  if (custom) {
    for (const b of custom) {
      if (!Array.isArray(b) || b.length !== 6 || !b.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        throw new Error(`零件 ${p.part}（kind=${def.kind}）的 boxes 条目格式错误：需要 [x0,x1,y0,y1,z0,z1] 6 个有限数字`);
      }
      // boxes 的 y 单位为「片」（与 def.h / studCells 的 ly 同一口径），localToWorld 需要格单位 → ×PLATE
      const [x0, x1, y0, y1, z0, z1] = b;
      localBoxes.push([x0, x1, y0 * PLATE, y1 * PLATE, z0, z1]);
    }
  } else if (def.hollow === true) {
    // 底面开口的「空腔壳」：顶板 + 4 周壁，中间留空。
    //
    // 为什么需要它：默认分支给出的是 y=0..H 的**实心**盒，把真实零件底部的空腔
    // 一并填死。于是任何「把零件放进另一件底部空腔」的装配都会被报成穿模——
    // 这类装配在实物上真实存在（倒挂支架让位、斜面互让、以及玩家之间大量使用的
    // 非法连接），实心盒会把它们全部判死。opt-in 保证现有零件结论不变。
    //
    // 口径与 src/viewer/geom.js 的 hollowBrickBody() 一致：
    //   wall   周壁厚（格，默认 0.08，与 geom.js 的 w 同值）
    //   topT   顶板厚（格，默认 min(0.08, H*0.25)，同 geom.js 的 t_top）
    // 壁厚吃掉整个截面时（超薄件）**退回实心**，不生成退化的零厚度壁。
    const wall = Number.isFinite(def.wall) ? def.wall : 0.08;
    const tTop = Number.isFinite(def.topT) ? def.topT : Math.min(0.08, H * 0.25);
    const yCeil = H - tTop;
    if (yCeil <= 0 || wall * 2 >= sx || wall * 2 >= sz) {
      localBoxes.push([-hx, hx, 0, H, -hz, hz]);
    } else {
      localBoxes.push([-hx, hx, yCeil, H, -hz, hz]);                    // 顶板
      localBoxes.push([-hx, hx, 0, yCeil, hz - wall, hz]);              // +z 壁
      localBoxes.push([-hx, hx, 0, yCeil, -hz, -hz + wall]);            // -z 壁
      localBoxes.push([-hx, -hx + wall, 0, yCeil, -hz + wall, hz - wall]); // -x 壁
      localBoxes.push([hx - wall, hx, 0, yCeil, -hz + wall, hz - wall]);   // +x 壁
      //
      // ⚠ 关键：空腔**不是空的**。真实乐高砖底部有抗凸点圆管（2x2 以上）或中心销（1xN），
      // 独立审查（audit/independent-review-r2-20261031/REVIEW.md 漏洞反例 1）证明：
      // 只画「顶板 + 4 周壁」会让一块 1x3 板横穿中央圆管却报 0 碰撞 —— 那是假阴性后门。
      // 所以这里按 src/viewer/geom.js 的 hollowBrickBody 同一套口径把内部结构还原成盒：
      //   rOut=0.3255（圆管外径，格）、中心销 r=0.15、高度到 yCeil。
      // 用「外径当实心方盒」是**保守**近似：真实圆环比它更细，所以只会多报、不会漏报。
      const rOut = 0.3255;
      if (sx >= 2 && sz >= 2) {
        for (let i = 0; i <= sx - 2; i++) {
          for (let k = 0; k <= sz - 2; k++) {
            const cx = i - hx + 1.0;
            const cz = k - hz + 1.0;
            localBoxes.push([cx - rOut, cx + rOut, 0, yCeil, cz - rOut, cz + rOut]);
          }
        }
      } else if (sx === 1 && sz >= 2) {
        for (let k = 0; k <= sz - 2; k++) {
          const cz = k - hz + 1.0;
          localBoxes.push([-0.15, 0.15, 0, yCeil, cz - 0.15, cz + 0.15]);
        }
      } else if (sz === 1 && sx >= 2) {
        for (let i = 0; i <= sx - 2; i++) {
          const cx = i - hx + 1.0;
          localBoxes.push([cx - 0.15, cx + 0.15, 0, yCeil, -0.15, 0.15]);
        }
      }
    }
  } else if (def.kind === 'corner') {
    // L 形转角：缺本地格 (sx-1, 0)，覆盖剩下三格。证据是官方几何的双向首撞高度图
    // （heightMapColumns，生成器产 boxes 用的同一套）：2×2 corner 的 (1,0) 格 top/bottom 均为 null
    // （该格无材料），其余三格有材料。旧实现写 [-hx,hx]×[-hz,0] + [-hx,0]×[0,hz]，
    // 覆盖 (0,0)(1,0)(0,1) 而漏掉 (1,1)——正好把空腔格当实体、把实心格当空腔，结论与真实几何相反。
    localBoxes.push([-hx, 0, 0, H, -hz, hz], [0, hx, 0, H, 0, hz]);
  } else if (def.kind === 'bracket') {
    // P0-b 守卫：ext 支架必须带实测 vH/dir（缺字段时 NaN 经 r6 静默归 0 → 竖板零高度盒 → 穿模假阴性）
    if (typeof def.vH !== 'number' || !Number.isFinite(def.vH) || (def.dir !== 'up' && def.dir !== 'down')) {
      throw new Error(`零件 ${p.part}（bracket）目录条目缺 vH/dir（支架臂高与朝向须由官方 .dat 实测补齐），拒绝生成包围盒`);
    }
    localBoxes.push([-hx, hx, 0, H, -hz, hz]);
    const y0 = def.dir === 'down' ? (1.5 - def.vH) * PLATE : 0;
    const y1 = def.dir === 'down' ? PLATE : def.vH * PLATE;
    localBoxes.push([-hx, hx, y0, y1, hz, hz + 0.2]);
  } else if (def.kind === 'pinplate') {
    localBoxes.push([-hx, hx, 0, H, -hz, hz]);
  } else if (def.kind === 'bar') {
    localBoxes.push([-0.2, 0.2, 0, H, -0.2, 0.2]);
  } else if (def.kind === 'arch' && sx >= 3) {
    // 拱洞：两侧 1 格拱脚 + 顶部横梁。横梁下缘：
    //   h ≥ 6 的拱（3307 / 6182）取 2/3 高（与官方 .dat 实测的 y=4..6 片一致，6182 略保守），
    //   矮拱（3659，h=3）只留 1 片横梁。
    // 保守方向：开口永远不大于真实开口 → 只可能多报、不可能漏报。
    const archH = (def.h >= 6 ? H * (2 / 3) : 1 * PLATE);
    localBoxes.push([-hx, -hx + 1, 0, H, -hz, hz], [hx - 1, hx, 0, H, -hz, hz], [-hx + 1, hx - 1, archH, H, -hz, hz]);
  } else if (def.kind === 'slope' && sz >= 2) {
    // 斜面：后排 1 格顶部平台 + 沿斜面方向逐格台阶（旧实现只有一个半高盒，见 pushSlopeStepBoxes 注释）
    pushSlopeStepBoxes(localBoxes, { sz, h: def.h, hx, hz, H });
  } else if (def.kind === 'cslope' && sz >= 2) {
    // 曲线斜面（11477 / 15068 / 6091…）：旧实现没有分支 → 整块 w×d×h 实心盒，
    // 把斜面下方的真实空腔填死。改走与 slope 同一套台阶化（曲线用折线逼近）。
    pushSlopeStepBoxes(localBoxes, { sz, h: def.h, hx, hz, H });
  } else if (def.kind === 'islope' && sz >= 2) {
    // 倒斜面：底部前段 1 片高的凹口 + 上方全高（底面斜切，不是顶面斜切），保持原口径
    localBoxes.push([-hx, hx, 0, H, -hz, -hz + 1], [-hx, hx, 1 * PLATE, H, -hz + 1, hz]);
  } else if (def.kind === 'snot' && def.recessed) {
    localBoxes.push([-hx, hx, 0, H, -hz, hz - 0.2]);
  } else if (def.kind === 'wedge') {
    const occupied = new Set();
    if (Array.isArray(def.antistudCells) && def.antistudCells.length) {
      for (const item of def.antistudCells) if (Array.isArray(item)) occupied.add(`${item[0]},${item[1]}`);
    }
    if (Array.isArray(def.studCells) && def.studCells.length) {
      for (const item of def.studCells) if (Array.isArray(item)) occupied.add(`${item[0]},${item[1]}`);
    }
    if (occupied.size === 0) {
      if (def.side === 'L') {
        for (let i = 0; i < sx; i++) for (let k = 0; k < sz; k++) {
          if (i === 0 || k === 0) occupied.add(`${i},${k}`);
        }
      } else if (def.side === 'R') {
        for (let i = 0; i < sx; i++) for (let k = 0; k < sz; k++) {
          if (i === sx - 1 || k === 0) occupied.add(`${i},${k}`);
        }
      }
    }
    const hasExplicitCells = (Array.isArray(def.antistudCells) && def.antistudCells.length > 0) ||
      (Array.isArray(def.studCells) && def.studCells.length > 0);
    if (!hasExplicitCells && sx === 2 && sz >= 2 && (def.side === 'L' || def.side === 'R')) {
      // Stepped wedge contour: full spine column + tapered diagonal steps from wide k=0 to narrow k=sz-1
      if (def.side === 'L') {
        localBoxes.push([-hx, 0, 0, H, -hz, hz]);
        for (let k = 0; k < sz - 1; k++) {
          const wStep = Math.max(0.25, 1 - k / (sz - 1));
          localBoxes.push([0, wStep, 0, H, k - hz, k + 1 - hz]);
        }
      } else {
        localBoxes.push([0, hx, 0, H, -hz, hz]);
        for (let k = 0; k < sz - 1; k++) {
          const wStep = Math.max(0.25, 1 - k / (sz - 1));
          localBoxes.push([-wStep, 0, 0, H, k - hz, k + 1 - hz]);
        }
      }
    } else if (occupied.size > 0) {
      for (let i = 0; i < sx; i++) {
        let kStart = null;
        for (let k = 0; k < sz; k++) {
          if (occupied.has(`${i},${k}`)) {
            if (kStart === null) kStart = k;
          } else if (kStart !== null) {
            localBoxes.push([i - hx, i + 1 - hx, 0, H, kStart - hz, k - hz]);
            kStart = null;
          }
        }
        if (kStart !== null) {
          localBoxes.push([i - hx, i + 1 - hx, 0, H, kStart - hz, sz - hz]);
        }
      }
    } else {
      localBoxes.push([-hx, hx, 0, H, -hz, hz]);
    }
  } else {
    localBoxes.push([-hx, hx, 0, H, -hz, hz]);
  }
  let ux0 = Infinity, ux1 = -Infinity, uy0 = Infinity, uy1 = -Infinity, uz0 = Infinity, uz1 = -Infinity;
  const resBoxes = localBoxes.map(([lx0, lx1, ly0, ly1, lz0, lz1]) => {
    const a = localToWorld(p, def, lx0, ly0, lz0);
    const b = localToWorld(p, def, lx1, ly1, lz1);
    const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]);
    const y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
    const z0 = Math.min(a[2], b[2]), z1 = Math.max(a[2], b[2]);
    if (x0 < ux0) ux0 = x0; if (x1 > ux1) ux1 = x1;
    if (y0 < uy0) uy0 = y0; if (y1 > uy1) uy1 = y1;
    if (z0 < uz0) uz0 = z0; if (z1 > uz1) uz1 = z1;
    return { x0, x1, y0, y1, z0, z1 };
  });
  if (resBoxes.length) {
    _boundsMap.set(resBoxes, { x0: ux0, x1: ux1, y0: uy0, y1: uy1, z0: uz0, z1: uz1 });
  }
  if (p && typeof p === 'object') {
    const pAt = p.at || [0, 0, 0];
    _partBoxesCache.set(p, {
      def,
      at0: pAt[0], at1: pAt[1], at2: pAt[2],
      rot: p.rot ?? 0, up: p.up || '+y', snot: p.snot ?? 0, pose: p.pose,
      boxes: resBoxes,
    });
  }
  return resBoxes;
}

/** 判断两个零件的 3D 实体包围盒是否发生穿模重叠（容差：水平 0.04 格，竖直 0.10 片） */
export function boxesCollide(boxesA, boxesB) {
  if (!boxesA.length || !boxesB.length) return null;
  if (boxesA.length * boxesB.length > 64) {
    const bA = unionBox(boxesA);
    const bB = unionBox(boxesB);
    if (Math.min(bA.x1, bB.x1) - Math.max(bA.x0, bB.x0) <= 0.04
      || Math.min(bA.y1, bB.y1) - Math.max(bA.y0, bB.y0) <= 0.10
      || Math.min(bA.z1, bB.z1) - Math.max(bA.z0, bB.z0) <= 0.04) return null;
    boxesA = boxesA.filter((a) => Math.min(a.x1, bB.x1) - Math.max(a.x0, bB.x0) > 0.04
      && Math.min(a.y1, bB.y1) - Math.max(a.y0, bB.y0) > 0.10
      && Math.min(a.z1, bB.z1) - Math.max(a.z0, bB.z0) > 0.04);
    if (!boxesA.length) return null;
    const fA = unionBox(boxesA);
    boxesB = boxesB.filter((b) => Math.min(fA.x1, b.x1) - Math.max(fA.x0, b.x0) > 0.04
      && Math.min(fA.y1, b.y1) - Math.max(fA.y0, b.y0) > 0.10
      && Math.min(fA.z1, b.z1) - Math.max(fA.z0, b.z0) > 0.04);
    if (!boxesB.length) return null;
  }
  for (const a of boxesA) for (const b of boxesB) {
    const dx = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
    const dy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    const dz = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
    if (dx > 0.04 && dy > 0.10 && dz > 0.04) {
      return [
        Math.floor((Math.max(a.x0, b.x0) + Math.min(a.x1, b.x1)) / 2),
        Math.floor((Math.max(a.y0, b.y0) + Math.min(a.y1, b.y1)) / 2),
        Math.floor((Math.max(a.z0, b.z0) + Math.min(a.z1, b.z1)) / 2),
      ];
    }
  }
  return null;
}
const _boundsMap = new WeakMap();

/** 世界 AABB（可多盒）→ 并集 AABB；无盒返回 null */
export function unionBox(boxes) {
  if (!Array.isArray(boxes) || !boxes.length) return null;
  const cached = _boundsMap.get(boxes);
  if (cached) return cached;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const b of boxes) {
    if (b.x0 < x0) x0 = b.x0; if (b.x1 > x1) x1 = b.x1;
    if (b.y0 < y0) y0 = b.y0; if (b.y1 > y1) y1 = b.y1;
    if (b.z0 < z0) z0 = b.z0; if (b.z1 > z1) z1 = b.z1;
  }
  const u = { x0, x1, y0, y1, z0, z1 };
  _boundsMap.set(boxes, u);
  return u;
}
