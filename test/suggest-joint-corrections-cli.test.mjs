// Phase 38 D：跨组件联合纠错命令的离线、自包含 CLI 回归。
// 只用真实目录 + 本地合成整机 PNG/掩膜；不依赖 out/、不联网、不写回输入。
// 所有用例都是强制的：Phase 38 依赖缺失时如实失败，不跳过、不伪造通过。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { mergeCatalogParts, snapPart, validate, recompute } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { projectVisibleOwners } from '../src/core/repair/visibility.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-joint-corrections/1';
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-joint-cli-'));
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function runCliPiped(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => {
      let json = null;
      try { json = JSON.parse(stdout.trim()); } catch { json = null; }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function syntheticCatalog() {
  const ext = read('catalog/parts-ldraw.json').parts;
  const curated = read('catalog/parts.json').parts;
  return {
    parts: mergeCatalogParts(ext, curated),
    colors: read('catalog/colors.json').colors,
    curated, ext,
  };
}

function strictBaseline(model, catalog, label) {
  const report = validate(model, catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `${label} 必须通过严格装配基线：${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, [], `${label} 不得有严格错误`);
  assert.deepEqual(report.warnings, [], `${label} 不得有严格警告`);
  const replayed = JSON.parse(JSON.stringify(model));
  recompute(replayed, catalog);
  assert.deepEqual(replayed.parts.map((p) => p.at), model.parts.map((p) => p.at), `${label} 不得有重算漂移`);
}

// 真实目录的宽底板 + 两个声明模块：tower=[t1,t2]，tip=[tip]。
// tip 真实扣合在 t2 上，形成 tower→tip 的跨组件依赖；整组平移以产生联合残差。
function buildJointModel(catalog, stud, { locked = false, tipLocked = false, alias = false } = {}) {
  const base = { id: 'base', part: '3007', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const t1Snap = snapPart(base, catalog.parts['3007'], stud,
    { id: 't1', part: '3001', color: 4, rot: 0, up: '+y' }, catalog.parts['3001'], 0);
  const t1 = { ...t1Snap, step: 2, module: 'tower', snap: { on: 'base', stud, receptor: 0 }, ...(locked ? { locked: true } : {}) };
  const t2Snap = snapPart(t1, catalog.parts['3001'], 0,
    { id: 't2', part: '3003', color: 5, rot: 0, up: '+y' }, catalog.parts['3003'], 0);
  const t2 = { ...t2Snap, step: 3, module: 'tower', snap: { on: 't1', stud: 0, receptor: 0 } };
  const tipSnap = snapPart(t2, catalog.parts['3003'], 1,
    { id: 'tip', part: '3024', color: 14, rot: 0, up: '+y' }, catalog.parts['3024'], 0);
  const tip = { ...tipSnap, step: 4, module: 'tip', snap: { on: 't2', stud: 1, receptor: 0 }, ...(tipLocked ? { locked: true } : {}) };
  return {
    format: 'brickbuild', version: '0.2',
    meta: { name: 'suggest-joint-fixture', front: '+z' },
    parts: [base, t1, t2, tip],
    modules: [
      { id: 'tower', label: '塔身', parts: ['t1', 't2'] },
      { id: 'tip', label: '端点', parts: ['tip'] },
    ],
    ...(alias ? { subassemblies: [{ id: 'tower-sub', label: '塔身子组件（别名）', parts: ['t1', 't2'] }] } : {}),
    steps: [{ n: 1, title: '底板' }, { n: 2, title: '塔身下层' }, { n: 3, title: '塔身上层' }, { n: 4, title: '端点' }],
  };
}

async function writeWholeViews(tmp, catalog, model, views, requiredIds, opts = {}) {
  const photos = path.join(tmp, 'photos');
  const masks = path.join(tmp, 'masks');
  fs.mkdirSync(photos, { recursive: true });
  fs.mkdirSync(masks, { recursive: true });
  const w = opts.w ?? 224;
  const h = opts.h ?? 224;
  const manifest = [];
  for (const az of views) {
    const id = opts.idFor ? opts.idFor(az) : `whole_${az}`;
    const raster = projectVisibleOwners(model, catalog, { az, el: 0, w, h, pad: 0.08 });
    for (const partId of requiredIds) assert.ok(raster.ids.includes(partId), `整机剪影必须覆盖 ${partId}`);
    const photoRaw = Buffer.alloc(w * h * 4);
    const maskRaw = Buffer.alloc(w * h * 4);
    const tone = az === 0 ? [188, 45, 44] : [38, 96, 188];
    for (let i = 0; i < raster.mask.length; i += 1) {
      const on = raster.mask[i] === 1;
      const rgb = on ? tone : [244, 244, 244];
      photoRaw[i * 4] = rgb[0]; photoRaw[i * 4 + 1] = rgb[1]; photoRaw[i * 4 + 2] = rgb[2]; photoRaw[i * 4 + 3] = 255;
      const mv = on ? 255 : 0;
      maskRaw[i * 4] = mv; maskRaw[i * 4 + 1] = mv; maskRaw[i * 4 + 2] = mv; maskRaw[i * 4 + 3] = 255;
    }
    const photoBuf = await sharp(photoRaw, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
    const maskBuf = await sharp(maskRaw, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
    fs.writeFileSync(path.join(photos, `${id}.png`), photoBuf);
    fs.writeFileSync(path.join(masks, `${id}.png`), maskBuf);
    manifest.push({
      id, file: `${id}.png`, kind: 'exterior', azimuth: az, elevation: 0, roll: 0,
      width: w, height: h, sha256: sha256Hex(photoBuf),
      foregroundMask: {
        file: path.join(masks, `${id}.png`), photoSha256: sha256Hex(photoBuf),
        sha256: sha256Hex(maskBuf), method: 'synthetic projection', reviewed: true,
      },
    });
  }
  return { photos, masks, manifest };
}

async function makeJointFixture(tmp, {
  locked = false, tipLocked = false, views = [0, 180], idFor = null,
  alias = false, w = 224, h = 224, correctStud = 4, modelStud = 8,
} = {}) {
  const catalog = syntheticCatalog();
  for (const id of ['3007', '3001', '3003', '3024']) assert.ok(catalog.parts[id], `真实目录必须含夹具零件 ${id}`);
  const correct = buildJointModel(catalog, correctStud, { locked, tipLocked, alias });
  const model = buildJointModel(catalog, modelStud, { locked, tipLocked, alias });
  strictBaseline(correct, catalog, '正确联合');
  strictBaseline(model, catalog, '平移联合');
  const { photos, masks, manifest } = await writeWholeViews(tmp, catalog, correct, views,
    ['t1', 't2', 'tip'], { idFor, w, h });
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, model);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    modelFile, photosFile, photos, masks, model, correct, modelBuf: fs.readFileSync(modelFile),
    photoIds: manifest.map((row) => row.id),
    cli: ['suggest-joint-corrections', modelFile, '--photos', photosFile, '--dir', photos, '--mask-dir', masks],
  };
}

function fileList(dir) {
  const out = [];
  const walk = (p) => {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      out.push(path.relative(dir, full));
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out.sort();
}

const TOP_KEYS = [
  'actions', 'applied', 'comparisons', 'decisions', 'errors', 'format', 'groups',
  'identityAccepted', 'limitations', 'modelSha256', 'ok', 'seeds', 'stats',
  'trials', 'views', 'warnings',
].sort();

function assertIssue(row) {
  assert.ok(row && typeof row === 'object', '诊断必须是对象');
  assert.equal(typeof row.code, 'string');
  assert.ok(row.code.length > 0);
  assert.equal(typeof row.msg, 'string');
  assert.ok(row.msg.length > 0);
}

function assertJoined(json) {
  assert.deepEqual(Object.keys(json).sort(), TOP_KEYS);
  assert.equal(json.format, FORMAT);
  assert.equal(json.applied, 0);
  assert.equal(json.identityAccepted, false);
  for (const issue of [...json.errors, ...json.warnings]) assertIssue(issue);

  const groupIds = json.groups.map((g) => g.groupId);
  assert.equal(new Set(groupIds).size, groupIds.length);
  const groupById = new Map(json.groups.map((g) => [g.groupId, g]));
  for (const group of json.groups) {
    assert.ok(Array.isArray(group.memberIds) && group.memberIds.length >= 1);
    assert.deepEqual(group.memberIds, [...new Set(group.memberIds)].sort());
    assert.ok(Array.isArray(group.seedMemberIds));
    assert.deepEqual(group.seedMemberIds, [...new Set(group.seedMemberIds)].sort());
    assert.ok(Array.isArray(group.seedGroupIds) && group.seedGroupIds.includes(group.groupId));
    assert.equal(new Set(group.seedGroupIds).size, group.seedGroupIds.length, '合并种子编号不得重复');
    assert.ok(Array.isArray(group.componentIds));
    assert.ok(Array.isArray(group.addedMemberIds));
    assert.deepEqual(group.addedMemberIds, [...new Set(group.addedMemberIds)].sort());
    assert.ok(Array.isArray(group.steps));
    assert.ok(Array.isArray(group.blockers));
    for (const step of group.steps) {
      assert.equal(typeof step.kind, 'string');
      assert.equal(typeof step.partId, 'string');
      assert.ok(group.memberIds.includes(step.partId), '追溯步骤只能指向真实成员');
    }
  }

  const seedIds = json.seeds.map((s) => s.groupId);
  assert.equal(new Set(seedIds).size, seedIds.length);
  const seedById = new Map(json.seeds.map((s) => [s.groupId, s]));
  for (const seed of json.seeds) {
    assert.equal(typeof seed.groupId, 'string');
    assert.equal(typeof seed.source, 'string');
    assert.ok(Array.isArray(seed.memberIds));
    assert.deepEqual(seed.memberIds, [...new Set(seed.memberIds)].sort());
    assert.deepEqual(seed.addedMemberIds, [...new Set(seed.addedMemberIds)].sort());
    for (const id of seed.addedMemberIds) {
      assert.ok(!seed.memberIds.includes(id), '新增成员不得与原始种子成员重叠');
      assert.ok(groupById.get(seed.closureGroupId)?.memberIds.includes(id), '新增成员必须存在于其闭合组');
    }
    assert.ok(Array.isArray(seed.aliases));
    assert.ok(seed.baselineCode === null || typeof seed.baselineCode === 'string');
    assert.ok(seed.closureGroupId === null || typeof seed.closureGroupId === 'string');
    if (seed.closureGroupId !== null) {
      const group = groupById.get(seed.closureGroupId);
      assert.ok(group, '闭合引用必须指向真实联合');
      for (const id of seed.memberIds) assert.ok(group.memberIds.includes(id), '闭合组必须包含种子的全部原始成员');
      for (const id of seed.addedMemberIds) assert.ok(group.memberIds.includes(id), '闭合组必须包含种子的全部新增成员');
    }
    assert.equal(typeof seed.expanded, 'boolean');
    assert.equal(seed.expanded, seed.addedMemberIds.length > 0, 'expanded 必须与新增成员一致');
    assert.ok(Array.isArray(seed.blockers));
    for (const blocker of seed.blockers) assertIssue(blocker);
  }
  // 每个联合必须是其所有合并种子的完整并集；不得重复或重叠添加。
  for (const group of json.groups) {
    const union = new Set();
    let contributors = 0;
    for (const id of group.seedGroupIds) {
      const seed = seedById.get(id) ?? json.seeds.find((s) => s.aliases.includes(id));
      if (seed) {
        contributors += 1;
        for (const member of [...seed.memberIds, ...seed.addedMemberIds]) union.add(member);
      }
    }
    if (contributors === 0) for (const member of group.seedMemberIds) union.add(member);
    for (const member of group.addedMemberIds) union.add(member);
    for (const member of union) assert.ok(group.memberIds.includes(member), '合并种子成员不得丢失');
    for (const member of group.memberIds) assert.ok(union.has(member), '联合成员必须来自种子与新增成员的完整并集');
  }
  assert.equal(json.stats.seeds.reported, json.seeds.length);
  assert.equal(json.stats.seeds.expanded, json.seeds.filter((s) => s.expanded).length);
  assert.ok(json.stats.seeds.byBaselineCode && typeof json.stats.seeds.byBaselineCode === 'object');
  assert.ok(Number.isInteger(json.stats.groups.uniqueUnions));

  const trialIds = json.trials.map((t) => t.trialId);
  assert.equal(new Set(trialIds).size, trialIds.length);
  for (const trial of json.trials) {
    assert.ok(groupIds.includes(trial.groupId));
    assert.deepEqual(trial.memberIds, [...new Set(trial.memberIds)].sort());
    assert.equal(trial.changes.length, trial.memberIds.length);
    assert.deepEqual(trial.changes.map((c) => c.partId).sort(), [...trial.memberIds].sort());
    assert.equal(trial.identityAccepted, false);
    if (trial.status === 'feasible') {
      assert.ok(Array.isArray(trial.boundaryPairs), '可行联合试换必须含 boundaryPairs');
      for (const pair of trial.boundaryPairs) {
        assert.ok(trial.memberIds.includes(pair.memberId));
        assert.ok(!trial.memberIds.includes(pair.outsideId));
        assert.ok(Array.isArray(pair.before) && Array.isArray(pair.after));
        assert.ok(pair.before.length > 0, '边界必须至少保留一组原始扣合');
        assert.ok(pair.after.length >= pair.before.length, '不得丢失边界扣合（允许 A 增加额外咬合）');
        for (const end of [...pair.before, ...pair.after]) {
          assert.ok(Number.isInteger(end.stud) && end.stud >= 0);
          assert.ok(Number.isInteger(end.receptor) && end.receptor >= 0);
        }
      }
    }
  }
  const feasible = new Set(json.trials.filter((t) => t.status === 'feasible').map((t) => t.trialId));
  assert.deepEqual(json.comparisons.map((c) => c.trialId).sort(), [...feasible].sort());
  assert.deepEqual(json.decisions.map((d) => d.groupId).sort(), [...groupIds].sort());
  for (const decision of json.decisions) {
    assert.equal(decision.identityAccepted, false);
    if (decision.status === 'review-candidate') assert.ok(feasible.has(decision.trialId));
  }
  const reported = new Set(groupIds);
  for (const action of json.actions) {
    assert.ok(reported.has(action.groupId), '动作必须引用已报告的组');
    assert.equal(typeof action.code, 'string');
    assert.ok(action.code.length > 0, '动作必须有结构化编号');
    assert.equal(typeof action.msg, 'string');
    assert.ok(action.msg.trim().length > 0, '动作必须有完整中文说明');
    assert.ok(!/\.\.\.$|…$/.test(action.msg), '动作说明不得被截断');
    assert.ok(action.msg.length <= 2048, '动作说明必须完整序列化且有界');
    if (action.photoIds !== undefined) {
      assert.ok(Array.isArray(action.photoIds));
      for (const id of action.photoIds) {
        assert.equal(typeof id, 'string');
        assert.ok(id.length > 0);
      }
    }
    if (action.trialId !== undefined) assert.ok(feasible.has(action.trialId), '动作只能引用可行试换');
  }
  assert.ok(Number.isInteger(json.stats.stages.physical.evaluated));
  assert.ok(json.stats.stages.physical.evaluated >= 0);
  assert.ok(json.stats.stages.physical.evaluated <= json.stats.trialBudget);
  assert.ok(json.stats.stages.physical.evaluated >= feasible.size);
}

function assertNoPathsOrBuffers(stdout, tmp) {
  assert.ok(!stdout.includes(tmp), '报告不得包含临时目录绝对路径');
  assert.ok(!stdout.includes(tmp.replace(/\\/g, '/')), '报告不得包含转换后的临时路径');
  for (const marker of ['"buffer"', '"rgba"', '"owners"', '"mask"', '"file"', '"path"', '"raw"']) {
    assert.ok(!stdout.includes(marker), `报告不得含 ${marker}`);
  }
}

// ---------- 不依赖 Phase 38 并行模块的独立测试 ----------

test('联合纠错命令：帮助、未知参数、缺值与预算边界', () => {
  const root = runCli(['--help']);
  assert.equal(root.status, 0);
  assert.match(root.stdout, /suggest-joint-corrections/);
  const help = runCli(['suggest-joint-corrections', '--help', '--pretty']);
  assert.equal(help.status, 0);
  assert.equal(help.json?.ok, true);
  assert.equal(help.json?.output?.format, FORMAT);
  assert.equal(help.json?.docs, 'docs/suggest-joint-corrections.md');
  assert.match(help.json?.usage, /--group-id/);
  assert.match(help.json?.args?.['--max-trials'], /0\.\.100/);
  assert.ok(help.json.seeds, '帮助骨架必须含 seeds 字段');
  assert.ok(help.json.limitations.every((s) => !/worker|模块 [A-D]|Phase3\d/.test(s)));

  const cases = [
    ['suggest-joint-corrections'],
    ['suggest-joint-corrections', 'x.json'],
    ['suggest-joint-corrections', 'x.json', '--photos', 'p.json'],
    ['suggest-joint-corrections', 'x.json', '--photos', 'p.json', '--dir'],
    ['suggest-joint-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--mask-dir'],
    ['suggest-joint-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--observations'],
    ['suggest-joint-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--regions'],
    ['suggest-joint-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--group-id'],
    ['suggest-joint-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', 'abc'],
    ['suggest-joint-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', '1.5'],
    ['suggest-joint-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', '-1'],
    ['suggest-joint-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', '101'],
    ['suggest-joint-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--unknown-flag'],
  ];
  for (const args of cases) {
    const res = runCli(args);
    assert.equal(res.status, 2, args.join(' '));
    assert.equal(res.json?.ok, false);
  }
});

test('既有 Phase37 命令帮助与坏参数保持不变', () => {
  for (const cmd of ['review-parts', 'localize-parts', 'suggest-corrections', 'suggest-group-corrections']) {
    const help = runCli([cmd, '--help', '--pretty']);
    assert.equal(help.status, 0, cmd);
    assert.equal(help.json?.ok, true, cmd);
    assert.equal(help.json?.command, cmd);
  }
  const bad = runCli(['suggest-group-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', '101']);
  assert.equal(bad.status, 2);
  assert.equal(bad.json?.ok, false);
});

test('API 选项校验：拒绝调用方注入、坏预算、坏编号，不读文件不触发阶段', async () => {
  const { suggestJointCorrections } = await import('../src/core/repair/suggest-joint-corrections.js');
  const catalog = syntheticCatalog();
  const photoSet = { photos: [] };
  const sha = 'a'.repeat(64);
  const cases = [
    [{ dir: 'x', modelSha256: 'not-a-hash', maxTrials: 24 }, /sha/i],
    [{ dir: 'x', modelSha256: sha, maxTrials: 101 }, /max-trials/],
    [{ dir: 'x', modelSha256: sha, groupId: '' }, /group-id/],
    [{ dir: 'x', modelSha256: sha, maxTrials: 24, plan: { ok: true } }, /injected/],
    [{ dir: 'x', modelSha256: sha, maxTrials: 24, trials: [] }, /injected/],
    [{ dir: 'x', modelSha256: sha, maxTrials: 24, contexts: [] }, /injected/],
  ];
  for (const [opts, pattern] of cases) {
    const res = await suggestJointCorrections({ parts: [] }, photoSet, catalog, opts);
    assert.equal(res.ok, false);
    assert.equal(res.format, FORMAT);
    assert.ok(res.errors.some((e) => pattern.test(e.code)), JSON.stringify(res.errors));
    assert.deepEqual(res.seeds, []);
    assert.deepEqual(res.groups, []);
    assert.equal(res.applied, 0);
    assert.equal(res.identityAccepted, false);
  }
});

test('输入路径/哈希不合格时退出 1，不触发联合阶段，不写回输入', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeJointFixture(tmp);
    const moved = path.join(tmp, 'moved.photos.json');
    fs.renameSync(fx.photosFile, moved);
    const missing = await runCliPiped(fx.cli);
    assert.equal(missing.status, 1);
    assert.equal(missing.json?.ok, false);
    assert.equal(missing.json?.format, FORMAT);
    fs.renameSync(moved, fx.photosFile);

    const invalidDir = await runCliPiped([...fx.cli, '--dir', path.join(tmp, 'no-such-dir')]);
    assert.equal(invalidDir.status, 1);
    assert.equal(invalidDir.json?.ok, false);

    const photoFile = path.join(fx.photos, 'whole_0.png');
    const original = fs.readFileSync(photoFile);
    fs.writeFileSync(photoFile, Buffer.concat([original, Buffer.from([0])]));
    const changed = await runCliPiped(fx.cli);
    assert.equal(changed.status, 1);
    assert.equal(changed.json?.ok, false);
    fs.writeFileSync(photoFile, original);
    assert.deepEqual(fs.readFileSync(fx.modelFile), fx.modelBuf);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('阶段装载失败路径：不存在的导入与缺失导出都确定性失败，不改文件不依赖全局导入', async () => {
  const { loadModules } = await import('../src/core/repair/suggest-corrections.js');
  const errors = [];
  const seen = new Set();
  const missingImport = await loadModules([
    ['joint-plan', './phase38-deliberately-nonexistent-module.js', 'planJointCorrections'],
  ], errors, seen);
  assert.equal(missingImport, null);
  assert.ok(errors.some((e) => e.code === 'module-unavailable'), JSON.stringify(errors));

  const missingExportErrors = [];
  const missingExportSeen = new Set();
  const missingExport = await loadModules([
    ['rank', './group-plan.js', 'phase38DeliberatelyMissingExport'],
  ], missingExportErrors, missingExportSeen);
  assert.equal(missingExport, null);
  assert.ok(missingExportErrors.some((e) => e.code === 'module-missing-export'), JSON.stringify(missingExportErrors));
});

// ---------- 强制完整集成测试（依赖缺失时如实失败，不跳过） ----------

test('完整联合管道：非零实际试换、种子/闭包/边界引用完整、无写盘与路径泄漏', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeJointFixture(tmp);
    const beforeFiles = fileList(tmp);
    const piped = await runCliPiped(fx.cli);
    assert.ok(piped.json, piped.stdout || piped.stderr);
    assert.equal(piped.status, 0, piped.stdout || piped.stderr);
    assert.equal(piped.json.ok, true, JSON.stringify(piped.json.errors));
    assert.equal(piped.json.modelSha256, sha256Hex(fx.modelBuf));
    assert.equal(piped.stdout.split('\n').filter(Boolean).length, 1, '默认必须输出紧凑单行 JSON');
    assertJoined(piped.json);
    assertNoPathsOrBuffers(piped.stdout, tmp);
    assert.ok(piped.json.seeds.some((s) => s.groupId === 'module:tower'), '真实自然种子必须出现在报告里');
    assert.ok(piped.json.views.some((v) => v.status === 'registered'));
    assert.ok(piped.json.stats.stages.physical.evaluated > 0, '自动模式必须展示非零实际试换');
    assert.ok(piped.json.comparisons.length > 0, '自动模式必须产生非空可行比对');
    assert.deepEqual(fs.readFileSync(fx.modelFile), fx.modelBuf);
    assert.deepEqual(fileList(tmp), beforeFiles, '命令不得持久化中间报告或写回输入');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('显式自然种子、真实别名选择与未知编号', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeJointFixture(tmp, { alias: true });
    const explicit = await runCliPiped([...fx.cli, '--group-id', 'module:tower']);
    assert.equal(explicit.status, 0, explicit.stdout || explicit.stderr);
    assert.equal(explicit.json?.ok, true, JSON.stringify(explicit.json?.errors));
    assertJoined(explicit.json);
    assert.ok(explicit.json.seeds.some((s) => s.groupId === 'module:tower'));

    // 子声明 subassembly:tower-sub 与 module:tower 成员集合相同，是本次模型中的真实别名。
    const alias = await runCliPiped([...fx.cli, '--group-id', 'subassembly:tower-sub']);
    assert.equal(alias.status, 0, alias.stdout || alias.stderr);
    assert.equal(alias.json?.ok, true, JSON.stringify(alias.json?.errors));
    assertJoined(alias.json);
    const aliasSeed = alias.json.seeds.find((s) => s.groupId === 'subassembly:tower-sub');
    assert.ok(aliasSeed, '真实别名必须可作为显式种子被选中，且编号保持原样不被规范编号替换');
    assert.ok(aliasSeed.aliases.some((id) => id === 'module:tower'), '别名必须保留其规范种子编号');

    const unknown = await runCliPiped([...fx.cli, '--group-id', 'module:does-not-exist']);
    assert.equal(unknown.status, 1);
    assert.equal(unknown.json?.ok, false);
    assert.ok(unknown.json.errors.some((e) => /group-id/.test(e.code)),
      `未知种子必须给出可操作错误：${JSON.stringify(unknown.json.errors)}`);
    assert.equal(unknown.json.seeds.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('零预算与锁定依赖不产生试换、不给出候选', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeJointFixture(tmp);
    const zero = await runCliPiped([...fx.cli, '--max-trials', '0']);
    assert.equal(zero.status, 0, zero.stdout || zero.stderr);
    assert.equal(zero.json?.ok, true);
    assert.equal(zero.json.stats.trialBudget, 0);
    assert.equal(zero.json.stats.stages.physical.evaluated, 0);
    assert.equal(zero.json.trials.length, 0);
    assert.equal(zero.json.comparisons.length, 0);
    assert.ok(zero.json.decisions.every((d) => d.status !== 'review-candidate'));
    assert.ok(zero.json.actions.every((a) => a.code !== 'apply-correction'));
    assertJoined(zero.json);

    const lockedFx = await makeJointFixture(path.join(tmp, 'locked'), { tipLocked: true });
    const locked = await runCliPiped([...lockedFx.cli, '--group-id', 'module:tower']);
    assert.equal(locked.status, 0, locked.stdout || locked.stderr);
    assert.equal(locked.json?.ok, true, JSON.stringify(locked.json?.errors));
    assertJoined(locked.json);
    assert.equal(locked.json.trials.length, 0, '受锁定依赖阻断的联合不得试换');
    assert.equal(locked.json.comparisons.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('长照片编号在真实歧义补拍动作中完整保留', async () => {
  const tmp = mkTmp();
  try {
    const longId = (az) => `P${'P'.repeat(60)}${az}`;
    // 与 Phase37 相同的可复现歧义：模型在 stud 2，原图来自 stud 4；宽幅视角无法唯一确定平移。
    // tip 仍真实扣合在塔顶，使 module:tower 必须以跨组件联合方式参与。
    const fx = await makeJointFixture(tmp, {
      idFor: longId, w: 224, h: 112, correctStud: 4, modelStud: 2,
    });
    const piped = await runCliPiped([...fx.cli, '--group-id', 'module:tower']);
    assert.equal(piped.status, 0, piped.stdout || piped.stderr);
    assert.equal(piped.json?.ok, true, JSON.stringify(piped.json?.errors));
    assertJoined(piped.json);
    const action = piped.json.actions.find((a) => a.code === 'group-correction-camera-ambiguity-retake');
    assert.ok(action, `必须产生真实的相机歧义补拍动作：${JSON.stringify(piped.json.decisions)} ${JSON.stringify(piped.json.actions)}`);
    assert.equal(piped.json.decisions.find((d) => d.groupId === 'module:tower')?.status, 'insufficient');
    assert.ok(Array.isArray(action.photoIds) && action.photoIds.length > 0, '动作必须包含完整照片编号');
    assert.deepEqual([...action.photoIds].sort(), [...fx.photoIds].sort());
    assert.ok(action.msg.length > 160, '长说明不得被误判为非法 ID 或截断');
    for (const id of fx.photoIds) {
      assert.ok(action.photoIds.includes(id), `动作必须引用完整照片编号 ${id}`);
      assert.ok(action.msg.includes(id), `说明必须完整保留长照片编号 ${id}`);
    }
    assertNoPathsOrBuffers(piped.stdout, tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
