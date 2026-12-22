// Phase 48C：版本/锁文件一致性、文档入口与 Beta CLI 接口的轻量回归。
// 不构建、不打包、不启动浏览器；只读取文件并调用 CLI 的纯参数解析函数。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs as parseBuildArgs, resolveTargetDir, ROOT as BUILD_ROOT } from '../tools/build-beta.mjs';
import { parseArgs as parseCheckArgs } from '../tools/check-beta.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const readJson = (rel) => JSON.parse(read(rel));

test('package.json 与锁文件顶层版本和依赖一致', () => {
  const pkg = readJson('package.json');
  const lock = readJson('package-lock.json');
  const root = lock.packages[''];

  assert.equal(pkg.name, 'brickkit');
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/, '版本须为语义化版本');
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  assert.equal(root.name, pkg.name);
  assert.equal(root.version, pkg.version);
  assert.deepEqual(root.dependencies, pkg.dependencies);
  assert.deepEqual(root.devDependencies, pkg.devDependencies);
  assert.deepEqual(root.optionalDependencies, pkg.optionalDependencies);
  assert.deepEqual(root.engines, pkg.engines);
  assert.deepEqual(root.bin, pkg.bin);
});

test('用户文档引用当前版本、公开入口与真实参数接口', () => {
  const version = readJson('package.json').version;
  for (const rel of ['README.md', 'docs/交付状态.md', 'docs/phase48-beta.md']) {
    assert.ok(read(rel).includes(version), `${rel} 未标注当前版本`);
  }

  const betaDoc = read('docs/phase48-beta.md');
  for (const token of [
    'npm ci', 'npm run build', '--out out/beta',
    '--verify-sources --browser --json', '当前 HEAD', '自洽性', '外部真实性证明',
    '源码 ZIP', '离线 ZIP', 'index.html', 'SHA256SUMS', '独立验收记录',
    'BRICKKIT_SLOW_TESTS=1', 'cmd /d /c', 'optionalDependencies', 'CHROMIUM_PATH',
    '人工确认', '隐蔽结构', '独立真值', 'Apache-2.0', 'CC BY 2.0',
  ]) {
    assert.ok(betaDoc.includes(token), `候选说明缺少：${token}`);
  }

  const readme = read('README.md');
  for (const token of [
    'https://lawrence7y.github.io/brickkit/',
    'https://lawrence7y.github.io/brickkit/mecha.html',
    'https://lawrence7y.github.io/brickkit/60239.html',
    'docs/images/3d.png',
    'docs/images/compare.jpg',
  ]) {
    assert.ok(readme.includes(token), `README 首页展示或链接被移除：${token}`);
  }
});

test('本次涉及文档的相对链接均可解析且不指向本地历史产物', () => {
  const docs = [
    'README.md',
    'docs/交付状态.md',
    'docs/phase48-beta.md',
    'docs/照片还原能力与发布评估-20261218.md',
  ];
  const broken = [];
  const localHistoryLinks = [];
  for (const rel of docs) {
    const base = path.dirname(path.join(ROOT, rel));
    const re = /\[[^\]\n]+\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/g;
    for (const m of read(rel).matchAll(re)) {
      const raw = (m[1] ?? m[2] ?? '').trim();
      if (!raw || raw.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) continue;
      const target = decodeURIComponent(raw.split('#')[0].split('?')[0]);
      if (!target) continue;
      const absolute = path.resolve(base, target);
      const normalized = path.relative(ROOT, absolute).split(path.sep).join('/');
      if (/^(?:\.tmp|out)(?:\/|$)/.test(normalized)) localHistoryLinks.push(`${rel} -> ${raw}`);
      if (!fs.existsSync(absolute)) broken.push(`${rel} -> ${raw}`);
    }
  }
  assert.deepEqual(broken, [], `文档链接失效：${broken.join('；')}`);
  assert.deepEqual(localHistoryLinks, [], `文档链接依赖本地历史产物：${localHistoryLinks.join('；')}`);
});

test('Beta CLI 参数解析区分默认检查与严格来源核验', () => {
  const build = parseBuildArgs(['--out', 'out/beta']);
  assert.equal(build.out, 'out/beta');
  assert.equal(build.assetsOnly, false);
  assert.equal(resolveTargetDir(BUILD_ROOT, 'out/beta').rel, 'out/beta');

  const plain = parseCheckArgs(['--dir', 'out/beta']);
  assert.equal(plain.verifySources, false);
  assert.equal(plain.browser, false);

  const strict = parseCheckArgs(['--dir', 'out/beta', '--verify-sources', '--browser', '--json']);
  assert.equal(strict.verifySources, true);
  assert.equal(strict.browser, true);
  assert.equal(strict.json, true);
  assert.equal(path.relative(ROOT, strict.dir).split(path.sep).join('/'), 'out/beta');
});
