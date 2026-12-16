// Phase37 D：整机零件组纠错命令的离线、自包含 CLI 回归。
// 只用真实目录 + 本地合成整机 PNG/掩膜；不依赖 out/、不联网、不写回输入。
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
const FORMAT = 'brickkit-group-corrections/1';
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-group-cli-'));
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

// 真实目录的宽底板 + 两个带 module 标记且有内部扣合的顶层零件。
// 用 snapPart 生成真实合法坐标：正确塔身在底板凸点 #4，故意整体平移两格到合法凸点 #8。
// 照片由“正确塔身”模型投影，待检查模型是平移后的版本，因此自动模式能看到真实整组残差。
function buildTowerModel(catalog, stud, locked = false) {
  const base = { id: 'base', part: '3007', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const t1Snap = snapPart(base, catalog.parts['3007'], stud,
    { id: 't1', part: '3001', color: 4, rot: 0, up: '+y' }, catalog.parts['3001'], 0);
  const t1 = { ...t1Snap, step: 2, module: 'tower', snap: { on: 'base', stud, receptor: 0 }, ...(locked ? { locked: true } : {}) };
  const t2Snap = snapPart(t1, catalog.parts['3001'], 0,
    { id: 't2', part: '3003', color: 5, rot: 90, up: '+y' }, catalog.parts['3003'], 0);
  const t2 = { ...t2Snap, step: 3, module: 'tower', snap: { on: 't1', stud: 0, receptor: 0 } };
  return {
    format: 'brickbuild', version: '0.2',
    meta: { name: 'suggest-group-fixture', front: '+z' },
    parts: [base, t1, t2],
    modules: [{ id: 'tower', label: '塔身', parts: ['t1', 't2'] }],
    steps: [{ n: 1, title: '底板' }, { n: 2, title: '塔身下层' }, { n: 3, title: '塔身上层' }],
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

async function makeGroupFixture(tmp, { locked = false, views = [0, 180] } = {}) {
  const catalog = syntheticCatalog();
  assert.ok(catalog.parts['3007'] && catalog.parts['3001'] && catalog.parts['3003'], '真实目录必须含夹具零件');
  const correct = buildTowerModel(catalog, 4, locked);
  const model = buildTowerModel(catalog, 8, locked);
  assert.deepEqual(correct.parts[1].at, [2, 3, 0]);
  assert.deepEqual(correct.parts[2].at, [2, 6, -1]);
  assert.deepEqual(model.parts[1].at, [4, 3, 0]);
  assert.deepEqual(model.parts[2].at, [4, 6, -1]);
  strictBaseline(correct, catalog, '正确塔身');
  strictBaseline(model, catalog, '平移塔身');
  // 回放验证：把正确塔身的完整几何姿态铺回平移实例后，实例与正确模型逐字段一致。
  for (const id of ['t1', 't2']) {
    const before = model.parts.find((p) => p.id === id);
    const target = correct.parts.find((p) => p.id === id);
    const replay = { ...before };
    for (const key of ['part', 'at', 'rot', 'up', 'snot', 'snap']) {
      if (key in target) replay[key] = target[key];
      else delete replay[key];
    }
    assert.deepEqual(replay, target, `${id} 必须能用姿态覆盖精确回放`);
  }
  const { photos, masks, manifest } = await writeWholeViews(tmp, catalog, correct, views, ['t1', 't2']);
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, model);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    modelFile, photosFile, photos, masks, model, correct, modelBuf: fs.readFileSync(modelFile),
    cli: ['suggest-group-corrections', modelFile, '--photos', photosFile, '--dir', photos, '--mask-dir', masks],
  };
}

// 隐式内部扣合：tip 的 before.snap={on:'slope'} 不写索引，真实索引在非零凸点 #1。
function buildImplicitTower(catalog, stud) {
  const base = { id: 'base', part: '3007', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const midSnap = snapPart(base, catalog.parts['3007'], stud,
    { id: 'mid', part: '3022', color: 72, rot: 0, up: '+y' }, catalog.parts['3022'], 0);
  const mid = { ...midSnap, step: 2, module: 'turret', snap: { on: 'base', stud, receptor: 0, rot: 0, up: '+y' } };
  const slopeSnap = snapPart(mid, catalog.parts['3022'], 0,
    { id: 'slope', part: '3039', color: 4, rot: 0, up: '+y' }, catalog.parts['3039'], 0);
  const slope = { ...slopeSnap, step: 2, module: 'turret', snap: { on: 'mid', stud: 0, receptor: 0, rot: 0, up: '+y' } };
  const tipSnap = snapPart(slope, catalog.parts['3039'], 1,
    { id: 'tip', part: '3024', color: 14, rot: 0, up: '+y' }, catalog.parts['3024'], 0);
  const tip = { ...tipSnap, step: 3, module: 'turret', snap: { on: 'slope' } };
  return {
    format: 'brickbuild', version: '0.2', meta: { name: 'suggest-group-implicit-fixture', front: '+z' },
    parts: [base, mid, slope, tip],
    modules: [{ id: 'turret', label: '炮塔', parts: ['mid', 'slope', 'tip'] }],
    steps: [{ n: 1, title: '底板' }, { n: 2, title: '炮塔' }, { n: 3, title: '端点' }],
  };
}

async function makeImplicitFixture(tmp) {
  const catalog = syntheticCatalog();
  assert.ok(catalog.parts['3022'] && catalog.parts['3039'] && catalog.parts['3024'], '真实目录必须含隐式扣合夹具零件');
  const correct = buildImplicitTower(catalog, 4);
  const model = buildImplicitTower(catalog, 6);
  for (const [label, candidate] of [['正确炮塔', correct], ['平移炮塔', model]]) {
    const report = validate(candidate, catalog, STRICT_OPTS);
    assert.equal(report.ok, true, `${label} 必须通过严格装配基线`);
    assert.deepEqual(report.errors, [], `${label} 不得有严格错误`);
    assert.deepEqual(report.warnings, [], `${label} 不得有严格警告`);
  }
  const { photos, masks, manifest } = await writeWholeViews(tmp, catalog, correct, [0, 180], ['mid', 'slope', 'tip']);
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, model);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    modelFile, photosFile, photos, masks, model,
    cli: ['suggest-group-corrections', modelFile, '--photos', photosFile, '--dir', photos, '--mask-dir', masks],
  };
}

// 相机与整组移动歧义：原图来自整体平移后的真实几何，模型与字节哈希不变。
// 长照片编号会进入中文补拍指引；说明必须完整保留，不能因 ID 长度被误判为非法。
function buildAmbiguityTowers(catalog) {
  const mk = (stud) => {
    const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1, status: 'confirmed' };
    const midSnap = snapPart(base, catalog.parts['3007'], stud,
      { id: 'mid', part: '3004', color: 4, rot: 0, up: '+y' }, catalog.parts['3004'], 0);
    const mid = { ...midSnap, step: 2, module: 'tower', status: 'inferred', snap: { on: 'base', stud, receptor: 0 } };
    const topSnap = snapPart(mid, catalog.parts['3004'], 1,
      { id: 'top', part: '3024', color: 4, rot: 0, up: '+y' }, catalog.parts['3024'], 0);
    const top = { ...topSnap, step: 3, module: 'tower', status: 'inferred', snap: { on: 'mid', stud: 1, receptor: 0 } };
    return {
      format: 'brickbuild', version: '0.2', meta: { name: 'suggest-group-ambiguity-fixture', front: '+z' },
      parts: [base, mid, top],
      modules: [{ id: 'tower', label: 'tower', parts: ['mid', 'top'] }],
      steps: [{ n: 1, title: '底板' }, { n: 2, title: '塔身' }, { n: 3, title: '端点' }],
    };
  };
  return { baseline: mk(2), photoModel: mk(4) };
}

async function makeAmbiguityFixture(tmp) {
  const catalog = syntheticCatalog();
  assert.ok(catalog.parts['3007'] && catalog.parts['3004'] && catalog.parts['3024'], '真实目录必须含歧义夹具零件');
  const { baseline, photoModel } = buildAmbiguityTowers(catalog);
  strictBaseline(baseline, catalog, '歧义基线');
  strictBaseline(photoModel, catalog, '歧义原图模型');
  const longId = (az) => `P${'P'.repeat(60)}${az}`;
  const { photos, masks, manifest } = await writeWholeViews(tmp, catalog, photoModel, [0, 180], ['mid', 'top'], {
    w: 224, h: 112, idFor: longId,
  });
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, baseline);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    modelFile, photosFile, photos, masks, model: baseline, photoIds: manifest.map((row) => row.id),
    cli: ['suggest-group-corrections', modelFile, '--photos', photosFile, '--dir', photos, '--mask-dir', masks],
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
  'identityAccepted', 'limitations', 'modelSha256', 'ok', 'stats', 'trials', 'views', 'warnings',
].sort();

function assertJoined(json) {
  assert.deepEqual(Object.keys(json).sort(), TOP_KEYS);
  assert.equal(json.format, FORMAT);
  assert.equal(json.applied, 0);
  assert.equal(json.identityAccepted, false);
  const groupIds = json.groups.map((g) => g.groupId);
  assert.equal(new Set(groupIds).size, groupIds.length);
  for (const group of json.groups) {
    assert.ok(Array.isArray(group.memberIds) && group.memberIds.length >= 2);
    assert.deepEqual(group.memberIds, [...new Set(group.memberIds)].sort());
  }
  const trialIds = json.trials.map((t) => t.trialId);
  assert.equal(new Set(trialIds).size, trialIds.length);
  for (const trial of json.trials) {
    assert.ok(groupIds.includes(trial.groupId));
    assert.deepEqual(trial.memberIds, [...new Set(trial.memberIds)].sort());
    assert.equal(trial.changes.length, trial.memberIds.length);
    assert.deepEqual(trial.changes.map((c) => c.partId).sort(), [...trial.memberIds].sort());
    assert.equal(trial.identityAccepted, false);
  }
  const feasible = new Set(json.trials.filter((t) => t.status === 'feasible').map((t) => t.trialId));
  assert.deepEqual(json.comparisons.map((c) => c.trialId).sort(), [...feasible].sort());
  assert.deepEqual(json.decisions.map((d) => d.groupId).sort(), [...groupIds].sort());
  for (const decision of json.decisions) {
    assert.equal(decision.identityAccepted, false);
    if (decision.status === 'review-candidate') assert.ok(feasible.has(decision.trialId));
  }
  const reported = new Set(groupIds);
  for (const action of json.actions) assert.ok(reported.has(action.groupId));
  assert.ok(Number.isInteger(json.stats.stages.physical.evaluated));
  assert.ok(json.stats.stages.physical.evaluated >= 0);
  assert.ok(json.stats.stages.physical.evaluated <= json.stats.trialBudget);
  assert.ok(json.stats.stages.physical.evaluated >= json.trials.filter((t) => t.status === 'feasible').length);
}

function assertNoPathsOrBuffers(stdout, tmp) {
  assert.ok(!stdout.includes(tmp), '报告不得包含临时目录绝对路径');
  assert.ok(!stdout.includes(tmp.replace(/\\/g, '/')), '报告不得包含转换后的临时路径');
  for (const marker of ['"buffer"', '"rgba"', '"owners"', '"mask"', '"file"', '"path"', '"raw"']) {
    assert.ok(!stdout.includes(marker), `报告不得含 ${marker}`);
  }
}

test('组纠错命令：帮助、未知参数、缺值与预算边界', () => {
  const root = runCli(['--help']);
  assert.equal(root.status, 0);
  assert.match(root.stdout, /suggest-group-corrections/);
  const help = runCli(['suggest-group-corrections', '--help', '--pretty']);
  assert.equal(help.status, 0);
  assert.equal(help.json?.ok, true);
  assert.equal(help.json?.output?.format, FORMAT);
  assert.equal(help.json?.docs, 'docs/suggest-group-corrections.md');
  assert.match(help.json?.usage, /--group-id/);
  assert.match(help.json?.args?.['--max-trials'], /0\.\.100/);
  assert.ok(help.json.limitations.every((s) => !/worker|模块 [A-D]|Phase3\d/.test(s)));

  const cases = [
    ['suggest-group-corrections'],
    ['suggest-group-corrections', 'x.json'],
    ['suggest-group-corrections', 'x.json', '--photos', 'p.json'],
    ['suggest-group-corrections', 'x.json', '--photos', 'p.json', '--dir'],
    ['suggest-group-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--mask-dir'],
    ['suggest-group-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--observations'],
    ['suggest-group-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--regions'],
    ['suggest-group-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--group-id'],
    ['suggest-group-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', 'abc'],
    ['suggest-group-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', '1.5'],
    ['suggest-group-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', '-1'],
    ['suggest-group-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', '101'],
    ['suggest-group-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--unknown-flag'],
  ];
  for (const args of cases) {
    const res = runCli(args);
    assert.equal(res.status, 2, args.join(' '));
    assert.equal(res.json?.ok, false);
  }
});

test('既有复核/定位/单件纠错命令的帮助与坏参数保持不变', () => {
  for (const cmd of ['review-parts', 'localize-parts', 'suggest-corrections']) {
    const help = runCli([cmd, '--help', '--pretty']);
    assert.equal(help.status, 0, cmd);
    assert.equal(help.json?.ok, true, cmd);
    assert.equal(help.json?.command, cmd);
  }
  const bad = runCli(['suggest-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', '101']);
  assert.equal(bad.status, 2);
  assert.equal(bad.json?.ok, false);
  const unknown = runCli(['review-parts', 'x.json', '--nonsense']);
  assert.equal(unknown.status, 2);
});

test('API 选项校验：不读文件、不触发任何阶段即可失败关闭', async () => {
  const { suggestGroupCorrections } = await import('../src/core/repair/suggest-group-corrections.js');
  const catalog = syntheticCatalog();
  const photoSet = { photos: [] };
  const badModelSha = await suggestGroupCorrections({ parts: [] }, photoSet, catalog, {
    dir: 'x', modelSha256: 'not-a-hash', maxTrials: 24,
  });
  assert.equal(badModelSha.ok, false);
  assert.ok(badModelSha.errors.some((e) => /sha/i.test(e.code)));
  const badBudget = await suggestGroupCorrections({ parts: [] }, photoSet, catalog, {
    dir: 'x', modelSha256: 'a'.repeat(64), maxTrials: 101,
  });
  assert.equal(badBudget.ok, false);
  assert.ok(badBudget.errors.some((e) => /max-trials/.test(e.code)));
  const badGroup = await suggestGroupCorrections({ parts: [] }, photoSet, catalog, {
    dir: 'x', modelSha256: 'a'.repeat(64), groupId: '',
  });
  assert.equal(badGroup.ok, false);
  assert.ok(badGroup.errors.some((e) => /group-id/.test(e.code)));
});

test('自动与显式组模式走完整管道：非零实际试换、完整管道 JSON、无写盘与路径泄漏', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeGroupFixture(tmp);
    const beforeFiles = fileList(tmp);
    const piped = await runCliPiped(fx.cli);
    assert.ok(piped.json, piped.stdout || piped.stderr);
    assert.equal(piped.status, 0, piped.stdout || piped.stderr);
    assert.equal(piped.json.ok, true);
    assert.equal(piped.json.modelSha256, sha256Hex(fx.modelBuf));
    assert.equal(piped.stdout.split('\n').filter(Boolean).length, 1, '默认必须输出紧凑单行 JSON');
    assertJoined(piped.json);
    assertNoPathsOrBuffers(piped.stdout, tmp);
    assert.ok(piped.json.groups.some((g) => g.groupId === 'module:tower'), '真实模块必须被发现');
    assert.ok(piped.json.views.some((v) => v.status === 'registered'));
    assert.ok(piped.json.stats.stages.physical.evaluated > 0, '自动模式必须展示非零实际试换');
    assert.ok(piped.json.comparisons.length > 0, '自动模式必须产生非空可行比对');
    assert.deepEqual(fs.readFileSync(fx.modelFile), fx.modelBuf);
    assert.deepEqual(fileList(tmp), beforeFiles, '命令不得持久化中间报告或写回输入');

    const explicit = await runCliPiped([...fx.cli, '--group-id', 'module:tower']);
    assert.equal(explicit.status, 0, explicit.stdout || explicit.stderr);
    assert.equal(explicit.json?.ok, true);
    assert.deepEqual(explicit.json.groups.map((g) => g.groupId), ['module:tower']);
    assert.equal(explicit.json.decisions.length, 1);
    assert.ok(explicit.json.stats.stages.physical.evaluated > 0, '显式模式也必须展示非零实际试换');
    assert.ok(explicit.json.comparisons.length > 0, '显式模式也必须产生完整比对');
    assertJoined(explicit.json);
    assertNoPathsOrBuffers(explicit.stdout, tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('未知组编号、零预算与显式锁定都如实处理', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeGroupFixture(tmp);
    const unknown = await runCliPiped([...fx.cli, '--group-id', 'module:does-not-exist']);
    assert.equal(unknown.status, 1);
    assert.equal(unknown.json?.ok, false);
    assert.ok(unknown.json.errors.some((row) => /group-id/.test(row.code)), `未知组必须给出可操作错误：${JSON.stringify(unknown.json.errors)}`);
    assert.equal(unknown.json.groups.length, 0);

    const zero = await runCliPiped([...fx.cli, '--max-trials', '0']);
    assert.equal(zero.status, 0, zero.stdout || zero.stderr);
    assert.equal(zero.json?.ok, true);
    assert.equal(zero.json.stats.trialBudget, 0);
    assert.equal(zero.json.stats.stages.physical.evaluated, 0);
    assert.equal(zero.json.trials.length, 0);
    assert.equal(zero.json.comparisons.length, 0);
    assert.ok(zero.json.decisions.every((d) => d.status !== 'review-candidate'));
    assert.ok(zero.json.actions.every((a) => a.code !== 'apply-correction'));

    fs.rmSync(tmp, { recursive: true, force: true });
    const lockedTmp = mkTmp();
    const lockedFx = await makeGroupFixture(lockedTmp, { locked: true });
    try {
      const locked = await runCliPiped([...lockedFx.cli, '--group-id', 'module:tower']);
      assert.equal(locked.status, 0, locked.stdout || locked.stderr);
      assert.equal(locked.json?.ok, true);
      assert.equal(locked.json.groups?.[0]?.locked, true);
      assert.equal(locked.json.trials.length, 0);
      assert.equal(locked.json.comparisons.length, 0);
      assert.equal(locked.json.decisions?.[0]?.status, 'locked');
      assert.equal(locked.json.decisions?.[0]?.trialId, null);
      assertJoined(locked.json);
    } finally {
      fs.rmSync(lockedTmp, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('照片、掩膜哈希或路径不合格时退出 1，不写回输入', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeGroupFixture(tmp);
    const moved = path.join(tmp, 'moved.photos.json');
    fs.renameSync(fx.photosFile, moved);
    const missing = await runCliPiped(fx.cli);
    assert.equal(missing.status, 1);
    assert.equal(missing.json?.ok, false);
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
    assert.ok(changed.json.errors.length > 0);
    fs.writeFileSync(photoFile, original);

    const maskFile = path.join(fx.masks, 'whole_0.png');
    const originalMask = fs.readFileSync(maskFile);
    fs.writeFileSync(maskFile, Buffer.concat([originalMask, Buffer.from([1])]));
    const badMask = await runCliPiped(fx.cli);
    assert.equal(badMask.status, 1);
    assert.equal(badMask.json?.ok, false);
    fs.writeFileSync(maskFile, originalMask);
    assert.deepEqual(fs.readFileSync(fx.modelFile), fx.modelBuf);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('隐式内部扣合：原始 before 允许无索引，after 必须给出真实派生索引', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeImplicitFixture(tmp);
    const piped = await runCliPiped([...fx.cli, '--group-id', 'module:turret']);
    assert.equal(piped.status, 0, piped.stdout || piped.stderr);
    assert.equal(piped.json?.ok, true, JSON.stringify(piped.json?.errors));
    assert.deepEqual(piped.json.groups.map((g) => g.groupId), ['module:turret']);
    assert.ok(piped.json.stats.stages.physical.evaluated > 0);
    assert.ok(piped.json.comparisons.length > 0);
    assertJoined(piped.json);
    const tipTrials = piped.json.trials.filter((trial) => trial.status === 'feasible');
    assert.ok(tipTrials.length > 0);
    for (const trial of tipTrials) {
      const tip = trial.changes.find((change) => change.partId === 'tip');
      assert.ok(tip, '每个可行试换都覆盖 tip');
      assert.equal(tip.before.snap?.on, 'slope');
      assert.ok(!('stud' in tip.before.snap) && !('receptor' in tip.before.snap), '原始隐式扣合不得被伪造索引');
      assert.equal(tip.after.snap?.on, 'slope', '内部扣合父件不得改变');
      assert.equal(tip.after.snap?.stud, 1, '非零凸点索引必须由真实求解给出');
      assert.ok(Number.isInteger(tip.after.snap?.receptor) && tip.after.snap.receptor >= 0);
      assert.ok([0, 90, 180, 270].includes(tip.after.snap?.rot ?? 0));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('长照片编号的相机歧义补拍动作：完整说明与结构化 ID 都保留', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeAmbiguityFixture(tmp);
    const piped = await runCliPiped([...fx.cli, '--group-id', 'module:tower']);
    assert.equal(piped.status, 0, piped.stdout || piped.stderr);
    assert.equal(piped.json?.ok, true, JSON.stringify(piped.json?.errors));
    assertJoined(piped.json);
    const decision = piped.json.decisions.find((row) => row.groupId === 'module:tower');
    assert.equal(decision?.status, 'insufficient');
    const action = piped.json.actions.find((row) => row.code === 'group-correction-camera-ambiguity-retake');
    assert.ok(action, '必须保留可执行的补拍指引');
    assert.ok(action.msg.length > 160, '长说明不得被当作非法 ID 拒绝');
    assert.deepEqual([...(action.photoIds || [])].sort(), [...fx.photoIds].sort());
    for (const id of fx.photoIds) assert.ok(action.msg.includes(id), `说明必须完整保留照片编号 ${id}`);
    assert.ok(piped.json.stats.stages.physical.evaluated > 0);
    assert.ok(piped.json.comparisons.length > 0);
    assertNoPathsOrBuffers(piped.stdout, tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
