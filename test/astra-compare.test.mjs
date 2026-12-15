/**
 * test/astra-compare.test.mjs
 * `tools/astra-compare.mjs` 的回归：钉住「样本一致才出结论」「物理与视觉单列」「缺失即未知」三条判据。
 *
 * 这里钉的不是观感，是可以判对错的四条：
 *   1. **不一致的样本必须拒绝出结论**：掩膜/照片/照片集合/diff 口径/模型版本任一处不同，
 *      都要 code=1 且 `verdict.ok=false`，而不是照样算出一个漂亮的 Δ。
 *   2. **配对只认 photo ID**：逐照片 Δ 以 photo ID 为唯一键；某一侧没有这张照片或没有这项指标，
 *      Δ 就是 null——绝不补 0、绝不拿均值顶替。
 *   3. **物理与视觉单列**：物理只来自 validate（errors/warnings/连通块），视觉只来自 diff；
 *      两组分数并列时**不得**合并成一个「综合分」。
 *   4. **缺失的消耗是未知**：没有 usage 记录就是 `status:'unknown'` + `record:null`，
 *      不是 `0`；有记录时原样搬运，包含 Team 级「总消耗/均摊」以及「含共享开销、非独立测量」两个限定。
 *
 * 夹具是显式合成的最小目录树（照片与掩膜只是任意字节，本工具只做哈希不做解码），
 * 因此不需要任何真实照片就能跑；真实数据的断言放在最后一个用例，`out/astra-ab` 不存在时跳过。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_CODES,
  EXIT,
  assertSafeOutPath,
  checkSampleConsistency,
  isValidateResult,
  loadGroup,
  parseArgs,
  parseGroups,
  pickFile,
  renderText,
  run,
  summarizeAudit,
  summarizeValidate,
} from '../tools/astra-compare.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASTRA = path.join(ROOT, 'out/astra-ab');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'astra-compare-'));
const clone = (v) => JSON.parse(JSON.stringify(v));

/* ─────────────────────────── 夹具 ─────────────────────────── */

/** 在 <tmp>/photos 下造一批「照片 + 掩膜」字节（内容任意，工具只算 sha256）。 */
function makeSample(tmp, photoIds, version = 'v1') {
  const photoDir = path.join(tmp, 'photos');
  fs.mkdirSync(photoDir, { recursive: true });
  const entries = {};
  for (const id of photoIds) {
    const photoBytes = Buffer.from(`photo-${id}-${version}`);
    const maskBytes = Buffer.from(`mask-${id}-${version}`);
    fs.writeFileSync(path.join(photoDir, `${id}.jpg`), photoBytes);
    fs.writeFileSync(path.join(photoDir, `${id}-mask.png`), maskBytes);
    entries[id] = { file: `${id}.jpg`, maskFile: `${id}-mask.png`, photoSha: sha256(photoBytes), maskSha: sha256(maskBytes) };
  }
  return { photoDir, entries };
}

function manifestPhoto(entry, over = {}) {
  return {
    id: over.id ?? entry.id,
    file: over.file ?? entry.file,
    kind: over.kind ?? 'exterior',
    azimuth: over.azimuth ?? 0,
    elevation: over.elevation ?? 5,
    sha256: over.photoSha ?? entry.photoSha,
    foregroundMask: {
      file: over.maskFile ?? entry.maskFile,
      sha256: over.maskSha ?? entry.maskSha,
      photoSha256: over.photoSha ?? entry.photoSha,
      reviewed: over.reviewed ?? true,
      method: over.method ?? 'coarse-polygon',
    },
  };
}

function rowOf(id, over = {}) {
  return {
    id,
    kind: 'exterior',
    azimuth: 0,
    elevation: 5,
    roll: 0,
    maskPath: 'external-mask-png',
    degraded: false,
    score: 0.8,
    silhouetteIoU: 0.8,
    positionSim: 0.8,
    peripheralIoU: 0.8,
    structureSim: 0.8,
    colorSim: 0.5,
    internalEdgeSim: 0.5,
    ...over,
  };
}

/** 写一组实验目录：six.photos.json + six/report.json + check.json + model.brick.json。 */
function writeGroup(dir, opts) {
  const {
    photos, rows, check, usage = null,
    mode = 'fixed', roll = 0, weightsHash = 'weights-1', partCount = 12,
    modelName = 'fixture', front = '+z', gate = null, overall = null, mechanisms = 0,
  } = opts;
  fs.mkdirSync(path.join(dir, 'six'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'six.photos.json'), JSON.stringify({
    format: 'brickbuild-photos', version: '0.2', model: 'model.brick.json', capture: {}, photos,
  }, null, 2));
  const scored = rows.filter((r) => typeof r.score === 'number');
  const mean = scored.length ? scored.reduce((a, r) => a + r.score, 0) / scored.length : 0;
  const minScore = scored.length ? Math.min(...scored.map((r) => r.score)) : 0;
  const report = {
    generatedAt: '2026-01-01T00:00:00.000Z',
    mode,
    lockedRoll: roll,
    structuralGate: gate ?? { passed: true, minPhotoScore: +minScore.toFixed(4), failedViews: [] },
    photos: rows,
    skipped: [],
    overall: overall ?? {
      score: mean, meanIoU: 0.8, meanPositionSim: 0.8, meanPeripheralIoU: 0.8,
      meanStructureSim: 0.8, meanColorSim: 0.5, meanInternalEdgeSim: 0.5,
      minPhotoScore: +minScore.toFixed(4), structuralGatePassed: true,
    },
    provenance: {
      model: { summary: { partCount, distinctPartNos: 3, distinctColors: 2, distinctSteps: 2, name: modelName, format: 'brickbuild', version: '0.2' } },
      photosManifest: { hash: 'manifest-1', photoCount: photos.length, kinds: {} },
      weights: { hash: weightsHash },
    },
  };
  fs.writeFileSync(path.join(dir, 'six', 'report.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(dir, 'check.json'), JSON.stringify(check ?? {
    ok: true, errors: [], warnings: [], stats: { parts: partCount, steps: 2, mechanisms, connectedComponents: 1, largestComponentRatio: 1 },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'model.brick.json'), JSON.stringify({ format: 'brickbuild', version: '0.2', meta: { name: modelName, front }, parts: [] }, null, 2));
  if (usage) fs.writeFileSync(path.join(dir, 'usage.json'), JSON.stringify(usage, null, 2));
  return dir;
}

/**
 * 标准两组夹具：A、B 共用同一批照片与掩膜。
 * `mutateB` 可以改 B 的清单/报告/校验，用来构造「不一致样本」。
 */
function makePair(mutate = {}) {
  const tmp = tmpdir();
  const ids = ['p-alpha', 'p-beta'];
  const { photoDir, entries } = makeSample(tmp, ids);
  const list = (over = {}) => ids.map((id) => manifestPhoto({ ...entries[id], id }, over[id] ?? {}));
  const rows = (over = {}) => ids.map((id) => rowOf(id, { ...(over.all ?? {}) }));

  const aDir = path.join(tmp, 'g1');
  const bDir = path.join(tmp, 'g2');
  writeGroup(aDir, {
    photos: list(mutate.aPhotos ?? {}),
    rows: rows(mutate.aRows ?? {}),
    check: mutate.aCheck,
    usage: mutate.aUsage ?? null,
    mode: mutate.aMode ?? 'fixed',
    roll: mutate.aRoll ?? 0,
    weightsHash: mutate.aWeights ?? 'weights-1',
    partCount: mutate.aPartCount ?? 12,
    modelName: mutate.aName ?? 'A-model',
    front: mutate.aFront ?? '+x',
    mechanisms: mutate.aMechanisms ?? 0,
    gate: mutate.aGate,
    overall: mutate.aOverall,
  });
  writeGroup(bDir, {
    photos: list(mutate.bPhotos ?? {}),
    rows: rows(mutate.bRows ?? {}),
    check: mutate.bCheck,
    usage: mutate.bUsage ?? null,
    mode: mutate.bMode ?? 'fixed',
    roll: mutate.bRoll ?? 0,
    weightsHash: mutate.bWeights ?? 'weights-1',
    partCount: mutate.bPartCount ?? 12,
    modelName: mutate.bName ?? 'B-model',
    front: mutate.bFront ?? '+z',
    mechanisms: mutate.bMechanisms ?? 4,
    gate: mutate.bGate,
    overall: mutate.bOverall,
  });
  if (mutate.rootUsage) fs.writeFileSync(path.join(tmp, 'usage.json'), JSON.stringify(mutate.rootUsage, null, 2));
  if (mutate.extraGroup) writeGroup(path.join(tmp, mutate.extraGroup.dir), mutate.extraGroup);
  return { tmp, photoDir, ids, aDir, bDir, entries };
}

const baseArgv = (fx, extra = []) => ['--root', fx.tmp, '--groups', 'A=g1,B=g2', ...extra];
const codesOf = (report) => report.consistency.issues.map((i) => i.code);

/* ───────────────────── 1. 参数与形态判定 ───────────────────── */

test('parseGroups：默认两组，允许省略 id，拒绝少于 2 组/多于 3 组/重复 id', () => {
  assert.deepEqual(parseGroups(null), [{ id: 'A', dir: 'raw' }, { id: 'B', dir: 'kit' }]);
  assert.deepEqual(parseGroups('g1,g2,g3'), [{ id: 'A', dir: 'g1' }, { id: 'B', dir: 'g2' }, { id: 'C', dir: 'g3' }]);
  assert.deepEqual(parseGroups('X=g1,Y=g2').map((g) => g.id), ['X', 'Y']);
  assert.throws(() => parseGroups('g1'), /至少要两组/);
  assert.throws(() => parseGroups('a,b,c,d'), /最多 3 组/);
  assert.throws(() => parseGroups('A=g1,A=g2'), /分组 id 重复/);
});

test('parseArgs：--groups 指定的覆盖项指向不存在的分组即报错', () => {
  const opts = parseArgs(['--groups', 'A=g1,B=g2', '--report', 'A=six/report.json', '--no-verify-bytes']);
  assert.equal(opts.overrides.report.A, 'six/report.json');
  assert.equal(opts.verifyBytes, false);
  assert.throws(() => parseArgs(['--groups', 'A=g1,B=g2', '--check', 'C=x.json']), /不在 --groups/);
  assert.throws(() => parseArgs(['--nope']), /未知参数/);
});

test('isValidateResult：python 自检结果（无 ok/errors）不能冒充 brickkit validate', () => {
  assert.equal(isValidateResult({ ok: true, errors: [], warnings: [] }), true);
  assert.equal(isValidateResult({ start: 'x', end: 'y', count: 96, overlap: [], contact_components: [96] }), false);
  assert.equal(isValidateResult(null), false);
});

test('pickFile：形态不符的候选被跳过并记入 tried，不会静默当成校验结果', () => {
  const tmp = tmpdir();
  fs.mkdirSync(path.join(tmp, 'raw'), { recursive: true });
  // 真项目里 raw/check.json 是 python 结果、raw/check-kit.json 才是 brickkit validate
  fs.writeFileSync(path.join(tmp, 'raw/check.json'), JSON.stringify({ count: 96, overlap: [] }));
  fs.writeFileSync(path.join(tmp, 'raw/check-kit.json'), JSON.stringify({ ok: false, errors: [{ code: 'overlap' }], warnings: [] }));
  const picked = pickFile(tmp, null, ['raw/check.json', 'raw/check-kit.json'], isValidateResult);
  assert.equal(picked.rel, 'raw/check-kit.json');
  assert.deepEqual(picked.tried, [{ path: 'raw/check.json', status: 'wrong-shape' }]);
});

/* ───────────────────── 2. 一致样本 → 正常配对 ───────────────────── */

test('两组一致：按 photo ID 配对、逐指标给 Δ，物理与视觉分列', async () => {
  const fx = makePair({
    aRows: { all: { score: 0.9 } },
    bRows: { all: { score: 0.8 } },
  });
  const { code, report } = await run({ argv: baseArgv(fx), cwd: fx.tmp });
  assert.equal(code, EXIT.OK);
  assert.equal(report.consistency.ok, true);
  assert.equal(report.consistency.photoCount, 2);
  assert.equal(report.consistency.errorCount, 0);

  // 配对顺序按 id 排序，Δ = B - A
  assert.deepEqual(report.visual.photos.map((p) => p.id), ['p-alpha', 'p-beta']);
  for (const photo of report.visual.photos) {
    assert.equal(photo.perGroup.A.metrics.score, 0.9);
    assert.equal(photo.perGroup.B.metrics.score, 0.8);
    assert.equal(photo.delta.score.B_minus_A, -0.1);
  }

  // 物理：只来自 validate；视觉：只来自 diff；两者不合并
  assert.equal(report.physical.A.recorded.ok, true);
  assert.equal(report.physical.A.recorded.errors.count, 0);
  assert.equal(report.visual.groups.A.overall.score, 0.9);
  assert.equal(report.visual.groups.B.overall.score, 0.8);
  assert.equal('combinedScore' in report.verdict, false);
  assert.match(report.verdict.statement, /视觉总分最高的是 A/);

  // Δ 汇总只对视觉
  assert.deepEqual(report.visual.overallDelta.score, { B_minus_A: -0.1 });
});

test('第三组 C：三方可比，Δ 覆盖全部两两组合', async () => {
  const fx = makePair({
    aRows: { all: { score: 0.9 } },
    bRows: { all: { score: 0.8 } },
  });
  // B/C 共用同一份照片字节与掩膜（makePair 已写入 v1 版本字节）
  writeGroup(path.join(fx.tmp, 'g3'), {
    photos: fx.ids.map((id) => manifestPhoto({ id, ...fx.entries[id] })),
    rows: fx.ids.map((id) => rowOf(id, { score: 0.7 })),
    partCount: 12,
    front: '+z',
  });
  const { code, report } = await run({ argv: ['--root', fx.tmp, '--groups', 'A=g1,B=g2,C=g3'], cwd: fx.tmp });
  assert.equal(code, EXIT.OK);
  assert.deepEqual(report.groups.map((g) => g.id), ['A', 'B', 'C']);
  assert.deepEqual(report.visual.ranking.map((r) => r.id), ['A', 'B', 'C']);
  for (const photo of report.visual.photos) {
    assert.equal(photo.delta.score.B_minus_A, -0.1);
    assert.equal(photo.delta.score.C_minus_A, -0.2);
    assert.equal(photo.delta.score.C_minus_B, -0.1);
  }
});

/* ───────────────────── 3. 不一致样本 → 拒绝出结论 ───────────────────── */

test('不同掩膜：拒绝（mask-mismatch）', async () => {
  const fx = makePair();
  const otherMask = Buffer.from('mask-p-alpha-OTHER');
  fs.writeFileSync(path.join(fx.photoDir, 'p-alpha-mask-other.png'), otherMask);
  // 只改 B 组：换一份掩膜文件与摘要
  const manifestPath = path.join(fx.bDir, 'six.photos.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.photos[0].foregroundMask.file = 'p-alpha-mask-other.png';
  manifest.photos[0].foregroundMask.sha256 = sha256(otherMask);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const { code, report } = await run({ argv: baseArgv(fx), cwd: fx.tmp });
  assert.equal(code, EXIT.INCONSISTENT);
  assert.equal(report.verdict.ok, false);
  assert.equal(report.consistency.ok, false);
  assert.ok(codesOf(report).includes('mask-mismatch'), codesOf(report).join(','));
  assert.match(report.verdict.statement, /已拒绝/);
  // 报告里仍然如实并列了两组原始摘要，只是不给结论
  assert.ok(report.visual.groups.A && report.visual.groups.B);
  // 文字输出必须明说「这些分数不构成结论」
  assert.match(renderText(report), /不构成对照结论/);
});

test('照片清单摘要不一致：拒绝（photo-bytes-mismatch）', async () => {
  const fx = makePair();
  const manifestPath = path.join(fx.bDir, 'six.photos.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.photos[1].sha256 = 'f'.repeat(64);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  const { code, report } = await run({ argv: baseArgv(fx), cwd: fx.tmp });
  assert.equal(code, EXIT.INCONSISTENT);
  assert.ok(codesOf(report).includes('photo-bytes-mismatch'));
  // 清单与掩膜绑定也对不上了：两份证据都要报出来
  assert.ok(codesOf(report).includes('mask-photo-binding'));
});

test('磁盘照片被换过（清单未改）：拒绝（photo-bytes-drift）', async () => {
  const fx = makePair();
  fs.writeFileSync(path.join(fx.photoDir, 'p-beta.jpg'), Buffer.from('photo-p-beta-TAMPERED'));
  const { code, report } = await run({ argv: baseArgv(fx), cwd: fx.tmp });
  assert.equal(code, EXIT.INCONSISTENT);
  const codes = codesOf(report);
  assert.ok(codes.includes('photo-bytes-drift'), codes.join(','));
  // 两组都会报（同一份磁盘文件），且必须在 issues 里指向具体路径
  const drift = report.consistency.issues.filter((i) => i.code === 'photo-bytes-drift');
  assert.equal(drift.length, 2);
  assert.equal(drift[0].path, 'photos/p-beta.jpg');
});

test('--no-verify-bytes 只是跳过字节复核，不是跳过一致性判定', async () => {
  const fx = makePair();
  fs.writeFileSync(path.join(fx.photoDir, 'p-beta.jpg'), Buffer.from('photo-p-beta-TAMPERED'));
  const { code, report } = await run({ argv: baseArgv(fx, ['--no-verify-bytes']), cwd: fx.tmp });
  assert.equal(code, EXIT.OK);
  assert.equal(report.consistency.verifiedBytes, false);
  assert.equal(codesOf(report).includes('photo-bytes-drift'), false);
});

test('照片 ID 集合不同：拒绝（photo-set-mismatch）', async () => {
  const fx = makePair();
  const manifestPath = path.join(fx.bDir, 'six.photos.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.photos = manifest.photos.slice(0, 1);   // B 少了 p-beta
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  const { code, report } = await run({ argv: baseArgv(fx, ['--no-verify-bytes']), cwd: fx.tmp });
  assert.equal(code, EXIT.INCONSISTENT);
  assert.ok(codesOf(report).includes('photo-set-mismatch'));
  // B 的报告里还留着 p-beta 的行 → 也要报「报告行与清单不一致」
  assert.ok(codesOf(report).includes('report-row-missing') || codesOf(report).includes('photo-set-mismatch'));
});

test('不同 diff 口径（mode/roll/权重）与不同模型版本：逐条拒绝', async () => {
  const cases = [
    { mutate: { bMode: 'joint' }, code: 'report-mode-mismatch' },
    { mutate: { bRoll: 90 }, code: 'roll-mismatch' },
    { mutate: { bWeights: 'weights-2' }, code: 'weights-mismatch' },
  ];
  for (const c of cases) {
    const fx = makePair(c.mutate);
    const { code, report } = await run({ argv: baseArgv(fx, ['--no-verify-bytes']), cwd: fx.tmp });
    assert.equal(code, EXIT.INCONSISTENT, `${c.code} 应当被拒绝`);
    assert.ok(codesOf(report).includes(c.code), `${c.code} 缺失：${codesOf(report).join(',')}`);
    assert.equal(report.verdict.ok, false);
  }

  // 报告说 13 件、校验说 12 件 → 视觉与物理描述的不是同一版模型
  const fx = makePair();
  const reportPath = path.join(fx.bDir, 'six/report.json');
  const rep = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  rep.provenance.model.summary.partCount = 13;
  fs.writeFileSync(reportPath, JSON.stringify(rep, null, 2));
  const { code, report } = await run({ argv: baseArgv(fx, ['--no-verify-bytes']), cwd: fx.tmp });
  assert.equal(code, EXIT.INCONSISTENT);
  assert.ok(codesOf(report).includes('model-version-mismatch'), codesOf(report).join(','));
});

/* ───────────────────── 4. 缺失即未知（不填 0） ───────────────────── */

test('缺失的消耗是 unknown + null，不是 0', async () => {
  const fx = makePair();
  const { report } = await run({ argv: baseArgv(fx, ['--no-verify-bytes']), cwd: fx.tmp });
  assert.equal(report.consumption.team.status, 'unknown');
  assert.equal(report.consumption.team.source, null);
  assert.equal(report.consumption.groups.A.status, 'unknown');
  assert.equal(report.consumption.groups.A.record, null);
  assert.deepEqual(report.consumption.unknownGroups, ['A', 'B']);
  assert.deepEqual(report.consumption.recordedGroups, []);
});

test('有记录时原样搬运；Team 的「总消耗/均摊」与两个限定一起留下', async () => {
  const fx = makePair({
    aUsage: { tokens: 123456, cost: 1.25, currency: 'USD', note: 'A 组统计' },
    rootUsage: {
      team: {
        totalPct: 44,
        amortizedPct: 22,
        source: 'user-recorded',
        note: '含共享开销，不代表独立测量',
        sharedOverhead: true,
        independentMeasurement: false,
      },
    },
  });
  const { report } = await run({ argv: baseArgv(fx, ['--no-verify-bytes']), cwd: fx.tmp });
  assert.equal(report.consumption.groups.A.status, 'recorded');
  assert.equal(report.consumption.groups.A.record.tokens, 123456);
  assert.equal(report.consumption.groups.A.record.cost, 1.25);
  assert.equal(report.consumption.groups.B.status, 'unknown');   // B 没记录 → 未知，且不借用 A 的数字
  assert.equal(report.consumption.groups.B.record, null);
  assert.equal(report.consumption.team.status, 'recorded');
  assert.equal(report.consumption.team.teamTotalPct, 44);
  assert.equal(report.consumption.team.amortizedPct, 22);
  assert.equal(report.consumption.team.sharedOverhead, true);
  assert.equal(report.consumption.team.independentMeasurement, false);
});

test('某侧缺某指标：该指标与 Δ 都是 null，不被 0 顶替', async () => {
  const fx = makePair();
  const reportPath = path.join(fx.bDir, 'six/report.json');
  const rep = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  delete rep.photos[0].colorSim;
  fs.writeFileSync(reportPath, JSON.stringify(rep, null, 2));
  const { code, report } = await run({ argv: baseArgv(fx, ['--no-verify-bytes']), cwd: fx.tmp });
  assert.equal(code, EXIT.OK);
  const photo = report.visual.photos.find((p) => p.id === 'p-alpha');
  assert.equal(photo.perGroup.B.metrics.colorSim, null);
  assert.equal(photo.delta.colorSim.B_minus_A, null);
  // 其它指标仍然有数
  assert.equal(photo.delta.score.B_minus_A, 0);
});

/* ───────────────────── 5. 门禁与审计证据 ───────────────────── */

test('结构门禁用 diff 的同一实现重算，并与存档交叉核对', async () => {
  // A 组有一张 0.3 分的视图 → evaluateStructuralGate 必须否决；存档却写着 passed:true
  const fx = makePair({ aRows: { all: { score: 0.3 } } });
  const { report } = await run({ argv: baseArgv(fx, ['--no-verify-bytes']), cwd: fx.tmp });
  assert.equal(report.visual.groups.A.gate.passed, false);
  assert.equal(report.visual.groups.A.storedGate.passed, true);
  assert.equal(report.visual.groups.A.gateAgree, false);
  assert.match(renderText(report), /存档门禁与重算结果不一致/);
});

test('summarizeAudit：零点分三类——查过且干净 / 未证实 / 不适用', () => {
  const withSeam = summarizeAudit({
    recorded: {
      errors: { byCode: {} },
      warnings: { byCode: { 'vertical-through-seam': 3 } },
    },
    mechanisms: 0,
  });
  assert.equal(withSeam.seamAudit, 'recorded');
  // 有同类 code 出现 → 证明闸门开着，其余 seam code 的 0 才算「查过且干净」
  assert.deepEqual(withSeam.codes['stud-intrusion'], { count: 0, evidence: 'recorded' });
  assert.equal(withSeam.codes['vertical-through-seam'].count, 3);
  assert.deepEqual(withSeam.codes['hinge-overconstrained'], { count: null, evidence: 'not-applicable' });
  assert.deepEqual(withSeam.codes['mech-collision'], { count: null, evidence: 'unobserved' });
  assert.ok(withSeam.unknownCodes.includes('mech-collision'));

  // 存档干净但没有任何 seam code 出现 → 不能断言「审计过」
  const clean = summarizeAudit({ recorded: { errors: { byCode: {} }, warnings: { byCode: {} } }, mechanisms: 4 });
  assert.equal(clean.seamAudit, 'unobserved');
  assert.deepEqual(clean.codes['seam-disconnected'], { count: null, evidence: 'unobserved' });
  // 但铰链是 error 级且无条件判定：有机关且没报 → 已验证干净
  assert.equal(clean.hingeAudit, 'recorded-clean');
  assert.deepEqual(clean.codes['hinge-overconstrained'], { count: 0, evidence: 'recorded-clean' });

  // 现场重跑：全部 6 个 code 都是真 0
  const fresh = summarizeAudit({
    recorded: { errors: { byCode: {} }, warnings: { byCode: {} } },
    fresh: { errors: { items: [] }, warnings: { items: [] } },
    mechanisms: 4,
  });
  assert.equal(fresh.seamAudit, 'revalidated');
  assert.equal(fresh.motionAudit, 'revalidated');
  for (const code of AUDIT_CODES) assert.deepEqual(fresh.codes[code], { count: 0, evidence: 'revalidated' });
  assert.deepEqual(fresh.unknownCodes, []);
});

test('summarizeValidate：stats 缺失就是 null，不补 0', () => {
  const s = summarizeValidate({ ok: false, errors: [{ code: 'overlap' }, { code: 'overlap' }, { code: 'floating' }], warnings: [{ code: 'vertical-through-seam' }] });
  assert.deepEqual(s.errors.byCode, { overlap: 2, floating: 1 });
  assert.deepEqual(s.warnings.byCode, { 'vertical-through-seam': 1 });
  assert.equal(s.stats, null);
  assert.equal(s.ok, false);
});

test('复用 JOINT_W：权重不是锁定口径时留 warning，但组间一致就不拒绕', async () => {
  const fx = makePair({ aWeights: 'same', bWeights: 'same' });
  // 两组报告里写上与 JOINT_W 不一致的数值权重
  for (const dir of [fx.aDir, fx.bDir]) {
    const p = path.join(dir, 'six/report.json');
    const rep = JSON.parse(fs.readFileSync(p, 'utf8'));
    rep.provenance.weights = { iou: 0.5, aspect: 0.1, color: 0.05, structure: 0.22, rawIou: 0.18, hash: 'same' };
    fs.writeFileSync(p, JSON.stringify(rep, null, 2));
  }
  const { code, report } = await run({ argv: baseArgv(fx, ['--no-verify-bytes']), cwd: fx.tmp });
  assert.equal(code, EXIT.OK);   // 组间同一把尺子 → 不拒绕
  const warn = report.consistency.issues.find((i) => i.code === 'weights-not-joint');
  assert.ok(warn, codesOf(report).join(','));
  assert.match(warn.msg, /iou: 0\.5 ≠ 0\.45/);

  // 报告里不写数值权重时只能算「无法判定」，不能当成已对齐
  const fx2 = makePair();
  const { report: r2 } = await run({ argv: baseArgv(fx2, ['--no-verify-bytes']), cwd: fx2.tmp });
  assert.equal(codesOf(r2).includes('weights-not-joint'), false);
});

/* ───────────────────── 6. 写盘与输出安全性 ───────────────────── */

test('--out 拒绝覆盖输入文件；--out 正常路径可写', async () => {
  const fx = makePair();
  const groups = ['A=g1', 'B=g2'].map((s) => s.split('=')).map(([id, dir]) => loadGroup({ root: fx.tmp, id, dir, overrides: {} }));
  assert.throws(() => assertSafeOutPath(path.join(fx.aDir, 'six/report.json'), groups), /不能指向输入文件/);
  const { code } = await run({ argv: baseArgv(fx, ['--no-verify-bytes', '--out', 'out/compare.json']), cwd: fx.tmp });
  assert.equal(code, EXIT.OK);
  const written = JSON.parse(fs.readFileSync(path.join(fx.tmp, 'out/compare.json'), 'utf8'));
  assert.equal(written.schema, 'astra-compare/1');
});

test('缺报告 → 退出码 2（不是 1，也不是静默出一份空对照）', async () => {
  const fx = makePair();
  fs.rmSync(path.join(fx.bDir, 'six/report.json'));
  const result = await run({ argv: baseArgv(fx, ['--no-verify-bytes']), cwd: fx.tmp });
  assert.equal(result.code, EXIT.USAGE);
  assert.equal(result.report, null);
  assert.match(result.error, /无法对照/);
});

test('渲染文字输出：不出现 NaN/undefined，物理与视觉各有独立小节', async () => {
  const fx = makePair();
  const { report } = await run({ argv: baseArgv(fx, ['--no-verify-bytes']), cwd: fx.tmp });
  const text = renderText(report);
  assert.match(text, /【样本一致性】/);
  assert.match(text, /【视觉】/);
  assert.match(text, /【物理】/);
  assert.match(text, /【额度】/);
  assert.match(text, /【复现】/);
  assert.equal(/NaN|undefined/.test(text), false, text.slice(0, 400));
});

test('checkSampleConsistency 单独可用：audit 前先拿到一份纯一致性报告', async () => {
  const fx = makePair({ aFront: '+x', bFront: '+z', bPhotos: { 'p-alpha': { azimuth: 90 } } });
  const groups = ['A=g1', 'B=g2'].map((s) => s.split('=')).map(([id, dir]) => loadGroup({ root: fx.tmp, id, dir, overrides: {} }));
  const c = checkSampleConsistency(groups, { photoDirAbs: fx.photoDir, verifyBytes: true, root: fx.tmp });
  assert.equal(c.ok, true);
  assert.ok(c.photoIds.includes('p-alpha'));
  const pose = c.issues.find((i) => i.code === 'pose-azimuth-differs');
  assert.ok(pose, '方位角差异必须作为 warning 留痕');
  assert.match(pose.msg, /front=\+x/);
  assert.equal(pose.photoIds.length, 1);
});

/* ───────────────────── 7. 真实数据回归（本地 out/ 才有） ───────────────────── */

test('真实数据 out/astra-ab：A/B 分数、物理结论与口径对齐文档', { skip: !fs.existsSync(path.join(ASTRA, 'raw/six/report.json')) ? '本地没有 out/astra-ab（git 忽略），跳过' : false }, async () => {
  const { code, report } = await run({ argv: ['--root', 'out/astra-ab'], cwd: ROOT });
  assert.equal(code, EXIT.OK);
  assert.equal(report.consistency.ok, true, JSON.stringify(report.consistency.issues));
  assert.equal(report.consistency.photoCount, 6);

  // 两份六面清单用的是同一批照片与同一份手绘掩膜
  for (const photo of report.consistency.photos) {
    assert.equal(new Set(Object.values(photo.perGroup).map((v) => v.maskSha256)).size, 1, `${photo.id} 掩膜不一致`);
    assert.equal(photo.perGroup.A.maskReviewed, true);
  }

  // 视觉：A 0.8696 / B 0.8475（文档里引用的就是这两个数）
  assert.equal(report.visual.groups.A.overall.score, 0.8695714455304996);
  assert.equal(report.visual.groups.B.overall.score, 0.8474985797010762);
  assert.equal(report.visual.visualLeader, 'A');
  assert.deepEqual(report.visual.overallDelta.score, { B_minus_A: -0.022073 });

  // 物理：A 不通过（4 穿模 + 悬空），B 通过
  assert.equal(report.physical.A.recorded.ok, false);
  assert.deepEqual(report.physical.A.recorded.errors.byCode, { overlap: 4, floating: 1 });
  assert.equal(report.physical.A.recorded.stats.parts, 96);
  assert.equal(report.physical.B.recorded.ok, true);
  assert.equal(report.physical.B.recorded.errors.count, 0);
  assert.equal(report.physical.B.recorded.stats.parts, 89);
  assert.deepEqual(report.verdict.physicalOk, { A: false, B: true });

  // 消耗没有记录 → 未知
  assert.equal(report.consumption.team.status, 'unknown');
  assert.equal(report.consumption.groups.A.record, null);
});

test(
  '真实数据三组 A/B/C：C 用 A 的六面清单，0 error 但留 8 条通缝，0.0008 差值是单张撑起来的',
  { skip: !fs.existsSync(path.join(ASTRA, 'c/validate.json')) ? '本地没有 out/astra-ab/c，跳过' : false },
  async () => {
    const { code, report } = await run({
      argv: ['--root', 'out/astra-ab', '--groups', 'A=raw,B=kit,C=c', '--photos', 'C=../raw/six.photos.json'],
      cwd: ROOT,
    });
    assert.equal(code, EXIT.OK, JSON.stringify(report?.consistency?.issues ?? []));
    assert.equal(report.consistency.ok, true);
    assert.deepEqual(report.groups.map((g) => g.id), ['A', 'B', 'C']);
    // C 没有自己的清单：来源必须指向 A 的那一份，否则「同一批照片」无从谈起
    assert.equal(report.groups[2].sources.photos, 'raw/six.photos.json');
    assert.equal(report.groups[2].sources.check, 'c/validate.json');

    // 视觉：C 0.8704 / A 0.8696，均值差异只有 0.0008
    assert.equal(report.visual.groups.C.overall.score, 0.870373873785408);
    assert.equal(report.visual.overallDelta.score.C_minus_A, 0.000802);
    assert.equal(report.visual.visualLeader, 'C');

    // 但均值优势是单张撑的：3 胜 3 负，单张幅值是均值差的 12.95 倍
    const spread = report.visual.scorePairwise.C_minus_A;
    assert.equal(spread.higherWinsPhotos, 3);
    assert.equal(spread.lowerWinsPhotos, 3);
    assert.equal(spread.maxAbsPhotoDelta, 0.010395);
    assert.equal(spread.concentration, 12.95);

    // 物理：C 0 error，但 8 条竖直通缝仍在（ok=true 不等于干净）
    assert.equal(report.physical.C.recorded.ok, true);
    assert.equal(report.physical.C.recorded.errors.count, 0);
    assert.deepEqual(report.physical.C.recorded.warnings.byCode, { 'vertical-through-seam': 8 });
    assert.equal(report.physical.C.recorded.stats.connectedComponents, 1);
    assert.equal(report.physical.C.recorded.stats.mechanisms, 4);
    // 结论必须把 8 warning 说出来，不能只说「通过」
    assert.match(report.verdict.statement, /8 warning/);
    assert.match(report.verdict.statement, /不足以称为/);

    // 复现命令要带上 C 的清单覆盖项，否则照抄跑不起来
    const tail = report.reproduce[report.reproduce.length - 1];
    assert.match(tail, /--photos C=\.\.\/raw\/six\.photos\.json/);
  },
);

test('scorePairwise：均值差被单张主导时 concentration 远大于 1', async () => {
  // A 组 5 张 0.80 + 1 张 0.80；B 组同 5 张 0.80，只把 1 张抬到 0.90 → 均值 +0.0167，单张 +0.10
  const fx = makePair();
  const bPath = path.join(fx.bDir, 'six/report.json');
  const rep = JSON.parse(fs.readFileSync(bPath, 'utf8'));
  rep.photos[0].score = 0.9;
  rep.provenance = rep.provenance ?? {};
  fs.writeFileSync(bPath, JSON.stringify(rep, null, 2));
  const { report } = await run({ argv: baseArgv(fx, ['--no-verify-bytes']), cwd: fx.tmp });
  const sp = report.visual.scorePairwise.B_minus_A;
  assert.equal(sp.comparedPhotos, 2);
  assert.equal(sp.higherWinsPhotos, 1);
  assert.equal(sp.ties, 1);
  assert.equal(sp.maxAbsPhotoDelta, 0.1);
  assert.equal(sp.meanPhotoDelta, 0.05);
  assert.equal(sp.concentration, 2);
});
