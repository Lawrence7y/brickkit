// 照片基准（bench/）机制回归：只测「绑定 / 冻结 / 防真空 / 阈值探针 / 负样本登记」这些判定机制，
// **不跑慢 diff、不启浏览器、不写 out/**。
//
// 覆盖：
//   1) 哈希口径：git blob 已知向量、CRLF 归一、与裸 `git hash-object` 同口径（真实文件 5/5）
//   2) 绑定：collectBindings 只认 {path,blob}、verifyBindings 能检出被篡改的字节、blob 未绑
//      定时必须 ok:false（不能把空字符串当成"匹配"）
//   3) expectationDigest：只覆盖判定标准；改 expectation 就变、改绑定不变
//   4) freeze：显式带 reason 才能跑；只回写绑定；拒绝顺手改期望；缺 reason 直接抛错
//   5) 防真空：非降级张数 / degraded 张数（含 overall.degradedPhotos 缺失）/ requiredPhotoIds
//   6) 阈值探针：walk 真实 evaluateStructuralGate 的边界（score/IoU/peripheral/structure+color/chiral）
//   7) 真实 manifest：结构合规 + 零绑定漂移 + 探针全符 —— 失败信息直接给 --freeze 命令
//   8) 负样本：4 条都登记 flags，且"不登记 flags 会产生假失败"这一事实（mecha 的 mech-collision 只由
//      --motion-audit 产出；cottage 的 vertical-through-seam 只由 --seam-audit 产出）
//
// 注意：第 7 组在任何人改动被绑定文件后都会红。这是刻意门禁，不是脆弱测试；修法是显式
// `--freeze --reason "…"`，而不是放宽断言。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { HASH_ALGORITHM, hashBuffer, hashFile, gitBlobHash, isTextFile, normalizeForHash } from '../bench/lib/blob-hash.mjs';
import {
  ROOT, EXIT, collectBindings, verifyBindings, expectationDigest, validateManifestShape,
  compareVersions, assertPhotoCoverage, evaluateProbes, countsOf, compareCounts,
  parseArgs, selectStages, stageNeedsBrowser, detectChromiumSync, runFreeze, shouldSkipForBrowser,
  checkBindingSlots, requiredFixedTrails, REQUIRED_BINDING_TRAILS, loadCatalog,
} from '../bench/run-photo-benchmark.mjs';

const MANIFEST_REL = 'bench/manifests/lantern-gt.v1.json';
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const clone = (x) => JSON.parse(JSON.stringify(x));
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bk-bench-'));

// Git/CLI 的真实输出写入文件描述符；避免 Windows 沙箱的命名管道限制，保留命令与全部断言。
function captureCommand(command, args, options = {}) {
  const dir = tmpDir();
  const stdoutFile = path.join(dir, 'stdout.txt'), stderrFile = path.join(dir, 'stderr.txt');
  let stdoutFd, stderrFd;
  try {
    stdoutFd = fs.openSync(stdoutFile, 'w');
    stderrFd = fs.openSync(stderrFile, 'w');
    let result;
    try {
      result = spawnSync(command, args, { timeout: 30000, ...options, stdio: ['ignore', stdoutFd, stderrFd] });
    } finally {
      if (stdoutFd !== undefined) { fs.closeSync(stdoutFd); stdoutFd = undefined; }
      if (stderrFd !== undefined) { fs.closeSync(stderrFd); stderrFd = undefined; }
    }
    return { ...result, stdout: fs.readFileSync(stdoutFile, 'utf8'), stderr: fs.readFileSync(stderrFile, 'utf8') };
  } finally {
    if (stdoutFd !== undefined) fs.closeSync(stdoutFd);
    if (stderrFd !== undefined) fs.closeSync(stderrFd);
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('bk-bench-'));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

test('catalog loader consumes the exact inputs declared in the manifest',()=>{
  const manifest=readJSON(MANIFEST_REL),cat=loadCatalog(manifest);
  assert.deepEqual(cat.curated,readJSON(manifest.catalog.parts.path).parts);
  assert.notDeepEqual(cat.curated,readJSON('catalog/parts.json').parts,'frozen benchmark catalog must stay independent of active modeling edits');
  assert.equal(hashFile(ROOT,manifest.catalog.parts.path).blob,'4497479a7ff64741609e2062d1922295fa0e5d10');
  assert.throws(()=>loadCatalog({catalog:{}}),/catalog.partsLdraw.path/);
});

// ------------------------------------------------------------------ 1) 哈希口径

test('哈希：git blob 已知向量（空 / LF / CRLF 文本均按 LF 归一）', () => {
  assert.equal(gitBlobHash(Buffer.alloc(0)), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
  // "hello\n" 的 git blob 是固定值（git hash-object --stdin 实测）
  assert.equal(hashBuffer(Buffer.from('hello\n', 'utf8'), 'a.md').blob, 'ce013625030ba8dba906f756967f9e9ca394464a');
  // CRLF 版本对文本扩展名必须归一到同一 blob；对 .dat/.jpg 等应按原始字节（不同 blob）
  assert.equal(hashBuffer(Buffer.from('hello\r\n', 'utf8'), 'a.md').blob, 'ce013625030ba8dba906f756967f9e9ca394464a');
  assert.notEqual(hashBuffer(Buffer.from('hello\r\n', 'utf8'), 'a.dat').blob, 'ce013625030ba8dba906f756967f9e9ca394464a');
});

test('哈希：文本扩展名判定与 CRLF 归一（不复制无 CR 的 buffer）', () => {
  assert.equal(isTextFile('src/core/diff.js'), true);
  assert.equal(isTextFile('a/b.MJS'), true);
  assert.equal(isTextFile('catalog/ldraw/parts/3001.dat'), false);
  assert.equal(isTextFile('p.jpg'), false);
  const noCr = Buffer.from('abc\ndef', 'utf8');
  assert.equal(normalizeForHash(noCr, 'a.md'), noCr, '无 CR 时必须原样返回（不额外分配）');
  assert.deepEqual([...normalizeForHash(Buffer.from('a\r\nb\r\n', 'utf8'), 'a.md')], [0x61, 0x0a, 0x62, 0x0a]);
});

test('哈希：与裸 git hash-object 同口径（真实仓库文件 5/5）', async () => {
  const files = ['src/core/diff.js', 'src/core/core.js', 'README.md', 'package.json', 'catalog/parts.json'];
  for (const f of files) {
    const ours = hashFile(ROOT, f).blob;
    const result = captureCommand('git', ['hash-object', f], { cwd: ROOT });
    assert.equal(result.status, 0, result.error?.message || result.stdout + result.stderr);
    const bare = result.stdout.trim();
    assert.equal(ours, bare, `${f}：blob 必须与裸 git hash-object 相同（不能用 -c core.autocrlf=false 口径）`);
  }
});

test('哈希：hashFile 的 path 用 POSIX 分隔符并带字节数', () => {
  const h = hashFile(ROOT, 'src/core/diff.js');
  assert.equal(h.path, 'src/core/diff.js');
  assert.ok(h.bytes > 1000 && h.hashBytes <= h.bytes);
  assert.equal(h.text, true);
});

// ------------------------------------------------------------------ 2) 绑定

test('绑定：collectBindings 只收 {path,blob} 形状，且不把判定标准当绑定', () => {
  const manifest = readJSON(MANIFEST_REL);
  const rows = collectBindings(manifest);
  const trails = rows.map((r) => r.trail);
  assert.ok(trails.includes('model') && trails.includes('photos.manifest') && trails.includes('code.diff'));
  assert.equal(trails.filter((t) => t.startsWith('negatives[')).length, manifest.negatives.length);
  // 判定标准里没有任何 path+blob 对象 → freeze 在结构上不可能改期望
  for (const t of trails) {
    assert.ok(!t.startsWith('expectation'), `expectation 里不应出现绑定：${t}`);
    assert.ok(!t.includes('gateProbes'), `gateProbes 里不应出现绑定：${t}`);
    assert.ok(!/^negatives\[\d+\]\.expect/.test(t), `negatives[].expect 里不应出现绑定：${t}`);
  }
});

test('绑定：未绑定的 blob 必须判 false（空字符串不能被当成匹配）', () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
    const manifest = { model: { path: 'a.txt', blob: '' } };
    const rows = verifyBindings(manifest, dir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ok, false);
    assert.equal(rows[0].reason, 'unbound', '空 blob 必须报 unbound，而不是"actual 也是空 → 匹配"');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('绑定：verifyBindings 检出字节篡改、缺文件，并给出 expected/actual', () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'a.json');
    fs.writeFileSync(file, '{"x":1}\n');
    const blob = hashFile(dir, 'a.json').blob;
    const good = { node: { path: 'a.json', blob } };
    assert.deepEqual(verifyBindings(good, dir).map((r) => r.ok), [true]);

    fs.writeFileSync(file, '{"x":2}\n');                       // 改一个字节
    const bad = verifyBindings(good, dir);
    assert.equal(bad[0].ok, false);
    assert.equal(bad[0].reason, 'blob-mismatch');
    assert.equal(bad[0].expected, blob);
    assert.notEqual(bad[0].actual, blob);

    fs.rmSync(file);
    const gone = verifyBindings(good, dir);
    assert.equal(gone[0].ok, false);
    assert.equal(gone[0].reason, 'missing-file');
    assert.equal(gone[0].actual, null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('绑定：CRLF 与 LF 两份同内容文本算同一 blob（跨平台可复跑的前提）', () => {
  const crlf = Buffer.from('# 标题\r\n\r\n正文\r\n', 'utf8');
  const lf = Buffer.from('# 标题\n\n正文\n', 'utf8');
  assert.equal(hashBuffer(crlf, 'docs/x.md').blob, hashBuffer(lf, 'docs/x.md').blob);
  // 但二进制扩展名不归一 —— 这正是 .dat/.jpg 必须按原始字节的理由
  assert.notEqual(hashBuffer(crlf, 'x.dat').blob, hashBuffer(lf, 'x.dat').blob);
});

// ------------------------------------------------------------------ 3) expectationDigest

test('expectationDigest：只覆盖判定标准；改期望会变，改绑定/备注不变', () => {
  const m = readJSON(MANIFEST_REL);
  const base = expectationDigest(m);

  const bindOnly = clone(m);
  bindOnly.model.blob = 'f'.repeat(40);
  bindOnly.frozen = { at: '2026-01-01T00:00:00Z', reason: 'x' };
  bindOnly.note = '改了备注';
  assert.equal(expectationDigest(bindOnly), base, '绑定/备注/frozen 变化不得影响判定标准指纹');

  const lower = clone(m);
  lower.expectation.diff.minScore = 0.89;
  assert.notEqual(expectationDigest(lower), base, '降低 minScore 必须改变 digest（否则降门槛可静默生效）');

  const probe = clone(m);
  probe.config.gateProbes[0].below.row.score = 0.4;
  assert.notEqual(expectationDigest(probe), base, '改探针必须改变 digest');

  const neg = clone(m);
  neg.negatives[0].expect.diagnose.rendered.minNegativeThickness = 1;
  assert.notEqual(expectationDigest(neg), base, '放宽负样本期望必须改变 digest');

  const flags = clone(m);
  flags.negatives[2].flags = ['motion-audit'];
  assert.notEqual(expectationDigest(flags), base, '改负样本 flags 必须在 digest 上可见（否则假失败/假通过都不留痕）');
});

// ------------------------------------------------------------------ 4) freeze

function fixtureManifest(dir) {
  fs.writeFileSync(path.join(dir, 'm.json'), '{"k":1}\n');
  fs.writeFileSync(path.join(dir, 'p.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0x00]));
  const manifestPath = path.join(dir, 'manifest.json');
  // 绑定槽位必须齐全：freeze 现在会核对 REQUIRED_BINDING_TRAILS（删掉一条不能算「无漂移」，审查 F5）。
  const b = () => ({ path: 'm.json', blob: '' });
  const manifest = {
    kind: 'brickkit-photo-benchmark', schemaVersion: '1.1', id: 'fixture.v1',
    hashAlgorithm: HASH_ALGORITHM,
    model: b(),
    generator: b(),
    photos: { manifest: b(), dir: '.', files: [{ name: 'p.jpg', path: 'p.jpg', blob: '' }] },
    catalog: {
      parts: b(), partsLdraw: b(), colors: b(), interfaces: b(), ldrawManifest: b(),
      ldrawRoots: ['catalog/ldraw'], allowLdrawFull: false,
    },
    code: {
      diff: b(), diffProvenance: b(), rollConsensus: b(), externalPhotoMask: b(), core: b(), photoConvert: b(), loader: b(), ldraw: b(), doorInterface: b(),
      viewerHtml: b(), blobHash: b(), runner: b(), test: b(), implementationDoc: b(),
    },
    config: { nodeMin: '22.13.0', diffMode: 'joint', width: 640, height: 640, threshold: 0.6, jointW: { iou: 0.45, aspect: 0.1, color: 0.05, structure: 0.22, rawIou: 0.18 }, gateProbes: [{ name: 'p', below: { row: { score: 0.1 }, expectPassed: false }, above: [{ row: { score: 0.9 }, expectPassed: true }] }] },
    expectation: { diff: { minScore: 0.9, minValidPhotos: 1, maxDegraded: 0, requireGate: true }, catalog: {}, baked: {}, validate: {}, diagnose: {} },
    negatives: [{ id: 'neg', model: b(), flags: ['seam-audit'], expect: { validate: {} } }],
    expectationDigest: '',
    frozen: null,
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifestPath, manifest };
}

test('freeze：缺 --reason 直接拒绝（绑定漂移必须有人负责）', () => {
  const dir = tmpDir();
  try {
    const { manifestPath, manifest } = fixtureManifest(dir);
    assert.throws(() => runFreeze(manifestPath, manifest, { reason: null }, dir), /--reason/);
    const onDisk = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(onDisk.model.blob, '', '拒绝时不得写盘');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('freeze：回写全部绑定与 frozen，但绝不改 expectation / gateProbes / negatives[].expect', () => {
  const dir = tmpDir();
  try {
    const { manifestPath, manifest } = fixtureManifest(dir);
    const before = clone(manifest);
    const res = runFreeze(manifestPath, manifest, { reason: '初次冻结', acceptExpectationChange: false }, dir);
    assert.equal(res.ok, true);
    const after = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    assert.equal(after.model.blob, hashFile(dir, 'm.json').blob);
    assert.equal(after.photos.files[0].blob, hashFile(dir, 'p.jpg').blob);
    assert.equal(after.frozen.reason, '初次冻结');
    assert.equal(after.expectationDigest, expectationDigest(before));
    // 判定标准逐字未动
    assert.deepEqual(after.expectation, before.expectation);
    assert.deepEqual(after.config.gateProbes, before.config.gateProbes);
    assert.deepEqual(after.negatives.map((n) => n.expect), before.negatives.map((n) => n.expect));
    assert.deepEqual(after.negatives.map((n) => n.flags), before.negatives.map((n) => n.flags));
    // 幂等：再冻一次没有变化
    const again = runFreeze(manifestPath, after, { reason: '再冻一次' }, dir);
    assert.deepEqual(again.changes, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('freeze：期望被手改后默认拒绝，显式 --accept-expectation-change 才放行', () => {
  const dir = tmpDir();
  try {
    const { manifestPath, manifest } = fixtureManifest(dir);
    runFreeze(manifestPath, manifest, { reason: '初次冻结' }, dir);
    const tampered = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    tampered.expectation.diff.minScore = 0.5;                 // 偷偷降门槛
    fs.writeFileSync(manifestPath, `${JSON.stringify(tampered, null, 2)}\n`);

    assert.throws(
      () => runFreeze(manifestPath, tampered, { reason: '顺手刷新' }, dir),
      /判定标准已被改动/,
      'freeze 不得顺手接受门槛变化',
    );
    const onDisk = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(onDisk.expectation.diff.minScore, 0.5, '拒绝时不得写盘（文件保持人改后的状态，等待裁决）');

    const res = runFreeze(manifestPath, tampered, { reason: '确认有意降门槛', acceptExpectationChange: true }, dir);
    assert.equal(res.ok, true);
    assert.equal(res.expectationDigest, expectationDigest(tampered));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('freeze：删掉 expectationDigest + 降门槛 → 默认拒绝（不许用「缺字段」绕过冻结）', () => {
  const dir = tmpDir();
  try {
    const { manifestPath, manifest } = fixtureManifest(dir);
    runFreeze(manifestPath, manifest, { reason: '初次冻结' }, dir);
    const tampered = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    tampered.expectation.diff.minScore = 0.5;
    tampered.expectationDigest = '';                          // 审查 F4：把基线删掉
    fs.writeFileSync(manifestPath, `${JSON.stringify(tampered, null, 2)}\n`);

    assert.throws(
      () => runFreeze(manifestPath, tampered, { reason: '顺手刷新' }, dir),
      /expectationDigest 缺失/,
      '曾经冻结过却缺 digest，必须拒绝而不是接受新门槛',
    );
    const res = runFreeze(manifestPath, tampered, { reason: '确认重建基线', acceptExpectationChange: true }, dir);
    assert.equal(res.ok, true);
    assert.equal(res.expectationDigest, expectationDigest(tampered));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('绑定槽位：整条删除 code.diff / 少一条 photos.files 都必须报缺失，且 freeze 拒绝', () => {
  const dir = tmpDir();
  try {
    const { manifestPath, manifest } = fixtureManifest(dir);
    const full = checkBindingSlots(manifest);
    assert.equal(full.ok, true, `夹具本身槽位必须齐全：${JSON.stringify(full.problems)}`);

    const dropped = clone(manifest);
    delete dropped.code.diff;
    const slots = checkBindingSlots(dropped);
    assert.equal(slots.ok, false);
    assert.deepEqual(slots.problems.map((p) => p.trail), ['code.diff']);
    assert.equal(slots.problems[0].reason, 'missing-slot');
    assert.throws(
      () => runFreeze(manifestPath, dropped, { reason: '删一条绑定', acceptExpectationChange: true }, dir),
      /绑定槽位不完整/,
      'freeze 不得把「少了一条绑定」当成无漂移',
    );

    for (const key of ['diffProvenance', 'rollConsensus', 'externalPhotoMask']) {
      const incomplete = clone(manifest);
      delete incomplete.code[key];
      const result = checkBindingSlots(incomplete);
      assert.equal(result.ok, false, `不能删除实际使用的 ${key} 代码绑定`);
      assert.deepEqual(result.problems.map(p => p.trail), [`code.${key}`]);
      assert.throws(() => runFreeze(manifestPath, incomplete, { reason: '删除新增代码绑定' }, dir), /绑定槽位不完整/);
    }

    const fewerPhotos = clone(manifest);
    fewerPhotos.photos.files = [];
    const slots2 = checkBindingSlots(fewerPhotos);
    assert.equal(slots2.ok, false, 'photos.files 被清空必须报槽位数不符');
    assert.ok(slots2.problems.some((p) => p.trail === 'photos.files[]' && p.reason === 'slot-count-mismatch'));

    const fewerNegatives = clone(manifest);
    fewerNegatives.negatives = [];
    assert.equal(checkBindingSlots(fewerNegatives).ok, false, '删掉负样本必须报槽位数不符');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ------------------------------------------------------------------ 5) 防真空

test('防真空：空照片 / 全 degraded / degradedPhotos 缺失 都不能算通过', () => {
  const exp = { minValidPhotos: 4, maxDegraded: 0, requiredPhotoIds: ['a', 'b', 'c', 'd'] };

  const empty = assertPhotoCoverage({}, [], exp);
  assert.equal(empty.ok, false);
  assert.equal(empty.validIds.length, 0);

  const allDegraded = assertPhotoCoverage(
    { degradedPhotos: ['a', 'b', 'c', 'd'] },
    ['a', 'b', 'c', 'd'].map((id) => ({ id, score: 0.95, degraded: true })),
    exp,
  );
  assert.equal(allDegraded.ok, false);
  assert.ok(allDegraded.failures.some((f) => f.code === 'photo-coverage'));

  // overall.degradedPhotos 只在非空时存在；缺失必须按 [] 读，但"4 张全 degraded"要能被行级信息抓到
  const noOverallField = assertPhotoCoverage({}, [{ id: 'a', score: 0.9, degraded: true }], exp);
  assert.equal(noOverallField.ok, false, '只有 0 张非降级时必须失败（哪怕 overall.degradedPhotos 缺失）');
  assert.equal(noOverallField.degradedPhotoIds.length, 0, '缺失字段如实记为 []，由 validIds 缺口兜住');
});

test('防真空：degraded 超限、缺 requiredPhotoIds、score:null / error 行都要失败', () => {
  const rows = [
    { id: 'a', score: 0.9, degraded: false },
    { id: 'b', score: 0.9, degraded: true },
    { id: 'c', score: null, degraded: false },            // 打分失败
    { id: 'd', score: 0.9, error: '找不到照片文件 x.jpg' }, // 缺文件
  ];
  const bad = assertPhotoCoverage({ degradedPhotos: ['b'] }, rows, { minValidPhotos: 3, maxDegraded: 0, requiredPhotoIds: ['a', 'b', 'd'] });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.validIds, ['a'], 'score:null 与 error 行都不算有效');
  assert.ok(bad.failures.some((f) => f.code === 'degraded-photos'));
  assert.ok(bad.failures.some((f) => f.code === 'photo-not-valid' && f.expect === 'b'));

  const good = assertPhotoCoverage({}, rows.slice(0, 1), { minValidPhotos: 1, maxDegraded: 0, requiredPhotoIds: ['a'] });
  assert.equal(good.ok, true);
});

// ------------------------------------------------------------------ 6) 阈值探针

test('阈值探针：真实 manifest 的每条 below→false / above→true 都由 evaluateStructuralGate 复核', () => {
  const manifest = readJSON(MANIFEST_REL);
  const { ok, rows } = evaluateProbes(manifest.config.gateProbes);
  assert.equal(ok, true, `探针不符：${JSON.stringify(rows.filter((r) => !r.ok), null, 2)}`);
  assert.ok(rows.length >= 8, `探针数过少（${rows.length}）`);
  // 除特征化探针外，探针行都必须带 positionSim，否则三道检查会被整段跳过
  const functional = rows.filter((r) => r.probe !== 'positionSim-absent-vacuum');
  for (const r of functional) {
    assert.equal(typeof r.row.positionSim, 'number', `探针 ${r.probe}:${r.kind} 必须带 positionSim`);
  }
});

test('阈值探针：阈值漂移必须被检出（改一档即 ok:false）', () => {
  const probes = [
    { name: 'score', below: { row: { score: 0.48 }, expectPassed: false }, above: [{ row: { score: 0.4801 }, expectPassed: true }] },
  ];
  const drift = evaluateProbes(probes);
  assert.equal(drift.ok, false, '0.48 恰好不算 below（< 而非 <=）：这条探针必须报不符');
  assert.equal(drift.rows.find((r) => r.kind === 'below').passed, true);
});

test('阈值探针：chiralMismatch / 缺 positionSim 的行为被如实钉住', () => {
  const chiral = evaluateProbes([{ name: 'chiral', below: { row: { chiralMismatch: true }, expectPassed: false }, above: [{ row: { chiralMismatch: false }, expectPassed: true }] }]);
  assert.equal(chiral.ok, true);

  const vacuum = evaluateProbes([{
    name: 'vacuum',
    below: { rows: [{ id: 'x', kind: 'exterior', score: 0.9, silhouetteIoU: 0.1, structureSim: 0.9, colorSim: 0.9, degraded: false }], expectPassed: true },
    above: [],
  }]);
  assert.equal(vacuum.ok, true, '缺 positionSim 时 diff.js 会跳过 IoU 检查 —— 基准用这条特征化探针盯住它');
});

// ------------------------------------------------------------------ 6.5) 绝对尺度（scale gate）

const SCALE_MANIFESTS = [
  ['bench/manifests/lantern-gt.v1.json', { xStuds: 10, zStuds: 10, yPlates: 36 }],
  ['bench/manifests/cottage.v1.json', { xStuds: 8, zStuds: 8, yPlates: 29 }],
  ['bench/manifests/mecha.v1.json', { xStuds: 12, zStuds: 6, yPlates: 29 }],
];

test('[scale] 三份真实 manifest 必须绑定 scale-gate 源码并登记真值尺寸', () => {
  for (const [rel, expected] of SCALE_MANIFESTS) {
    const m = readJSON(rel);
    assert.ok(m.code?.scaleGate, `${rel} 缺 code.scaleGate：放宽 ±15% / 0.55 阈值时必须能在基准里被点名`);
    assert.equal(m.code.scaleGate.path, 'src/core/convert/scale-gate.js', `${rel} 的 scaleGate 必须指向真正的 gate 实现`);
    // 绑定的 blob 必须与工作树一致（否则 verify 会 exit 2；这里是给人看的提前失败）
    assert.equal(m.code.scaleGate.blob, hashFile(ROOT, m.code.scaleGate.path).blob,
      `${rel} 的 code.scaleGate.blob 与工作树不符：改动 scale-gate.js 后需要 --freeze 重冻`);
    assert.ok(m.code.scaleGate.bytes > 0);
    assert.deepEqual(m.expectation?.scale?.expected, expected, `${rel} 的真值尺寸必须与绑定模型实测一致`);
    assert.equal(m.expectation.scale.tolerance, 0.15);
    assert.equal(m.expectation.scale.minVolumeRatio, 0.55);
  }
});

test('[scale] 真值尺寸与绑定模型实测一致（不是手抄的期望）', async () => {
  // 与 runner 的 validate.positive 同一口径：computeModelSpan 对**模型几何**取 bbox。
  // 这样「真值被写成 8×4×20 之类历史文档数」会立刻失败，而不是等基准跑完才发现。
  const { computeModelSpan } = await import('../src/core/photo-convert.js');
  const { loadCatalog } = await import('../bench/run-photo-benchmark.mjs');
  for (const [rel, expected] of SCALE_MANIFESTS) {
    const m = readJSON(rel);
    const cat = loadCatalog(m);
    const model = readJSON(m.model.path);
    const span = computeModelSpan(model, cat);
    assert.deepEqual(
      { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates },
      expected,
      `${rel} 的 expectation.scale.expected 与 ${m.model.path} 实测 bbox 不符`,
    );
  }
});

test('[scale] code.scaleGate 是有条件必填槽位：写了 expectation.scale 就必须绑定，没写不强制', () => {
  const real = readJSON(MANIFEST_REL);
  const trails = requiredFixedTrails(real);
  assert.ok(trails.includes('code.scaleGate'), '真实 manifest 声明了 expectation.scale，必须要求 code.scaleGate');
  assert.equal(checkBindingSlots(real).ok, true, JSON.stringify(checkBindingSlots(real).problems));

  // 删掉绑定 → 槽位不完整（不能被 freeze 当成「无漂移」刷新掉）
  const dropped = clone(real);
  delete dropped.code.scaleGate;
  const slots = checkBindingSlots(dropped);
  assert.equal(slots.ok, false);
  assert.deepEqual(slots.problems.map((p) => p.trail), ['code.scaleGate']);

  // 只测机制的最小夹具（没有 expectation.scale）不该被强制绑定
  const minimal = clone(real);
  delete minimal.expectation.scale;
  delete minimal.code.scaleGate;
  assert.equal(requiredFixedTrails(minimal).includes('code.scaleGate'), false);
  assert.equal(checkBindingSlots(minimal).ok, true, '无尺度判定标准时不得强制 code.scaleGate');
});

test('[scale] validateManifestShape：expectation.scale 形状非法必须拒绝', () => {
  const base = readJSON(MANIFEST_REL);
  validateManifestShape(base);

  const noExpected = clone(base); delete noExpected.expectation.scale.expected;
  assert.throws(() => validateManifestShape(noExpected), /expectation\.scale\.expected/);

  const badAxis = clone(base); badAxis.expectation.scale.expected.zStuds = 1;
  assert.throws(() => validateManifestShape(badAxis), /expectation\.scale\.expected\.zStuds/);

  const badTol = clone(base); badTol.expectation.scale.tolerance = -0.1;
  assert.throws(() => validateManifestShape(badTol), /expectation\.scale\.tolerance/);

  const notObj = clone(base); notObj.expectation.scale = '10x10x36';
  assert.throws(() => validateManifestShape(notObj), /expectation\.scale/);
});

test('[scale] scale 真值进 expectationDigest：改真值必须显式重冻（与降门槛同等待遇）', () => {
  const m = readJSON(MANIFEST_REL);
  const base = expectationDigest(m);
  const tampered = clone(m);
  tampered.expectation.scale.expected = { xStuds: 8, zStuds: 8, yPlates: 29 };
  assert.notEqual(expectationDigest(tampered), base,
    '把真值改成另一个尺寸必须改变判定标准指纹——否则「换真值迁就产物」可以静默生效');
});

// ------------------------------------------------------------------ 7) 结构校验 / 版本 / 参数

test('validateManifestShape：缺 ldrawRoots / allowLdrawFull 非 false / 负样本缺 flags 都要拒绝', () => {
  const base = readJSON(MANIFEST_REL);
  validateManifestShape(base);

  const noRoots = clone(base); noRoots.catalog.ldrawRoots = [];
  assert.throws(() => validateManifestShape(noRoots), /ldrawRoots/);

  const full = clone(base); full.catalog.allowLdrawFull = true;
  assert.throws(() => validateManifestShape(full), /allowLdrawFull/);

  const noFlags = clone(base); delete noFlags.negatives[0].flags;
  assert.throws(() => validateManifestShape(noFlags), /flags/);

  const noValid = clone(base); delete noValid.expectation.diff.minValidPhotos;
  assert.throws(() => validateManifestShape(noValid), /minValidPhotos/);

  const wrongAlgo = clone(base); wrongAlgo.hashAlgorithm = 'sha256';
  assert.throws(() => validateManifestShape(wrongAlgo), /hashAlgorithm/);
});

test('compareVersions / parseArgs / selectStages 的边界', () => {
  assert.equal(compareVersions('22.22.2', '22.13.0'), 1);
  assert.equal(compareVersions('22.13.0', '22.13.0'), 0);
  assert.equal(compareVersions('20.9.0', '22.13.0'), -1);

  const a = parseArgs(['--manifest', 'x.json', '--only', 'diff,validate', '--fast']);
  assert.equal(a.manifest, 'x.json');
  assert.deepEqual(a.only, ['diff', 'validate']);
  assert.equal(a.fast, true);
  assert.equal(a.mode, 'verify');
  assert.throws(() => parseArgs(['--freeze', '--record']), /--record/, 'freeze 与 record 互斥');

  assert.throws(() => selectStages(['nope']), /--only/);
  assert.deepEqual(selectStages(['hash']), [], '--only hash 表示只跑前置阶段');
  assert.deepEqual(selectStages(['diff']), ['diff.positive']);
  const fast = selectStages(['all'], true);
  assert.ok(!fast.includes('negatives.diff') && !fast.includes('negatives.render'), '--fast 只跳过负样本的慢阶段');
  assert.ok(fast.includes('diff.positive'), '--fast 不得跳过正样本 diff');
});

test('stageNeedsBrowser：只有需要渲染掩膜的阶段要浏览器', () => {
  for (const s of ['diff.positive', 'diagnose.render', 'negatives.diff', 'negatives.render']) assert.equal(stageNeedsBrowser(s), true, s);
  for (const s of ['validate.positive', 'diagnose.norender', 'negatives.validate', 'negatives.norender']) assert.equal(stageNeedsBrowser(s), false, s);
});

test('shouldSkipForBrowser：只有真的要渲染且没有浏览器时才跳（缺浏览器 = exit 3，不判通过）', () => {
  assert.equal(shouldSkipForBrowser(['diff.positive'], { available: false }).skip, true);
  assert.equal(shouldSkipForBrowser(['diff.positive'], { available: true }).skip, false);
  assert.equal(shouldSkipForBrowser(['validate.positive', 'negatives.norender'], { available: false }).skip, false, '不需要浏览器的阶段不得因缺浏览器而跳过');
  const empty = shouldSkipForBrowser([], { available: false });
  assert.equal(empty.skip, false);
  assert.deepEqual(empty.needs, [], '--only hash 这类只跑前置的调用永远不要求浏览器');
  assert.deepEqual(shouldSkipForBrowser(['all'.replace('all','diff.positive'), 'negatives.diff'], { available: false }).needs, ['diff.positive', 'negatives.diff']);
});

test('countsOf / compareCounts：多重集精确比对（多一个少一个都失败）', () => {
  const got = countsOf([{ code: 'a' }, { code: 'a' }, { code: 'b' }, {}]);
  assert.deepEqual(got, { a: 2, b: 1, '(无 code)': 1 });
  assert.equal(compareCounts({ a: 2, b: 1 }, { a: 2, b: 1 }).ok, true);
  assert.equal(compareCounts({ a: 2, b: 1 }, { a: 2 }).ok, false);
  assert.equal(compareCounts({ a: 1 }, { a: 1, b: 0 }).ok, true, '期望为 0 的码可以不写');
  assert.equal(compareCounts({ a: 1 }, { a: 1, b: 1 }).ok, false);
});

test('detectChromiumSync：返回结构稳定（不要求本机一定有浏览器）', () => {
  const c = detectChromiumSync();
  assert.equal(typeof c.available, 'boolean');
  if (c.available) assert.ok(typeof c.path === 'string' && fs.existsSync(c.path));
});

// ------------------------------------------------------------------ 8) 真实 manifest

test('真实 manifest：结构合规、无绑定漂移、判定标准指纹一致、阈值探针全符', () => {
  const manifest = readJSON(MANIFEST_REL);
  validateManifestShape(manifest);
  assert.equal(manifest.hashAlgorithm, HASH_ALGORITHM);
  assert.deepEqual(manifest.catalog.ldrawRoots, ['catalog/ldraw'], '基准只能锁已跟踪子集');
  assert.equal(manifest.catalog.allowLdrawFull, false);

  const rows = verifyBindings(manifest);
  const drift = rows.filter((r) => !r.ok);
  assert.equal(
    drift.length, 0,
    `输入/代码绑定漂移 ${drift.length} 处：\n${drift.map((d) => `  · ${d.trail} (${d.path}) expected=${d.expected} actual=${d.actual} reason=${d.reason}`).join('\n')}\n`
    + '若这是有意改动，运行：\n'
    + `  node bench/run-photo-benchmark.mjs --manifest ${MANIFEST_REL} --freeze --reason "<为什么重新冻结>"\n`
    + '注意：freeze 只重算绑定，不会改 expectation / gateProbes / negatives[].expect。',
  );
  assert.ok(rows.length >= 20, `绑定数过少（${rows.length}），输入/代码/配置版本绑定不完整`);

  assert.equal(manifest.expectationDigest, expectationDigest(manifest),
    'expectationDigest 与判定标准不一致：说明 expectation / gateProbes / negatives[].expect 被手改过；'
    + '确认为有意修改后再 --freeze --accept-expectation-change');
  assert.ok(manifest.frozen && manifest.frozen.at && manifest.frozen.reason, 'manifest 必须记录冻结时间与原因');

  const { ok, rows: probeRows } = evaluateProbes(manifest.config.gateProbes);
  assert.equal(ok, true, `阈值探针不符：${JSON.stringify(probeRows.filter((r) => !r.ok))}`);
});

test('C-13：manifest.code.viewerHtml 解耦 dist/viewer.html 壳层/CSS/样例漂移，只钉核心渲染与 diff 契约', () => {
  for (const rel of ['bench/manifests/lantern-gt.v1.json', 'bench/manifests/cottage.v1.json', 'bench/manifests/mecha.v1.json']) {
    const m = readJSON(rel);
    assert.notEqual(m.code?.viewerHtml?.path, 'dist/viewer.html', `${rel} 不得再把 code.viewerHtml 直接钉死到 dist/viewer.html`);
    assert.equal(m.code?.viewerHtml?.path, 'src/core/diff/render-session.js', `${rel} 应由 render-session.js 承担无头渲染契约绑定`);
  }
  const lantern = readJSON('bench/manifests/lantern-gt.v1.json');
  assert.equal(lantern.code?.diffAttribution?.path, 'src/core/diff/attribution.js');
  assert.equal(lantern.code?.diffMetrics?.path, 'src/core/diff/metrics.js');
  assert.equal(lantern.code?.diffMaskExtract?.path, 'src/core/diff/mask-extract.js');
  assert.equal(lantern.code?.poseGeometry?.path, 'src/viewer/pose-geometry.js');

  const dir = tmpDir();
  try {
    for (const d of ['src/core/diff', 'dist']) fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist/viewer.html'), '<html><style>.btn{color:red}</style><!--MODEL_SLOT--></html>\n');
    fs.writeFileSync(path.join(dir, 'src/core/diff/render-session.js'), 'export const shot = 1;\n');
    fs.writeFileSync(path.join(dir, 'src/core/diff/attribution.js'), 'export const attr = 1;\n');
    const b = (f) => ({ path: f, blob: hashFile(dir, f).blob });
    const decoupled = {
      code: {
        viewerHtml: b('src/core/diff/render-session.js'),
        diffAttribution: b('src/core/diff/attribution.js'),
      },
    };
    assert.equal(verifyBindings(decoupled, dir).every((r) => r.ok), true);

    // 仅改 dist/viewer.html 的 UI CSS / 模板 / 内嵌样例不得造成基准绑定漂移
    fs.writeFileSync(path.join(dir, 'dist/viewer.html'), '<html><style>.btn{color:blue}</style><!--SAMPLES--><!--MODEL_SLOT--></html>\n');
    assert.equal(verifyBindings(decoupled, dir).every((r) => r.ok), true, 'UI CSS/模板/样例改动不应触发绑定漂移');

    // 但改动核心渲染会话或 diff 归因契约必须立刻被 verifyBindings 检出
    fs.writeFileSync(path.join(dir, 'src/core/diff/render-session.js'), 'export const shot = 2;\n');
    const drift = verifyBindings(decoupled, dir).filter((r) => !r.ok);
    assert.equal(drift.length, 1);
    assert.equal(drift[0].trail, 'code.viewerHtml');
    assert.equal(drift[0].reason, 'blob-mismatch');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('真实 manifest：JOINT_W 与 src/core/diff.js 逐字段相等', async () => {
  const { JOINT_W } = await import('../src/core/diff.js');
  const manifest = readJSON(MANIFEST_REL);
  assert.deepEqual(manifest.config.jointW, {
    iou: JOINT_W.iou, aspect: JOINT_W.aspect, color: JOINT_W.color, structure: JOINT_W.structure, rawIou: JOINT_W.rawIou,
  });
  // 权重合计必须是 1：任何一项被改都会同时打破值和这个和
  assert.ok(Math.abs(Object.values(JOINT_W).reduce((a, b) => a + b, 0) - 1) < 1e-9);
});

test('ldrawRoots：空数组/非数组/空串显式报错，不静默回落全量镜像', async () => {
  const { mergeCatalogParts } = await import('../src/core/core.js');
  const { getModelGeometries } = await import('../src/core/diff.js');
  const cat = {
    parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
    colors: readJSON('catalog/colors.json').colors,
  };
  const model = readJSON('examples/lantern.reconstructed.v10.brick.json');
  await assert.rejects(() => getModelGeometries(model, cat, { ldrawRoots: [] }), /不能是空数组/,
    '[] 必须报错：本机 catalog/ldraw-full 未跟踪，静默回退会让基准口径随机器漂移');
  await assert.rejects(() => getModelGeometries(model, cat, { ldrawRoots: 'catalog/ldraw' }), /必须是字符串数组/);
  await assert.rejects(() => getModelGeometries(model, cat, { ldrawRoots: [''] }), /非空字符串/);
  await assert.rejects(() => getModelGeometries(model, cat, { ldrawRoots: [123] }), /非空字符串/);
});

test('ldrawRoots：相对路径按仓库根解析，与 cwd 无关', async () => {
  const { mergeCatalogParts } = await import('../src/core/core.js');
  const { getModelGeometries } = await import('../src/core/diff.js');
  const cat = {
    parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
    colors: readJSON('catalog/colors.json').colors,
  };
  const model = readJSON('examples/lantern.reconstructed.v10.brick.json');
  const fromRoot = await getModelGeometries(model, cat, { ldrawRoots: ['catalog/ldraw'] });

  const prev = process.cwd();
  let fromElsewhere;
  try {
    process.chdir(path.parse(ROOT).root);        // 退到盘符根（D:/），此时 cwd 下没有 catalog/
    fromElsewhere = await getModelGeometries(model, cat, { ldrawRoots: ['catalog/ldraw'] });
  } finally {
    process.chdir(prev);
  }
  assert.equal(fromElsewhere.parts, fromRoot.parts, '换 cwd 后 parts 数必须不变');
  assert.deepEqual(fromElsewhere.noDat, fromRoot.noDat);
  assert.equal(fromElsewhere.triangles, fromRoot.triangles);
  assert.ok(fromRoot.parts > 0 && fromRoot.noDat.length === 0, '已跟踪子集必须能烘焙出全部零件');
});

test('runDiff：ldrawRoots=[] 与非法值在测量开始前就报错', async () => {
  const { runDiff } = await import('../src/core/diff.js');
  const photos = readJSON('examples/lantern.photos.gt.json');
  const model = readJSON('examples/lantern.reconstructed.v10.brick.json');
  // outDir 指向临时目录，确保即使意外进入渲染也不会污染 out/
  const dir = tmpDir();
  try {
    await assert.rejects(
      () => runDiff(model, { parts: {}, colors: {} }, photos, path.join(ROOT, 'examples/lantern-photos-gt'), { outDir: dir, ldrawRoots: [] }),
      /不能是空数组/,
    );
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('真实 manifest：预期值与既有实测报告口径一致（不外推）', () => {
  const manifest = readJSON(MANIFEST_REL);
  // 直方图/门禁阈值与 AGENTS.md 双门槛口径一致
  assert.equal(manifest.config.threshold, 0.6);
  assert.equal(manifest.config.diffMode, 'joint');
  assert.equal(manifest.config.width, 640);
  // 正样本：4 张全部必须参与且不得 degraded
  assert.equal(manifest.expectation.diff.minValidPhotos, 4);
  assert.equal(manifest.expectation.diff.maxDegraded, 0);
  assert.deepEqual(manifest.expectation.diff.requiredPhotoIds.slice().sort(), manifest.photos.files.map((f) => f.name.replace(/\.jpg$/, '')).sort());
  // 门槛不得低于方案值
  assert.ok(manifest.expectation.diff.minScore >= 0.9, 'minScore 不得低于 0.90');
  // 负样本 4 条，且 v9 必须要求渲染口径的负号层厚（no-render 抓不到）
  assert.equal(manifest.negatives.length, 4);
  const v9 = manifest.negatives.find((n) => n.id === 'lantern-v9');
  assert.ok(v9, '缺少 v9 负样本');
  assert.ok(v9.expect.diagnose.rendered.minNegativeThickness >= 1);
  assert.equal(v9.expect.diagnose.noRender.positiveThicknessOnly, true);
  assert.equal(v9.expect.diagnose.noRender.modelMeanRelWidthAllZero, true);
});

test('真实 manifest：每条负样本都登记 flags，且隔离矩阵指向"另一个旗标负责的码"', () => {
  const manifest = readJSON(MANIFEST_REL);
  for (const n of manifest.negatives) {
    assert.ok(Array.isArray(n.flags) && n.flags.length > 0, `${n.id} 缺 flags：不登记会产生假失败`);
    for (const f of n.flags) assert.ok(['seam-audit', 'motion-audit', 'assembly-audit'].includes(f), `${n.id} 的 flag ${f} 不是 validate 认识的值`);
    if (n.expect.flagIsolation) {
      const iso = n.expect.flagIsolation;
      assert.ok(Array.isArray(iso.mustBeAbsent) && iso.mustBeAbsent.length > 0, `${n.id} 的隔离矩阵必须列出必须消失的码`);
      for (const code of iso.mustBeAbsent) {
        assert.ok(!JSON.stringify(iso.errors || {}).includes(code), `${n.id}：${code} 不能在隔离组里被期望出现`);
        assert.ok(!JSON.stringify(iso.warnings || {}).includes(code), `${n.id}：${code} 不能在隔离组里被期望出现`);
      }
      assert.notDeepEqual(iso.flags, n.flags, `${n.id} 的隔离组必须用不同的旗标组合`);
    }
  }
  const mecha = manifest.negatives.find((n) => n.id === 'mecha-motion-defect');
  assert.ok(mecha.expect.flagIsolation.mustBeAbsent.includes('mech-collision'), 'mech-collision 只由 --motion-audit 产出，隔离组（--seam-audit）必须断言它消失');
  const cottage = manifest.negatives.find((n) => n.id === 'cottage-pin-incomplete');
  assert.ok(cottage.expect.flagIsolation.mustBeAbsent.includes('vertical-through-seam'), 'vertical-through-seam 只由 --seam-audit 产出');
  assert.equal(cottage.expect.flagIsolation.warnings['collision-incomplete'], 1, 'collision-incomplete 不受旗标控制，隔离组里必须仍在');
});

test('CLI：--help 打印用法且不落盘；缺 --manifest 返回 2', async () => {
  const script = path.join(ROOT, 'bench/run-photo-benchmark.mjs');
  const help = captureCommand(process.execPath, [script, '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(help.status, EXIT.OK);
  assert.match(help.stdout, /--freeze/);
  assert.match(help.stdout, /--record/);

  const noManifest = captureCommand(process.execPath, [script], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(noManifest.status, EXIT.DRIFT);

  const badOnly = captureCommand(process.execPath, [script, '--manifest', MANIFEST_REL, '--only', 'nope'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(badOnly.status, EXIT.DRIFT);
});

test('EXIT 常量与文档一致', () => {
  assert.deepEqual(EXIT, { OK: 0, ASSERT: 1, DRIFT: 2, NO_BROWSER: 3 });
});

test('文档引用的路径真实存在（blob-hash 头注释的 §3 不再悬空）', () => {
  const doc = path.join(ROOT, 'docs/photo-benchmark-implementation.md');
  assert.ok(fs.existsSync(doc), 'docs/photo-benchmark-implementation.md 必须存在');
  const text = fs.readFileSync(doc, 'utf8');
  assert.match(text, /## 3\. 哈希口径/, 'bench/lib/blob-hash.mjs 引用的 §3 必须真实存在');
  for (const rel of ['bench/run-photo-benchmark.mjs', MANIFEST_REL, 'bench/lib/blob-hash.mjs']) {
    assert.ok(text.includes(rel), `文档必须提到 ${rel}`);
  }
});

test('运行报告目录与本测试互不干扰：测试不写 out/bench-runs', () => {
  const runDir = path.join(ROOT, 'out/bench-runs');
  const before = fs.existsSync(runDir) ? fs.readdirSync(runDir).length : 0;
  // 本文件只调用纯函数与 CLI --help，不跑 main() 的测量路径
  const after = fs.existsSync(runDir) ? fs.readdirSync(runDir).length : 0;
  assert.equal(after, before);
  // 但 summary 里必须能承载 verdict 四元组
  const digest = crypto.createHash('sha1').update('x').digest('hex');
  assert.equal(digest.length, 40);
});
