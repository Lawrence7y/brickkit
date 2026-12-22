/**
 * @fileoverview 目录合并与实测口径校验：将 LDraw 外扩几何与手写精选目录按坐标系锚点权威合并。
 */

import { applyConnectorOverlay } from './connector-overlay.js';

// ───────────────────────── 目录合并：唯一权威实现 ─────────────────────────
//
// 历史问题：`{ ...ext, ...curated }` 曾被复制到 CLI / 查看器 / tools / 测试共 10 处。
// 那是**条目级整体替换**——精选目录只要定义过某个件，扩展目录里该件的实测接口
// （bars / clips / holes / axleHoles，由 LDraw 官方几何自动提取）就整条消失，
// 连接器退回按 kind 猜的合成位置。于是「能看图、装不上」：零件外形对、接口位置错。
//
// 现在的合并规则（按字段，不按条目）：
//   · 精选目录优先决定「这件是什么」（kind / size / h / 名称 / 分类等标量）——人手核对过；
//   · 实测连接器数组只要精选目录**没有显式给出**，就从扩展目录继承——位置是量出来的；
//   · 两边都给时取精选目录，但用 catalogInterfaceConflicts() 报冲突，不允许悄悄覆盖。
export const MEASURED_CONNECTOR_FIELDS = ['bars', 'clips', 'holes', 'axleHoles', 'sideStuds'];

/**
 * 精选目录未覆盖时，允许从扩展目录继承的字段——它们都由官方 .dat 几何实测或反推，
 * 不是品类猜测：
 *   · studs / studCells / centerStuds / subGrid —— 顶面凸点数与格位（官方凸点图元逐个数的）
 *   · antistudCells / antistudSource        —— 底面反凸点格位（官方底腔图元）
 *   · pins                                  —— 外凸销（与 bars/clips/holes 同族）
 * 刻意**不**继承的：boxes / boxesSource / boxesCoverage（生成器按品类推断的近似碰撞盒，
 * 精选目录常刻意改用单盒）、kind / size / h（零件身份由精选目录决定）、tile / grid / auto /
 * source（生成器元数据）。默认全继承会把「推断」当「实测」用。
 */
export const INHERITED_FIELDS = [
  'studs', 'studCells', 'centerStuds', 'subGrid', 'antistudCells', 'antistudSource', 'pins', 'offGrid', 'chiralPair',
];

/**
 * 实测连接器坐标属于**扩展目录的局部坐标系**。精选目录若把 size 的 x/z 互换了
 * （例如 63868 实测 [2,1]、精选记 [1,2]），同一组局部坐标会落到另一个物理面上，
 * 直接继承会把把柄搬到错的地方。这类件的坐标须绕竖直轴旋转 90° 才能对齐。
 *
 * 这里只做「能否安全继承」的判定，不猜旋转方向：判不了的返回 null，由冲突报告暴露，
 * 不允许静默继承一个可能错位的接口。
 */
function measuredFrame(extDef, curatedDef) {
  const es = extDef && extDef.size, cs = curatedDef && curatedDef.size;
  if (!Array.isArray(es) || !Array.isArray(cs)) return 'unknown';
  if (es[0] === cs[0] && es[1] === cs[1]) return 'same';
  if (es[0] === cs[1] && es[1] === cs[0]) return 'rotated';
  return 'mismatch';
}

/**
 * 坐标类继承字段：它们的**语义**是「在这件零件的本地网格里，凸点/底孔落在哪一格」。
 *
 * 与 `studs`（一个数量）不同，这些是坐标；一旦两套目录对 size / h 的声明不一致，
 * 同一组数字就指向另一个物理位置。实测两例：
 *   · 3839b：精选 size [1,2]，扩展 [3,2]（把柄臂被算进占地），
 *     继承来的 centerStuds 是 **3×2 网格的中心** [[-0.5,-0.5],[0.5,-0.5]]，
 *     落到精选框架里就是两格之间的接缝，而不是两个真实凸点。
 *   · 4081b：精选 h=1，扩展 h=2 且 studCells 带 ly=1.25 ——
 *     继承后声明的顶凸点比真实凸点高出 0.25 片（2 LDU）。
 *
 * 所以这些字段只在「size 与 h 都一致」时才允许继承；不一致就**不继承**（宁可少一个
 * 实测坐标，也不要一个坐标系错的坐标），由 `catalogInterfaceFrameConflicts()` 报出来。
 * 空数组是「实测为无」的明确结论，不受此限。
 */
const COORD_INHERITED_FIELDS = new Set(['studCells', 'centerStuds', 'antistudCells']);
// 注：`subGrid` 曾经也被列进来，但它是**布尔标记**（生成器里 `rawSx<1 || rawSz<1 || rawH<1`），
// 不是坐标，core.js 里也没有任何消费者。把它当坐标会产生"假降级"：
// 4274/30374/60623/87994 四件会出现在坐标系冲突账上，而它们一个坐标都没丢。
// 独立验收发现并纠正了这一点。

/**
 * 两套目录的**原点定义不同**：扩展目录按「几何最低点」标注 `ldrawOrigin`，
 * 精选目录按「安装面」标注。于是同一件零件、同一个物理位置，在两套里差一个
 * 恒定的高度偏移 —— 这个偏移量恰好等于 `e.ldrawOrigin[1] - c.ldrawOrigin[1]`。
 *
 * 实测三例（`frameShiftPlates` → 观测残差）：
 *   18677: 2.38 − 1 = 1.38 片 = 11.04 LDU → 声明销孔比真实孔口低 11 LDU
 *   2444 : 同上            = 11.04 LDU → 11 LDU
 *   4081b: 1.25 − 1 = 0.25 片 =  2.00 LDU → 声明凸点比真实凸点高 2 LDU
 *
 * 关键结论：**这不是"目录 h 写错"，而是坐标系不同**。所以正确做法是
 * **重锚定**（把 ly 减去这个偏移，保持在同一个物理位置），而不是丢弃接口。
 * 丢弃会让 18677/2444 失去 Technic 板的核心销孔接口（实测这两件的重锚定误差仅 0.04 LDU）。
 *
 * @returns {number} 片为单位的偏移；无法判定时 0（不重锚定，也不丢弃）
 */
function frameShiftPlates(extDef, curatedDef, datumLdu = null) {
  const eo = Array.isArray(extDef?.ldrawOrigin) ? Number(extDef.ldrawOrigin[1]) : NaN;
  if (!Number.isFinite(eo)) return 0;
  /**
   * 有生产 datum 时以它为准：`extOrigin(片)*8 − datum(LDU)` 折回片。
   * 这才是"ext 坐标要平移多少才能落进生产框架"的精确答案。
   * 实测对照（ext−datum vs ext−h）：
   *   60623  0.005 片  vs  −0.870 片   ← h 近似把 0.04 LDU 放大成 −6.96 LDU
   *   92946  0.000 片  vs  −2.000 片   ← 斜面件 datum 与 h×8 无关
   *   18677  1.380 片  vs   1.380 片   ← 两者一致
   */
  if (Number.isFinite(datumLdu)) return (eo * 8 - datumLdu) / 8;
  const co = Array.isArray(curatedDef?.ldrawOrigin) ? Number(curatedDef.ldrawOrigin[1]) : NaN;
  if (!Number.isFinite(co)) return 0;
  return eo - co;
}

/**
 * 重锚定一条 `[[lx, ly, lz, ...], ...]` 坐标数组的 ly（单位：格，与 lx/lz 一致）。
 *
 * 单位说明（此处踩过两次，写清楚）：
 *   · 数组里的 ly 与 lx/lz 同单位 = **格**（`localToWorld` 三分量同单位；
 *     生成器 `tools/gen-parts-catalog.mjs:338` 注释亦写「ly 单位 = 格」）。
 *   · `frameShiftPlates` 用**片**表示（`ldrawOrigin[1]` 的单位）。
 *   · 两者换算：1 片 = PLATE(=0.4) 格。
 * 所以位移量必须先 ×PLATE 再减。实测校核（18677）：
 *   原 ly=0.45 格（= 9.04 LDU 低于几何最低点），shift=1.38 片；
 *   目标 ly = -0.1 格（真实 connhole y=10，datum=8 → (8−10)/20）；
 *   0.45 − 1.38×0.4 = 0.45 − 0.552 = −0.102 ✓
 */
function reanchorCoords(arr, deltaLy, deltaXZ = null) {
  if (!Array.isArray(arr) || (!deltaLy && !deltaXZ)) return arr;
  return arr.map((row) => {
    if (!Array.isArray(row) || row.length < 2) return row;
    const out = row.slice();
    out[1] = Math.round((Number(row[1]) - deltaLy) * 1e6) / 1e6;
    if (deltaXZ && out.length > 2) {
      out[0] = Math.round((Number(row[0]) + deltaXZ[0]) * 1e6) / 1e6;
      out[2] = Math.round((Number(row[2]) + deltaXZ[1]) * 1e6) / 1e6;
    }
    return out;
  });
}

/**
 * 重锚定「格位 + 可选 ly」字段（`studCells`/`antistudCells` 是 `[[i,k,ly?],...]`，
 * `centerStuds` 是 `[[cx,cz,ly?],...]`）。ly 在第 3 位（单位=**片**，与 def.h 同口径），
 * 缺省时表示「顶面」—— 那种情况不写死 ly 反而更安全（由 `studLevels()` 按 def.h 补），
 * 所以缺省项原样保留。
 *
 * 注意这里的 ly 是**片**，而连接器数组的 ly 是**格**：两套字段单位不同，
 * 各自用各自的换算（见 `frameShiftPlates` 与两个 reanchor 函数的注释）。
 */
function reanchorHeightField(arr, deltaPlates) {
  if (!Array.isArray(arr) || !deltaPlates) return arr;
  return arr.map((row) => {
    if (!Array.isArray(row) || row.length < 3 || !Number.isFinite(Number(row[2]))) return row;
    const out = row.slice();
    out[2] = Math.round((Number(row[2]) - deltaPlates) * 1e6) / 1e6;
    return out;
  });
}

function getBuiltinFs() {
  try {
    if (typeof process !== 'undefined' && process.versions?.node) {
      if (typeof process.getBuiltinModule === 'function') {
        const fs = process.getBuiltinModule('node:fs');
        const path = process.getBuiltinModule('node:path');
        if (fs && path) return { fs, path };
      }
    }
  } catch {}
  return null;
}

/**
 * 转换 LDU 盒到 core 目录中心原点格位盒:
 * [minX, maxX, minY, maxY, minZ, maxZ] (LDU 角点) -> [x0, x1, y0, y1, z0, z1] (中心原点格/片)
 */
export function convertLduBoxesToCoreGrid(boxesLdu, size) {
  const [sx, sz] = size || [1, 1];
  return (boxesLdu || []).map((b) => {
    const x0 = Math.round((b[0] / 20 - sx / 2) * 1e6) / 1e6;
    const x1 = Math.round((b[1] / 20 - sx / 2) * 1e6) / 1e6;
    const y0 = Math.round((b[2] / 8) * 1e6) / 1e6;
    const y1 = Math.round((b[3] / 8) * 1e6) / 1e6;
    const z0 = Math.round((b[4] / 20 - sz / 2) * 1e6) / 1e6;
    const z1 = Math.round((b[5] / 20 - sz / 2) * 1e6) / 1e6;
    return [x0, x1, y0, y1, z0, z1];
  });
}
/**
 * 覆盖层目录相对项目根的固定路径
 */
const OVERRIDES_REL = ['catalog', 'assets-v1', 'overrides'];

/**
 * ② 模块自身的项目根：本文件位于 `<root>/src/core/catalog/merge.js`，向上找最近的、含
 * `catalog/parts.json` 的目录 —— 与**本次运行的代码同源**，不受调用方 cwd 影响。
 *
 * Node（仓库要求 node >= 22.13）里 `import.meta.dirname` 就是本模块所在目录；
 * 浏览器 bundle 里 esbuild 用 `define: { 'import.meta.dirname': 'undefined' }` 把它置空
 * （见 build.mjs），于是 `here` 为空 → 直接返回 null（自然跳过该优先级）。
 * 不用 try/catch 包裹：路径解析出错应当显式抛出，而不是被空 catch 吞掉。
 */
function moduleProjectRoot(fs, path) {
  const here = import.meta.dirname;
  if (!here) return null;
  let cur = here;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(cur, 'catalog', 'parts.json'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

/** ③ `BRICKKIT_ROOT`：明确的外部项目根（模块根不可用时的兜底） */
function envProjectRoot(path) {
  const env = typeof process !== 'undefined' && process.env ? process.env.BRICKKIT_ROOT : null;
  if (typeof env !== 'string' || !env.trim()) return null;
  return path.resolve(env.trim());
}

/** ④ cwd 向上回溯（**仅当上面都没有可信根时**才用的兜底） */
function cwdRoots(path) {
  const roots = [];
  const cwd = typeof process !== 'undefined' && typeof process.cwd === 'function' ? process.cwd() : null;
  if (!cwd) return roots;
  let cur = cwd;
  for (let i = 0; i < 4; i++) {
    roots.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return roots;
}

/**
 * 覆盖层目录定位：**按优先级找到第一个实际存在的目录就返回**。
 *
 * 背景（57H 实测）：旧实现只从 `process.cwd()` 向上找 4 层 `catalog/assets-v1/overrides`，
 * 于是**从仓库外的 cwd 调用 CLI / 脚本时读不到覆盖层**——6157 会静默退回扩展目录的旧三盒，
 * 60249 底盘随即报出假穿模（`cli/brickkit.mjs validate` 在临时 cwd 下 → `ok:false` + overlap）。
 * 更糟的是：临时 cwd 里若恰好有同名 `catalog/assets-v1/overrides`，它会**冒充**真覆盖层。
 *
 * 定位顺序（显式优先权不变）：
 *   ① `opts.overridesDir`（显式指定，最高优先）
 *   ② **模块自身的项目根**（与来源代码同源，不受调用方 cwd 影响）
 *   ③ `BRICKKIT_ROOT`（明确的外部根）
 *   ④ `process.cwd()` 向上回溯（**仅当上面都没有可信根时**才用，避免无关 cwd 覆盖正确资产）
 *
 * 命中 ②/③ 的有效目录后**立即返回**，不再去看 cwd —— 无关 cwd 不得覆盖正确资产。
 * 浏览器打包：`getBuiltinFs()` 返回 null → 整个加载路径短路（与旧行为一致），
 * 不新增任何无条件 node 模块导入。
 */
function findOverridesDir(fs, path, customDir) {
  if (customDir) return customDir;                                   // ① 显式目录
  const moduleRoot = moduleProjectRoot(fs, path);                    // ② 模块项目根
  if (moduleRoot) {
    const dir = path.join(moduleRoot, ...OVERRIDES_REL);
    if (fs.existsSync(dir)) return dir;                              // 命中即返回
  }
  const envRoot = envProjectRoot(path);                              // ③ BRICKKIT_ROOT
  if (envRoot) {
    const dir = path.join(envRoot, ...OVERRIDES_REL);
    if (fs.existsSync(dir)) return dir;
  }
  for (const root of cwdRoots(path)) {                               // ④ cwd 回溯（兜底）
    const dir = path.join(root, ...OVERRIDES_REL);
    if (fs.existsSync(dir)) return dir;
  }
  const cwd = typeof process !== 'undefined' && typeof process.cwd === 'function' ? process.cwd() : '.';
  return path.resolve(cwd, ...OVERRIDES_REL);                        // 都不存在 → 调用方会因不存在而返回 {}
}

/**
 * 从 catalog/assets-v1/overrides/ 加载并合并覆盖
 */
export function loadCatalogOverrides(opts = {}) {
  if (opts.overrides) return opts.overrides;
  const mod = getBuiltinFs();
  if (!mod || !mod.fs || !mod.path) return {};
  const { fs, path } = mod;
  const overridesDir = findOverridesDir(fs, path, opts.overridesDir);
  if (!fs.existsSync(overridesDir)) return {};
  const overrides = {};
  for (const file of fs.readdirSync(overridesDir)) {
    if (!file.endsWith('.json') || file.startsWith('_')) continue;
    const fullPath = path.join(overridesDir, file);
    try {
      if (!fs.statSync(fullPath).isFile()) continue;
      const content = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      const partId = file.replace(/\.json$/, '');
      overrides[partId] = Array.isArray(content) ? content : [content];
    } catch {}
  }
  return overrides;
}

/**
 * @param {object} ext      扩展目录（`catalog/parts-ldraw.json`.parts）
 * @param {object} curated  精选目录（`catalog/parts.json`.parts）
 * @param {{datumOf?:(id:string)=>number|null,
 *          frameOf?:(id:string)=>{originX:number,originZ:number}|null}} [opts]
 *   `datumOf` 返回该件**生产实际使用的安装面**（LDraw LDU）。提供它时，重锚量取
 *   `ext.ldrawOrigin[1]*8 − datum`（精确）；不提供时退回用 `c.h*8` 近似
 *   （对 141/151 件等价，但对 60623/92946 这类 datum≠h×8 的件会偏）。
 *   之所以做成可选：本函数有 24 处调用，绝大多数（查看器、CLI、测试）在建目录时
 *   还没有解析 .dat，不能强制要求 datum。默认近似 + 需要精确处显式传。
 */
export function mergeCatalogParts(ext = {}, curated = {}, opts = {}) {
  const out = {};
  for (const id of new Set([...Object.keys(ext), ...Object.keys(curated)])) {
    const e = ext[id], c = curated[id];
    if (!e) { out[id] = c; continue; }
    if (!c) { out[id] = e; continue; }
    // 以精选目录为骨架：`{...e, ...c}` 会让「精选目录没写的键」从扩展目录漏进来，
    // 而那些键不都是可继承的——例如 3039 的 boxes/studCells 是生成器按品类推断的近似几何，
    // 精选目录刻意不采用（它决定碰撞与占用）。默认全继承会把近似值当实测值用。
    // 因此合并改为「显式白名单」：只从扩展目录继承下面这些有官方几何依据的字段。
    const m = { ...c };
    const frame = measuredFrame(e, c);
    /**
     * **重锚定而不是丢弃**：两套目录的原点定义不同（扩展按几何最低点、精选按安装面），
     * 所以扩展目录里每个 ly 都要减去 `frameShiftPlates(e, c)` 才能落在精选框架的同一物理位置。
     *
     * 这是本轮最重要的一处纠正。第一版实现是「坐标系不一致就不继承」，
     * 结果 18677/2444 的 Technic 板销孔（每件 1 个）与 4274/60623 的侧凸点被静默吞掉，
     * 而实测重锚定后的误差只有 0.04 LDU —— 比丢掉接口好得多。
     * 独立验收发现并纠正了这一点（V3 报告 §3.6 记录了过程）。
     *
     * 坐标类字段（studCells/centerStuds/antistudCells）同理：先重锚 ly，再继承。
     * 只有 `frame === 'mismatch'`（两套目录对零件外形本身有分歧）才真正无法重锚定 ——
     * 那时 x/z 都不在同一个网格上，只能不继承，并由冲突账报出。
     */
    const shift = frameShiftPlates(e, c, opts.datumOf ? opts.datumOf(id) : null);
    const coordFrameOk = frame !== 'mismatch';
    /**
     * 水平重锚量（格）：扩展目录的局部坐标以「body 包围盒中心」为原点标注
     * （生成器 toLocal = (p - origin)/20），引擎/精选目录以 **.dat 原点**为原点
     * （LDraw 建模惯例：零件按凸点网格居中，.dat 原点即网格中心）。
     * 两套目录 size 不一致（frame === 'mismatch'）时，x/z 同样需要一个平移量；
     * 没有它，同一组坐标会落到另一个物理面上（4081b 的 2 个侧凸点此前因此被整条丢弃）。
     *
     * 只有调用方提供**实测**的扩展目录框架原点（opts.frameOf，LDraw LDU）时才可用：
     * 该原点由 .dat 的 body 包围盒中心决定，无法从 size 反推 —— size 是取整值，
     * 用 (extSize - curSize)/2 估计的误差可达 10 LDU。拿不到就不重锚（保持原行为），
     * 不拿估计值冒充实测。
     */
    const shiftXZ = frame === 'mismatch' && opts.frameOf
      ? (() => {
        const f = opts.frameOf(id);
        if (!f || !Number.isFinite(f.originX) || !Number.isFinite(f.originZ)) return null;
        return [-f.originX / 20, -f.originZ / 20];
      })()
      : null;
    for (const f of INHERITED_FIELDS) {
      if (m[f] !== undefined || e[f] === undefined) continue;
      if (f === 'antistudSource' && c.antistudCells !== undefined) continue;
      if (COORD_INHERITED_FIELDS.has(f)) {
        if (!coordFrameOk) continue;      // 外形本身有分歧：坐标没有可信网格
        // studCells/antistudCells 是 [[i,k,ly?], ...]，ly 在第 3 位（可缺省）；
        // centerStuds 是 [[cx,cz,ly?], ...]，ly 也在第 3 位。
        m[f] = shift ? reanchorHeightField(e[f], shift) : e[f];
        continue;
      }
      m[f] = e[f];
    }

    /**
     * 实测连接器数组：先做**单位换算**（ext 的 ly 是格，引擎要片），再做**重锚定**
     * （ext 原点=几何最低点，精选原点=安装面）。两步缺一不可：
     *   · 只换单位不重锚 → 18677 的孔仍在 1.125 片处，而真实孔口在 0 片（差 9 LDU）
     *   · 只重锚不换单位 → 差 2.5 倍，越修越远
     *
     * 例外：`'rotated'` 是**同一零件**换了轴（63868 实测 [2,1] vs 精选 [1,2]），
     * 坐标有效、只需换轴（由 L()/LV()/LA() 转置），照常继承。
     * `'mismatch'` 才是真的没有可信基准 —— 只有这种才不继承。
     */
    const connCoordFrameOk = frame !== 'mismatch' || shiftXZ !== null;
    // 重锚后的坐标已经落在引擎框架里，*Frame 记 'mismatch-shifted'：
    // 它既不是 'rotated' 也不是 'mismatch'，partConnectors 不会再把它整条挡掉。
    const connFrameTag = frame === 'mismatch' && shiftXZ !== null ? 'mismatch-shifted' : frame;
    for (const f of MEASURED_CONNECTOR_FIELDS) {
      const measuredRaw = Array.isArray(e[f]) && e[f].length ? e[f] : null;
      const authored = Array.isArray(c[f]) ? c[f] : null;
      const measured = measuredRaw;
      // 精选目录用数字表示「孔的数量」（如 3700 holes: 1），扩展目录同名字段是坐标数组。
      // 两者语义不同：数字保留为数量，实测坐标另存为 *Measured，供连接器生成使用。
      if (measured && typeof c[f] === 'number') {
        m[f] = c[f];
        if (connCoordFrameOk) m[f + 'Measured'] = (shift || shiftXZ) ? reanchorCoords(measured, shift * 0.4, shiftXZ) : measured;
        m[f + 'Frame'] = connFrameTag;
        continue;
      }
      // 精选目录显式给了坐标 → 以它为准（人手核对），冲突由 catalogInterfaceConflicts 报出
      if (measured && !authored) {
        // 外形有分歧且没有实测框架 → 仍然不继承（宁可报「装不上」，也不生成位置错的接口）
        if (!connCoordFrameOk) { m[f + 'Frame'] = frame; continue; }
        // ② 重锚：ext 原点(body bbox 中心) → 精选原点(安装面 / 网格中心)
        // 连接器 ly 以格计：shift 从片换算到格（xPLATE）；shiftXZ 本身已是格
        m[f] = (shift || shiftXZ) ? reanchorCoords(measured, shift * 0.4, shiftXZ) : measured;
        m[f + 'Frame'] = connFrameTag;   // 'rotated' 的连接器生成前需要换轴
      }
    }
    // 门接口特征（interfaces / interfaceEvidence）**不从扩展目录静默继承**：
    //   · 它们描述的是「销/孔」这类必须逐件核对的接口，坐标落在精选目录框架里；
    //   · 扩展目录的同名字段若被丢弃，绝不能让下游把「没有接口」当成「没有过盈，直接通过」。
    // 因此显式留痕：只在扩展目录有、精选目录没有时打标，运行期据此报 undecided。
    // （外部评审 gpt-6.1-sol 2026-11-02 的 C③：合并时静默覆盖/丢失 interfaces 是假绿通道。）
    if (c.interfaces === undefined && e.interfaces !== undefined) {
      m.interfacesDroppedFromMeasured = true;
    }
    out[id] = m;
  }

  // 1b. 只存在于扩展目录的件走的是 `out[id] = e` 快路径，但同样可能缺连接器（官方 .dat
  //     里用白名单外的轴杆/销/孔图元）。覆盖层在唯一合并入口补齐，CLI / Builder / viewer
  //     因此拿到同一份定义；用户显式 overrides 在下一步施加，始终优先于本覆盖层。
  for (const [id, def] of Object.entries(out)) {
    const overlaid = applyConnectorOverlay(def, id);
    if (overlaid !== def) out[id] = overlaid;
  }

  // 2. 运行时合并 catalog/assets-v1/overrides/
  const overrides = opts.loadOverrides !== false ? loadCatalogOverrides(opts) : {};
  for (const [partId, ovList] of Object.entries(overrides)) {
    if (!out[partId]) continue;
    const def = out[partId];
    for (const ov of ovList) {
      if (!ov || !ov.fields) continue;
      const { collision, connectors } = ov.fields;
      if (collision && Array.isArray(collision.boxes) && collision.boxes.length > 0) {
        if (collision.units === 'ldu') {
          def.boxes = convertLduBoxesToCoreGrid(collision.boxes, def.size);
        } else {
          def.boxes = JSON.parse(JSON.stringify(collision.boxes));
        }
        def.boxesSource = collision.evidence?.grade || 'measured';
        def.boxesIncomplete = collision.complete === false;
        def.needsExactBoxCheck = true;
      }
      if (connectors && typeof connectors === 'object') {
        for (const [f, val] of Object.entries(connectors)) {
          if (Array.isArray(val)) {
            def[f] = JSON.parse(JSON.stringify(val));
          }
        }
      }
    }
  }

  for (const def of Object.values(out)) {
    if (Array.isArray(def.boxes) && def.boxes.length > 0) {
      def.needsExactBoxCheck = true;
    }
  }

  return out;
}

/**
 * 目录接口冲突报告：同名连接器字段在两套来源里都存在且不一致时列出。
 * 供 `catalog-audit` / 测试使用——静默覆盖正是「已知硬冲突」长期没被发现的原因。
 */
export function catalogInterfaceConflicts(ext = {}, curated = {}) {
  const rows = [];
  for (const id of Object.keys(curated)) {
    const e = ext[id], c = curated[id];
    if (!e || !c) continue;
    // 接口特征：扩展目录有、精选目录没有 → 必须出现在冲突账里，不能静默消失
    if (c.interfaces === undefined && e.interfaces !== undefined) {
      const n = Array.isArray(e.interfaces) ? e.interfaces.length : 1;
      rows.push({ id, field: 'interfaces', kind: 'dropped-from-measured', detail: '实测 ' + n + ' 条接口特征未进入精选目录（运行期按 undecided 处理，不得回退为通过）' });
    } else if (Array.isArray(c.interfaces) && Array.isArray(e.interfaces) && JSON.stringify(c.interfaces) !== JSON.stringify(e.interfaces)) {
      rows.push({ id, field: 'interfaces', kind: 'value-conflict', detail: '精选目录 ' + c.interfaces.length + ' 条 vs 实测 ' + e.interfaces.length + ' 条' });
    }
    for (const f of MEASURED_CONNECTOR_FIELDS) {
      const measured = Array.isArray(e[f]) && e[f].length ? e[f] : null;
      if (!measured) continue;
      if (typeof c[f] === 'number') { rows.push({ id, field: f, kind: 'type-collision', detail: `精选目录用数字 ${c[f]} 表示数量，实测是 ${measured.length} 个坐标` }); continue; }
      if (Array.isArray(c[f]) && c[f].length) {
        const same = c[f].length === measured.length && c[f].every((v, i) => JSON.stringify(v) === JSON.stringify(measured[i]));
        if (!same) rows.push({ id, field: f, kind: 'value-conflict', detail: `精选目录 ${c[f].length} 条 vs 实测 ${measured.length} 条` });
      }
    }
  }
  return rows;
}

/**
 * **坐标字段的坐标系冲突**报告：哪些件的坐标类字段因两套目录**外形本身有分歧**
 * （`measuredFrame() === 'mismatch'`）而**没有被继承**。
 *
 * 判据是 `mismatch`，**不是** `h` 不一致：
 *   · `h` 不一致但 size 相同（18677 / 2444 / 60623 / 4274）→ 坐标可**重锚**，照常继承
 *     （见 `frameShiftPlates`）。它们不出现在本表里是**正确的**，不是漏报。
 *   · `size` 互转置（`'rotated'`，如 63868）→ 坐标有效、只需换轴，也照常继承。
 *   · 只有 `'mismatch'`（两套目录对零件外形本身有分歧）才真的没有可信网格。
 *
 * 字段清单与 `COORD_INHERITED_FIELDS` 一致，**不含** `subGrid`（布尔标记，不是坐标；
 * 早期误列导致 4 件"假降级"，已修正）。
 *
 * 为什么必须单列：这类"没继承"是**有意的降级**，代价是少几个实测凸点。若静默跳过，
 * 下游看到的就是"这件没有凸点数据"，与"它本来就没有凸点"无法区分。
 *
 * @returns {Array<{id:string, fields:string[], reason:string, curatedSize:any, autoSize:any,
 *                  curatedH:any, autoH:any, dropped:object}>}
 */
export function catalogInterfaceFrameConflicts(ext = {}, curated = {}) {
  const rows = [];
  for (const id of Object.keys(curated)) {
    const e = ext[id], c = curated[id];
    if (!e || !c) continue;
    const frame = measuredFrame(e, c);
    if (frame === 'same' && e.h === c.h) continue;   // 坐标系一致，不存在降级
    const dropped = {};
    for (const f of COORD_INHERITED_FIELDS) {
      if (c[f] !== undefined || e[f] === undefined) continue;
      const declaredEmpty = Array.isArray(e[f]) && e[f].length === 0;
      if (declaredEmpty) continue;                   // 「实测为无」仍被继承，不算降级
      dropped[f] = e[f];
    }
    if (!Object.keys(dropped).length) continue;
    const reasons = [];
    if (frame !== 'same') reasons.push(`size ${JSON.stringify(c.size)} vs ${JSON.stringify(e.size)}（${frame}）`);
    if (e.h !== c.h) reasons.push(`h ${c.h} vs ${e.h}`);
    rows.push({
      id, fields: Object.keys(dropped), reason: reasons.join('；'),
      curatedSize: c.size, autoSize: e.size, curatedH: c.h, autoH: e.h, dropped,
    });
  }
  return rows;
}
