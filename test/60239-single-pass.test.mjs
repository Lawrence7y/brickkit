// test/60239-single-pass.test.mjs
//
// 单次独立优化周期（60239-single-pass-v2）专用最小测试。覆盖面刻意小，但每条都实跑：
//   · 参数：拒绝 --round / --remedy / --force 等绕过入口；preflight 拒绝 --freeze。
//   · reservation：checksum 自校验、损坏 fail-closed、删除后被 run-* 目录挡住（防重复尝试）。
//   · 固定 LDraw 根：闭包逐文件 sha256 + 两套 roots 差异检出。
//   · BOM / LDraw 导出 / 姿态能力探测：缺证据时明确失败，不凑绿。
//   · preflight 命令构造：无 --freeze / --record / --accept-expectation-change，且从不含生成器。
//   · 端到端 fixture（临时目录，绝不触碰真实 out/60239-single-pass-v2）：
//       生成器失败 → 退出 1 且 reservation 落盘；同一 fixture 二次启动 → 退出 2 且不再新建 run-*；
//       生成器缺失 → 退出 2 且不写 reservation；reservation 损坏 → 退出 2；
//       删除 reservation 但保留 run-* → 退出 2。
//
// 反例不消耗真实周期：所有端到端用例都把仓库根重定向到 os.tmpdir() 下的 fixture；
// resolveRepoRoot 只接受系统临时目录之下的沙箱，越界目标一律被明确拒绝——
// 这条判定只看目标路径本身，与仓库被放在哪里无关（隔离检出时仓库本身就在临时目录之下，
// 此时「拒绝仓库根」与「只允许临时目录之下」只能二选一，工具选了后者）。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  CYCLE, DEFAULT_OUT_ROOT, GENERATOR_REL, CONSTRAINTS_REL, VIEWS, SIX_AUDIT_CODES, ASSEMBLY_AUDIT_CODES,
  parseArgs, resolveRepoRoot, buildReservation, reservationChecksum, readReservationFile,
  writeReservationAtomic, evaluateAttemptGate, listRunDirs,
  reconcileBom, ldrawExportStats, probeLdrawPoseSupport, probeBookletPoseSupport,
  makeResolver, ldrawClosure, diffClosures, geometryDigest, canonicalSha,
  scanGeneratorSource, PROTECTED_FILES,
} from '../tools/60239-single-pass-evaluate.mjs';
import {
  buildCommands, assertSafeCommands, enumerateSourceFiles, enumerateTestFiles,
  BENCHMARK_FORBIDDEN_FLAGS, UNIT_TEST_FILES, BENCHMARK_MANIFEST,
  classifyNodeCommand, parseBenchmarkStdout, locateBenchmarkSummary, summarizeBenchmarkRun,
  SYNTAX_ALLOWED_FLAGS, PRELOAD_FLAGS, EVAL_FLAGS,
} from '../tools/60239-single-pass-preflight.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bk-60239-sp-'));

// ---------------------------------------------------------------- 1) 参数与沙箱

test('[SP-1] 参数：不接受 --round / --remedy / --force，只接受 --preflight-report', () => {
  assert.deepEqual(parseArgs([]), { preflightReport: null, help: false });
  assert.deepEqual(parseArgs(['--preflight-report', 'out/x/report.json']), { preflightReport: 'out/x/report.json', help: false });
  for (const bad of ['--round', '--remedy', '--force', '--force-reserve', '--reserve', '--reset', '--reservation']) {
    assert.throws(() => parseArgs([bad, 'initial']), /不提供|未知参数/, `${bad} 必须被拒绝`);
  }
  assert.throws(() => parseArgs(['--round=initial']), /未知参数/);
  assert.throws(() => parseArgs(['--whatever']), /未知参数/);
  assert.throws(() => parseArgs(['--preflight-report']), /缺少取值/);
});

const tmpRoot = () => path.resolve(os.tmpdir());
/** 路径是否落在系统临时目录之下（与工具 resolveRepoRoot 的判定口径一致）。 */
const isUnderTmp = (p) => {
  const base = tmpRoot();
  const abs = path.resolve(p);
  return abs === base || abs.startsWith(base + path.sep);
};
/** 造一个**必然在系统临时目录之外**的路径：临时目录的同级兄弟，天然越界。 */
const outsideTmpPath = () => path.join(
  path.dirname(tmpRoot()),
  `bk-60239-sp-outside-${process.pid}-${Date.now().toString(36)}`,
);

test('[SP-2] 沙箱重定向：只允许 os.tmpdir() 之下，越界目标一律被拒绝（与仓库实际位置无关）', () => {
  const inside = tmp();
  const ok = resolveRepoRoot({ BRICKKIT_60239_SINGLE_PASS_SANDBOX: inside });
  assert.equal(ok.sandboxed, true);
  assert.equal(ok.root, path.resolve(inside));

  // 越界目标（系统临时目录之外）：必须被拒绝。这条断言不依赖仓库放在哪——
  // 隔离检出里仓库本身就在系统临时目录之下，那正是下一段要分情况说明的地方。
  const rejected = resolveRepoRoot({ BRICKKIT_60239_SINGLE_PASS_SANDBOX: outsideTmpPath() });
  assert.equal(rejected.sandboxed, false);
  assert.match(rejected.rejected, /必须位于系统临时目录/);

  // 真实仓库根：它在系统临时目录之外时必须被拒绝；它本身就在系统临时目录之下时
  // （隔离检出：仓库被整体复制到系统临时目录）按设计被接受——此时「拒绝仓库根」
  // 与「只允许临时目录之下」这两条规则只能二选一，工具选了后者，这里如实记录。
  const realRoot = resolveRepoRoot({ BRICKKIT_60239_SINGLE_PASS_SANDBOX: ROOT });
  if (isUnderTmp(ROOT)) {
    assert.equal(realRoot.sandboxed, true);
    assert.equal(realRoot.root, path.resolve(ROOT));
  } else {
    assert.equal(realRoot.sandboxed, false);
    assert.match(realRoot.rejected, /必须位于系统临时目录/);
  }

  const plain = resolveRepoRoot({});
  assert.equal(plain.sandboxed, false);
  assert.equal(plain.root, ROOT);
});

// ---------------------------------------------------------------- 2) reservation

function freshOutRoot() {
  const root = tmp();
  const outRoot = path.join(root, DEFAULT_OUT_ROOT);
  fs.mkdirSync(outRoot, { recursive: true });
  return { root, outRoot, file: path.join(outRoot, '.reservation.json') };
}

test('[SP-3] reservation：checksum 覆盖内容；任一字段篡改 → malformed（fail-closed）', () => {
  const { file } = freshOutRoot();
  const payload = buildReservation({
    unique: 'u1', runDirRel: `${DEFAULT_OUT_ROOT}/run-u1`, createdAt: '2026-11-10T00:00:00.000Z',
    generator: { path: GENERATOR_REL, sha256: 'a'.repeat(64) },
    constraints: { path: CONSTRAINTS_REL, sha256: 'b'.repeat(64) },
    expectation: { path: 'docs/60239-fresh-expectation.json', sha256: 'c'.repeat(64) },
    ldrawRoots: { pinned: ['catalog/ldraw'], loaderDefault: ['catalog/ldraw-full', 'catalog/ldraw'] },
  });
  assert.equal(payload.checksum, reservationChecksum(payload));
  writeReservationAtomic(file, payload);
  assert.equal(readReservationFile(file).state, 'valid');

  const tampered = JSON.parse(fs.readFileSync(file, 'utf8'));
  tampered.attempt = 2;                                  // 想偷第二次尝试
  fs.writeFileSync(file, JSON.stringify(tampered, null, 2) + '\n');
  const r = readReservationFile(file);
  assert.equal(r.state, 'malformed');
  assert.match(r.reason, /checksum 不符/);

  fs.writeFileSync(file, '{ not json');
  assert.equal(readReservationFile(file).state, 'malformed');
});

test('[SP-4] 准入：有效 reservation 拒绝；缺失但已有 run-* 也拒绝；干净目录放行', () => {
  const { outRoot, file } = freshOutRoot();
  assert.deepEqual(evaluateAttemptGate({ reservationFile: file, outRootAbs: outRoot }), { allowed: true, code: null });

  fs.mkdirSync(path.join(outRoot, 'run-abc'));
  const consumed = evaluateAttemptGate({ reservationFile: file, outRootAbs: outRoot });
  assert.equal(consumed.allowed, false);
  assert.equal(consumed.code, 'attempt-already-consumed');
  assert.deepEqual(listRunDirs(outRoot), ['run-abc']);

  const payload = buildReservation({
    unique: 'x', runDirRel: `${DEFAULT_OUT_ROOT}/run-x`, createdAt: 't',
    generator: { path: GENERATOR_REL, sha256: null }, constraints: { path: CONSTRAINTS_REL, sha256: null },
    expectation: { path: 'docs/60239-fresh-expectation.json', sha256: null },
    ldrawRoots: { pinned: ['catalog/ldraw'], loaderDefault: ['catalog/ldraw-full', 'catalog/ldraw'] },
  });
  writeReservationAtomic(file, payload);
  assert.throws(() => writeReservationAtomic(file, payload), /EEXIST/, 'wx：绝不覆盖既有 reservation');
  const blocked = evaluateAttemptGate({ reservationFile: file, outRootAbs: outRoot });
  assert.equal(blocked.code, 'reservation-consumed');
});

// ---------------------------------------------------------------- 3) 固定 LDraw 根

function writeMiniRoot(dir, { studText, partText } = {}) {
  for (const d of ['parts', 'p']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, 'parts', '3001.dat'),
    partText ?? '0 Brick 2 x 4\n1 16 0 0 0 1 0 0 0 1 0 0 0 1 stud.dat\n');
  fs.writeFileSync(path.join(dir, 'p', 'stud.dat'), studText ?? '0 Stud\n3 16 0 0 0 1 0 0 0 1 0\n');
  return dir;
}

test('[SP-5] 闭包：逐文件 sha256；两套 roots 内容一致 → 0 差异，改一个字节 → 检出差异', () => {
  const a = writeMiniRoot(path.join(tmp(), 'a'));
  const b = writeMiniRoot(path.join(tmp(), 'b'));
  const ca = ldrawClosure({ starts: ['3001'], roots: [a] });
  const cb = ldrawClosure({ starts: ['3001'], roots: [b] });
  assert.equal(ca.missing.length, 0);
  assert.deepEqual(Object.keys(ca.files).sort(), ['p/stud.dat', 'parts/3001.dat']);
  assert.equal(typeof ca.files['parts/3001.dat'], 'string');
  assert.equal(ca.files['parts/3001.dat'], sha256(fs.readFileSync(path.join(a, 'parts', '3001.dat'))));
  assert.equal(ca.digest, cb.digest);
  assert.deepEqual(diffClosures(ca, cb), []);

  const c = writeMiniRoot(path.join(tmp(), 'c'), { studText: '0 Stud changed\n3 16 0 0 0 1 0 0 0 1 0\n' });
  const cc = ldrawClosure({ starts: ['3001'], roots: [c] });
  const d = diffClosures(ca, cc);
  assert.equal(d.length, 1);
  assert.equal(d[0].path, 'p/stud.dat');
  assert.notEqual(d[0].pinned, d[0].other);

  const missing = ldrawClosure({ starts: ['9999'], roots: [a] });
  assert.deepEqual(missing.missing, ['9999.dat']);
});

test('[SP-6] 闭包：固定根缺件而默认根有 → 固定根侧 missing 明确报出（不静默换源）', () => {
  const pinned = path.join(tmp(), 'pinned');
  const full = writeMiniRoot(path.join(tmp(), 'full'));
  writeMiniRoot(pinned);
  fs.rmSync(path.join(pinned, 'p', 'stud.dat'));
  const cp = ldrawClosure({ starts: ['3001'], roots: [pinned] });
  const cf = ldrawClosure({ starts: ['3001'], roots: [full] });
  assert.deepEqual(cp.missing, ['stud.dat']);
  assert.equal(cf.missing.length, 0);
  const d = diffClosures(cp, cf);
  assert.equal(d.some((x) => x.path === 'p/stud.dat' && x.pinned === null), true);
});

test('[SP-7] makeResolver 与 loader 同口径：大小写/反斜杠归一，越界拒绝', () => {
  const root = writeMiniRoot(path.join(tmp(), 'r'));
  const resolve = makeResolver([root]);
  assert.ok(resolve('PARTS\\3001.DAT'));
  assert.equal(resolve('../../etc/passwd'), null);
  assert.equal(resolve('nope.dat'), null);
});

// ---------------------------------------------------------------- 4) BOM / LDraw / 姿态探测

test('[SP-8] BOM 对账：完全一致 pass；缺一件 / 多一件都 fail 并给精确 (件号,颜色)', () => {
  const bom = { parts: [{ ldraw: '3001', color: 0, qty: 2 }, { ldraw: '3023', color: 4, qty: 1 }] };
  const model = (parts) => ({ parts });
  const ok = reconcileBom(bom, model([
    { part: '3001', color: 0 }, { part: '3001', color: 0 }, { part: '3023', color: 4 },
  ]));
  assert.equal(ok.pass, true);
  assert.equal(ok.expectedInstances, 3);
  assert.equal(ok.modelInstances, 3);

  const missing = reconcileBom(bom, model([{ part: '3001', color: 0 }, { part: '3023', color: 4 }]));
  assert.equal(missing.pass, false);
  assert.deepEqual(missing.missing, [{ key: '3001/0', expected: 2, actual: 1 }]);

  const extra = reconcileBom(bom, model([
    { part: '3001', color: 0 }, { part: '3001', color: 0 }, { part: '3023', color: 4 }, { part: '3023', color: 4 },
  ]));
  assert.equal(extra.pass, false);
  assert.deepEqual(extra.extra, [{ key: '3023/4', expected: 1, actual: 2 }]);
});

test('[SP-9] LDraw 导出：非法行 / 缺件号都判失败，不按「文件存在」凑绿', () => {
  const model = { parts: [{ part: '3001', color: 0 }, { part: '3023', color: 4 }] };
  const good = '0 FILE main.ldr\n1 0 0 0 0 1 0 0 0 1 0 0 0 1 3001.dat\n1 4 0 0 0 1 0 0 0 1 0 0 0 1 3023.dat\n';
  const s1 = ldrawExportStats(good, model);
  assert.equal(s1.pass, true);
  assert.equal(s1.type1Lines, 2);
  assert.deepEqual(s1.missingPartIds, []);

  const missingPart = ldrawExportStats('1 0 0 0 0 1 0 0 0 1 0 0 0 1 3001.dat\n', model);
  assert.equal(missingPart.pass, false);
  assert.deepEqual(missingPart.missingPartIds, ['3023']);

  const badLine = ldrawExportStats(`${good}9 garbage\n`, model);
  assert.equal(badLine.pass, false);
  assert.equal(badLine.badLineCount, 1);
  assert.equal(badLine.badLines[0].text, '9 garbage');
});

test('[SP-10] 姿态探测（LDraw）：导出忽略 pose → supported=false；消费 pose → true', () => {
  const cat = { parts: { 73200: { boxes: [] } } };
  const posed = [{ id: 'p1', part: '73200', pose: 'seated-v1' }];
  const ignoring = probeLdrawPoseSupport({ cat, posedParts: posed, lineOf: (p) => `part=${p.part}` });
  assert.equal(ignoring[0].supported, false);
  assert.equal(ignoring[0].identical, true);
  const honoring = probeLdrawPoseSupport({ cat, posedParts: posed, lineOf: (p) => `part=${p.part}|pose=${p.pose || 'stand'}` });
  assert.equal(honoring[0].supported, true);
});

test('[SP-10b] 姿态探测（运行时）：派生件字节 + 派生引用 + MPD 段内容，三者共同成立才算支持', async () => {
  const { toLDraw } = await import('../src/core/core.js');
  const { mergeCatalogParts } = await import('../src/core/core.js');
  const { toLDrawWithPose } = await import('../src/ldraw/derived-export.mjs');
  const { detectPoseExportRuntime, detectBookletPoseRuntime } = await import('../tools/60239-single-pass-evaluate.mjs');
  const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
  const ext = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts;
  // 唯一合并入口：`{...ext, ...curated}` 会把扩展目录里精选目录刻意不采用的近似几何
  // （boxes / studCells 等）整体漏进来，且被 catalog-merge 的唯一入口门禁拦下。
  const cat = { parts: mergeCatalogParts(ext, curated), colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors };
  const model = { format: 'brickbuild', meta: { name: 'pose-probe' }, parts: [
    { id: 'p1', part: '3001', color: 0, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
    { id: 'p2', part: '73200', color: 14, at: [4, 0, 0], rot: 0, up: '+y', pose: 'seated-v1', step: 2, allowFloat: true },
  ] };
  // 正例：真实导出（toLDrawWithPose 注入派生段）
  const withPose = toLDrawWithPose(model, cat, { toLDraw });
  assert.equal(withPose.ok, true);
  const good = detectPoseExportRuntime({ cat, model, ldrawText: withPose.text });
  assert.equal(good.supported, true, JSON.stringify(good.missing));
  assert.equal(good.entries[0].subfileExists, true);
  assert.equal(good.entries[0].lineUsesPose, true);
  assert.equal(good.artifact.ok, true);
  // 反例：站姿引用（toLDraw 不注入派生段）→ 段缺失，必须判不支持且给出可读原因
  const standing = toLDraw(model, cat);
  const bad = detectPoseExportRuntime({ cat, model, ldrawText: standing });
  assert.equal(bad.supported, false);
  assert.ok(bad.missing.some((m) => m.reason === 'pose-section-missing'), JSON.stringify(bad.missing));
  // 反例：缺派生件的件（76382 无 seated-v1 资产）→ pose-asset-missing
  const missingAssetModel = { ...model, parts: [{ id: 'p3', part: '76382', color: 14, at: [0, 0, 0], rot: 0, up: '+y', pose: 'seated-v1', step: 1 }] };
  const miss = detectPoseExportRuntime({ cat, model: missingAssetModel, ldrawText: '' });
  assert.equal(miss.supported, false);
  assert.ok(miss.missing.some((m) => m.reason === 'pose-asset-missing'));
  // booklet 运行时判据：真实 Booklet 按 pose 分键 → supported；空模型 → required:false
  const book = detectBookletPoseRuntime({ model });
  assert.equal(book.supported, true, JSON.stringify(book.checked));
  assert.equal(book.checked[0].distinct, true);
  const plain = detectBookletPoseRuntime({ model: { parts: [{ id: 'a', part: '3001', color: 0 }] } });
  assert.equal(plain.supported, true);
  assert.equal(plain.required, false);
});

test('[SP-11] 姿态探测（booklet）：认模板字符串与 poseGeometryKey() 两种缓存键写法，缺 pose 一律 false', () => {
  // 探测读「内联图纸宿主」的源码：该回调已从 main.js 抽到 booklet-host.js
  // （F22 行数预算收口），实现处随之迁移，探测目标同步改为那个文件。
  // 若仍读 main.js，会命中 sceneAdapter 的同名回调（签名恰好也含 pose），
  // 于是「实现丢了 pose」这种回归会被误判为通过 —— 那是假阳性，不是兼容。
  const real = probeBookletPoseSupport({
    mainSource: fs.readFileSync(path.join(ROOT, 'src/viewer/booklet-host.js'), 'utf8'),
    bookletSource: fs.readFileSync(path.join(ROOT, 'src/viewer/booklet.js'), 'utf8'),
  });
  // 现状：booklet-host.js 的 geometryFor 已收 pose，booklet 用 poseGeometryKey(part, code, pose) 建键
  // → 真支持。旧探测只认模板字符串，对它是假阴性（本会话实测并修正）。
  assert.equal(real.mainTakesPose, true, `geometryFor 参数：${real.mainGeometryForArgs}`);
  assert.equal(real.cacheKeyHasPose, true, `booklet 缓存键：${JSON.stringify(real.bookletCacheKey)}`);
  assert.equal(real.cacheKeyForm, 'poseGeometryKey()');
  assert.equal(real.supported, true);

  // 旧式缓存键（不含 pose）必须判不支持 —— fail-closed 的反例
  const losing = probeBookletPoseSupport({
    mainSource: 'load(m, p, { geometryFor: (part, color) => geomFor({ part, color }) })',
    bookletSource: 'makeGroup(part, code) { const key = `${part}|${code}`; }',
  });
  assert.equal(losing.supported, false);
  assert.equal(losing.mainTakesPose, false);
  assert.equal(losing.cacheKeyHasPose, false);

  // 调用了 poseGeometryKey，但参数里没有 pose → 仍必须判不支持
  const noPoseArg = probeBookletPoseSupport({
    mainSource: 'x(geometryFor: (part, color, pose) => 1)',
    bookletSource: 'const key = poseGeometryKey(part, code);',
  });
  assert.equal(noPoseArg.supported, false);

  const synthetic = probeBookletPoseSupport({
    mainSource: 'load(model, plan, { geometryFor: (part, color, pose) => geomFor({ part, color, pose }) });',
    bookletSource: 'makeGroup(part, code, pose) { const key = `${part}|${code}|${pose}`; }',
  });
  assert.equal(synthetic.supported, true);
  assert.equal(synthetic.cacheKeyForm, 'template-literal');
});

test('[SP-12] 烘焙摘要：键序无关、内容敏感（防「换几何但摘要不变」）', () => {
  const a = { data: { '3001|0': { groups: { 16: [0, 0, 0] } }, '3023|4': { groups: { 16: [1, 1, 1] } } }, notes: [], noDat: [], triangles: 2, parts: 2 };
  const b = { parts: 2, triangles: 2, noDat: [], notes: [], data: { '3023|4': { groups: { 16: [1, 1, 1] } }, '3001|0': { groups: { 16: [0, 0, 0] } } } };
  assert.equal(geometryDigest(a).digest, geometryDigest(b).digest);
  const c = { data: { '3001|0': { groups: { 16: [0, 0, 0.5] } }, '3023|4': { groups: { 16: [1, 1, 1] } } }, notes: [], noDat: [], triangles: 2, parts: 2 };
  assert.notEqual(geometryDigest(a).digest, geometryDigest(c).digest);
  assert.equal(canonicalSha({ b: 1, a: 2 }), canonicalSha({ a: 2, b: 1 }));
});

// ---------------------------------------------------------------- 5) preflight 命令构造

test('[SP-13] preflight：命令不含冻结/记录旗标，也从不包含生成器', () => {
  const { cmds, generator, generatorSpawned } = buildCommands({
    root: ROOT,
    syntaxFiles: ['tools/x.mjs'],
    fullFiles: ['test/a.test.mjs', 'test/b.test.mjs'],
    outDirRel: 'out/x',
  });
  assert.equal(generatorSpawned, false);
  assert.equal(generator.path, GENERATOR_REL);
  assert.deepEqual(assertSafeCommands(cmds).problems, []);
  const stages = cmds.map((c) => c.stage);
  assert.deepEqual(stages, ['syntax', 'unit', 'full', 'benchmark']);
  const flat = cmds.flatMap((c) => (c.kind === 'per-file' ? c.files.map((f) => c.argvFor(f)) : [c.argv]));
  const joined = flat.flat().join(' ');
  for (const bad of BENCHMARK_FORBIDDEN_FLAGS) assert.equal(joined.includes(bad), false, `不得出现 ${bad}`);
  assert.equal(joined.includes('gen-60239'), false, 'syntax 段只对生成器 --check，绝不 spawn 它去生成');
  assert.equal(joined.includes('60239-single-pass-evaluate.mjs'), false, 'preflight 不执行 runner');
  // syntax 必须逐文件（实测 node --check a b 只检查第一个文件）
  assert.equal(cmds[0].kind, 'per-file');
  assert.deepEqual(cmds[0].argvFor('a.mjs'), ['--check', 'a.mjs']);
  assert.equal(cmds[0].files.length, 1);
  assert.ok(cmds[3].argv.includes(BENCHMARK_MANIFEST));
  assert.equal(cmds[3].argv.includes('--freeze'), false);
  // preflight 必须跑**完整 verify**：带 --only 会把 diff/render/负样本阶段整段跳过。
  assert.equal(cmds[3].argv.includes('--only'), false, 'preflight 不得用 --only 缩减灯笼基准阶段');
  assert.equal(cmds[3].argv.includes('--record'), false);
  assert.equal(cmds[3].argv.includes('--fast'), false, '--fast 会跳过 v9 的 diff/渲染诊断');
});

// ---------------------------------------------------------------- 5b) 语法检查 vs 真实执行的分类器
//
// 事故背景（本文件就是该事故的回归门禁）：
//   out/60239-single-pass-v2/preflight-mwavzjvg-cca5b3e2/report.json 的 safety 里，
//   `node --check scripts/gen-60239-manual-v2.mjs` 被旧实现用「argv 含 --check」的子串规则
//   判成「preflight 不得执行生成器」→ 每条 syntax 命令都报违规、safety.ok 恒 false。
//   实测 Node v22.22.2：`node --check <file>` 只解析、不执行；但 `--check -r preload` 会先执行
//   preload，`node -e "import(...)"` 则是真实执行。分类器必须区分这三件事。

test('[SP-13a] 分类器正例：node --check <生成器> = 纯语法检查（不执行），不得被判违规', () => {
  const cls = classifyNodeCommand(['--check', GENERATOR_REL]);
  assert.equal(cls.mode, 'syntax-check');
  assert.equal(cls.executes, false);
  assert.deepEqual(cls.targets, [GENERATOR_REL]);
  assert.deepEqual(cls.preload, []);
  assert.deepEqual(cls.evalTokens, []);
  // -c 是 --check 的别名
  assert.equal(classifyNodeCommand(['-c', 'src/core/core.js']).mode, 'syntax-check');
  // 真实命令构造不能因此被判违规（事故的直接复现）
  const { cmds } = buildCommands({
    root: ROOT, syntaxFiles: [GENERATOR_REL], fullFiles: ['test/a.test.mjs'], outDirRel: 'out/x',
  });
  const safety = assertSafeCommands(cmds);
  assert.deepEqual(safety.problems, [], `--check 生成器不应报违规：${JSON.stringify(safety.problems)}`);
  assert.equal(safety.ok, true);
  const syntaxEntry = safety.classified.find((c) => c.stage === 'syntax');
  assert.equal(syntaxEntry.mode, 'syntax-check');
  assert.equal(syntaxEntry.executes, false);
});

test('[SP-13b] 分类器反例：--check 只要带预加载就是真实执行（本机实测 PRELOAD-RAN）', () => {
  for (const flag of ['-r', '--require', '--import', '--loader']) {
    const cls = classifyNodeCommand(['--check', flag, './pre.mjs', 'target.mjs']);
    assert.equal(cls.mode, 'exec', `${flag} 必须让 --check 失效为真实执行`);
    assert.equal(cls.executes, true);
    assert.ok(cls.preload.includes('./pre.mjs'), `${flag} 的取值必须被记录`);
    const safety = assertSafeCommands([{ stage: 'syntax', kind: 'per-file', files: ['target.mjs'], argvFor: () => ['--check', flag, './pre.mjs', 'target.mjs'] }]);
    assert.equal(safety.ok, false, `${flag} 预加载必须被拒绝`);
    assert.ok(safety.problems.some((p) => /预加载/.test(p.why)), JSON.stringify(safety.problems));
  }
  // = 形式的 --import 也不能漏
  const eqForm = classifyNodeCommand(['--check', '--import=./pre.mjs', 'target.mjs']);
  assert.equal(eqForm.mode, 'exec');
  assert.deepEqual(eqForm.preload, ['./pre.mjs']);
});

test('[SP-13c] 分类器反例：node -e / --eval / -p 动态 import 生成器 = 真实执行，必须拒绝', () => {
  const dynamicImport = `import('./${GENERATOR_REL}').then(() => {})`;
  for (const flag of ['-e', '--eval', '-p', '--print']) {
    const cls = classifyNodeCommand([flag, dynamicImport]);
    assert.equal(cls.mode, 'eval', `${flag} 必须被识别为内联求值`);
    assert.equal(cls.executes, true);
    const safety = assertSafeCommands([{ stage: 'full', kind: 'spawn', argv: [flag, dynamicImport] }]);
    assert.equal(safety.ok, false, `${flag} 内联求值必须被拒绝`);
    assert.ok(safety.problems.some((p) => /内联求值|动态 import/.test(p.why)), JSON.stringify(safety.problems));
  }
  // 没有静态脚本路径（targets 为空）也不能因此被当成安全
  const noTargets = classifyNodeCommand(['-e', '1+1']);
  assert.deepEqual(noTargets.targets, []);
  assert.equal(noTargets.mode, 'eval');
  // --check 与 -e 同时出现：Node 会报 exit 9，但分类器仍按「可执行」保守处理
  assert.equal(classifyNodeCommand(['--check', '-e', '1+1']).mode, 'eval');
  // 未知开关 + --check：保守按执行处理
  assert.equal(classifyNodeCommand(['--check', '--experimental-strip-types', 'a.mjs']).mode, 'exec');
});

test('[SP-13d] 分类器：非 syntax 段只允许 --test 与基准入口白名单；生成器/running runner 一律拒绝', () => {
  // 正例：test runner 与基准入口
  assert.equal(assertSafeCommands([{ stage: 'unit', kind: 'spawn', argv: ['--test', 'test/a.test.mjs'] }]).ok, true);
  assert.equal(assertSafeCommands([{ stage: 'benchmark', kind: 'spawn', argv: ['bench/run-photo-benchmark.mjs', '--manifest', BENCHMARK_MANIFEST] }]).ok, true);
  // 反例：直接 node 跑生成器（无 --check）
  const direct = assertSafeCommands([{ stage: 'full', kind: 'spawn', argv: [GENERATOR_REL] }]);
  assert.equal(direct.ok, false);
  assert.ok(direct.problems.some((p) => p.arg === GENERATOR_REL), JSON.stringify(direct.problems));
  // 反例：syntax 段跑成真实执行
  const syntaxExec = assertSafeCommands([{ stage: 'syntax', kind: 'per-file', files: ['a.mjs'], argvFor: () => ['a.mjs'] }]);
  assert.equal(syntaxExec.ok, false);
  assert.ok(syntaxExec.problems.some((p) => /纯 --check/.test(p.why)), JSON.stringify(syntaxExec.problems));
  // 反例：跑 runner
  const runner = assertSafeCommands([{ stage: 'benchmark', kind: 'spawn', argv: ['tools/60239-single-pass-evaluate.mjs'] }]);
  assert.equal(runner.ok, false);
  // 反例：benchmark 段加冻结旗标
  const freeze = assertSafeCommands([{ stage: 'benchmark', kind: 'spawn', argv: ['bench/run-photo-benchmark.mjs', '--freeze', '--reason', 'x'] }]);
  assert.equal(freeze.ok, false);
  assert.ok(freeze.problems.some((p) => BENCHMARK_FORBIDDEN_FLAGS.includes(p.arg)), JSON.stringify(freeze.problems));
  // 常量自洽：三组旗标不重叠，且 SYNTAX_ALLOWED_FLAGS 只有 --check
  assert.deepEqual([...SYNTAX_ALLOWED_FLAGS], ['--check']);
  assert.equal(PRELOAD_FLAGS.some((f) => EVAL_FLAGS.includes(f)), false);
});

test('[SP-13e] benchmark stdout 解析：多行 JSON / 报告行 / 空输出（旧实现 split().pop() 必然失败）', () => {
  // 真实形状：bench/run-photo-benchmark.mjs:1240 JSON.stringify(..., null, 2) 多行
  const realShaped = [
    '[bench] hash ok：27 个绑定全部匹配（槽位 27/27），jointW/expectationDigest 未漂移',
    '[bench] FAIL exit=2 code=bench-input-drift 用时 0.1s',
    '【报告】out/x/bench-runs/lantern-gt.v1-1/summary.json',
    JSON.stringify({
      ok: false, exitCode: 2, code: 'bench-input-drift', runId: 'lantern-gt.v1-1',
      runDir: 'out/x/bench-runs/lantern-gt.v1-1', summary: 'out/x/bench-runs/lantern-gt.v1-1/summary.json',
      failures: ['hash: binding:code.core'],
    }, null, 2),
  ].join('\n');
  const p = parseBenchmarkStdout(realShaped);
  assert.ok(p.json, '多行 JSON 必须能解析（旧实现 split(\\n).pop() 只拿到 "}"）');
  assert.equal(p.ok, false);
  assert.equal(p.code, 'bench-input-drift');
  assert.equal(p.exitCode, 2);
  assert.equal(p.runDir, 'out/x/bench-runs/lantern-gt.v1-1');
  assert.deepEqual(p.failures, ['hash: binding:code.core']);
  // 漂移路径只打印「报告：」行，没有 JSON —— 仍要能定位 summary
  const driftOnly = '[bench] 输入/配置/期望漂移：…\n[bench] 报告：out/y/summary.json\n';
  const d = parseBenchmarkStdout(driftOnly);
  assert.equal(d.json, null);
  assert.equal(d.reportPath, 'out/y/summary.json');
  // 空输出：如实 null，不臆造
  const empty = parseBenchmarkStdout('');
  assert.deepEqual([empty.json, empty.reportPath, empty.ok], [null, null, null]);
  // 非法 JSON 也不能抛
  assert.equal(parseBenchmarkStdout('[bench] 报告：x\n{ not json').json, null);
});

test('[SP-13f] summary 定位与阶段汇总：只认本轮 runDir，找不到时明确 none 而不拿历史 run 冒充', () => {
  const root = tmp();
  const runsDir = path.join(root, 'out/x/bench-runs');
  const runDir = path.join(runsDir, 'lantern-gt.v1-20260101');
  fs.mkdirSync(runDir, { recursive: true });
  const summaryAbs = path.join(runDir, 'summary.json');
  const summary = {
    verdict: { ok: true, exitCode: 0, code: 'ok', failures: [] },
    stages: [
      { name: 'hash', status: 'passed', assertions: [{ name: 'bindings.allMatch', ok: true }], metrics: { drift: [] } },
      { name: 'probes', status: 'passed', assertions: [] },
      { name: 'preflight', status: 'passed', assertions: [] },
      { name: 'validate.positive', status: 'passed', assertions: [{ name: 'validate.ok', ok: true }] },
      { name: 'diff.positive', status: 'failed', assertions: [{ name: 'diff.minScore', ok: false, expected: 0.9, actual: 0.81 }] },
    ],
  };
  fs.writeFileSync(summaryAbs, JSON.stringify(summary, null, 2));
  const relRun = path.relative(root, runDir).split(path.sep).join('/');
  const located = locateBenchmarkSummary({ root, benchRunsDir: runsDir, parsed: { runDir: relRun } });
  assert.equal(located.path, summaryAbs.split(path.sep).join(path.sep));
  assert.equal(located.source, 'stdout-json.runDir');
  const s = summarizeBenchmarkRun(summary);
  assert.deepEqual(s.measuredStages, ['validate.positive', 'diff.positive'], '前置阶段不算测量阶段');
  assert.deepEqual(s.failedAssertions, [{ stage: 'diff.positive', name: 'diff.minScore', expected: 0.9, actual: 0.81 }]);
  assert.equal(s.verdict.ok, true);

  // 空 runs-dir + 无 parsed 线索 → none（不编造）
  const emptyRoot = tmp();
  const none = locateBenchmarkSummary({ root: emptyRoot, benchRunsDir: path.join(emptyRoot, 'nope'), parsed: parseBenchmarkStdout('') });
  assert.deepEqual(none, { path: null, source: 'none' });
});

test('[SP-14] preflight：CLI 拒绝 --freeze（退出码 2，不执行任何阶段）', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/60239-single-pass-preflight.mjs'), '--freeze', '--reason', 'x'],
    { cwd: ROOT, encoding: 'utf8', shell: false, timeout: 120000 });
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.ok, false);
  assert.equal(out.code, 'bad-args');
  assert.match(out.error, /基准冻结只能由集成人显式执行/);
});

test('[SP-15] preflight：显式枚举 test 文件（不用 npm glob），聚焦列表真实存在', () => {
  const files = enumerateTestFiles(ROOT);
  assert.ok(files.length > 10, `test/*.test.mjs 枚举应远多于 10，实际 ${files.length}`);
  assert.ok(files.every((f) => f.startsWith('test/') && f.endsWith('.test.mjs')));
  assert.deepEqual([...files].sort(), files, '枚举必须排序（保证日志与命令稳定）');
  for (const f of UNIT_TEST_FILES) assert.equal(fs.existsSync(path.join(ROOT, f)), true, `聚焦测试缺失：${f}`);
  assert.ok(UNIT_TEST_FILES.includes('test/60239-single-pass.test.mjs'));
  const src = enumerateSourceFiles(ROOT);
  assert.ok(src.includes('tools/60239-single-pass-evaluate.mjs'));
  assert.ok(src.includes('tools/60239-single-pass-preflight.mjs'));
  assert.ok(!src.some((f) => f.includes('node_modules')), '不枚举 node_modules');
});

// ---------------------------------------------------------------- 6) 端到端 fixture（临时目录）

/**
 * 构造一个「就绪」fixture 仓库根：只包含 readiness() 检查的文件。
 * 生成器内容由调用方决定；所有端到端用例都在 os.tmpdir() 下，绝不触碰真实输出根。
 */
function makeFixture({ generatorSource = null } = {}) {
  const root = tmp();
  const write = (relPath, text) => {
    const abs = path.join(root, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    return abs;
  };
  write('catalog/parts.json', '{"parts":{},"colors":{}}\n');
  write('catalog/parts-ldraw.json', '{"parts":{}}\n');
  write('catalog/colors.json', '{"colors":{}}\n');
  write('catalog/ldraw/manifest.json', '{"files":{}}\n');
  write('examples/60239.bom.json', '{"parts":[]}\n');
  write('examples/60239.manual-constraints.v2.json', '{"fixture":true}\n');
  write('src/ldraw/loader.mjs', 'export const fixture = true;\n');
  write('src/core/core.js', 'export const fixture = true;\n');
  // 姿态能力探测要读这两个源码（readiness 会检查存在性）
  write('src/viewer/main.js', 'geometryFor: (part, color) => geomFor({ part, color })\n');
  write('src/viewer/booklet.js', 'const key = `${part}|${code}`;\n');
  write('cli/brickkit.mjs', 'process.exit(0);\n');
  write('build.mjs', 'console.log("fixture build");\n');
  const expectationBody = '{"fixture":"expectation"}\n';
  write('docs/60239-fresh-expectation.json', expectationBody);
  write('docs/60239-fresh-expectation.sha256', sha256(Buffer.from(expectationBody, 'utf8')));
  if (generatorSource !== null) write(GENERATOR_REL, generatorSource);
  return { root, write };
}

function runEvaluator(fixtureRoot, extraArgs = []) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/60239-single-pass-evaluate.mjs'), ...extraArgs], {
    cwd: ROOT, encoding: 'utf8', shell: false, timeout: 180000,
    env: { ...process.env, BRICKKIT_60239_SINGLE_PASS_SANDBOX: fixtureRoot },
  });
  let json = null;
  try { json = JSON.parse(r.stdout.trim()); } catch { json = null; }
  const hint = json ? '' : `\n--- status=${r.status} signal=${r.signal} ---\nstdout:\n${String(r.stdout).slice(0, 2000)}\nstderr:\n${String(r.stderr).slice(0, 2000)}`;
  return { ...r, json, hint };
}

const outRootOf = (fixtureRoot) => path.join(fixtureRoot, DEFAULT_OUT_ROOT);

test('[SP-16] fixture：生成器失败 → 退出 1、reservation 落盘、报告与日志齐备；二次启动退出 2 且不再新建 run-*', () => {
  const { root } = makeFixture({ generatorSource: 'process.stderr.write("fixture boom\\n"); process.exit(3);\n' });
  const first = runEvaluator(root);
  assert.equal(first.status, 1, `stderr: ${first.stderr}`);
  assert.ok(first.json, `stdout 必须是机器可读 JSON：${first.stdout}`);
  assert.equal(first.json.ok, false);
  assert.equal(first.json.attempted, true);
  assert.equal(first.json.cycle, CYCLE);
  assert.ok(first.json.failures.includes('generator-exit'), JSON.stringify(first.json.failures));

  const reservationFile = path.join(outRootOf(root), '.reservation.json');
  const reservationRaw = fs.readFileSync(reservationFile);
  const reservation = JSON.parse(reservationRaw.toString('utf8'));
  assert.equal(reservation.cycle, CYCLE);
  assert.equal(reservation.attempt, 1);
  assert.equal(reservation.maxAttempts, 1);
  assert.equal(reservation.remedy, false);
  assert.equal(reservation.force, false);
  assert.equal(reservation.checksum, reservationChecksum(reservation));

  const runDirs = listRunDirs(outRootOf(root));
  assert.equal(runDirs.length, 1);

  const report = JSON.parse(fs.readFileSync(path.join(outRootOf(root), runDirs[0], 'report.json'), 'utf8'));
  assert.equal(report.reservation.consumed, true);
  assert.equal(report.history.verdict, 'unchanged');
  assert.ok(fs.existsSync(path.join(root, report.generator.logs.stdout)), '生成器 stdout 日志必须落盘');
  assert.ok(fs.existsSync(path.join(root, report.generator.logs.stderr)), '生成器 stderr 日志必须落盘');
  assert.equal(report.renders, null, '生成失败时不得伪造 render 证据');
  assert.equal(report.validation, null, '生成失败时不得伪造 validate 证据');

  // 第二次启动：reservation 已耗用，拒绝且不再产生新的 run-* / 不改写 reservation
  const second = runEvaluator(root);
  assert.equal(second.status, 2, `stderr: ${second.stderr}`);
  assert.equal(second.json.code, 'reservation-consumed');
  assert.equal(second.json.attempted, false);
  assert.equal(listRunDirs(outRootOf(root)).length, 1);
  assert.equal(fs.readFileSync(reservationFile).equals(reservationRaw), true, 'reservation 不得被改写');
});

test('[SP-17] fixture：生成器退出 0 但不产出模型 → 退出 1（缺证据明确失败）', () => {
  const { root } = makeFixture({ generatorSource: 'process.stdout.write(JSON.stringify({ ok: true, parts: 0 }) + "\\n");\n' });
  const r = runEvaluator(root);
  assert.equal(r.status, 1, `stderr: ${r.stderr}`);
  assert.ok(r.json.failures.includes('model-missing'), JSON.stringify(r.json.failures));
  assert.equal(listRunDirs(outRootOf(root)).length, 1);
});

test('[SP-18] fixture：生成器 stdout 非法 JSON → 记 malformed 且不当作成功', () => {
  const { root } = makeFixture({ generatorSource: 'process.stdout.write("not json\\n");\n' });
  const r = runEvaluator(root);
  assert.equal(r.status, 1, `stderr: ${r.stderr}`);
  assert.ok(r.json.failures.includes('generator-stdout-malformed'), JSON.stringify(r.json.failures));
});

test('[SP-19] fixture：生成器缺失 → 退出 2 not-ready，且不消耗 reservation', () => {
  const { root } = makeFixture({ generatorSource: null });
  const r = runEvaluator(root);
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  assert.equal(r.json.code, 'not-ready');
  assert.equal(r.json.attempted, false);
  assert.ok(r.json.missing.some((m) => m.includes('gen-60239-manual-v2.mjs')), JSON.stringify(r.json.missing));
  assert.equal(fs.existsSync(path.join(outRootOf(root), '.reservation.json')), false, '未开始不得写 reservation');
  assert.deepEqual(listRunDirs(outRootOf(root)), []);
});

test('[SP-20] fixture：约束文件缺失也走 not-ready，不消耗尝试', () => {
  const { root } = makeFixture({ generatorSource: 'process.exit(0);\n' });
  fs.rmSync(path.join(root, 'examples/60239.manual-constraints.v2.json'));
  const r = runEvaluator(root);
  assert.equal(r.status, 2);
  assert.equal(r.json.code, 'not-ready');
  assert.ok(r.json.missing.some((m) => m.includes('manual-constraints.v2.json')));
  assert.equal(fs.existsSync(path.join(outRootOf(root), '.reservation.json')), false);
});

test('[SP-21] fixture：reservation 损坏 → 退出 2 reservation-malformed，不新建 run-*', () => {
  const { root } = makeFixture({ generatorSource: 'process.exit(0);\n' });
  const outRoot = outRootOf(root);
  fs.mkdirSync(outRoot, { recursive: true });
  fs.writeFileSync(path.join(outRoot, '.reservation.json'), JSON.stringify({ cycle: CYCLE, attempt: 2, checksum: 'deadbeef' }, null, 2));
  const r = runEvaluator(root);
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  assert.equal(r.json.code, 'reservation-malformed');
  assert.equal(r.json.attempted, false);
  assert.deepEqual(listRunDirs(outRoot), []);
});

test('[SP-22] fixture：删掉 reservation 但保留 run-* → 退出 2 attempt-already-consumed（删文件不能重开）', () => {
  const { root } = makeFixture({ generatorSource: 'process.exit(0);\n' });
  const outRoot = outRootOf(root);
  fs.mkdirSync(path.join(outRoot, 'run-old'), { recursive: true });
  const r = runEvaluator(root);
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  assert.equal(r.json.code, 'attempt-already-consumed');
  assert.deepEqual(listRunDirs(outRoot), ['run-old'], '不新建 run 目录');
});

test('[SP-23] fixture：runner 拒绝 --round / --force（退出 2，不写 reservation）', () => {
  const { root } = makeFixture({ generatorSource: 'process.exit(0);\n' });
  for (const flagArgs of [['--round', 'initial'], ['--remedy'], ['--force-reserve']]) {
    const r = runEvaluator(root, flagArgs);
    assert.equal(r.status, 2, `${flagArgs[0]} 应被拒绝；stderr: ${r.stderr}`);
    assert.equal(r.json.code, 'bad-args');
    assert.equal(fs.existsSync(path.join(outRootOf(root), '.reservation.json')), false);
  }
});

test('[SP-28] 生成器静态扫描：禁读旧模型/旧报告被检出；守卫字面量与注释不算命中', () => {
  const bad = scanGeneratorSource([
    "import fs from 'node:fs';",
    "const m = JSON.parse(fs.readFileSync('examples/60239.brick.json', 'utf8'));",
    "import('../scripts/gen-60239.mjs');",
  ].join('\n'));
  assert.ok(bad.forbiddenInputHits.includes('examples/60239.brick.json'), JSON.stringify(bad));
  assert.ok(bad.forbiddenImportHits.includes('scripts/gen-60239.mjs'), JSON.stringify(bad));

  const guarded = scanGeneratorSource([
    "// 读 examples/60239.brick.json 是禁止的（注释不应触发）",
    'const FORBIDDEN_OUT = ["examples/60239.brick.json", "examples/60239.fixed.brick.json"];',
    "const FORBIDDEN_INPUTS = ['out/60239-fresh-evaluation/'];",
    "import { createBuilder } from '../src/core/builder.js';",
  ].join('\n'));
  assert.deepEqual(guarded.forbiddenImportHits, []);
  assert.deepEqual(guarded.forbiddenInputHits, []);
});

test('[SP-29] 受保护清单覆盖历史 ledger / 评分锚 / 旧模型 / 基准 manifest', () => {
  for (const must of [
    'out/60239-fresh-evaluation/.round-ledger.json',
    'docs/60239-fresh-scoring-rubric.json', 'docs/60239-fresh-scoring-rubric.sha256',
    'docs/60239-fresh-expectation.json', 'docs/60239-fresh-expectation.sha256',
    'bench/manifests/lantern-gt.v1.json',
    'examples/60239.brick.json', 'examples/60239.fixed.brick.json',
  ]) {
    assert.ok(PROTECTED_FILES.includes(must), `受保护清单缺 ${must}`);
  }
  // 受保护文件的实际 sha256 与 expectation sidecar 一致（本周期不改写）
  const expect = path.join(ROOT, 'docs/60239-fresh-expectation.json');
  const anchor = path.join(ROOT, 'docs/60239-fresh-expectation.sha256');
  assert.equal(sha256(fs.readFileSync(expect)), fs.readFileSync(anchor, 'utf8').trim());
});

test('[SP-24] 结构常量：8 视角 / 六结构码 / 装配两码与 CLI 契约一致', () => {
  assert.deepEqual(VIEWS.map((v) => v.name), [
    'front', 'back', 'left', 'right', 'top', 'bottom', 'perspective', 'perspective-opposite',
  ]);
  assert.deepEqual([...SIX_AUDIT_CODES], [
    'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
    'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
  ]);
  assert.deepEqual([...ASSEMBLY_AUDIT_CODES], ['insertion-blocked', 'step-cantilever']);
  // 三个审计旗标必须同时出现在 runner 的 validate argv 里（源码断言，防回归退化）
  const src = fs.readFileSync(path.join(ROOT, 'tools/60239-single-pass-evaluate.mjs'), 'utf8');
  for (const flag of ['--seam-audit', '--motion-audit', '--assembly-audit']) {
    assert.ok(src.includes(`'${flag}'`), `runner 必须显式传 ${flag}`);
  }
  assert.equal(src.includes("'diff'"), false, 'runner 不得调用 diff（缺实拍不伪造视觉证据）');
});

// ---------------------------------------------------------------- 7) 端到端 fixture：完整产物链路 + 姿态缺口

/** 假 CLI：只为验证 runner 的产物契约与失败口径，绝不冒充真实 brickkit 结论。
 *  源码用行数组拼接（避免模板字符串里的 `\n` 转义在跨层写入时被折叠成真实换行）。 */
const FAKE_CLI = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  'const [cmd, ...rest] = process.argv.slice(2);',
  "const flag = (n) => { const i = rest.indexOf('-' + n); return i >= 0 ? rest[i + 1] : undefined; };",
  'const out = (o) => { process.stdout.write(JSON.stringify(o)); };',
  "const ensure = (f) => fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true });",
  'const NL = String.fromCharCode(10);',
  "if (cmd === 'validate') {",
  "  out({ ok: true, errors: [], warnings: [], info: [], stats: { declaredOverlaps: 0, connectedComponents: 1 } });",
  "} else if (cmd === 'render') {",
  "  const file = flag('o'); ensure(file);",
  '  fs.writeFileSync(file, Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), Buffer.alloc(2048, 7)]));',
  "  out({ ok: true, geom: 'ldraw', fallback: 0, fallbackKeys: [], noDat: [], ldraw: 1 });",
  "} else if (cmd === 'viewer') {",
  "  const model = JSON.parse(fs.readFileSync(rest[0], 'utf8'));",
  "  const file = flag('o'); ensure(file);",
  "  fs.writeFileSync(file, '<html><script>window.__BRICK_MODEL__=' + JSON.stringify(model) + '</script><script>window.__LDRAW_GEOM__={\"data\":{},\"noDat\":[],\"triangles\":0,\"parts\":0,\"notes\":[]}</script></html>');",
  "  out({ ok: true, geom: 'ldraw', ldraw: 0, noDat: [] });",
  "} else if (cmd === 'booklet') {",
  "  const file = flag('o'); ensure(file);",
  '  fs.writeFileSync(file, Buffer.alloc(30 * 1024, 1)); out({ ok: true, pages: 3, geom: \'ldraw\' });',
  "} else if (cmd === 'export-ldraw') {",
  "  const file = flag('o'); ensure(file);",
  "  const model = JSON.parse(fs.readFileSync(rest[0], 'utf8'));",
  "  const rows = model.parts.map((p) => ['1', p.color, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, p.part + '.dat'].join(' '));",
  "  fs.writeFileSync(file, ['0 FILE main.ldr', ...rows].join(NL) + NL);",
  "  out({ ok: true, format: 'ldr' });",
  "} else { out({ ok: false, error: 'unknown ' + cmd }); process.exit(2); }",
].join('\n');

/** 生成器 fixture：2 件 + 1 件非站姿（73200 seated-v1），用来触发姿态导出缺口。 */
const FAKE_GENERATOR = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  'const argv = process.argv.slice(2);',
  "const out = argv[argv.indexOf('--out') + 1];",
  'fs.mkdirSync(path.dirname(out), { recursive: true });',
  "const model = { format: 'brickbuild', meta: { name: 'fixture', allowCollision: [] }, parts: [",
  "  { id: 'p1', part: '3001', color: 0, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },",
  "  { id: 'p2', part: '3001', color: 0, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },",
  "  { id: 'p3', part: '73200', color: 14, at: [4, 0, 0], rot: 0, up: '+y', pose: 'seated-v1', step: 3 },",
  '] };',
  'fs.writeFileSync(out, JSON.stringify(model, null, 2));',
  'process.stdout.write(JSON.stringify({ ok: true, parts: 3, posed: 1 }));',
].join('\n');

function makePipelineFixture() {
  const { root, write } = makeFixture({ generatorSource: FAKE_GENERATOR });
  write('cli/brickkit.mjs', FAKE_CLI);
  write('catalog/parts.json', JSON.stringify({
    parts: {
      3001: { name: 'Brick 2x4', size: [2, 4], h: 3, ldrawOrigin: [0, 3, 0], studs: 8, kind: 'brick' },
      73200: { name: 'Minifig Legs', size: [2, 2], h: 6, ldrawOrigin: [0, 6, 0], studs: 0, kind: 'minifig', boxes: [[0, 2, 0, 6, 0, 2]] },
    },
    colors: { 0: { name: 'Black', hex: '#1b1b1b' }, 14: { name: 'Yellow', hex: '#f2cd37' } },
  }) + '\n');
  write('examples/60239.bom.json', JSON.stringify({ parts: [
    { ldraw: '3001', color: 0, qty: 2 }, { ldraw: '73200', color: 14, qty: 1 },
  ] }) + '\n');
  return { root, write };
}

test('[SP-25] fixture 全链路：8 视角 / viewer 一致性 / booklet+MPD 产出；姿态缺口 → 退出 1 且产物保留', () => {
  const { root } = makePipelineFixture();
  const r = runEvaluator(root);
  assert.equal(r.status, 1, `stderr: ${r.stderr}`);
  assert.ok(r.json, `stdout 必须是机器可读 JSON${r.hint}`);
  assert.equal(r.json.attempted, true);
  assert.equal(r.json.ok, false);

  const outRoot = outRootOf(root);
  const runDirs = listRunDirs(outRoot);
  assert.equal(runDirs.length, 1);
  const runDirAbs = path.join(outRoot, runDirs[0]);
  const report = JSON.parse(fs.readFileSync(path.join(runDirAbs, 'report.json'), 'utf8'));

  // 8 视角全部执行且产物有效
  assert.equal(report.renders.views.length, 8);
  assert.ok(report.renders.views.every((v) => v.exitCode === 0 && v.isPng && v.bytes >= 1024), JSON.stringify(report.renders.views));
  assert.equal(r.json.renders.length, 8);

  // viewer 内嵌一致性（deepStrictEqual + canonical hash + 件数）
  assert.equal(report.consistency.passed, true, JSON.stringify(report.consistency));
  assert.equal(report.consistency.deepEqual, true);
  assert.equal(report.consistency.hashEqual, true);
  assert.equal(report.consistency.partsEqual, true);

  // BOM 通过（fixture 件数一致）
  assert.equal(report.bom.pass, true, JSON.stringify(report.bom));

  // booklet 与 MPD 都已产出
  assert.equal(report.exports.booklet.exists, true);
  assert.ok(report.exports.booklet.bytes >= 20 * 1024);
  assert.equal(report.exports.ldraw.exists, true);
  assert.equal(report.exports.ldraw.pass, true, JSON.stringify(report.exports.ldraw));

  // 姿态缺口：LDraw 导出侧仍是站姿引用（假 CLI 只写 `<part>.dat`、没有 FILE 派生段）→ 必须明确失败。
  // booklet 侧现在是**运行时**判据（真调 Booklet.makeGroup 比对 mesh.geometry），
  // 真实 Booklet 已经按 pose 分键 → supported:true；不再用「读假 main.js 源码」判它。
  const gapCodes = (report.exports.poseGaps || []).map((g) => g.code).sort();
  assert.deepEqual(gapCodes, ['pose-unsupported-in-ldraw-export']);
  assert.equal(report.exports.poseProbes.booklet.supported, true, JSON.stringify(report.exports.poseProbes.booklet));
  assert.equal(report.exports.status, 'produced-with-pose-gap');
  assert.ok(report.failures.some((f) => f.kind === 'pose-unsupported-in-ldraw-export'));
  assert.equal(report.exitCode, 1);
  assert.equal(r.json.scored, false, 'runner 不填分数');

  // 报告里不含任何分数字段（不自评）
  const text = JSON.stringify(report);
  for (const banned of ['"finalScore"', '"rawScore"', '"qualified"']) {
    assert.equal(text.includes(banned), false, `report 不得含 ${banned}`);
  }

  // 日志完整：每步都有 stdout / stderr
  for (const label of ['generator', 'validate', 'viewer-export', 'booklet', 'export-ldraw', 'render-front', 'render-bottom']) {
    assert.ok(fs.existsSync(path.join(runDirAbs, 'logs', `${label}.stdout.txt`)), `缺 ${label}.stdout.txt`);
    assert.ok(fs.existsSync(path.join(runDirAbs, 'logs', `${label}.stderr.txt`)), `缺 ${label}.stderr.txt`);
  }
});

test('[SP-26] fixture：validate 报 warning / 装配审计非 0 → 退出 1（不按「validate 退出 0」放行）', () => {
  const { root, write } = makePipelineFixture();
  write('cli/brickkit.mjs', FAKE_CLI.replace(
    "out({ ok: true, errors: [], warnings: [], info: [], stats: { declaredOverlaps: 0, connectedComponents: 1 } });",
    "out({ ok: true, errors: [], warnings: [{ code: 'insertion-blocked', step: 2, msg: '这一步装不进去', parts: ['p2'] }], info: [], stats: { declaredOverlaps: 0, connectedComponents: 1 } });",
  ));
  const r = runEvaluator(root);
  assert.equal(r.status, 1, `stderr: ${r.stderr}`);
  const runDirAbs = path.join(outRootOf(root), listRunDirs(outRootOf(root))[0]);
  const report = JSON.parse(fs.readFileSync(path.join(runDirAbs, 'report.json'), 'utf8'));
  assert.equal(report.validation.assemblyAudit.total, 1);
  assert.deepEqual(report.validation.assemblyAudit.counts, { 'insertion-blocked': 1, 'step-cantilever': 0 });
  assert.ok(report.failures.some((f) => f.kind === 'assembly-audit-nonzero'));
  assert.ok(report.failures.some((f) => f.kind === 'validate-warnings'));
  assert.equal(report.ok, false);
});

test('[SP-27] fixture：缺 render 产物 / 非法 JSON / spawn 失败都记明确失败，而不是当作通过', () => {
  const { root, write } = makePipelineFixture();
  // render 退出 0 但不写文件；viewer 输出非法 JSON；booklet 进程退出非 0
  write('cli/brickkit.mjs', [
    "import fs from 'node:fs';",
    'const [cmd] = process.argv.slice(2);',
    'const out = (o) => process.stdout.write(JSON.stringify(o));',
    "if (cmd === 'validate') out({ ok: true, errors: [], warnings: [], info: [], stats: {} });",
    "else if (cmd === 'render') out({ ok: true, geom: 'ldraw', fallback: 0, fallbackKeys: [], noDat: [] });",
    "else if (cmd === 'viewer') process.stdout.write('not json');",
    "else if (cmd === 'booklet') process.exit(5);",
    "else if (cmd === 'export-ldraw') process.exit(0);",
    'else process.exit(2);',
  ].join('\n'));
  const r = runEvaluator(root);
  assert.equal(r.status, 1, `stderr: ${r.stderr}`);
  const runDirAbs = path.join(outRootOf(root), listRunDirs(outRootOf(root))[0]);
  const report = JSON.parse(fs.readFileSync(path.join(runDirAbs, 'report.json'), 'utf8'));
  const kinds = report.failures.map((f) => f.kind);
  assert.ok(kinds.includes('render-invalid'), JSON.stringify(kinds));
  assert.ok(kinds.includes('malformed-json'), JSON.stringify(kinds));
  assert.ok(kinds.includes('booklet-export') || report.gateFailures.some((g) => g.kind === 'booklet-export'));
  assert.ok(kinds.includes('booklet-invalid'));
  assert.ok(kinds.includes('ldraw-export-missing'));
  assert.equal(report.ok, false);
});
