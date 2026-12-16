/**
 * @fileoverview 「自动可见件识别」纯函数内核（零 I/O、零随机、零时间戳，供 `tools/visible-parts.mjs`
 * 与修复/规划类调用方使用）。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * 给定一份模型与一份合并目录，回答一件事：**哪些零件在模型几何的六个正交视角里能被看见**，
 * 并把结论分成三档，供「锁定保护」直接消费：
 *
 * | 档位        | 含义                                                     | 可否被修复器移动/删除 |
 * |-------------|----------------------------------------------------------|------------------------|
 * | `visible`   | 至少一个视角里，本件正面（最靠前且不并列）像素 ≥ `minPixels` | 锁死（画面里看得见）    |
 * | `uncertain` | 露边、并列遮挡、低像素、缺件、姿态无法解算、退化栅格       | **同样锁死**（保守）    |
 * | `hidden`    | 所有视角里都被别的零件严实挡在前面，且自身投影面积够大      | 允许改动               |
 *
 * **三档里只有 `hidden` 是「可以动」的**，这就是整套模块的安全方向：判不准的一律进锁定集合，
 * 绝不因为「没算出来」就把零件交给修复器删掉（对应 AGENTS.md 第 4 条铁律的防锚定精神：
 * 不许凭一句 `"status": "proven"` 或一个空锁定表就推翻可见特征）。
 *
 * ── 为什么是几何而不是照片分割（边界，必须先读）────────────────────────────
 * 本模块**只读模型几何 + 目录尺寸**，完全不读照片、不跑视觉模型、不做任何像素分割。
 * 它给出的「可见」= **该模型自身多个正交视角下的深度遮挡结论**，不是「在用户实拍照片里一定看得见」。
 * 因此：
 *   · 它可以回答「这件的六个面是否都被别的零件挡死」（几何可证）；
 *   · 它**不能**回答「实拍照片里这个颜色的零件到底是不是这件」（那要 `brickkit diff` 与照片）。
 * 任何调用方都不得把本模块的结论包装成「照片分割结果」或「实物可见性证据」——
 * 那是伪造证据，而不是复用几何。
 *
 * ── 复用清单（本模块只做「归属 + 分档」，不另立几何判据）─────────────────────
 *   · **零件实体几何**：`core.partBoxes`（多盒 / 空心 / 支架竖臂 / 斜面台阶 / 拱洞 / SNOT 六向 /
 *     实例 `pose` 关节姿态全部在里面）。本模块**不写任何零件形状规则**，也不碰整格占用表。
 *   · **静态斜装与机关默认姿态**：`geom/angled-subassembly.js` 的 `isAngledRestSpec` +
 *     `transformBoxesToObbs` + `obbToAabb`（世界 AABB → 米制 OBB → 绕 pivot/axis 转 → 外接 AABB），
 *     角度取 `mechanism-pose.initialJointValue`（`pose > default > restAngle > range[0]`，
 *     与查看器/编辑器/图纸宿主的「屏幕 = 几何校验」同一条口径）。
 *     **不复刻**旋转数学、不手算角度、不读 `restAngle` 以外的私有约定。
 *     注意：`transformBoxesToObbs` 返回的是旋转后 OBB 的**外接 AABB**，比真实斜件略胖——
 *     这是保守方向（只会多挡、不会漏挡），并被计入 `approximations`。
 *   · **相机与像素投影口径**：与 `cpu-raster.computeModelOrthoProjection` 逐字同源——
 *     `az=0` 从 +z 看向原点（`-x` 在画面左、`+x` 在画面右）、`el` 抬俯、`|el| ≥ 89.9` 夹到 89.9、
 *     米制单位 `y_metric = y_plate × PLATE`、`hw/hh` 取整体 AABB 八角的屏幕半宽高再做宽高比适配、`pad` 留边。
 *     `test/general-visibility.test.mjs` 用同一份 `projectModelBoxesOrtho` 的 mask 逐像素比对，
 *     任何一侧改了相机约定都会立刻红。
 *   · **锁定格式**：`visibilityLocks()` 的产物可以直接喂给 `repair-visible.resolveLocks(model, { locked })`
 *     与 `tools/repair-visible.mjs --lock-file`（两者都接受 `["p1", ...]` 或 `{ "locked": [...] }`）。
 *
 * ── 与 `cpu-raster` 的差别（为什么不能直接拿它的输出）──────────────────────
 * `cpu-raster.projectModelBoxesOrtho` 只输出 `mask / rgb / rgba`：**没有像素归属**。
 * 「谁挡住了谁」必须知道每个像素的最前件是谁，而且**并列时必须知道有好几个件并列**。
 * 单 z-buffer 只能记住一个赢家，第二/第三名会被丢掉（三件完全同位时第三件会被误判 hidden，
 * 而 hidden 是本模块唯一允许修复器动手的档位）。所以本模块走**三遍法**：
 *   ① 全局最近深度 → ② 逐件达成计数 → ③ 归属结算（唯一达成 = front，多方达成 = tie）。
 * 同一套像素还统计**投影覆盖**（`coverage`，与该件是否被挡住无关），三者关系：
 *   `coverage = front + tie + 被别的零件严格挡住的那部分`（同一视角内恒成立）。
 *
 * ── 保守与近似（诚实声明）───────────────────────────────────────────────────
 *   1. **AABB 近似**：遮挡判定用零件的世界 AABB（多盒仍是盒），不是真实网格。
 *      对斜面/拱/支架这类目录盒本身就是保守近似的件，`hidden` 结论只可能「多判隐藏」而不会漏判——
 *      因此本模块在 **`hidden` 上仍加了双重证据门槛**（投影覆盖 ≥ `minPixels`，且任何视角都
 *      没有被判为并列），并在 `approximations` 里逐条列出用了 AABB / 外接 AABB 的件。
 *   2. **并列遮挡**：两个零件在同一像素上的深度差 ≤ `tieEps` 时，该像素**不计入任何一方的
 *      `frontPixels`**，只进 `tiePixels`。判不准就不算看见——这正是「同位遮挡」测试要的口径。
 *   3. **缺件 / 目录异常**：模型引用了目录里没有的件号、或 `partBoxes` 抛错（支架缺 vH/dir、
 *      pose 未登记…）时，该件**不参与栅格**（因此也不会去遮挡别人）→ 归 `uncertain`。
 *      这会让别的件偏「更可见」，是安全方向（多锁）。
 *   4. **姿态无法解算**：机关/子组件声明了非零角但 `pivot/axis` 不合法 → 该组零件归 `uncertain`，
 *      绝不用装配态几何冒充静态角几何。
 *   5. **退化栅格**：某视角一个像素都没画出来（视角符号错、模型极小）→ 该视角记为
 *      `degenerate: true` 并**不参与**「hidden」判定；全部视角都退化时全体归 `uncertain`。
 *   6. **不锁空 / 不全锁**：只要有零件几何解不出来就一定有 `uncertain`，不可能悄悄返回空锁定表；
 *      反之 `hidden` 需要正面证据（`coverage ≥ minPixels`），不会把整模型一键判成可见。
 *
 * ── 输入不可变 ──────────────────────────────────────────────────────────────
 * 只读 `model` / `catalog` / `opts`：不写字段、不排序入参数组、不删不改零件对象。
 * 连续调用同一份输入必须得到逐字节相同的报告（无时间戳、无随机、Map 迭代序稳定）。
 */

import { PLATE, partBoxes } from '../core.js';
import { initialJointValue } from '../mechanism-pose.js';
import {
  isAngledRestSpec,
  obbToAabb,
  transformBoxesToObbs,
} from '../geom/angled-subassembly.js';

/** 报告 `format` 标识（与模型 `format: "brickbuild"` 区分开）。 */
export const VISIBILITY_FORMAT = 'brickkit-visible-parts';
/** 报告契约版本：字段增删必须同步 `docs/general-visibility.md` 与 `test/general-visibility.test.mjs`。 */
export const VISIBILITY_VERSION = '1.0';

/** 判定档位（顺序即报告 `counts` 与分档的固定优先级）。 */
export const VISIBILITY_STATUSES = Object.freeze(['visible', 'hidden', 'uncertain']);

/**
 * 判定理由（`perPart[id].reason`）。前三个是「真的看见了 / 真的没看见」，
 * 其余全部是**不确定**——不确定也必须进锁定集合，这是本模块的安全方向。
 * 中文名供 CLI 与文档共用同一份口径（`REASON_LABELS`）。
 */
export const VISIBILITY_REASONS = Object.freeze([
  'frontmost',        // visible：至少一个视角里是最前件且像素数达标
  'fully-occluded',   // hidden：所有视角都被严实挡住（且投影面积够大）
  'edge-exposed',     // uncertain：露边——有正面像素但少于 minPixels
  'occlusion-tie',    // uncertain：并列遮挡——正面像素差在容差内，归属判不准
  'sub-pixel',        // uncertain：六个视角的投影覆盖都太小（亚像素），无法证明被藏住
  'missing-part',     // uncertain：件号不在目录里
  'part-schema',      // uncertain：partBoxes 抛错（目录 schema 缺陷 / pose 未登记）
  'no-geometry',      // uncertain：occupies:false 或解析出 0 个实体盒
  'pose-unresolved',  // uncertain：机关/子组件声明了非零角但 pivot/axis 不合法
  'empty-frame',      // uncertain：所有视角都没画出任何像素（退化栅格）
]);

/** 理由的中文名（报告与文档共用；新增理由必须同时补这里）。 */
export const REASON_LABELS = Object.freeze({
  frontmost: '最前件（正面像素达标）',
  'fully-occluded': '所有视角均被其它零件严实遮挡',
  'edge-exposed': '露边（正面像素不足 minPixels）',
  'occlusion-tie': '并列遮挡（同位深度，归属不确定）',
  'sub-pixel': '亚像素（投影覆盖过小，无法证明被藏住）',
  'missing-part': '件号不在目录中',
  'part-schema': '目录 schema / pose 无法生成实体盒',
  'no-geometry': '该件没有实体几何（occupies:false 或空盒）',
  'pose-unresolved': '静态斜装/机关角度无法解算',
  'empty-frame': '退化栅格（无任何像素）',
});

/**
 * 默认视角 = 六面正交。方位角沿用 BrickKit 惯例：`az=0` 从 +z 看（正面）、`90` 从 +x（右）、
 * `180` 背、`270` 左；俯仰 `|el| ≥ 89.9` 会被夹到 89.9（与 `cpu-raster` 同一夹取，避免相机基退化）。
 * 顶/底用 `±89.9` 而不是 `±90`：两者都要求「正上方/正下方」，但夹取后的基向量是确定的。
 */
export const DEFAULT_VIEWS = Object.freeze([
  Object.freeze({ az: 0, el: 0 }),
  Object.freeze({ az: 90, el: 0 }),
  Object.freeze({ az: 180, el: 0 }),
  Object.freeze({ az: 270, el: 0 }),
  Object.freeze({ az: 0, el: 89.9 }),
  Object.freeze({ az: 0, el: -89.9 }),
]);

/** 栅格尺寸与视角数硬上限（纯 CPU 光栅，必须有界；触界直接报错而不是偷偷截断）。 */
export const LIMITS = Object.freeze({
  minResolution: 16,
  maxResolution: 256,
  maxPixels: 256 * 256,
  maxViews: 24,
  defaultResolution: 128,
  defaultMinPixels: 4,
  defaultPad: 0.08,
});

/** 并列遮挡的深度容差：视角深度跨度的 0.4%（下限 1e-6 米制格）。0.4% 远小于 1 片（0.4 格）的 1/10。 */
const TIE_EPS_RATIO = 0.004;
const TIE_EPS_FLOOR = 1e-6;

/* ───────────────────────── 入参校验（非法输入必须早失败） ───────────────────────── */

const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

function requireFinite(value, name, { min, max } = {}) {
  if (!isFiniteNumber(value)) throw new TypeError(`detectVisibleParts: ${name} 必须是有限数字（收到 ${JSON.stringify(value)}）`);
  if (min !== undefined && value < min) throw new RangeError(`detectVisibleParts: ${name} 必须 ≥ ${min}（收到 ${value}）`);
  if (max !== undefined && value > max) throw new RangeError(`detectVisibleParts: ${name} 必须 ≤ ${max}（收到 ${value}）`);
  return value;
}

/** 目录：既接受 `{ parts: { "3001": def } }`，也接受不带外层 `parts` 的件号表本身。 */
function resolveCatalogParts(catalog) {
  if (!catalog || typeof catalog !== 'object') {
    throw new TypeError('detectVisibleParts: catalog 必须是对象（{ parts: {...} } 或件号表本身）');
  }
  if (catalog.parts && typeof catalog.parts === 'object') return catalog.parts;
  const keys = Object.keys(catalog);
  if (keys.length && keys.every((k) => catalog[k] && typeof catalog[k] === 'object')) return catalog;
  throw new TypeError('detectVisibleParts: catalog 缺少可用的 parts 表（需要 { parts: { "<件号>": def } }）');
}

function normalizeResolution(resolution) {
  const { minResolution, maxResolution, maxPixels, defaultResolution } = LIMITS;
  if (resolution === undefined || resolution === null) {
    return { w: defaultResolution, h: defaultResolution };
  }
  let w, h;
  if (isFiniteNumber(resolution)) {
    w = resolution; h = resolution;
  } else if (typeof resolution === 'object' && !Array.isArray(resolution)) {
    w = resolution.w ?? resolution.width ?? resolution.h ?? resolution.height;
    h = resolution.h ?? resolution.height ?? resolution.w ?? resolution.width;
  } else {
    throw new TypeError('detectVisibleParts: resolution 必须是正整数边长或 { w, h }');
  }
  if (!Number.isInteger(w) || !Number.isInteger(h)) {
    throw new TypeError(`detectVisibleParts: resolution 的宽高必须是整数（收到 w=${JSON.stringify(w)}, h=${JSON.stringify(h)}）`);
  }
  if (w < minResolution || h < minResolution || w > maxResolution || h > maxResolution) {
    throw new RangeError(`detectVisibleParts: resolution 每边必须在 ${minResolution}..${maxResolution} 之间（收到 ${w}×${h}）`);
  }
  if (w * h > maxPixels) {
    throw new RangeError(`detectVisibleParts: resolution 像素总数不得超过 ${maxPixels}（收到 ${w}×${h} = ${w * h}）`);
  }
  return { w, h };
}

function normalizeViews(views) {
  if (views === undefined || views === null) return DEFAULT_VIEWS.map((v) => ({ az: v.az, el: v.el }));
  if (!Array.isArray(views)) throw new TypeError('detectVisibleParts: views 必须是 { az, el } 数组');
  if (views.length === 0) throw new RangeError('detectVisibleParts: views 不能是空数组（没有视角就没有可见性结论）');
  if (views.length > LIMITS.maxViews) {
    throw new RangeError(`detectVisibleParts: views 最多 ${LIMITS.maxViews} 个（收到 ${views.length}）`);
  }
  return views.map((v, i) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new TypeError(`detectVisibleParts: views[${i}] 必须是 { az, el } 对象`);
    if (!isFiniteNumber(v.az)) throw new TypeError(`detectVisibleParts: views[${i}].az 必须是有限数字（收到 ${JSON.stringify(v.az)}）`);
    if (!isFiniteNumber(v.el)) throw new TypeError(`detectVisibleParts: views[${i}].el 必须是有限数字（收到 ${JSON.stringify(v.el)}）`);
    return { az: v.az, el: v.el };
  });
}

function normalizeOptions(opts) {
  if (opts === undefined || opts === null) opts = {};
  if (typeof opts !== 'object' || Array.isArray(opts)) throw new TypeError('detectVisibleParts: opts 必须是对象');
  const minPixels = opts.minPixels === undefined
    ? LIMITS.defaultMinPixels
    : (() => {
      const n = opts.minPixels;
      if (!Number.isInteger(n)) throw new TypeError(`detectVisibleParts: minPixels 必须是整数（收到 ${JSON.stringify(n)}）`);
      if (n < 1) throw new RangeError(`detectVisibleParts: minPixels 必须 ≥ 1（收到 ${n}；0 会让「一颗像素都没露」也算看见）`);
      return n;
    })();
  const pad = opts.pad === undefined ? LIMITS.defaultPad : requireFinite(opts.pad, 'pad', { min: 0, max: 0.5 });
  return {
    views: normalizeViews(opts.views),
    minPixels,
    pad,
    resolution: normalizeResolution(opts.resolution),
  };
}

/* ───────────────────── 几何采集：partBoxes + 静态斜装/机关默认姿态 ───────────────────── */

/**
 * 收集「零件 → 姿态声明」：机关取 `initialJointValue`（屏幕口径），子组件取 `restAngle`。
 *
 * 为什么不直接用 `buildPartToRestMap`：那个映射只认 `restAngle`，而**显示姿态**的
 * 唯一口径是 `initialJointValue(mech)`（`pose > default > restAngle > range[0]`，见
 * mechanism-pose.js 头注释）。可见性是「屏幕上能不能看见」，所以角度必须取显示口径；
 * 但旋转数学仍**完全复用** `transformBoxesToObbs`（不另写一份 Rodrigues）。
 * 两者在 `restAngle` 存在且无 `pose/default` 时数值一致——也就是 `validate` 判几何的那个姿态。
 */
function collectPoseSpecs(model) {
  const specs = [];
  const unresolved = new Set();
  const mechanisms = Array.isArray(model?.mechanisms) ? model.mechanisms : [];
  for (const m of mechanisms) {
    if (!m || typeof m !== 'object') continue;
    const ids = Array.isArray(m.parts) ? m.parts.filter((id) => typeof id === 'string' && id) : [];
    if (!ids.length) continue;
    // removable / slide 等没有「斜装角」语义，装配态即显示态（拆下/滑出是交互而非静显）。
    if (m.type !== undefined && m.type !== 'hinge') continue;
    let angle;
    try {
      angle = initialJointValue(m);
    } catch {
      for (const id of ids) unresolved.add(id);
      continue;
    }
    if (!isFiniteNumber(angle)) { for (const id of ids) unresolved.add(id); continue; }
    if (Math.abs(angle) <= 1e-4) continue;                     // 0 度 = 装配态，无需变换
    const spec = { id: m.id ?? null, type: 'hinge', parts: ids, pivot: m.pivot, axis: m.axis, restAngle: angle };
    if (!isAngledRestSpec(spec)) {                             // 缺 pivot/axis：几何搬不过去
      for (const id of ids) unresolved.add(id);
      continue;
    }
    specs.push(spec);
  }
  const subs = Array.isArray(model?.subassemblies) ? model.subassemblies : [];
  for (const s of subs) {
    if (!s || typeof s !== 'object') continue;
    const ids = Array.isArray(s.parts) ? s.parts.filter((id) => typeof id === 'string' && id) : [];
    if (!ids.length) continue;
    if (isAngledRestSpec(s)) { specs.push({ ...s, type: 'subassembly' }); continue; }
    if (isFiniteNumber(s.restAngle) && Math.abs(s.restAngle) > 1e-4) {
      for (const id of ids) unresolved.add(id);                // 声明了角度却没法用
    }
  }
  return { specs, unresolved };
}

/** 世界 AABB（x/z 格、y 片）列表 → 米制 AABB 列表（y 乘 PLATE，与 cpu-raster 同一单位制）。 */
function toMetricBoxes(boxes) {
  const out = [];
  for (const b of boxes) {
    if (!b) continue;
    const { x0, x1, y0, y1, z0, z1 } = b;
    if (![x0, x1, y0, y1, z0, z1].every(isFiniteNumber)) continue;
    out.push([x0, x1, y0 * PLATE, y1 * PLATE, z0, z1]);
  }
  return out;
}

/** 把一件的世界 AABB 按静态斜装声明搬到显示姿态，再取外接 AABB（保守：只会更胖）。 */
function applyPoseSpec(boxes, spec) {
  if (!spec) return boxes;
  const asBags = boxes.map((b) => ({ x0: b[0], x1: b[1], y0: b[2] / PLATE, y1: b[3] / PLATE, z0: b[4], z1: b[5] }));
  const obbs = transformBoxesToObbs(asBags, spec);
  return obbs.map((obb) => {
    const a = obbToAabb(obb);
    return [a.x0, a.x1, a.y0 * PLATE, a.y1 * PLATE, a.z0, a.z1];
  });
}

/**
 * 逐件解析实体几何。**任何解不出来的件都带 `issue`（→ uncertain）**，绝不静默当作「没有几何」
 * 或「几何为零」继续往下算。
 *
 * @returns {{items: Array<{id:string,part:string,index:number,boxes:number[][],issue:string|null,poseId:string|null,detail:string|null}>, approximations:string[]}}
 */
function collectGeometry(model, catalogParts) {
  const { specs, unresolved } = collectPoseSpecs(model);
  const poseByPart = new Map();
  for (const spec of specs) {
    for (const id of spec.parts) if (!poseByPart.has(id)) poseByPart.set(id, spec);
  }
  const items = [];
  const approximations = [];
  const seen = new Set();
  const parts = model.parts;

  for (let index = 0; index < parts.length; index++) {
    const p = parts[index];
    if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id) {
      throw new TypeError(`detectVisibleParts: model.parts[${index}] 必须是带字符串 id 的零件对象`);
    }
    if (seen.has(p.id)) throw new TypeError(`detectVisibleParts: 零件 id 重复（${p.id}），无法把像素归属到唯一零件`);
    seen.add(p.id);

    const base = { id: p.id, part: String(p.part ?? ''), index, boxes: [], issue: null, poseId: null, detail: null };
    const def = catalogParts[base.part];
    if (!def) {
      items.push({ ...base, issue: 'missing-part' });
      continue;
    }
    if (unresolved.has(p.id)) {
      items.push({ ...base, issue: 'pose-unresolved' });
      continue;
    }
    let world;
    try {
      world = partBoxes(p, def);
    } catch (e) {
      items.push({ ...base, issue: 'part-schema', detail: e?.message ? String(e.message) : null });
      continue;
    }
    if (!Array.isArray(world) || world.length === 0) {
      items.push({ ...base, issue: 'no-geometry' });
      continue;
    }
    let metric = toMetricBoxes(world);
    if (!metric.length) {
      items.push({ ...base, issue: 'no-geometry', detail: '所有盒都含非有限数值' });
      continue;
    }
    const spec = poseByPart.get(p.id) || null;
    if (spec) {
      metric = applyPoseSpec(metric, spec);
      approximations.push(`${p.id}: 按${spec.type === 'hinge' ? '机关' : '子组件'}默认角 ${spec.restAngle}° 旋转后取外接 AABB`);
    }
    items.push({ ...base, boxes: metric, poseId: spec ? (spec.id ?? spec.type) : null });
  }
  return { items, approximations };
}

/* ───────────────────────── 正交相机（与 cpu-raster 逐字同源） ───────────────────────── */

/**
 * 构建一个视角的正交相机：世界中心、屏幕基向量、视轴、页面适配后的半宽高，以及
 * `project(x, y, z) → [px, py, depth]`（y 已乘 PLATE，单位=格）。
 * `depth` 越大越靠近相机（与 cpu-raster 的 z-buffer 同号）。
 */
function computeFrame(boxList, view, { w, h, pad }) {
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  for (const b of boxList) {
    if (b[0] < minX) minX = b[0];
    if (b[1] > maxX) maxX = b[1];
    if (b[2] < minY) minY = b[2];
    if (b[3] > maxY) maxY = b[3];
    if (b[4] < minZ) minZ = b[4];
    if (b[5] > maxZ) maxZ = b[5];
  }
  if (!(minX <= maxX && minY <= maxY && minZ <= maxZ)) return null;

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;

  const clampedEl = Math.abs(view.el) >= 89.9 ? Math.sign(view.el || 1) * 89.9 : view.el;
  const a = (view.az * Math.PI) / 180;
  const e = (clampedEl * Math.PI) / 180;

  const dir = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
  const X_cam = [Math.cos(a), 0, -Math.sin(a)];
  const Y_cam = [-Math.sin(a) * Math.sin(e), Math.cos(e), -Math.cos(a) * Math.sin(e)];
  const uAxis = X_cam;
  const vAxis = Y_cam;
  const wAxis = dir;

  let hw = 0, hh = 0, dMin = Infinity, dMax = -Infinity;
  for (let i = 0; i < 8; i++) {
    const kx = (i & 1) ? maxX : minX;
    const ky = (i & 2) ? maxY : minY;
    const kz = (i & 4) ? maxZ : minZ;
    const dx = kx - cx, dy = ky - cy, dz = kz - cz;
    const px = dx * uAxis[0] + dy * uAxis[1] + dz * uAxis[2];
    const py = dx * vAxis[0] + dy * vAxis[1] + dz * vAxis[2];
    const pd = dx * wAxis[0] + dy * wAxis[1] + dz * wAxis[2];
    hw = Math.max(hw, Math.abs(px));
    hh = Math.max(hh, Math.abs(py));
    if (pd < dMin) dMin = pd;
    if (pd > dMax) dMax = pd;
  }
  if (hw <= 1e-6) hw = 1;
  if (hh <= 1e-6) hh = 1;

  const ar = w / Math.max(1, h);
  if (ar > hw / hh) hw = hh * ar;
  else hh = hw / ar;

  hw *= (1 + pad);
  hh *= (1 + pad);

  const project = (x, y, z) => {
    const dx = x - cx, dy = y - cy, dz = z - cz;
    const xc = dx * uAxis[0] + dy * uAxis[1] + dz * uAxis[2];
    const yc = dx * vAxis[0] + dy * vAxis[1] + dz * vAxis[2];
    const depth = dx * wAxis[0] + dy * wAxis[1] + dz * wAxis[2];
    return [(xc / hw + 1) * 0.5 * w, (1 - yc / hh) * 0.5 * h, depth];
  };

  const depthSpan = Number.isFinite(dMin) && Number.isFinite(dMax) ? Math.abs(dMax - dMin) : 0;
  return {
    project,
    center: [cx, cy, cz],
    dir,
    hw,
    hh,
    depthEps: Math.max(TIE_EPS_FLOOR, depthSpan * TIE_EPS_RATIO),
  };
}

/** 立方体的 6 个面（每个 4 个角，顺序与 cpu-raster 的正面三角形同向；orthographic 下朝向不影响覆盖）。 */
function boxQuads(b) {
  const [x0, x1, y0, y1, z0, z1] = b;
  return [
    [[x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0]],
    [[x0, y0, z1], [x0, y0, z0], [x0, y1, z0], [x0, y1, z1]],
    [[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]],
    [[x0, y0, z1], [x1, y0, z1], [x1, y0, z0], [x0, y0, z0]],
    [[x1, y0, z1], [x0, y0, z1], [x0, y1, z1], [x1, y1, z1]],
    [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]],
  ];
}

/* ───────────────────────── 单视角：深度归属（三遍法） ───────────────────────── */

/**
 * 把一个视角里每个零件的每个盒子投影成屏幕三角形（每盒 6 面 × 2 三角形 = 12 个）。
 *
 * 为什么先预投影再分三遍填充：归属判定需要**全局最近深度**，而「谁在最前」只有在所有
 * 零件的深度都算出来之后才知道。预投影一次、填三遍，比每遍重算投影便宜得多。
 *
 * @returns {Array<Float64Array>} 每个零件一个扁平数组，每 9 个数 = 一个三角形（x0,y0,d0, x1,y1,d1, x2,y2,d2）
 */
function buildScreenTriangles(items, project) {
  const out = [];
  for (const item of items) {
    const verts = [];
    for (const b of item.boxes) {
      for (const quad of boxQuads(b)) {
        const s0 = project(quad[0][0], quad[0][1], quad[0][2]);
        const s1 = project(quad[1][0], quad[1][1], quad[1][2]);
        const s2 = project(quad[2][0], quad[2][1], quad[2][2]);
        const s3 = project(quad[3][0], quad[3][1], quad[3][2]);
        verts.push(s0[0], s0[1], s0[2], s1[0], s1[1], s1[2], s2[0], s2[1], s2[2]);
        verts.push(s0[0], s0[1], s0[2], s2[0], s2[1], s2[2], s3[0], s3[1], s3[2]);
      }
    }
    out.push(Float64Array.from(verts));
  }
  return out;
}

/**
 * 三角形填充器：对每个落在三角形内的像素调用 `cb(像素下标, 深度)`。
 *
 * 深度用重心坐标线性插值（正交投影下深度对屏幕坐标是仿射的，所以插值是**精确**的，不是近似）。
 */
function fillTriangles(tris, w, h, cb, offX = 0, offY = 0) {
  const n = tris.length;
  const xHi = offX + w - 1;
  const yHi = offY + h - 1;
  for (let o = 0; o + 8 < n; o += 9) {
    const x0 = tris[o], y0 = tris[o + 1], z0 = tris[o + 2];
    const x1 = tris[o + 3], y1 = tris[o + 4], z1 = tris[o + 5];
    const x2 = tris[o + 6], y2 = tris[o + 7], z2 = tris[o + 8];
    const minPx = Math.max(offX, Math.floor(Math.min(x0, x1, x2)));
    const maxPx = Math.min(xHi, Math.floor(Math.max(x0, x1, x2)));
    const minPy = Math.max(offY, Math.floor(Math.min(y0, y1, y2)));
    const maxPy = Math.min(yHi, Math.floor(Math.max(y0, y1, y2)));
    if (minPx > maxPx || minPy > maxPy) continue;
    const det = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    if (Math.abs(det) < 1e-9) continue;                 // 退化三角形（零面积件）不产生像素
    const invDet = 1 / det;
    for (let py = minPy; py <= maxPy; py++) {
      const cyP = py + 0.5;
      const row = (py - offY) * w;
      for (let px = minPx; px <= maxPx; px++) {
        const cxP = px + 0.5;
        const t0 = ((x1 - cxP) * (y2 - cyP) - (y1 - cyP) * (x2 - cxP)) * invDet;
        const t1 = ((x2 - cxP) * (y0 - cyP) - (y2 - cyP) * (x0 - cxP)) * invDet;
        const t2 = 1 - t0 - t1;
        if (t0 >= -1e-4 && t1 >= -1e-4 && t2 >= -1e-4) {
          cb(row + (px - offX), t0 * z0 + t1 * z1 + t2 * z2);
        }
      }
    }
  }
}

/**
 * 单视角归属（三遍法）。这是整个模块唯一需要「精确」的地方，所以宁可多扫两遍也不做近似：
 *
 *   ① **全局最近深度**：`maxDepth[i]` = 该像素上所有零件所有面的最大深度（正交深度越大越靠前）；
 *   ② **达成计数**：对每个零件统计它在该像素上「是否也达到了全局最近深度」（容差 `depthEps`），
 *      累加进 `achieve[i]`；同一遍顺手统计每个零件的投影覆盖 `coverage`（与遮挡无关）；
 *   ③ **归属结算**：再扫一遍，`achieve[i] === 1` 的像素是**唯一**归属（→ `front`），
 *      `achieve[i] ≥ 2` 的像素是**并列遮挡**（→ 每个达成者都记一笔 `tie`，谁也不记 `front`）。
 *
 * 为什么不能只用一个 z-buffer 记 owner：z-buffer 只能留下一个赢家，第二、第三名会被丢掉，
 * 于是「三件完全同位」里的第三件会被人当 hidden——而 hidden 恰恰是本模块唯一允许修复器动手的档位，
 * 这种假阴性直接等于「把可见零件交给删除候选」。三遍法把「并列」变成一等公民，代价是 3 倍填充。
 *
 * 返回数组按 `items` 下标索引。
 *
 * @param {object} [out] 可选的逐像素输出缓冲（`projectVisibleOwners` 用；不传就一个字节都不多分配）：
 *   `out.owners` —— `Int32Array(w*h)`，结算时写入：唯一达成者 = 该件在 `items` 里的下标，
 *                   并列 = `-2`，背景保持调用方预填的 `-1`；
 *   `out.mask`   —— `Uint8Array(w*h)`，前景（含并列）= 1。
 *   这两个缓冲**不影响**任何计数，`front/tiePixels/coverage/filled` 与不传时逐字节相同。
 */
function rasterizeTrianglesOnGrid(tris, depthEps, rw, rh, offX, offY, out = null) {
  const n = rw * rh;
  const front = new Int32Array(tris.length);
  const tiePixels = new Int32Array(tris.length);
  const coverage = new Int32Array(tris.length);
  const mask = out && out.mask ? out.mask : null;
  const owners = out && out.owners ? out.owners : null;
  const targetIndex = out && Number.isInteger(out.targetIndex) ? out.targetIndex : -1;
  const targetTied = out && out.targetTied ? out.targetTied : null;
  const targetMask = out && out.targetMask ? out.targetMask : null;
  const groupInternalTie = out && out.groupInternalTie ? out.groupInternalTie : null;
  const maxDepth = new Float32Array(n).fill(-Infinity);
  const achieve = new Int32Array(n);
  const targetAchieve = targetMask ? new Int32Array(n) : null;

  // ① 全局最近深度
  for (const t of tris) {
    fillTriangles(t, rw, rh, (i, d) => { if (d > maxDepth[i]) maxDepth[i] = d; }, offX, offY);
  }

  // ② 每个零件的达成计数 + 投影覆盖（两套 stamp：一套判「这一遍是否已为某件记过」，一套判覆盖）
  const achieveStamp = new Int32Array(n).fill(-1);
  const coverStamp = new Int32Array(n).fill(-1);
  for (let idx = 0; idx < tris.length; idx++) {
    fillTriangles(tris[idx], rw, rh, (i, d) => {
      if (achieveStamp[i] !== idx && d >= maxDepth[i] - depthEps) {
        achieveStamp[i] = idx;
        achieve[i] += 1;
        if (targetAchieve && targetMask[idx]) targetAchieve[i] += 1;
      }
      if (coverStamp[i] !== idx) {
        coverStamp[i] = idx;
        coverage[idx] += 1;
      }
    }, offX, offY);
  }

  // ③ 归属结算：唯一达成者才算「看见」，多方达成一律并列
  const settleStamp = new Int32Array(n).fill(-1);
  let filled = 0;
  for (let i = 0; i < n; i++) {
    if (maxDepth[i] > -Infinity) {
      filled += 1;
      if (mask) mask[i] = 1;                 // 前景：有任意零件覆盖（含并列）
    }
  }
  for (let idx = 0; idx < tris.length; idx++) {
    fillTriangles(tris[idx], rw, rh, (i, d) => {
      if (settleStamp[i] === idx) return;
      if (d < maxDepth[i] - depthEps) return;
      settleStamp[i] = idx;
      const sole = achieve[i] === 1;
      if (sole) front[idx] += 1;
      else {
        tiePixels[idx] += 1;
        if (targetMask) {
          if (targetMask[idx] && targetAchieve[i] > 0) {
            if (targetAchieve[i] === achieve[i]) {
              if (groupInternalTie) groupInternalTie[i] = 1;
            } else if (targetTied) {
              targetTied[i] = 1;
            }
          }
        } else if (targetTied && idx === targetIndex) {
          targetTied[i] = 1;
        }
      }
      if (owners) owners[i] = sole ? idx : -2;  // 逐像素归属：唯一件 / 并列
    }, offX, offY);
  }

  return { front, tiePixels, coverage, filled, degenerate: filled === 0, depthEps };
}

function rasterizeView(items, view, cfg, out = null) {
  const { w, h } = cfg.resolution;
  const allBoxes = [];
  for (const it of items) for (const b of it.boxes) allBoxes.push(b);
  const frame = computeFrame(allBoxes, view, { w, h, pad: cfg.pad });
  if (!frame) {
    return {
      front: new Int32Array(items.length),
      tiePixels: new Int32Array(items.length),
      coverage: new Int32Array(items.length),
      filled: 0,
      degenerate: true,
      depthEps: 0,
    };
  }
  const tris = buildScreenTriangles(items, frame.project);
  return rasterizeTrianglesOnGrid(tris, frame.depthEps, w, h, 0, 0, out);
}

/* ───────────────────────── 主入口 ───────────────────────── */

/**
 * 同步识别模型里的可见件 / 隐藏件 / 不确定件。
 *
 * @param {object} model `.brick.json` 模型对象（只读；`parts` 必须带唯一字符串 `id`）
 * @param {object} catalog 目录（`{ parts: { "<件号>": def } }`，或件号表本身；只读）
 * @param {object} [opts]
 * @param {Array<{az:number,el:number}>} [opts.views] 视角列表，默认六面正交
 * @param {number} [opts.minPixels=4] 判为 `visible` 所需的「最前且不并列」像素数
 * @param {number|{w:number,h:number}} [opts.resolution=128] 栅格边长；每边 16..256 且总像素 ≤ 65536
 * @param {number} [opts.pad=0.08] 画面留边比例 0..0.5
 * @returns {{
 *   format: string, version: string,
 *   visibleIds: string[], hiddenIds: string[], uncertainIds: string[],
 *   perPart: Record<string, object>, views: Array<{az:number,el:number}>,
 *   counts: {parts:number,visible:number,hidden:number,uncertain:number},
 *   settings: object,
 *   degenerateViews: Array<{az:number,el:number}>,
 *   approximations: string[],
 *   notes: string[],
 * }}
 */
export function detectVisibleParts(model, catalog, opts = {}) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) {
    throw new TypeError('detectVisibleParts: model 必须是模型对象（含 parts 数组）');
  }
  if (!Array.isArray(model.parts)) {
    throw new TypeError('detectVisibleParts: model.parts 必须是数组');
  }
  const catalogParts = resolveCatalogParts(catalog);
  const cfg = normalizeOptions(opts);
  const { items, approximations } = collectGeometry(model, catalogParts);

  const rasterItems = items.filter((it) => !it.issue);
  const degenerateViews = [];
  /** index(item) → 每视角统计 */
  const perView = rasterItems.map(() => []);
  let totalFilled = 0;

  if (rasterItems.length) {
    for (const view of cfg.views) {
      const r = rasterizeView(rasterItems, view, cfg);
      totalFilled += r.filled;
      if (r.degenerate) degenerateViews.push({ az: view.az, el: view.el });
      for (let i = 0; i < rasterItems.length; i++) {
        perView[i].push({
          az: view.az,
          el: view.el,
          frontPixels: r.front[i],
          tiePixels: r.tiePixels[i],
          footprintPixels: r.coverage[i],
        });
      }
    }
  }

  const allViewsDegenerate = cfg.views.length > 0 && rasterItems.length > 0 && totalFilled === 0;
  const perPart = {};
  const visibleIds = [];
  const hiddenIds = [];
  const uncertainIds = [];
  const rasterIndexById = new Map(rasterItems.map((it, i) => [it.id, i]));

  for (const it of items) {
    let status;
    let reason;
    let views = [];
    let bestView = null;
    let frontPixels = 0, tiePixels = 0, footprintPixels = 0;

    if (it.issue) {
      status = 'uncertain';
      reason = it.issue;
    } else {
      const stats = perView[rasterIndexById.get(it.id)] || [];
      views = stats;
      for (const s of stats) {
        if (s.frontPixels > frontPixels) { frontPixels = s.frontPixels; bestView = { az: s.az, el: s.el }; }
        if (s.tiePixels > tiePixels) tiePixels = s.tiePixels;
        if (s.footprintPixels > footprintPixels) footprintPixels = s.footprintPixels;
      }
      if (allViewsDegenerate) { status = 'uncertain'; reason = 'empty-frame'; }
      else if (frontPixels >= cfg.minPixels) { status = 'visible'; reason = 'frontmost'; }
      else if (frontPixels > 0) { status = 'uncertain'; reason = 'edge-exposed'; }
      else if (tiePixels > 0) { status = 'uncertain'; reason = 'occlusion-tie'; }
      else if (footprintPixels >= cfg.minPixels) { status = 'hidden'; reason = 'fully-occluded'; }
      else { status = 'uncertain'; reason = 'sub-pixel'; }
    }

    perPart[it.id] = {
      id: it.id,
      part: it.part,
      index: it.index,
      status,
      reason,
      reasonLabel: REASON_LABELS[reason] ?? reason,
      poseId: it.poseId,
      detail: it.detail,
      frontPixels,
      tiePixels,
      footprintPixels,
      visibleRatio: footprintPixels > 0 ? +(frontPixels / footprintPixels).toFixed(4) : 0,
      bestView,
      boxes: it.boxes.length,
      views,
    };
    if (status === 'visible') visibleIds.push(it.id);
    else if (status === 'hidden') hiddenIds.push(it.id);
    else uncertainIds.push(it.id);
  }

  const notes = [];
  if (!rasterItems.length) {
    notes.push('模型里没有任何可栅格化的零件（全部缺件/无几何/姿态未解算），本报告不宣称任何零件被隐藏。');
  } else if (allViewsDegenerate) {
    notes.push('所有视角都没有画出任何像素（栅格退化），本报告不宣称任何零件被隐藏，全部归为 uncertain。');
  } else if (degenerateViews.length) {
    notes.push(`${degenerateViews.length} 个视角没有画出任何像素（退化），它们不参与 hidden 判定：${degenerateViews.map((v) => `${v.az}/${v.el}`).join(', ')}。`);
  }
  if (items.some((it) => it.issue)) {
    notes.push('存在无法解析几何的零件（缺件/目录 schema/姿态未解算），这些件不参与栅格、也不去遮挡别人，一律归 uncertain。');
  }
  notes.push('本报告只基于模型几何的正交深度遮挡，不是照片分割，也不代表实拍照片里的可见性。');

  return {
    format: VISIBILITY_FORMAT,
    version: VISIBILITY_VERSION,
    visibleIds,
    hiddenIds,
    uncertainIds,
    perPart,
    views: cfg.views.map((v) => ({ az: v.az, el: v.el })),
    counts: {
      parts: items.length,
      visible: visibleIds.length,
      hidden: hiddenIds.length,
      uncertain: uncertainIds.length,
    },
    settings: {
      minPixels: cfg.minPixels,
      resolution: { w: cfg.resolution.w, h: cfg.resolution.h },
      pad: cfg.pad,
      views: cfg.views.length,
      tieEpsRatio: TIE_EPS_RATIO,
    },
    degenerateViews,
    approximations,
    notes,
  };
}

/* ───────────────────────── 单视角逐像素归属（供 T6 用） ───────────────────────── */

/** 单视角像素尺寸：`w` / `h` 缺省 = 128；每边 16..256，总像素 ≤ 65536（与 `detectVisibleParts` 同一上限）。 */
function normalizePixelSize(opts) {
  const { minResolution, maxResolution, maxPixels, defaultResolution } = LIMITS;
  const pick = (v, name) => {
    if (v === undefined || v === null) return defaultResolution;
    if (!Number.isInteger(v)) {
      throw new TypeError(`projectVisibleOwners: ${name} 必须是整数（收到 ${JSON.stringify(v)}）`);
    }
    if (v < minResolution || v > maxResolution) {
      throw new RangeError(`projectVisibleOwners: ${name} 必须在 ${minResolution}..${maxResolution} 之间（收到 ${v}）`);
    }
    return v;
  };
  const w = pick(opts.w, 'w');
  const h = pick(opts.h, 'h');
  if (w * h > maxPixels) {
    throw new RangeError(`projectVisibleOwners: w×h 像素总数不得超过 ${maxPixels}（收到 ${w}×${h} = ${w * h}）`);
  }
  return { w, h };
}

/**
 * **单视角逐像素归属**：把「每个像素最前面是哪一件」做成一张索引图，供 T6 之类的下游
 * 在不重新实现栅格的前提下做像素级归因。
 *
 * 同步、纯函数、零 I/O；不修改入参；连续调用同一份输入得到逐字节相同的结果。
 *
 * ### 返回
 *
 * ```js
 * const { w, h, owners, ids, mask } = projectVisibleOwners(model, catalog, {
 *   az: 0, el: 0,     // 单视角；缺省 0 / 0
 *   w: 128, h: 96,    // 像素尺寸，可以非方形；缺省 128
 *   pad: 0.08,        // 画面留边；缺省 0.08（与 cpu-raster 一致）
 * });
 * ```
 *
 * | 字段 | 类型 | 含义 |
 * |---|---|---|
 * | `w` / `h` | `number` | 像素宽 / 像素高（= 入参归一化后的值） |
 * | `owners` | `Int32Array(w*h)` | 逐像素归属：`>= 0` = `ids` 的下标（零基，**唯一**最近件）；`-1` = 背景（无任何零件）；`-2` = 最近深度**并列**（≥ 2 件同深，判不准） |
 * | `ids` | `string[]` | `owners` 的下标 -> 零件 ID。**只含参与栅格的件**（几何解不出来的件不在里面，也就永远不会成为 owner） |
 * | `mask` | `Uint8Array(w*h)` | 前景 0/1。**并列像素也算前景（= 1）**；恒有 `mask[i] === (owners[i] !== -1)` |
 *
 * ### 像素坐标约定（与 `cpu-raster` / `detectVisibleParts` 逐字同源）
 *
 * - 线性下标 `i = py * w + px`：`px ∈ [0, w)` 是**横向**（屏幕右为正），
 *   `py ∈ [0, h)` 是**纵向、第 0 行在画面顶端**。
 * - `az = 0` 从 **+z** 看向原点：画面左侧是世界 `-x`、右侧是 `+x`；
 *   `az = 90` 从 `+x` 看、`180` 从 `-z` 看、`270` 从 `-x` 看。
 * - `el` 是抬俯角（度），`|el| >= 89.9` 夹到 `89.9`（与 `computeModelOrthoProjection` 同一夹取）；
 *   `+el` 从上往下看，`-el` 从下往上看。
 * - 正交投影，不是透视：远近件在屏幕上同尺寸，深度只用来判「谁在最前」。
 * - 取景：先把全部实体盒的世界 AABB 投到屏幕，按 `w/h` 的宽高比适配（**非方形也正确**），
 *   再乘 `(1 + pad)` 留边。所以同一份模型在 `w=128,h=96` 与 `w=128,h=128` 下缩放不同 ——
 *   **跨分辨率不要逐像素比对**，比计数与比例。
 *
 * ### 与 `detectVisibleParts` 的关系（口径完全一致）
 *
 * 同一个三遍法深度结算（真实姿态：`partBoxes` 多盒 + 机关 `initialJointValue` /
 * 子组件 `restAngle` 旋转），只是把结算结果留下来变成图：
 *
 * ```
 * 对某一视角 v，对任意件 k：
 *   count(owners[i] === indexOf(k))  === detectVisibleParts(...).perPart[k].views[v].frontPixels
 * 任意像素 i：mask[i] === 1  <=>  owners[i] !== -1
 *            并列像素在 owners 里一律 -2（不给任何一件）
 * ```
 *
 * 即**「并列优先于归属」**：同一像素上多个件达到最近深度时，`owners` 给 `-2` 而不是随便挑一件；
 * 这与 `detectVisibleParts` 的 `occlusion-tie → uncertain → 锁` 是同一条保守口径。
 *
 * ### 边界
 *
 * - 只做**几何**：不读照片、不做分割。结果不是「实拍照片里的可见性证据」。
 * - 几何解不出来的件（缺件 / 目录 schema / 姿态未解算）不参与栅格，也不会去遮挡别人；
 *   拿 `ids` 与 `model.parts` 对比就知道哪些件被排除了。全部件都解不出来时返回全 `-1` /
 *   全 `0` 的图（不抛错）。
 * - 大数组只有**调用方主动要**才分配（`Int32Array + Uint8Array` ≈ `5 * w * h` 字节，
 *   256² 约 320KB）；`detectVisibleParts` 与 `tools/visible-parts.mjs` 的默认路径完全不经过这里。
 *
 * @param {object} model `.brick.json` 模型对象（只读）
 * @param {object} catalog 目录（`{ parts: {...} }` 或件号表本身；只读）
 * @param {object} [opts] `{ az=0, el=0, w=128, h=128, pad=0.08 }`
 * @returns {{ w:number, h:number, owners:Int32Array, ids:string[], mask:Uint8Array }}
 */
export function projectVisibleOwners(model, catalog, opts = {}) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) {
    throw new TypeError('projectVisibleOwners: model 必须是模型对象（含 parts 数组）');
  }
  if (!Array.isArray(model.parts)) {
    throw new TypeError('projectVisibleOwners: model.parts 必须是数组');
  }
  if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new TypeError('projectVisibleOwners: opts 必须是对象');
  }
  const catalogParts = resolveCatalogParts(catalog);
  const az = opts.az === undefined ? 0 : requireFinite(opts.az, 'az');
  const el = opts.el === undefined ? 0 : requireFinite(opts.el, 'el');
  const pad = opts.pad === undefined ? LIMITS.defaultPad : requireFinite(opts.pad, 'pad', { min: 0, max: 0.5 });
  const { w, h } = normalizePixelSize(opts);

  const { items } = collectGeometry(model, catalogParts);
  const rasterItems = items.filter((it) => !it.issue);

  const n = w * h;
  const owners = new Int32Array(n).fill(-1);      // -1 = 背景；结算时改写成 下标 / -2
  const mask = new Uint8Array(n);
  const ids = rasterItems.map((it) => it.id);

  if (rasterItems.length) {
    rasterizeView(rasterItems, { az, el }, { resolution: { w, h }, pad }, { owners, mask });
  }

  return { w, h, owners, ids, mask };
}

/* ───────────────────── 固定基准取景框栅格化（供候选几何残差对比用） ───────────────────── */

const FIXED_FRAME_TAG = Symbol('brickkit.fixedBaselineFrame');
const MAX_EXPANDED_SIDE = 512;

/**
 * 以基准模型几何计算一次不可变正交取景框（中心、半宽高、视轴、depthEps 与 `projectVisibleOwners`
 * 逐字节同源），供同视角下对比候选模型时复用，防止候选件改变包围盒导致旁观零件整体漂移。
 */
export function createBaselineProjectionFrame(model, catalog, opts = {}) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) {
    throw new TypeError('createBaselineProjectionFrame: model 必须是模型对象（含 parts 数组）');
  }
  if (!Array.isArray(model.parts)) {
    throw new TypeError('createBaselineProjectionFrame: model.parts 必须是数组');
  }
  if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new TypeError('createBaselineProjectionFrame: opts 必须是对象');
  }
  const catalogParts = resolveCatalogParts(catalog);
  const az = opts.az === undefined ? 0 : requireFinite(opts.az, 'az');
  const el = opts.el === undefined ? 0 : requireFinite(opts.el, 'el');
  const pad = opts.pad === undefined ? LIMITS.defaultPad : requireFinite(opts.pad, 'pad', { min: 0, max: 0.5 });
  const { w, h } = normalizePixelSize(opts);

  const { items } = collectGeometry(model, catalogParts);
  const rasterItems = items.filter((it) => !it.issue);
  const allBoxes = [];
  for (const it of rasterItems) for (const b of it.boxes) allBoxes.push(b);
  const frame = computeFrame(allBoxes, { az, el }, { w, h, pad });

  return Object.freeze({
    [FIXED_FRAME_TAG]: true,
    w,
    h,
    az,
    el,
    pad,
    frame,
    ids: Object.freeze(rasterItems.map((it) => it.id)),
    issues: Object.freeze(items.filter((it) => it.issue).map((it) => Object.freeze({ id: it.id, part: it.part, issue: it.issue }))),
  });
}

/**
 * 在给定的固定基准取景框 `baselineFrame` 上栅格化 `model`，不重算中心、缩放或 `depthEps`。
 * `allowExpand=true` 时允许在整数偏移扩展栅格（上限 512×512）内保留超出 `[0,w)×[0,h)` 的候选三角形，
 * 以便上游准确核算越界投影面积而非静默裁切；`[0,w)×[0,h)` 内的浮点采样坐标与 `projectVisibleOwners` 逐位一致。
 */
export function projectVisibleOwnersWithFrame(model, catalog, baselineFrame, opts = {}) {
  if (!baselineFrame || baselineFrame[FIXED_FRAME_TAG] !== true) {
    throw new TypeError('projectVisibleOwnersWithFrame: baselineFrame 必须由 createBaselineProjectionFrame 生成');
  }
  if (!model || typeof model !== 'object' || Array.isArray(model) || !Array.isArray(model.parts)) {
    throw new TypeError('projectVisibleOwnersWithFrame: model 必须是包含 parts 数组的对象');
  }
  if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new TypeError('projectVisibleOwnersWithFrame: opts 必须是对象');
  }
  const catalogParts = resolveCatalogParts(catalog);
  const allowExpand = opts.allowExpand === true;
  const targetPartId = typeof opts.targetPartId === 'string' && opts.targetPartId ? opts.targetPartId : null;
  let targetPartIdSet = null;
  if (opts.targetPartIds !== undefined && opts.targetPartIds !== null) {
    if (targetPartId) {
      throw new TypeError('projectVisibleOwnersWithFrame: targetPartId 与 targetPartIds 不得同时传入');
    }
    if (!Array.isArray(opts.targetPartIds) && !(opts.targetPartIds instanceof Set)) {
      throw new TypeError('projectVisibleOwnersWithFrame: targetPartIds 必须是字符串数组或 Set');
    }
    targetPartIdSet = new Set();
    for (const id of opts.targetPartIds) {
      if (typeof id !== 'string' || !id) {
        throw new TypeError('projectVisibleOwnersWithFrame: targetPartIds 仅允许非空字符串');
      }
      targetPartIdSet.add(id);
    }
  }
  const { w, h, frame } = baselineFrame;

  const { items } = collectGeometry(model, catalogParts);
  const rasterItems = items.filter((it) => !it.issue);
  const ids = rasterItems.map((it) => it.id);
  const issues = items.filter((it) => it.issue).map((it) => ({ id: it.id, part: it.part, issue: it.issue }));
  const targetIndex = targetPartId ? ids.indexOf(targetPartId) : -1;
  let targetMask = null;
  let hasAnyTarget = targetIndex >= 0;
  if (targetPartIdSet) {
    targetMask = new Uint8Array(rasterItems.length);
    for (let idx = 0; idx < ids.length; idx++) {
      if (targetPartIdSet.has(ids[idx])) {
        targetMask[idx] = 1;
        hasAnyTarget = true;
      }
    }
  }

  if (!frame || !rasterItems.length) {
    const n = w * h;
    return {
      w, h, offX: 0, offY: 0, rw: w, rh: h,
      owners: new Int32Array(n).fill(-1),
      mask: new Uint8Array(n),
      targetTied: hasAnyTarget ? new Uint8Array(n) : null,
      groupInternalTie: targetMask ? new Uint8Array(n) : null,
      ids,
      issues,
      front: new Int32Array(rasterItems.length),
      tiePixels: new Int32Array(rasterItems.length),
      coverage: new Int32Array(rasterItems.length),
      filled: 0,
      degenerate: true,
      rasterBoundsExceeded: false,
      targetScreenBounds: null,
      targetMemberScreenBounds: targetMask ? [] : null,
    };
  }

  const tris = buildScreenTriangles(rasterItems, frame.project);

  let minTriX = Infinity, maxTriX = -Infinity, minTriY = Infinity, maxTriY = -Infinity;
  let targetScreenBounds = null;
  const targetMemberScreenBounds = targetMask ? [] : null;
  for (let idx = 0; idx < tris.length; idx++) {
    const t = tris[idx];
    let pMinX = Infinity, pMaxX = -Infinity, pMinY = Infinity, pMaxY = -Infinity;
    for (let o = 0; o < t.length; o += 3) {
      const tx = t[o], ty = t[o + 1];
      if (tx < pMinX) pMinX = tx;
      if (tx > pMaxX) pMaxX = tx;
      if (ty < pMinY) pMinY = ty;
      if (ty > pMaxY) pMaxY = ty;
    }
    if (pMinX < minTriX) minTriX = pMinX;
    if (pMaxX > maxTriX) maxTriX = pMaxX;
    if (pMinY < minTriY) minTriY = pMinY;
    if (pMaxY > maxTriY) maxTriY = pMaxY;
    if (idx === targetIndex && pMinX <= pMaxX && pMinY <= pMaxY) {
      targetScreenBounds = { minX: pMinX, maxX: pMaxX, minY: pMinY, maxY: pMaxY };
    }
    if (targetMask && targetMask[idx] === 1 && pMinX <= pMaxX && pMinY <= pMaxY) {
      targetMemberScreenBounds.push({ minX: pMinX, maxX: pMaxX, minY: pMinY, maxY: pMaxY });
    }
  }

  let offX = 0, offY = 0, rw = w, rh = h;
  let rasterBoundsExceeded = false;
  if (allowExpand && minTriX <= maxTriX && minTriY <= maxTriY) {
    const wantX0 = Math.min(0, Math.floor(minTriX));
    const wantX1 = Math.max(w - 1, Math.floor(maxTriX));
    const wantY0 = Math.min(0, Math.floor(minTriY));
    const wantY1 = Math.max(h - 1, Math.floor(maxTriY));
    const wantW = wantX1 - wantX0 + 1;
    const wantH = wantY1 - wantY0 + 1;
    if (wantW <= MAX_EXPANDED_SIDE) {
      offX = wantX0;
      rw = wantW;
    } else {
      rasterBoundsExceeded = true;
      const availX = Math.max(0, MAX_EXPANDED_SIDE - w);
      offX = -Math.floor(availX / 2);
      rw = w + availX;
    }
    if (wantH <= MAX_EXPANDED_SIDE) {
      offY = wantY0;
      rh = wantH;
    } else {
      rasterBoundsExceeded = true;
      const availY = Math.max(0, MAX_EXPANDED_SIDE - h);
      offY = -Math.floor(availY / 2);
      rh = h + availY;
    }
  } else if (minTriX <= maxTriX && (Math.floor(minTriX) < 0 || Math.floor(maxTriX) >= w || Math.floor(minTriY) < 0 || Math.floor(maxTriY) >= h)) {
    rasterBoundsExceeded = true;
  }

  const n = rw * rh;
  const owners = new Int32Array(n).fill(-1);
  const mask = new Uint8Array(n);
  const targetTied = hasAnyTarget ? new Uint8Array(n) : null;
  const groupInternalTie = targetMask ? new Uint8Array(n) : null;
  const r = rasterizeTrianglesOnGrid(tris, frame.depthEps, rw, rh, offX, offY, {
    owners,
    mask,
    targetIndex,
    targetTied,
    targetMask,
    groupInternalTie,
  });

  return {
    w, h, offX, offY, rw, rh,
    owners,
    mask,
    targetTied,
    groupInternalTie,
    ids,
    issues,
    front: r.front,
    tiePixels: r.tiePixels,
    coverage: r.coverage,
    filled: r.filled,
    degenerate: r.degenerate,
    rasterBoundsExceeded,
    targetScreenBounds,
    targetMemberScreenBounds,
  };
}

/* ───────────────────────── 锁定集合 ───────────────────────── */

/**
 * 可被修复器移动/删除的「锁定集合」：`visible ∪ uncertain`，去重、按模型件序稳定排序。
 *
 * 为什么是这两档而不是只有 `visible`：本模块的一切不确定（露边、并列、缺件、姿态未解算、
 * 亚像素、退化）都意味着「我们没能证明它看不见」。既然没证明，就不许修复器动它——
 * 这与 `repair-visible` 的 `evidence` 锁定语义完全一致（`locked` = 不删、不换色、不移动）。
 *
 * 顺序口径：**按 `perPart` 的键序**（= 模型 `parts` 的原始顺序）→ 同一份输入永远同一份数组；
 * 结果里出现但 `perPart` 里没有的 id（外部拼装/JSON 拼接过）追加在末尾并按字典序排列，
 * 保证「同样的集合 → 同样的顺序」。`extra` 里的手动锁定件走同一套去重与排序。
 *
 * @param {object} result `detectVisibleParts` 的返回值（也接受任何带 visibleIds/uncertainIds 的对象）
 * @param {object} [opts]
 * @param {string[]} [opts.extra] 手动锁（调用方自己的证据件），与自动锁定合并去重
 * @returns {string[]}
 */
export function visibilityLocks(result, opts = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new TypeError('visibilityLocks: 需要 detectVisibleParts 的返回值（对象）');
  }
  const extra = opts?.extra;
  if (extra !== undefined && extra !== null && !Array.isArray(extra)) {
    throw new TypeError('visibilityLocks: opts.extra 必须是零件 ID 数组');
  }
  const wanted = new Set();
  const addAll = (list) => {
    if (!Array.isArray(list)) return;
    for (const id of list) if (typeof id === 'string' && id) wanted.add(id);
  };
  addAll(result.visibleIds);
  addAll(result.uncertainIds);
  addAll(extra);

  const order = result.perPart && typeof result.perPart === 'object' ? Object.keys(result.perPart) : [];
  const rank = new Map();
  order.forEach((id, i) => { if (!rank.has(id)) rank.set(id, i); });

  const known = [];
  const unknown = [];
  for (const id of wanted) {
    if (rank.has(id)) known.push(id);
    else unknown.push(id);
  }
  known.sort((a, b) => rank.get(a) - rank.get(b));
  unknown.sort();
  return [...known, ...unknown];
}
