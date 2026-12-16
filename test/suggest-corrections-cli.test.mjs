import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { mergeCatalogParts } from '../src/core/core.js';
import { projectVisibleOwners } from '../src/core/repair/visibility.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const SCRATCH = path.join(ROOT, 'out/phase36/D');
const FORMAT = 'brickkit-corrections/1';
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');

function mkTmp() {
  fs.mkdirSync(SCRATCH, { recursive: true });
  return fs.mkdtempSync(path.join(SCRATCH, 'case-'));
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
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

const read = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));

function syntheticCatalog() {
  const ext = read('catalog/parts-ldraw.json').parts;
  const curated = read('catalog/parts.json').parts;
  return {
    parts: mergeCatalogParts(ext, curated),
    colors: read('catalog/colors.json').colors,
    curated, ext,
  };
}

// 用真实几何投影生成整机合成照片与掩膜；清单只有整机视角，没有局部照片。
async function makeWholeOnlyFixture(tmp, { locked = false, views = [0, 180], parts = null } = {}) {
  const catalog = syntheticCatalog();
  const model = {
    format: 'brickbuild', version: '0.2',
    meta: { name: 'suggest-corrections-fixture', front: '+z' },
    parts: parts || [
      { id: 's1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1, ...(locked ? { locked: true } : {}) },
      { id: 's2', part: '3003', color: 5, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  };
  const photos = path.join(tmp, 'photos');
  const masks = path.join(tmp, 'masks');
  fs.mkdirSync(photos, { recursive: true });
  fs.mkdirSync(masks, { recursive: true });
  const size = 224;
  const manifest = [];
  for (const az of views) {
    const id = `view_${az}`;
    const raster = projectVisibleOwners(model, catalog, { az, el: 0, w: size, h: size, pad: 0.08 });
    assert.ok(raster.ids.length > 0, '合成剪影必须包含真实模型实例');
    const rawPhoto = Buffer.alloc(size * size * 4);
    const rawMask = Buffer.alloc(size * size * 4);
    const tone = az === 0 ? [196, 32, 32] : [32, 96, 196];
    for (let i = 0; i < raster.mask.length; i += 1) {
      const on = raster.mask[i] === 1;
      const rgb = on ? tone : [245, 245, 245];
      rawPhoto[i * 4] = rgb[0]; rawPhoto[i * 4 + 1] = rgb[1]; rawPhoto[i * 4 + 2] = rgb[2]; rawPhoto[i * 4 + 3] = 255;
      const mv = on ? 255 : 0;
      rawMask[i * 4] = mv; rawMask[i * 4 + 1] = mv; rawMask[i * 4 + 2] = mv; rawMask[i * 4 + 3] = 255;
    }
    const photoBuf = await sharp(rawPhoto, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    const maskBuf = await sharp(rawMask, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    fs.writeFileSync(path.join(photos, `${id}.png`), photoBuf);
    fs.writeFileSync(path.join(masks, `${id}.png`), maskBuf);
    manifest.push({
      id, file: `${id}.png`, kind: 'exterior', azimuth: az, elevation: 0,
      width: size, height: size, sha256: sha256Hex(photoBuf),
      foregroundMask: {
        file: path.join(masks, `${id}.png`), photoSha256: sha256Hex(photoBuf),
        sha256: sha256Hex(maskBuf), method: 'synthetic projection', reviewed: true,
      },
    });
  }
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, model);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    modelFile, photosFile, photos, masks, model,
    cli: ['suggest-corrections', modelFile, '--photos', photosFile, '--dir', photos, '--mask-dir', masks],
  };
}

const fileList = (dir) => {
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
};

test('suggest-corrections 帮助、未知参数与预算/依赖参数校验', () => {
  const root = runCli(['--help']);
  assert.equal(root.status, 0);
  assert.match(root.stdout, /suggest-corrections/);
  const help = runCli(['suggest-corrections', '--help', '--pretty']);
  assert.equal(help.status, 0);
  assert.equal(help.json?.ok, true);
  assert.equal(help.json?.output?.format, FORMAT);
  assert.match(help.json?.usage, /--mask-dir/);
  assert.match(help.json?.args?.['--max-trials'], /0\.\.100/);
  assert.equal(help.json?.docs, 'docs/suggest-corrections.md');
  assert.ok(help.json.limitations.every((s) => !/worker|D 模块|Phase3\d/.test(s)));

  const cases = [
    ['suggest-corrections'],
    ['suggest-corrections', 'x.json'],
    ['suggest-corrections', 'x.json', '--photos', 'p.json'],
    ['suggest-corrections', 'x.json', '--photos', 'p.json', '--dir'],
    ['suggest-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--mask-dir'],
    ['suggest-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--alternatives', '3001'],
    ['suggest-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--part-id'],
    ['suggest-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--alternatives'],
    ['suggest-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', 'abc'],
    ['suggest-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', '1.5'],
    ['suggest-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', '-1'],
    ['suggest-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--max-trials', '101'],
    ['suggest-corrections', 'x.json', '--photos', 'p.json', '--dir', 'd', '--unknown-flag'],
  ];
  for (const args of cases) {
    const res = runCli(args);
    assert.equal(res.status, 2, args.join(' '));
    assert.equal(res.json?.ok, false);
  }
});

test('整机合成图经管道完成真实试换与证据流程：不写盘、不泄缓冲与路径', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeWholeOnlyFixture(tmp);
    const beforeBytes = fs.readFileSync(fx.modelFile);
    const beforeFiles = fileList(tmp);
    const piped = await runCliPiped([...fx.cli, '--pretty']);
    assert.ok(piped.json, piped.stdout || piped.stderr);
    assert.equal(piped.status, 0, piped.stdout || piped.stderr);
    assert.equal(piped.json.ok, true);
    assert.equal(piped.json.format, FORMAT);
    assert.equal(piped.json.modelSha256, sha256Hex(beforeBytes));
    assert.deepEqual(Object.keys(piped.json).sort(), [
      'actions', 'applied', 'comparisons', 'decisions', 'errors', 'format', 'identityAccepted',
      'limitations', 'modelSha256', 'ok', 'stats', 'targets', 'trials', 'views', 'warnings',
    ].sort());
    assert.equal(piped.json.applied, 0);
    assert.equal(piped.json.identityAccepted, false);

    assert.equal(piped.json.stats.reviewBudget, 0);
    assert.equal(piped.json.stats.trialBudget, 24);
    assert.match(piped.json.stats.budgetNote, /Phase34|预算/);
    assert.ok(piped.json.views.length >= 1);
    assert.ok(piped.json.views.some((v) => v.status === 'registered'));
    assert.ok(piped.json.targets.length === fx.model.parts.length);
    assert.ok(piped.json.trials.length <= 24);
    const feasible = new Set(piped.json.trials.filter((t) => t.status === 'feasible').map((t) => t.trialId));
    assert.equal(piped.json.comparisons.length, feasible.size);
    assert.equal(piped.json.decisions.length, piped.json.targets.length);
    for (const decision of piped.json.decisions) {
      if (decision.status === 'review-candidate') {
        assert.ok(feasible.has(decision.trialId));
        assert.ok(piped.json.comparisons.some((c) => c.trialId === decision.trialId && c.verdict === 'improved'));
      }
    }

    const text = piped.stdout;
    assert.ok(!text.includes(tmp), '报告不得包含临时目录绝对路径');
    assert.ok(!text.includes('"owners"') && !text.includes('"maskSource"') && !text.includes('Int32Array'));
    assert.ok(!text.includes('"rgba"') && !text.includes('"buffer"'));
    assert.deepEqual(fs.readFileSync(fx.modelFile), beforeBytes);
    assert.deepEqual(fileList(tmp), beforeFiles, '本命令不得持久化中间报告或写回输入');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('显式实例与替代件号：未知编号失败关闭，缺 --part-id 属用法错误', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeWholeOnlyFixture(tmp);
    const known = await runCliPiped([...fx.cli, '--part-id', 's1', '--alternatives', '3002,3001']);
    assert.equal(known.status, 0, known.stdout || known.stderr);
    assert.equal(known.json?.ok, true);
    assert.equal(known.json?.targets?.length, 1);
    assert.equal(known.json?.targets?.[0]?.partId, 's1');

    const unknownInstance = await runCliPiped([...fx.cli, '--part-id', 'not-an-instance']);
    assert.equal(unknownInstance.status, 1);
    assert.equal(unknownInstance.json?.ok, false);
    assert.ok(unknownInstance.json.errors.some((e) => /part-id/.test(e.code)));

    const unknownDesign = await runCliPiped([...fx.cli, '--part-id', 's1', '--alternatives', 'zzz-no-such-part']);
    assert.equal(unknownDesign.status, 1);
    assert.equal(unknownDesign.json?.ok, false);
    assert.ok(unknownDesign.json.errors.some((e) => /alternative/.test(e.code)));

    const missingScope = await runCliPiped([...fx.cli, '--alternatives', '3002']);
    assert.equal(missingScope.status, 2);
    assert.equal(missingScope.json?.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('零预算如实返回空建议，不制造改进', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeWholeOnlyFixture(tmp);
    const piped = await runCliPiped([...fx.cli, '--max-trials', '0']);
    assert.equal(piped.status, 0, piped.stdout || piped.stderr);
    assert.equal(piped.json?.ok, true);
    assert.equal(piped.json.stats.trialBudget, 0);
    assert.equal(piped.json.stats.stages.review.maxTrials, 0);
    assert.equal(piped.json.trials.length, 0);
    assert.equal(piped.json.comparisons.length, 0);
    assert.ok(piped.json.decisions.every((d) => d.status !== 'review-candidate'));
    assert.ok(piped.json.actions.every((a) => a.code !== 'apply-correction'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('锁定实例不进入试换或复核候选', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeWholeOnlyFixture(tmp, { locked: true });
    const piped = await runCliPiped(fx.cli);
    assert.equal(piped.status, 0, piped.stdout || piped.stderr);
    assert.equal(piped.json?.ok, true);
    const locked = piped.json.targets.find((t) => t.partId === 's1');
    assert.equal(locked?.locked, true);
    assert.ok(piped.json.trials.every((t) => t.partId !== 's1'));
    const decision = piped.json.decisions.find((d) => d.partId === 's1');
    assert.ok(decision && decision.status !== 'review-candidate');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('照片移动、字节改动与掩膜哈希错误均退出 1 且不写回', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeWholeOnlyFixture(tmp);
    const moved = path.join(tmp, 'moved.photos.json');
    fs.renameSync(fx.photosFile, moved);
    const missing = await runCliPiped(fx.cli);
    assert.equal(missing.status, 1);
    assert.equal(missing.json?.ok, false);
    fs.renameSync(moved, fx.photosFile);

    const photoFile = path.join(fx.photos, 'view_0.png');
    const original = fs.readFileSync(photoFile);
    fs.writeFileSync(photoFile, Buffer.concat([original, Buffer.from([0])]));
    const changed = await runCliPiped(fx.cli);
    assert.equal(changed.status, 1);
    assert.equal(changed.json?.ok, false);
    assert.ok(changed.json.errors.length > 0);
    fs.writeFileSync(photoFile, original);
    assert.deepEqual(fs.readFileSync(photoFile), original);

    const maskFile = path.join(fx.masks, 'view_0.png');
    const originalMask = fs.readFileSync(maskFile);
    fs.writeFileSync(maskFile, Buffer.concat([originalMask, Buffer.from([1])]));
    const badMask = await runCliPiped(fx.cli);
    assert.equal(badMask.status, 1);
    assert.equal(badMask.json?.ok, false);
    fs.writeFileSync(maskFile, originalMask);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('超过十二个实例与真实候选预算：完整目标/决策不被泛指截断', async () => {
  const tmp = mkTmp();
  try {
    const parts = [{ id: 'p0', part: '3001', color: 0, at: [0, 0, 0], step: 1 }];
    for (let i = 1; i < 14; i += 1) {
      parts.push({ id: `p${i}`, part: '3003', color: 0, at: [0, 3 * i, 0], step: i + 1 });
    }
    const fx = await makeWholeOnlyFixture(tmp, { parts });
    const full = await runCliPiped(fx.cli);
    assert.equal(full.status, 0, full.stdout || full.stderr);
    assert.equal(full.json?.ok, true);
    assert.equal(full.json.targets.length, parts.length);
    assert.equal(full.json.decisions.length, parts.length);
    assert.equal(full.json.stats.sanitizedNodesTruncated, 0);
    assert.ok(!full.json.stats.truncatedCollections?.targets);
    assert.deepEqual(full.json.targets.map((t) => t.partId).sort(), parts.map((p) => p.id).sort());
    assert.deepEqual(full.json.decisions.map((d) => d.partId).sort(), parts.map((p) => p.id).sort());

    const budgeted = await runCliPiped([
      ...fx.cli, '--part-id', 'p0', '--alternatives', '3002', '--max-trials', '3',
    ]);
    assert.equal(budgeted.status, 0, budgeted.stdout || budgeted.stderr);
    assert.equal(budgeted.json?.ok, true);
    assert.equal(budgeted.json.targets.length, 1);
    assert.equal(budgeted.json.decisions.length, 1);
    const physical = budgeted.json.stats.stages.physical;
    assert.ok(Number.isInteger(physical.evaluated));
    assert.ok(physical.evaluated >= 0 && physical.evaluated <= 3);
    assert.ok(physical.evaluated <= budgeted.json.trials.length);
    assert.ok(budgeted.json.trials.filter((t) => t.status === 'feasible').length <= physical.evaluated);
    assert.ok(Array.isArray(physical.exclusions));
    assert.ok(Array.isArray(physical.excludedRequests));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
