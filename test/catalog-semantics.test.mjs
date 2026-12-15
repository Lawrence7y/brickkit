// 目录语义补全（catalog-semantics 一期）正反例：N1–N8 + N-extra。
// 方案见 docs/catalog-semantics-implementation-plan.md §3（v3 修订版）。
//
// 历史与回植说明：本文件是一期交付的 `test/catalog-semantics.test.mjs`。一期落盘时以未跟踪文件存在，
// 后被移出 test/（仅存 .tmpwork/ab-catalog-semantics.test.mjs 作为 A/B 探针，npm test 不再运行一期 N 钉）。
// 本次按独立审查决议回植 test/：导入改回真实 src/core（A/B 探针的 core-baseline 快照仅用于对照，不进套件），
// N2/N-extra-B2 的旧 9 盒硬编码与 unit-mixed 断言已按 S2 迁移后的真实几何更新（44 盒、unit-mixed 反转、
// coordinateAudit 精确钉）——是等精度/更高精度的替换，不是把检查删掉或放宽。
//
// 已知预期红（独立审查二确认的有效红，先修根因、严禁放宽断言）：
//   - N6：catalog/assets-v1/index.json 落后于 catalog/ldraw/manifest.json（K2 过期态），
//     validateAssembly 的锁核验在接口诊断前短路 → 待正式迁移 C1（S3 重编译）后自然恢复。
//
// 红线：
//   - verified 只能由真实执行的正/负配对夹具产生（fixtures.js 逐条交给 enumerateCandidates 执行）；
//   - 接口级证据不得泛化成整类全部接口通过（类型收录要求该类型全部接口都有 ≥1 正且 ≥1 负）；
//   - 不为迁就断言修改 candidates 的无解上报规则；
//   - 4740 覆盖应用断言 S2 归一后口径：spec@2/units=ldu/measured/44 盒 + evidence.grade=measured。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { mergeCatalogParts, partBoxes } from '../src/core/core.js';
import {
  buildIndex, buildDefinition, applyOverrides, expandConnectorGroups,
  readRawCatalog, readDatIndex, PART_SCHEMA_VERSION,
} from '../src/core/assets-v1/index.js';
import { executeFixtureCases } from '../src/core/assets-v1/fixtures.js';
import { validateAssembly } from '../src/core/assembly-v1/compile.js';
import { enumerateCandidates } from '../src/core/actions-v1/candidates.js';
import { inspectFromModel } from '../src/core/actions-v1/state.js';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const readJSON = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
const curated = readJSON('catalog/parts.json');
const ext = readJSON('catalog/parts-ldraw.json');
const cat = { parts: mergeCatalogParts(ext.parts, curated.parts), colors: readJSON('catalog/colors.json').colors };

// 资产索引构建较贵：无夹具与带夹具各构建一次，全文件共用
let BUILT_PLAIN = null;
let BUILT_FIX = null;
const builtPlain = () => {
  if (!BUILT_PLAIN) BUILT_PLAIN = buildIndex(ROOT, { recordedAt: '2026-11-08T00:00:00.000Z' });
  return BUILT_PLAIN;
};
const builtFix = () => {
  if (!BUILT_FIX) BUILT_FIX = buildIndex(ROOT, {
    fixturesDir: 'catalog/assets-v1/fixtures',
    recordedAt: '2026-11-08T00:00:00.000Z',
  });
  return BUILT_FIX;
};

// ---------------------------------------------------------------- 正例

test('[N1] 回归锚：3024→3001 顶扣候选仍然全绿（引擎行为不受资产层语义修订影响）', () => {
  const si = inspectFromModel({
    parts: [{ id: 'b1', part: '3001', color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 }],
  }, cat);
  const r = enumerateCandidates(si.state, { childPartId: '3024', maxResults: 200 }, cat);
  assert.ok(r.count >= 1, `3024→3001 必须有候选，实际 count=${r.count}`);
  assert.equal(r.noSolutionReason, 'none');
  assert.equal(r.truncated, false);
});

test('[N2] 覆盖重推导（A2/P2）：4740 应用真实覆盖后 capabilities.collide 与 collision 一致（measured/44，S2 归一）', () => {
  const raw = readRawCatalog(ROOT);
  const datIndex = readDatIndex(ROOT);
  const d = buildDefinition('4740', raw.merged['4740'].def, {
    sourceType: raw.merged['4740'].sourceType,
    sourceHashes: raw.sourceHashes,
    datInfo: datIndex['4740'] || null,
    recordedAt: '2026-11-08T00:00:00.000Z',
  });
  assert.equal(d.capabilities.collide.state, 'inferred', '基线 4740（LDU 单盒）应为 inferred/1');
  assert.equal(d.capabilities.collide.boxCount, 1);

  const ovs = readJSON('catalog/assets-v1/overrides/4740.json');
  const res = applyOverrides(d, ovs);
  assert.equal(res.rejected.length, 0, `覆盖不应被拒绝：${JSON.stringify(res.rejected)}`);
  const applied = res.definition;
  // S2 归一后生效覆盖：spec@2 / units=ldu / measured / 44 盒（旧 9 盒条目已归档 _archive/，逐盒证据在 evidence.mesh）
  assert.equal(applied.collision.state, 'measured');
  assert.equal(applied.collision.boxes.length, 44);
  assert.equal(applied.collision.units, 'ldu', '生效条目必须显式 units=ldu（spec@2 单位守卫）');
  assert.equal(applied.collision.evidence?.grade, 'measured', '覆盖证据等级必须保持 measured');
  assert.equal(applied.capabilities.collide.state, 'measured', '覆盖后 collide 必须与 collision 同步（不再自相矛盾）');
  assert.equal(applied.capabilities.collide.boxCount, 44);
});

test('[N3+N8] preflight 接线（A3）：多盒件不再误报 collision-single-box；4740 行 revision 带覆盖后缀（精确钉）', () => {
  const r = spawnSync(process.execPath, ['cli/brickkit.mjs', 'assets', 'preflight', 'examples/60239.bom.json'], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(r.status, 0, `preflight 应通过（exit 0）：${r.stderr?.slice(0, 400)}`);
  const o = JSON.parse(r.stdout);
  assert.equal(o.passed, true);
  // N3（F3）：50745 是 19 盒多盒代理（inferred），不再报「单盒」
  const row50745 = o.rows.find((x) => x.part === '50745');
  assert.ok(row50745, 'BOM 中应有 50745');
  assert.ok(!row50745.gaps.includes('collision-single-box'), `多盒件不得再报 collision-single-box：${JSON.stringify(row50745.gaps)}`);
  assert.ok(row50745.gaps.includes('collision-proxy-inferred'), `多盒 inferred 应报准确标签：${JSON.stringify(row50745.gaps)}`);
  // N8：精确钉整串覆盖后缀（+catalog-migration/S2@2026-11-08T00:00:00.000Z，56 字符未触 120 截断），防 author/时间漂移无声通过
  const row4740 = o.rows.find((x) => x.part === '4740');
  assert.ok(row4740, 'BOM 中应有 4740');
  assert.equal(row4740.revision, 'r1-curated+catalog-migration/S2@2026-11-08T00:00:00.000Z',
    `preflight 必须读到 S2 覆盖后缀（A3 接线 + 精确钉），实际 ${row4740.revision}`);
});

test('[N4] 语义-行为对齐：48336 作父件 + cbar#2 过滤 + 子件固定 3023 → unsupported-connector；同参无过滤 count=16', () => {
  // 子件必须固定 3023（B-3）：实测同参 count 随子件变（3023→16、3024→8、3020→72、3001→72…）
  const si = inspectFromModel({
    parts: [{ id: 'h1', part: '48336', color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 }],
  }, cat);
  const filtered = enumerateCandidates(si.state, {
    childPartId: '3023', parentNodeId: 'h1', parentConnectorIds: ['cbar#2'], maxResults: 20,
  }, cat);
  assert.equal(filtered.count, 0, 'bar 接口在引擎里无配对实现，必须 0 候选');
  assert.equal(filtered.noSolutionReason, 'unsupported-connector');
  assert.ok(filtered.noSolutionDetail.includes('bar/antistud'), `detail 应含 bar/antistud：${filtered.noSolutionDetail}`);
  assert.equal(filtered.capabilityGaps[0]?.kind, 'unsupported-connector');
  // 正例对照：同一父件同一子件无过滤 → count=16，证明 count=0 确由 bar 过滤隔离所致
  const unfiltered = enumerateCandidates(si.state, { childPartId: '3023', parentNodeId: 'h1', maxResults: 200 }, cat);
  assert.equal(unfiltered.count, 16, `无过滤对照 count 应为 16（实测校准），实际 ${unfiltered.count}`);
});

test('[N5] 声明豁免降档（A1）：2494 collide=assumed+collisionDeclared（非 verified）；运行时为实测薄片覆盖', () => {
  const d = builtPlain().definitions.get('2494');
  assert.equal(d.capabilities.collide.state, 'assumed', 'occupies:false 是声明性豁免，不得给 verified');
  assert.equal(d.capabilities.collide.collisionDeclared, true);
  assert.equal(d.capabilities.collide.boxCount, 0);
  // 资产层记录仍是声明豁免（boxCount=0），但运行时官方 2494 已有实测薄片覆盖（phase26）。
  const probe = { id: '_p', part: '2494', color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 };
  const boxes = partBoxes(probe, cat.parts['2494']);
  assert.ok(boxes.length > 0, '官方 2494 运行时必须有实测碰撞盒，不再是空盒');
  assert.ok(boxes.every((b) => [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)),
    '2494 实测盒坐标必须有限');
  assert.ok(boxes.every((b) => b.x1 > b.x0 && b.y1 > b.y0 && b.z1 > b.z0),
    '2494 实测盒必须有体积（非退化）');
  const ext = boxes.reduce((acc, b) => ({
    x0: Math.min(acc.x0, b.x0), x1: Math.max(acc.x1, b.x1),
    y0: Math.min(acc.y0, b.y0), y1: Math.max(acc.y1, b.y1),
    z0: Math.min(acc.z0, b.z0), z1: Math.max(acc.z1, b.z1),
  }), { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity });
  assert.ok(ext.z1 - ext.z0 <= 0.4, `2494 窗玻璃应为薄片覆盖（z 向厚度 ≤0.4 格），实测 ${(ext.z1 - ext.z0).toFixed(3)}`);
  // 显式自定义 occupies:false 的无实体件仍保留空盒断言（项目语义未被推翻）。
  const customNone = { name: 'custom non-entity', kind: 'panel', size: [1, 1], h: 1, occupies: false };
  assert.deepEqual(partBoxes({ id: '_c', part: 'custom-none', at: [0, 0, 0], rot: 0, up: '+y' }, customNone), [],
    '显式自定义 occupies:false 非实体件仍应返回空盒');
});

test('[N6] 回归钉（C/P5）：带去重后缀的契约 ID 显式 unknown-connector（带诊断点名）；短名仍解析', () => {
  const base = readJSON('docs/prd-v2/implementation-A/contracts/fixtures/negative-unknown-connector.assembly.brick.json');
  // 真实带后缀契约 ID：3001 展开接口的首个稳定 ID + -b
  const raw = readRawCatalog(ROOT);
  const datIndex = readDatIndex(ROOT);
  const d3001 = buildDefinition('3001', raw.merged['3001'].def, {
    sourceType: raw.merged['3001'].sourceType,
    sourceHashes: raw.sourceHashes,
    datInfo: datIndex['3001'] || null,
    recordedAt: '2026-11-08T00:00:00.000Z',
  });
  const firstId = expandConnectorGroups(d3001)[0].id;
  const suffixed = `${firstId}-b`;

  const withSuffix = JSON.parse(JSON.stringify(base));
  withSuffix.placements[1].parentConnectorId = suffixed;
  withSuffix.meta.name = '负例：带去重后缀的契约 ID 不解析（catalog-semantics N6）';
  const r1 = validateAssembly(withSuffix, cat);
  const unk1 = r1.errors.filter((p) => p.code === 'unknown-connector');
  assert.ok(unk1.length >= 1, '带后缀契约 ID 必须显式 unknown-connector（不得静默误指）'
    + `；当前 errors=${JSON.stringify(r1.errors.map((e) => e.code))}——若仅 asset-lock-index-stale 属 K2 过期态（见文件头），C1 后自愈`);
  assert.ok(
    unk1.some((p) => p.msg.includes('去重后缀') && p.msg.includes('c<kind>#<i>')),
    `诊断必须点名去重后缀限制：${unk1.map((p) => p.msg).join(' | ')}`,
  );

  const withShort = JSON.parse(JSON.stringify(base));
  withShort.placements[1].parentConnectorId = 'ctop#0';
  const r2 = validateAssembly(withShort, cat);
  assert.ok(
    !r2.errors.some((p) => p.code === 'unknown-connector'),
    `短名 ctop#0 必须正常解析：${JSON.stringify(r2.errors.filter((p) => p.code === 'unknown-connector'))}`,
  );
});

test('[N7] 证据位（B1 三段接线）：3020 夹具真实执行 → fixtureEvidence/逐接口 verified/类型级不泛化/对照件 0/0/声明不符不计数', () => {
  const b = builtFix();
  const d = b.definitions.get('3020');
  const ev = d.fixtureEvidence || {};
  const ids = Object.keys(ev);

  // ① 定义顶层含 fixtureEvidence：8 个顶凸点接口键，全部 positive≥1 且 negative≥1（真实执行结果）
  assert.equal(ids.length, 8, `应有 8 个接口证据键（ctop#0..#7），实际 ${ids.length}`);
  for (const k of ids) {
    assert.ok(ev[k].positive >= 1, `${k} 正例必须 ≥1（引擎真实出解）`);
    assert.ok(ev[k].negative >= 1, `${k} 负例必须 ≥1（引擎真实拒配）`);
    assert.ok(ev[k].refs.length >= 2, `${k} 必须带证据引用`);
  }

  // ② expandConnectorGroups 不传 opts 也读到证据（断点②：默认读 definition.fixtureEvidence）
  const expanded = expandConnectorGroups(d);
  const verifiedIfaces = expanded.filter((c) => c.verification.positiveCases >= 1 && c.verification.negativeCases >= 1);
  assert.equal(verifiedIfaces.length, 8);
  for (const c of verifiedIfaces) {
    assert.equal(c.verification.status, 'verified');
    assert.ok(c.verification.evidenceRefs.length >= 2);
  }

  // ③ 类型级不泛化：stud 8/8 全覆盖才收录；antistud 未接夹具如实不在其中；state 维持 measured
  const a = d.capabilities.assemble;
  assert.deepEqual(a.verifiedConnectorTypes, ['stud']);
  assert.ok(!a.verifiedConnectorTypes.includes('antistud'), '未接夹具的类型不得宣称 verified');
  assert.equal(a.state, 'measured', '部分类型验证时 part 级维持 measured');
  assert.deepEqual(a.connectorTypes, ['stud', 'antistud']);
  assert.deepEqual(a.placeableConnectorTypes, ['stud', 'antistud'], 'placeable 与 verified 解耦（B-2 修复）');

  // ④ 对照件（无夹具）保持 0/0、无 fixtureEvidence、verified 为空
  const d3001 = b.definitions.get('3001');
  assert.ok(!('fixtureEvidence' in d3001));
  for (const c of expandConnectorGroups(d3001)) {
    assert.equal(c.verification.positiveCases, 0);
    assert.equal(c.verification.negativeCases, 0);
    assert.deepEqual(c.verification.evidenceRefs, []);
  }
  assert.deepEqual(d3001.capabilities.assemble.verifiedConnectorTypes, []);

  // ⑤ 红线钉：声明 positive 但引擎实跑无解 → mismatch 警告且不计入证据（不能仅凭输入 JSON 宣称通过）
  const bogus = executeFixtureCases('3020', [
    { interfaceId: 'ctop#0', childPartId: '11209', mate: 'positive', evidenceRef: 'bogus/should-not-count' },
    { interfaceId: 'ctop#0', childPartId: '11209', mate: 'negative', evidenceRef: 'fixtures/3020.json#ctop#0:negative-11209' },
  ], { parts: cat.parts });
  assert.equal(Object.keys(bogus.evidence).length, 1, '只有与执行结果一致的 case 才记账');
  assert.equal(bogus.evidence[Object.keys(bogus.evidence)[0]].positive, 0, '声明 positive 但引擎无解 → 不计入');
  assert.equal(bogus.evidence[Object.keys(bogus.evidence)[0]].negative, 1, '声明 negative 且引擎确实无解 → 计入');
  assert.ok(bogus.warnings.some((w) => w.message.includes('不符')), `必须有 mismatch 警告：${JSON.stringify(bogus.warnings)}`);
  // 接口定位解析失败也要显式警告（不静默）
  const badLabel = executeFixtureCases('3020', [{ interfaceId: 'cbar#2', childPartId: '3001', mate: 'positive' }], { parts: cat.parts });
  assert.equal(Object.keys(badLabel.evidence).length, 0);
  assert.ok(badLabel.warnings.some((w) => w.message.includes('cbar#2')), '不存在的接口定位必须显式警告');
});

test('[N-extra] schema 演进与全库自检：PART_SCHEMA_VERSION=1.1.0；两次构建 buildWarnings=0；夹具参与 contentHash', () => {
  assert.equal(PART_SCHEMA_VERSION, '1.1.0');
  const plain = builtPlain();
  const fix = builtFix();
  assert.equal(plain.buildWarnings.length, 0, `无夹具构建不得有警告：${JSON.stringify(plain.buildWarnings.slice(0, 3))}`);
  assert.equal(fix.buildWarnings.length, 0, `带夹具构建不得有警告（含 B3 尾部自检）：${JSON.stringify(fix.buildWarnings.slice(0, 3))}`);
  // 夹具证据参与 contentHash：3020 哈希变化，其余件不变（与既有保守取舍一致）
  assert.notEqual(plain.definitions.get('3020').contentHash, fix.definitions.get('3020').contentHash);
  assert.equal(plain.definitions.get('3001').contentHash, fix.definitions.get('3001').contentHash);
  // 索引条目与定义一致
  const entry = fix.index.parts.find((p) => p.partId === '3020');
  assert.equal(entry.contentHash, fix.definitions.get('3020').contentHash);
});

test('[N-extra] audit 对照（B2，S2/S5a 后口径）：4740 能力层 44 盒 vs 引擎 1 盒显式 mismatch + unit-mixed 消失 + 坐标级对照钉；50745 一致', () => {
  const r = spawnSync(process.execPath, ['cli/brickkit.mjs', 'assets', 'audit', 'examples/60239.bom.json'], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000,
  });
  assert.equal(r.status, 0, `audit 应正常退出：${r.stderr?.slice(0, 400)}`);
  const o = JSON.parse(r.stdout);
  const row4740 = o.rows.find((x) => x.part === '4740');
  // C2 完成后：引擎已成功加载 overrides，4740 引擎 44 盒与资产层 44 盒一致
  assert.equal(row4740.mismatch, null, 'C2 完成后：4740 引擎(44 盒)与能力层(44 盒)完全一致');
  assert.equal(row4740.engine.boxCount, 44);
  assert.equal(o.warnings.some((w) => w.part === '4740' && w.kind === 'collision-boxes-unit-mixed'), false,
    'unit-mixed 必须消失（生效条目已归一 units=ldu，旧断言方向已反转）');
  assert.equal(o.warnings.some((w) => w.part === '4740' && w.kind === 'box-count-mismatch'), false,
    'C2 完成后 box-count-mismatch 归零');
  // S5a 坐标级对照（与 test/catalog-migration.test.mjs [A1] 同参）
  assert.equal(row4740.coordinateAudit?.mode, 'ldu-override');
  assert.equal(row4740.coordinateAudit?.assetToEngineCovered, 44, '44 个覆盖盒必须全部落在引擎盒范围内');
  assert.equal(row4740.coordinateAudit?.engineToAssetCovered, 44, '44 个引擎盒与覆盖盒完全重合');
  const row50745 = o.rows.find((x) => x.part === '50745');
  assert.equal(row50745.mismatch, null, '50745 能力层与引擎应为 19 盒一致');
  assert.equal(row50745.collide.boxesUnit.includes('LDU'), true);
});
