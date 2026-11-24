// B8 回归：基准 freeze 的「自洽篡改」与「先写盘再判失败」缺口（独立复核）。
//
// 三条反例：
//   ① 改 minScore + 自算 expectationDigest → 旧实现 freeze 通过；
//   ② 删 frozen + 删 digest + 降门槛 → 旧实现走「首次冻结」直接通过；
//   ③ 输入绑定（model）漂移时，旧实现先回写全部绑定再让上层判失败 → 失败前已污染基线。
// 修法：判定标准必须与**外部锚** `<manifest>.expectation.sha256` 交叉核验；freeze 先算 changes、
// 先拒绝、最后才写盘，且输入类绑定永不回写。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  runFreeze, expectationDigest, expectationAnchorPath, readExpectationAnchor, writeExpectationAnchor,
  isInputBinding,
} from '../bench/run-photo-benchmark.mjs';
import { hashFile } from '../bench/lib/blob-hash.mjs';

const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bk-bench-anchor-'));

/**
 * 夹具：绑定槽位齐全、判定标准可复算。`files` 里每个 path 都是真实文件。
 * `withAnchor` 为 true 时顺便建立外部锚（模拟「已经人确认过一轮」）。
 */
function fixture(dir, { withAnchor = true } = {}) {
  // 代码类绑定必须落在允许的目录里（dist/src/cli/tools/bench/test/docs/schema）——生产路径就是这样，
  // 夹具也用同样的形状，避免测试对「code.* 指向任意路径」这种不存在的形态放水。
  for (const d of ['src', 'test', 'docs', 'bench', 'dist']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, 'm.json'), '{"k":1}\n');
  fs.writeFileSync(path.join(dir, 'gen.mjs'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(dir, 'p.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0x00]));
  fs.writeFileSync(path.join(dir, 'src', 'code.js'), 'export const y = 2;\n');
  fs.writeFileSync(path.join(dir, 'test', 'code.test.mjs'), '// test\n');
  fs.writeFileSync(path.join(dir, 'docs', 'code.md'), '# doc\n');
  fs.writeFileSync(path.join(dir, 'bench', 'runner.mjs'), '// runner\n');
  fs.writeFileSync(path.join(dir, 'dist', 'viewer.html'), '<html></html>\n');
  const b = (file) => ({ path: file, blob: hashFile(dir, file).blob });
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = {
    kind: 'brickkit-photo-benchmark', schemaVersion: '1.1', id: 'fixture.v1',
    hashAlgorithm: 'sha1-git-blob-lf-v1',
    model: b('m.json'),
    generator: b('gen.mjs'),
    photos: { manifest: b('m.json'), dir: '.', files: [{ name: 'p.jpg', path: 'p.jpg', blob: hashFile(dir, 'p.jpg').blob }] },
    catalog: {
      parts: b('m.json'), partsLdraw: b('m.json'), colors: b('m.json'), interfaces: b('m.json'), ldrawManifest: b('m.json'),
      ldrawRoots: ['catalog/ldraw'], allowLdrawFull: false,
    },
    code: {
      diff: b('src/code.js'), diffProvenance: b('src/code.js'), rollConsensus: b('src/code.js'), externalPhotoMask: b('src/code.js'),
      core: b('src/code.js'), photoConvert: b('src/code.js'), loader: b('src/code.js'),
      ldraw: b('src/code.js'), doorInterface: b('src/code.js'), viewerHtml: b('dist/viewer.html'), blobHash: b('bench/runner.mjs'),
      runner: b('bench/runner.mjs'), test: b('test/code.test.mjs'), implementationDoc: b('docs/code.md'),
    },
    config: {
      nodeMin: '22.13.0', diffMode: 'joint', width: 640, height: 640, threshold: 0.6,
      jointW: { iou: 0.45, aspect: 0.1, color: 0.05, structure: 0.22, rawIou: 0.18 },
      gateProbes: [{ name: 'p', below: { row: { score: 0.1 }, expectPassed: false }, above: [{ row: { score: 0.9 }, expectPassed: true }] }],
    },
    expectation: {
      diff: { minScore: 0.9, minValidPhotos: 1, maxDegraded: 0, requiredPhotoIds: ['p'], requireGate: true },
      catalog: {}, baked: {}, validate: {}, diagnose: {},
    },
    negatives: [{ id: 'neg', model: b('m.json'), flags: ['seam-audit'], expect: { validate: {} } }],
    expectationDigest: '',
    frozen: null,
  };
  manifest.expectationDigest = expectationDigest(manifest);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  if (withAnchor) writeExpectationAnchor(manifestPath, manifest.expectationDigest);
  return { manifestPath, manifest };
}

test('[B8-0] 外部锚路径与读写：锚文件与 manifest 同目录、内容为 digest', () => {
  const dir = tmpDir();
  try {
    const { manifestPath } = fixture(dir, { withAnchor: false });
    const anchorFile = expectationAnchorPath(manifestPath);
    assert.equal(path.dirname(anchorFile), dir);
    assert.match(path.basename(anchorFile), /^manifest\.expectation\.sha256$/);
    assert.equal(readExpectationAnchor(manifestPath).present, false, '未建立时如实报 present:false');
    writeExpectationAnchor(manifestPath, 'a'.repeat(40));
    const anchor = readExpectationAnchor(manifestPath);
    assert.equal(anchor.present, true);
    assert.equal(anchor.digest, 'a'.repeat(40));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('[B8-1] 改 minScore + 自算 expectationDigest → 外部锚不符，freeze 拒绝且不写盘', () => {
  const dir = tmpDir();
  try {
    const { manifestPath, manifest } = fixture(dir);
    const tampered = clone(manifest);
    tampered.expectation.diff.minScore = 0.5;                       // 偷偷降门槛
    tampered.expectationDigest = expectationDigest(tampered);        // 自洽篡改（旧实现的绕过点）
    fs.writeFileSync(manifestPath, `${JSON.stringify(tampered, null, 2)}\n`);
    const before = fs.readFileSync(manifestPath, 'utf8');

    assert.throws(
      () => runFreeze(manifestPath, tampered, { reason: '顺手刷新' }, dir),
      /外部锚/,
      'digest 是 manifest 内字段，不能自证；必须与外部锚交叉核验',
    );
    assert.equal(fs.readFileSync(manifestPath, 'utf8'), before, '拒绝时不得写盘');
    assert.equal(readExpectationAnchor(manifestPath).digest, manifest.expectationDigest, '锚不得被改写');

    // 显式裁决后才允许重建基线（同时更新锚）
    const res = runFreeze(manifestPath, tampered, { reason: '确认降门槛', acceptExpectationChange: true }, dir);
    assert.equal(res.ok, true);
    assert.equal(readExpectationAnchor(manifestPath).digest, expectationDigest(tampered));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('[B8-2] 删 frozen + 删 digest + 降门槛 → 锚仍在，freeze 拒绝（不能靠删记录重置基线）', () => {
  const dir = tmpDir();
  try {
    const { manifestPath, manifest } = fixture(dir);
    const tampered = clone(manifest);
    tampered.expectation.diff.minScore = 0.5;
    tampered.expectationDigest = '';
    tampered.frozen = null;                                          // 旧实现靠这个走「首次冻结」
    fs.writeFileSync(manifestPath, `${JSON.stringify(tampered, null, 2)}\n`);
    const before = fs.readFileSync(manifestPath, 'utf8');

    assert.throws(
      () => runFreeze(manifestPath, tampered, { reason: '重置基线' }, dir),
      /外部锚|判定标准/,
      '删 frozen 不能重置基线：外部锚仍是上一次人工确认的判定标准',
    );
    assert.equal(fs.readFileSync(manifestPath, 'utf8'), before);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('[B8-3] 输入绑定（model）漂移 → freeze 直接拒绝且不写盘；代码绑定才允许登记', () => {
  const dir = tmpDir();
  try {
    const { manifestPath, manifest } = fixture(dir);
    // ① 输入漂移：改 model 文件
    fs.writeFileSync(path.join(dir, 'm.json'), '{"k":2}\n');
    const before = fs.readFileSync(manifestPath, 'utf8');
    assert.throws(
      () => runFreeze(manifestPath, JSON.parse(before), { reason: '登记模型' }, dir),
      /输入类绑定发生变化/,
      '模型内容变化不是「登记」，freeze 不得代为接管',
    );
    assert.equal(fs.readFileSync(manifestPath, 'utf8'), before, '失败前不得写盘（旧实现会先回写再失败）');
    const onDisk = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(onDisk.model.blob, manifest.model.blob, '磁盘上的 model 绑定必须仍是旧值，未被污染');

    // ② 真实输入更新后重跑一次（同步登记输入绑定，模拟「确认输入确实有意更新」），
    //    此时代码绑定漂移应被允许登记，且 freeze 只改代码绑定。
    const synced = clone(onDisk);
    const b = (file) => ({ path: file, blob: hashFile(dir, file).blob });
    synced.model = b('m.json');
    synced.photos.manifest = b('m.json');
    synced.catalog = { ...synced.catalog, parts: b('m.json'), partsLdraw: b('m.json'), colors: b('m.json'), interfaces: b('m.json'), ldrawManifest: b('m.json') };
    synced.negatives = synced.negatives.map((n) => ({ ...n, model: b('m.json') }));
    fs.writeFileSync(manifestPath, `${JSON.stringify(synced, null, 2)}\n`);
    fs.writeFileSync(path.join(dir, 'src', 'code.js'), 'export const y = 3;\n');
    const res = runFreeze(manifestPath, synced, { reason: '登记代码' }, dir);
    assert.equal(res.ok, true);
    assert.deepEqual(res.changes.map((c) => c.trail).sort(), ['code.core', 'code.diff', 'code.diffProvenance', 'code.rollConsensus', 'code.externalPhotoMask', 'code.doorInterface', 'code.ldraw', 'code.loader', 'code.photoConvert'].sort());
    const after = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(after.model.blob, synced.model.blob, '输入绑定不得被 freeze 改动（保持重跑时人工登记的值）');
    assert.notEqual(after.model.blob, manifest.model.blob, '夹具前提：输入确实变了，freeze 没有把它改回旧值');
    assert.equal(after.code.diff.blob, hashFile(dir, 'src/code.js').blob);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('isInputBinding：目录/模型/照片/generator 判输入；dist/src/bench/docs 判代码', () => {
  for (const t of ['model', 'generator', 'photos.manifest', 'photos.files[0]', 'negatives[0].model', 'catalog.parts']) {
    assert.equal(isInputBinding(t, 'examples/x.json'), true, t);
  }
  for (const [t, p] of [['code.diff', 'src/core/diff.js'], ['code.viewerHtml', 'dist/viewer.html'], ['code.runner', 'bench/run-photo-benchmark.mjs'], ['code.test', 'test/x.test.mjs'], ['code.implementationDoc', 'docs/x.md']]) {
    assert.equal(isInputBinding(t, p), false, `${t} @ ${p}`);
  }
  // 数据/资产目录下的任何绑定都按输入处理（防止把数据挂在 code.* 名下蒙混登记）
  for (const p of ['examples/x.json', 'catalog/parts.json', 'work/s/model.brick.json', 'assets/a.bin', 'out/x.json']) {
    assert.equal(isInputBinding('code.weird', p), true, p);
  }
  // 仓库根的普通文档/脚本不是数据：允许 freeze 登记（它们就是代码/文档）
  assert.equal(isInputBinding('code.weird', 'README.md'), false);
});
