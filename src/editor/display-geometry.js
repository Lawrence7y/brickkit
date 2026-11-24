// 零件**显示几何**的唯一入口（按 partId）。
//
// 背景（用户此次反馈的原始问题）：
//   「详情旋转方向不对、真实底面/侧面几何缺失、特殊件退化方块」。
//   追下去发现不是三个孤立 bug，而是**几何来源分裂**：
//     · 舞台：模型内嵌了 `window.__LDRAW_GEOM__` 时画真实网格，否则参数化；
//     · 库卡缩略图 / 详情预览：无条件走 `geom.partGeometry()` 参数化外形；
//     · 图纸（booklet）：同样只看内嵌烘焙，不看库里那张卡。
//   于是同一件 3001 在模型里能看到底部管腔，在库里却是一块方砖 —— 用户在库里
//   学会的「这是什么形状」和放上去以后看到的不一致。
//
// 本模块把「一件零件的显示几何从哪来」收敛成一个函数，四处共用：
//   1. `window.__LDRAW_GEOM__`（模型内嵌烘焙，最准，含该模型用到的颜色）
//   2. `catalog/ldraw-pack.json`（精选 198 件的 .dat 依赖闭包，离线、真实网格）
//   3. `catalog/geom/<id>.bin.gz`（**全库按件真实几何**，按需懒加载；见 src/viewer/geom-assets.js）
//   4. 参数化 `partGeometry()`（兜底，并在 UI 上如实标注「真实几何缺失 / 待加载」）
//
// 为什么第 3 层必须「按件懒加载」：全库 gzip 约 60–85 MB，内联等于把首屏拖成几十秒；
// 而编辑器里同一时刻看得见的件只有十几件。所以：**同步路径永不 await**，
// 没加载就先按参数化画、并带 `why='真实几何待加载'` 标注，同时在后台发起这一次加载；
// 加载完成后清掉这件的解析缓存、通知上层重绘（缩略图/详情/舞台各自订阅）。
//
// 判据与红线：
//   · **只影响显示**。连接、碰撞、候选、扣合全部仍由 core 的 partBoxes / 连接器决定，
//     这里不碰任何判据（真实网格比碰撞代理大或小都不改变能不能装）。
//   · 优先级 1 保持原行为不变：模型内嵌几何是「这件在这份模型里的真实形状」，
//     包含正确颜色分组，切换它会让现有图纸/截图路径改变，所以不动。
//   · 优先级 3 必须能被 UI 区分出来（`status.real === false`），否则等于用方块冒充真实外形。

import * as THREE from 'three';
import { partGeometry, cat } from '../viewer/geom.js';
import { ldrawLocalGeometry, GEOM_TRANSFORM_VERSION, geometryCacheStats } from '../viewer/ldraw-geom.js';
import { createPackGeometrySource } from '../viewer/ldraw-pack.js';
import {
  loadGeomAsset, peekGeomAsset, hasGeomAsset, hasGeomAssetManifest, geomAssetManifestState, ensureGeomManifest,
  geomAssetFailure, describeGeomAssetFailure, geomAssetMeta, geomAssetStats,
  registerListener as registerAssetLoadListener, prefetchGeomAssets,
} from '../viewer/geom-assets.js';

/**
 * 缓存的调试/审计统计（只读，供 QA 与状态条展示）。
 * 记录**每次解析的来源**，让「库里画的是不是真几何」可被机器复核，而不是靠肉眼。
 */
export const geometryAudit = {
  /** partId → { source: 'embedded'|'pack'|'asset'|'param', why: string, datum?: object } */
  sources: new Map(),
  hits: { embedded: 0, pack: 0, asset: 0, param: 0 },
  misses: new Set(),
  /** 已经拿到按件真实几何的 partId（加载完成 → 上层重绘过一次） */
  assetLoaded: new Set(),
  /** 当前几何变换版本（缓存键前缀）；QA 用它核对「库卡/详情/舞台/图纸是否同一口径」 */
  transformVersion: GEOM_TRANSFORM_VERSION,
};

let packSource = null;
let packLoading = null;
let packMeta = null;

/**
 * 已经**发起过**按件真实几何加载的 partId。
 *
 * 为什么需要它：显示几何在同步路径上被反复调用（同一件在一次滚动里能被问几十次），
 * 每次都要触发加载的话，在失败场景（file:// / 404）会变成请求风暴。
 * 这里只做「一次一件」的门闩；真正的去重在 geom-assets 的在途 Promise 里。
 */
const assetRequested = new Set();
/** 清单懒取只踢一次（没有内联清单时才会走到，例如用了旧 dist） */
let manifestKicked = false;
/** 构建好的按件真实几何（id|color → ldrawLocalGeometry 结果 + triCount），避免每帧重查 */
const assetBuilt = new Map();
const ASSET_BUILT_LIMIT = 600;

/**
 * 这件是否**声明**有按件真实几何（清单里有它）。
 * 顺带懒取清单：没有内联清单的老构建也能在运行时补上（一次而已）。
 */
function assetDeclared(id) {
  if (hasGeomAsset(id)) return true;
  if (!manifestKicked && !hasGeomAssetManifest()) {
    manifestKicked = true;
    ensureGeomManifest().catch(() => {});
  }
  return false;
}

/** 后台发起一次按件加载（不 await，不阻塞同步路径）。 */
function requestGeomAsset(id) {
  if (assetRequested.has(id)) return;
  // 已确认不可用（file://、404、解压失败…）就不再重复请求：那不是"还没加载"，是"拿不到"
  if (geomAssetFailure(id)) return;
  assetRequested.add(id);
  loadGeomAsset(id).catch(() => {});
}

/** 这件是否已经确认「拿不到」（失败是终态；未加载不算）。 */
function assetFailureKnown(id) {
  return Boolean(geomAssetFailure(id));
}

/** 已加载命中：把解码结果 build 成 THREE 几何（带缓存）。 */
function assetGeometryOf(id, color) {
  const ck = `${id}|${color}`;
  const hit = assetBuilt.get(ck);
  if (hit) return hit;
  const decoded = peekGeomAsset(id);
  if (!decoded) return null;
  const g = ldrawLocalGeometry(`${ck}|asset`, {
    groups: decoded.groups, lines: decoded.lines,
  }, color);
  if (!g) return null;
  const out = { ...g, triCount: decoded.triCount || 0, assetBbox: decoded.bbox || null };
  assetBuilt.set(ck, out);
  while (assetBuilt.size > ASSET_BUILT_LIMIT) {
    const oldest = assetBuilt.keys().next().value;
    if (oldest === undefined) break;
    assetBuilt.delete(oldest);
  }
  return out;
}

/** 上层（main.js）订阅「某件真实几何已经就绪」：库卡缩略图、详情预览、舞台据此重绘。 */
const assetReadyListeners = new Set();

/**
 * 按件真实几何加载完成 → 清掉这件的解析缓存并向上转发。
 *
 * 为什么必须清 `geometryAudit.sources`：显示几何的调用方（库卡徽标、详情、属性栏）
 * 读的是这张表里的结论；不清的话「这一件现在是真实网格」永远不会被看到，
 * 用户会一直看到「简化外形」而屏幕上的形状已经变了。
 */
registerAssetLoadListener((info) => {
  const id = String(info?.partId ?? '');
  if (!id) return;
  geometryAudit.sources.delete(id);
  geometryAudit.misses.delete(id);
  geometryAudit.assetLoaded.add(id);
  for (const fn of assetReadyListeners) {
    try { fn({ partId: id, triCount: info?.triCount || 0 }); } catch { /* 订阅方不许影响几何 */ }
  }
});

export function onGeometryAssetReady(fn) {
  if (typeof fn !== 'function') return () => {};
  assetReadyListeners.add(fn);
  return () => assetReadyListeners.delete(fn);
}

/** 上层（geom-refresh / thumbnails）订阅「精选真实几何包已就绪」：清除先前的参数化缓存并触发重绘。 */
const packReadyListeners = new Set();

export function onLdrawPackReady(fn) {
  if (typeof fn !== 'function') return () => {};
  packReadyListeners.add(fn);
  return () => packReadyListeners.delete(fn);
}

/** 批量预取（库卡进入可视区 / 模型用到的件 / 打开详情）——失败静默。 */
export function prefetchGeometryAssets(ids) {
  return prefetchGeomAssets(ids);
}

/** 单件的按件几何状态（只读，供 UI 与 QA）：清单是否声明、是否已加载、失败原因。 */
export function geomAssetStatusOf(partId) {
  const id = String(partId ?? '');
  const declared = assetDeclared(id);
  const loaded = Boolean(peekGeomAsset(id));
  const reason = geomAssetFailure(id);
  return {
    declared,
    loaded,
    reason,
    text: reason ? describeGeomAssetFailure(reason) : (declared && !loaded ? '真实几何待加载' : ''),
    meta: declared ? geomAssetMeta(id) : null,
    stats: geomAssetStats(),
  };
}

/**
 * 注入 LDraw 包（由 main.js 在启动时调用一次）。
 *
 * 为什么不在这里自己 import JSON：包是 **gzip+base64**（0.12MB），需要异步解压；
 * 而本模块被缩略图/详情/舞台在同步路径上调用，不能 await。
 * 所以由启动流程先解好、再交进来；没解好之前一律走参数化并标注为「待加载」。
 *
 * @param {{source:object, meta:object}} arg
 */
export function setLdrawPack({ source, meta } = {}) {
  packSource = source || null;
  packMeta = meta || null;
  const upgraded = [];
  for (const [k, s] of [...geometryAudit.sources]) {
    if (s && s.source === 'param' && (!source || typeof source.has !== 'function' || source.has(k))) {
      geometryAudit.sources.delete(k);
      geometryAudit.misses.delete(k);
      upgraded.push(k);
    }
  }
  if (source) {
    for (const fn of packReadyListeners) {
      try { fn({ source, meta, upgraded }); } catch { /* 订阅方不许影响几何 */ }
    }
  }
}

export function getLdrawPackMeta() {
  return packMeta;
}

/** 是否已经装载了精选真实几何包。 */
export function hasLdrawPack() {
  return Boolean(packSource);
}

/**
 * 由 main.js 调用的装载器：把 `catalog/ldraw-pack.json`（已经内嵌进构建）解压成源。
 *
 * @param {object} json  build 时内嵌的包对象
 * @param {(id:string)=>object} defOf  取目录定义（只用 ldrawOrigin/h）
 * @returns {Promise<{source:object, meta:object}>}
 */
export async function loadLdrawPack(json, defOf) {
  if (packLoading) return packLoading;
  const { decodePackBlob } = await import('../viewer/ldraw-pack.js');
  packLoading = (async () => {
    const files = await decodePackBlob(json.blob);
    const source = createPackGeometrySource({ files, aliases: json.aliases || {}, defOf });
    const meta = {
      files: files.size,
      curated: (json.curatedParts || []).length,
      license: json.license || null,
      sha256Raw: json.sha256Raw || null,
      bytesGz: json.bytesGz || null,
    };
    setLdrawPack({ source, meta });
    return { source, meta };
  })();
  return packLoading;
}

/**
 * 该 partId 是否有「真实网格」路径：内嵌烘焙 → 精选包 → 按件资产（清单声明）。
 *
 * 注意「有路径」不等于「现在已加载」：按件资产要加载完才画得出来。
 * 需要「现在屏幕上是不是真实网格」请用 displayGeometryStatus().real。
 */
export function hasRealGeometry(partId, embedded = null) {
  const id = String(partId ?? '');
  if (embedded && embedded.data) {
    for (const color of Object.keys(embedded.data)) {
      const [p] = color.split('|');
      if (p === id) return true;
    }
  }
  if (packSource && packSource.has(id)) return true;
  return assetDeclared(id);
}

/** 内嵌烘焙里是否**有这一件**（按 part|color 键的零件段匹配）。 */
function embeddedFor(embedded, partId, color) {
  if (!embedded || !embedded.data) return null;
  const exact = embedded.data[`${partId}|${color}`];
  if (exact) return { key: `${partId}|${color}`, baked: exact };
  // 同一件在模型里以别的颜色出现过：几何（顶点）与颜色无关，可以借用来显示，
  // 但要把主色换成本次请求的颜色（ldrawLocalGeometry 的第二参就是它）。
  for (const key of Object.keys(embedded.data)) {
    if (key.split('|')[0] === partId) return { key, baked: embedded.data[key], borrowed: true };
  }
  return null;
}

/**
 * 取一件零件的**显示几何**。
 *
 * 返回值形状与 `geom.partGeometry` 兼容（`main/glass/edges/extras`），并额外带：
 *   · `source`: 'embedded' | 'pack' | 'param'
 *   · `real`:   是否真实网格（官方 .dat 展开）
 *   · `why`:    非真实时的具体原因（给 UI 直接展示）
 *   · `triCount`
 *
 * @param {string} partId
 * @param {{color?:number|string, embedded?:object}} [opts]
 *   embedded = `window.__LDRAW_GEOM__`；不传则只查精选包 / 参数化。
 */
export function partDisplayGeometry(partId, opts = {}) {
  const id = String(partId ?? '');
  const color = opts.color ?? 16;
  const embedded = opts.embedded || null;

  /**
   * 强制参数化通道。
   *
   * 为什么加这一层：`window.__GEOM_PARAM__` 的语义就是「显式关掉查看器的 LDraw 通道」
   * （cli 的 `--geom param` 用它），但本模块此前**根本不读这个旗标** ——
   * 于是优先级 1（内嵌烘焙）与 2（精选包）永远胜出，`--geom param` 成了空操作。
   * 第六次独立审查从 cli 侧抓出了旗标写入的 bug（已修），
   * 修完仍无效，才定位到这一层。
   *
   * 红线保持不变：**正常构建里这个旗标不存在（undefined）**，所以优先级 1/2 的行为一字不改；
   * 只有显式把 `__GEOM_PARAM__=true` 的页面（CLI 的 param 渲染/自测）才会跳过前两级。
   * 本层仍然只影响显示，不碰连接、碰撞与候选判据。
   */
  const forceParam = opts.forceParam !== undefined
    ? Boolean(opts.forceParam)
    : (typeof window !== 'undefined' && window.__GEOM_PARAM__ === true);

  // ① 模型内嵌烘焙（该模型自己的真实几何，颜色分组已就绪）
  const emb = forceParam ? null : embeddedFor(embedded, id, color);
  if (emb) {
    const g = ldrawLocalGeometry(emb.key, emb.baked, color);
    if (g) {
      const out = shapeOf(g, { source: 'embedded', real: true, why: '' });
      geometryAudit.sources.set(id, { source: 'embedded', why: '' });
      geometryAudit.hits.embedded += 1;
      return out;
    }
  }

  // ② 精选真实几何包（forceParam 时同样跳过）
  if (!forceParam && packSource && packSource.has(id)) {
    const built = packSource.build(id, color);
    if (built) {
      const g = ldrawLocalGeometry(`${id}|${color}|pack`, {
        groups: built.groups, lines: built.lines,
      }, color);
      if (g) {
        const out = shapeOf(g, {
          source: 'pack', real: true, why: '', stats: built.stats,
          // 安装基准面的取证信息（哪个 LDraw y 被映射到本地 y=0、依据什么、以及异常类别）
          datum: built.datum || null, fit: built.fit || null,
        });
        geometryAudit.sources.set(id, { source: 'pack', why: '', datum: built.datum || null });
        geometryAudit.hits.pack += 1;
        return out;
      }
    }
  }

  /**
   * ③ 全库按件真实几何（`catalog/geom/<id>.bin.gz`）。
   *
   * 只有**已加载命中**才用；没加载就当场发起后台加载、本次仍走参数化并如实标注
   * （同步路径不能 await：缩略图/详情/舞台都在同一帧里取几何）。
   * 加载完成由下面的监听器清缓存并通知 UI 重绘，下一次取几何就会命中这一层。
   */
  const assetAvailable = forceParam ? false : assetDeclared(id);
  /** 清单本身缺失/不可用：这时「按件几何」这条路整体不通，原因要说清楚，不能推给精选包。 */
  const manifestState = geomAssetManifestState();
  const noManifest = !assetAvailable && (manifestState === 'unavailable' || manifestState === 'unknown');
  if (assetAvailable) {
    const built = assetGeometryOf(id, color);
    if (built) {
      const out = shapeOf(built, {
        source: 'asset',
        real: true,
        why: '',
        stats: { triCount: built.triCount, bbox: built.assetBbox || null },
        asset: { available: true, loaded: true, reason: '' },
        // 按件资产是从「安装基准面」对齐的本地框架（与精选包同一约定），
        // 但它不带 datum 诊断（二进制契约里没有这一项）——如实留空，不编造。
        datum: null,
      });
      geometryAudit.sources.set(id, { source: 'asset', why: '' });
      geometryAudit.hits.asset += 1;
      geometryAudit.misses.delete(id);
      return out;
    }
    /**
     * 走到这里说明「清单里有这件，但内存里已经没有解码结果」——两种可能：
     *   还没加载过；或者被 DECODED_LIMIT 淘汰了（长会话滚过几千件之后会发生）。
     * 后者如果不再允许重载，就会永久停在参数化外形上（assetRequested 是门闩）。
     * 所以这里显式放开门闩：真正的去重仍在 geom-assets 的在途 Promise 上。
     */
    if (!assetFailureKnown(id)) assetRequested.delete(id);
    requestGeomAsset(id);
  }

  // ④ 参数化兜底：**明确标注**，不当成真实外形
  const param = partGeometry(id);
  const assetFailure = assetAvailable ? geomAssetFailure(id) : '';
  const why = !cat.parts[id] ? '目录里没有这件零件'
    : assetAvailable
      ? (assetFailure ? `真实几何不可用：${describeGeomAssetFailure(assetFailure)}` : '真实几何待加载')
      : noManifest
        ? '按件真实几何清单缺失（node tools/build-geom-assets.mjs 生成后用 node build.mjs 重建）'
        : (packSource ? '精选真实几何包里没有这件（官方 .dat 未收录或不在精选 198 件内）' : '真实几何包尚未载入');
  const out = shapeOf(param, {
    source: 'param',
    real: false,
    why,
    simplified: param.simplified,
    degraded: param.degraded,
    asset: assetAvailable
      ? { available: true, loaded: false, pending: !assetFailure, reason: assetFailure }
      : { available: false, loaded: false, pending: false, reason: '' },
  });
  geometryAudit.sources.set(id, { source: 'param', why });
  geometryAudit.hits.param += 1;
  geometryAudit.misses.add(id);
  return out;
}

/** 把各种来源的几何对象规整成同一个消费形状。 */
function shapeOf(g, extra) {
  const main = g.main || null;
  let triCount = 0;
  if (main && main.attributes?.position) triCount = main.attributes.position.count / 3;
  return {
    main,
    glass: g.glass || null,
    edges: g.edges || null,
    extras: g.extras || null,
    bbox: g.bbox || null,
    triCount,
    fromLdraw: Boolean(g.fromLdraw || extra?.real),
    ...extra,
  };
}

/**
 * 显示几何的**状态**（供库卡/详情/属性栏/状态条显示）。
 * 与旧的 `geometryStatus` 语义差别：旧函数只回答「参数化外形是否简化」，
 * 新函数回答「这件现在显示的是不是真实网格、若不是为什么」。
 */
export function displayGeometryStatus(partId, embedded = null) {
  const id = String(partId ?? '');
  if (!cat.parts[id]) return { known: false, real: false, simplified: false, degraded: '', source: null, why: '目录里没有这件零件' };
  const cached = geometryAudit.sources.get(id);
  if (cached) {
    return {
      known: true,
      real: cached.source !== 'param',
      source: cached.source,
      simplified: cached.source === 'param',
      degraded: cached.source === 'param' ? paramGap(id) : '',
      why: cached.why,
    };
  }
  // 没解析过：只回答**能否**用真实网格，不触发冷建（库卡建卡时调它，不能把首屏拖慢）
  // forceParam 时必须如实回答 param —— 否则状态说「真实」而实际渲染是参数化，等于骗验收。
  const forceParam = typeof window !== 'undefined' && window.__GEOM_PARAM__ === true;
  if (forceParam) {
    return {
      known: true, real: false, source: 'param', simplified: true,
      degraded: 'forced-param（__GEOM_PARAM__ 显式要求参数化通道）',
      why: 'forced-param（__GEOM_PARAM__ 显式要求参数化通道）',
    };
  }
  /**
   * 优先级与 partDisplayGeometry 完全同源：embedded → pack → asset → param。
   *
   * asset 这一档必须区分「声明有、但还没加载」与「已加载」：
   * 前者如实回答 real=false + why='真实几何待加载'（徽标会显示成「待加载」），
   * 否则等于在加载完成之前就替屏幕上那块方块背书。
   */
  const emb = embeddedFor(embedded, id, 16);
  if (emb) {
    return {
      known: true, real: true, source: 'embedded', simplified: false, degraded: '', why: '',
      asset: assetStatusBrief(id),
    };
  }
  if (packSource && packSource.has(id)) {
    return {
      known: true, real: true, source: 'pack', simplified: false, degraded: '', why: '',
      asset: assetStatusBrief(id),
    };
  }
  if (assetDeclared(id)) {
    const loaded = Boolean(peekGeomAsset(id));
    const reason = geomAssetFailure(id);
    const why = loaded ? '' : (reason ? `真实几何不可用：${describeGeomAssetFailure(reason)}` : '真实几何待加载');
    return {
      known: true,
      real: loaded,
      source: 'asset',
      simplified: !loaded,
      degraded: why,
      why,
      pending: !loaded && !reason,
      asset: { declared: true, loaded, reason, text: why, meta: geomAssetMeta(id) },
    };
  }
  const ms = geomAssetManifestState();
  const manifestGap = ms === 'unavailable' || ms === 'unknown'
    ? '按件真实几何清单缺失（node tools/build-geom-assets.mjs 生成后用 node build.mjs 重建）'
    : '';
  const paramWhy = manifestGap || (packSource ? '精选真实几何包里没有这件' : '真实几何包尚未载入');
  return {
    known: true,
    real: false,
    source: 'param',
    simplified: true,
    degraded: paramWhy,
    why: paramWhy,
    asset: { declared: false, loaded: false, reason: '', text: '', meta: null },
  };
}

/** 状态里附带的按件资产摘要（不含清单统计，避免每次状态查询都建对象）。 */
function assetStatusBrief(id) {
  const declared = assetDeclared(id);
  if (!declared) return { declared: false, loaded: false, reason: '', text: '', meta: null };
  const loaded = Boolean(peekGeomAsset(id));
  const reason = geomAssetFailure(id);
  return { declared, loaded, reason, text: loaded ? '' : '真实几何待加载', meta: null };
}

function paramGap(id) {
  try {
    const g = partGeometry(id);
    return g?.degraded || '';
  } catch { return ''; }
}

/** QA 只读：当前各来源的命中数与缺件清单（不含几何本体）。 */
export function geometryAuditSnapshot() {
  const anomalies = {};
  let withDatum = 0;
  for (const [, v] of geometryAudit.sources) {
    if (!v || !v.datum) continue;
    withDatum += 1;
    const a = v.datum.anomaly || 'unknown';
    anomalies[a] = (anomalies[a] || 0) + 1;
  }
  return {
    hits: { ...geometryAudit.hits },
    resolved: geometryAudit.sources.size,
    paramParts: [...geometryAudit.sources.entries()].filter(([, v]) => v.source === 'param').map(([k]) => k).slice(0, 200),
    misses: [...geometryAudit.misses].slice(0, 200),
    pack: packMeta ? { ...packMeta, curated: packMeta.curated } : null,
    /** 按件真实几何（catalog/geom）的清单/缓存/失败分布 —— 「这一件为什么还是近似外形」的可核对证据 */
    assets: geomAssetStats(),
    /** 已加载完成的件（体积受 ASSET_BUILT_LIMIT 约束，这里给出计数与抽样） */
    assetLoaded: geometryAudit.assetLoaded.size,
    assetLoadedSample: [...geometryAudit.assetLoaded].slice(0, 50),
    three: THREE.REVISION ? String(THREE.REVISION) : null,
    /** 安装基准面的异常分布（hangs-below 是正常下挂结构，catalog-conflict/未核实才是要看的） */
    datum: { withDatum, anomalies },
    /** 几何缓存是否全部落在当前变换版本（混版 = 有路径漏了版本号） */
    cache: geometryCacheStats(),
  };
}
