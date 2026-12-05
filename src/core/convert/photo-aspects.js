/**
 * @fileoverview 照片机位分桶（axial / oblique）与三向长宽比聚合。
 *
 * 为什么需要它：`diagnoseConversion` 原先这样分桶——
 *
 * ```js
 * if (Math.abs(el) >= 70) topPhotos.push(item);
 * else if (angDist(az, 0) <= 25 || angDist(az, 180) <= 25) frontPhotos.push(item);
 * else if (angDist(az, 90) <= 25 || angDist(az, 270) <= 25) sidePhotos.push(item);
 * else frontPhotos.push(item);            // ← 45°/135° 斜视被塞进 front
 * ```
 *
 * 两处后果：
 *   1. **斜视冒充正交视图**：45° 方位角的照片，轮廓宽度被透视压缩（`cos45 ≈ 0.71`），
 *      拿它当 `targetXY` 会让反解宽度系统性偏小，且没有任何字段说明这个比例来自斜视。
 *   2. **顺序依赖**：`pickBestAspect` 返回 `unclipped[0] || list[0]`——同一组照片换个
 *      文件名顺序（或换一台机器的目录遍历顺序）就换一个 `targetXY`，产物尺寸跟着漂。
 *
 * 本模块把分桶与聚合做成纯函数：斜视单独成组，只有**轴向组真的没有照片**时才允许
 * 斜视兜底（且 `source` 显式写成 `oblique-fallback`，不冒充 axial），组内取值改用
 * 「排序后取中位数」——与输入顺序无关，单张离群照片也不会把整组比例带偏。
 *
 * top/bottom 不参与兜底：`targetXZ` 是平面轮廓比，斜视图给不出平面真形，
 * 拿它填 `targetXZ` 只会把错误的平面比例藏起来。
 */

/** 轴向容差：`az` 距 0/90/180/270 在此角度内才算「正/侧」视图。
 *  25° 沿用 photo-convert.js 的历史阈值（原 `angDist(az, 0) <= 25`），
 *  不在这里悄悄改口径——分类结果变化会直接移动 targetXY/targetZY。 */
export const AXIAL_TOLERANCE_DEG = 25;

/** 俯仰角绝对值达到此值即视为顶/底正交视图（历史阈值，同样保持不变）。
 *  导出是为了让 `photo-convert.js` 的顶/底筛选与分类共用同一个数，
 *  避免 70 这个阈值在多个文件里各写一份、改一处漏一处。 */
export const ORTHO_ELEVATION_DEG = 70;

/** 方位角环形距离（度），与 `convert/subject.js` 的 `angDist` **同口径**
 *  （先归一化到 [0,360) 再取 min(d, 360-d)）。这里内联一份而不是 import：
 *  `subject.js` 会拉进 `diff.js` 的掩膜/渲染依赖（rgbToLab、掩膜缓存等），
 *  而本模块要能被 `node --test` 单独、零依赖地加载。两份实现必须同步维护——
 *  若将来要改环形距离的定义，`subject.js:angDist` 与此处要一起改。 */
function angDist(a, b) {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * elevationFor：取有效俯仰角，缺省时按 `kind` 推导。
 *
 * 顶/底照片在照片清单里常常省略 `elevation`，只写 `kind: "top"` / `"bottom"`。
 * 不推导的话这类照片会因 `elevation` 缺省成 0 而被判成 front/side
 * （俯视图被当成正视宽高比使用，targetXZ 直接丢失）。
 *
 * **"缺省"的判定不能只靠 `Number.isFinite(Number(x))`**：`Number(null) === 0`、
 * `Number('') === 0` 都是有限值，于是 `elevation: null` 会被当成「显式 0°」提前返回，
 * kind 推导根本没机会执行——一张 `{kind:'top', elevation:null}` 的俯视图会被判成 front。
 * 因此这里只把「非 null/undefined/空串」的数值算作显式 elevation。
 *
 * 这是**全仓唯一**的 elevation 兜底实现：`classifyAspectPose` 内部调用它，
 * `photo-convert.js` 也直接复用它来算抽掩膜用的 `el`。不要在任何地方再写一份
 * `p.elevation ?? (kind === 'top' ? 88 : ...)`，两份兜底各写一遍必然漂移。
 *
 * @param {{elevation?:number|string|null, kind?:string}} pose
 * @returns {number} 俯仰角（度）；无有效信息时为 0
 */
export function elevationFor(pose) {
  const raw = pose?.elevation;
  // null / undefined / '' 一律视为「未提供」，落到 kind 推导
  if (raw !== null && raw !== undefined && raw !== '') {
    const el = Number(raw);
    if (Number.isFinite(el)) return el;
  }
  if (pose?.kind === 'top') return 88;
  if (pose?.kind === 'bottom') return -88;
  return 0;
}

/** 合法的 poseClass 取值。透传时必须校验：外部塞进来的任意字符串
 *  （拼写错误、旧版本遗留值、`'TOP'`）若被直接当分类结果返回，会让一张照片
 *  悄悄落到错误的组里，而所有下游只读这个字段——错误会被一路带到底。 */
const POSE_CLASSES = new Set(['top', 'bottom', 'front', 'side', 'oblique']);

/**
 * classifyAspectPose：把一张照片的机位判成 `top` / `bottom` / `front` / `side` / `oblique`。
 *
 * 优先级：俯仰角优先（顶/底视图的方位角没有意义，实拍里常见 `elevation: 88, azimuth: 0`），
 * 其次才是方位角分组，都不满足即斜视。`elevation` 缺省（含 `null`/`''`）时按 `kind` 推导
 * （`top`→88 / `bottom`→-88），推导只走 `elevationFor`（全仓唯一实现）。
 *
 * 传入的 `poseClass` 若已是合法取值则直接透传（供已分类的 item 复用）；
 * 非法值一律忽略并走正常分类，不把垃圾值带进下游分组。
 *
 * @param {{azimuth?:number, elevation?:number|string|null, kind?:string, poseClass?:string}} pose
 * @returns {'top'|'bottom'|'front'|'side'|'oblique'}
 */
export function classifyAspectPose(pose) {
  if (POSE_CLASSES.has(pose?.poseClass)) return pose.poseClass;
  const az = finiteOr(pose?.azimuth, 0);
  const el = elevationFor(pose);
  if (Math.abs(el) >= ORTHO_ELEVATION_DEG) return el > 0 ? 'top' : 'bottom';
  if (angDist(az, 0) <= AXIAL_TOLERANCE_DEG || angDist(az, 180) <= AXIAL_TOLERANCE_DEG) return 'front';
  if (angDist(az, 90) <= AXIAL_TOLERANCE_DEG || angDist(az, 270) <= AXIAL_TOLERANCE_DEG) return 'side';
  return 'oblique';
}

/** 取 item 的稳定标识：优先 `photo.id`，退化到 `photo.file`，再退化到文件名之外的空串。
 *  排序键必须与「照片内容」绑定且跨机器稳定——目录遍历顺序不能影响结果。 */
function sortKeyOf(item) {
  const p = item?.photo || {};
  const id = typeof p.id === 'string' ? p.id : (p.id != null ? String(p.id) : '');
  const file = typeof p.file === 'string' ? p.file : (p.file != null ? String(p.file) : '');
  return `${id}\u0000${file}`;
}

function aspectOf(item) {
  const a = Number(item?.aspect);
  return Number.isFinite(a) && a > 0 ? a : null;
}

function poseOf(item) {
  if (item?.poseClass) return item.poseClass;
  return classifyAspectPose(item?.photo || item);
}

/**
 * selectAspectPool：分层过滤，选出**参与统计的那个池**，是 `pickAspectItem` 与
 * `summarizeAspectGroup` 共用的唯一过滤口径。
 *
 * 分层顺序：未裁切且未降级 → 未裁切 → 全量有效。`count` 报的就是这个池的长度
 * （优先 clean 池），所以它同时有「参与统计的照片数」与「质量层级」两重含义。
 *
 * 分成两份实现的话，「挑哪张」与「算哪个比例」会各自漂移——这正是本次要修的
 * 「斜视混入 front」+「取首张」那类顺序依赖的成因。这里只留一份。
 *
 * @returns {Array<object>} 入选池（保持原顺序；排序由 sortByAspect 负责）
 */
function selectAspectPool(list, { allowOblique = true } = {}) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const valid = list.filter((it) => {
    if (aspectOf(it) == null) return false;
    if (!allowOblique && poseOf(it) === 'oblique') return false;
    return true;
  });
  if (valid.length === 0) return [];

  const clean = valid.filter((it) => !it.isClipped && !it.maskInfo?.degraded);
  const unclipped = valid.filter((it) => !it.isClipped);
  return clean.length ? clean : (unclipped.length ? unclipped : valid);
}

/**
 * sortByAspect：按 **aspect 数值**升序，同值时用 `photo.id`/`file` 做确定性 tie-break。
 *
 * 为什么不能只按 id 排序再取中间项：中位数是**数值**统计量，与文件名顺序无关。
 * 按 id 取中间项只在「id 序恰好等于数值序」时才碰巧正确——组里出现一个离群值
 * （如高反光导致掩膜贴边、aspect 翻倍）时两种实现会给出完全不同的比例，
 * 且 id 序换一套命名（换相机、换导出工具）结果就跟着变。
 */
function sortByAspect(pool) {
  return [...pool].sort((a, b) => {
    const d = aspectOf(a) - aspectOf(b);
    if (d) return d;
    return sortKeyOf(a) < sortKeyOf(b) ? -1 : sortKeyOf(a) > sortKeyOf(b) ? 1 : 0;
  });
}

/** 代表项的索引：奇数取正中，偶数取中间偏下。
 *  单张照片无法代表偶数张的均值，取哪张都是人为选择，取偏下那张至少保证可复现。 */
function medianIndex(n) {
  return n % 2 === 1 ? (n >> 1) : ((n >> 1) - 1);
}

/**
 * pickPreferredPhoto：按过滤池 + `photo.id`/`file` 排序取**第一张**。
 *
 * 用途是「挑一张代表照片来抽掩膜」（层带剖面的 refHoriz、顶/底正交图），**不是**取
 * 长宽比。两者口径必须分开：
 *   · 长宽比是数值统计量 → `summarizeAspectGroup` 按 aspect 数值取中位数；
 *   · 代表掩膜是「一张具体的照片」→ 按 id 稳定排序取首张，结果与 aspect 数值无关。
 * 合成一个函数会让「换一张掩膜」连带改变中位数，测试上表现为形状识别无故翻转。
 *
 * @returns {object|null}
 */
export function pickPreferredPhoto(list, opts = {}) {
  const pool = selectAspectPool(list, opts);
  if (pool.length === 0) return null;
  const sorted = [...pool].sort((a, b) => (sortKeyOf(a) < sortKeyOf(b) ? -1 : sortKeyOf(a) > sortKeyOf(b) ? 1 : 0));
  return sorted[0];
}

/**
 * pickAspectItem：按 `summarizeAspectGroup` 的选择规则挑出**那张代表照片**。
 *
 * 为什么不复用 `summarizeAspectGroup` 再按 id 找回：那要求「返回的 id」与「调用方
 * 反查的口径」严格一致（id / file / 缺失兜底三处都要对），任一处不一致就会静默退化成
 * 「取列表首张」，顺序依赖从后门漏回来。这里直接返回对象。
 *
 * @returns {object|null} 数值中位偏下的那张（与 `summarizeAspectGroup().photoId` 同源）
 */
export function pickAspectItem(list, opts = {}) {
  const pool = selectAspectPool(list, opts);
  if (pool.length === 0) return null;
  const sorted = sortByAspect(pool);
  return sorted[medianIndex(sorted.length)];
}

/**
 * summarizeAspectGroup：把一个候选组收敛成单个长宽比。
 *
 * 过滤口径见 `selectAspectPool`（未裁切未降级 → 未裁切 → 全量）；
 * 入选池内**按 aspect 数值排序取中位数**，因此结果与输入顺序、与照片命名都无关。
 *
 * @param {Array<object>} list  aspect item 列表（含 `{photo, aspect, isClipped, maskInfo}`）
 * @param {{allowOblique?:boolean}} [opts]  `allowOblique` 默认 true；传 false 时斜视照片直接剔除
 * @returns {{aspect:number, photoId:string, count:number, spread:number, source:'axial'|'oblique-fallback'}|null}
 */
export function summarizeAspectGroup(list, opts = {}) {
  const pool = selectAspectPool(list, opts);
  if (pool.length === 0) return null;

  const sorted = sortByAspect(pool);
  const midItem = sorted[medianIndex(sorted.length)];
  // 奇数张：中位数就是中间那张；偶数张：中间两张的均值。
  const aspect = sorted.length % 2 === 1
    ? aspectOf(midItem)
    : +((aspectOf(sorted[(sorted.length >> 1) - 1]) + aspectOf(sorted[sorted.length >> 1])) / 2).toFixed(3);

  // spread 用**绝对差** max-min（与 aspect 同量纲），不是相对差：
  // 相对差在小 aspect（细高模型）上会被放大成 1e0 量级，读起来像「极不一致」，
  // 而绝对差能直接和 targetXY 的容差比较。
  const aspects = sorted.map(aspectOf);
  const spread = +(Math.max(...aspects) - Math.min(...aspects)).toFixed(4);

  const hasOblique = sorted.some((it) => poseOf(it) === 'oblique');
  return {
    aspect,
    // id 缺失时退化到 file：留空串会让调用方的「按 photoId 找回原 item」退化成取列表首张。
    photoId: String(midItem?.photo?.id ?? midItem?.photo?.file ?? ''),
    // 实际入选池的长度（优先 clean 池），与 spread 覆盖的是同一批照片。
    count: pool.length,
    spread,
    source: hasOblique ? 'oblique-fallback' : 'axial',
  };
}

/** 找到被选中的那张照片的现场信息（`clipped` 等），与 summarizeAspectGroup 用**同一套**过滤口径。
 *  直接复用 `pickAspectItem` 拿对象，不做 id 往返比对。
 *  注意 `allowOblique` 必须由调用方按轴传同样的值：xz 传 false 时若这里默认 true，
 *  会出现「targetXZ 不含斜视、但 sources.xz.clipped 取自一张斜视照片」的自相矛盾。 */
function sourceOf(res, list, { allowOblique } = {}) {
  const it = pickAspectItem(list, { allowOblique });
  return {
    photoId: res.photoId,
    clipped: Boolean(it?.isClipped),
    source: res.source,
    count: res.count,
    spread: res.spread,
  };
}

/**
 * aggregatePhotoAspects：把四组照片聚合成 `targetXY` / `targetZY` / `targetXZ` 与来源标注。
 *
 * 兜底规则（明确写死，不靠调用方记忆）：
 *   · `xy`（正视宽高比）：front 优先，缺失时允许 oblique 兜底；
 *   · `zy`（侧视宽高比）：side 优先，缺失时允许 oblique 兜底；
 *   · `xz`（俯视平面比）：**只认 top/bottom**，`allowOblique:false` 由本模块强制，
 *     绝不兜底——斜视图给不出平面轮廓真形，误塞进 topPhotos 也会被剔除。
 * `sources.<axis>.source` 恒为 `'axial'` 或 `'oblique-fallback'`，让下游能区分
 * 「这个比例是正交视图量的」还是「斜视兜的」。
 *
 * @param {{frontPhotos?:Array, sidePhotos?:Array, topPhotos?:Array, obliquePhotos?:Array}} groups
 * @returns {{targetXY?:number, targetZY?:number, targetXZ?:number, sources:object}}
 */
export function aggregatePhotoAspects({ frontPhotos = [], sidePhotos = [], topPhotos = [], obliquePhotos = [] } = {}) {
  const out = { sources: {} };

  const axial = (list) => summarizeAspectGroup(list || [], { allowOblique: false });
  const fallback = (list) => summarizeAspectGroup(list || [], { allowOblique: true });

  // xy：front -> oblique
  const frontHit = axial(frontPhotos);
  const xy = frontHit || fallback(obliquePhotos);
  if (xy) {
    out.targetXY = xy.aspect;
    out.sources.xy = frontHit ? sourceOf(xy, frontPhotos, { allowOblique: false }) : sourceOf(xy, obliquePhotos, { allowOblique: true });
  }
  // zy：side -> oblique
  const sideHit = axial(sidePhotos);
  const zy = sideHit || fallback(obliquePhotos);
  if (zy) {
    out.targetZY = zy.aspect;
    out.sources.zy = sideHit ? sourceOf(zy, sidePhotos, { allowOblique: false }) : sourceOf(zy, obliquePhotos, { allowOblique: true });
  }
  // xz：只认 top/bottom（不兜底）。`allowOblique:false` 是**模块自身的保证**：
  // 即使调用方把斜视照片误塞进 topPhotos，也不会被当成平面轮廓比。
  const xz = summarizeAspectGroup(topPhotos || [], { allowOblique: false });
  if (xz) {
    out.targetXZ = xz.aspect;
    out.sources.xz = sourceOf(xz, topPhotos, { allowOblique: false });
  }
  return out;
}
