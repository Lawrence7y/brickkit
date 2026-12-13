#!/usr/bin/env node
/**
 * @fileoverview Phase 19-C 跨层求解的目录检索：把既有合并目录压成一份**可按体素直接铺砌**的
 * 普通矩形件方向表，并提供「从给定最小角起能否整件放进剩余体素」的检索。
 *
 * 它回答两个问题：
 *   1. 合并目录里**哪些件号**是普通标准矩形砖/板（无侧装、顶面凸点满格、底面反凸点满格、
 *      实体单盒、整格整数尺寸），每个形状只发**一个**规范件号，以及它 0°/90° 两个方向在
 *      `x/z` 各占几格、`y` 占几片；
 *   2. 给定「剩余体素集合」`Set<"x,y,z">`（y 为片）与一个最小角坐标，**哪些方向能整件放进去**。
 *
 * ## 口径（全部复用既有机制，不重复发明目录）
 *
 * · 目录条目一律从**既有合并目录**（`catalog/parts-ldraw.json` + `catalog/parts.json`，与
 *   `tools/eval-candidate-reachability.mjs` 的 `loadSuiteCatalog` 同口径）读取；本模块不自带、
 *   不生成任何件号清单，也不做 BOM 过滤。
 * · 规范件号按目录既有的 `CANONICAL_BY_SHAPE`（`src/core/convert/parts/part-catalog-index.js`）挑；
 *   同形状的印刷变体、空腔件、带侧凸点/夹口/把手等特殊连接件一律归一到一个号，
 *   **规范件本身不可信时整个形状剔除，绝不回退到同形状的其它件号**（保守）。
 * · 「满顶凸点 / 底孔能力」用 `partConnectors` 实测接口核对：顶面凸点数必须等于面积且全部朝上，
 *   底面受体必须全部是 `antistud`/`axle`，逐格底孔数必须等于面积；`needsExactBoxCheck`（显式多盒、
 *   `hollow`、bracket/arch/slope/cslope/corner、recessed SNOT）一律剔除——这些件不能用整格体素近似。
 * · 同一套判据由 `src/core/convert/choices/local-search.js` 的 `plainShapes` 复用：本模块把
 *   `plainShapes` 承认的砖/板当作「生产局部搜索可发起」的子集，超出它 `MAX_AREA`(4×4=16) 预算、
 *   但几何判据全部通过的大板（4×6/4×8/6×6/6×8/8×8）单独计数后仍然收录——跨层求解需要它们，
 *   但它们不是生产 `searchLocalSurfaces` 会发出的候选，stats 里分开写清楚。
 *   若上游 `plainShapes` 收紧到本模块认为合格的件（口径分歧），构索引时直接抛错而不是静默放行。
 *
 * ## 边界
 *
 * 只读、同步、零 I/O、无外部依赖；不修改入参（`catalog` 与 `cells` 都只读）。本模块**不**声称
 * 合并目录里每个件号都能直接求解：`stats.scanned`（实际目录条数）与 `stats.keptParts`
 * （真正可铺砌的规范件号数）是两个数量级不同的数字，见 `stats.notes` / `stats.limits`。
 *
 * @example
 * import { buildMultilayerIndex } from './tools/multilayer-catalog.mjs';
 * const index = buildMultilayerIndex(catalog);
 * index.variants;                                   // [{ part:'3001', rot:0, w:4, d:2, h:3, kind:'brick' }, …]
 * index.at({ x: 0, y: 0, z: 0, cells: new Set(['0,0,0', '1,0,0', …]) });   // 能整件放进该体素的方向
 */
import { needsExactBoxCheck } from '../src/core/collision/boxes.js';
import { partConnectors } from '../src/core/connectors/matching.js';
import { CANONICAL_BY_SHAPE, buildCatalogIndex, readPartShape } from '../src/core/convert/parts/part-catalog-index.js';
import { plainShapes } from '../src/core/convert/choices/local-search.js';

/** 可作为矩形体素铺砌的家族：砖 3 片高、板 1 片高。其余家族（tile/round/slope/…）不在本表。 */
const RECTANGULAR_KINDS = Object.freeze({ brick: 3, plate: 1 });
/** 底面受体里可接受的种类：反凸点（砖板底孔）与十字轴孔（可扣在轴上）。 */
const RECEPTOR_KINDS = new Set(['antistud', 'axle']);

/**
 * 单件几何判据：与 `local-search.js` 的 `plainShapes` 对砖/板**同序同义**，只差两条——
 * 本函数不设面积上限（大板要留给跨层求解），也不覆盖 round/tile 等其它家族（直接按家族剔除）。
 * 通过返回 `null`，否则返回一个稳定的拒绝码（用作 stats 的归因键，纯字符串、可 JSON 序列化）。
 *
 * @param {string} id 件号
 * @param {object} def 目录条目
 * @returns {string|null}
 */
function geometryVerdict(id, def) {
  if (!def || typeof def !== 'object') return 'catalog-missing';
  const shape = readPartShape(id, def);
  if (!shape) return 'shape-unreadable';
  if (!Object.hasOwn(RECTANGULAR_KINDS, shape.kind)) return `kind-${shape.kind}`;
  // 家族与片高必须一一对应：砖恒 3 片、板恒 1 片（否则方向条目的 h 语义就不再是「砖/板」）。
  if (shape.h !== RECTANGULAR_KINDS[shape.kind]) return 'h-not-canonical';
  if (needsExactBoxCheck(def)) return 'exact-multi-box';
  if (def.occupies === false) return 'non-occupying';
  if (def.offGrid) return 'off-grid';
  if (!Array.isArray(def.size) || !def.size.every(Number.isInteger)) return 'non-integer-size';
  if (def.h !== shape.h) return 'h-mismatch';
  const { studs, receptors } = partConnectors({ part: id, at: [0, 0, 0] }, def);
  // 顶面凸点必须满格且全部朝上：缺凸点的件无法向上承重，带侧凸点的件不属于「无侧装」。
  if (studs.length !== shape.area || studs.some((s) => s.kind !== 'top')) return 'top-studs-incomplete';
  // 底面受体必须全是反凸点/轴孔，且逐格底孔数等于面积：否则向下扣不住（或根本没底孔）。
  if (receptors.some((r) => !RECEPTOR_KINDS.has(r.kind))) return 'untrusted-bottom-receptor';
  const cellHoles = receptors.filter((r) => Number.isInteger(r.i) && r.i >= 0).length;
  if (cellHoles !== shape.area) return 'bottom-holes-incomplete';
  return null;
}

/** 该尺寸是否是正方形（正方形只需一种方向：rot 90° 与 rot 0° 占格完全相同）。 */
const isSquare = (sx, sz) => sx === sz;

/** 一个规范形状 → 它的方向条目：非方形出 0°/90° 两条，方形只出 rot 0°。 */
function variantsOf(shape) {
  const { id, kind, sx, sz, h } = shape;
  const base = { part: id, rot: 0, w: sx, d: sz, h, kind };
  if (isSquare(sx, sz)) return [Object.freeze(base)];
  return [Object.freeze(base), Object.freeze({ part: id, rot: 90, w: sz, d: sx, h, kind })];
}

/**
 * 方向的确定性全序：砖(3 片)先于板(1 片) → 面积大者先 → 长边大者先 → 件号 → 方向角。
 * 同一份目录在任何机器、任何运行次数下都得到完全相同的顺序。
 */
function compareVariants(a, b) {
  if (a.h !== b.h) return b.h - a.h;
  const areaA = a.w * a.d, areaB = b.w * b.d;
  if (areaA !== areaB) return areaB - areaA;
  const maxA = Math.max(a.w, a.d), maxB = Math.max(b.w, b.d);
  if (maxA !== maxB) return maxB - maxA;
  if (a.part !== b.part) return a.part.localeCompare(b.part);
  return a.rot - b.rot;
}

/** 合并目录条目表：`{ parts: {id: def} }` 或直接 `{id: def}`；不可信输入抛错。 */
function catalogPartsOf(catalog) {
  const parts = catalog && typeof catalog === 'object' && catalog.parts && typeof catalog.parts === 'object'
    ? catalog.parts
    : null;
  if (!parts) throw new TypeError('catalog 必须是合并目录（{ parts: { 件号: 目录条目 } }）；本模块不猜目录');
  return parts;
}

/** 逐形状的目录归因：规范件号、被归一掉的同形条数、是否被 `plainShapes` 承认。 */
function scanShapes(parts, plain) {
  const buckets = new Map();   // fullKey -> 目录条目数（同形多件号）
  for (const id of Object.keys(parts)) {
    const shape = readPartShape(id, parts[id]);
    if (!shape) continue;
    buckets.set(shape.fullKey, (buckets.get(shape.fullKey) || 0) + 1);
  }
  const kept = [], excluded = [], byReason = {}, beyondBudget = [];
  let keptBucketEntries = 0;
  for (const [fullKey, id] of Object.entries(CANONICAL_BY_SHAPE)) {
    const def = parts[id];
    const reason = geometryVerdict(id, def);
    if (reason) {
      excluded.push({ shape: fullKey, part: id, reason });
      byReason[reason] = (byReason[reason] || 0) + 1;
      continue;
    }
    const shape = readPartShape(id, def);
    if (shape.fullKey !== fullKey) {
      excluded.push({ shape: fullKey, part: id, reason: 'canonical-shape-mismatch' });
      byReason['canonical-shape-mismatch'] = (byReason['canonical-shape-mismatch'] || 0) + 1;
      continue;
    }
    keptBucketEntries += buckets.get(fullKey) || 1;
    kept.push({ shape, fullKey });
    if (!plain.has(id)) beyondBudget.push(fullKey);
  }
  return { kept, excluded, byReason, beyondBudget, keptBucketEntries, buckets };
}

/**
 * 构建跨层求解的目录索引。
 *
 * @param {object} catalog 合并目录 `{ parts: { [id]: def }, colors? }`（只读）
 * @returns {{ variants: ReadonlyArray<{part:string,rot:0|90,w:number,d:number,h:1|3,kind:'brick'|'plate'}>,
 *             at: (anchor: { x:number, y:number, z:number, cells:Set<string> }) => object[],
 *             stats: object }}
 */
export function buildMultilayerIndex(catalog) {
  const parts = catalogPartsOf(catalog);
  // 既有机制一：目录索引（条目数 / 可读形状数 / 规范形状桶的计数来源）。
  const index = buildCatalogIndex(catalog);
  // 既有机制二：生产局部搜索的普通形状白名单（同形只留规范件，且必须过满凸点+底孔判据）。
  const plain = plainShapes(catalog);
  const scan = scanShapes(parts, plain);

  // 上游 plainShapes 若收紧到本模块判为合格的砖/板，说明两套判据已经分歧，宁可抛错也不静默放行。
  const diverged = [...plain.values()]
    .filter((s) => Object.hasOwn(RECTANGULAR_KINDS, s.kind))
    .filter((s) => geometryVerdict(s.id, parts[s.id]) !== null)
    .map((s) => s.id);
  if (diverged.length) {
    throw new Error(`catalog 与 local-search 的 plainShapes 判据分歧：${diverged.join(', ')} 被 plainShapes 承认但未过本模块校验`);
  }

  const variants = Object.freeze(scan.kept.flatMap(({ shape }) => variantsOf(shape)).sort(compareVariants));
  const keptParts = Object.freeze([...new Set(scan.kept.map(({ shape }) => shape.id))].sort());
  const squares = scan.kept.filter(({ shape }) => isSquare(shape.sx, shape.sz)).length;
  const byKind = {};
  for (const kind of Object.keys(RECTANGULAR_KINDS)) {
    const own = scan.kept.filter(({ shape }) => shape.kind === kind);
    byKind[kind] = {
      shapes: own.length,
      parts: own.length,
      variants: variants.filter((v) => v.kind === kind).length,
    };
  }
  const inBudget = keptParts.filter((id) => plain.has(id));
  const beyondBudget = keptParts.filter((id) => !plain.has(id));

  const stats = {
    // 分母：合并目录**实际**条数（不是可解件数）。
    scanned: Object.keys(parts).length,
    readable: index.size,
    canonicalKeys: Object.keys(CANONICAL_BY_SHAPE).length,
    // 「保留形状桶里的目录条数」= 这 28 个形状在目录里一共有多少条同形件号（印刷/近似变体）。
    keptBucketEntries: scan.keptBucketEntries,
    normalizedAway: scan.keptBucketEntries - keptParts.length,
    outsideKeptShapes: Object.keys(parts).length - scan.keptBucketEntries,
    // 分子：真正保留的规范件号与方向。
    keptShapes: scan.kept.length,
    keptParts: [...keptParts],
    keptPartCount: keptParts.length,
    variants: variants.length,
    squareShapesDeduped: squares,
    byKind,
    localSearchBudget: { parts: inBudget.length, partIds: inBudget, variants: variants.filter((v) => inBudget.includes(v.part)).length },
    beyondLocalSearchBudget: { parts: beyondBudget.length, partIds: beyondBudget, shapes: [...scan.beyondBudget], variants: variants.filter((v) => beyondBudget.includes(v.part)).length },
    excludedShapes: scan.excluded,
    excludedByReason: Object.fromEntries(Object.entries(scan.byReason).sort(([a], [b]) => a.localeCompare(b))),
    notes: [
      `扫描合并目录实际 ${Object.keys(parts).length} 条：保留的 ${scan.kept.length} 个形状在目录里共 ${scan.keptBucketEntries} 条同形件号，按目录既有 canonical 一形只发一个号、归一到 ${keptParts.length} 个件号（归一掉 ${scan.keptBucketEntries - keptParts.length} 条印刷/近似变体）；其余 ${Object.keys(parts).length - scan.keptBucketEntries} 条（含被剔除形状的同类变体与目录里非规范形状）一律不作为铺砌候选。`,
      `保留 ${scan.kept.length} 个形状 / ${variants.length} 个方向：砖(${byKind.brick.parts} 件 × 0°/90°)与板(${byKind.plate.parts} 件) 各自只发规范号；${squares} 个方形形状只保留 rot 0°（rot 90° 占格完全相同，属重复方向）。`,
      '方向语义：w 是 rot 后 x 向格数、d 是 rot 后 z 向格数、h 是 y 向片数；rot 90° 交换 x/z，砖 h=3、板 h=1。',
      `其中 ${inBudget.length} 个件号/ ${variants.filter((v) => inBudget.includes(v.part)).length} 个方向在生产 local-search 的 plainShapes 预算内（面积 ≤ 4×4），${beyondBudget.length} 个大板（${scan.beyondBudget.join('、')}）几何判据全部通过、但超出该面积预算，单独计数。`,
      '剔除口径：非砖/板家族、显式多盒或空腔（needsExactBoxCheck）、非整格整数尺寸、h 不一致、顶面凸点不满格或非全部朝上、底面受体含非反凸点/轴孔或逐格底孔数不足面积——一律整件剔除；规范件被剔除时该形状不回退到同形其它件号。',
    ],
    limits: [
      `本索引**不**声称 ${Object.keys(parts).length} 个件号都能直接求解：能按整格体素直接铺砌的只有 ${keptParts.length} 个规范件号 / ${variants.length} 个方向。`,
      '砖/板的 4×6、4×8、6×6、6×8、8×8 等大板在 local-search 里超面积预算，因此不是生产 searchLocalSurfaces 会发出的候选；跨层求解器若使用它们，须自行复核扣合与分步。',
      '只覆盖整格矩形砖/板：斜面、拱、支架、SNOT、楔形、圆件、tile（无凸点）与所有带侧凸点/夹口的件都不在索引内。',
      '索引只表达「几何上能整件放进这团体素」，不表达扣合、支撑、连通或分步——这些仍须交给 validate / seam-audit。',
    ],
  };
  Object.freeze(stats.byKind.brick);
  Object.freeze(stats.byKind.plate);
  Object.freeze(stats.byKind);

  /**
   * 从给定最小角坐标 `(x,y,z)` 起，返回能**整件**放进剩余体素集合的全部方向（结构同 `variants`）。
   *
   * 判定条件：该方向覆盖的每一个体素 `x+dx, y+dy, z+dz`（`0≤dx<w`、`0≤dy<h`、`0≤dz<d`）都必须在
   * `cells` 里——少一格即视为越界或跨缺格。坐标可为负数（键按 `${x},${y},${z}` 原样拼，例如
   * `-3,-1,-2`）；y 的单位是片。入参与索引都不被修改。
   *
   * @param {{ x:number, y:number, z:number, cells:Set<string> }} anchor 最小角 + 剩余体素键集合
   * @returns {Array<{part:string,rot:0|90,w:number,d:number,h:1|3,kind:'brick'|'plate'}>}
   */
  const at = (anchor) => {
    if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) {
      throw new TypeError('at 需要 { x, y, z, cells }：x/z 为格、y 为片、cells 为剩余体素 Set<string>');
    }
    const { x, y, z, cells } = anchor;
    for (const [name, value] of [['x', x], ['y', y], ['z', z]]) {
      if (!Number.isSafeInteger(value)) {
        throw new TypeError(`at 的 ${name} 必须是安全整数坐标（y 以片计，允许负数），收到 ${String(value)}`);
      }
    }
    if (!(cells instanceof Set)) {
      throw new TypeError('at 的 cells 必须是 Set<string>，键精确为 `${x},${y},${z}`（y 为片，可为负）');
    }
    const fits = [];
    for (const variant of variants) {
      const { w, d, h } = variant;
      let ok = true;
      for (let dy = 0; ok && dy < h; dy++) {
        for (let dz = 0; ok && dz < d; dz++) {
          for (let dx = 0; dx < w; dx++) {
            if (!cells.has(`${x + dx},${y + dy},${z + dz}`)) { ok = false; break; }
          }
        }
      }
      if (ok) fits.push({ ...variant });
    }
    return fits;
  };

  return { variants, at, stats };
}
