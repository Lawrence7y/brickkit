#!/usr/bin/env node
// 目录语义补全（catalog-semantics 一期）可重复验收入口。
//
// 用法：node tools/catalog-semantics-acceptance.mjs [--out-dir out/catalog-semantics-validation]
//
// 原则（与任务约束逐条对应）：
//   - 全库编译走独立输出目录 <out-dir>/assets-v1（真实 assets compile：writeAssetStore + verifyStore），
//     **不重写 catalog/assets-v1 原件**（index.json / definitions / overrides 均只读；覆盖层复制到输出目录）；
//   - 夹具证据必须真实执行：正例引擎出解、负例引擎无解才记账；声明与执行不符的 case 必须被拒收（有真实正负例）；
//   - 检查项失败 → 退出码非零；报告落 <out-dir>/report.json；
//   - 单位口径（S2/C5 完成后）：definitions 基线与 spec@2 覆盖条目均为 LDU（4740 = spec@2/ldu/measured/44 盒）；
//     legacy 格/片条目只读兼容并显式告警；4740 由 S5a 给出 0.8 LDU 容差坐标级双向覆盖对照；
//   - 不放宽旧锁检查：既有锁的严格性以负例证明（篡改哈希必须被拒）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { mergeCatalogParts, partBoxes } from '../src/core/core.js';
import {
  buildIndex, buildDefinition, applyOverrides, expandConnectorGroups,
  readRawCatalog, readDatIndex, loadDefinition,
} from '../src/core/assets-v1/index.js';
import { writeAssetStore, verifyStore, readIndex } from '../src/core/assets-v1/store.js';
import { executeFixtureCases } from '../src/core/assets-v1/fixtures.js';
import { staleAssetIndexSources, checkAssetLock, buildAssetLock } from '../src/core/assets-v1/lock.js';
import { validateAssembly } from '../src/core/assembly-v1/compile.js';
import { inspectFromModel } from '../src/core/actions-v1/state.js';
import { enumerateCandidates } from '../src/core/actions-v1/candidates.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flagOf = (name, def) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = args[i + 1];
  return v && !v.startsWith('--') ? v : true;
};
const OUT_DIR = path.resolve(ROOT, String(flagOf('out-dir', 'out/catalog-semantics-validation')));
const ASSETS_OUT = path.join(OUT_DIR, 'assets-v1');
const REPORT = path.join(OUT_DIR, 'report.json');

const readJSON = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
const curated = readJSON('catalog/parts.json');
const ext = readJSON('catalog/parts-ldraw.json');
const cat = { parts: mergeCatalogParts(ext.parts, curated.parts), colors: readJSON('catalog/colors.json').colors };

// ---------------------------------------------------------------- 基础设施

const checks = [];
const commands = [];
const check = (id, ok, detail) => {
  checks.push({ id, ok: Boolean(ok), detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${checks[checks.length - 1].detail}`);
  return Boolean(ok);
};
const runCLI = (cliArgs) => {
  const r = spawnSync(process.execPath, ['cli/brickkit.mjs', ...cliArgs], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  commands.push(`node cli/brickkit.mjs ${cliArgs.join(' ')}  (exit=${r.status})`);
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* 输出非 JSON 时保持 null */ }
  return { status: r.status, json, stdout: r.stdout, stderr: r.stderr };
};
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// ---------------------------------------------------------------- 0. 环境记录

let gitHead = null;
try { gitHead = execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { gitHead = null; }
const meta = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform} ${process.arch}`,
  cwd: ROOT,
  gitHead,
  outDir: path.relative(ROOT, OUT_DIR),
  note: 'npm run assets:build（catalog/assets-v1 原件重编译）按 C1 约束未执行；全库编译走独立输出目录',
  commands,
};
fs.mkdirSync(OUT_DIR, { recursive: true });

// ---------------------------------------------------------------- 1. 真实全库编译（独立目录）+ 哈希自检

let built = null;
try {
  const overridesSrcDir = path.join(ROOT, 'catalog/assets-v1/overrides');
  const overridesMap = {};
  const overridesSrcHash = {};
  if (fs.existsSync(overridesSrcDir)) {
    for (const f of fs.readdirSync(overridesSrcDir).filter((n) => n.endsWith('.json')).sort()) {
      const buf = fs.readFileSync(path.join(overridesSrcDir, f));
      overridesSrcHash[f] = sha256(buf);
      overridesMap[f.replace(/\.json$/, '')] = JSON.parse(buf.toString('utf8'));
    }
  }
  const t0 = Date.now();
  built = writeAssetStore(ROOT, ASSETS_OUT, {
    force: true,
    overrides: overridesMap,
    buildOpts: { recordedAt: new Date().toISOString(), fixturesDir: 'catalog/assets-v1/fixtures' },
  });
  const elapsedMs = Date.now() - t0;
  commands.push(`writeAssetStore(${path.relative(ROOT, ASSETS_OUT)}, force, fixturesDir=catalog/assets-v1/fixtures)`);
  const verify = verifyStore(ASSETS_OUT);
  commands.push(`verifyStore(${path.relative(ROOT, ASSETS_OUT)})`);
  check('compile.full-store', true, `parts=${built.partCount} elapsedMs=${elapsedMs} out=${path.relative(ROOT, ASSETS_OUT)}`);
  check('compile.verify-store', verify.ok && verify.problemCount === 0,
    `checked=${verify.checked}/${verify.count} problemCount=${verify.problemCount}${verify.problems.length ? ' ' + JSON.stringify(verify.problems.slice(0, 3)) : ''}`);
  check('compile.build-warnings-zero', built.stats.buildWarnings === 0, `buildWarnings=${built.stats.buildWarnings}（含 B3 尾部自检与夹具执行警告）`);
  check('compile.fixture-evidence-count', built.stats.byAssemble ? true : false, `byAssemble=${JSON.stringify(built.stats.byAssemble)} byCollide=${JSON.stringify(built.stats.byCollide)}`);
  // 覆盖层原件未动（复制而非改写）
  let overridesUntouched = true;
  for (const [f, h] of Object.entries(overridesSrcHash)) {
    const cur = sha256(fs.readFileSync(path.join(ROOT, 'catalog/assets-v1/overrides', f)));
    if (cur !== h) overridesUntouched = false;
  }
  check('overrides.source-untouched', overridesUntouched, `copied=${Object.keys(overridesMap).length} 份到输出目录，原件 sha256 前后一致（C5：不改写既有证据）`);
  const ovOut = JSON.parse(fs.readFileSync(path.join(ASSETS_OUT, 'overrides', '4740.json'), 'utf8'));
  check('overrides.copied-to-out', Array.isArray(ovOut) && ovOut[0]?.partId === '4740', '输出目录 overrides/4740.json 可用');
} catch (e) {
  check('compile.full-store', false, `编译失败：${e.message}`);
  fs.writeFileSync(REPORT, JSON.stringify({ meta, checks, passed: false, fatal: e.message }, null, 2) + '\n');
  console.error(`\n验收失败（编译阶段）：${e.message}`);
  process.exit(1);
}

// ---------------------------------------------------------------- 2. 语义断言（N1–N8 可达项）

// N1：3024→3001 顶扣候选全绿（回归锚）
{
  const si = inspectFromModel({ parts: [{ id: 'b1', part: '3001', color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 }] }, cat);
  const r = enumerateCandidates(si.state, { childPartId: '3024', maxResults: 200 }, cat);
  check('N1.candidates-green', r.count >= 1 && r.noSolutionReason === 'none', `3024→3001 count=${r.count} reason=${r.noSolutionReason}`);
}

// N2：4740 覆盖重推导（CLI inspect 走输出目录）——S2 后生效覆盖为 spec@2 / units=ldu / measured / 44 盒
{
  const r = runCLI(['assets', 'inspect', '4740', '--dir', path.relative(ROOT, ASSETS_OUT)]);
  const o = r.json;
  const boxes = Array.isArray(o?.collision?.boxes) ? o.collision.boxes : null;
  // 并集 bbox：对已序列化的 LDU 角点取 min/max（不引入第二套换算）
  let union = null;
  if (boxes && boxes.length) {
    union = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
    for (const b of boxes) {
      for (let i = 0; i < 3; i += 1) {
        union[2 * i] = Math.min(union[2 * i], b[2 * i]);
        union[2 * i + 1] = Math.max(union[2 * i + 1], b[2 * i + 1]);
      }
    }
  }
  const defOut = loadDefinition(ASSETS_OUT, '4740', { overridesDir: path.join(ASSETS_OUT, 'overrides') });
  const ok = r.status === 0
    && o?.capabilities?.collide?.state === 'measured' && o?.capabilities?.collide?.boxCount === 44
    && o?.collision?.state === 'measured' && o?.collision?.boxCount === 44
    && boxes && boxes.length === 44
    && JSON.stringify(union) === JSON.stringify([0, 40, 0, 8, 0, 40])
    && defOut?.collision?.evidence?.grade === 'measured';
  check('N2.override-recap-4740', ok,
    `inspect 4740: collide=${o?.capabilities?.collide?.state}/${o?.capabilities?.collide?.boxCount} `
    + `collision=${o?.collision?.state}/${o?.collision?.boxCount} boxes=${boxes?.length} union=${JSON.stringify(union)} `
    + `evidence.grade=${defOut?.collision?.evidence?.grade}（S2 归一：spec@2/ldu/measured/44 盒逐位证据）`);
  // 配套：官方几何测量工具对条目逐位复现（强于任何 spot-check）
  const m = spawnSync(process.execPath, ['tools/catalog-migration-4740-measure.mjs', '--check'], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  commands.push(`node tools/catalog-migration-4740-measure.mjs --check  (exit=${m.status})`);
  let mj = null; try { mj = JSON.parse(m.stdout); } catch { /* 非 JSON 保持 null */ }
  check('N2.measure-tool-bitexact', m.status === 0 && mj?.ok === true,
    `--check exit=${m.status} ok=${mj?.ok} boxes=${mj?.boxes ?? 'n/a'} coverage=${mj?.coverage ?? 'n/a'}（盒集与采样证据逐位复现）`);
}

// N3：preflight 多盒件 gap 标签（CLI 走输出目录）
// N8：4740 行 revision 带覆盖后缀
// N5-preflight：合成 BOM 含 2494 → assumed + 不计入 collideVerified
{
  const bomSynth = path.join(OUT_DIR, 'synthetic-2494.bom.json');
  fs.writeFileSync(bomSynth, JSON.stringify({ parts: [{ part: '2494', qty: 2 }] }, null, 2) + '\n');
  const r1 = runCLI(['assets', 'preflight', 'examples/60239.bom.json', '--dir', path.relative(ROOT, ASSETS_OUT)]);
  const o1 = r1.json;
  const row50745 = o1?.rows?.find((x) => x.part === '50745');
  const n3ok = r1.status === 0 && o1?.passed === true && row50745
    && !row50745.gaps.includes('collision-single-box') && row50745.gaps.includes('collision-proxy-inferred');
  check('N3.preflight-multibox-gap', n3ok, `50745 gaps=${JSON.stringify(row50745?.gaps)}（不再误报单盒）`);
  const row4740 = o1?.rows?.find((x) => x.part === '4740');
  // S2 后精确钉整串后缀（+catalog-migration/S2@2026-11-08T00:00:00.000Z，56 字符未触 index.js:753 的 120 截断），
  // 防 author/时间漂移无声通过 startsWith 检查
  const EXPECTED_4740_REVISION = 'r1-curated+catalog-migration/S2@2026-11-08T00:00:00.000Z';
  check('N8.preflight-reads-overrides', Boolean(row4740 && row4740.revision === EXPECTED_4740_REVISION),
    `4740 revision=${row4740?.revision}（精确钉整串覆盖后缀，防漂移无声通过）`);
  const r2 = runCLI(['assets', 'preflight', path.relative(ROOT, bomSynth), '--dir', path.relative(ROOT, ASSETS_OUT)]);
  const o2 = r2.json;
  const row2494 = o2?.rows?.find((x) => x.part === '2494');
  check('N5.preflight-declared-exempt', r2.status === 0 && row2494?.caps?.collide === 'assumed' && row2494?.caps?.collideDeclared === true
    && o2?.stats?.collideVerified === 0 && row2494?.gaps?.includes('collision-declared-assumed'),
    `2494 collide=${row2494?.caps?.collide} declared=${row2494?.caps?.collideDeclared} collideVerified=${o2?.stats?.collideVerified} gaps=${JSON.stringify(row2494?.gaps)}`);
}

// N4：48336 bar 接口过滤 → unsupported-connector；同参无过滤 count=16（子件固定 3023）
{
  const si = inspectFromModel({ parts: [{ id: 'h1', part: '48336', color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 }] }, cat);
  const filtered = enumerateCandidates(si.state, { childPartId: '3023', parentNodeId: 'h1', parentConnectorIds: ['cbar#2'], maxResults: 20 }, cat);
  const unfiltered = enumerateCandidates(si.state, { childPartId: '3023', parentNodeId: 'h1', maxResults: 200 }, cat);
  check('N4.bar-connector-unsupported', filtered.count === 0 && filtered.noSolutionReason === 'unsupported-connector'
    && filtered.noSolutionDetail.includes('bar/antistud') && filtered.capabilityGaps[0]?.kind === 'unsupported-connector' && unfiltered.count === 16,
    `filtered count=${filtered.count}/${filtered.noSolutionReason} detail="${filtered.noSolutionDetail}" | unfiltered(3023)=${unfiltered.count}`);
}

// N5-引擎层：2494 partBoxes 仍空集
{
  const probe = { id: '_p', part: '2494', color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 };
  check('N5.engine-boxes-empty', JSON.stringify(partBoxes(probe, cat.parts['2494'])) === '[]', `partBoxes(2494)=${JSON.stringify(partBoxes(probe, cat.parts['2494']))}`);
}

// N6：带去重后缀契约 ID 显式 unknown-connector + 诊断点名；短名仍解析
{
  const base = readJSON('docs/prd-v2/implementation-A/contracts/fixtures/negative-unknown-connector.assembly.brick.json');
  const raw = readRawCatalog(ROOT);
  const datIndex = readDatIndex(ROOT);
  const d3001 = buildDefinition('3001', raw.merged['3001'].def, {
    sourceType: raw.merged['3001'].sourceType, sourceHashes: raw.sourceHashes,
    datInfo: datIndex['3001'] || null, recordedAt: new Date().toISOString(),
  });
  const firstId = expandConnectorGroups(d3001)[0].id;
  const withSuffix = JSON.parse(JSON.stringify(base));
  withSuffix.placements[1].parentConnectorId = `${firstId}-b`;
  const r1 = validateAssembly(withSuffix, cat);
  const unk1 = r1.errors.filter((p) => p.code === 'unknown-connector');
  const withShort = JSON.parse(JSON.stringify(base));
  withShort.placements[1].parentConnectorId = 'ctop#0';
  const r2 = validateAssembly(withShort, cat);
  check('N6.suffixed-contract-id-rejected', unk1.length >= 1 && unk1.some((p) => p.msg.includes('去重后缀') && p.msg.includes('c<kind>#<i>'))
    && !r2.errors.some((p) => p.code === 'unknown-connector'),
    `suffixed ${firstId}-b → ${unk1.length} 条 unknown-connector（含去重后缀点名）；短名 ctop#0 → 0 条`);
}

// N7：接口证据（CLI inspect --expand 走输出目录）+ 真实执行与拒收语义
{
  const r = runCLI(['assets', 'inspect', '3020', '--expand', '--dir', path.relative(ROOT, ASSETS_OUT)]);
  const o = r.json;
  const verified = (o?.connectors || []).filter((c) => c.verification.positiveCases >= 1 && c.verification.negativeCases >= 1 && c.verification.evidenceRefs.length >= 2);
  const a = o?.capabilities?.assemble || {};
  const n7ok = r.status === 0 && verified.length === 8 && a.verifiedConnectorTypes?.includes('stud')
    && !a.verifiedConnectorTypes?.includes('antistud') && a.state === 'measured'
    && Array.isArray(a.placeableConnectorTypes) && a.placeableConnectorTypes.includes('stud') && a.placeableConnectorTypes.includes('antistud');
  check('N7.interface-evidence', n7ok,
    `3020: 带证据接口=${verified.length}/8 verifiedTypes=${JSON.stringify(a.verifiedConnectorTypes)} placeable=${JSON.stringify(a.placeableConnectorTypes)} state=${a.state}`);
  // 对照件 0/0
  const r2 = runCLI(['assets', 'inspect', '3001', '--expand', '--dir', path.relative(ROOT, ASSETS_OUT)]);
  const o2 = r2.json;
  const allZero = (o2?.connectors || []).every((c) => c.verification.positiveCases === 0 && c.verification.negativeCases === 0 && c.verification.evidenceRefs.length === 0);
  check('N7.control-part-zero', allZero && !(o2?.fixtureEvidence), '3001（无夹具）逐接口 0/0、无 fixtureEvidence（不虚报）');
  // 拒收语义：声明与执行不符不计入
  const bogus = executeFixtureCases('3020', [
    { interfaceId: 'ctop#0', childPartId: '11209', mate: 'positive', evidenceRef: 'bogus/should-not-count' },
    { interfaceId: 'ctop#0', childPartId: '11209', mate: 'negative', evidenceRef: 'fixtures/3020.json#ctop#0:negative-11209' },
  ], { parts: cat.parts });
  const evs = Object.values(bogus.evidence);
  check('N7.mismatch-rejected', evs.length === 1 && evs[0].positive === 0 && evs[0].negative === 1 && bogus.warnings.some((w) => w.message.includes('不符')),
    '声明 positive 但引擎无解 → 不计数 + mismatch 警告（不能仅凭输入 JSON 宣称通过）');
}

// §8.3③：48336 connectorTypes 含 bar 而 placeable 不含
{
  const r = runCLI(['assets', 'inspect', '48336', '--dir', path.relative(ROOT, ASSETS_OUT)]);
  const a = r.json?.capabilities?.assemble || {};
  check('semantic.48336-placeable', r.status === 0 && a.connectorTypes?.includes('bar') && !a.placeableConnectorTypes?.includes('bar')
    && !a.verifiedConnectorTypes?.includes?.('bar'),
    `connectorTypes=${JSON.stringify(a.connectorTypes)} placeable=${JSON.stringify(a.placeableConnectorTypes)} verified=${JSON.stringify(a.verifiedConnectorTypes)}`);
}

// B2 audit：4740 三对照差异。S2/S5a 后断言方向：unit-mixed 必须消失（生效条目已归一 units=ldu），
// box-count-mismatch 必须存在（能力层 44 盒 vs 引擎 1 盒的真实差异，C2 未做，不得假绿），
// 并精确钉 S5a 坐标级对照结论（与 test/catalog-migration.test.mjs A1 同参）。
{
  const r = runCLI(['assets', 'audit', 'examples/60239.bom.json', '--dir', path.relative(ROOT, ASSETS_OUT)]);
  const o = r.json;
  const row4740 = o?.rows?.find((x) => x.part === '4740');
  const unitMixed = o?.warnings?.some((w) => w.part === '4740' && w.kind === 'collision-boxes-unit-mixed');
  const boxCountMismatch = o?.warnings?.some((w) => w.part === '4740' && w.kind === 'box-count-mismatch');
  const ca = row4740?.coordinateAudit;
  check('B2.audit-tri-compare', r.status === 0 && Boolean(row4740?.mismatch)
    && unitMixed === false && boxCountMismatch === true
    && ca?.mode === 'ldu-override' && ca?.tolLdu === 0.8
    && ca?.assetToEngineCovered === 44 && ca?.engineToAssetCovered === 0,
    `4740 mismatch="${row4740?.mismatch}"；unit-mixed=${unitMixed ? '存在（不应有）' : '不存在（已归一 units=ldu）'} `
    + `box-count-mismatch=${boxCountMismatch}；coordinateAudit=${JSON.stringify(ca)}`
    + '（assetToEngineCovered=44/44；engineToAssetCovered=0 是引擎单盒含碗内虚空的如实差异，必须保留）');
}

// ---------------------------------------------------------------- 3. 索引新鲜度与锁不放宽

{
  const newIndex = readIndex(ASSETS_OUT);
  const staleNew = staleAssetIndexSources(newIndex, ROOT);
  check('freshness.new-index', staleNew.length === 0, `staleAssetIndexSources(新索引)=${JSON.stringify(staleNew)}`);
  const curIndex = readJSON('catalog/assets-v1/index.json');
  const staleCur = staleAssetIndexSources(curIndex, ROOT);
  check('freshness.existing-index', staleCur.length === 0, `staleAssetIndexSources(现有 catalog 索引)=${JSON.stringify(staleCur)}（未重建原件的前提下仍新鲜）`);
  // 锁不放宽：新索引上建锁 → 篡改 contentHash 必须被拒
  const lock = buildAssetLock(newIndex, ['3001', '3020'], 'default-2026-10-26');
  const tampered = JSON.parse(JSON.stringify(lock.assetLock));
  if (tampered.parts?.[0]) tampered.parts[0].contentHash = 'f'.repeat(64);
  const rejected = checkAssetLock({ assetLock: tampered }, { index: newIndex, requiredPartIds: ['3001', '3020'] });
  const good = checkAssetLock({ assetLock: lock.assetLock }, { index: newIndex, requiredPartIds: ['3001', '3020'] });
  check('lock.strictness-preserved', rejected.errors.length > 0 && good.errors.length === 0,
    `篡改哈希被拒（errors=${rejected.errors.length}）、真实闭包通过（verifiedCount=${good.verifiedCount}/${good.partCount}）`);
}

// ---------------------------------------------------------------- 4. 汇总

const passed = checks.every((c) => c.ok);
const report = {
  meta,
  passed,
  summary: { total: checks.length, failed: checks.filter((c) => !c.ok).length },
  units: {
    definitionsBaseline: 'LDU（collision.boxes；1 格=20 LDU、1 片=8 LDU）',
    overridesExisting: 'LDU（spec@2 条目 units=ldu；legacy 条目仍为格/片只读兼容并显式告警，cli/brickkit.mjs assets audit 同口径）',
    statement: '4740 生效覆盖已归一 units=ldu（spec@2/measured/44 盒，evidence.grade=measured，测量工具 --check 逐位复现）；'
      + 'S5a 已给出 0.8 LDU 容差坐标级双向覆盖对照（assetToEngineCovered=44/44；engineToAssetCovered=0 为引擎单盒含碗内虚空的如实差异）',
  },
  compileStats: { stats: built.stats, buildWarnings: built.buildWarnings },
  checks,
};
fs.writeFileSync(REPORT, JSON.stringify(report, null, 2) + '\n');
console.log(`\n报告：${path.relative(ROOT, REPORT)}`);
console.log(`结果：${passed ? '全部通过' : `有 ${report.summary.failed} 项失败`}`);
process.exit(passed ? 0 : 1);
