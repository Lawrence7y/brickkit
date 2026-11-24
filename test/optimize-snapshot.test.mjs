// 优化快照 / 证据失效（src/core/optimize/snapshot.js）的聚焦测试。
//
// 只验证「内容绑定」这一条主线：任何语义输入变化都必须改变摘要，任何非语义变化（顺序、
// 目录位置、时间戳）都不得改变摘要；旧证据对着新快照必须逐项报出固定 code。
// 不渲染、不读真实照片、不依赖 cwd。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sha256Bytes, stableHash } from '../src/core/session-store.js';
import {
  DEFAULT_POLICY,
  EVIDENCE_CODES,
  OPTIMIZE_PROTOCOL,
  SNAPSHOT_SCHEMA,
  buildOptimizationSnapshot,
  invalidateEvidence,
  snapshotDigest,
} from '../src/core/optimize/index.js';

const sha = (text) => sha256Bytes(Buffer.from(text, 'utf8'));
const HEX64 = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------- 固定夹具

const model = () => ({
  meta: { name: 'snapshot-fixture' },
  parts: [
    { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
  ],
});

const photoSheet = () => ({
  photos: [
    {
      id: 'front',
      file: 'front.jpg',
      sha256: sha('front-bytes'),
      kind: 'front',
      azimuth: 0,
      elevation: 5,
      roll: 0,
      state: 'ready',
      subject: [0.1, 0.1, 0.8, 0.8],
      foregroundMask: { file: 'front.mask.png', sha256: sha('front-mask'), bytes: 128 },
      maskReviewed: true,
    },
    {
      id: 'right',
      file: 'right.jpg',
      sha256: sha('right-bytes'),
      kind: 'side',
      azimuth: 90,
      elevation: 5,
      roll: 0,
      state: 'ready',
      subject: [0.1, 0.1, 0.8, 0.8],
      foregroundMask: { file: 'right.mask.png', sha256: sha('right-mask'), bytes: 96 },
      maskReviewed: true,
    },
  ],
  skipped: [{ slot: 3, reason: 'duplicate' }, { slot: 1, reason: 'blurry' }],
  mechanisms: [{ id: 'door', type: 'hinge' }, { id: 'arm', type: 'slide' }],
});

const inventory = () => [
  { part: '3001', color: 4, qty: 2 },
  { part: '3020', color: '15', qty: 1 },
  { part: 3003, color: 1, qty: 4 },   // part 是数字，规范化时必须 String()
];

const fullInput = () => ({
  model: model(),
  photos: photoSheet(),
  photoFiles: [
    { file: 'front.jpg', sha256: sha('front-bytes'), bytes: 1024 },
    { file: 'right.jpg', sha256: sha('right-bytes'), bytes: 2048 },
  ],
  scale: { studsPerPixel: 0.0125 },
  inventory: inventory(),
  catalog: { partsSha: sha('parts'), colorsSha: sha('colors') },
  policy: { ...DEFAULT_POLICY },
  algorithm: { renderWidth: 320, minValidPhotos: 1, isolateSafeModules: true },
  objective: 'appearance',
});

const fullSnapshot = () => buildOptimizationSnapshot(fullInput());

/** 由快照反推「与快照同内容」的证据引用 */
const evidenceOf = (snap) => ({
  modelSha: snap.modelSha,
  photoSetHash: snap.photoSetHash,
  manifestDigest: snap.manifestDigest,
  maskDigests: snap.maskDigests.map((m) => ({ id: m.id, file: m.file, sha256: m.sha256 })),
  poseDigest: snap.poseDigest,
  scaleDigest: snap.scaleDigest,
  inventoryDigest: snap.inventoryDigest,
  catalogDigest: snap.catalogDigest,
  policyDigest: snap.policyDigest,
  algorithmDigest: snap.algorithmDigest,
});

// ---------------------------------------------------------------- 快照形状

test('快照字段齐全、digest 自洽且同一输入可重复', () => {
  const snap = fullSnapshot();

  assert.equal(snap.schema, SNAPSHOT_SCHEMA);
  assert.equal(snap.protocol, OPTIMIZE_PROTOCOL);
  assert.equal(snap.createdAt, null, '不自动 now()：createdAt 缺省必须是 null');
  assert.equal(snap.objective, 'appearance');
  assert.equal(snap.photoCount, 2);
  assert.equal(snap.inventoryCount, 3);

  for (const field of [
    'modelSha', 'photoSetHash', 'manifestDigest', 'poseDigest',
    'scaleDigest', 'inventoryDigest', 'catalogDigest', 'policyDigest', 'algorithmDigest',
  ]) {
    assert.match(snap[field], HEX64, `${field} 必须是 sha256 hex`);
  }
  assert.match(snap.digest, HEX64);
  assert.equal(snap.digest, snapshotDigest(snap), 'digest 必须是「除 digest 外全部字段」的稳定哈希');

  const again = fullSnapshot();
  assert.equal(again.digest, snap.digest, '同一输入必须得到同一快照');
  assert.deepEqual(again, snap);
});

test('createdAt 只透传输入，不自动生成', () => {
  const input = fullInput();
  input.createdAt = '2026-11-17T04:00:00.000Z';
  const snap = buildOptimizationSnapshot(input);
  assert.equal(snap.createdAt, '2026-11-17T04:00:00.000Z');
  assert.notEqual(snap.digest, fullSnapshot().digest, 'createdAt 属于快照内容');
});

test('掩膜摘要条目与审核状态', () => {
  const snap = fullSnapshot();
  assert.deepEqual(snap.maskDigests.map((m) => m.id), ['front', 'right']);
  assert.deepEqual(snap.maskDigests[0], {
    id: 'front', file: 'front.mask.png', sha256: sha('front-mask'), bytes: 128, reviewed: true,
  });
  assert.deepEqual(snap.maskReviewRevoked, []);
});

test('modelSha：缺省现算、现成值优先、无模型为 null', () => {
  assert.equal(buildOptimizationSnapshot({ model: model() }).modelSha, stableHash(model()));
  const fixed = 'f'.repeat(64);
  assert.equal(buildOptimizationSnapshot({ model: model(), modelSha: fixed }).modelSha, fixed);
  assert.equal(buildOptimizationSnapshot({}).modelSha, null);
});

test('缺省输入不抛错：全部字段落成 null / [] / 0', () => {
  const snap = buildOptimizationSnapshot();
  assert.equal(snap.schema, SNAPSHOT_SCHEMA);
  assert.equal(snap.createdAt, null);
  assert.equal(snap.objective, null);
  assert.equal(snap.modelSha, null);
  assert.equal(snap.photoSetHash, null);
  assert.equal(snap.manifestDigest, null);
  assert.deepEqual(snap.maskDigests, []);
  assert.deepEqual(snap.maskReviewRevoked, []);
  assert.equal(snap.poseDigest, null);
  assert.deepEqual(snap.poses, []);
  assert.equal(snap.scaleDigest, null);
  assert.equal(snap.scale, null);
  assert.equal(snap.inventoryDigest, null);
  assert.equal(snap.inventoryCount, null);
  assert.equal(snap.catalogDigest, null);
  assert.equal(snap.policyDigest, null);
  assert.equal(snap.algorithmDigest, null);
  assert.deepEqual(snap.photoFileDigests, []);
  assert.equal(snap.photoCount, 0);
  assert.deepEqual(snap.missingFiles, []);
  assert.match(snap.digest, HEX64);
  assert.equal(snap.digest, snapshotDigest(snap));

  // 非对象输入也不抛错
  assert.equal(buildOptimizationSnapshot(null).photoCount, 0);
  assert.equal(buildOptimizationSnapshot('nonsense').photoCount, 0);
});

// ---------------------------------------------------------------- 内容绑定

test('photoSetHash 按「file:sha256 行」的 sha256Bytes 计算，且能退回清单 sha256', () => {
  const expected = sha256Bytes(Buffer.from([
    `front.jpg:${sha('front-bytes')}`,
    `right.jpg:${sha('right-bytes')}`,
  ].sort().join('\n'), 'utf8'));

  assert.equal(fullSnapshot().photoSetHash, expected, 'photoFiles 齐全时用调用方字节摘要');

  const fromManifest = buildOptimizationSnapshot({ photos: photoSheet() });
  assert.equal(fromManifest.photoSetHash, expected, '没有 photoFiles 时用清单 sha256 同规则计算');

  const fixed = 'a'.repeat(64);
  assert.equal(
    buildOptimizationSnapshot({ photoSetHash: fixed, photos: photoSheet() }).photoSetHash,
    fixed,
    '现成 photoSetHash 优先',
  );
});

test('改照片字节 → photoSetHash 与 digest 变，清单摘要不变', () => {
  const base = fullSnapshot();
  const input = fullInput();
  input.photoFiles[0].sha256 = sha('front-bytes-re-shot');
  const next = buildOptimizationSnapshot(input);

  assert.notEqual(next.photoSetHash, base.photoSetHash);
  assert.equal(next.manifestDigest, base.manifestDigest, '清单里的 sha256 没变');
  assert.notEqual(next.digest, base.digest);
});

test('只改机位 roll → manifestDigest / poseDigest / digest 都变', () => {
  const base = fullSnapshot();
  const input = fullInput();
  input.photos.photos[0].roll = 3;
  const next = buildOptimizationSnapshot(input);

  assert.notEqual(next.manifestDigest, base.manifestDigest, '机位是清单内容');
  assert.notEqual(next.poseDigest, base.poseDigest);
  assert.equal(next.photoSetHash, base.photoSetHash, '照片字节没变');
  assert.equal(next.modelSha, base.modelSha);
  assert.notEqual(next.digest, base.digest);
  assert.deepEqual(next.poses.map((p) => p.roll), [3, 0]);
});

test('只改 subject → manifestDigest 与 digest 变，照片集哈希不变', () => {
  const base = fullSnapshot();
  const input = fullInput();
  input.photos.photos[1].subject = [0.05, 0.05, 0.9, 0.9];
  const next = buildOptimizationSnapshot(input);

  assert.notEqual(next.manifestDigest, base.manifestDigest);
  assert.equal(next.photoSetHash, base.photoSetHash);
  assert.notEqual(next.digest, base.digest);
});

test('subject 必须是 4 个有限数，否则落成 null（两者摘要不同）', () => {
  const good = buildOptimizationSnapshot({ photos: { photos: [{ id: 'a', subject: [0, 0, 1, 1] }] } });
  const bad = buildOptimizationSnapshot({ photos: { photos: [{ id: 'a', subject: [0, 0, 1, NaN] }] } });
  assert.deepEqual(bad.poses, [{ id: 'a', azimuth: null, elevation: null, roll: null }]);
  assert.notEqual(good.manifestDigest, bad.manifestDigest);
});

test('只撤 maskReviewed → manifestDigest 变，且 maskReviewRevoked 命中该 id', () => {
  const base = fullSnapshot();
  const input = fullInput();
  input.photos.photos[0].maskReviewed = false;
  const next = buildOptimizationSnapshot(input);

  assert.notEqual(next.manifestDigest, base.manifestDigest, '撤销审核必须改变清单摘要');
  assert.deepEqual(next.maskReviewRevoked, ['front']);
  assert.equal(next.maskDigests[0].reviewed, false);
  assert.equal(next.maskDigests[0].sha256, sha('front-mask'), '掩膜字节本身没变');
  assert.notEqual(next.digest, base.digest);
});

test('改库存 / 目录 / 策略 / 算法 → 各自 digest 与整体 digest 变', () => {
  const base = fullSnapshot();

  const stock = fullInput();
  stock.inventory[0].qty = 5;
  const stockSnap = buildOptimizationSnapshot(stock);
  assert.notEqual(stockSnap.inventoryDigest, base.inventoryDigest);
  assert.notEqual(stockSnap.digest, base.digest);

  const cat = fullInput();
  cat.catalog.partsSha = sha('parts-v2');
  const catSnap = buildOptimizationSnapshot(cat);
  assert.notEqual(catSnap.catalogDigest, base.catalogDigest);

  const pol = fullInput();
  pol.policy = { ...DEFAULT_POLICY, minScoreGain: 0.01 };
  const polSnap = buildOptimizationSnapshot(pol);
  assert.notEqual(polSnap.policyDigest, base.policyDigest);

  const alg = fullInput();
  alg.algorithm = { ...alg.algorithm, renderWidth: 640 };
  const algSnap = buildOptimizationSnapshot(alg);
  assert.notEqual(algSnap.algorithmDigest, base.algorithmDigest);

  const scaleSnap = buildOptimizationSnapshot({ ...fullInput(), scale: { studsPerPixel: 0.5 } });
  assert.notEqual(scaleSnap.scaleDigest, base.scaleDigest);
});

test('库存规范化：顺序无关，part/color 数字与字符串等价', () => {
  const a = buildOptimizationSnapshot({ inventory: [{ part: 3001, color: 4, qty: 1 }, { part: '3005', color: '15', qty: 2 }] });
  const b = buildOptimizationSnapshot({ inventory: [{ part: '3005', color: 15, qty: 2 }, { part: '3001', color: '4', qty: 1 }] });
  assert.equal(a.inventoryDigest, b.inventoryDigest);
  assert.equal(a.inventoryCount, 2);
});

test('只改清单顺序 → 所有摘要不变', () => {
  const base = fullSnapshot();
  const input = fullInput();
  input.photos.photos.reverse();
  input.photos.skipped.reverse();
  input.photos.mechanisms.reverse();
  input.photoFiles.reverse();
  input.inventory.reverse();
  const next = buildOptimizationSnapshot(input);

  assert.equal(next.manifestDigest, base.manifestDigest);
  assert.equal(next.poseDigest, base.poseDigest);
  assert.equal(next.photoSetHash, base.photoSetHash);
  assert.equal(next.inventoryDigest, base.inventoryDigest);
  assert.equal(next.digest, base.digest);
  assert.deepEqual(next.maskDigests, base.maskDigests, '掩膜条目也按 id 排序');
});

test('skipped / mechanisms 内容变化改变清单摘要', () => {
  const base = fullSnapshot();
  const skip = fullInput();
  skip.photos.skipped[0].reason = 'motion-blur';
  assert.notEqual(buildOptimizationSnapshot(skip).manifestDigest, base.manifestDigest);

  const mech = fullInput();
  mech.photos.mechanisms[0].type = 'slide';
  assert.notEqual(buildOptimizationSnapshot(mech).manifestDigest, base.manifestDigest);
});

// ---------------------------------------------------------------- 目录探测

test('photosDir 读字节做内容绑定：缺失进 missingFiles，内容不同则摘要必不同', () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-opt-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-opt-b-'));
  try {
    fs.writeFileSync(path.join(dirA, 'front.jpg'), 'a');
    fs.writeFileSync(path.join(dirB, 'front.jpg'), 'b');
    fs.writeFileSync(path.join(dirB, 'right.jpg'), 'c');

    const partial = buildOptimizationSnapshot({ photos: photoSheet(), photosDir: dirA });
    assert.deepEqual(partial.missingFiles, ['right.jpg']);
    const byFile = new Map(partial.photoFileDigests.map((f) => [f.file, f]));
    assert.equal(byFile.get('front.jpg').exists, true);
    assert.equal(byFile.get('right.jpg').exists, false);
    assert.match(byFile.get('front.jpg').sha256, /^[0-9a-f]{64}$/, '给了 photosDir 就必须现算字节摘要');

    // 契约（PRD FR-02）：路径与时间戳不能替代内容绑定。
    // 两个目录文件都齐但**内容不同** → 照片集摘要必须不同，否则「换成另一批照片」检测不出来。
    fs.writeFileSync(path.join(dirA, 'right.jpg'), 'd');
    const snapA = buildOptimizationSnapshot({ photos: photoSheet(), photosDir: dirA });
    const snapB = buildOptimizationSnapshot({ photos: photoSheet(), photosDir: dirB });
    assert.deepEqual(snapA.missingFiles, []);
    assert.notEqual(snapA.photoSetHash, snapB.photoSetHash, '内容不同必须得到不同的照片集摘要');
    assert.notEqual(snapA.digest, snapB.digest);

    // 内容相同（逐字节）→ 摘要相同：路径本身不参与摘要。
    fs.writeFileSync(path.join(dirB, 'front.jpg'), 'a');
    fs.writeFileSync(path.join(dirB, 'right.jpg'), 'd');
    const snapB2 = buildOptimizationSnapshot({ photos: photoSheet(), photosDir: dirB });
    assert.equal(snapA.photoSetHash, snapB2.photoSetHash);
    assert.equal(snapA.digest, snapB2.digest);
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 证据失效

const CODE_ORDER = [
  'model-mismatch',
  'photo-set-mismatch',
  'manifest-mismatch',
  'mask-bytes-mismatch',
  'mask-missing',
  'mask-review-revoked',
  'pose-mismatch',
  'scale-mismatch',
  'inventory-mismatch',
  'catalog-mismatch',
  'policy-mismatch',
  'algorithm-mismatch',
];

test('证据 code 顺序固定且与 EVIDENCE_CODES 一致', () => {
  assert.deepEqual([...EVIDENCE_CODES], CODE_ORDER);
});

test('同内容证据 → valid，codes 与 reasons 都为空', () => {
  const snap = fullSnapshot();
  const res = invalidateEvidence(snap, evidenceOf(snap));
  assert.deepEqual(res, { valid: true, codes: [], reasons: [] });
});

/** 正例：改动后必须命中 code；反例：未改动的同内容证据不得命中该 code */
function expectCode(code, mutate) {
  const snap = fullSnapshot();
  const ev = evidenceOf(snap);
  mutate(ev, snap);
  const hit = invalidateEvidence(snap, ev);
  assert.equal(hit.valid, false, `${code} 正例必须判为无效`);
  assert.ok(hit.codes.includes(code), `应命中 ${code}，实际命中 ${hit.codes.join('、') || '（空）'}`);
  assert.ok(hit.reasons.length >= hit.codes.length, '每个 code 至少配一条 reason');

  const clean = invalidateEvidence(snap, evidenceOf(snap));
  assert.equal(clean.valid, true, `${code} 反例必须判为有效`);
  assert.ok(!clean.codes.includes(code));
}

test('model-mismatch：模型 sha 不同或证据未绑定模型', () => {
  expectCode('model-mismatch', (ev) => { ev.modelSha = 'b'.repeat(64); });

  const snap = fullSnapshot();
  for (const unbound of [null, undefined]) {
    const ev = evidenceOf(snap);
    ev.modelSha = unbound;
    const res = invalidateEvidence(snap, ev);
    assert.ok(res.codes.includes('model-mismatch'), '证据未绑定模型必须算不一致');
    assert.ok(res.reasons.some((r) => r.includes('未绑定模型')), 'reason 要写明「证据未绑定模型」');
  }
});

test('photo-set-mismatch / manifest-mismatch：摘要不同或证据未绑定', () => {
  expectCode('photo-set-mismatch', (ev) => { ev.photoSetHash = sha('other-photo-set'); });
  expectCode('manifest-mismatch', (ev) => { ev.manifestDigest = sha('other-manifest'); });
  expectCode('photo-set-mismatch', (ev) => { ev.photoSetHash = null; });
  expectCode('manifest-mismatch', (ev) => { delete ev.manifestDigest; });
});

test('mask-bytes-mismatch / mask-missing：掩膜字节被改或证据没登记该掩膜', () => {
  expectCode('mask-bytes-mismatch', (ev) => { ev.maskDigests[1].sha256 = sha('right-mask-v2'); });
  expectCode('mask-missing', (ev) => { ev.maskDigests = ev.maskDigests.slice(0, 1); });
  expectCode('mask-missing', (ev) => { ev.maskDigests = null; });

  const snap = fullSnapshot();
  const ev = evidenceOf(snap);
  ev.maskDigests[0].sha256 = null;
  const res = invalidateEvidence(snap, ev);
  assert.ok(res.codes.includes('mask-bytes-mismatch'), '掩膜 sha256 未绑定同样算不一致');
  assert.ok(res.reasons.some((r) => r.includes('front')));
});

test('mask-review-revoked：快照自己记着审核被撤销', () => {
  const input = fullInput();
  input.photos.photos[0].maskReviewed = false;
  const snap = buildOptimizationSnapshot(input);
  assert.deepEqual(snap.maskReviewRevoked, ['front']);

  const res = invalidateEvidence(snap, evidenceOf(snap));
  assert.equal(res.valid, false);
  assert.deepEqual(res.codes, ['mask-review-revoked'], '其余内容完全一致时只报这一个 code');
  assert.ok(res.reasons[0].includes('front'));

  // 反例：审核恢复后同一证据有效
  assert.equal(invalidateEvidence(fullSnapshot(), evidenceOf(fullSnapshot())).valid, true);
});

test('pose / scale / inventory / catalog / policy / algorithm 各自一对一命中', () => {
  expectCode('pose-mismatch', (ev) => { ev.poseDigest = sha('other-poses'); });
  expectCode('scale-mismatch', (ev) => { ev.scaleDigest = sha('other-scale'); });
  expectCode('inventory-mismatch', (ev) => { ev.inventoryDigest = sha('other-inventory'); });
  expectCode('catalog-mismatch', (ev) => { ev.catalogDigest = sha('other-catalog'); });
  expectCode('policy-mismatch', (ev) => { ev.policyDigest = sha('other-policy'); });
  expectCode('algorithm-mismatch', (ev) => { ev.algorithmDigest = sha('other-algorithm'); });
  expectCode('pose-mismatch', (ev) => { ev.poseDigest = undefined; });
});

test('evidence 缺字段 → 产生 code 而不是静默通过', () => {
  const res = invalidateEvidence(fullSnapshot(), {});
  assert.equal(res.valid, false);
  // 快照绑定了 10 项摘要，缺证据就必须逐项报出（掩膜只报 mask-missing，审核未撤销）
  assert.deepEqual(res.codes, CODE_ORDER.filter((code) => code !== 'mask-review-revoked' && code !== 'mask-bytes-mismatch'));
  assert.equal(res.reasons.length, res.codes.length, '每个 code 都要有一条中文 reason');
  for (const reason of res.reasons) assert.match(reason, /[\u4e00-\u9fa5]/, 'reason 必须是中文句子');
});

test('全部项都不一致 → codes 与固定顺序完全一致', () => {
  const input = fullInput();
  input.photos.photos[0].maskReviewed = false;
  const snap = buildOptimizationSnapshot(input);
  const bad = {
    modelSha: null,
    photoSetHash: sha('x'),
    manifestDigest: sha('y'),
    maskDigests: [{ id: 'front', file: 'front.mask.png', sha256: sha('z') }],
    poseDigest: sha('p'),
    scaleDigest: sha('s'),
    inventoryDigest: sha('i'),
    catalogDigest: sha('c'),
    policyDigest: sha('po'),
    algorithmDigest: sha('al'),
  };
  const res = invalidateEvidence(snap, bad);
  assert.deepEqual(res.codes, CODE_ORDER);
  assert.equal(res.valid, false);
});

test('只改机位后旧证据失效：manifest 与 pose 同时命中，模型与照片集不误报', () => {
  const before = fullSnapshot();
  const stale = evidenceOf(before);

  const input = fullInput();
  input.photos.photos[0].roll = 7;
  const after = buildOptimizationSnapshot(input);
  const res = invalidateEvidence(after, stale);

  assert.ok(res.codes.includes('manifest-mismatch'));
  assert.ok(res.codes.includes('pose-mismatch'));
  assert.ok(!res.codes.includes('model-mismatch'));
  assert.ok(!res.codes.includes('photo-set-mismatch'), '照片字节没变，不该误报照片集');
});

test('reason 用长哈希前 8 位，便于逐项核对', () => {
  const snap = fullSnapshot();
  const ev = evidenceOf(snap);
  ev.algorithmDigest = sha('another-algorithm');
  const res = invalidateEvidence(snap, ev);
  const reason = res.reasons.find((r) => r.includes('算法配置'));
  assert.ok(reason.includes(snap.algorithmDigest.slice(0, 8)), '应带快照摘要前 8 位');
  assert.ok(reason.includes(sha('another-algorithm').slice(0, 8)), '应带证据摘要前 8 位');
});

test('非对象输入不抛错：空快照 + 空证据只报「证据未绑定模型」', () => {
  const res = invalidateEvidence(null, null);
  assert.equal(res.valid, false);
  assert.deepEqual(res.codes, ['model-mismatch'], '两侧都没绑定的摘要不报 code，只有模型是硬要求');
  assert.equal(invalidateEvidence(undefined, undefined).reasons.length, 1);
  assert.equal(invalidateEvidence(buildOptimizationSnapshot({}), {}).codes.includes('scale-mismatch'), false);
});

test('strictUnbound 开关：把「两侧都没绑定」也当成不一致（最严口径）', () => {
  const snap = buildOptimizationSnapshot({});
  const loose = invalidateEvidence(snap, {});
  assert.deepEqual(loose.codes, ['model-mismatch']);

  const strict = invalidateEvidence(snap, {}, { strictUnbound: true });
  assert.equal(strict.valid, false);
  assert.deepEqual(
    strict.codes,
    CODE_ORDER.filter((code) => !['mask-bytes-mismatch', 'mask-missing', 'mask-review-revoked'].includes(code)),
    '最严口径下未绑定的摘要逐项报警（空快照没有掩膜，掩膜两项无从报警）',
  );
  assert.equal(strict.reasons.length, strict.codes.length);

  // 完整快照 + 同内容证据：两种口径都必须通过
  const full = fullSnapshot();
  assert.equal(invalidateEvidence(full, evidenceOf(full), { strictUnbound: true }).valid, true);
});
