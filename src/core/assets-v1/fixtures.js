// 逐接口配对夹具：加载 + 真实执行 + 聚合（catalog-semantics 一期 B1 / P1 断点①③）。
//
// 红线（任务约束，不得放宽）：
//   1. verified 声明必须有**真正执行**的正反例 —— 本模块把夹具 JSON 里声明的每一条 case
//      交给真实候选引擎 enumerateCandidates（candidates.js，与运行时同一套配对判定）执行，
//      按**执行结果**记账，而不是按 JSON 声明记账：
//        positive：经该父件接口枚举子件必须真的出解（count ≥ 1）
//        negative：同一接口的失败尝试必须真的无解（count === 0）
//      执行结果与声明不符 → 记 mismatch 警告且**不计入证据**（不能仅凭输入 JSON 宣称通过）。
//   2. 接口级证据不得泛化：本模块只按接口（稳定 baseId）记账；「类型级 verified」的收录规则
//      （该类型全部接口都有 ≥1 正且 ≥1 负）在 index.js 的 fixtureVerifiedTypesOf 实现。
//
// 夹具文件格式（catalog/assets-v1/fixtures/<partId>.json，数组）：
//   [{ "interfaceId": "ctop#0",            // 引擎短名 c<coreKind>#<coreIndex>（父件公头接口）
//      | "legacyIndex": { "collection": "studs", "index": 0 },
//      "childPartId": "3001",              // 发起扣合的子件
//      "mate": "positive" | "negative",    // positive=必须出解；negative=必须无解
//      "evidenceRef": "…",                 // 证据引用（记录进定义，参与 contentHash）
//      "recordedAt": "ISO 8601", "recordedBy": "…", "note": "…" }]
//
// 说明：引擎只枚举「父件 studs（公头）× 子件 receptors（母头）」方向（candidates.js:95-145），
// 所以一期夹具只支持父侧接口；子件方向（receptors 侧）的逐接口归账留二期，显式警告不静默。

import fs from 'node:fs';
import path from 'node:path';
import { partConnectors } from '../core.js';
import { connectorTypeOf, gridToLdu, makeConnectorId } from './ids.js';
import { enumerateCandidates } from '../actions-v1/candidates.js';

/** 默认夹具目录（相对仓库根）；assets compile --fixtures 不带值时扫描这里 */
export const DEFAULT_FIXTURES_DIR = 'catalog/assets-v1/fixtures';

const MATE_VALUES = new Set(['positive', 'negative']);

/** 读取单个夹具文件；格式非法直接抛错（证据管道不允许静默跳过作者错误） */
function readFixtureFile(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(raw)) throw new Error(`夹具文件必须是数组：${file}`);
  return raw;
}

const COLLECTION_KINDS = {
  studs: ['top', 'side'],
  bars: ['bar'],
  pins: ['pin'],
  balls: ['ball'],
  rims: ['rim'],
  clips: ['clip'],
  holes: ['hole'],
  axles: ['axle'],
  axleHoles: ['axle'],
  sockets: ['socket'],
  antistuds: ['antistud'],
  tyres: ['tyre'],
};

/** 把 case 的接口定位解析为引擎短名（c<coreKind>#<coreIndex>）；解析失败返回 null */
function resolveLabel(cs, allConnectors) {
  if (cs.interfaceId && typeof cs.interfaceId === 'string') return cs.interfaceId;
  if (cs.legacyIndex && typeof cs.legacyIndex === 'object') {
    const coll = cs.legacyIndex.collection;
    const targetKinds = COLLECTION_KINDS[coll] || [coll.replace(/s$/, '')];
    const matching = allConnectors.filter((c) => targetKinds.includes(c.kind));
    const entry = matching[cs.legacyIndex.index] ?? allConnectors.find((c) => targetKinds.includes(c.kind) && c.index === cs.legacyIndex.index);
    return entry ? `c${entry.kind}#${entry.index}` : null;
  }
  return null;
}

/**
 * 执行一个零件的全部夹具 case。
 * @param {string} partId 夹具所属零件（夹具的「父件」）
 * @param {Array} cases 夹具 case 数组
 * @param {object} ctx { parts } core 目录条目表（与 enumerateCandidates 的 cat.parts 同源）
 * @returns {{ evidence: Record<string, {refs: string[], positive: number, negative: number}>, warnings: Array<{partId: string, message: string}> }}
 */
export function executeFixtureCases(partId, cases, { parts }) {
  const evidence = {};
  const warnings = [];
  const pushWarning = (message) => warnings.push({ partId, message });
  const coreDef = parts[partId];
  if (!coreDef) {
    pushWarning(`零件 ${partId} 不在目录中，夹具全部忽略`);
    return { evidence, warnings };
  }
  const probe = { id: '_fixture_parent', part: partId, color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 };
  let allConnectors;
  try {
    const conn = partConnectors(probe, coreDef);
    allConnectors = [...(conn.studs || []), ...(conn.receptors || [])];
  } catch (e) {
    pushWarning(`partConnectors 失败，夹具全部忽略：${e.message}`);
    return { evidence, warnings };
  }
  const byLabel = new Map(allConnectors.map((c) => [`c${c.kind}#${c.index}`, c]));
  // 引擎单例父件状态（原点探针，与 buildDefinition 的探针同口径）
  const state = {
    nodes: [{ nodePath: 'p1', partId, color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, componentPath: null, stepOrder: 1 }],
    occupancy: [],
  };

  for (let i = 0; i < cases.length; i += 1) {
    const cs = cases[i] || {};
    const where = `${partId}#cases[${i}]`;
    const mate = cs.mate;
    if (!MATE_VALUES.has(mate)) { pushWarning(`${where} 的 mate 必须是 positive/negative，忽略该 case`); continue; }
    if (!cs.childPartId || !parts[cs.childPartId]) { pushWarning(`${where} 的 childPartId ${cs.childPartId || '(空)'} 不在目录中，忽略该 case`); continue; }
    const label = resolveLabel(cs, allConnectors);
    if (!label) { pushWarning(`${where} 的接口定位无法解析为有效接口（${JSON.stringify(cs.interfaceId || cs.legacyIndex || null)}），忽略该 case`); continue; }
    if (!byLabel.has(label)) { pushWarning(`${where} 的接口 ${label} 在零件 ${partId} 当前连接器列表中不存在，忽略该 case`); continue; }

    // —— 真实执行：与运行时候选枚举同一套引擎，不重新实现配对判定 ——
    let result;
    try {
      result = enumerateCandidates(state, {
        childPartId: cs.childPartId,
        parentNodeId: 'p1',
        parentConnectorIds: [label],
        maxResults: 8,
      }, { parts });
    } catch (e) {
      pushWarning(`${where} 引擎执行抛错（${label} × ${cs.childPartId}）：${e.message}，忽略该 case`);
      continue;
    }
    const expectSolution = mate === 'positive';
    const matches = expectSolution ? result.count >= 1 : result.count === 0;
    if (!matches) {
      // 声明与执行不符：不计数、不虚报（执行结果是唯一权威）
      pushWarning(`${where} 夹具执行与声明不符（${label} × ${cs.childPartId}，声明 ${mate}）：引擎 count=${result.count}`
        + `${result.noSolutionReason && result.noSolutionReason !== 'none' ? `，noSolutionReason=${result.noSolutionReason}` : ''}；该 case 不计入证据`);
      continue;
    }

    // 稳定 baseId：与 buildDefinition / expandConnectorGroups 同源（type + LDU 位置 + 面标记）
    const entry = byLabel.get(label);
    const mapped = connectorTypeOf(entry);
    if (!mapped) { pushWarning(`${where} 的接口 ${label} 无法归类为契约类型，忽略该 case`); continue; }
    const face = entry.dir && entry.dir !== '+y' ? { face: entry.dir } : {};
    const baseId = makeConnectorId(mapped.type, gridToLdu(entry.pos), face);
    const ref = cs.evidenceRef || `${DEFAULT_FIXTURES_DIR}/${partId}.json#${label}:${mate}`;
    const prev = evidence[baseId] || { refs: [], positive: 0, negative: 0 };
    evidence[baseId] = {
      refs: [...new Set([...prev.refs, ref])],
      positive: prev.positive + (expectSolution ? 1 : 0),
      negative: prev.negative + (expectSolution ? 0 : 1),
    };
  }
  return { evidence, warnings };
}

/**
 * 聚合夹具目录 → 传给 buildIndex/buildDefinition 的 per-part 证据表。
 * @param {string} root 仓库根
 * @param {string} fixturesDir 夹具目录（相对 root 或绝对路径）
 * @param {object} ctx { parts } core 目录条目表
 * @returns {{ fixtureRefs, fixtureStats, warnings, files, cases, counted }}
 */
export function aggregateFixtures(root, fixturesDir, { parts }) {
  if (!parts || typeof parts !== 'object') throw new Error('aggregateFixtures 需要 ctx.parts（core 目录条目表）');
  const dir = path.isAbsolute(fixturesDir) ? fixturesDir : path.join(root, fixturesDir);
  const fixtureRefs = {};
  const fixtureStats = {};
  const warnings = [];
  let files = 0;
  let cases = 0;
  let counted = 0;
  if (!fs.existsSync(dir)) {
    warnings.push({ partId: null, message: `夹具目录不存在：${dir}（未加载任何夹具证据）` });
    return { fixtureRefs, fixtureStats, warnings, files, cases, counted };
  }
  const names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  for (const name of names) {
    const partId = name.replace(/\.json$/, '');
    if (!parts[partId]) {
      warnings.push({ partId, message: `夹具文件 ${name} 的零件 ${partId} 不在目录中，整文件忽略` });
      continue;
    }
    files += 1;
    const list = readFixtureFile(path.join(dir, name));
    cases += list.length;
    const { evidence, warnings: ws } = executeFixtureCases(partId, list, { parts });
    warnings.push(...ws);
    for (const [baseId, ev] of Object.entries(evidence)) {
      if (ev.positive < 1 && ev.negative < 1) continue;
      counted += 1;
      fixtureStats[partId] = fixtureStats[partId] || {};
      fixtureRefs[partId] = fixtureRefs[partId] || {};
      const prev = fixtureStats[partId][baseId] || { positive: 0, negative: 0 };
      fixtureStats[partId][baseId] = {
        positive: Math.max(prev.positive, ev.positive),
        negative: Math.max(prev.negative, ev.negative),
      };
      fixtureRefs[partId][baseId] = [...new Set([...(fixtureRefs[partId][baseId] || []), ...ev.refs])];
    }
  }
  return { fixtureRefs, fixtureStats, warnings, files, cases, counted };
}
