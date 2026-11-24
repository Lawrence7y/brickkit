// 零件**安装基准面**（LDraw 原点 y）的唯一推导规则 —— 纯函数，浏览器与 Node 共用。
//
// 为什么需要一条独立规则（本轮修复的根因）：
//   显示几何曾在解析后做「把网格最低点移到 y=0」的对齐（fitToDeclaredFrame）。那是猜测：
//   凡是安装面以下还有**合法结构**的件，都会被整体抬起，于是屏幕上的位置与
//   `partConnectors` / `partBoxes` 声明的位置**不在同一世界坐标**。实测偏差：
//     · 99781 / 36841 下挂支架被抬起 0.6 格，44728 被抬起 1.6 格
//     · 14417 / 14418 球头夹被抬起 0.2 / 0.19 格；60470/3839b/4081b 0.1 格；11476/63868 0.07 格
//     · 18677 / 2444 底面销孔凸台被抬起 0.55 格
//   反过来，照抄目录 `ldrawOrigin` 也不对：11477/15068/54200/85984/93273 的精选目录写 [0,h,0]，
//   而这些件没有顶凸点、真实高度就是 h —— 按 [0,h,0] 会让几何整体浮起 0.8 格（旧的最低点归零
//   恰好把这一批"救"了，却把上面那批弄坏了）。
//
// 因此基准面由**可验证的结构不变量**推出，既不是包围盒最低点，也不是照抄目录字段：
//   规则 A（体高）：主体（剔除已枚举的外凸图元与横向凸点）去掉标准 4 LDU 凸沿后的高度 == 目录 h
//                  → 基准面 = 主体最低材料面。适用于实心砖/板/斜面/杆/夹。
//   规则 B（凸点）：规则 A 不成立、但有顶面凸点 → 基准面 = 凸点基面 + h×8。
//                  适用于安装面以下正常下挂的件（下挂支架、底面销孔凸台、球头/夹口）。
//   规则 C（底孔管口）：A 与 B **同时成立却又互相矛盾**（相差 > 1 LDU）时，用官方 .dat 的
//                  底孔管口平面（stud3/stud4 实例的管口世界 y）仲裁：管口正好落在哪个候选上就取哪个。
//                  两条规则都"通过"并不代表一致 —— 规则 A 的容差（0.26 片 ≈ 2 LDU）会把
//                  比 h 高出一点点的件也判进 A（3839b：主体 1.25 片、目录 h=1，把柄臂把主体顶面
//                  抬到 y=10，而真实安装面是管口所在的 y=8）。有管口证据时以物理接口为准；
//                  管口不落在任一候选（或压根没有管口图元）→ 保留 A 并如实登记 conflict-unresolved。
//   都不成立 → 高度冲突：**不挪动几何去迁就目录 h**，如实登记 CATALOG_CONFLICT，
//              基准面退回主体最低面（宁可"按真实形状坐在地上"，也不让它浮空或拉伸）。
//
// 与连接/碰撞框架的关系（这是"对齐"的定义）：
//   `partConnectors` / `partBoxes` 的本地 y 一律从**本地 y=0** 起算（y=0 就是零件被放置的那一层）。
//   所以"显示与声明对齐" ⟺ 真实网格的安装面映射到本地 y=0。本模块给出的 datumLdu 就是
//   那个必须映射到 0 的 LDraw y。
//
// 单位：LDraw y 向下为正；1 格 = 20 LDU，1 片 = 8 LDU。

export const LDU_PER_STUD = 20;
export const LDU_PER_PLATE = 8;

// —— 图元族（与 src/ldraw/ldraw.js 的 PROTRUSION_PRIMITIVES / STUD_PRIMITIVES 同口径）——
/** 外凸图元：销 / 杆 / 夹 / 轮销 / 轴端。属外挑，不计入主体占地。 */
const PROTRUSION_RE = /^(?:wpin|connect|confric|phandle|handle|clip\d|axleend|axlecap)/i;
/** 顶/底凸点图元族（stud / stud2a / stug* 凸点组 / stud4 底孔管）。 */
const STUD_RE = /^stud\d*\w*(?:-logo\d*)?$/i;
const STUG_RE = /^stug/i;
const ANTISTUD_RE = /^(?:stud3|stud3a|stud4|stud4a)$/i;
/** 裸圆柱族（只在与连接图元同位置时才作为"配套立柱"剔除）。 */
const CYL_RE = /^(\d+-\d+(-\d+)?)?cyl/i;

const stripExt = (base) => String(base).replace(/\.dat$/i, '');

function normRef(raw) {
  let s = String(raw ?? '').trim().toLowerCase();
  s = s.split(String.fromCharCode(92)).join('/');   // LDraw 历史上有反斜杠
  if (s.startsWith('./')) s = s.slice(2);
  return s;
}

function refCandidates(raw) {
  const ref = normRef(raw);
  if (!/^[a-z0-9][a-z0-9._/-]*\.dat$/.test(ref) || ref.split('/').includes('..')) return [];
  if (ref.startsWith('s/')) return [`parts/s/${ref.slice(2)}`];
  if (ref.startsWith('parts/') || ref.startsWith('p/')) return [ref];
  return [`parts/${ref}`, `p/${ref}`, `parts/s/${ref}`];
}

const mul3 = (A, B) => [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c]));
const apply3 = (M, t, p) => [
  M[0] * p[0] + M[1] * p[1] + M[2] * p[2] + t[0],
  M[3] * p[0] + M[4] * p[1] + M[5] * p[2] + t[1],
  M[6] * p[0] + M[7] * p[1] + M[8] * p[2] + t[2],
];

const r3 = (v) => Math.round(v * 1000) / 1000;

/**
 * 把 .dat 展开成**图元叶子**列表。
 *
 * 为什么必须到叶子：3001 的顶面凸点在 `s\3001s01.dat` 里，只看顶层 type 1 行会完全漏掉
 * 「凸点基面」「标准凸沿」「外挑销」这三件事，而它们正是基准面判定的全部输入。
 *
 * 叶子 = 解析到 `p/` 下的 primitive（含 stug 组），或命中凸点/外凸/底孔族名的引用；
 * 其余 `parts/`、`parts/s/` 引用继续递归展开。
 *
 * @returns {{base:string, pos:number[]|null, yUp:number, tris:number[][][]}}
 */
function collectLeaves(text, resolve, maxDepth = 12) {
  const leaves = [];
  const collectTris = (txt, M, t, depth, stack, out) => {
    if (depth > maxDepth) return;
    for (const raw of txt.split(/\r?\n/)) {
      const tok = raw.trim().split(/\s+/);
      const type = Number(tok[0]);
      if (type === 1 && tok.length >= 15) {
        const key = normRef(tok.slice(14).join(' '));
        if (stack.has(key)) continue;
        const child = resolve(key);
        if (child == null) continue;
        const m = [+tok[5], +tok[6], +tok[7], +tok[8], +tok[9], +tok[10], +tok[11], +tok[12], +tok[13]];
        if (m.some((v) => !Number.isFinite(v))) continue;
        collectTris(child, mul3(M, m), apply3(M, t, [+tok[2], +tok[3], +tok[4]]), depth + 1, new Set([...stack, key]), out);
      } else if (type === 3 || type === 4) {
        const n = type === 3 ? 3 : 4;
        if (tok.length < 2 + n * 3) continue;
        const pts = [];
        let ok = true;
        for (let k = 0; k < n; k++) {
          const p = [+tok[2 + k * 3], +tok[3 + k * 3], +tok[4 + k * 3]];
          if (!p.every(Number.isFinite)) { ok = false; break; }
          pts.push(apply3(M, t, p));
        }
        if (ok) out.push(pts);
      }
    }
  };
  const walk = (txt, M, t, depth, stack) => {
    if (depth > maxDepth) return;
    for (const raw of txt.split(/\r?\n/)) {
      const tok = raw.trim().split(/\s+/);
      const type = Number(tok[0]);
      if (type === 1 && tok.length >= 15) {
        const key = normRef(tok.slice(14).join(' '));
        if (stack.has(key)) continue;
        const base = stripExt(key.split('/').pop());
        const m = [+tok[5], +tok[6], +tok[7], +tok[8], +tok[9], +tok[10], +tok[11], +tok[12], +tok[13]];
        if (m.some((v) => !Number.isFinite(v))) continue;
        const child = resolve(key);
        if (child == null) continue;
        const MM = mul3(M, m);
        const pos = apply3(M, t, [+tok[2], +tok[3], +tok[4]]);
        const isPrimitive = key.startsWith('p/') || key.includes('/p/');
        const isKnownFamily = PROTRUSION_RE.test(base) || STUD_RE.test(base) || STUG_RE.test(base) || ANTISTUD_RE.test(base);
        if (isPrimitive || isKnownFamily) {
          const tris = [];
          collectTris(child, MM, pos, 0, new Set([key]), tris);
          leaves.push({ base: `${base}.dat`, pos, yUp: MM[4], tris });
          continue;
        }
        walk(child, MM, pos, depth + 1, new Set([...stack, key]));
      } else if (type === 3 || type === 4) {
        const n = type === 3 ? 3 : 4;
        if (tok.length < 2 + n * 3) continue;
        const pts = [];
        let ok = true;
        for (let k = 0; k < n; k++) {
          const p = [+tok[2 + k * 3], +tok[3 + k * 3], +tok[4 + k * 3]];
          if (!p.every(Number.isFinite)) { ok = false; break; }
          pts.push(apply3(M, t, p));
        }
        if (ok) leaves.push({ base: '(inline)', pos: null, yUp: 0, tris: [pts] });
      }
    }
  };
  walk(text, [1, 0, 0, 0, 1, 0, 0, 0, 1], [0, 0, 0], 0, new Set());
  return leaves;
}

/** 叶子集合的 LDraw y 范围。 */
function yRange(leaves, keep) {
  let min = Infinity, max = -Infinity, n = 0;
  for (const lf of leaves) {
    if (!keep(lf)) continue;
    for (const tri of lf.tris) for (const p of tri) {
      if (!Number.isFinite(p[1])) continue;
      if (p[1] < min) min = p[1];
      if (p[1] > max) max = p[1];
      n++;
    }
  }
  return n ? { min, max, n } : null;
}

/**
 * 叶子分类器：决定一片叶子算「主体」还是「外挑/凸点」。
 *
 * 与 `tools/gen-parts-catalog.mjs` 的 `skipInstance` 同口径 —— 这样「基准面」与目录里
 * 那批实测连接器（sideStuds/bars/clips/pins/holes，都由同一口径的 bodyBox 算出）
 * 才是同一套几何依据，不会各说各话。
 */
function bodyFilter(leaves) {
  const anchors = leaves
    .filter((lf) => lf.pos && (PROTRUSION_RE.test(stripExt(lf.base)) || ANTISTUD_RE.test(stripExt(lf.base))))
    .map((lf) => lf.pos);
  const nearConn = (p) => anchors.some((a) => (a[0] - p[0]) ** 2 + (a[1] - p[1]) ** 2 + (a[2] - p[2]) ** 2 < 196);
  return (lf) => {
    if (!lf.pos) return true;                          // 顶层内联面：一定是本体
    const base = stripExt(lf.base);
    if (PROTRUSION_RE.test(base)) return false;         // 销/杆/夹/轮销/轴端：外挑
    if (ANTISTUD_RE.test(base)) return true;            // 底孔管：本体轮廓的一部分
    if (STUD_RE.test(base) || STUG_RE.test(base)) {
      if (Math.abs(lf.yUp) < 0.3) return false;         // 横向（侧面）凸点：外挑
      return true;                                      // 竖直凸点：本体轮廓（含标准凸沿）
    }
    if (CYL_RE.test(base) && nearConn(lf.pos)) return false;  // 连接图元旁的配套裸圆柱
    return true;
  };
}

/**
 * 底孔管口平面：从已展开的叶子集合里取 stud3/stud4 实例的**开口 y**。
 *
 * 为什么这是独立证据：底孔管的开口必然落在安装面上（零件就靠它扣在下一层的凸点上）。
 * 管子在 LDraw 里沿 y 向零件内部延伸，所以管口 = 该实例三角面的 **y 最大值**
 * （LDraw y 向下为正 → 越靠近安装面/越靠下，y 越大）。
 *
 * 注意不能用 `lf.pos[1]`（实例原点）：stud4 的实例原点常在管子的中段或内端，
 * 用它代替管口会把安装面算错 4~8 LDU。这里只用已经展开好的 tris，不重新解析。
 *
 * @returns {number[]} 每个底孔实例的管口 y（LDU）；无底孔图元返回 []
 */
function antistudRimYs(leaves, _resolve) {
  const out = [];
  for (const lf of leaves) {
    if (!lf.pos || !ANTISTUD_RE.test(stripExt(lf.base))) continue;
    let maxY = -Infinity;
    for (const tri of lf.tris) for (const p of tri) if (Number.isFinite(p[1]) && p[1] > maxY) maxY = p[1];
    if (Number.isFinite(maxY)) out.push(maxY);
  }
  return out;
}

/**
 * 推导一件零件的安装基准面。
 *
 * @param {string} text 顶层 .dat 文本
 * @param {{resolve:(ref:string)=>string|null, declaredH?:number,
 *          catalogOrigins?:number[][]}} opts
 *   declaredH      = 目录 h（片）
 *   catalogOrigins = 目录里各来源声明的基准面（单位见下），用来判定「目录冲突」，
 *                    不参与**决定**基准面。
 *
 * 判定顺序（先看结构，再看目录）：
 *   A 体高：主体（去 4 LDU 凸沿）高度 == h → 安装面 = 主体底面          → basis='body-height'
 *   B 凸点：有顶面凸点 → 安装面 = 凸点基面 + h×8（允许安装面以下有下挂）→ basis='top-studs'
 *   C 都不成立 → 安装面 = 主体底面，并标 unverified                        → basis='body-fallback'
 * 然后按「结构推出的安装面」与「目录各来源声明」的差，标注 catalog-conflict。
 * 绝不为了让几何凑 h 去缩放/拉伸网格。
 * @returns {{
 *   datumLdu:number, basis:'body-height'|'top-studs'|'catalog-datum'|'body-fallback'|'no-height',
 *   originPlate:number, bodyHeightPlates:number|null, declaredH:number|null,
 *   extentBelowPlates:number, extentAbovePlates:number|null, excessAbovePlates:number|null,
 *   topStudCount:number, studBaseLdu:number|null, lipLdu:number,
 *   anomaly:'ok'|'hangs-below'|'protrudes-above'|'catalog-conflict'|'no-dat',
 *   body:number[]|null, full:number[]|null
 * }}
 */
export function deriveDatum(text, { resolve, declaredH = null, catalogOrigins = [] } = {}) {
  const empty = (anomaly) => ({
    datumLdu: 0, basis: 'no-height', originPlate: 0, bodyHeightPlates: null,
    declaredH: Number.isFinite(declaredH) ? declaredH : null,
    extentBelowPlates: 0, extentAbovePlates: null, excessAbovePlates: null,
    topStudCount: 0, studBaseLdu: null, lipLdu: 0, anomaly, body: null, full: null,
  });
  if (typeof text !== 'string' || !text) return empty('no-dat');
  const leaves = collectLeaves(text, resolve);
  const full = yRange(leaves, () => true);
  if (!full) return empty('no-dat');
  const body = yRange(leaves, bodyFilter(leaves)) || full;
  const h = Number.isFinite(declaredH) ? declaredH : null;

  // 顶面凸点：竖直凸点族（yUp>0.7）。stug 是凸点组，取组原点即该组凸点基面。
  const topStuds = leaves.filter((lf) => lf.pos && (STUD_RE.test(stripExt(lf.base)) || STUG_RE.test(stripExt(lf.base)))
    && !ANTISTUD_RE.test(stripExt(lf.base)) && lf.yUp > 0.7);
  const studBaseLdu = topStuds.length ? Math.min(...topStuds.map((lf) => lf.pos[1])) : null;

  // 标准凸沿：凸点基面到主体顶正好 4 LDU（凸点自身的可见高度）时剔除
  let lip = 0;
  if (studBaseLdu != null) {
    const over = studBaseLdu - body.min;
    if (over >= 3.5 && over <= 4.5) lip = 4;
  }
  const bodyH = (body.max - body.min - lip) / LDU_PER_PLATE;
  const near = (a, b, tol = 0.26) => Math.abs(a - b) <= tol;   // 0.26 片 ≈ 2 LDU

  /**
   * 收尾：把「选了哪个基准面」与「物理事实」一并输出。
   *
   * 三类问题在这里被区分开（这是本轮报告口径的基础）：
   *   · 正常下挂/突出结构 —— extentBelow / extentAbove 如实记录，不是缺陷；
   *   · 显示变换错误 —— 由 `catalogAgrees=false` + `basis` 暴露：结构推出 A，目录却写 B，
   *     谁在用它做显示就会画错位置（本轮修的就是这类）；
   *   · 目录定义冲突 —— 结构无法证实任何候选，且两个目录来源互相矛盾时单列。
   */
  const finish = (datumLdu, basis) => {
    const extentBelow = (body.max - datumLdu) / LDU_PER_PLATE;     // >0 = 安装面以下还有本体材料
    const extentAbove = (datumLdu - body.min - lip) / LDU_PER_PLATE; // >0 = 本体材料高出安装面多少片
    const excessAbove = h == null ? null : r3(extentAbove - h);     // >0 = 比目录 h 还高
    // 全量（含外挑夹口/杆端）伸到安装面之下的深度：夹口下颌本来就在安装面下，
    // 这是"正常下挂/突出结构"，不是错位。显示自检要用它算期望最低点。
    const extentBelowAll = (full.max - datumLdu) / LDU_PER_PLATE;
    // 目录各来源与结构推出的基准面是否一致（差 > 1 LDU 视为分歧）
    const origins = (Array.isArray(catalogOrigins) ? catalogOrigins : [])
      .filter((o) => Array.isArray(o) && Number.isFinite(o[1]))
      .map((o) => r3(o[1] * LDU_PER_PLATE));
    const disagreements = origins.filter((B) => Math.abs(B - datumLdu) > 1.0);   // 1 LDU
    let anomaly = 'ok';
    if (basis === 'body-fallback') anomaly = 'unverified';
    else if (disagreements.length) anomaly = 'catalog-conflict';
    else if (extentBelow > 0.05) anomaly = 'hangs-below';
    else if (excessAbove != null && excessAbove > 0.05) anomaly = 'protrudes-above';
    return {
      datumLdu: r3(datumLdu),
      basis,
      originPlate: r3(datumLdu / LDU_PER_PLATE),
      bodyHeightPlates: r3(bodyH),
      declaredH: h,
      extentBelowPlates: r3(extentBelow),
      extentBelowAllPlates: r3(extentBelowAll),
      extentAbovePlates: r3(extentAbove),
      excessAbovePlates: excessAbove,
      catalogOriginsLdu: origins,
      catalogDisagreementsLdu: disagreements,
      topStudCount: topStuds.length,
      studBaseLdu: studBaseLdu == null ? null : r3(studBaseLdu),
      lipLdu: lip,
      anomaly,
      body: [r3(body.min), r3(body.max)],
      full: [r3(full.min), r3(full.max)],
    };
  };

  // 规则 A：体高规则 —— 主体（去凸沿）高度就等于目录 h，安装面 = 主体底面
  const aHolds = h != null && near(bodyH, h);
  // 规则 B：凸点规则 —— 顶面凸点基面之上正好 h 片，安装面 = 凸点基面 + h×8
  //   要求安装面落在实体范围内（不能高过最低顶材料，也不能浮悬在本体最低材料之外：允许 1 LDU 容差），
  //   否则会在视觉显示中整件虚高/穿模（例如 28324 实高 2.5 片而 h=3，按 3 片会整件上浮 0.5 片）
  const bCandidate = h != null && studBaseLdu != null ? studBaseLdu + h * LDU_PER_PLATE : null;
  const bHolds = bCandidate != null && bCandidate >= body.min - 1 && bCandidate <= body.max + 1;

  // 规则 C：A 与 B 同时成立却互相矛盾 → 用底孔管口（物理接口）仲裁。
  //   规则 A 的容差是「体高 ≈ h」，它容得下比 h 略厚的件；当这类件的顶面被外挑结构抬高时，
  //   A 会给出一个比 B 低一点点的「底面」。两规则都"合法"不等于两者等价，
  //   此时谁也不是靠容差猜的 —— 只有管口平面是硬事实（stud3/stud4 的开口就在安装面上）。
  if (aHolds && bHolds && Math.abs(body.max - bCandidate) > 1.0) {
    const rims = antistudRimYs(leaves, resolve);
    const hits = (v) => rims.some((y) => Math.abs(y - v) <= 1.0);
    const hitA = hits(body.max);
    const hitB = hits(bCandidate);
    if (hitB && !hitA) return finish(bCandidate, 'top-studs');
    if (hitA && !hitB) return finish(body.max, 'body-height');
    // 管口不落任一候选（或无管口图元）：不猜，保留 A 并把冲突带出去
    const out = finish(body.max, 'body-height');
    out.ruleConflict = {
      reason: hitA && hitB ? 'rim-matches-both' : (rims.length ? 'rim-matches-neither' : 'no-rim-geometry'),
      candidatesLdu: [r3(body.max), r3(bCandidate)],
      rimYsLdu: rims.map(r3),
    };
    return out;
  }
  if (aHolds) return finish(body.max, 'body-height');
  if (bHolds) return finish(bCandidate, 'top-studs');
  // 两条结构规则都不成立：退回主体底面（按真实形状坐在地上）。
  // 若目录显式给出了与 body.max 一致的安装面（例如 28324 实高 2.5 片、h=3 取整），标记为 catalog-datum；
  // 否则标记为 body-fallback（未核实）——绝不为了凑目录 h 去拉伸网格或上浮模型
  const catalogMatchesBody = (Array.isArray(catalogOrigins) ? catalogOrigins : [])
    .some((o) => Array.isArray(o) && Number.isFinite(o[1]) && Math.abs(o[1] * LDU_PER_PLATE - body.max) <= 1.0);
  return finish(body.max, h == null ? 'no-height' : (catalogMatchesBody ? 'catalog-datum' : 'body-fallback'));
}

/**
 * 由 .dat 文本 + 可选的目录声明，给出一件零件的完整显示装配。
 *
 * 返回值里的 `origin` 直接喂给 `buildPartFromText`，单位是 **[x 格, y 格, z 格]**。
 * 注意 y 的单位：`buildPartFromText` 的 `toLocal` 是 `-y_ldraw/20 + origin[1]`，
 * 也就是说 **origin[1] 以「格」记**（= 片数 × PLATE）。把片数直接当 origin[1] 传进去
 * 会让零件整体再偏 2.5 倍（3001 会浮起 1.8 格）——本模块统一换算，调用方不要再乘。
 *
 * x/z 沿用目录 `ldrawOrigin` 的水平偏移（「原点在零件内的位置」属设计信息）；
 * y 一律用推导出的基准面 —— 这就是本轮「不按包围盒最低点猜原点」的落点。
 *
 * @param {{resolve:(ref:string)=>string|null, declaredH?:number,
 *          ldrawOrigin?:number[]|null, catalogOrigins?:number[][]}} opts
 * @returns {{origin:number[], datum:object}}
 */
export function resolveDisplayOrigin(text, { resolve, declaredH = null, ldrawOrigin = null, catalogOrigins = [] } = {}) {
  const datum = deriveDatum(text, { resolve, declaredH, catalogOrigins });
  const ox = Array.isArray(ldrawOrigin) ? Number(ldrawOrigin[0]) || 0 : 0;
  const oz = Array.isArray(ldrawOrigin) ? Number(ldrawOrigin[2]) || 0 : 0;
  return { origin: [ox, datum.datumLdu / LDU_PER_STUD, oz], datum };
}

export { refCandidates as datumRefCandidates, collectLeaves as datumLeaves };
