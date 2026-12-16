// Phase 39 D：字段约束 CLI/API 的离线自包含回归。
// 只用真实目录与本地合成整机 PNG/掩膜；不依赖 out/、不联网、不改输入。
// 所有用例强制运行：A/B/C 缺失或集成失败时如实失败，不跳过、不伪造通过。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { mergeCatalogParts, snapPart } from '../src/core/core.js';
import { projectVisibleOwners } from '../src/core/repair/visibility.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMATS = {
  single: 'brickkit-corrections/1',
  group: 'brickkit-group-corrections/1',
  joint: 'brickkit-joint-corrections/1',
};
const FIELDS = ['identity', 'color', 'position', 'orientation', 'connection', 'mechanism'];
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sha256HexSync = sha256Hex;
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-field-cli-'));

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function syntheticCatalog() {
  const ext = read('catalog/parts-ldraw.json').parts;
  const curated = read('catalog/parts.json').parts;
  return { parts: mergeCatalogParts(ext, curated), colors: read('catalog/colors.json').colors, curated, ext };
}

function declaration(modelBuf, entries) {
  return {
    format: 'brickkit-field-constraints/1',
    modelSha256: sha256HexSync(modelBuf),
    entries,
  };
}

function entry(partId, { confirmed = [], search = [] } = {}) {
  return { partId, authority: 'user-confirmed', confirmed, search };
}

const FULL_ALLOW = ['position', 'orientation', 'connection'];
const FULL_HOLD = ['identity', 'color', 'mechanism'];
const NON_IDENTITY_HOLD = ['color', 'mechanism'];

const COMMANDS = [
  ['suggest-corrections', FORMATS.single],
  ['suggest-group-corrections', FORMATS.group],
  ['suggest-joint-corrections', FORMATS.joint],
];

async function writeViews(tmp, catalog, model, views, requiredIds, size = 224) {
  const photos = path.join(tmp, 'photos');
  const masks = path.join(tmp, 'masks');
  fs.mkdirSync(photos, { recursive: true });
  fs.mkdirSync(masks, { recursive: true });
  const manifest = [];
  for (const az of views) {
    const id = `whole_${az}`;
    const raster = projectVisibleOwners(model, catalog, { az, el: 0, w: size, h: size, pad: 0.08 });
    for (const partId of requiredIds) assert.ok(raster.ids.includes(partId), `整机剪影必须覆盖 ${partId}`);
    const photoRaw = Buffer.alloc(size * size * 4);
    const maskRaw = Buffer.alloc(size * size * 4);
    const tone = az === 0 ? [190, 42, 40] : [36, 94, 188];
    for (let i = 0; i < raster.mask.length; i += 1) {
      const on = raster.mask[i] === 1;
      const rgb = on ? tone : [244, 244, 244];
      photoRaw[i * 4] = rgb[0]; photoRaw[i * 4 + 1] = rgb[1]; photoRaw[i * 4 + 2] = rgb[2]; photoRaw[i * 4 + 3] = 255;
      const mv = on ? 255 : 0;
      maskRaw[i * 4] = mv; maskRaw[i * 4 + 1] = mv; maskRaw[i * 4 + 2] = mv; maskRaw[i * 4 + 3] = 255;
    }
    const photoBuf = await sharp(photoRaw, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    const maskBuf = await sharp(maskRaw, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    fs.writeFileSync(path.join(photos, `${id}.png`), photoBuf);
    fs.writeFileSync(path.join(masks, `${id}.png`), maskBuf);
    manifest.push({
      id, file: `${id}.png`, kind: 'exterior', azimuth: az, elevation: 0, roll: 0,
      width: size, height: size, sha256: sha256Hex(photoBuf),
      foregroundMask: {
        file: path.join(masks, `${id}.png`), photoSha256: sha256Hex(photoBuf),
        sha256: sha256Hex(maskBuf), method: 'synthetic projection', reviewed: true,
      },
    });
  }
  return { photos, masks, manifest };
}

function buildSingleModel() {
  return {
    format: 'brickbuild', version: '0.2',
    meta: { name: 'phase39-field-fixture', front: '+z' },
    parts: [
      { id: 's1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 's2', part: '3003', color: 5, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  };
}

async function makeSingleFixture(tmp) {
  const catalog = syntheticCatalog();
  const model = buildSingleModel();
  const { photos, masks, manifest } = await writeViews(tmp, catalog, model, [0, 180], ['s1', 's2']);
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, model);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    modelFile, photosFile, photos, masks, model, modelBuf: fs.readFileSync(modelFile),
    cli: ['suggest-corrections', modelFile, '--photos', photosFile, '--dir', photos, '--mask-dir', masks,
      '--part-id', 's1', '--alternatives', '3002', '--max-trials', '3'],
  };
}

function buildTower(catalog, stud, locked = false) {
  const base = { id: 'base', part: '3007', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const t1Snap = snapPart(base, catalog.parts['3007'], stud,
    { id: 't1', part: '3001', color: 4, rot: 0, up: '+y' }, catalog.parts['3001'], 0);
  const t1 = { ...t1Snap, step: 2, module: 'tower', snap: { on: 'base', stud, receptor: 0 }, ...(locked ? { locked: true } : {}) };
  const t2Snap = snapPart(t1, catalog.parts['3001'], 0,
    { id: 't2', part: '3003', color: 5, rot: 90, up: '+y' }, catalog.parts['3003'], 0);
  const t2 = { ...t2Snap, step: 3, module: 'tower', snap: { on: 't1', stud: 0, receptor: 0 } };
  return {
    format: 'brickbuild', version: '0.2', meta: { name: 'phase39-field-group', front: '+z' },
    parts: [base, t1, t2], modules: [{ id: 'tower', label: '塔身', parts: ['t1', 't2'] }],
    steps: [{ n: 1, title: '底板' }, { n: 2, title: '塔身下层' }, { n: 3, title: '塔身上层' }],
  };
}

function buildJoint(catalog, stud, locked = false) {
  const base = { id: 'base', part: '3007', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const t1Snap = snapPart(base, catalog.parts['3007'], stud,
    { id: 't1', part: '3001', color: 4, rot: 0, up: '+y' }, catalog.parts['3001'], 0);
  const t1 = { ...t1Snap, step: 2, module: 'tower', snap: { on: 'base', stud, receptor: 0 }, ...(locked ? { locked: true } : {}) };
  const t2Snap = snapPart(t1, catalog.parts['3001'], 0,
    { id: 't2', part: '3003', color: 5, rot: 0, up: '+y' }, catalog.parts['3003'], 0);
  const t2 = { ...t2Snap, step: 3, module: 'tower', snap: { on: 't1', stud: 0, receptor: 0 } };
  const tipSnap = snapPart(t2, catalog.parts['3003'], 1,
    { id: 'tip', part: '3024', color: 14, rot: 0, up: '+y' }, catalog.parts['3024'], 0);
  const tip = { ...tipSnap, step: 4, module: 'tip', snap: { on: 't2', stud: 1, receptor: 0 }, ...(locked ? { locked: true } : {}) };
  return {
    format: 'brickbuild', version: '0.2', meta: { name: 'phase39-field-joint', front: '+z' },
    parts: [base, t1, t2, tip],
    modules: [{ id: 'tower', label: '塔身', parts: ['t1', 't2'] }, { id: 'tip', label: '端点', parts: ['tip'] }],
    steps: [{ n: 1, title: '底板' }, { n: 2, title: '塔身下层' }, { n: 3, title: '塔身上层' }, { n: 4, title: '端点' }],
  };
}

async function makeRigidFixture(tmp, kind, { locked = false } = {}) {
  const catalog = syntheticCatalog();
  const builder = kind === 'group' ? buildTower : buildJoint;
  const correct = builder(catalog, 4, locked);
  const model = builder(catalog, kind === 'group' ? 8 : 8, locked);
  const required = kind === 'group' ? ['t1', 't2'] : ['t1', 't2', 'tip'];
  const { photos, masks, manifest } = await writeViews(tmp, catalog, correct, [0, 180], required);
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, model);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    modelFile, photosFile, photos, masks, model, catalog, modelBuf: fs.readFileSync(modelFile),
    cli: [kind === 'group' ? 'suggest-group-corrections' : 'suggest-joint-corrections',
      modelFile, '--photos', photosFile, '--dir', photos, '--mask-dir', masks, '--group-id', 'module:tower'],
  };
}

function assertOptIn(json, format, model) {
  assert.equal(json.format, format);
  assert.equal(json.ok, true, JSON.stringify(json.errors));
  assert.equal(json.applied, 0);
  assert.equal(json.identityAccepted, false);
  assert.ok(json.fieldAudit, 'opt-in 必须输出 fieldAudit');
  assert.equal(json.fieldAudit.format, 'brickkit-field-audit/1');
  assert.deepEqual(json.fieldAudit.parts.map((p) => p.partId).sort(),
    model.parts.map((p) => p.id).sort(), '审计必须覆盖所有真实实例');
  const checks = json.fieldAudit.checks;
  assert.ok(checks && typeof checks === 'object', 'fieldAudit.checks 必须存在');
  for (const key of ['examined', 'blocked', 'omitted']) {
    assert.ok(Number.isInteger(checks[key]) && checks[key] >= 0, `checks.${key} 必须是非负整数`);
  }
  assert.ok(checks.byField && typeof checks.byField === 'object' && !Array.isArray(checks.byField));
  for (const [key, value] of Object.entries(checks.byField)) {
    assert.ok(FIELDS.includes(key) && Number.isInteger(value) && value >= 0, `byField.${key} 非法`);
  }
  assert.ok(Array.isArray(checks.examples));
  assert.ok(checks.examples.length <= 24, '诊断示例必须有界');
  for (const ex of checks.examples) {
    assert.equal(typeof ex.code, 'string');
    assert.equal(typeof ex.msg, 'string');
    if (ex.field !== undefined) assert.ok(FIELDS.includes(ex.field));
  }
  for (const trial of json.trials.filter((row) => row.status === 'feasible')) {
    assert.ok(Array.isArray(trial.fieldDeltas), '可行试换必须保留 fieldDeltas');
    for (const delta of trial.fieldDeltas) {
      assert.ok(model.parts.some((p) => p.id === delta.partId), 'fieldDeltas 只能引用真实实例');
      assert.ok(Array.isArray(delta.fields) && delta.fields.every((f) => FIELDS.includes(f)));
    }
  }
  assert.ok(json.limitations.some((s) => s.includes('字段约束')), 'opt-in 必须说明字段约束边界');
}

function assertNoLeak(stdout, tmp) {
  assert.ok(!stdout.includes(tmp), '报告不得包含临时目录绝对路径');
  assert.ok(!stdout.includes(tmp.replace(/\\/g, '/')), '报告不得包含转换后的临时路径');
  for (const marker of ['"buffer"', '"rgba"', '"owners"', '"mask"', '"file"', '"path"', '"raw"']) {
    assert.ok(!stdout.includes(marker), `报告不得含 ${marker}`);
  }
}

// ---------- 不需要完整照片管道的强制参数与 API 校验 ----------

test('帮助、缺值、重复值与坏声明值：三个命令都给出确定退出码', () => {
  const root = runCli(['--help']);
  assert.equal(root.status, 0);
  assert.match(root.stdout, /--field-constraints/);
  for (const [cmd, format] of COMMANDS) {
    const help = runCli([cmd, '--help', '--pretty']);
    assert.equal(help.status, 0, cmd);
    assert.equal(help.json?.ok, true, cmd);
    assert.equal(help.json.output.format, format, cmd);
    assert.match(help.json.usage, /--field-constraints/, cmd);
    assert.match(help.json.args['--field-constraints'], /brickkit-field-constraints\/1/, cmd);
    assert.equal(help.json.fieldDocs, 'docs/field-constraints.md', cmd);
    const bad = runCli([cmd, 'x.json', '--photos', 'p.json', '--dir', 'd', '--field-constraints']);
    assert.equal(bad.status, 2, cmd);
    assert.equal(bad.json?.ok, false, cmd);
    const dup = runCli([cmd, 'x.json', '--photos', 'p.json', '--dir', 'd',
      '--field-constraints', '{}', '--field-constraints={\u0022format\u0022:\u0022x\u0022}']);
    assert.equal(dup.status, 2, cmd);
    assert.match(dup.stdout, /只能提供一次/);
    for (const raw of ['null', '[]', '{not json', path.join(os.tmpdir(), 'phase39-missing-fields.json')]) {
      const res = runCli([cmd, 'x.json', '--photos', 'p.json', '--dir', 'd', '--field-constraints', raw]);
      assert.equal(res.status, 1, `${cmd} ${raw}`);
      assert.equal(res.json?.ok, false);
      assert.equal(res.json.format, format);
      assert.ok(res.json.errors.some((e) => /field-constraints/.test(e.code)), JSON.stringify(res.json.errors));
      if (raw === '{not json' || raw.includes(path.sep)) {
        assert.ok(!res.stdout.includes(raw), '错误不得回显原始声明或路径');
      }
    }
  }
});

test('API 显式 null、错摘要、重复实例与非法 search 都在阶段前失败关闭', async () => {
  const runners = [
    ['suggest-corrections', (await import('../src/core/repair/suggest-corrections.js')).suggestCorrections],
    ['suggest-group-corrections', (await import('../src/core/repair/suggest-group-corrections.js')).suggestGroupCorrections],
    ['suggest-joint-corrections', (await import('../src/core/repair/suggest-joint-corrections.js')).suggestJointCorrections],
  ];
  const model = { parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }] };
  const modelBuf = Buffer.from(JSON.stringify(model), 'utf8');
  const good = declaration(modelBuf, [entry('p1', { confirmed: ['color'], search: ['position'] })]);
  const stale = { ...good, modelSha256: '0'.repeat(64) };
  const duplicate = declaration(modelBuf, [entry('p1', {}), entry('p1', {})]);
  const badSearch = declaration(modelBuf, [entry('p1', { search: ['color'] })]);
  const sha = sha256HexSync(modelBuf);
  for (const [name, fn] of runners) {
    for (const fieldConstraints of [null, stale, duplicate, badSearch]) {
      const result = await fn(model, { photos: [] }, { parts: { 3001: {} } }, {
        dir: 'x', modelSha256: sha, maxTrials: 0, fieldConstraints,
      });
      assert.equal(result.ok, false, name);
      assert.equal(result.applied, 0, name);
      assert.equal(result.identityAccepted, false, name);
      assert.ok(result.errors.some((e) => /field-constraints|digest|part-id|search/.test(e.code)),
        `${name}: ${JSON.stringify(result.errors)}`);
      assert.equal(result.fieldAudit, undefined, '无效声明不得产生审计');
    }
  }
});

test('CLI 以模型原始字节摘要绑定声明：过期摘要退出 1', () => {
  const tmp = mkTmp();
  try {
    const model = buildSingleModel();
    const modelFile = path.join(tmp, 'model.brick.json');
    const photosFile = path.join(tmp, 'photos.json');
    writeJson(modelFile, model);
    writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: [] });
    const stale = declaration(Buffer.from('another model', 'utf8'), []);
    const res = runCli(['suggest-corrections', modelFile, '--photos', photosFile, '--dir', tmp,
      '--field-constraints', JSON.stringify(stale)]);
    assert.equal(res.status, 1);
    assert.equal(res.json?.ok, false);
    assert.ok(res.json.errors.some((e) => /digest-mismatch/.test(e.code)), JSON.stringify(res.json.errors));
    assert.ok(!res.stdout.includes(tmp), '绑定失败也不得回显本地路径');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('D 共享守卫拒绝缺失 fieldChecks 与缺失 fieldDeltas，不存在静默回退', async () => {
  const { verifyPhysicalFieldGuard } = await import('../src/core/repair/field-report.js');
  const model = { parts: [{ id: 's1', part: '3001' }] };
  const missingChecks = verifyPhysicalFieldGuard({ ok: true, trials: [] }, [], model);
  assert.equal(missingChecks.ok, false);
  assert.ok(missingChecks.errors.some((e) => e.code === 'field-checks-missing'));
  const checks = { examined: 1, blocked: 0, byField: {}, examples: [], omitted: 0 };
  const missingDeltas = verifyPhysicalFieldGuard(
    { ok: true, trials: [{ status: 'feasible', trialId: 't1', partId: 's1' }], fieldChecks: checks },
    [{ status: 'feasible', trialId: 't1', partId: 's1' }], model,
  );
  assert.equal(missingDeltas.ok, false);
  assert.ok(missingDeltas.errors.some((e) => e.code === 'field-deltas-missing'));
});

test('警告措辞只在真实全阻断时出现，混合权限与零预算不误称全部阻断', async () => {
  const { fieldAbstentionWarnings } = await import('../src/core/repair/field-report.js');
  const mixed = { examined: 88, blocked: 72, byField: { orientation: 72 }, examples: [], omitted: 0 };
  const zero = fieldAbstentionWarnings(mixed, 0);
  assert.ok(zero.some((w) => w.code === 'field-candidates-excluded'));
  assert.ok(zero.some((w) => w.code === 'field-permitted-candidates-insufficient'));
  assert.ok(!zero.some((w) => w.code === 'field-all-candidates-blocked'), '混合权限不得声称全部阻断');
  const at24 = fieldAbstentionWarnings(mixed, 9);
  assert.ok(at24.some((w) => w.code === 'field-candidates-excluded'));
  assert.ok(!at24.some((w) => w.code === 'field-all-candidates-blocked'));

  const all = { examined: 10, blocked: 10, byField: { connection: 10 }, examples: [], omitted: 0 };
  const allRows = fieldAbstentionWarnings(all, 0);
  const full = allRows.find((w) => w.code === 'field-all-candidates-blocked');
  assert.ok(full, 'examined==blocked 时必须说明全部阻断');
  assert.ok(full.msg.includes('不会自行放宽'), '必须明确本命令不会自行放宽确认事实');
  assert.ok(!full.msg.includes('重新运行'), '不得建议通过放宽确认事实重新运行');
  assert.ok(full.msg.includes('held'), '必须说明 held 字段同样保持冻结');
  assert.deepEqual(fieldAbstentionWarnings({ examined: 4, blocked: 0, byField: {}, examples: [], omitted: 0 }, 0), []);
});

test('检查计数拒绝逻辑矛盾，但保留合法无变化与多违规输出', async () => {
  const { verifyPhysicalFieldGuard } = await import('../src/core/repair/field-report.js');
  const model = { parts: [{ id: 's1', part: '3001' }, { id: 's2', part: '3003' }] };
  const noChange = { examined: 0, blocked: 0, byField: {}, examples: [], omitted: 0 };
  assert.equal(verifyPhysicalFieldGuard({ fieldChecks: noChange }, [], model).ok, true, '无变化输出必须合法');
  const multiField = { examined: 3, blocked: 1, byField: { connection: 2 }, examples: [], omitted: 0 };
  assert.equal(verifyPhysicalFieldGuard({ fieldChecks: multiField }, [], model).ok, true,
    'byField 统计 (候选, 字段)，单个字段可大于 blocked');
  for (const checks of [
    { ...noChange, examined: 1, blocked: 2 },
    { ...noChange, blocked: 1 },
    { ...noChange, byField: { bogus: 1 }, blocked: 1 },
    { ...noChange, byField: { connection: -1 } },
    { ...noChange, byField: { connection: 1 }, omitted: 2 },
  ]) {
    const result = verifyPhysicalFieldGuard({ fieldChecks: checks }, [], model);
    assert.equal(result.ok, false, JSON.stringify(checks));
    assert.ok(result.errors.length > 0);
  }
  const duplicateFields = verifyPhysicalFieldGuard(
    {
      fieldChecks: noChange,
      trials: [{
        status: 'feasible', trialId: 't1', partId: 's1',
        fieldDeltas: [{ partId: 's1', fields: ['position', 'position'] }],
      }],
    },
    [{ status: 'feasible', trialId: 't1', partId: 's1', fieldDeltas: [{ partId: 's1', fields: ['position', 'position'] }] }],
    model,
  );
  assert.equal(duplicateFields.ok, false);
  assert.ok(duplicateFields.errors.some((e) => e.code === 'field-deltas-invalid'));
});

// ---------- 强制完整命令集成（A/B/C 未接入时如实失败） ----------

test('单件完整命令：允许字段可完成，全部字段冻结时弃权且无候选', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeSingleFixture(tmp);
    const allow = declaration(fx.modelBuf, [entry('s1', { confirmed: NON_IDENTITY_HOLD, search: ['identity', ...FULL_ALLOW] })]);
    const ok = runCli([...fx.cli, '--field-constraints', JSON.stringify(allow)]);
    assert.equal(ok.status, 0, ok.stdout || ok.stderr);
    assertOptIn(ok.json, FORMATS.single, fx.model);
    assert.ok(ok.json.trials.some((t) => t.status === 'feasible'), '单件允许字段必须产生真实可行试换');
    assertNoLeak(ok.stdout, tmp);

    const held = declaration(fx.modelBuf, [entry('s1', { confirmed: FIELDS, search: [] })]);
    const blocked = runCli([...fx.cli, '--field-constraints', JSON.stringify(held)]);
    assert.equal(blocked.status, 0, blocked.stdout || blocked.stderr);
    assertOptIn(blocked.json, FORMATS.single, fx.model);
    assert.ok(blocked.json.fieldAudit.checks.blocked > 0, '冻结全部字段必须记录真实拒绝');
    assert.ok(blocked.json.decisions.every((d) => d.partId !== 's1' || d.status !== 'review-candidate'));
    assert.ok(blocked.json.trials.every((t) => t.partId !== 's1' || t.status !== 'feasible'));
    assertNoLeak(blocked.stdout, tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('整组完整命令：允许移动与支撑连接，硬锁实例不得获得新权限', async () => {
  const root = mkTmp();
  try {
    const fx = await makeRigidFixture(path.join(root, 'open'), 'group');
    const allow = declaration(fx.modelBuf, [
      entry('base', { confirmed: FULL_HOLD, search: ['connection'] }),
      entry('t1', { confirmed: FULL_HOLD, search: FULL_ALLOW }),
      entry('t2', { confirmed: FULL_HOLD, search: FULL_ALLOW }),
    ]);
    const ok = runCli([...fx.cli, '--field-constraints', JSON.stringify(allow)]);
    assert.equal(ok.status, 0, ok.stdout || ok.stderr);
    assertOptIn(ok.json, FORMATS.group, fx.model);
    assert.ok(ok.json.trials.some((t) => t.status === 'feasible'), '整组允许字段必须产生真实可行试换');
    assertNoLeak(ok.stdout, tmpPath(root));

    const locked = await makeRigidFixture(path.join(root, 'locked'), 'group', { locked: true });
    const sidecar = declaration(locked.modelBuf, [
      entry('base', { confirmed: FULL_HOLD, search: ['connection', 'position', 'orientation'] }),
      entry('t1', { confirmed: ['color', 'mechanism'], search: ['identity', ...FULL_ALLOW] }),
      entry('t2', { confirmed: FULL_HOLD, search: FULL_ALLOW }),
    ]);
    const result = runCli([...locked.cli, '--field-constraints', JSON.stringify(sidecar)]);
    assert.equal(result.status, 0, result.stdout || result.stderr);
    assertOptIn(result.json, FORMATS.group, locked.model);
    const audit = result.json.fieldAudit.parts.find((p) => p.partId === 't1');
    assert.ok(audit?.legacyLocks.some((i) => /lock-explicit/.test(i.code)), '硬锁必须保留人工锁来源');
    assert.ok(result.json.trials.every((t) => t.status !== 'feasible'), '字段声明不得解锁硬锁组');
    assert.ok(result.json.decisions.every((d) => d.status !== 'review-candidate'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function tmpPath(root) { return root; }

test('联合完整命令：允许联合移动，冻结外部接触时阻止候选', async () => {
  const root = mkTmp();
  try {
    const fx = await makeRigidFixture(path.join(root, 'open'), 'joint');
    const allow = declaration(fx.modelBuf, [
      entry('base', { confirmed: FULL_HOLD, search: ['connection'] }),
      entry('t1', { confirmed: FULL_HOLD, search: FULL_ALLOW }),
      entry('t2', { confirmed: FULL_HOLD, search: FULL_ALLOW }),
      entry('tip', { confirmed: FULL_HOLD, search: FULL_ALLOW }),
    ]);
    const ok = runCli([...fx.cli, '--field-constraints', JSON.stringify(allow)]);
    assert.equal(ok.status, 0, ok.stdout || ok.stderr);
    assertOptIn(ok.json, FORMATS.joint, fx.model);
    assert.ok(ok.json.trials.some((t) => t.status === 'feasible'), '联合允许字段必须产生真实可行试换');
    assertNoLeak(ok.stdout, root);
    assert.ok(ok.json.seeds.some((s) => s.groupId === 'module:tower'), '联合种子必须来自本次真实诊断');

    const blockedSidecar = declaration(fx.modelBuf, [
      entry('base', { confirmed: [...FULL_HOLD, 'connection'], search: [] }),
      entry('t1', { confirmed: [...FULL_HOLD, 'connection'], search: ['position', 'orientation'] }),
      entry('t2', { confirmed: [...FULL_HOLD, 'connection'], search: ['position', 'orientation'] }),
      entry('tip', { confirmed: [...FULL_HOLD, 'connection'], search: ['position', 'orientation'] }),
    ]);
    const blocked = runCli([...fx.cli, '--field-constraints', JSON.stringify(blockedSidecar)]);
    assert.equal(blocked.status, 0, blocked.stdout || blocked.stderr);
    assertOptIn(blocked.json, FORMATS.joint, fx.model);
    assert.ok(blocked.json.fieldAudit.checks.blocked > 0, '外部接触被冻结必须记录拒绝');
    assert.ok(blocked.json.decisions.every((d) => d.status !== 'review-candidate'));
    assert.ok(blocked.json.trials.every((t) => t.status !== 'feasible'));
    assert.ok(blocked.json.warnings.some((w) => /field-.*blocked/.test(w.code)), '全部候选被阻断时必须可操作说明');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('配对预算：混合权限在 0 与 24 下都不得误称全部字段阻断', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeRigidFixture(tmp, 'group');
    const mixed = declaration(fx.modelBuf, [
      entry('base', { confirmed: FULL_HOLD, search: ['position', 'orientation', 'connection'] }),
      entry('t1', { confirmed: FULL_HOLD, search: FULL_ALLOW }),
      entry('t2', { confirmed: ['color', 'mechanism', 'orientation'], search: ['position', 'connection'] }),
    ]);
    const zero = runCli([...fx.cli, '--max-trials', '0', '--field-constraints', JSON.stringify(mixed)]);
    assert.equal(zero.status, 0, zero.stdout || zero.stderr);
    assertOptIn(zero.json, FORMATS.group, fx.model);
    assert.ok(zero.json.fieldAudit.checks.blocked > 0, '必须有真实被拒候选');
    assert.ok(zero.json.fieldAudit.checks.blocked < zero.json.fieldAudit.checks.examined, '必须还有通过字段检查的候选');
    assert.equal(zero.json.trials.length, 0, '零预算不得执行试换');
    assert.ok(!zero.json.warnings.some((w) => w.code === 'field-all-candidates-blocked'));
    assert.ok(zero.json.warnings.some((w) => w.code === 'field-permitted-candidates-insufficient'));

    const full = runCli([...fx.cli, '--max-trials', '24', '--field-constraints', JSON.stringify(mixed)]);
    assert.equal(full.status, 0, full.stdout || full.stderr);
    assertOptIn(full.json, FORMATS.group, fx.model);
    assert.ok(full.json.fieldAudit.checks.blocked > 0);
    assert.ok(full.json.fieldAudit.checks.blocked < full.json.fieldAudit.checks.examined);
    assert.ok(!full.json.warnings.some((w) => w.code === 'field-all-candidates-blocked'));
    assert.ok(full.json.trials.some((t) => t.status === 'feasible'), '通过字段检查的候选应能形成可行试换');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('静止支撑件单独冻结 connection：移动件允许连接仍不得改变其接触端点', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeRigidFixture(tmp, 'group');
    const sidecar = declaration(fx.modelBuf, [
      entry('base', { confirmed: ['connection', 'identity', 'color', 'mechanism'], search: ['position', 'orientation'] }),
      entry('t1', { confirmed: NON_IDENTITY_HOLD, search: ['identity', ...FULL_ALLOW] }),
      entry('t2', { confirmed: NON_IDENTITY_HOLD, search: ['identity', ...FULL_ALLOW] }),
    ]);
    const result = runCli([...fx.cli, '--field-constraints', JSON.stringify(sidecar)]);
    assert.equal(result.status, 0, result.stdout || result.stderr);
    assertOptIn(result.json, FORMATS.group, fx.model);
    const checks = result.json.fieldAudit.checks;
    assert.ok(checks.blocked > 0, '静止支撑的连接变化必须被记录为阻断');
    assert.ok(checks.byField.connection > 0, '阻断字段必须是 connection');
    assert.ok(checks.examples.some((e) => e.partId === 'base' && e.field === 'connection'),
      `诊断必须指向静止 base 的 connection：${JSON.stringify(checks.examples)}`);
    assert.ok(result.json.trials.every((t) => t.status !== 'feasible'), '冻结支撑连接后不得有可行试换');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('零预算 opt-in 仍输出全覆盖审计与真实 fieldChecks', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeSingleFixture(tmp);
    const sidecar = declaration(fx.modelBuf, []);
    const result = runCli([...fx.cli, '--max-trials', '0', '--field-constraints', JSON.stringify(sidecar)]);
    assert.equal(result.status, 0, result.stdout || result.stderr);
    assertOptIn(result.json, FORMATS.single, fx.model);
    assert.equal(result.json.stats.stages.physical.evaluated, 0);
    assert.equal(result.json.trials.length, 0);
    assert.ok(Number.isInteger(result.json.fieldAudit.checks.examined));
    assert.ok(result.json.fieldAudit.checks.examined >= 0);
    assert.deepEqual(result.json.fieldAudit.parts.map((p) => p.listed), [false, false]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
