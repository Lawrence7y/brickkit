/**
 * Phase 57-H：覆盖层目录定位回归（`src/core/catalog/merge.js` 的 `findOverridesDir`）
 *
 * 背景（57H 实测出的共享缺陷）：旧实现只从 `process.cwd()` 向上找 4 层
 * `catalog/assets-v1/overrides`。于是**从仓库外的 cwd 调用 CLI / 脚本时读不到覆盖层**——
 * 6157 静默退回扩展目录的旧三盒 → 60249 底盘报出假穿模；更糟的是，临时 cwd 里若恰好有同名
 * `catalog/assets-v1/overrides`，它会**冒充**真覆盖层。
 *
 * 修复后的定位顺序（显式优先权不变）：
 *   ① `opts.overridesDir` ② 模块自身项目根 ③ `BRICKKIT_ROOT` ④ cwd 回溯（仅在无可信根时）
 *
 * 本组用例把上述四种定位与三种「禁用/覆盖」语义都钉成真实回归：
 * 仓库外临时 cwd、同名干扰目录、显式 overridesDir、显式 overrides 映射、`loadOverrides:false`、
 * 真实 CLI validate（仓库外 cwd），以及「不得引入无条件 node 模块导入」的浏览器包守卫。
 *
 * 复验：node --test test/phase57-overrides-dir.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { loadCatalogOverrides, mergeCatalogParts } from '../src/core/catalog/merge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts;
const CURATED = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
const OVERRIDES_DIR = path.join(ROOT, 'catalog/assets-v1/overrides');

/** 在指定 cwd 下执行 fn（用完恢复），避免污染同进程内的其它用例 */
function withCwd(cwd, fn) {
  const prev = process.cwd();
  process.chdir(cwd);
  try { return fn(); } finally { process.chdir(prev); }
}

/** 造一个「同名干扰」目录：catalog/assets-v1/overrides/9999.json（内容是假的覆盖层） */
function makeInterferingRoot(base) {
  const dir = path.join(base, 'catalog', 'assets-v1', 'overrides');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '9999.json'), JSON.stringify([{
    spec: 'brickkit-asset-override@2', partId: '9999', baseRevision: 'x',
    fields: { collision: { units: 'ldu', boxes: [[0, 1, 0, 1, 0, 1]] } },
  }]), 'utf8');
  return dir;
}

test('仓库外临时 cwd：仍能加载仓库的覆盖层', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-ovdir-'));
  try {
    const got = withCwd(tmp, () => loadCatalogOverrides());
    assert.ok(got['6157'], '从仓库外 cwd 应仍能加载 6157 覆盖层');
    assert.equal(got['6157'][0].partId, '6157');
    assert.ok(got['6157'][0].fields.collision.boxes.length >= 5, '6157 覆盖层盒集应完整');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('同名干扰目录不得冒充真覆盖层', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-ovdir-'));
  try {
    makeInterferingRoot(tmp);
    const got = withCwd(tmp, () => loadCatalogOverrides());
    assert.equal(got['9999'], undefined, 'cwd 里的同名目录不得被当成覆盖层');
    assert.ok(got['6157'], '应加载到仓库的真覆盖层');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('命中模块根后立即返回：BRICKKIT_ROOT 指向干扰目录也不得改变结果', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-ovdir-'));
  const prev = process.env.BRICKKIT_ROOT;
  try {
    makeInterferingRoot(tmp);
    process.env.BRICKKIT_ROOT = tmp;                 // 干扰根：有 catalog/assets-v1/overrides，但无 catalog/parts.json
    const got = withCwd(tmp, () => loadCatalogOverrides());
    assert.equal(got['9999'], undefined, 'BRICKKIT_ROOT 不得越过模块根抢先命中');
    assert.ok(got['6157'], '模块根优先时仍应加载到 6157 覆盖层');
  } finally {
    if (prev === undefined) delete process.env.BRICKKIT_ROOT; else process.env.BRICKKIT_ROOT = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('显式 overridesDir 优先于模块根 / BRICKKIT_ROOT / cwd', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-ovdir-'));
  try {
    const explicit = path.join(tmp, 'explicit-overrides');
    fs.mkdirSync(explicit, { recursive: true });
    fs.writeFileSync(path.join(explicit, '6157.json'), JSON.stringify([{
      spec: 'brickkit-asset-override@2', partId: '6157', baseRevision: 'r1-extracted',
      fields: { collision: { units: 'ldu', boxes: [[1, 2, 3, 4, 5, 6]] } },
    }]), 'utf8');
    const got = loadCatalogOverrides({ overridesDir: explicit });
    assert.equal(got['6157'].length, 1);
    assert.deepEqual(got['6157'][0].fields.collision.boxes, [[1, 2, 3, 4, 5, 6]], '显式 overridesDir 必须生效');
    assert.equal(got['9999'], undefined);
    assert.equal(got['4740'], undefined, '显式目录不应与仓库覆盖层混合');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('显式 overrides 映射优先于任何目录定位', () => {
  const custom = { '6157': [{ spec: 'brickkit-asset-override@2', partId: '6157', baseRevision: 'r1-extracted', fields: { collision: { units: 'ldu', boxes: [[7, 8, 9, 10, 11, 12]] } } }] };
  const got = loadCatalogOverrides({ overrides: custom });
  assert.equal(got, custom, '显式 overrides 必须原样返回');
});

test('loadOverrides:false 禁用覆盖层（语义不变）', () => {
  const merged = mergeCatalogParts(EXT, CURATED, { loadOverrides: false });
  const disabledBoxes = JSON.parse(JSON.stringify(merged['6157'].boxes));   // 扩展目录条目是按引用放入的，需先快照
  assert.deepEqual(disabledBoxes, [[-1.5, 1.5, 0, 1, -1, 1], [-1.5, -0.5, 1, 1.5, -1, 1], [0.5, 1.5, 1, 2, -1, 1]],
    '禁用覆盖后 6157 应回到扩展目录的旧三盒');
  const withOverrides = mergeCatalogParts(EXT, CURATED, { overrides: loadCatalogOverrides() });
  assert.notDeepEqual(withOverrides['6157'].boxes, disabledBoxes, '启用覆盖后盒集必须不同');
  assert.equal(withOverrides['6157'].boxesSource, 'measured');
});

test('真实 CLI validate：仓库外 cwd 也能用覆盖层后的 6157', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-ovdir-'));
  try {
    makeInterferingRoot(tmp);
    const modelPath = path.join(ROOT, 'examples/phase57-60249-chassis.brick.json');
    const r = spawnSync(process.execPath, [
      path.join(ROOT, 'cli/brickkit.mjs'), 'validate', modelPath,
      '--seam-audit', '--motion-audit', '--assembly-audit', '--pretty',
    ], { cwd: tmp, encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 0, `CLI validate 失败：${r.stdout}\n${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, true, `仓库外 cwd 的 CLI validate 未通过：${JSON.stringify(out.errors)}`);
    assert.deepEqual(out.errors, []);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('浏览器包守卫：merge.js 不得有无条件 node 模块导入', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/core/catalog/merge.js'), 'utf8');
  const staticImports = [...src.matchAll(/^\s*import\s[^;]*?from\s+['"]node:/gm)].map((m) => m[0].trim());
  assert.deepEqual(staticImports, [], '不得静态导入 node: 模块（浏览器包会挂）');
  assert.ok(src.includes('process.getBuiltinModule'), 'fs 仍应通过 getBuiltinModule 惰性获取');
  assert.ok(/import\.meta\.dirname/.test(src), '项目根定位应使用 import.meta.dirname（浏览器下为 undefined，自然跳过）');
  // 路径定位不得再用空 catch 吞掉错误（改用 typeof 守卫 + 显式抛出）
  const pathBlock = src.slice(src.indexOf('function moduleProjectRoot'), src.indexOf('function loadCatalogOverrides'));
  assert.ok(!/catch\s*\{\s*\}/.test(pathBlock), '路径定位代码里不得有空的 catch');
});

test('构建守卫：viewer bundle 用精确 define 消掉 import.meta 警告，且不改 iife', () => {
  const build = fs.readFileSync(path.join(ROOT, 'build.mjs'), 'utf8');
  assert.ok(/define:\s*\{\s*'import\.meta\.dirname':\s*'undefined'\s*\}/.test(build),
    '必须精确 define import.meta.dirname=undefined（只针对这一个字段）');
  assert.ok(/format:\s*'iife'/.test(build), 'output format 仍须是 iife');
  assert.ok(!/format:\s*'esm'/.test(build), '不得把 output format 改成 esm');
  // 不得静默过滤 esbuild 警告（logLevel / onwarn 过滤）
  assert.ok(!/logLevel:\s*'silent'/.test(build), '不得用 logLevel 静默 esbuild 警告');
  assert.ok(!/onwarn\s*:\s*\(\)\s*=>\s*\{\s*\}/.test(build), '不得用空 onwarn 吞掉警告');
});
