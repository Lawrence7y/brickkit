// B1（M4）Builder 防呆账本：tryAdd 失败账本 / 自动消解 / ackTryFailure / require / assert·save 落盘闸门。
//
// 契约（docs/工具链演进任务拆分与外派清单-20261119.md 第三节 B1）：
//   · tryAdd 失败 → 记录 { seq, part, color, on, slotKey, error, collidingWith }（且 tryAdd 自身不抛错）
//   · 同 slotKey 后续成功 → 自动消解
//   · ackTryFailure(seqOrSlotKey, reason)：reason 必填非空
//   · getUnhandledTryFailures()：返回浅拷贝
//   · require()：失败立即抛，带结构化碰撞对手信息
//   · assert() / save() 默认拦截未消解失败；{ allowUnhandledTryFailures: true } 放行
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extFile = path.join(ROOT, 'catalog/parts-ldraw.json');
const ext = fs.existsSync(extFile) ? JSON.parse(fs.readFileSync(extFile, 'utf8')).parts : {};
const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
const colors = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors;
const cat = { parts: mergeCatalogParts(ext, curated), colors, curated, ext };

const mk = (name = 'guard-rig') => createBuilder({ catalog: cat, meta: { name } });
const tmpFile = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bk-guard-')), name);

test('[G-1] tryAdd 失败入账本：字段完整（seq/part/color/on/slotKey/error/collidingWith），且 tryAdd 自身不抛错', () => {
  const b = mk();
  const base = b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });

  // 与 base 完全重叠 → collision
  const fail = b.tryAdd('3001', 4, { at: [0, 0, 0], step: 2, id: 'dup' });
  assert.equal(fail.ok, false, '重叠件必须被拒');
  assert.equal(fail.error, 'collision');

  const ledger = b.getUnhandledTryFailures();
  assert.equal(ledger.length, 1, `应有 1 条未消解失败，实际 ${JSON.stringify(ledger)}`);
  const rec = ledger[0];
  assert.equal(rec.seq, 1);
  assert.equal(rec.part, '3001');
  assert.equal(rec.color, 4);
  assert.equal(rec.on, null, '无 on 的探测必须记 on: null');
  assert.equal(rec.slotKey, 'abs:3001', '缺省 slotKey = `${on || "abs"}:${part}`');
  assert.equal(rec.error, 'collision');
  assert.equal(rec.collidingWith, base.id, '必须点名碰撞对手');
  assert.equal(rec.acked, false);
  assert.ok(rec.message.includes('穿模'), 'message 必须保留原始中文失败原因');
});

test('[G-2] 同 slotKey 后续成功自动消解（探测控制流的常见形态）', () => {
  const b = mk();
  const base = b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });

  assert.equal(b.tryAdd('3024', 4, { at: [0, 0, 0], step: 2 }).ok, false);   // 撞 base
  assert.equal(b.tryAdd('3024', 4, { at: [0, 1, 0], step: 2 }).ok, false);   // 仍在 base 体内
  assert.equal(b.getUnhandledTryFailures().length, 2, '两次失败都应先记账');

  const ok = b.tryAdd('3024', 4, { at: [0, 3, 0], step: 2 });                // 同一 slotKey 成功
  assert.equal(ok.ok, true, ok.message);
  assert.deepEqual(b.getUnhandledTryFailures(), [], '同 slotKey 成功后必须自动消解');

  // 不同 slotKey 的失败不会被别的 slotKey 成功连带消解
  assert.equal(b.tryAdd('3023', 15, { at: [0, 0, 0], step: 3 }).ok, false);
  assert.equal(b.tryAdd('3005', 15, { at: [6, 0, 0], step: 3 }).ok, true);
  assert.equal(b.getUnhandledTryFailures().length, 1);
  assert.equal(b.getUnhandledTryFailures()[0].part, '3023');
});

test('[G-3] 显式 slot 优先于缺省 slotKey', () => {
  const b = mk();
  b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  b.tryAdd('3024', 4, { at: [0, 0, 0], slot: 'wing-slot', step: 2 });
  const rec = b.getUnhandledTryFailures()[0];
  assert.equal(rec.slotKey, 'wing-slot');
});

test('[G-4] ackTryFailure：reason 必填非空；按 seq 与 slotKey 两种寻址；重复确认报错', () => {
  const b = mk();
  b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  b.tryAdd('3024', 4, { at: [0, 0, 0], step: 2 });
  b.tryAdd('3024', 15, { at: [0, 0, 0], step: 2 });

  assert.throws(() => b.ackTryFailure(1, ''), /reason/, '空 reason 必须抛错');
  assert.throws(() => b.ackTryFailure(1, '   '), /reason/, '全空白 reason 必须抛错');
  assert.throws(() => b.ackTryFailure(1), /reason/, '缺 reason 必须抛错');

  assert.equal(b.ackTryFailure(1, '这半边确实只有一件，右侧留空'), 1, '按 seq 确认 1 条');
  assert.equal(b.getUnhandledTryFailures().length, 1, '另一条仍未消解');
  assert.throws(() => b.ackTryFailure(1, '重复确认'), /没有找到未消解的失败记录/, '重复确认必须报错');

  assert.equal(b.ackTryFailure('abs:3024', '同 slotKey 整组放弃'), 1, '按 slotKey 确认剩余 1 条');
  assert.deepEqual(b.getUnhandledTryFailures(), []);

  // 已确认的记录仍留在账本里供审计，且带 reason
  const all = b.getTryFailureLedger();
  assert.equal(all.length, 2);
  assert.ok(all.every((r) => r.acked === true && typeof r.ackReason === 'string' && r.ackReason.length > 0));
});

test('[G-5] getUnhandledTryFailures 返回浅拷贝：外部改动不影响账本', () => {
  const b = mk();
  b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  b.tryAdd('3024', 4, { at: [0, 0, 0], step: 2 });
  const snapshot = b.getUnhandledTryFailures();
  snapshot[0].part = '9999';
  snapshot.push({ seq: 99 });
  assert.equal(b.getUnhandledTryFailures().length, 1);
  assert.equal(b.getUnhandledTryFailures()[0].part, '3024');
});

test('[G-6] probe: true 的预期失败只计数、不进账本（既有探测脚本的逃生口）', () => {
  const b = mk();
  b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  const r = b.tryAdd('3024', 4, { at: [0, 0, 0], step: 2, probe: true });
  assert.equal(r.ok, false);
  assert.deepEqual(b.getUnhandledTryFailures(), [], 'probe 失败不得进账本');
  assert.equal(b.saveGateArgsForTest, undefined, '（无隐藏测试面）');
  assert.doesNotThrow(() => b.assert(), 'probe 失败后 assert 必须照旧可用');
});

test('[G-7] require：成功返回零件；失败立即抛，错误带 code/collidingWith/suggestedCandidates，且不污染账本', () => {
  const b = mk();
  const base = b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });

  const ok = b.require('3024', 4, { on: base.id, stud: 0, step: 2 });
  assert.equal(ok.part, '3024');
  assert.equal(ok.snap.on, base.id);

  let err = null;
  try {
    b.require('3001', 4, { at: [0, 0, 0], step: 3 });
  } catch (e) { err = e; }
  assert.ok(err, 'require 失败必须抛错');
  assert.match(err.message, /require/, '文案必须说明这是 require 而非 tryAdd');
  assert.match(err.message, /3001/, '文案必须含零件号');
  assert.equal(err.code, 'collision');
  assert.equal(err.collidingWith, 'base');
  assert.ok(Array.isArray(err.suggestedCandidates), '必须带结构化候选');

  assert.deepEqual(b.getUnhandledTryFailures(), [], 'require 失败不得进账本（它已经抛错了）');
  assert.equal(b.parts().length, 2, '模型里只有 base 与合法的 3024');
});

test('[G-8] assert() 默认拦截未消解失败：中文错误列出零件号/父件/碰撞对手；allowUnhandledTryFailures 放行', () => {
  const b = mk();
  const base = b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  b.tryAdd('3024', 4, { on: base.id, stud: 0, step: 2, id: 'wing' });
  // 用一个必然失败的父件扣合，制造「有 on」的记录
  b.tryAdd('3024', 4, { on: 'base', stud: 999, step: 2, id: 'wing2' });

  assert.throws(() => b.assert(), (e) => {
    assert.match(e.message, /assert 被拒绝/);
    assert.match(e.message, /3024/, '必须列出被丢弃的零件号');
    assert.match(e.message, /父件 base|绝对坐标/, '必须列出目标父件或坐标');
    assert.match(e.message, /ackTryFailure/, '必须提示如何显式放弃');
    return true;
  }, '存在未消解失败时 assert 必须抛错');

  const res = b.assert({ allowUnhandledTryFailures: true });
  assert.equal(res.ok, true, `放行后模型本身应无 errors：${JSON.stringify(res.errors)}`);
});

test('[G-9] save() 默认拒绝带未消解失败落盘（不产生文件）；放行后正常写盘', () => {
  const b = mk();
  b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  b.tryAdd('3001', 4, { at: [0, 0, 0], step: 2 });

  const blocked = tmpFile('blocked.brick.json');
  assert.throws(() => b.save(blocked), /save 被拒绝/, '未消解失败时 save 必须抛错');
  assert.equal(fs.existsSync(blocked), false, '被拒绝的 save 不得留下文件');

  const allowed = tmpFile('allowed.brick.json');
  assert.equal(b.save(allowed, { allowUnhandledTryFailures: true }), allowed);
  const written = JSON.parse(fs.readFileSync(allowed, 'utf8'));
  assert.equal(written.parts.length, 1, '落盘内容就是模型当前状态（1 件）');
});

test('[G-10] save 第二参数向后兼容：仍是 overrideModel（不是被误判成 opts）', () => {
  const b = mk();
  b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  const override = { format: 'brickbuild', version: '0.2', meta: { name: 'override' }, parts: [] };
  const f = tmpFile('override.brick.json');
  b.save(f, override);
  const written = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(written.meta.name, 'override');
  assert.deepEqual(written.parts, []);

  // 三参数形态：overrideModel + opts
  const override2 = { format: 'brickbuild', version: '0.2', meta: { name: 'override2' }, parts: [] };
  b.tryAdd('3001', 4, { at: [0, 0, 0], step: 2 });
  const f2 = tmpFile('override2.brick.json');
  b.save(f2, override2, { allowUnhandledTryFailures: true });
  assert.equal(JSON.parse(fs.readFileSync(f2, 'utf8')).meta.name, 'override2');
});

test('[G-11] add / place 的失败不记账（它们自己就抛错，不存在静默丢弃）', () => {
  const b = mk();
  b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  assert.throws(() => b.add('3001', 4, { at: [0, 0, 0], step: 2 }), /穿模/);
  assert.throws(() => b.place('3001', 4, { near: [100, 0, 100], maxDist: 0.5, step: 2 }), /没有找到可用的无穿模扣合位置/);
  assert.deepEqual(b.getUnhandledTryFailures(), [], 'add/place 失败不得进入账本');
  assert.doesNotThrow(() => b.save(tmpFile('clean.brick.json')));
});

test('[G-12] 账本不改变 tryAdd 既有契约：返回结构、suggestedCandidates 与 no-valid-snap 文案不变', () => {
  const b = mk();
  const base = b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  const bad = b.tryAdd('3024', 4, { on: base.id, stud: 999, step: 2 });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'snap-failed');
  assert.ok(Array.isArray(bad.suggestedCandidates));
  assert.ok(bad.suggestedCandidates.length > 0, 'snap 失败必须仍给出候选');
  const rec = b.getUnhandledTryFailures()[0];
  assert.equal(rec.error, 'snap-failed');
  assert.ok(Array.isArray(rec.suggestedCandidates) && rec.suggestedCandidates.length > 0, '账本里也要保留候选，便于一次修好');
});
