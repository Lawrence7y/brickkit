// Phase 25-B：Beta 离线打包工具的契约测试。
//
// 只测 `tools/build-beta.mjs` 的**决策逻辑与产物校验**，不跑真实渲染（真实打包由
// coordinator 在整包里跑一次 `node tools/build-beta.mjs`）。因此本文件：
//   · 不要求 25-A/25-C 的 `beta/` 六文件已存在；
//   · 不读历史 `out/` 产物、不依赖网络；
//   · 全部临时夹具写在系统临时目录，跑完删除（不在仓库里留垃圾）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ASSET_SPECS, A4_LANDSCAPE, DRAFT_SPEC, MANIFEST_NAME, MODEL_SPECS, PHOTO_SOURCE, RENDER_VIEW, SCHEMA,
  SITE_FILES, applyDraftMeta, assessAssetReuse, checkDraftShape, checkModelShape, computeFingerprint,
  deliver, inspectPdf, inspectTransparentPng, parseArgs, plannedAssetPaths, plannedSitePaths, preflightIssues,
  readManifest, resolveTargetDir, rotatePhotoAsset,
} from '../tools/build-beta.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL_REL = 'tools/build-beta.mjs';

let sharp = null;
try {
  const mod = await import('sharp');
  sharp = mod.default ?? mod;
} catch {
  sharp = null; // optionalDependency：缺了就 skip 依赖像素的用例，而不是假装通过。
}

function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bk-beta-${label}-`));
}

/** 一套「输入齐全」的探针，供 preflightIssues 单测按需删项。 */
function inputProbe({ assetsOnly = false, dropDist = false, distMarker = '<!--MODEL-->', drop = [] } = {}) {
  const files = new Set([
    'cli/brickkit.mjs',
    'dist/viewer.html',
    'catalog/parts.json',
    'catalog/parts-ldraw.json',
    'catalog/colors.json',
    PHOTO_SOURCE,
    'examples/lantern.photos.gt.json',
    'tools/eval-candidate-reachability.mjs',
    'node_modules/pdfjs-dist/legacy/build/pdf.mjs',
    ...Object.values(MODEL_SPECS).map((s) => s.source),
    ...(assetsOnly ? [] : SITE_FILES.map((f) => `beta/${f}`)),
  ]);
  for (const rel of drop) files.delete(rel);
  if (dropDist) files.delete('dist/viewer.html');
  const dirs = new Set(['catalog/ldraw', 'examples/lantern-photos-gt', 'node_modules/playwright', 'node_modules/sharp']);
  return {
    assetsOnly,
    existsFile: (rel) => files.has(rel),
    existsDir: (rel) => dirs.has(rel),
    readText: (rel) => (rel === 'dist/viewer.html' ? distMarker : ''),
  };
}

// ── 导入与白名单 ────────────────────────────────────────────────────────────

test('导入无副作用：模块可 import 且不执行打包（只暴露纯函数）', () => {
  // 能走到这里就说明顶层没有 process.exit / 渲染 / 写盘。
  assert.equal(typeof parseArgs, 'function');
  assert.equal(typeof deliver, 'function');
  assert.equal(SCHEMA, 'brickkit-beta-build/1');
});

test('产物路径白名单：17 条资产 + 6 个页面文件，全部落在契约点名处', () => {
  const assets = plannedAssetPaths();
  assert.deepEqual(assets.slice().sort(), [
    'images/cottage-exploded.png',
    'images/cottage.png',
    'images/lantern-draft.png',
    'images/lantern-photo.jpg',
    'images/lantern.png',
    'images/mecha.png',
    'manuals/cottage.pdf',
    'manuals/lantern.pdf',
    'manuals/mecha.pdf',
    'models/cottage.brick.json',
    'models/cottage.html',
    'models/lantern-draft.brick.json',
    'models/lantern-draft.html',
    'models/lantern.brick.json',
    'models/lantern.html',
    'models/mecha.brick.json',
    'models/mecha.html',
  ]);
  assert.equal(new Set(assets).size, assets.length, '资产路径不能重复');
  for (const rel of assets) {
    assert.ok(!path.isAbsolute(rel), `${rel} 必须是相对路径`);
    assert.ok(!rel.split('/').includes('..'), `${rel} 不得越界`);
  }
  assert.deepEqual(plannedSitePaths().slice().sort(), [
    'beta/home.js', 'beta/index.html', 'beta/photos.css', 'beta/photos.html', 'beta/photos.js', 'beta/style.css',
  ]);
});

test('依赖顺序：模型 JSON → 工作台 HTML → 透明图，顺序反了会让 render 截到不存在/过期的 HTML', () => {
  const index = new Map(ASSET_SPECS.map((s, i) => [s.rel, i]));
  for (const spec of ASSET_SPECS) {
    if (spec.kind === 'viewer' || spec.kind === 'render' || spec.kind === 'booklet') {
      assert.ok(index.get(`models/${spec.model}.brick.json`) < index.get(spec.rel), `${spec.rel} 之前必须有模型 JSON`);
    }
    if (spec.kind === 'render') {
      assert.ok(index.get(`models/${spec.model}.html`) < index.get(spec.rel), `${spec.rel} 之前必须有工作台 HTML`);
    }
  }
});

test('机位契约：三套精修图与初稿图同机位，小屋爆炸图用 module + 68%', () => {
  const byRel = new Map(ASSET_SPECS.map((s) => [s.rel, s]));
  const lanternView = byRel.get('images/lantern.png').view;
  const draftView = byRel.get('images/lantern-draft.png').view;
  assert.deepEqual({ ...draftView }, { ...lanternView }, '初稿图必须与 lantern.png 视角一致');
  assert.deepEqual({ az: lanternView.az, el: lanternView.el, w: lanternView.w, h: lanternView.h },
    { az: RENDER_VIEW.az, el: RENDER_VIEW.el, w: RENDER_VIEW.w, h: RENDER_VIEW.h });
  assert.equal(RENDER_VIEW.w, 1000);
  assert.equal(RENDER_VIEW.h, 800);
  const exploded = byRel.get('images/cottage-exploded.png').view;
  assert.equal(exploded.explode, 68);
  assert.equal(exploded.emode, 'module');
  assert.equal(byRel.get('images/lantern-photo.jpg').rotate, -90, '照片必须逆时针 90° 才是底座在下');
});

// ── CLI 参数 ────────────────────────────────────────────────────────────────

test('CLI 参数：默认 out/beta，--assets-only / --reuse-assets / --out 可组合', () => {
  assert.deepEqual(parseArgs([]), { out: 'out/beta', assetsOnly: false, reuseAssets: false, help: false });
  assert.deepEqual(parseArgs(['--assets-only']).assetsOnly, true);
  assert.deepEqual(parseArgs(['--reuse-assets']).reuseAssets, true);
  assert.equal(parseArgs(['--out', 'out/x']).out, 'out/x');
  assert.equal(parseArgs(['--out', 'out/x', '--assets-only', '--reuse-assets']).out, 'out/x');
  assert.equal(parseArgs(['-h']).help, true);
  assert.equal(parseArgs(['--help']).help, true);
});

test('CLI 参数：未知参数 / --out 缺实参都报错并给出可用参数', () => {
  assert.throws(() => parseArgs(['--bogus']), /未知参数[\s\S]*--assets-only/);
  assert.throws(() => parseArgs(['--out']), /--out 缺少实参/);
  assert.throws(() => parseArgs(['--out', '--assets-only']), /--out 缺少实参/);
});

test('--out 约束：只接受仓库内相对路径，且拒绝 dist/ 与源码目录', () => {
  const inside = resolveTargetDir(ROOT, 'out/beta');
  assert.equal(inside.rel, 'out/beta');
  assert.equal(inside.abs, path.join(ROOT, 'out', 'beta'));
  assert.equal(resolveTargetDir(ROOT, 'out/phase25/b-build').rel, 'out/phase25/b-build');
  assert.throws(() => resolveTargetDir(ROOT, path.join(ROOT, 'out', 'beta')), /相对路径/);
  assert.throws(() => resolveTargetDir(ROOT, '../outside'), /仓库内/);
  assert.throws(() => resolveTargetDir(ROOT, 'dist/beta'), /受保护目录/);
  assert.throws(() => resolveTargetDir(ROOT, 'src/beta'), /受保护目录/);
  assert.throws(() => resolveTargetDir(ROOT, 'beta/x'), /受保护目录/, '不能把产物写回首页源目录');
  assert.throws(() => resolveTargetDir(ROOT, ''), /不能为空/);
  assert.throws(() => resolveTargetDir(ROOT, '.'), /仓库根目录/);
  assert.throws(() => resolveTargetDir(ROOT, 'out'), /out\/ 本身/, '不能把页面文件写进共享的 out/ 根');
});

test('CLI 真跑：--help 退出 0；未知参数与越界 --out 退出 2（不触发任何渲染）', () => {
  const run = (args) => spawnSync(process.execPath, [TOOL_REL, ...args], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 60_000,
  });
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--assets-only/);
  assert.match(help.stdout, /--reuse-assets/);
  assert.match(help.stdout, /out\/beta/);

  const unknown = run(['--nope']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /未知参数/);

  const escape = run(['--out', '../outside']);
  assert.equal(escape.status, 2);
  assert.match(escape.stderr, /仓库内/);

  const protectedDir = run(['--out', 'dist/beta']);
  assert.equal(protectedDir.status, 2);
  assert.match(protectedDir.stderr, /受保护目录/);
});

// ── 构建前检查 ──────────────────────────────────────────────────────────────

test('构建前检查：齐全时零问题（完整构建 / --assets-only 两种口径）', () => {
  assert.deepEqual(preflightIssues(inputProbe()), []);
  assert.deepEqual(preflightIssues(inputProbe({ assetsOnly: true })), []);
});

test('构建前检查：缺 dist/viewer.html 时必须提示 npm run build，且不假装能出图', () => {
  const issues = preflightIssues(inputProbe({ dropDist: true }));
  assert.equal(issues.length, 1);
  assert.match(issues[0], /dist\/viewer\.html/);
  assert.match(issues[0], /npm run build/);
});

test('构建前检查：dist/viewer.html 没有注入槽（旧产物）也算缺项', () => {
  const issues = preflightIssues(inputProbe({ distMarker: '<html>stale</html>' }));
  assert.equal(issues.length, 1);
  assert.match(issues[0], /注入槽/);
  assert.match(issues[0], /npm run build/);
});

test('构建前检查：完整构建缺首页六文件会报缺项并提示可先 --assets-only', () => {
  const issues = preflightIssues(inputProbe({ drop: ['beta/index.html', 'beta/photos.js'] }));
  assert.equal(issues.length, 2);
  for (const issue of issues) {
    assert.match(issue, /beta\/index\.html|beta\/photos\.js/);
    assert.match(issue, /--assets-only/);
  }
});

test('构建前检查：--assets-only 不要求首页六文件（同伴还没交付也能先出素材）', () => {
  const probe = inputProbe({ assetsOnly: true });
  assert.equal(probe.existsFile('beta/index.html'), false);
  assert.deepEqual(preflightIssues(probe), []);
});

test('构建前检查：缺照片/初稿工具/LDraw 几何/CLI 各自点名', () => {
  const missingPhoto = preflightIssues(inputProbe({ drop: [PHOTO_SOURCE] }));
  assert.ok(missingPhoto.some((i) => i.includes('lantern_gt_side_flat_1.jpg')));

  const missingTool = preflightIssues(inputProbe({ drop: ['tools/eval-candidate-reachability.mjs'] }));
  assert.ok(missingTool.some((i) => i.includes('visualHull')));

  const probe = inputProbe();
  const noLdraw = preflightIssues({
    ...probe,
    existsDir: (rel) => probe.existsDir(rel) && !rel.startsWith('catalog/ldraw'),
  });
  assert.ok(noLdraw.some((i) => i.includes('catalog/ldraw')));

  const missingCli = preflightIssues(inputProbe({ drop: ['cli/brickkit.mjs'] }));
  assert.ok(missingCli.some((i) => i.includes('cli/brickkit.mjs')));

  const noSharpProbe = inputProbe();
  const noSharp = preflightIssues({
    ...noSharpProbe,
    existsDir: (rel) => noSharpProbe.existsDir(rel) && rel !== 'node_modules/sharp',
  });
  assert.ok(noSharp.some((i) => i.includes('node_modules/sharp')), noSharp.join('；'));
});

// ── 输入约束（模型形状）─────────────────────────────────────────────────────

function fakeModel({ parts = 3, steps = 2 } = {}) {
  return {
    format: 'brickbuild',
    parts: Array.from({ length: parts }, (_, i) => ({ id: `p${i + 1}`, part: '3001', color: 4, at: [0, i, 0], rot: 0, step: 1 })),
    steps: Array.from({ length: steps }, (_, i) => ({ n: i + 1, parts: [] })),
  };
}

test('输入约束：三套精修模型的件数/步数与契约对账', () => {
  assert.deepEqual(checkModelShape(MODEL_SPECS.cottage, fakeModel({ parts: 77, steps: 15 })), []);
  assert.deepEqual(checkModelShape(MODEL_SPECS.lantern, fakeModel({ parts: 88, steps: 16 })), []);
  assert.deepEqual(checkModelShape(MODEL_SPECS.mecha, fakeModel({ parts: 87, steps: 12 })), []);

  const wrongParts = checkModelShape(MODEL_SPECS.cottage, fakeModel({ parts: 76, steps: 15 }));
  assert.ok(wrongParts.some((i) => /零件数 76/.test(i)));

  const wrongSteps = checkModelShape(MODEL_SPECS.lantern, fakeModel({ parts: 88, steps: 15 }));
  assert.ok(wrongSteps.some((i) => /步数 15/.test(i)));

  const noSteps = checkModelShape(MODEL_SPECS.mecha, { parts: fakeModel({ parts: 87 }).parts });
  assert.ok(noSteps.some((i) => /缺少 steps\[\]/.test(i)));

  const badAt = checkModelShape(MODEL_SPECS.cottage, { parts: [{ part: '3001', color: 4, at: [0, 'x', 0] }], steps: [] });
  assert.ok(badAt.some((i) => /缺少 part\/color\/at/.test(i)), badAt.join('；'));
  assert.ok(badAt.some((i) => /@at/.test(i)), `坏 at 必须被点名，实测 ${badAt.join('；')}`);
  const badColor = checkModelShape(MODEL_SPECS.cottage, { parts: [{ part: '3001', at: [0, 0, 0] }], steps: [] });
  assert.ok(badColor.some((i) => /@color/.test(i)), badColor.join('；'));
  const noParts = checkModelShape(MODEL_SPECS.cottage, { parts: [], steps: [] });
  assert.ok(noParts.some((i) => /没有 parts\[\]/.test(i)));
});

test('输入约束：灯笼初稿必须是 10×10×36 的照片基线（无 steps 也能过，但不能缺声明尺寸）', () => {
  const draft = { meta: { visualHull: { dims: { xStuds: 10, zStuds: 10, yPlates: 36 } } }, parts: fakeModel({ parts: 60 }).parts };
  assert.deepEqual(checkDraftShape(draft), []);
  assert.deepEqual(checkDraftShape(draft, { dims: DRAFT_SPEC.dims }), []);

  const wrongDims = { meta: { visualHull: { dims: { xStuds: 8, zStuds: 8, yPlates: 36 } } }, parts: draft.parts };
  const dimIssues = checkDraftShape(wrongDims);
  assert.ok(dimIssues.some((i) => /xStuds=8/.test(i)));

  const noVh = { meta: {}, parts: draft.parts };
  assert.ok(checkDraftShape(noVh).some((i) => /meta\.visualHull\.dims/.test(i)));
});

test('初稿元数据：只补展示字段，parts 原样、视觉尺寸声明保留、明确标 draft', () => {
  const raw = {
    meta: { name: 'scaffold-baseline', front: '+z', visualHull: { dims: { xStuds: 10, zStuds: 10, yPlates: 36 } } },
    parts: fakeModel({ parts: 4 }).parts,
  };
  const patched = applyDraftMeta(raw);
  assert.equal(patched.parts, raw.parts, 'parts 必须原样返回（不重排不裁剪）');
  assert.equal(patched.meta.name, DRAFT_SPEC.label);
  assert.equal(patched.meta.draft, true);
  assert.equal(patched.meta.front, '+z');
  assert.deepEqual(patched.meta.declaredDims, { xStuds: 10, zStuds: 10, yPlates: 36 });
  assert.equal(patched.meta.visualHull.dims.yPlates, 36, '原始 visualHull 声明不能被覆盖');
  assert.equal(patched.format, 'brickbuild');
  assert.deepEqual(checkDraftShape(patched), []);
});

// ── 复用判定与清单 ──────────────────────────────────────────────────────────

const spec0 = ASSET_SPECS[0];

test('指纹：来源顺序无关、内容变化即变化', () => {
  const a = computeFingerprint({ spec: spec0, sources: { 'a.json': '111', 'b.json': '222' }, params: { copy: true } });
  const b = computeFingerprint({ spec: spec0, sources: { 'b.json': '222', 'a.json': '111' }, params: { copy: true } });
  const c = computeFingerprint({ spec: spec0, sources: { 'a.json': '111', 'b.json': '333' }, params: { copy: true } });
  const d = computeFingerprint({ spec: spec0, sources: { 'a.json': '111', 'b.json': '222' }, params: { copy: false } });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
});

test('复用判定：指纹/产物 sha256/上次校验 三项全对才复用；任何一项不符只重做这一条', () => {
  const fingerprint = computeFingerprint({ spec: spec0, sources: { 'examples/cottage.brick.json': 'abc' }, params: { copy: true } });
  const manifest = {
    format: SCHEMA,
    assets: { [spec0.rel]: { fingerprint, sha256: 'deadbeef', validation: { ok: true } } },
  };
  assert.deepEqual(assessAssetReuse({ manifest, spec: spec0, fingerprint, currentHash: 'deadbeef' }),
    { reusable: true, reason: 'verified' });

  assert.equal(assessAssetReuse({ manifest: null, spec: spec0, fingerprint, currentHash: 'deadbeef' }).reusable, false);
  assert.equal(assessAssetReuse({ manifest: { format: 'old' }, spec: spec0, fingerprint, currentHash: 'x' }).reason, 'manifest-missing');
  assert.equal(assessAssetReuse({ manifest: { format: SCHEMA, assets: {} }, spec: spec0, fingerprint, currentHash: 'x' }).reason, 'asset-absent');
  assert.equal(assessAssetReuse({ manifest, spec: spec0, fingerprint: 'other', currentHash: 'deadbeef' }).reason, 'sources-changed');
  assert.equal(assessAssetReuse({ manifest, spec: spec0, fingerprint, currentHash: 'changed' }).reason, 'artifact-changed');

  const invalidated = { format: SCHEMA, assets: { [spec0.rel]: { fingerprint, sha256: 'deadbeef', validation: { ok: false } } } };
  assert.equal(assessAssetReuse({ manifest: invalidated, spec: spec0, fingerprint, currentHash: 'deadbeef' }).reason, 'not-validated');
});

test('清单读取：不存在/坏 JSON/格式不符/缺 assets 一律当作没有可复用资产', (t) => {
  const dir = tmpDir('manifest');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(readManifest(dir), null);

  const file = path.join(dir, MANIFEST_NAME);
  fs.writeFileSync(file, '{ not json');
  assert.equal(readManifest(dir), null);

  fs.writeFileSync(file, JSON.stringify({ format: 'brickkit-beta-build/0', assets: {} }));
  assert.equal(readManifest(dir), null);

  fs.writeFileSync(file, JSON.stringify({ format: SCHEMA }));
  assert.equal(readManifest(dir), null);

  fs.writeFileSync(file, JSON.stringify({ format: SCHEMA, assets: { 'images/cottage.png': { sha256: 'x' } } }));
  const read = readManifest(dir);
  assert.equal(read.format, SCHEMA);
  assert.equal(read.assets['images/cottage.png'].sha256, 'x');
});

// ── 暂存与交付 ──────────────────────────────────────────────────────────────

test('交付：只写白名单路径，用户自己的文件一个字节都不动', (t) => {
  const stage = tmpDir('stage');
  const target = tmpDir('target');
  t.after(() => {
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(target, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(stage, 'models'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'index.html'), 'NEW HOME');
  fs.writeFileSync(path.join(stage, 'models', 'cottage.brick.json'), '{"parts":[]}');
  fs.writeFileSync(path.join(stage, 'junk.txt'), 'not whitelisted');

  fs.mkdirSync(path.join(target, 'models'), { recursive: true });
  fs.writeFileSync(path.join(target, 'notes.txt'), 'user notes');
  fs.writeFileSync(path.join(target, 'models', 'user.brick.json'), '{"parts":[1]}');
  fs.writeFileSync(path.join(target, 'index.html'), 'OLD HOME');

  const res = deliver({
    stageDir: stage, targetDir: target, relPaths: ['index.html', 'models/cottage.brick.json'],
  });
  assert.deepEqual(res.written.slice().sort(), ['index.html', 'models/cottage.brick.json']);
  assert.equal(fs.readFileSync(path.join(target, 'index.html'), 'utf8'), 'NEW HOME');
  assert.equal(fs.readFileSync(path.join(target, 'models', 'cottage.brick.json'), 'utf8'), '{"parts":[]}');
  assert.equal(fs.readFileSync(path.join(target, 'notes.txt'), 'utf8'), 'user notes');
  assert.equal(fs.readFileSync(path.join(target, 'models', 'user.brick.json'), 'utf8'), '{"parts":[1]}');
  assert.equal(fs.existsSync(path.join(target, 'junk.txt')), false, '暂存里的非白名单文件不得进包');
  const leftovers = fs.readdirSync(target).filter((f) => f.includes('.bk-'));
  assert.deepEqual(leftovers, [], '交付必须用临时名 + rename，不得留下半截文件');

  // 上一次失败留下的 `.bk-<pid>.tmp` 是工具自己的垃圾：交付时清掉，但不动同名规则之外的文件。
  fs.writeFileSync(path.join(target, 'models', 'cottage.brick.json.bk-9999.tmp'), 'stale');
  fs.writeFileSync(path.join(target, 'models', 'keep-me.bk-keep.tmp'), 'user');
  deliver({ stageDir: stage, targetDir: target, relPaths: ['models/cottage.brick.json'] });
  assert.equal(fs.existsSync(path.join(target, 'models', 'cottage.brick.json.bk-9999.tmp')), false);
  assert.equal(fs.readFileSync(path.join(target, 'models', 'keep-me.bk-keep.tmp'), 'utf8'), 'user');
});

test('交付：白名单路径越界/绝对路径直接拒绝', (t) => {
  const stage = tmpDir('stage-escape');
  const target = tmpDir('target-escape');
  t.after(() => {
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(target, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(stage, 'x.txt'), 'x');
  assert.throws(() => deliver({ stageDir: stage, targetDir: target, relPaths: ['../x.txt'] }), /白名单路径非法/);
  assert.throws(() => deliver({ stageDir: stage, targetDir: target, relPaths: [path.join(stage, 'x.txt')] }), /白名单路径非法/);
  assert.throws(() => deliver({ stageDir: stage, targetDir: target, relPaths: ['missing.txt'] }), /ENOENT/);
});

// ── 产物校验 ────────────────────────────────────────────────────────────────

test('透明 PNG 校验：1000×800 + alpha + 透明底 + 内容不贴边才算过', async (t) => {
  if (!sharp) return t.skip('未安装 sharp');
  const base = await sharp({ create: { width: 1000, height: 800, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: { create: { width: 240, height: 200, channels: 4, background: { r: 190, g: 40, b: 30, alpha: 1 } } }, left: 380, top: 300 }])
    .png().toBuffer();
  const good = await inspectTransparentPng(base);
  assert.equal(good.ok, true, good.errors.join('；'));
  assert.equal(good.stats.width, 1000);
  assert.equal(good.stats.height, 800);
  assert.ok(good.stats.transparentRatio > 0.8);

  const wrongSize = await inspectTransparentPng(await sharp(base).resize(500, 400).png().toBuffer());
  assert.equal(wrongSize.ok, false);
  assert.ok(wrongSize.errors.some((e) => /应为 1000×800/.test(e)));

  const blank = await sharp({ create: { width: 1000, height: 800, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
  const blankReport = await inspectTransparentPng(blank);
  assert.equal(blankReport.ok, false);
  assert.ok(blankReport.errors.some((e) => /空图|全透明/.test(e)));

  const cropped = await sharp({ create: { width: 1000, height: 800, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: { create: { width: 600, height: 500, channels: 4, background: { r: 30, g: 90, b: 190, alpha: 1 } } }, left: 0, top: 0 }])
    .png().toBuffer();
  const cropReport = await inspectTransparentPng(cropped);
  assert.equal(cropReport.ok, false);
  assert.ok(cropReport.errors.some((e) => /贴边|裁切/.test(e)));

  const opaque = await sharp({ create: { width: 1000, height: 800, channels: 3, background: { r: 245, g: 246, b: 248 } } })
    .composite([{ input: { create: { width: 240, height: 200, channels: 3, background: { r: 190, g: 40, b: 30 } } }, left: 380, top: 300 }])
    .png().toBuffer();
  const opaqueReport = await inspectTransparentPng(opaque);
  assert.equal(opaqueReport.ok, false);
  assert.ok(opaqueReport.errors.some((e) => /透明|背景没透/.test(e)), opaqueReport.errors.join('；'));
});

test('PDF 校验：坏文件/空文件必须报错，不能当「A4 横版」放行', async (t) => {
  const dir = tmpDir('pdf');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'fake.pdf');
  fs.writeFileSync(fake, 'this is not a pdf at all');
  const report = await inspectPdf(fake, { root: ROOT });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => /%PDF-/.test(e)));

  const missing = await inspectPdf(path.join(dir, 'missing.pdf'), { root: ROOT });
  assert.equal(missing.ok, false);
  assert.equal(A4_LANDSCAPE.width > A4_LANDSCAPE.height, true, 'A4 横版宽 > 高');
});

test('照片校向：横拍竖转后底座（源图左侧）在下、棚顶（源图右侧）在上', async (t) => {
  if (!sharp) return t.skip('未安装 sharp');
  const dir = tmpDir('photo');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'flat.jpg');
  // 源图 120×80：左半红（底座端）、右半蓝（棚顶端）——与灯笼照片的 roll 语义一致。
  await sharp({ create: { width: 120, height: 80, channels: 3, background: { r: 200, g: 20, b: 20 } } })
    .composite([{ input: { create: { width: 60, height: 80, channels: 3, background: { r: 20, g: 20, b: 200 } } }, left: 60, top: 0 }])
    .jpeg({ quality: 95 }).toFile(source);

  const dest = path.join(dir, 'upright.jpg');
  const res = await rotatePhotoAsset({ sourceFile: source, destFile: dest, rotate: -90, quality: 95 });
  assert.equal(res.width, 80);
  assert.equal(res.height, 120);

  const meta = await sharp(dest).metadata();
  assert.equal(meta.width, 80);
  assert.equal(meta.height, 120);
  assert.ok(meta.height > meta.width, '必须转成竖图');

  const { data, info } = await sharp(dest).raw().toBuffer({ resolveWithObject: true });
  const px = (x, y) => {
    const i = (y * info.width + x) * info.channels;
    return [data[i], data[i + 1], data[i + 2]];
  };
  const bottom = px(40, 116);
  const top = px(40, 3);
  assert.ok(bottom[0] > 150 && bottom[2] < 80, `底边应来自源图左侧（红），实测 ${bottom}`);
  assert.ok(top[2] > 150 && top[0] < 80, `顶边应来自源图右侧（蓝），实测 ${top}`);
});
