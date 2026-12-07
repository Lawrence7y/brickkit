/**
 * @fileoverview observations v2 → 确定性软先验编译器（Phase 4B）。
 *
 * ## 为什么需要它
 *
 * `observations v2`（`observation-schema.js`）已经允许 `surfaces` / `cavities` / `assemblies` /
 * `inventory` 四类几何意图，但到 2026-12-06 为止它们**只被校验、没有被任何拟合器消费**：
 * `propose-parts.js` 把它们摊平成候选件号列表，`synthesize-modules.js` 只在「用户已经给了
 * 零件清单」的前提下用 builder 落位。无 BOM 的 `part-accurate-fitter` 完全不知道这些先验，
 * 于是灯笼这类空心模型只能靠 `carveShell` 的固定厚度剥壳去猜内部空腔。
 *
 * 本模块把一份合法的 `observations v2` 编译成**拟合器可直接消费的软先验**：
 *
 * | 字段 | 含义 | 消费者 |
 * |---|---|---|
 * | `surfaceHints` | 外表面区域 → `slope/cslope/round/tile/plate/arch/box/step` + 朝向 | `classifySurfaceCells({ hints })` |
 * | `cavityBoxes`  | 显式空腔盒（半开区间），`through-hole` / `recess` / `hollow` | `carveShell({ cavities })` |
 * | `snotHints`    | 侧装总成意图（`up !== '+y'` + `snot` 层级） | 拟合器的 SNOT 候选通道 |
 * | `preferredFamilies` | 家族级偏好（`{family, h, weight}`） | 候选家族加权 / `tileHint` / `roundTips` |
 * | `inventoryHints` | 件号级软先验（含数量区间） | 规范件钉选（**不是** BOM 硬过滤） |
 *
 * ## 铁律
 *
 * 1. **纯函数**：不读盘、不改任何阈值、不认识任何具体模型。全部先验只来自传入的
 *    `observations` 契约对象与（可选的）`opts.catalog`。
 * 2. **fail-closed**：schema 校验不过（`ok === false`）→ `usable: false` 且五个数组全空，
 *    调用方据此**完全跳过**先验通道，绝不「半应用」一份坏清单。
 *    v1 清单（无几何段）同样 `usable: false`，但带一条具名 warning，便于验收时区分
 *    「没给 v2」与「给了坏的 v2」。
 * 3. **确定性**：同样的输入逐字同样的输出（所有列表按 `confidence` 降序 + `id` + 下标排序）。
 * 4. **不硬编码零件清单**：`inventoryHints` 只转述观察里的件号；件号是否存在于目录由
 *    `opts.catalog` 判定，缺失只出 `obs-priors-catalog-missing` warning，不猜替代件。
 *
 * ## region → box 的口径
 *
 * `observation-schema.js` 允许 `region.<axis>` 是**整数**（单层/单格）或 **`[min, max]` 且 `min < max`**。
 * 本模块统一成**半开区间** `box = { x0, x1, y0, y1, z0, z1 }`：
 *   · 整数 `v` → `[v, v+1)`（单个体素）；
 *   · `[min, max]` → `[min, max+1)`（闭区间语义，与 `surface-classifier` 的 `inRange` 一致）；
 *   · 缺省轴 → `±Infinity`（该轴不设限，由消费者按网格尺寸 clamp）。
 */

import {
  validateObservationSet,
  OBSERVATION_SURFACE_KINDS,
  OBSERVATION_CAVITY_KINDS,
  OBSERVATION_UPS,
} from './observation-schema.js';
import { readPartShape } from '../parts/part-catalog-index.js';

export const OBSERVATION_PRIORS_FORMAT = 'brickkit-observation-priors';
export const OBSERVATION_PRIORS_VERSION = 1;

/** 表面类别 → 目录家族（与 `surface-classifier.js` 的 `surfaceKindToParts` 同口径）。 */
export const SURFACE_KIND_TO_FAMILY = Object.freeze({
  box: 'brick',
  step: 'brick',
  plate: 'plate',
  arch: 'arch',
  round: 'round',
  slope: 'slope',
  cslope: 'cslope',
  tile: 'tile',
});

/**
 * 朝向 → `surface-classifier` 的 `rot` 映射。
 *
 * 口径来自 `surface-classifier.js` 的方向表：rot 0 的「内侧」在 `-z`，即斜面**朝向 `+z` 下降**；
 * rot 90 的内侧在 `+x`（朝 `-x` 下降）；rot 180 内侧 `-z`（朝 `-z`）；rot 270 内侧 `-x`（朝 `+x`）。
 */
export const FACING_TO_ROT = Object.freeze({
  '+z': 0,
  '-x': 90,
  '-z': 180,
  '+x': 270,
});

const SIDE_UPS = new Set(['+x', '-x', '+z', '-z']);
const AXES = ['x', 'y', 'z'];

const asArray = (value) => (value == null ? [] : Array.isArray(value) ? value : [value]);
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function issue(code, msg, extra = {}) {
  return { code, msg, ...extra };
}

function clampConfidence(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(1, Math.max(0, n));
}

function normalizeRot(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return (((Math.round(n / 90) * 90) % 360) + 360) % 360;
}

/**
 * region → 半开盒。非法 region（schema 已经拦掉绝大多数）返回 `null`。
 *
 * 无界轴用 `null` 表示（而不是 `±Infinity`）：先验要能被 `JSON.stringify` 原样序列化
 * （报告落盘 / MCP 回包 / 逐字比对都要求这一点），而 `Infinity` 会被序列化成 `null`
 * 并在反序列化后与「真的没给」无法区分。消费者按 `== null` 判定「该轴不设限」。
 *
 * @returns {{box:object, bounded:boolean}|null}
 */
export function normalizeObservationRegion(region) {
  if (region == null) return { box: unboundedBox(), bounded: false };
  if (!isRecord(region)) return null;
  const box = unboundedBox();
  let bounded = false;
  for (const axis of AXES) {
    const value = region[axis];
    if (value === undefined || value === null) continue;
    let lo;
    let hi;
    if (Number.isInteger(value)) {
      lo = value;
      hi = value + 1;
    } else if (Array.isArray(value) && value.length === 2
      && Number.isInteger(value[0]) && Number.isInteger(value[1]) && value[0] < value[1]) {
      lo = value[0];
      hi = value[1] + 1;
    } else {
      return null;
    }
    box[`${axis}0`] = lo;
    box[`${axis}1`] = hi;
    bounded = true;
  }
  return { box, bounded };
}

function unboundedBox() {
  return {
    x0: null, x1: null,
    y0: null, y1: null,
    z0: null, z1: null,
  };
}

/** 盒是否与网格相交（供消费者判断「这条先验有没有意义」）；`null` 端点视为该轴不设限。 */
export function boxIntersectsGrid(box, dims) {
  if (!box) return false;
  const X = Math.max(1, Math.round(Number(dims?.xStuds ?? 1)));
  const Y = Math.max(1, Math.round(Number(dims?.yPlates ?? 1)));
  const Z = Math.max(1, Math.round(Number(dims?.zStuds ?? 1)));
  const lo = (v, n) => (v == null ? 0 : Math.max(0, Math.min(n, Number(v))));
  const hi = (v, n) => (v == null ? n : Math.max(0, Math.min(n, Number(v))));
  return hi(box.x1, X) > lo(box.x0, X) && hi(box.y1, Y) > lo(box.y0, Y) && hi(box.z1, Z) > lo(box.z0, Z);
}

/**
 * 把盒裁剪到网格边界内；与网格完全无交集（全负数 / 完全越界）返回 `null`。
 *
 * 这是 `surfaces` / `cavities` / `assemblies` 在**被消费者使用之前**的统一网格交集门禁：
 * 无交集的 region 既不生效也不该被当成「有效应用」——调用方据此跳过并留具名 warning。
 * `null` 端点仍按「该轴不设限」解释，裁剪后保持 `null`。
 */
export function clipRegionToGrid(box, dims) {
  if (!box) return null;
  const X = Math.max(1, Math.round(Number(dims?.xStuds ?? 1)));
  const Y = Math.max(1, Math.round(Number(dims?.yPlates ?? 1)));
  const Z = Math.max(1, Math.round(Number(dims?.zStuds ?? 1)));
  const out = { ...box };
  for (const [axis, n] of [['x', X], ['y', Y], ['z', Z]]) {
    const lo = box[`${axis}0`];
    const hi = box[`${axis}1`];
    if (lo == null && hi == null) continue;
    const a = lo == null ? 0 : Math.max(0, Math.min(n, Number(lo)));
    const b = hi == null ? n : Math.max(0, Math.min(n, Number(hi)));
    if (!(b > a)) return null;
    out[`${axis}0`] = a;
    out[`${axis}1`] = b;
  }
  return out;
}

function emptyPriors() {
  return {
    surfaceHints: [],
    cavityBoxes: [],
    snotHints: [],
    preferredFamilies: [],
    inventoryHints: [],
  };
}

function baseResult() {
  return {
    format: OBSERVATION_PRIORS_FORMAT,
    version: OBSERVATION_PRIORS_VERSION,
    ok: false,
    usable: false,
    sourceVersion: null,
    errors: [],
    warnings: [],
    ...emptyPriors(),
  };
}

function partHintIds(value) {
  const raw = value?.partHints ?? value?.parts ?? value?.part;
  return asArray(raw)
    .map((hint) => (isRecord(hint) ? (hint.part ?? hint.partId) : hint))
    .filter((id) => id !== undefined && id !== null && id !== '')
    .map(String);
}

function countRangeOf(item) {
  if (Array.isArray(item?.count) && item.count.length >= 2) {
    const a = Number(item.count[0]);
    const b = Number(item.count[1]);
    if (Number.isFinite(a) && Number.isFinite(b)) return [Math.max(0, Math.trunc(a)), Math.max(0, Math.trunc(b))];
  }
  if (Number.isFinite(Number(item?.count))) {
    const n = Math.max(0, Math.trunc(Number(item.count)));
    return [n, n];
  }
  const min = Number.isFinite(Number(item?.min)) ? Math.max(0, Math.trunc(Number(item.min))) : 1;
  const max = Number.isFinite(Number(item?.max)) ? Math.max(0, Math.trunc(Number(item.max))) : min;
  return [min, Math.max(min, max)];
}

function resolveShape(partId, catalog, warnings, seenMissing) {
  const parts = catalog?.parts && typeof catalog.parts === 'object' ? catalog.parts : catalog;
  if (!isRecord(parts)) return null;
  const def = parts[partId];
  if (!def) {
    const key = String(partId);
    if (!seenMissing.has(key)) {
      seenMissing.add(key);
      warnings.push(issue('obs-priors-catalog-missing', `观察中的零件 ${key} 不在目录中，已保留为告警（不猜替代件）`, { part: key }));
    }
    return null;
  }
  const shape = readPartShape(partId, def);
  if (!shape) {
    warnings.push(issue('obs-priors-part-shape', `目录零件 ${partId} 缺少 kind/size，无法转成家族先验`, { part: String(partId) }));
    return null;
  }
  return shape;
}

/**
 * 把一份 `observations` 编译成确定性软先验。
 *
 * @param {object|null|undefined} observations  ObservationSet v1/v2
 * @param {object} [opts]
 * @param {object} [opts.catalog]  可选目录（`{parts:{id:def}}` 或直接 `{id:def}`）。给了就校验件号是否存在。
 * @param {{xStuds:number,yPlates:number,zStuds:number}} [opts.dims]  可选网格尺寸。
 *   给了就先做**网格交集检查**：与网格完全没有交集的 surface / cavity 直接跳过并留
 *   `obs-region-out-of-bounds` warning（绝不静默生效，也绝不当作有效应用）；盒同时按网格裁剪。
 *   不给 `dims` 时行为与旧实现逐位相同（不知道模型多大就不该凭空判越界）。
 * @returns {object} 见文件头表格；`usable === false` 时五个数组一律为空。
 */
export function compileObservationPriors(observations, opts = {}) {
  const out = baseResult();
  const dims = opts.dims && typeof opts.dims === 'object' ? opts.dims : null;
  if (!isRecord(observations)) {
    out.errors.push(issue('obs-priors-missing', '缺少 observations 对象（不是 record）'));
    out.warnings.push(issue('obs-priors-fail-closed', '先验通道整体关闭：没有任何 surfaces / cavities / assemblies / inventory 被应用'));
    return out;
  }

  const schema = validateObservationSet(observations);
  out.sourceVersion = schema.version ?? null;
  for (const e of schema.errors || []) out.errors.push(e);
  for (const w of schema.warnings || []) out.warnings.push(w);

  if (schema.ok !== true) {
    out.errors.push(issue('obs-priors-invalid', `observations 未通过 schema 校验（${out.errors.length} 条 error）`, { errors: out.errors.length }));
    out.warnings.push(issue('obs-priors-fail-closed', '先验通道整体关闭：没有任何 surfaces / cavities / assemblies / inventory 被应用'));
    return out;
  }

  const version = schema.version ?? 1;
  if (version < 2) {
    out.ok = true;
    out.warnings.push(issue('obs-priors-v1-no-geometry',
      `observations version=${version} 没有 surfaces/cavities/assemblies 几何段，先验通道整体关闭（fail-closed）`,
      { version }));
    return out;
  }

  const catalog = opts.catalog;
  const hasCatalog = isRecord(catalog)
    && (isRecord(catalog.parts) ? Object.keys(catalog.parts).length > 0 : Object.keys(catalog).length > 0);
  const seenMissing = new Set();
  const surfaceHints = [];
  const cavityBoxes = [];
  const snotHints = [];
  const inventoryHints = [];
  const familyWeights = new Map();

  const bumpFamily = (family, h, weight, source, id) => {
    if (!family) return;
    const key = `${family}|${h == null ? '*' : h}`;
    const prev = familyWeights.get(key);
    if (!prev || weight > prev.weight) familyWeights.set(key, { family, h: h == null ? null : h, weight, source, id: id ?? null });
  };

  const pushInventory = (partIds, item, source, observationId) => {
    for (const partId of partIds) {
      const shape = hasCatalog ? resolveShape(partId, catalog, out.warnings, seenMissing) : null;
      const [min, max] = countRangeOf(item);
      inventoryHints.push({
        part: String(partId),
        color: item?.color ?? null,
        count: [min, max],
        feature: item?.feature ?? null,
        source,
        observationId: observationId ?? null,
        evidence: asArray(item?.evidence).map(String),
        ...(shape ? { kind: shape.kind, h: shape.h, shapeKey: shape.shapeKey, bucketKey: shape.bucketKey, fullKey: shape.fullKey } : {}),
      });
      // 家族偏好只在**给了目录**时才产生：没有目录就无法把件号翻译成 `(kind, h)`，
      // 凭件号猜家族等于硬编码零件清单——本模块不做这件事。
      if (shape) bumpFamily(shape.kind, shape.h, clampConfidence(item?.confidence), source, observationId ?? null);
    }
  };

  // ── surfaces ────────────────────────────────────────────────────────────────
  for (const [index, surface] of asArray(observations.surfaces).entries()) {
    if (!isRecord(surface)) continue;
    const id = surface.id != null ? String(surface.id) : `surface#${index}`;
    const kind = surface.kind;
    if (!OBSERVATION_SURFACE_KINDS.includes(kind)) continue;   // schema 已报错；这里只是兜底
    const normalized = normalizeObservationRegion(surface.region);
    if (!normalized) {
      out.warnings.push(issue('obs-priors-region-invalid', `surfaces[${index}] 的 region 无法归一为盒，已跳过`, { index, id }));
      continue;
    }
    // 网格交集门禁：给了 `dims` 才判（否则不知道该模型多大，不能凭空判越界）。
    const clipped = dims ? clipRegionToGrid(normalized.box, dims) : normalized.box;
    if (!clipped) {
      out.warnings.push(issue('obs-region-out-of-bounds',
        `surfaces[${index}] 的 region 与网格完全没有交集（如全负数 / 完全越界），已跳过且不生效`,
        { index, id, stage: 'surface' }));
      continue;
    }
    const confidence = clampConfidence(surface.confidence);
    const rot = normalizeRot(surface.rot);
    const facing = OBSERVATION_UPS.includes(surface.faces) ? surface.faces
      : (OBSERVATION_UPS.includes(surface.up) ? surface.up : null);
    const partHints = partHintIds(surface);
    surfaceHints.push({
      id,
      kind,
      family: SURFACE_KIND_TO_FAMILY[kind] || 'brick',
      rot: rot != null ? rot : (facing && facing !== '+y' ? FACING_TO_ROT[facing] ?? null : null),
      facing: facing ?? null,
      region: surface.region ?? null,
      box: clipped,
      bounded: normalized.bounded,
      confidence,
      evidence: asArray(surface.evidence).map(String),
      partHints,
      source: 'surface',
    });
    bumpFamily(SURFACE_KIND_TO_FAMILY[kind] || 'brick', null, confidence, 'surface', id);
    pushInventory(partHints, surface, 'surface', id);
  }

  // ── cavities ────────────────────────────────────────────────────────────────
  for (const [index, cavity] of asArray(observations.cavities).entries()) {
    if (!isRecord(cavity)) continue;
    const id = cavity.id != null ? String(cavity.id) : `cavity#${index}`;
    const kind = cavity.kind;
    if (!OBSERVATION_CAVITY_KINDS.includes(kind)) continue;
    const normalized = normalizeObservationRegion(cavity.region);
    if (!normalized || !normalized.bounded) {
      out.warnings.push(issue('obs-priors-cavity-unbounded',
        `cavities[${index}] 没有给出任何有界轴，无法作为空腔减法使用，已跳过`, { index, id }));
      continue;
    }
    const clipped = dims ? clipRegionToGrid(normalized.box, dims) : normalized.box;
    if (!clipped) {
      out.warnings.push(issue('obs-region-out-of-bounds',
        `cavities[${index}] 的 region 与网格完全没有交集（如全负数 / 完全越界），已跳过且不生效`,
        { index, id, stage: 'cavity' }));
      continue;
    }
    cavityBoxes.push({
      id,
      kind,
      through: kind === 'through-hole',
      region: cavity.region ?? null,
      box: clipped,
      confidence: clampConfidence(cavity.confidence),
      evidence: asArray(cavity.evidence).map(String),
      source: 'cavity',
    });
  }

  // ── assemblies ──────────────────────────────────────────────────────────────
  for (const [index, assembly] of asArray(observations.assemblies).entries()) {
    if (!isRecord(assembly)) continue;
    const id = assembly.id != null ? String(assembly.id) : `assembly#${index}`;
    const up = assembly.up;
    if (!OBSERVATION_UPS.includes(up)) continue;
    const side = SIDE_UPS.has(up);
    const snot = Number.isInteger(assembly.snot) && assembly.snot >= 0 ? assembly.snot : 0;
    if (side && !(Number.isInteger(assembly.snot) && assembly.snot >= 0)) continue;  // schema 已报错
    const normalized = normalizeObservationRegion(assembly.region);
    // 网格交集门禁对 `assemblies` 同样适用：区域完全越界的侧装意图不应被当成有效意图。
    const clipped = normalized && dims ? clipRegionToGrid(normalized.box, dims) : (normalized ? normalized.box : null);
    if (normalized && dims && !clipped) {
      out.warnings.push(issue('obs-region-out-of-bounds',
        `assemblies[${index}] 的 region 与网格完全没有交集（如全负数 / 完全越界），已跳过且不生效`,
        { index, id, stage: 'assembly' }));
      continue;
    }
    const partHints = partHintIds(assembly);
    snotHints.push({
      id,
      up,
      snot: side ? snot : 0,
      side,
      faces: typeof assembly.faces === 'string' ? assembly.faces : (side ? up : null),
      mountOn: assembly.mountOn ?? null,
      region: assembly.region ?? null,
      box: clipped,
      bounded: normalized ? normalized.bounded : false,
      confidence: clampConfidence(assembly.confidence),
      evidence: asArray(assembly.evidence).map(String),
      partHints,
      source: 'assembly',
    });
    pushInventory(partHints, assembly, 'assembly', id);
  }

  // ── inventory ───────────────────────────────────────────────────────────────
  for (const [index, item] of asArray(observations.inventory).entries()) {
    if (!isRecord(item)) continue;
    const id = item.id != null ? String(item.id) : (item.feature != null ? String(item.feature) : `inventory#${index}`);
    pushInventory(asArray(item.part).map(String), item, 'inventory', id);
  }

  const byConfidence = (a, b) => (b.confidence - a.confidence) || String(a.id ?? '').localeCompare(String(b.id ?? ''));
  surfaceHints.sort(byConfidence);
  cavityBoxes.sort(byConfidence);
  snotHints.sort(byConfidence);
  inventoryHints.sort((a, b) => (a.part.localeCompare(b.part)) || String(a.source).localeCompare(String(b.source))
    || String(a.observationId ?? '').localeCompare(String(b.observationId ?? '')));
  out.preferredFamilies = [...familyWeights.values()]
    .sort((a, b) => (b.weight - a.weight) || String(a.family).localeCompare(String(b.family)) || String(a.h ?? '').localeCompare(String(b.h ?? '')));

  out.surfaceHints = surfaceHints;
  out.cavityBoxes = cavityBoxes;
  out.snotHints = snotHints;
  out.inventoryHints = inventoryHints;
  out.ok = true;
  out.usable = surfaceHints.length + cavityBoxes.length + snotHints.length + inventoryHints.length > 0;
  if (!out.usable) {
    out.warnings.push(issue('obs-priors-empty', 'observations v2 合法但没有任何可用的 surfaces/cavities/assemblies/inventory，先验通道关闭'));
  }
  return out;
}

export const compileObservationPriorsFromSet = compileObservationPriors;

/** 某家族是否被先验偏好（`weight >= minWeight`）。 */
export function prefersFamily(priors, family, minWeight = 0) {
  if (!priors || !Array.isArray(priors.preferredFamilies)) return false;
  return priors.preferredFamilies.some((f) => f.family === family && f.weight >= minWeight);
}

/** 家族偏好权重（未命中返回 0）。 */
export function familyWeight(priors, family, h = null) {
  if (!priors || !Array.isArray(priors.preferredFamilies)) return 0;
  let best = 0;
  for (const f of priors.preferredFamilies) {
    if (f.family !== family) continue;
    if (h != null && f.h != null && f.h !== h) continue;
    if (f.weight > best) best = f.weight;
  }
  return best;
}

/** 件号级先验的计数上限（`count[1]`），供「软上限」类消费者使用；未给返回 `null`。 */
export function inventoryCountMax(priors, partId) {
  if (!priors || !Array.isArray(priors.inventoryHints)) return null;
  let max = null;
  for (const hint of priors.inventoryHints) {
    if (hint.part !== String(partId)) continue;
    const n = Array.isArray(hint.count) ? hint.count[1] : null;
    if (!Number.isFinite(n)) continue;
    max = max == null ? n : Math.max(max, n);
  }
  return max;
}
