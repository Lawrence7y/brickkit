/**
 * Phase 47 H — 补拍登记隔离（opt-in）测试。
 *
 * 全部夹具为本地临时合成 PNG（sharp 写盘 + 真字节 SHA-256 + 外部掩膜双重绑定），
 * 生产 createBuilder / projectVisibleOwners / registerViews / loadFreshCorrectionContext；
 * 现场模型只用于"拍摄"合成照片，从不作为搜索输入。无 CLI、无 build、无 .tmp 依赖、
 * 无用户照片/会话/留出/账本。只验证 opt-in guide:true+retakeIds 的隔离保护与旧入口不变。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts } from '../src/core/core.js';
import { projectVisibleOwners } from '../src/core/repair/visibility.js';
import { REGISTER_PAD } from '../src/core/photos/register-views.js';
import { loadFreshCorrectionContext } from '../src/core/repair/suggest-corrections.js';
import { RETAKE_GUARD_CODES } from '../src/core/repair/retake-registration-guard.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CATALOG = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const hashBuf = (buf) => crypto.createHash('sha256').update(Buffer.from(buf)).digest('hex').slice(0, 16);
const SIZE = 224;

function mkTmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-47h-')); }
function mkModel(puts, name) {
  const b = createBuilder({ catalog: CATALOG, meta: { name } });
  for (const [p, c, o] of puts) b.add(p, c, o);
  return b.model();
}

function basePuts() {
  return [
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
  ];
}
function fixture() {
  const baseline = mkModel(basePuts(), 'phase47h-baseline');
  const scene = mkModel([...basePuts(), ['3062b', 4, { id: 'm', on: 'deck', stud: 10, step: 3 }]], 'phase47h-scene');
  const modelSha256 = sha256Hex(Buffer.from(JSON.stringify(baseline)));
  return { baseline, scene, modelSha256 };
}

/** 生成一张整机合成照片；declaredAz 可与 actualAz 不同（用于偏航风险夹具）。 */
async function writeView(ctx, view, { declaredAz = view.az, actualAz = view.az, tint = 150, kind = 'exterior' } = {}) {
  const raster = kind === 'exterior'
    ? projectVisibleOwners(ctx.scene, CATALOG, { az: actualAz, el: view.el, w: SIZE, h: SIZE, pad: REGISTER_PAD })
    : projectVisibleOwners(ctx.scene, CATALOG, { az: 0, el: 90, w: SIZE, h: SIZE, pad: REGISTER_PAD });
  const raw = Buffer.alloc(SIZE * SIZE * 4), rawMask = Buffer.alloc(SIZE * SIZE * 4);
  for (let i = 0; i < raster.mask.length; i += 1) {
    const on = raster.mask[i] === 1;
    raw[i * 4] = on ? tint : 245; raw[i * 4 + 1] = on ? 60 : 245; raw[i * 4 + 2] = on ? 60 : 245; raw[i * 4 + 3] = 255;
    const m = on ? 255 : 0; rawMask[i * 4] = m; rawMask[i * 4 + 1] = m; rawMask[i * 4 + 2] = m; rawMask[i * 4 + 3] = 255;
  }
  const photoBuf = await sharp(raw, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  const maskBuf = await sharp(rawMask, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  const name = `${view.id}.png`;
  fs.writeFileSync(path.join(ctx.photosDir, name), photoBuf);
  fs.writeFileSync(path.join(ctx.masksDir, name), maskBuf);
  const sha = sha256Hex(photoBuf);
  const entry = {
    id: view.id, file: name, kind,
    azimuth: kind === 'exterior' ? declaredAz : 0,
    elevation: kind === 'exterior' ? view.el : 90,
    roll: 0, width: SIZE, height: SIZE, sha256: sha,
    foregroundMask: {
      file: path.join(ctx.masksDir, name), photoSha256: sha, sha256: sha256Hex(maskBuf),
      method: '47h synthetic orthographic (not a real photo)', reviewed: true,
    },
  };
  return entry;
}

function makeCtx() {
  const tmp = mkTmp();
  const ctx = { ...fixture(), tmp, photosDir: path.join(tmp, 'photos'), masksDir: path.join(tmp, 'masks') };
  fs.mkdirSync(ctx.photosDir, { recursive: true });
  fs.mkdirSync(ctx.masksDir, { recursive: true });
  return ctx;
}
function photoSetOf(entries) { return { format: 'brickbuild-photos', version: '0.2', photos: entries }; }
function sinkOf() { return { errors: [], warnings: [], seen: new Set(), stats: { stages: {}, skipped: {}, repeatedIssues: 0 }, views: [] }; }
async function load(ctx, photoSet, opts) {
  const sink = sinkOf();
  const fresh = await loadFreshCorrectionContext(ctx.baseline, photoSet, CATALOG, {
    dir: ctx.photosDir, maskDir: ctx.masksDir, modelSha256: ctx.modelSha256, ...(opts || {}),
  }, sink);
  return { fresh, sink };
}
function ctxSig(c) {
  const f = c.frame, r = c.registration;
  const owners = r.owners;
  return JSON.stringify({
    frame: { photoId: f.photoId, az: f.az, el: f.el, roll: f.roll, sha256: f.sha256, mask: hashBuf(f.mask) },
    reg: {
      pose: r.pose, transform: r.transform, ids: r.ids, reasons: r.reasons, status: r.status,
      owners: owners ? hashBuf(owners.buffer ? new Uint8Array(owners.buffer, owners.byteOffset, owners.byteLength) : owners) : null,
      delta: r.diagnostics?.deltas?.az,
    },
  });
}
function guidOpts(retakeIds) { return { guided: true, retakeIds }; }

/* ─────────────────── 隔离启用与干净路径 ─────────────────── */

test('47H-01: opt-in 干净清单返回 retakeIsolation，原片登记与旧入口逐字节一致', async () => {
  const ctx = makeCtx();
  const orig = [];
  for (const v of [{ id: 'o0', az: 0, el: 8 }, { id: 'o90', az: 90, el: 8 }, { id: 'o180', az: 180, el: 8 }, { id: 'o270', az: 270, el: 8 }]) {
    orig.push(await writeView(ctx, v));
  }
  const retake = await writeView(ctx, { id: 'r135', az: 135, el: 8 });
  const full = photoSetOf([...orig, retake]);

  const g = await load(ctx, full, guidOpts(['r135']));
  assert.ok(g.fresh, `opt-in fresh failed: ${JSON.stringify(g.sink.errors)}`);
  assert.deepEqual(g.sink.errors, []);
  assert.deepEqual(g.fresh.retakeIsolation, {
    ok: true, originalViews: 4, retakeViews: 1, originalYawDelta: 0, combinedYawDelta: 0,
  });
  // 摘要脱敏：不含 id 列表/路径/像素/时间戳
  const text = JSON.stringify(g.fresh.retakeIsolation);
  for (const token of ['o0', 'r135', 'png', 'tmp', 'mask', 'timestamp', 'photos']) assert.ok(!text.includes(token), `isolation summary leaked ${token}`);

  // 旧入口（默认）不受影响，且与 opt-in 下的原片上下文逐字节一致。
  const legacy = await load(ctx, full, undefined);
  assert.ok(legacy.fresh, `legacy fresh failed: ${JSON.stringify(legacy.sink.errors)}`);
  assert.equal(legacy.fresh.retakeIsolation, undefined, '旧入口不得返回 retakeIsolation');
  for (const v of ['o0', 'o90', 'o180', 'o270']) {
    const a = g.fresh.contexts.find((c) => c.frame.photoId === v);
    const b = legacy.fresh.contexts.find((c) => c.frame.photoId === v);
    assert.ok(a && b, `missing original ${v}`);
    assert.equal(ctxSig(a), ctxSig(b), `original ${v} changed under opt-in`);
  }
  // 保护锁不变：opt-in 只重排 localize 输入的副本，review 仍用原 photoSet；两侧 review.parts 逐字段相同。
  const reviewSig = (fresh) => JSON.stringify(fresh.review.parts.map((p) => ({ partId: p.partId, part: p.part, locked: p.locked, frozen: p.frozen, candidates: p.candidates })));
  assert.equal(reviewSig(g.fresh), reviewSig(legacy.fresh), 'review locks changed under opt-in');
});

test('47H-02: 替换补拍像素 / 补拍前置都不改变原片登记，也不改变隔离摘要', async () => {
  const ctx = makeCtx();
  const orig = [];
  for (const v of [{ id: 'o0', az: 0, el: 8 }, { id: 'o90', az: 90, el: 8 }, { id: 'o180', az: 180, el: 8 }, { id: 'o270', az: 270, el: 8 }]) {
    orig.push(await writeView(ctx, v));
  }
  const r1 = await writeView(ctx, { id: 'r135', az: 135, el: 8 }, { tint: 150 });
  const r2 = await writeView(ctx, { id: 'r135b', az: 135, el: 8 }, { tint: 180 });
  const a = await load(ctx, photoSetOf([...orig, r1]), guidOpts(['r135']));
  const b = await load(ctx, photoSetOf([r2, ...orig]), guidOpts(['r135b']));
  assert.ok(a.fresh && b.fresh, `fresh failed: ${JSON.stringify(a.sink.errors)} ${JSON.stringify(b.sink.errors)}`);
  assert.deepEqual(a.fresh.retakeIsolation, b.fresh.retakeIsolation);
  for (const v of ['o0', 'o90', 'o180', 'o270']) {
    assert.equal(
      ctxSig(a.fresh.contexts.find((c) => c.frame.photoId === v)),
      ctxSig(b.fresh.contexts.find((c) => c.frame.photoId === v)),
      `original ${v} changed across retake replacement/position`,
    );
  }
  // 补拍前置时原片仍完整登记（原片优先重排生效）
  assert.equal(b.fresh.retakeIsolation.originalViews, 4);
});

test('47H-03: 原片偏航非零但联合未变时正常通过（合理对照）', async () => {
  const ctx = makeCtx();
  const orig = [];
  for (const [id, actual] of [['o0', 0], ['o90', 90], ['o180', 180], ['o270', 270]]) {
    orig.push(await writeView(ctx, { id, az: actual, el: 8 }, { declaredAz: actual - 20, actualAz: actual }));
  }
  const retake = await writeView(ctx, { id: 'r135', az: 135, el: 8 });
  const g = await load(ctx, photoSetOf([...orig, retake]), guidOpts(['r135']));
  assert.ok(g.fresh, `nonzero-yaw case must pass: ${JSON.stringify(g.sink.errors)}`);
  assert.equal(g.fresh.retakeIsolation.originalYawDelta, 20);
  assert.equal(g.fresh.retakeIsolation.combinedYawDelta, 20);
});

/* ─────────────────── 风险与拒绝 ─────────────────── */

test('47H-04: 补拍改变联合偏航决策时失败关闭（G joint-yaw 首次差异修后）', async () => {
  const ctx = makeCtx();
  const orig = [];
  for (const [id, actual] of [['o0', 0], ['o90', 90], ['o180', 180], ['o270', 270]]) {
    orig.push(await writeView(ctx, { id, az: actual, el: 8 }, { declaredAz: actual - 12, actualAz: actual }));
  }
  const retakes = [];
  for (const [id, az] of [['r135', 135], ['r45', 45], ['r225', 225]]) retakes.push(await writeView(ctx, { id, az, el: 8 }));
  const g = await load(ctx, photoSetOf([...orig, ...retakes]), guidOpts(retakes.map((r) => r.id)));
  assert.equal(g.fresh, null, '联合偏航冲突时必须返回 null');
  const codes = g.sink.errors.map((e) => e.code);
  assert.ok(
    codes.includes(RETAKE_GUARD_CODES.yawConflict) || codes.includes(RETAKE_GUARD_CODES.yawDivergence)
      || codes.includes(RETAKE_GUARD_CODES.yawAmbiguous),
    `expected stable yaw guard code, got ${JSON.stringify(codes)}`,
  );
});

test('47H-05: 原片缺失（声明非法 roll 被跳过）失败关闭，且 SHA 不符也失败关闭', async () => {
  const ctx = makeCtx();
  const orig = [];
  for (const v of [{ id: 'o0', az: 0, el: 8 }, { id: 'o90', az: 90, el: 8 }, { id: 'o180', az: 180, el: 8 }, { id: 'o270', az: 270, el: 8 }]) {
    orig.push(await writeView(ctx, v));
  }
  // 非组装状态（state=open）→ 非严重 skipped，原片帧丢失；由隔离守卫捕获。
  orig[1] = { ...orig[1], state: 'open' };
  const retake = await writeView(ctx, { id: 'r135', az: 135, el: 8 });
  const g = await load(ctx, photoSetOf([...orig, retake]), guidOpts(['r135']));
  assert.equal(g.fresh, null);
  assert.ok(g.sink.errors.some((e) => e.code === RETAKE_GUARD_CODES.originalViewLost), JSON.stringify(g.sink.errors));

  // 对照：SHA 字节不符是输入完整性硬错误，既有管线也会失败关闭。
  const ctx2 = makeCtx();
  const orig2 = [];
  for (const v of [{ id: 'o0', az: 0, el: 8 }, { id: 'o90', az: 90, el: 8 }, { id: 'o180', az: 180, el: 8 }, { id: 'o270', az: 270, el: 8 }]) {
    orig2.push(await writeView(ctx2, v));
  }
  orig2[1] = { ...orig2[1], sha256: 'f'.repeat(64) };
  const r2 = await writeView(ctx2, { id: 'r135', az: 135, el: 8 });
  const g2 = await load(ctx2, photoSetOf([...orig2, r2]), guidOpts(['r135']));
  assert.equal(g2.fresh, null, 'SHA 不符必须失败关闭');
});

test('47H-06: 符合 C 上限的 16 补拍 + 17 原片超限失败关闭（非靠 32 补拍数）', async () => {
  const ctx = makeCtx();
  const orig = [];
  for (let i = 0; i < 17; i += 1) orig.push(await writeView(ctx, { id: `o${i}`, az: (i * 21) % 360, el: 8 }));
  const retakes = [];
  for (let i = 0; i < 16; i += 1) retakes.push(await writeView(ctx, { id: `r${i}`, az: 135, el: 8 }, { tint: 100 + i }));
  assert.equal(retakes.length, 16); // C 的 retakeIds<=16 上限内
  const g = await load(ctx, photoSetOf([...orig, ...retakes]), guidOpts(retakes.map((r) => r.id)));
  assert.equal(g.fresh, null, '17+16=33 超过 FRAME_BUDGET=32 必须失败');
  assert.ok(g.sink.errors.some((e) => e.code === RETAKE_GUARD_CODES.retakeViewLost), JSON.stringify(g.sink.errors));
});

test('47H-07: 同 SHA 补拍与未知补拍 id 失败关闭', async () => {
  const ctx = makeCtx();
  const orig = [];
  for (const v of [{ id: 'o0', az: 0, el: 8 }, { id: 'o90', az: 90, el: 8 }, { id: 'o180', az: 180, el: 8 }, { id: 'o270', az: 270, el: 8 }]) {
    orig.push(await writeView(ctx, v));
  }
  // 同 SHA：补拍复用 o0 的文件与声明 SHA
  const dup = { ...orig[0], id: 'rDup' };
  const g1 = await load(ctx, photoSetOf([...orig, dup]), guidOpts(['rDup']));
  assert.equal(g1.fresh, null);
  assert.ok(g1.sink.errors.some((e) => e.code === RETAKE_GUARD_CODES.retakeViewLost), JSON.stringify(g1.sink.errors));

  // 未知补拍 id：清单里没有
  const g2 = await load(ctx, photoSetOf(orig), guidOpts(['ghost']));
  assert.equal(g2.fresh, null);
  assert.ok(g2.sink.errors.some((e) => e.code === RETAKE_GUARD_CODES.idNotInManifest), JSON.stringify(g2.sink.errors));
});

test('47H-08: 只读——不修改传入清单；detail 等非整机照片不影响隔离；非法 retakeIds 失败', async () => {
  const ctx = makeCtx();
  const orig = [];
  for (const v of [{ id: 'o0', az: 0, el: 8 }, { id: 'o90', az: 90, el: 8 }, { id: 'o180', az: 180, el: 8 }, { id: 'o270', az: 270, el: 8 }]) {
    orig.push(await writeView(ctx, v));
  }
  const retake = await writeView(ctx, { id: 'r135', az: 135, el: 8 });
  const detail = { id: 'detail-1', file: retake.file, kind: 'detail', width: SIZE, height: SIZE, sha256: retake.sha256 };
  const photoSet = photoSetOf([...orig, detail, retake]);
  const before = JSON.stringify(photoSet);
  Object.freeze(photoSet); Object.freeze(photoSet.photos); photoSet.photos.forEach((p) => Object.freeze(p));
  const g = await load(ctx, photoSet, guidOpts(['r135']));
  assert.ok(g.fresh, `detail must not break isolation: ${JSON.stringify(g.sink.errors)}`);
  assert.equal(JSON.stringify(photoSet), before, 'photoSet must not be mutated');
  assert.equal(g.fresh.retakeIsolation.originalViews, 4);
  assert.equal(g.fresh.retakeIsolation.retakeViews, 1);

  // guided:true 但 retakeIds 非法：稳定失败码
  const bad = await load(ctx, photoSetOf(orig), { guided: true, retakeIds: [] });
  assert.equal(bad.fresh, null);
  assert.ok(bad.sink.errors.some((e) => e.code === RETAKE_GUARD_CODES.idsInvalid), JSON.stringify(bad.sink.errors));
});

/* ─────────────────── 旧入口 / 默认 registerViews 不变 ─────────────────── */

test('47H-09: registerViews 默认入口不带 retakeYawCheck；retakeIds 无 guided 时不启用', async () => {
  const ctx = makeCtx();
  const orig = [];
  for (const v of [{ id: 'o0', az: 0, el: 8 }, { id: 'o90', az: 90, el: 8 }, { id: 'o180', az: 180, el: 8 }, { id: 'o270', az: 270, el: 8 }]) {
    orig.push(await writeView(ctx, v));
  }
  const retake = await writeView(ctx, { id: 'r135', az: 135, el: 8 });
  // retakeIds 但不带 guided：旧行为，不返回 retakeIsolation，也不失败
  const g = await load(ctx, photoSetOf([...orig, retake]), { retakeIds: ['r135'] });
  assert.ok(g.fresh, `retakeIds without guided must be ignored: ${JSON.stringify(g.sink.errors)}`);
  assert.equal(g.fresh.retakeIsolation, undefined);
  assert.deepEqual(g.sink.errors, []);
});

test('47H-10: 恰好 16 补拍+16 原片=32（C 上限内、FRAME_BUDGET 边界）正常通过，拒绝基于实际丢帧而非补拍数', async () => {
  const ctx = makeCtx();
  const orig = [];
  for (let i = 0; i < 16; i += 1) orig.push(await writeView(ctx, { id: `o${i}`, az: (i * 23) % 360, el: 8 }));
  const retakes = [];
  for (let i = 0; i < 16; i += 1) retakes.push(await writeView(ctx, { id: `r${i}`, az: 135, el: 8 }, { tint: 100 + i }));
  const g = await load(ctx, photoSetOf([...retakes, ...orig]), guidOpts(retakes.map((r) => r.id)));
  assert.ok(g.fresh, `32=FRAME_BUDGET boundary must pass: ${JSON.stringify(g.sink.errors)}`);
  assert.equal(g.fresh.retakeIsolation.originalViews, 16);
  assert.equal(g.fresh.retakeIsolation.retakeViews, 16);
});

/* ─────────────────── 接口补正：guided:true 未传/未定义 retakeIds ─────────────────── */

/** 供接口补正三测共用的合成夹具与原片/锁签名。 */
async function ifaceCtx() {
  const ctx = makeCtx();
  const orig = [];
  for (const v of [{ id: 'o0', az: 0, el: 8 }, { id: 'o90', az: 90, el: 8 }, { id: 'o180', az: 180, el: 8 }, { id: 'o270', az: 270, el: 8 }]) {
    orig.push(await writeView(ctx, v));
  }
  const retake = await writeView(ctx, { id: 'r135', az: 135, el: 8 });
  const ps = photoSetOf([...orig, retake]);
  const legacy = await load(ctx, ps, undefined);
  assert.ok(legacy.fresh, `legacy fresh failed: ${JSON.stringify(legacy.sink.errors)}`);
  const origSigs = orig.map((o) => ctxSig(legacy.fresh.contexts.find((c) => c.frame.photoId === o.id)));
  const reviewSig = JSON.stringify(legacy.fresh.review.parts.map((p) => ({ partId: p.partId, part: p.part, locked: p.locked, frozen: p.frozen, candidates: p.candidates })));
  return { ctx, orig, retake, ps, origSigs, reviewSig };
}

function assertNormalFresh(fresh, sink, info, orig, origSigs, reviewSig) {
  assert.ok(fresh, `guided without retakeIds must pass: ${JSON.stringify(sink.errors)} ${info}`);
  assert.deepEqual(sink.errors, [], info);
  assert.equal(fresh.retakeIsolation, undefined, `no retakeIsolation expected: ${info}`);
  assert.equal(fresh.contexts.length, orig.length + 1, info);
  for (const o of orig) {
    const c = fresh.contexts.find((x) => x.frame.photoId === o.id);
    assert.ok(c, `missing original ${o.id} (${info})`);
    assert.equal(ctxSig(c), origSigs[orig.indexOf(o)], `original ${o.id} changed (${info})`);
  }
  const sig = JSON.stringify(fresh.review.parts.map((p) => ({ partId: p.partId, part: p.part, locked: p.locked, frozen: p.frozen, candidates: p.candidates })));
  assert.equal(sig, reviewSig, `review locks changed (${info})`);
}

test('47H-11: guided:true 未传 retakeIds（字段缺失）走正常一次 fresh，无 retakeIsolation，原帧与锁同旧路径', async () => {
  const f = await ifaceCtx();
  const g = await load(f.ctx, f.ps, { guided: true });
  assertNormalFresh(g.fresh, g.sink, 'guided-only', f.orig, f.origSigs, f.reviewSig);
});

test('47H-12: guided:true + retakeIds: undefined 与未传等价，走正常 fresh', async () => {
  const f = await ifaceCtx();
  const g = await load(f.ctx, f.ps, { guided: true, retakeIds: undefined });
  assertNormalFresh(g.fresh, g.sink, 'guided+undefined', f.orig, f.origSigs, f.reviewSig);
  // 与字段缺失路径逐字段一致
  const g2 = await load(f.ctx, f.ps, { guided: true });
  assert.equal(JSON.stringify(g.fresh.contexts.map(ctxSig)), JSON.stringify(g2.fresh.contexts.map(ctxSig)));
  assert.equal(g.fresh.retakeIsolation, g2.fresh.retakeIsolation);
});

test('47H-13: guided:true + 显式 []/null/错误类型仍失败关闭，合法/非法 id 规则不变', async () => {
  const f = await ifaceCtx();
  for (const [label, ids] of [['empty', []], ['null', null], ['string', 'r135'], ['number', 7], ['object', {}]]) {
    const g = await load(f.ctx, f.ps, { guided: true, retakeIds: ids });
    assert.equal(g.fresh, null, `${label} must fail closed`);
    assert.ok(g.sink.errors.some((e) => e.code === RETAKE_GUARD_CODES.idsInvalid), `${label}: ${JSON.stringify(g.sink.errors)}`);
  }
  // 缺失/未知 id 仍按既有稳定码失败
  const unknown = await load(f.ctx, f.ps, { guided: true, retakeIds: ['ghost'] });
  assert.equal(unknown.fresh, null);
  assert.ok(unknown.sink.errors.some((e) => e.code === RETAKE_GUARD_CODES.idNotInManifest));
  // 重复声明 id 仍失败
  const dup = await load(f.ctx, f.ps, { guided: true, retakeIds: ['r135', 'r135'] });
  assert.equal(dup.fresh, null);
  assert.ok(dup.sink.errors.some((e) => e.code === RETAKE_GUARD_CODES.idDuplicate));
  // 合法 id 仍启用隔离
  const legal = await load(f.ctx, f.ps, { guided: true, retakeIds: ['r135'] });
  assert.ok(legal.fresh);
  assert.deepEqual(legal.fresh.retakeIsolation, { ok: true, originalViews: 4, retakeViews: 1, originalYawDelta: 0, combinedYawDelta: 0 });
});
