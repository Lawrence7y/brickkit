/**
 * @fileoverview 装配物理审计（凸点侵占、销孔轴干涉、压合插装阻塞、分步悬臂未压住）。
 */
import { auditAssemblyAccess } from '../assembly-access.js';
import { PLATE } from '../geom/transforms.js';
import { boxesCollide, unionBox } from '../collision/boxes.js';
import { _sub3, _metric3, _rotMat, _obbHit, _obbOfBox, rotateAboutPivot } from '../collision/sweep.js';
import { transformBoxesToObbs, transformConnectors } from '../geom/angled-subassembly.js';
import { connectorPairMatches, barClipMatches, lockingClutchStats, partsConnected } from '../connectors/matching.js';

/**
 * 把一批世界盒按「绕 pivot/axis 转 deg 度」搬到另一个姿态，返回米制 OBB 数组。
 * 同时支持 mechanisms[].restAngle（type === 'hinge'）与 subassemblies[].restAngle（type === 'subassembly'）。
 * restAngle 相关检查（静态穿模 + 静态扣合）必须共用**同一个**变换：
 * 一边用旋转后的盒、另一边用未旋转的连接器位置，就等于在两个不同坐标系里各判一次，
 * 结论必然互相矛盾（「盒子撞了但连接器没对上」或反过来）。
 */
export function _restObbs(boxes, m) {
  return transformBoxesToObbs(boxes, m);
}

/**
 * 把一组连接器按 restAngle 搬到静态姿态。**只搬 pos，不搬 dir/axis**：
 * restAngle 是绕单轴的静态开合/斜装角，扣合判据本体（dir 相等、轴向相等、位置容差）
 * 本来就是为装配态定义的，装配态与静态角之间只差位置。
 * 这条边界写在这里，而不是散在调用点。
 */
export function _restConnectors(conn, m) {
  return transformConnectors(conn, m);
}

/** 两个 OBB 数组任意一对相交即返回 true */
function _anyObbHit(oa, ob) {
  for (const a of oa) for (const b of ob) if (_obbHit(a, b)) return true;
  return false;
}

/**
 * `stud-intrusion`：A 的实心底面/侧面**穿过 B 的凸点实体包络**，而两件之间没有任何合法扣合。
 *
 * 为什么需要它：`overlap` 用的是零件的整体包围盒，而凸点（Ø0.56 格、高 0.45 片）在包围盒之外。
 * 一块本该扣在凸点上的板若横向错半格，盒与盒之间只剩 0.1 格的面接触、判不出穿模，
 * 但它的实心底面正好把整颗凸点**吞进去**——实物上会被这 1.6mm 顶住装不平。
 * 这是「照片上看不出、拿在手里装不上」的典型来源。
 *
 * 判据（凸点包络 = 半径 0.28 格、高 0.45 片的圆柱）：
 *   · **凸点轴线落在 A 的实体内**（垂直轴向的两维都要在 A 的盒子内部，留 0.02 格余量）——
 *     落在边缘或外侧的凸点只是被零件挡住半圈，那是装配贴合，不是「被吞进去」；
 *   · 沿凸点轴向与 A 的实体重叠 ≥ 0.02 格；
 *   · 该凸点**没有**被 A 的底孔接住（有受体就是这个凸点本来要插进去的那个孔）；
 *   · **A 与 B 之间整体没有任何合法扣合**（partsConnected 为假）。
 *
 * 后两条是「零误报」的关键，而不是可有可无的收敛：
 *   · 凸点已被受体接住 → 本来就是它的孔；
 *   · A 与 B 若已真实扣合，中间那些错位的凸点属于**目录碰撞代理精度**问题
 *     （凸点位置是实测的、底孔是整格推算的），不是装配错误。trex 的三爪牙板 27261
 *     与 3020 已由 k=1 行正常扣合，k=0 行下方那几颗报出来只会制造噪声。
 *   · 轴线必须**严格落在** A 的实体内部：恰好压在零件边缘的凸点（cotttage/mecha 里
 *     竖立夹板的下沿正好贴着砖顶凸点圆周边缘）在实物上只是贴边，不该判穿模。
 */
const STUD_RADIUS = 0.28;      // 格
const STUD_HEIGHT = 0.45;      // 片
const STUD_AXIAL_MIN = 0.02;   // 格：沿轴重叠下限（仅擦碰不计）
const STUD_INSIDE_MARGIN = 0.02; // 格：轴线必须比 A 的实体边界再缩进这么多

export function studIntrusionFindings({ entries, connMap }) {
  const out = [];
  const n = entries.length;
  if (n < 2) return out;
  const boxOf = new Map(entries.map((e) => [e.id, e.boxes]));
  const uBoxes = new Array(n);
  const CELL = 2;
  const MAX_CELLS = 64;
  const grid = new Map();
  const oversized = [];
  for (let i = 0; i < n; i++) {
    const u = unionBox(entries[i].boxes);
    if (!u) continue;
    const m = [u.x0, u.y0 * PLATE, u.z0, u.x1, u.y1 * PLATE, u.z1];
    uBoxes[i] = m;
    const ix0 = Math.floor(m[0] / CELL), ix1 = Math.floor(m[3] / CELL);
    const iy0 = Math.floor(m[1] / CELL), iy1 = Math.floor(m[4] / CELL);
    const iz0 = Math.floor(m[2] / CELL), iz1 = Math.floor(m[5] / CELL);
    const count = (ix1 - ix0 + 1) * (iy1 - iy0 + 1) * (iz1 - iz0 + 1);
    if (count > MAX_CELLS || !Number.isFinite(count)) {
      oversized.push(i);
      continue;
    }
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        for (let iz = iz0; iz <= iz1; iz++) {
          const key = `${ix},${iy},${iz}`;
          let bucket = grid.get(key);
          if (!bucket) { bucket = []; grid.set(key, bucket); }
          bucket.push(i);
        }
      }
    }
  }

  const axisIdx = { x: 0, y: 1, z: 2 };
  const reported = new Set();
  const candStamp = new Int32Array(n);
  let stamp = 0;
  const cands = [];

  for (let ib = 0; ib < n; ib++) {
    const b = entries[ib];
    const conn = connMap.get(b.id);
    if (!conn) continue;
    const own = uBoxes[ib];
    for (const s of conn.studs || []) {
      if (s.kind !== 'top' && s.kind !== 'side') continue;
      const ai = axisIdx[(s.dir || '+y').slice(1)];
      if (ai === undefined) continue;
      const sign = (s.dir || '+y')[0] === '-' ? -1 : 1;
      // 凸点必须真的长在 B 的实体范围内（实测连接器偶有坐标偏差较大的合成项）
      if (own && (s.pos[0] < own[0] - 0.5 || s.pos[0] > own[3] + 0.5 || s.pos[2] < own[2] - 0.5 || s.pos[2] > own[5] + 0.5)) continue;
      // 统一到米制格（y 的「片」→「格」）：沿轴区间 [a0, a1]
      const p = [s.pos[0], s.pos[1] * PLATE, s.pos[2]];
      const len = STUD_HEIGHT * PLATE;
      const a0 = sign > 0 ? p[ai] : p[ai] - len;
      const a1 = sign > 0 ? p[ai] + len : p[ai];

      stamp++;
      cands.length = 0;
      const qx0 = Math.floor((ai === 0 ? a0 : p[0]) / CELL);
      const qx1 = Math.floor((ai === 0 ? a1 : p[0]) / CELL);
      const qy0 = Math.floor((ai === 1 ? a0 : p[1]) / CELL);
      const qy1 = Math.floor((ai === 1 ? a1 : p[1]) / CELL);
      const qz0 = Math.floor((ai === 2 ? a0 : p[2]) / CELL);
      const qz1 = Math.floor((ai === 2 ? a1 : p[2]) / CELL);
      for (let ix = qx0; ix <= qx1; ix++) {
        for (let iy = qy0; iy <= qy1; iy++) {
          for (let iz = qz0; iz <= qz1; iz++) {
            const bucket = grid.get(`${ix},${iy},${iz}`);
            if (!bucket) continue;
            for (let k = 0; k < bucket.length; k++) {
              const ia = bucket[k];
              if (ia !== ib && candStamp[ia] !== stamp) { candStamp[ia] = stamp; cands.push(ia); }
            }
          }
        }
      }
      for (let k = 0; k < oversized.length; k++) {
        const ia = oversized[k];
        if (ia !== ib && candStamp[ia] !== stamp) { candStamp[ia] = stamp; cands.push(ia); }
      }

      for (let ci = 0; ci < cands.length; ci++) {
        const ia = cands[ci];
        const a = entries[ia];
        const ua = uBoxes[ia];
        if (!ua) continue;
        if (Math.min(a1, ua[ai + 3]) - Math.max(a0, ua[ai]) <= STUD_AXIAL_MIN) continue;
        let inUnion = true;
        for (const k of [0, 1, 2]) {
          if (k === ai) continue;
          if (!(p[k] > ua[k] + STUD_INSIDE_MARGIN && p[k] < ua[k + 3] - STUD_INSIDE_MARGIN)) { inUnion = false; break; }
        }
        if (!inUnion) continue;

        const key = `${a.id}|${b.id}`;
        if (reported.has(key)) continue;

        // 先检测 A 的某个子盒是否真的吞入凸点轴线；未命中则无需遍历连接器受体
        let hitOv = 0;
        for (const box of boxOf.get(a.id) || []) {
          const lo3 = [box.x0, box.y0 * PLATE, box.z0];
          const hi3 = [box.x1, box.y1 * PLATE, box.z1];
          const ov = Math.min(a1, hi3[ai]) - Math.max(a0, lo3[ai]);
          if (ov <= STUD_AXIAL_MIN) continue;
          let buried = true;
          for (const k of [0, 1, 2]) {
            if (k === ai) continue;
            if (!(p[k] > lo3[k] + STUD_INSIDE_MARGIN && p[k] < hi3[k] - STUD_INSIDE_MARGIN)) { buried = false; break; }
          }
          if (buried) { hitOv = ov; break; }
        }
        if (hitOv <= 0) continue;

        const ca = connMap.get(a.id);
        if (!ca) continue;
        // ① 该凸点已被 A 的底孔接住 → 这是它该插的孔
        let accepted = false;
        for (const r of ca.receptors) {
          if ((r.kind === 'antistud' || (r.kind === 'minifig' && r.role === 'socket')) && connectorPairMatches(s, r)) {
            accepted = true;
            break;
          }
        }
        if (accepted) continue;
        // 若 A 依赖近似代理盒（无显式 boxes 的曲坡/拱/楔形砖，或 needsManualBoxes / assumed 底孔），
        // 当 A 与 B 之间存在其他合法扣合时，避免近似包围盒把相邻/未建模底孔凸点误判为穿模；
        // 具备精确 boxes 的标准件/多盒件仍逐凸点严格审计。
        const approxIntruder = Boolean(
          a.def && (
            a.def.needsManualBoxes
            || a.def.antistudSource === 'assumed'
            || a.def.kind === 'other'
            || (!Array.isArray(a.def.boxes) && ['cslope', 'slope', 'arch', 'ridge', 'wedge'].includes(a.def.kind))
          ),
        );
        if (approxIntruder) {
          let pairConnected = false;
          for (const as of ca.studs) {
            for (const br of conn.receptors) {
              if (connectorPairMatches(as, br)) { pairConnected = true; break; }
            }
            if (pairConnected) break;
          }
          if (!pairConnected) {
            for (const bs of conn.studs) {
              for (const ar of ca.receptors) {
                if (connectorPairMatches(bs, ar)) { pairConnected = true; break; }
              }
              if (pairConnected) break;
            }
          }
          if (pairConnected) continue;
        }
        reported.add(key);
        out.push({
          studOwner: b.id, intruder: a.id,
          stud: { index: s.index, kind: s.kind, dir: s.dir, pos: s.pos },
          // 沿轴被压入的深度（换算成片，与「凸点高 0.45 片」同单位，便于判断严重程度）
          axisOverlapPlates: Math.round((hitOv / PLATE) * 1000) / 1000,
          penetration: STUD_RADIUS,
        });
      }
    }
  }
  return out;
}

/**
 * 机械轴/插销净空干涉扫描（pin/axle/bar shaft interference）。
 *
 * 物理口径：
 *   机械连接件（pin、axle、bar）沿其轴向具有一定实体跨度（span / 销身长）。
 *   若某无关零件 C（既非连接发起方也非目标方）的实体包围盒横截在其轴线路径上，
 *   且 C 在该干涉位置并没有提供同轴受体（hole/axle/clip）容纳该轴段，
 *   则该插销/连杆在物理实物上无法穿透实体壁装配，检出 pin-blocked。
 */
export function mechanicalShaftInterferenceFindings({ entries, connMap, boxesMap }) {
  const out = [];
  const axisIdx = { x: 0, y: 1, z: 2 };
  const reported = new Set();
  const MARGIN = 0.02;

  for (const b of entries) {
    const connB = connMap.get(b.id);
    if (!connB) continue;
    for (const s of connB.studs || []) {
      if (s.kind !== 'pin' && s.kind !== 'bar') continue;
      if (!s.axis) continue;
      const ai = axisIdx[s.axis];
      if (ai === undefined) continue;
      // 沿轴跨度半长（格）：bar 有 span，pin 默认 0.5 格（1 格长销）
      const half = typeof s.span === 'number' && s.span > 0 ? s.span : (s.kind === 'pin' ? 0.5 : 0.4);
      const p = [s.pos[0], s.pos[1] * PLATE, s.pos[2]];
      const s0 = p[ai] - (ai === 1 ? half * PLATE : half);
      const s1 = p[ai] + (ai === 1 ? half * PLATE : half);

      for (const a of entries) {
        if (a.id === b.id) continue;
        const ca = connMap.get(a.id);
        const aBoxes = boxesMap ? (boxesMap.get(a.id) || []) : (a.boxes || []);
        if (!aBoxes.length) continue;

        // 若 A 是合法接住该销/杆的母件，检查 A 是否提供对应同轴受体
        let acceptsShaft = false;
        if (ca) {
          for (const r of ca.receptors || []) {
            if (s.kind === 'bar' && r.kind === 'clip' && barClipMatches(s, r)) { acceptsShaft = true; break; }
            if (s.kind === 'pin' && (r.kind === 'hole' || r.kind === 'axle') && connectorPairMatches(s, r)) { acceptsShaft = true; break; }
          }
        }
        if (acceptsShaft) continue;

        // 检查 A 的实体盒是否穿透该销/杆轴线
        for (const box of aBoxes) {
          const lo3 = [box.x0, box.y0 * PLATE, box.z0];
          const hi3 = [box.x1, box.y1 * PLATE, box.z1];
          const ov = Math.min(s1, hi3[ai]) - Math.max(s0, lo3[ai]);
          if (ov <= 0.05) continue;
          let inside = true;
          for (const k of [0, 1, 2]) {
            if (k === ai) continue;
            if (!(p[k] > lo3[k] + MARGIN && p[k] < hi3[k] - MARGIN)) { inside = false; break; }
          }
          if (!inside) continue;
          const key = `${b.id}|${a.id}|${s.index}`;
          if (reported.has(key)) continue;
          reported.add(key);
          out.push({
            code: 'pin-blocked',
            pinOwner: b.id,
            blocker: a.id,
            connector: { index: s.index, kind: s.kind, axis: s.axis, pos: s.pos },
            axisOverlap: Math.round((ov / (ai === 1 ? PLATE : 1)) * 1000) / 1000,
          });
          break;
        }
      }
    }
  }
  return out;
}

/**
 * ───────────────── 逐步骤装配动力学校验（assembly audit，opt-in）─────────────────
 *
 * `validate` 回答的是「最终态拼得对不对」；本审计回答「图纸里的装配顺序能不能真装出来」。
 * 最终态完美的模型，按图纸顺序也可能装不上——两种典型形态：
 *
 *   ① `insertion-blocked`：本步要放的零件 p 上下两端同时扣进**已经装好**的母体。
 *      实物上 p 只能从侧面横着塞进去；若上下母体属于同一刚体、中间那道缝又刚好是 p 的净尺寸，
 *      横向也塞不进去 → 必须先把顺序改成「先装 p，再扣其中一个母体」。
 *      单侧扣合的件可以竖直压入：从最终位 `at + [0, 1, 0]` 沿 `-y` 下压 1 片到位的**退刀包络**
 *      要逐个与已装静态件做 `boxesCollide`，只要有一处穿透就说明下压路上有东西挡着。
 *
 *   ② `step-cantilever`：零件在最终态被上层压缝锁死，但在它刚落上的第 s 步还是个
 *      ≥3 格长、只压 1 颗凸点的悬臂，要等到 `step ≥ s + 2` 才被锁死。手册翻到第 s 页时
 *      它自己会掉下来，读者无法继续往下装。
 *
 * 两条检查**默认关闭**（`opts.assemblyAudit === true`），理由与 seamAudit 完全一致：
 * test/core.test.mjs 有两处对既有模型 warnings 的**精确**断言（194 行 `deepEqual(warnings, [])`、
 * 746 行 cottage 的 warnings 恰好一条 `collision-incomplete`），默认开启会让它们因新 code 失败。
 *
 * 判据全部复用 validate 已经算好的东西（`boxesMap` / `connMap` / `supportAdj`），不另写一套碰撞判断：
 *   · 扣合 = `connectorPairMatches`（唯一实现），凸点扣合数 = 与 studPairCount 同口径；
 *   · 穿透 = `boxesCollide`（唯一的实体盒判据）；
 *   · 刚体连通 = `supportAdj`（与 floating / 连通分量统计同一张图）。
 */

/** 悬臂长度阈值（格）：< 3 格视为竖直叠柱，重力沿凸点轴，不需要抗弯 */
const STEP_CANTILEVER_SPAN = 3;
/** 悬臂锁死期限（步）：到 `s + 2` 还没被压住才算「图纸中段会掉」 */
const STEP_CANTILEVER_DEADLINE = 2;

/** 零件 p 在世界系「顶面朝上的凸点」与「底面朝下的底孔」——插入判据只看 +y/-y 这两端。 */
function _verticalEnds(conn) {
  const up = [], down = [];
  for (const s of conn?.studs || []) if ((s.kind === 'top' || s.kind === 'side') && s.dir === '+y') up.push(s);
  for (const r of conn?.receptors || []) if (r.kind === 'antistud' && r.dir === '+y') down.push(r);
  return { up, down };
}

/** 两件之间有几处真实「平动锁死」扣合（与 validate 的 studPairCount 同口径，委托唯一实现） */
function _studPairs(ca, cb) {
  return lockingClutchStats(ca, cb).lockingClutches;
}

/**
 * `insertion-blocked`：第 s 步的新件在**已装件**之间找不到任何合法的进入方向。
 *
 * 物理事实（不是启发式）：凸点↔底孔的扣合只能沿**凸点轴向**完成——竖着的凸点必须竖直压入，
 * 横着滑进去会把凸点剪断。所以一件零件的可用进入方向由它自己的接口决定：
 *   · 与已装件之间存在**竖直**（±y 轴向）凸点扣合 → 只能竖直进入（升 / 降）；
 *   · 其余接口（侧凸点、夹口、销、轴）→ 允许横向进入。
 * 每个允许的方向都试一遍「整体平移 1 个单位（格 / 片）后的实体是否撞上已装件」：
 * 有一个方向畅通就算能装（`boxesCollide` 要求三轴都正重叠，所以「旁边竖着柱子」不算堵）；
 * 全部畅通方向都被堵死，就是这条装配顺序装不出来。
 *
 * 为什么不用「上下都被扣住」当唯一判据：那样只能抓「夹在两块之间」的形态，
 * 而真正装不进去的常见形态恰恰是「正上方被后装的件封住、侧面又没有接口可用」
 * （灯笼 v10 的 p041：上方是 step 15 已装好的顶盖十字，下方是 p040，四个侧面全空但都用不上）。
 *
 * 判据全部复用 validate 的计算：扣合 = `connectorPairMatches`（唯一实现），
 * 穿透 = `boxesCollide`（唯一的实体盒判据），不做任何自定义碰撞逻辑。
 */
export function insertionBlockedFindings({ good, boxesMap, connMap, defOf, verifiedAccess = new Set(), benchPlan }) {
  const out = [];
  const steps = [...new Set(good.map(({ p }) => p.step))].sort((a, b) => a - b);
  const NUDGE = 1;               // 试探位移：水平 1 格 / 竖直 1 片（足够脱开凸点、又不越过相邻件）
  const shift = (boxes, dx, dy, dz) => boxes.map((b) => ({ x0: b.x0 + dx, x1: b.x1 + dx, y0: b.y0 + dy, y1: b.y1 + dy, z0: b.z0 + dz, z1: b.z1 + dz }));
  const DIRS = [
    { name: '从上方压入', d: [0, NUDGE, 0], vertical: true },
    { name: '从下方顶入', d: [0, -NUDGE, 0], vertical: true },
    { name: '+x 侧滑入', d: [NUDGE, 0, 0], vertical: false },
    { name: '-x 侧滑入', d: [-NUDGE, 0, 0], vertical: false },
    { name: '+z 侧滑入', d: [0, 0, NUDGE], vertical: false },
    { name: '-z 侧滑入', d: [0, 0, -NUDGE], vertical: false },
  ];
  // 空间预筛：只有与「本步零件实体 / 六个试探位」在包围盒上相接的已装件才可能参与判定。
  // 不引入新的碰撞语义——真正的判定仍是 boxesCollide，这里只是省掉明显无关的配对。
  const reach = (boxes) => {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const b of boxes) {
      x0 = Math.min(x0, b.x0); x1 = Math.max(x1, b.x1);
      y0 = Math.min(y0, b.y0); y1 = Math.max(y1, b.y1);
      z0 = Math.min(z0, b.z0); z1 = Math.max(z1, b.z1);
    }
    return { x0: x0 - 1, x1: x1 + 1, y0: y0 - 1, y1: y1 + 1, z0: z0 - 1, z1: z1 + 1 };
  };
  const nearReach = (a, b) => a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0 && a.z0 <= b.z1 && a.z1 >= b.z0;

  for (const s of steps) {
    const newly = good.filter(({ p }) => p.step === s);
    if (!newly.length || s === steps[0]) continue;       // 第 1 步是底座：没有「已装件」可言
    const prevAll = good.filter(({ p }) => p.step < s);
    if (!prevAll.length) continue;
    const prevReach = new Map(prevAll.map(({ p }) => [p.id, reach(boxesMap.get(p.id) || [])]));
    for (const { p } of newly) {
      // Only an independently recomputed, complete removal/insertion/restore
      // sweep can replace the ordinary local insertion test.
      if (verifiedAccess.has(`${s}|${p.id}`)) continue;
      const cp = connMap.get(p.id);
      if (!cp) continue;
      const own = boxesMap.get(p.id) || [];
      if (!own.length) continue;
      const area = reach(own);
      const bench = benchPlan?.partSub.get(p.id);
      const installed = prevAll.filter(({ p: q }) => {
        if (benchPlan) {
          const other = benchPlan.partSub.get(q.id);
          if (bench ? other !== bench : other && benchPlan.subs.get(other).attachStep > s) return false;
        }
        return nearReach(area, prevReach.get(q.id));
      });
      if (!installed.length) continue;
      // 与已装件之间是否存在**竖直**凸点扣合（决定能否横向进入）
      const { up, down } = _verticalEnds(cp);
      let needsVertical = false;
      const linked = [];
      for (const { p: q } of installed) {
        const cq = connMap.get(q.id);
        if (!cq) continue;
        const above = up.length && up.some((st) => cq.receptors.some((r) => r.kind === 'antistud' && connectorPairMatches(st, r)));
        const below = down.length && down.some((r) => cq.studs.some((st) => (st.kind === 'top' || st.kind === 'side') && connectorPairMatches(st, r)));
        if (above || below) { needsVertical = true; linked.push({ id: q.id, above, below }); }
        else if (partsConnected(p, defOf(p), q, defOf(q), cp, cq)) linked.push({ id: q.id, above: false, below: false });
      }
      if (!linked.length) continue;                      // 本步与该子图没有任何扣合：无从判断
      // 逐个允许方向试平移 1 个单位：畅通即可装
      let bestBlocker = null, anyFree = false;
      for (const dir of DIRS) {
        if (dir.vertical === false && needsVertical) continue;   // 有竖直凸点扣合：横向滑入会剪断凸点
        const moved = shift(own, dir.d[0], dir.d[1], dir.d[2]);
        let blocker = null;
        for (const { p: q } of installed) {
          if (boxesCollide(moved, boxesMap.get(q.id) || [])) { blocker = q; break; }
        }
        if (!blocker) { anyFree = true; break; }
        if (!bestBlocker) bestBlocker = { dir, blocker };
      }
      if (anyFree) continue;                             // 至少一个方向的进入路径畅通
      const below = linked.filter((l) => l.below).map((l) => l.id);
      const above = linked.filter((l) => l.above).map((l) => l.id);
      const byName = bestBlocker.dir.name;
      const suggest = above[0] || bestBlocker.blocker.id;
      out.push({
        code: 'insertion-blocked', step: s,
        parts: [...new Set([p.id, ...below, ...above, bestBlocker.blocker.id])],
        msg: `第 ${s} 步：「${p.id}」${needsVertical ? '有竖直凸点扣合、只能竖直压入，' : ''}`
          + `但${below.length ? `被下方已装的 ${below[0]} 顶住` : ''}${below.length && above.length ? '、' : ''}${above.length ? `上方已装的 ${above[0]} 封住` : ''}，`
          + `四个侧向的 1 格位移也全部撞件（例：${byName}会撞 ${bestBlocker.blocker.id}）——这一步在实物上装不进去。`
          + `应改为先装 ${p.id}，再装 ${suggest}（把「封口件」排到它之后）`,
      });
    }
  }
  // On the assembly step slide the entire submodel, including its fasteners,
  // as one rigid object. For a single-axis translation the swept box is exact.
  for (const sub of benchPlan?.subs.values() || []) {
    const step = sub.attachStep;
    const installed = good.filter(({p}) => (benchPlan.subs.get(benchPlan.partSub.get(p.id))?.attachStep ?? p.step) < step);
    const delta = benchPlan.mods.get(sub.id)?.insertFrom;
    const moving = good.filter(({p}) => benchPlan.partSub.get(p.id) === sub.id);
    const pairs = moving.flatMap(({p}) => installed.map(({p:q}) => [p,q]));
    if (!pairs.some(([p,q]) => partsConnected(p,defOf(p),q,defOf(q),connMap.get(p.id),connMap.get(q.id)))) {
      out.push({code:'sub-attach-order',step,parts:sub.parts,msg:`第 ${step} 步：${sub.label} 尚无已安装的连接点`});
    }
    if (!Array.isArray(delta) || delta.length !== 3 || !delta.every(Number.isFinite) || delta.filter(Boolean).length !== 1) {
      out.push({code:'insertion-direction',step,parts:sub.parts,msg:`第 ${step} 步：${sub.label} 需要指定单轴装入方向 insertFrom`});
      continue;
    }
    const [x,y,z] = delta;
    for (const [p,q] of pairs) {
      const sweep = (boxesMap.get(p.id) || []).map(b => ({
        x0:b.x0+Math.min(0,x), x1:b.x1+Math.max(0,x), y0:b.y0+Math.min(0,y), y1:b.y1+Math.max(0,y),
        z0:b.z0+Math.min(0,z), z1:b.z1+Math.max(0,z),
      }));
      if (boxesCollide(sweep,boxesMap.get(q.id)||[])) {
        out.push({code:'insertion-blocked',step,parts:[p.id,q.id],msg:`第 ${step} 步：${sub.label} 回装时 ${p.id} 会撞到 ${q.id}`});
      }
    }
  }
  return out.sort((a, b) => a.step - b.step || a.parts[0].localeCompare(b.parts[0]));
}

/**
 * `step-cantilever`：某零件在**它被放上的那一步**是可掉落的瞬态悬臂，直到 `s + 2` 才被锁死。
 *
 * 判据（全部基于 `step <= s` 子图，与验证里的 reach() 同口径）：
 *   ① 在 `step <= s` 子图里，p 所在「只压 1 颗凸点」的分支至少 2 件、且有一件水平跨度 ≥ 3 格
 *      ——与 cantilever-single-stud 同一个物理判据（竖直叠柱不吃弯矩，不报）；
 *   ② 该分支在 `step <= s` 子图里**不与地面连通**（否则底座托着，不会掉）；
 *   ③ 到 `step >= s + 2`（含）时该分支已被锁死（不再满足 ①②），即「图纸中段有一个会掉的悬臂」；
 *      若到最终态都还是悬臂，那是 cantilever-single-stud 的领域，本项不重复报。
 *
 * 只查「新增件自己」而不查所有件：一次只报一颗「刚放上去就悬着」的，避免同一步 8 件全部刷屏。
 */
export function stepCantileverFindings({ good, boxesMap, connMap, supportAdj, groundY }) {
  const out = [];
  const steps = [...new Set(good.map(({ p }) => p.step))].sort((a, b) => a - b);
  if (steps.length < 3) return out;
  const maxStep = steps[steps.length - 1];
  // 每个步号对应的「step ≤ s 子图」零件集合（一次建好，避免对每件每步重扫全模型）
  const subAt = new Map();
  for (const s of steps) subAt.set(s, new Set(good.filter(({ p }) => p.step <= s).map(({ p }) => p.id)));
  const groundBox = new Map();
  for (const { p } of good) {
    const b = unionBox(boxesMap.get(p.id) || []);
    if (b) groundBox.set(p.id, Math.abs(b.y0 - groundY) < 0.05);
  }

  // 「在 step <= s 的子图里，p 是不是一根 ≥3 格长、只压 1 颗凸点的无支撑悬臂」——
  // 返回 null 或 { span, joint, branch }。物理判据与 cantileverFindings 完全一致
  // （单凸点 + 水平跨度 ≥3 格 + 分支不接地），只是把扣合图收紧到 `step <= s` 的子图：
  // p 刚装上去时上层压缝件还没到，它就是悬着的。
  const danglingAt = (p, s) => {
    const sub = subAt.get(s);
    if (!sub) return null;
    const own = connMap.get(p.id);
    if (!own) return null;
    // p 在子图里的「单凸点出口」：本件与邻居之间只有 1 处凸点扣合、且是唯一连通边
    const routes = [...(supportAdj.get(p.id) || [])].filter((nb) => sub.has(nb));
    if (routes.length !== 1) return null;                // 多路连接：已经被其它件拉住了
    const sole = routes[0];
    const cq = connMap.get(sole);
    if (!cq || _studPairs(own, cq) !== 1) return null;   // 不是单凸点：这条边抗弯，不算悬臂
    // 分支 = 子图里从 p 出发、**不经过** sole 的连通块（p 自己 + 只挂在 p 上的件）
    const branch = new Set([p.id]); const q = [p.id];
    while (q.length) {
      const cur = q.pop();
      for (const nb of supportAdj.get(cur) || []) {
        if (!sub.has(nb) || nb === sole || branch.has(nb)) continue;
        branch.add(nb); q.push(nb);
      }
    }
    // 分支不得与地面连通（否则底座托着，不会掉）
    let span = 0;
    for (const id of branch) {
      if (groundBox.get(id)) return null;
      const b = unionBox(boxesMap.get(id) || []);
      if (b) span = Math.max(span, b.x1 - b.x0, b.z1 - b.z0);
    }
    if (span < STEP_CANTILEVER_SPAN) return null;        // 竖直叠柱：重力沿凸点轴，不吃弯矩
    return { span, joint: sole, branch: [...branch] };
  };

  for (const s of steps) {
    for (const { p } of good) {
      if (p.step !== s) continue;
      const hit = danglingAt(p, s);
      if (!hit) continue;
      // 它在哪一步才被压住？（第一个不再悬臂的步号）
      let lockedAt = null;
      for (const t of steps) {
        if (t <= s) continue;
        if (!danglingAt(p, t)) { lockedAt = t; break; }
      }
      // 一直悬到最终态：那是 cantilever-single-stud 的领域，本项不重复报
      if (lockedAt === null) continue;
      // 只有「s+2 步及以后才锁死」才算图纸中段会掉；下一步就补压缝件是正常工艺
      if (lockedAt - s < STEP_CANTILEVER_DEADLINE) continue;
      out.push({
        code: 'step-cantilever', step: s, parts: [p.id, hit.joint, ...hit.branch.filter((id) => id !== p.id && id !== hit.joint)],
        msg: `第 ${s} 步：刚装上的「${p.id}」只靠 ${hit.joint} 一颗凸点相连，向外的分支有 ${hit.branch.length} 件、`
          + `最长 ${hit.span.toFixed(1)} 格，要等到第 ${lockedAt} 步才被上层压住——翻到第 ${s} 页时这段会当场垂下来。`
          + `应改为先装第 ${lockedAt} 步的压缝件再加本件，或把 ${p.id} 排到第 ${lockedAt} 步之后`,
      });
    }
  }
  const seen = new Set();
  return out.filter((f) => {
    const k = `${f.step}|${f.parts[0]}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((a, b) => a.step - b.step || a.parts[0].localeCompare(b.parts[0]));
}

/**
 * 装配动力学校验主入口（**只在 opts.assemblyAudit === true 时被 validate 调用**）。
 * 返回 { insertionBlocked:[], stepCantilever:[] }，供 validate 映射成 warning。
 */
export function auditAssembly({ good, boxesMap, connMap, supportAdj, defOf, groundY, assemblyAccess, benchPlan }) {
  const access = auditAssemblyAccess({ declarations: assemblyAccess, good, boxesMap, connMap, defOf, boxesCollide, partsConnected, connectorPairMatches, PLATE });
  return {
    insertionBlocked: insertionBlockedFindings({ good, boxesMap, connMap, defOf, benchPlan, verifiedAccess: access.verified }),
    stepCantilever: stepCantileverFindings({ good, boxesMap, connMap, supportAdj, groundY }),
    accessErrors: access.errors,
    accessInfo: access.info,
  };
}
