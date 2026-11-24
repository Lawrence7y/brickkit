// Part Asset v1：把现有 catalog/parts.json + catalog/parts-ldraw.json 规范化成
// 「按件加载的版本化定义 + 全库索引 + 覆盖层」，并保持与 core 引擎完全一致的行为。
//
// 设计要点（对应 PRD §5）：
//   - 权威分离：原始目录（source）→ 规范化定义（definition）→ 覆盖（overrides），生效结果记合并来源
//   - 能力三分离：render / collide / assemble 各自独立判定，禁止一个 checked 代表三者
//   - 稳定接口 ID：由语义位置生成（见 ids.js），旧数组下标走 legacyIndex 固定映射
//   - 按需加载：loadDefinition(partId) 只读一个文件；不得要求加载全库
//   - 缓存键包含源几何 + 覆盖 + 转换器 + profile 哈希；输入变化自动失效
//
// 本模块不复制 core 的几何/连接算法：连接器位置一律调用 core.partConnectors，
// 保证「资产定义」与「引擎实际扣合」用的是同一套数。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { partConnectors, partBoxes, mergeCatalogParts, FORMAT as LEGACY_FORMAT } from '../core.js';
import { aggregateFixtures } from './fixtures.js';
import { normalizeCollisionOverride } from './units.js';
import {
  gridToLdu, makeConnectorId, makeLegacyIndex, connectorTypeOf,
  MATE_PROFILE_OF, dirToOrientationId, LDU_PER_STUD, LDU_PER_PLATE,
} from './ids.js';

export const ASSET_INDEX_FORMAT = 'brickkit-asset-index';
export const ASSET_INDEX_VERSION = '1.0.0';
// 覆盖条目规范版本（catalog-semantics 二期 S2，docs/catalog-semantics-migration-plan.md §3）：
// 缺省 = legacy@1（只读兼容：collision 单位缺省按格/片应用，绝不默认视为 LDU）；
// 新条目必须显式 "brickkit-asset-override@2"，且 collision.units ∈ { ldu, grid-plate-corner }。
export const OVERRIDE_SPEC_V2 = 'brickkit-asset-override@2';
// 1.1.0：定义新增 fixtureEvidence / capabilities.assemble.connectorTypes+placeableConnectorTypes /
// capabilities.collide.collisionDeclared 字段（catalog-semantics 一期）。主版本仍为 1，
// loadDefinition 的主版本检查不拒绝旧 1.0.0 定义；contentHash 翻转由新增字段本身导致（lock.js 不读本常量）。
export const PART_SCHEMA_VERSION = '1.1.0';
export const DEFINITION_CONVERTER = 'assets-v1/build-definition@1';

/** 契约连接类型全集（ids.js connectorTypeOf 可产出的全部取值；B3 尾部自检用） */
export const CONTRACT_CONNECTOR_TYPES = Object.freeze([
  'stud', 'antistud', 'bar', 'clip', 'pin', 'hole', 'axle', 'rim', 'tyre', 'ball', 'socket', 'minifig-peg', 'minifig-socket',
]);
/**
 * 候选引擎实际实现了配对判定的类型子集（candidates.js matchesStudAntistud：
 * top|side×antistud、ball×socket）。placeableConnectorTypes = 本件类型 ∩ 此集合，
 * 与 verified 解耦——未验证只影响 verifiedConnectorTypes，不影响「引擎真能扣」这一事实。
 */
export const ENGINE_PLACEABLE_TYPES = Object.freeze(['stud', 'antistud', 'ball', 'socket']);

/** 默认装配 profile（PRD §5.3 建议初值；须先用正/错配对夹具验证后才能冻结） */
export const DEFAULT_PROFILE = {
  profileId: 'default-2026-10-26',
  version: '1.0.0',
  transformEpsLdu: 1e-6,
  connectorPositionTolLdu: 0.05,
  connectorAngleTolDeg: 0.1,
  collisionEpsLdu: 0.8,
  // core 的 boxesCollide 用「格/片」口径；这里显式记录换算来源，避免两套容差漂移
  legacyCollisionTol: { stud: 0.04, plate: 0.10 },
};

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sha256Json = (obj) => sha256(Buffer.from(JSON.stringify(obj), 'utf8'));

/**
 * 稳定内容哈希：只对语义字段排序后序列化，排除 recordedAt / generatedAt 等易变元数据。
 *
 * 注意 source.sha256 刻意参与哈希：它是「源文件变了 → 缓存必须失效」的依据
 * （见 test/assets-assembly.test.mjs 的 ST-01）。代价是改任一零件会让全库
 * contentHash 一起变，进而使既有 assetLock 全部失配 —— 这是有意的保守取舍：
 * 宁可要求重新冻结锁，也不要让旧锁悄悄核验新定义。
 */
export function contentHashOf(obj) {
  const VOLATILE = new Set(['recordedAt', 'generatedAt', 'checkedAt', 'extractedAt']);
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) {
        if (VOLATILE.has(k)) continue;
        out[k] = strip(v[k]);
      }
      return out;
    }
    return v;
  };
  return sha256Json(strip(obj));
}

// ---------------------------------------------------------------- 原始目录读取

/**
 * 读取并合并现有两个目录，保留来源标记。
 * curated（catalog/parts.json）优先于 ext（catalog/parts-ldraw.json）——与 CLI 的合并顺序一致。
 */
export function readRawCatalog(root, opts = {}) {
  const curatedPath = path.join(root, 'catalog/parts.json');
  const extPath = path.join(root, 'catalog/parts-ldraw.json');
  const colorsPath = path.join(root, 'catalog/colors.json');

  const curatedBuf = fs.readFileSync(curatedPath);
  const extBuf = fs.existsSync(extPath) ? fs.readFileSync(extPath) : null;
  const curated = JSON.parse(curatedBuf.toString('utf8'));
  const extDoc = extBuf ? JSON.parse(extBuf.toString('utf8')) : { parts: {} };
  const colors = JSON.parse(fs.readFileSync(colorsPath, 'utf8'));

  // 源哈希按「归一化行尾后的文本」计算：同一份内容在 Windows（autocrlf 检出为 CRLF）
  // 与 Linux（LF）下字节不同但语义相同，用原始字节做校验会让别的机器一检出就报过期。
  const normSha = (buf) => sha256(Buffer.from(buf.toString('utf8').split('\r\n').join('\n'), 'utf8'));

  // 必须走唯一合并实现 mergeCatalogParts（字段级继承实测连接器），禁止条目级整条覆盖——
  // 否则精选件（如 48336/63868/60478）在资产定义里会丢掉官方 .dat 实测接口、退回合成位置，
  // 造成 CLI/core 与资产层接口数量与坐标不一致。
  // 注意：readRawCatalog 读的是未经覆盖层修改的纯基线目录，故默认禁用自动 overrides 合并。
  const mergedDefs = mergeCatalogParts(extDoc.parts || {}, curated.parts || {}, { overrides: opts.overrides || {} });
  const merged = {};
  for (const [id, def] of Object.entries(mergedDefs)) {
    const inCurated = Object.hasOwn(curated.parts || {}, id);
    const inExt = Object.hasOwn(extDoc.parts || {}, id);
    merged[id] = inCurated
      ? { def, sourceType: 'curated', overridesExtracted: inExt }
      : { def, sourceType: 'extracted' };
  }
  return {
    merged,
    colors: colors.colors || {},
    sourceHashes: {
      curated: { file: 'catalog/parts.json', sha256: normSha(curatedBuf), bytes: curatedBuf.length },
      extracted: extBuf ? { file: 'catalog/parts-ldraw.json', sha256: normSha(extBuf), bytes: extBuf.length } : null,
      colors: { file: 'catalog/colors.json', sha256: normSha(fs.readFileSync(colorsPath)), bytes: fs.statSync(colorsPath).size },
      ...(fs.existsSync(path.join(root, 'catalog/ldraw/manifest.json')) ? {
        geometry: { file: 'catalog/ldraw/manifest.json', sha256: normSha(fs.readFileSync(path.join(root, 'catalog/ldraw/manifest.json'))), bytes: fs.statSync(path.join(root, 'catalog/ldraw/manifest.json')).size },
      } : {}),
    },
    catalogMeta: { format: curated.format, version: curated.version, units: curated.units },
  };
}

// ---------------------------------------------------------------- 能力三分离

/**
 * 从核心目录条目推导三类能力，逐项给出 state 与理由。
 * 关键：不允许一个 checked:true 同时代表 render/collide/assemble。
 *
 * @param {object} def 核心目录条目
 * @param {object} ctx { hasDat?, datSha256?, connectorCount?, connectorTypes?, assembleVerified?, fixtureVerifiedTypes? }
 */
export function deriveCapabilities(def, ctx = {}) {
  // —— 渲染 ——
  const hasDat = Boolean(ctx.hasDat);
  const render = hasDat
    ? { state: 'measured', geometryKind: 'ldraw-mesh', note: 'catalog/ldraw 中存在对应 .dat，渲染可走官方几何' }
    : { state: 'inferred', geometryKind: 'parametric', note: '无 .dat 镜像；只能按 kind/size/h 参数化近似，与真实外形有差异' };

  // —— 碰撞 ——
  // core 的 partBoxes 对大部分件按 kind 生成单盒；带 boxes 的凹形件是多盒分解；
  // 缺 vH/dir 的 bracket 会抛错（P0-b 守卫），这类件碰撞不可信。
  let collide;
  if (def.occupies === false) {
    // A1：声明性豁免不是实测证据，不得给最高级 verified（契约：verified 需有通过的正反用例）
    collide = {
      state: 'assumed',
      boxCount: 0,
      collisionDeclared: true,
      note: '声明性豁免：目录声明 occupies:false，引擎碰撞空集（core partBoxes 对该类件返回 []），非实测；不得当作 verified',
    };
  } else if (def.kind === 'bracket' && (typeof def.vH !== 'number' || (def.dir !== 'up' && def.dir !== 'down'))) {
    collide = { state: 'unsupported', boxCount: 0, note: 'bracket 缺 vH/dir，partBoxes 会拒绝生成包围盒' };
  } else if (Array.isArray(def.boxes) && def.boxes.length) {
    collide = {
      state: !def.boxesIncomplete && def.boxesSource === 'measured' ? 'measured' : 'inferred',
      boxCount: def.boxes.length,
      note: def.boxesIncomplete
        ? `碰撞代理尚不完整：${def.boxesLimitations || '存在未覆盖实体特征'}`
        : `多盒分解（boxesSource=${def.boxesSource || '未标注'}）；空腔留空由 validate 的 3D 盒检查负责`,
    };
  } else if (def.needsManualBoxes) {
    collide = { state: 'unsupported', boxCount: 0, note: `需手工多盒分解：${def.needsManualBoxesReason || '未给原因'}` };
  } else {
    collide = {
      state: 'inferred',
      boxCount: 1,
      note: '按 kind/size/h 生成的单实心盒；凹形件会高估体积（保守，不产生假阴性穿模，但可能误报）',
    };
  }

  // —— 装配 ——
  // 有真实连接器且类型可归类 → measured；无连接器 → unsupported（不能当作可装配）。
  // placeableConnectorTypes（B-2 修订）：与 verified 解耦，只回答「引擎实现了配对、本件这些类型真能被扣合」；
  // verifiedConnectorTypes（A1 修订）：仅由真实执行的正/负配对夹具产生（ctx.fixtureVerifiedTypes，
  // 由 buildDefinition 按「该类型全部接口都有 ≥1 正且 ≥1 负」规则计算），不得把未验证类型写进来。
  let assemble;
  if (ctx.connectorCount === 0) {
    assemble = {
      state: 'unsupported',
      connectorTypes: [],
      placeableConnectorTypes: [],
      verifiedConnectorTypes: [],
      note: '未生成任何连接器；该件不能参与装配求解',
    };
  } else if (ctx.connectorCount === undefined) {
    assemble = {
      state: 'unknown',
      connectorTypes: [],
      placeableConnectorTypes: [],
      verifiedConnectorTypes: [],
      note: '未计算连接器',
    };
  } else {
    const types = [...new Set((ctx.connectorTypes || []))];
    const placeable = types.filter((t) => ENGINE_PLACEABLE_TYPES.includes(t));
    const fixtureVerified = [...new Set(ctx.fixtureVerifiedTypes || [])].filter((t) => types.includes(t));
    const verified = ctx.assembleVerified ? types : fixtureVerified;
    const allVerified = types.length > 0 && types.every((t) => verified.includes(t));
    assemble = {
      state: ctx.assembleVerified || allVerified ? 'verified' : 'measured',
      connectorTypes: types,
      placeableConnectorTypes: placeable,
      verifiedConnectorTypes: verified,
      note: ctx.assembleVerified
        ? '有通过的正/负配对夹具（调用方显式声明 verifiedParts）'
        : allVerified
          ? `全部连接类型（${types.join('/')}）都有真实执行的正/负配对夹具`
          : verified.length
            ? `类型 ${verified.join('/')} 经真实执行的正/负配对夹具验证；其余类型尚未跑夹具，不得宣称 verified`
            : '连接器由 .dat/目录实测生成，尚未跑配对夹具，除已列入 fixture 的类型外不得宣称 verified',
    };
  }
  return { render, collide, assemble };
}

/**
 * A2（P2 修订）：从**规范化 definition**（无 kind/vH/dir/occupies/boxesSource 原始字段）重推导能力。
 * 仅在 applyOverrides 应用 collision / connectors / connectorGroups 后调用。
 *
 * 实现必须镜像 build 时 deriveCapabilities 的分支嵌套（index.js deriveCapabilities）：
 * occupiesVolume:false 与 state:'unsupported' 先判；多盒分支内部的 measured 判定
 * （evidence.grade==='measured' 且 complete!==false）必须在 boxes.length>0 分支之内——
 * 若按映射表行序字面实现会先落多盒分支，4740 仍会得到 inferred/9（v3 漂移⑥）。
 *
 * 单位注意（P6）：definitions 基线 collision.boxes 为 LDU，overrides 现存条目为格/片；
 * 这里只取 boxes.length 参与 state/boxCount，**不做任何坐标级解释**。
 *
 * @param {object} definition 规范化定义（buildDefinition / applyOverrides 产物）
 */
export function deriveCapabilitiesFromDefinition(definition) {
  const connCount = connectorCountOf(definition);
  const connTypes = connectorTypesOf(definition);
  const collision = definition.collision || {};

  const render = definition.geometry?.kind === 'ldraw-mesh'
    ? { state: 'measured', geometryKind: 'ldraw-mesh', note: 'catalog/ldraw 中存在对应 .dat，渲染可走官方几何' }
    : { state: 'inferred', geometryKind: 'parametric', note: '无 .dat 镜像；只能按 kind/size/h 参数化近似，与真实外形有差异' };

  let collide;
  if (collision.occupiesVolume === false) {
    collide = {
      state: 'assumed',
      boxCount: 0,
      collisionDeclared: true,
      note: '声明性豁免：目录声明 occupies:false，引擎碰撞空集（core partBoxes 对该类件返回 []），非实测；不得当作 verified',
    };
  } else if (collision.state === 'unsupported') {
    // needsManualBoxes / bracket 缺参 / partBoxes 抛错三种来源在定义层统一保留 state 与原 note
    collide = { state: 'unsupported', boxCount: 0, note: collision.note || '碰撞代理不可信（needsManualBoxes / bracket 缺参 / partBoxes 抛错）' };
  } else if (Array.isArray(collision.boxes) && collision.boxes.length) {
    const complete = collision.complete !== false;
    const measured = complete && collision.evidence?.grade === 'measured';
    collide = {
      state: measured ? 'measured' : 'inferred',
      boxCount: collision.boxes.length,
      note: complete
        ? `多盒分解（${collision.boxes.length} 盒）；空腔留空由 validate 的 3D 盒检查负责`
        : `碰撞代理尚不完整：${collision.limitations || '存在未覆盖实体特征'}`,
    };
  } else {
    collide = {
      state: 'inferred',
      boxCount: 1,
      note: '按 kind/size/h 生成的单实心盒；凹形件会高估体积（保守，不产生假阴性穿模，但可能误报）',
    };
  }

  const fixtureVerified = fixtureVerifiedTypesOf(definition);
  let assemble;
  if (connCount === 0) {
    assemble = {
      state: 'unsupported',
      connectorTypes: [],
      placeableConnectorTypes: [],
      verifiedConnectorTypes: [],
      note: '未生成任何连接器；该件不能参与装配求解',
    };
  } else {
    const placeable = connTypes.filter((t) => ENGINE_PLACEABLE_TYPES.includes(t));
    const allVerified = connTypes.length > 0 && connTypes.every((t) => fixtureVerified.includes(t));
    assemble = {
      state: allVerified ? 'verified' : 'measured',
      connectorTypes: connTypes,
      placeableConnectorTypes: placeable,
      verifiedConnectorTypes: fixtureVerified,
      note: allVerified
        ? `全部连接类型（${connTypes.join('/')}）都有真实执行的正/负配对夹具`
        : fixtureVerified.length
          ? `类型 ${fixtureVerified.join('/')} 经真实执行的正/负配对夹具验证；其余类型尚未跑夹具，不得宣称 verified`
          : '连接器由 .dat/目录实测生成，尚未跑配对夹具，除已列入 fixture 的类型外不得宣称 verified',
    };
  }
  return { render, collide, assemble };
}

/**
 * B1：从 definition.fixtureEvidence 计算类型级已验证集合。
 * 规则（不泛化）：类型 T 收录当且仅当 T 的**每一个**接口（含同位置去重后缀变体，共用 baseId 证据）
 * 都有 positive≥1 且 negative≥1 的真实执行证据。
 */
export function fixtureVerifiedTypesOf(definition) {
  const ev = definition.fixtureEvidence || {};
  const groups = definition.connectorGroups || [];
  const out = [];
  for (const t of connectorTypesOf(definition)) {
    const gs = groups.filter((g) => g.t === t);
    if (!gs.length) continue;
    const ok = gs.every((g) => {
      const face = g.d && g.d !== '+y' ? { face: g.d } : {};
      return (g.items || []).every((it) => {
        const e = ev[makeConnectorId(t, [it[0], it[1], it[2]], face)];
        return e && e.positive >= 1 && e.negative >= 1;
      });
    });
    if (ok) out.push(t);
  }
  return out;
}

// ---------------------------------------------------------------- 单件定义

/**
 * 生成单个零件的规范化定义（LDU 统一空间 + 稳定接口 ID + 能力三分离）。
 *
 * @param {string} partId
 * @param {object} def 核心目录条目
 * @param {object} opts { sourceType, sourceHashes, colors, overrides, profile, datInfo }
 */
export function buildDefinition(partId, def, opts = {}) {
  const profile = opts.profile || DEFAULT_PROFILE;
  const sourceType = opts.sourceType || 'extracted';

  // 用中心原点探针调用 core 的连接器生成，保证与引擎同一套数
  const probe = { id: '_probe', part: partId, color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  let conn;
  try {
    conn = partConnectors(probe, def);
  } catch (e) {
    conn = null;
  }

  // —— 连接器紧凑存储 ——
  // 全库 21.3 万个连接器，逐条展开成完整对象约 162 MB（PRD §5.5 明确要求按需打包与体积控制）。
  // 这里按 (type, role, orientationId, kind, dir, mateProfile) 分组，组内只存
  // 位置三元组 + 旧数组下标；完整接口对象由 expandConnectorGroups() 在运行时按需生成，
  // ID 由语义位置确定，与数组顺序无关。
  const raw = [];
  const warnings = [];
  if (conn) {
    const collect = (entry, collection) => {
      const mapped = connectorTypeOf(entry);
      if (!mapped) {
        warnings.push(`连接器 ${entry.label || entry.kind}#${entry.index} 无法归类为契约类型（kind=${entry.kind}）`);
        return;
      }
      const orientationId = dirToOrientationId(entry.dir || '+y');
      if (orientationId === null) {
        warnings.push(`连接器 ${entry.label || entry.kind} 朝向 ${entry.dir} 无法映射到 24 姿态表`);
        return;
      }
      raw.push({
        type: mapped.type,
        role: mapped.role,
        orientationId,
        kind: entry.kind,
        dir: entry.dir || '+y',
        axis: entry.axis,
        collection,
        index: entry.index,
        pos: gridToLdu(entry.pos),
      });
    };
    for (const s of conn.studs) collect(s, 'studs');
    for (const r of conn.receptors) collect(r, 'receptors');
  }
  const grouped = groupConnectors(raw);
  const connectorGroups = grouped.groups;
  const connectorCount = raw.length;
  for (const w of grouped.warnings) warnings.push(w);

  // —— B1（P1 断点①修复）：消费夹具证据 ——
  // opts.fixtureRefs / opts.fixtureStats 形状：{ [partId]: { [connectorBaseId]: … } }，
  // 由 fixtures.js 经真实引擎执行后聚合（baseId 与 expandConnectorGroups 的稳定 ID 同源：
  // makeConnectorId(type, LDU 位置, face)，同位置去重后缀变体共用 baseId）。
  // 这里只做键归位与类型级 verified 计算，执行语义在 fixtures.js（声明与执行不符不会到达这里）。
  const fixtureStatsForPart = opts.fixtureStats?.[partId] || null;
  const fixtureRefsForPart = opts.fixtureRefs?.[partId] || null;
  let fixtureEvidence = null;
  let fixtureVerifiedTypes = [];
  if (fixtureStatsForPart || fixtureRefsForPart) {
    const ev = {};
    for (const g of connectorGroups) {
      const face = g.d && g.d !== '+y' ? { face: g.d } : {};
      for (const it of g.items) {
        const baseId = makeConnectorId(g.t, [it[0], it[1], it[2]], face);
        const stat = fixtureStatsForPart?.[baseId];
        const refs = fixtureRefsForPart?.[baseId];
        if (!stat && !refs) continue;
        const prev = ev[baseId] || { refs: [], positive: 0, negative: 0 };
        ev[baseId] = {
          refs: [...new Set([...prev.refs, ...(refs || [])])],
          positive: Math.max(prev.positive, stat?.positive || 0),
          negative: Math.max(prev.negative, stat?.negative || 0),
        };
      }
    }
    if (Object.keys(ev).length) {
      fixtureEvidence = ev;
      // 类型级 verified：该类型全部接口都有 ≥1 正且 ≥1 负（接口级证据不得泛化成整类通过）
      fixtureVerifiedTypes = fixtureVerifiedTypesOf({ connectorGroups, fixtureEvidence: ev });
    }
  }

  // 碰撞盒：转成 LDU
  let boxesLdu = [];
  let boxesThrew = null;
  try {
    boxesLdu = partBoxes(probe, def).map((b) => [
      r6(b.x0 * LDU_PER_STUD), r6(b.x1 * LDU_PER_STUD),
      r6(b.y0 * LDU_PER_PLATE), r6(b.y1 * LDU_PER_PLATE),
      r6(b.z0 * LDU_PER_STUD), r6(b.z1 * LDU_PER_STUD),
    ]);
  } catch (e) {
    boxesThrew = e.message;
  }

  const capabilities = deriveCapabilities(def, {
    hasDat: Boolean(opts.datInfo),
    connectorCount,
    connectorTypes: [...new Set(raw.map((c) => c.type))],
    assembleVerified: Boolean(opts.assembleVerified),
    fixtureVerifiedTypes,
  });
  if (boxesThrew) capabilities.collide = { state: 'unsupported', boxCount: 0, note: `partBoxes 抛错：${boxesThrew}` };

  const definition = {
    schemaVersion: PART_SCHEMA_VERSION,
    partId,
    revision: opts.revision || `r1-${sourceType}`,
    aliases: buildAliases(partId, def, opts),
    name: def.name || '',
    nameZh: def.zh || '',
    category: def.category || def.kind || '',
    source: {
      kind: sourceType === 'curated' ? 'catalog-entry' : 'ldraw-dat',
      ref: sourceType === 'curated' ? 'catalog/parts.json' : 'catalog/parts-ldraw.json',
      sha256: opts.sourceHashes?.[sourceType === 'curated' ? 'curated' : 'extracted']?.sha256,
      license: 'CC BY 2.0',
      licenseUrl: 'https://library.ldraw.org/license',
      extractor: DEFINITION_CONVERTER,
      note: def.source || def.auto ? String(def.source || 'LDraw 自动提取') : '',
    },
    canonicalFrame: {
      units: 'LDU',
      lduPerStud: LDU_PER_STUD,
      lduPerPlate: LDU_PER_PLATE,
      lduPerBrick: 24,
      upAxis: '+y',
      frontAxis: '+z',
      origin: def.wheel ? 'wheel-center' : 'bbox-bottom-center',
      sourceToCanonical: sourceToCanonical(def),
    },
    geometry: {
      kind: opts.datInfo ? 'ldraw-mesh' : 'parametric',
      sizeStud: def.size || [1, 1],
      heightPlate: def.h || 1,
      ...(opts.datInfo ? { assetRef: { datFile: opts.datInfo.file, sha256: opts.datInfo.sha256, bytes: opts.datInfo.bytes } } : {}),
      ...(boxesLdu.length ? { bboxLdu: unionBox(boxesLdu) } : {}),
    },
    collision: {
      shape: boxesLdu.length ? 'boxes' : 'none',
      state: capabilities.collide.state,
      boxes: boxesLdu,
      ...(def.boxesIncomplete ? { complete: false, limitations: def.boxesLimitations || '存在未覆盖实体特征' } : {}),
      ...(def.boxesCoverage !== undefined ? { coverage: def.boxesCoverage } : {}),
      ...(def.occupies === false ? { occupiesVolume: false } : {}),
      evidence: {
        grade: !def.boxesIncomplete && def.boxesSource === 'measured' ? 'measured' : 'inferred',
        method: Array.isArray(def.boxes) ? `目录 boxes 多盒分解（${def.boxesSource || '未标注'}）` : '按 kind/size/h 单盒推导',
        recordedAt: opts.recordedAt || new Date().toISOString(),
        recordedBy: 'assets-v1/build-definition',
      },
    },
    // 紧凑分组存磁盘；运行时用 expandConnectorGroups() 展开成完整接口对象
    connectorCount,
    connectorGroups,
    capabilities,
    // B1：逐接口夹具证据（只对有夹具的件存在；参与 contentHash —— 验证声明变了就该重冻结锁）
    ...(fixtureEvidence ? { fixtureEvidence } : {}),
    provenance: {
      grade: sourceType === 'curated' ? 'measured' : 'inferred',
      method: sourceType === 'curated' ? '精选目录（人工核对 + 官方 .dat 验证）' : 'LDraw 官方 .dat 自动提取',
      evidenceRefs: opts.datInfo ? [opts.datInfo.file] : [],
      recordedAt: opts.recordedAt || new Date().toISOString(),
      recordedBy: 'assets-v1/build-definition',
    },
    ...(opts.overrides?.length ? { overrides: opts.overrides } : {}),
    _buildWarnings: warnings,
  };
  definition.contentHash = contentHashOf(definition);
  return definition;
}

function r6(v) { return Math.round(v * 1e6) / 1e6 || 0; }

/**
 * 连接器紧凑编码：按 (type, role, orientationId, kind, dir, axis, mateProfile) 分组。
 * 组内每个连接器只保留 [x,y,z] LDU 位置与该连接器在 core 数组中的下标。
 *
 * 磁盘格式（每组）：
 *   { t: type, r: role, o: orientationId, k: kind, d: dir, x: axis, mp: mateProfile,
 *     items: [[x,y,z,collectionIndex,index], ...] }
 * collectionIndex: 0=studs 1=receptors。
 *
 * 为什么可以分组：同组内所有字段（除位置与数组下标）完全相同，ID 由 type + 位置确定。
 * 这一步把 782（50×50 底板）从 1.99 MB 压到约 40 KB。
 */
export function groupConnectors(raw) {
  const warnings = [];
  const groups = new Map();
  for (const c of raw) {
    const mp = MATE_PROFILE_OF[c.type];
    const key = [c.type, c.role, c.orientationId, c.kind, c.dir, c.axis ?? '', mp].join('|');
    let g = groups.get(key);
    if (!g) {
      g = { t: c.type, r: c.role, o: c.orientationId, k: c.kind, d: c.dir, mp, items: [] };
      if (c.axis !== undefined) g.x = c.axis;
      groups.set(key, g);
    }
    g.items.push([c.pos[0], c.pos[1], c.pos[2], c.collection === 'studs' ? 0 : 1, c.index]);
  }
  // 组顺序按 key 排序，保证重建确定性
  const sorted = [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, g]) => g);
  return { groups: sorted, warnings };
}

/**
 * 展开紧凑分组为完整接口对象数组（运行时用）。
 * 稳定 ID 生成规则与逐条构建完全一致：type + 语义位置（+ 面标记），
 * 同零件上位置完全重复的接口按 (collection, index) 排序后加 -b/-c 后缀。
 *
 * 逐接口证据（B1 断点②修复）：默认读 definition.fixtureEvidence（键为 baseId，
 * 去重后缀变体经 c.baseId 命中同一份证据）；opts.fixtureRefs/fixtureStats 保留为逐 ID 覆盖入口。
 *
 * @param {object} definition 含 connectorGroups（紧凑）或 connectors（旧完整数组）
 * @param {object} [opts] { fixtureRefs, fixtureStats }
 */
export function expandConnectorGroups(definition, opts = {}) {
  const out = [];
  const groups = definition.connectorGroups;
  if (!groups) {
    // 兼容：旧格式（完整 connectors 数组）
    return (definition.connectors || []).map((c) => ({ ...c }));
  }
  for (const g of groups) {
    for (const it of g.items) {
      const [x, y, z, coll, index] = it;
      const ldu = [x, y, z];
      const face = g.d && g.d !== '+y' ? g.d : undefined;
      const id = makeConnectorId(g.t, ldu, face ? { face } : {});
      const ev = definition.fixtureEvidence?.[id] || null;
      const optRefs = opts.fixtureRefs?.[id];
      const optStats = opts.fixtureStats?.[id];
      const verifiedByFixture = Boolean(ev && ev.positive >= 1 && ev.negative >= 1);
      out.push({
        id,
        type: g.t,
        role: g.r,
        frame: { translationLdu: ldu, orientationId: g.o },
        mateProfile: g.mp,
        capacity: 1,
        _core: { kind: g.k, dir: g.d || '+y', axis: g.x },
        legacyIndex: makeLegacyIndex(coll === 0 ? 'studs' : 'receptors', index),
        verification: {
          status: verifiedByFixture ? 'verified' : (definition.provenance?.grade === 'measured' ? 'measured' : 'inferred'),
          evidenceRefs: (optRefs?.length ? optRefs : (ev?.refs || [])),
          positiveCases: optStats?.positive ?? ev?.positive ?? 0,
          negativeCases: optStats?.negative ?? ev?.negative ?? 0,
          note: verifiedByFixture
            ? '有真实执行的正/负配对夹具（definition.fixtureEvidence）'
            : definition.provenance?.grade === 'measured'
              ? '精选目录条目，尺寸经 catalog-verify / 审计流程'
              : 'LDraw 自动提取条目，几何来自官方 .dat，配对夹具未跑',
        },
      });
    }
  }
  // 同语义位置去重后缀（源数据真实存在重复，例如 12622 的 16 组共面凸点）
  const buckets = new Map();
  for (const c of out) {
    const k = `${c.type}|${c.frame.translationLdu.join(',')}`;
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(c);
  }
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    const order = { studs: 0, receptors: 1 };
    list.sort((a, b) => (order[a.legacyIndex.collection] - order[b.legacyIndex.collection]) || (a.legacyIndex.index - b.legacyIndex.index));
    list.forEach((c, i) => { if (i > 0) { c.baseId = c.id; c.id = `${c.id}-${suffixFor(i)}`; } });
  }
  return out;
}

/** 定义内连接器总数（不展开） */
export function connectorCountOf(definition) {
  if (definition.connectorCount !== undefined) return definition.connectorCount;
  if (definition.connectorGroups) return definition.connectorGroups.reduce((s, g) => s + g.items.length, 0);
  return (definition.connectors || []).length;
}

/** 定义内出现的连接器类型集合（不展开） */
export function connectorTypesOf(definition) {
  return [...new Set((definition.connectorGroups || []).map((g) => g.t))];
}

/**
 * 覆盖层会替换 connectors 时，把完整数组重新压成紧凑分组，保持磁盘格式统一。
 */
export function compactConnectors(fullArray) {
  const raw = fullArray.map((c) => ({
    type: c.type,
    role: c.role,
    orientationId: c.frame?.orientationId ?? 0,
    kind: c._core?.kind ?? 'top',
    dir: c._core?.dir ?? '+y',
    axis: c._core?.axis,
    collection: c.legacyIndex?.collection ?? 'studs',
    index: c.legacyIndex?.index ?? 0,
    pos: c.frame?.translationLdu ?? [0, 0, 0],
  }));
  return groupConnectors(raw).groups;
}

/** 去重后缀：0→a（不写）、1→b、2→c … 25→z、26→aa。与数组顺序无关（调用方先按 legacyIndex 排序）。 */
function suffixFor(i) {
  let s = '';
  let n = i;
  do { s = String.fromCharCode(97 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return s;
}

function unionBox(boxes) {
  const out = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
  for (const b of boxes) {
    out[0] = Math.min(out[0], b[0]); out[1] = Math.max(out[1], b[1]);
    out[2] = Math.min(out[2], b[2]); out[3] = Math.max(out[3], b[3]);
    out[4] = Math.min(out[4], b[4]); out[5] = Math.max(out[5], b[5]);
  }
  return out.map(r6);
}

function buildAliases(partId, def, opts) {
  const out = [];
  // 精选目录的 ldraw 官方编号可能与目录 id 不同（取自 catalog-verify 结果）；这里只记录显式证据
  if (def.officialId && def.officialId !== partId) {
    out.push({ id: String(def.officialId), relation: 'renumber', note: 'officialId 与目录 id 不同' });
  }
  if (Array.isArray(opts.aliases)) out.push(...opts.aliases);
  return out;
}

/**
 * LDraw 原始空间 → BrickKit 规范空间的基变换。
 *
 * LDraw：右手系，+y 向上，-z 为正视方向（零件正面朝 -z）；单位 1 LDU。
 * BrickKit：右手系，+y 向上，+z 为正面。
 * 因此只需绕 y 轴 180°： (x, y, z)_ldraw → (-x, y, -z)_bk。
 * 行列式 = (-1)·1·(-1) = +1 → 纯旋转，无镜像。
 */
export function sourceToCanonical(def) {
  return {
    matrix: [[-1, 0, 0], [0, 1, 0], [0, 0, -1]],
    translationLdu: [0, 0, 0],
    determinant: 1,
    note: 'LDraw 正面朝 -z，BrickKit 正面朝 +z；绕 y 轴 180°。det=+1 为纯旋转（无镜像）。' +
      '若要叠加 ldrawOrigin 平移，由调用方按 ldrawOrigin*20 LDU 另行应用，不并入本矩阵。',
  };
}

// ---------------------------------------------------------------- 覆盖层

/**
 * 应用覆盖链。每一层只改声明字段，并记录来源；baseRevision 不匹配直接拒绝（防覆盖错版本）。
 * 返回 { definition, applied:[], rejected:[] }
 */
export function applyOverrides(definition, overrideList = []) {
  const applied = [], rejected = [];
  let out = JSON.parse(JSON.stringify(definition));
  let revision = out.revision;
  for (const ov of overrideList) {
    if (ov.partId !== out.partId) { rejected.push({ override: ov, reason: `partId 不匹配：${ov.partId} ≠ ${out.partId}` }); continue; }
    if (ov.baseRevision !== revision) {
      rejected.push({ override: ov, reason: `baseRevision 不匹配：期望 ${revision}，覆盖声明 ${ov.baseRevision}` });
      continue;
    }
    // S2（C5/P6）单位守卫：条目带 spec（v2）时 collision.units 必须显式且合法；
    // grid-plate-corner 在应用前经唯一换算口（ids.js gridToLdu 语义）转为 LDU；
    // legacy 条目（无 spec、无 units）按格/片原样应用——缺单位绝不默默视为 LDU。
    // 守卫失败整条拒绝（all-or-nothing），不做半应用。
    let guardedCollision = null;
    if (ov.fields && Object.prototype.hasOwnProperty.call(ov.fields, 'collision')) {
      const guard = normalizeCollisionOverride(ov.fields.collision, out.geometry?.sizeStud || null, ov.spec);
      if (!guard.ok) { rejected.push({ override: ov, reason: guard.error }); continue; }
      guardedCollision = guard;
    }
    // 只允许覆盖这些顶层字段
    const ALLOWED = new Set(['collision', 'connectors', 'connectorGroups', 'capabilities', 'canonicalFrame', 'geometry', 'aliases']);
    let needRecap = false;          // A2：collision / connectors 改动后能力字段必须同步重推导
    let capsOverridden = false;     // 覆盖显式给出 capabilities 时以覆盖为准
    for (const [k, v] of Object.entries(ov.fields || {})) {
      if (!ALLOWED.has(k)) { rejected.push({ override: ov, reason: `字段 ${k} 不允许被覆盖` }); continue; }
      // connectors 允许用完整数组书写（人写覆盖更直观），落盘前压成紧凑分组
      if (k === 'connectors') {
        out.connectorGroups = compactConnectors(v);
        out.connectorCount = v.length;
        delete out.connectors;
        needRecap = true;
        continue;
      }
      if (k === 'connectorGroups') {
        out.connectorGroups = JSON.parse(JSON.stringify(v));
        out.connectorCount = out.connectorGroups.reduce((s, g) => s + (g.items?.length || 0), 0);
        needRecap = true;
        continue;
      }
      if (k === 'collision') {
        // 守卫已通过：legacy 原样应用；grid-plate-corner 用换算结果（units 已标 ldu + unitsConvertedFrom）
        needRecap = true;
        out[k] = JSON.parse(JSON.stringify(guardedCollision ? guardedCollision.value : v));
        continue;
      }
      if (k === 'capabilities') capsOverridden = true;
      out[k] = JSON.parse(JSON.stringify(v));
    }
    // A2（P2 修复）：覆盖替换 collision/connectors 后重推导 capabilities，
    // 消除「collision.state='measured'/9 盒而 capabilities.collide 仍 inferred/1 盒」的自相矛盾。
    // 覆盖显式给出 capabilities 时不重推导（显式声明优先）。
    if (needRecap && !capsOverridden) out.capabilities = deriveCapabilitiesFromDefinition(out);
    out.overrides = [...(out.overrides || []), ov];
    revision = `${revision}+${ov.author || 'anon'}@${ov.recordedAt || 'undated'}`.slice(0, 120);
    out.revision = revision;
    applied.push({ partId: ov.partId, fields: Object.keys(ov.fields || {}), reason: ov.reason, author: ov.author });
  }
  if (applied.length) {
    delete out.contentHash;
    out.contentHash = contentHashOf(out);
  }
  return { definition: out, applied, rejected };
}

// ---------------------------------------------------------------- 索引与按件加载

/**
 * 构建全库索引（不含各件完整定义）。索引体积必须远小于全库定义总和。
 * 返回 { index, definitions: Map<partId, definition>, stats }
 */
export function buildIndex(root, opts = {}) {
  const raw = readRawCatalog(root);
  const datIndex = opts.datIndex || readDatIndex(root);
  const overridesByPart = opts.overridesByPart || {};
  const profile = opts.profile || DEFAULT_PROFILE;
  const partIds = Object.keys(raw.merged).sort();

  // B1 断点③：夹具输入端。只在显式传 opts.fixturesDir 时扫描（默认不扫，保证基线确定性）；
  // 每个 case 在聚合时由 fixtures.js 交给真实候选引擎执行，声明与执行不符记 buildWarning 且不计数。
  const parts = {};
  for (const [id, v] of Object.entries(raw.merged)) parts[id] = v.def;
  let fixtureRefs = opts.fixtureRefs || null;
  let fixtureStats = opts.fixtureStats || null;
  const buildWarnings = [];
  if (opts.fixturesDir) {
    const agg = aggregateFixtures(root, opts.fixturesDir, { parts });
    fixtureRefs = agg.fixtureRefs;
    fixtureStats = agg.fixtureStats;
    for (const w of agg.warnings) buildWarnings.push({ partId: w.partId, warnings: [w.message] });
  }

  const definitions = new Map();
  const entries = [];
  for (const partId of partIds) {
    const { def, sourceType } = raw.merged[partId];
    const datInfo = datIndex[partId] || null;
    let definition = buildDefinition(partId, def, {
      sourceType,
      sourceHashes: raw.sourceHashes,
      datInfo,
      profile,
      fixtureRefs,
      fixtureStats,
      assembleVerified: Boolean(opts.verifiedParts?.has?.(partId) || opts.verifiedParts?.includes?.(partId)),
      recordedAt: opts.recordedAt,
    });
    if (definition._buildWarnings?.length) buildWarnings.push({ partId, warnings: definition._buildWarnings });
    const ovs = overridesByPart[partId];
    if (ovs?.length) {
      const res = applyOverrides(definition, ovs);
      definition = res.definition;
      if (res.rejected.length) buildWarnings.push({ partId, warnings: res.rejected.map((r) => `覆盖被拒绝：${r.reason}`) });
    }
    definitions.set(partId, definition);
    entries.push({
      partId,
      revision: definition.revision,
      contentHash: definition.contentHash,
      definitionFile: `definitions/${partId}.json`,
      aliases: (definition.aliases || []).map((a) => a.id),
      capabilities: definition.capabilities,
      connectorCount: connectorCountOf(definition),
      sourceType,
    });
  }

  // B3 尾部自检：全部定义的装配能力字段与契约一致，越界进 buildWarnings（不静默、不放宽）
  for (const [partId, definition] of definitions) {
    const a = definition.capabilities?.assemble;
    if (!a) continue;
    const problems = [];
    for (const t of new Set([...(a.connectorTypes || []), ...(a.placeableConnectorTypes || []), ...(a.verifiedConnectorTypes || [])])) {
      if (!CONTRACT_CONNECTOR_TYPES.includes(t)) problems.push(`连接类型 ${t} 不在契约枚举内`);
    }
    for (const t of a.verifiedConnectorTypes || []) {
      if (!(a.connectorTypes || []).includes(t)) problems.push(`verifiedConnectorTypes 含 ${t}，但不在 connectorTypes 内`);
    }
    for (const t of a.placeableConnectorTypes || []) {
      if (!ENGINE_PLACEABLE_TYPES.includes(t)) problems.push(`placeableConnectorTypes 含 ${t}，超出引擎可配对类型子集`);
    }
    if (problems.length) buildWarnings.push({ partId, warnings: problems });
  }

  // S2（C5）覆盖条目规范尾部自检：只审计 spec 声明，不在此应用覆盖（应用在 loadDefinition）。
  // 缺 spec 的条目按 legacy@1 只读兼容，但必须以 buildWarning 显性记账，防止新条目继续无规范落盘。
  // _archive/ 等子目录不在读取路径上（loadDefinition 只读 overrides/<partId>.json），归档天然失效。
  if (opts.auditOverrides !== false) {
    const overridesDir = opts.overridesDir || path.join(root, 'catalog/assets-v1/overrides');
    if (fs.existsSync(overridesDir)) {
      for (const name of fs.readdirSync(overridesDir).filter((n) => n.endsWith('.json')).sort()) {
        const partId = name.replace(/\.json$/, '');
        let list = null;
        try { list = JSON.parse(fs.readFileSync(path.join(overridesDir, name), 'utf8')); } catch (e) {
          buildWarnings.push({ partId, warnings: [`override-audit: 覆盖条目 JSON 解析失败（${e.message}）`] });
          continue;
        }
        for (const ov of (Array.isArray(list) ? list : [list])) {
          if (!ov || typeof ov !== 'object') continue;
          if (!ov.spec) {
            buildWarnings.push({ partId, warnings: ['override-missing-spec: 覆盖条目缺 spec 字段，按 legacy@1（collision 单位缺省=格/片）只读兼容；'
              + `新条目必须显式 spec=${OVERRIDE_SPEC_V2} 并声明 collision.units`] });
          } else if (ov.spec !== OVERRIDE_SPEC_V2) {
            buildWarnings.push({ partId, warnings: [`override-spec-unknown: 覆盖条目 spec=${ov.spec} 不受支持（当前仅 ${OVERRIDE_SPEC_V2}）`] });
          }
        }
      }
    }
  }

  const index = {
    format: ASSET_INDEX_FORMAT,
    version: ASSET_INDEX_VERSION,
    generatedBy: 'src/core/assets-v1/index.js#buildIndex',
    generatedAt: opts.recordedAt || new Date().toISOString(),
    profileId: profile.profileId,
    sourceHashes: raw.sourceHashes,
    parts: entries,
  };
  const stats = {
    parts: entries.length,
    bySourceType: countBy(entries, (e) => e.sourceType),
    byRender: countBy(entries, (e) => e.capabilities.render.state),
    byCollide: countBy(entries, (e) => e.capabilities.collide.state),
    byAssemble: countBy(entries, (e) => e.capabilities.assemble.state),
    withDat: entries.filter((e) => e.capabilities.render.geometryKind === 'ldraw-mesh').length,
    withConnectors: entries.filter((e) => e.connectorCount > 0).length,
    buildWarnings: buildWarnings.length,
  };
  return { index, definitions, stats, buildWarnings, profile, sourceHashes: raw.sourceHashes };
}

function countBy(arr, fn) {
  const m = {};
  for (const x of arr) { const k = fn(x) ?? 'unknown'; m[k] = (m[k] || 0) + 1; }
  return m;
}

/** 读取 catalog/ldraw/manifest.json 形成 partId → { file, sha256, bytes } */
export function readDatIndex(root) {
  const manifestPath = path.join(root, 'catalog/ldraw/manifest.json');
  if (!fs.existsSync(manifestPath)) return {};
  const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const out = {};
  for (const [id, v] of Object.entries(m.parts || {})) {
    if (v?.file) out[id] = { file: `catalog/ldraw/${v.file}`, sha256: v.sha256, bytes: v.bytes, desc: v.desc };
  }
  return out;
}

/**
 * 按件加载：只读该件的定义文件。
 * 若给了 overridesDir 则合并覆盖（覆盖单独存放，不写回原始定义）。
 */
export function loadDefinition(assetsDir, partId, opts = {}) {
  const file = path.join(assetsDir, 'definitions', `${partId}.json`);
  if (!fs.existsSync(file)) {
    const err = new Error(`资产缺失：找不到零件 ${partId} 的定义（${file}）`);
    err.code = 'missing-asset';
    err.partId = partId;
    throw err;
  }
  let definition = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (opts.overridesDir) {
    const ovFile = path.join(opts.overridesDir, `${partId}.json`);
    if (fs.existsSync(ovFile)) {
      const ov = JSON.parse(fs.readFileSync(ovFile, 'utf8'));
      const list = Array.isArray(ov) ? ov : [ov];
      const res = applyOverrides(definition, list);
      if (res.rejected.length) {
        const err = new Error(`零件 ${partId} 的覆盖被拒绝：${res.rejected.map((r) => r.reason).join('; ')}`);
        err.code = 'override-rejected';
        throw err;
      }
      definition = res.definition;
    }
  }
  const mv = String(definition.schemaVersion || '').split('.')[0];
  if (mv !== String(PART_SCHEMA_VERSION).split('.')[0]) {
    const err = new Error(`零件 ${partId} 的 schemaVersion ${definition.schemaVersion} 主版本未知，拒绝装配执行`);
    err.code = 'schema-version';
    throw err;
  }
  return definition;
}

/**
 * 把 Part Asset 定义投影回 core 需要的 catalog 条目（兼容层）。
 * core 的 partConnectors/partBoxes 只认「格/片」目录口径，故这里保持原目录条目不变，
 * 只额外挂上稳定 ID 映射 _connectorIds（供 actions-v1 做 ID ↔ 下标转换）。
 */
export function toCoreCatalog(root, opts = {}) {
  const raw = readRawCatalog(root);
  const parts = {};
  for (const [id, { def }] of Object.entries(raw.merged)) parts[id] = def;
  return { parts, colors: raw.colors, _sourceHashes: raw.sourceHashes, _raw: raw };
}

/**
 * 为零件建立「稳定 ID ↔ core 数组下标」双向映射。
 * 每次调用都重新用 core.partConnectors 计算位置，再与定义里的接口对照；
 * 对不上说明定义过期（源几何或转换器变更），直接报错而不是静默返回旧映射。
 */
export function connectorIdMap(definition, coreDef, instancePose = { at: [0, 0, 0], rot: 0, up: '+y', snot: 0 }) {
  const probe = { id: '_probe', part: definition.partId, color: 0, ...instancePose };
  const conn = partConnectors(probe, coreDef);
  const expanded = expandConnectorGroups(definition);
  const byId = new Map();
  const idToLegacy = new Map();
  const legacyToId = new Map();
  for (const c of expanded) {
    byId.set(c.id, c);
    if (c.legacyIndex) {
      idToLegacy.set(c.id, c.legacyIndex);
      legacyToId.set(`${c.legacyIndex.collection}:${c.legacyIndex.index}`, c.id);
    }
  }
  // 校验：定义里的每个接口在 core 当前计算中确实存在同位置同类型的连接器
  const problems = [];
  const collections = { studs: conn.studs, receptors: conn.receptors };
  for (const c of expanded) {
    const li = c.legacyIndex;
    if (!li) continue;
    const entry = collections[li.collection]?.[li.index];
    if (!entry) { problems.push(`接口 ${c.id} 的 legacyIndex ${li.collection}[${li.index}] 在当前 core 计算中不存在`); continue; }
    const ldu = gridToLdu(entry.pos);
    const d = Math.max(...ldu.map((v, i) => Math.abs(v - c.frame.translationLdu[i])));
    if (d > DEFAULT_PROFILE.connectorPositionTolLdu) {
      problems.push(`接口 ${c.id} 位置漂移 ${d} LDU（超出容差 ${DEFAULT_PROFILE.connectorPositionTolLdu}）：可能是源几何或转换器已变更，需重建定义`);
    }
  }
  return { byId, idToLegacy, legacyToId, problems, currentConnectors: conn };
}
