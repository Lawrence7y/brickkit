// Phase 53B：实物复拼记录 schema 与只读 CLI 回归。
// 全部夹具为纯 synthetic/protocol-fixture：只验证协议，不伪造 physical-build，
// 不读现有采集包/holdout/真值，不把夹具当作真实复拼成果。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  PHYSICAL_REASSEMBLY_SCHEMA,
  VALIDATION_SCHEMA,
  SUMMARY_SCHEMA,
  REASSEMBLY_RESULTS,
  createBlankReassemblyRecord,
  validateReassemblyRecord,
  summarizeReassembly,
} from '../src/core/physical-reassembly.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools', 'physical-reassembly.mjs');
const NOW = '2026-12-20T00:00:00.000Z';
const EARLY = '2020-01-01T00:00:00.000Z';
const LATE = '2020-01-01T01:00:00.000Z';
const DG_A = 'a'.repeat(64);
const DG_B = 'b'.repeat(64);

const run = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' });
const codes = (r) => [...new Set((r.errors || []).map((e) => e.code))].sort();

function makePassed(overrides = {}) {
  return {
    schema: PHYSICAL_REASSEMBLY_SCHEMA,
    id: 'reassembly-0001',
    objectId: 'lantern-01-r1',
    familyId: 'lantern-01',
    modelDigest: DG_A,
    bookletDigest: DG_B,
    reassemblerAlias: 'builder-a1',
    startedAt: EARLY,
    finishedAt: LATE,
    result: 'passed',
    steps: [
      { step: 1, label: '安装底板', checked: true, checkedAt: '2020-01-01T00:10:00.000Z' },
      { step: 2, label: '安装立柱', checked: true, checkedAt: '2020-01-01T00:20:00.000Z' },
    ],
    observations: '按说明书逐步拼搭，机关行程正常。',
    createdAt: EARLY,
    identityAccepted: false,
    applied: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 模块：常量与空白记录
// ---------------------------------------------------------------------------

test('schema 常量与状态枚举固定', () => {
  assert.equal(PHYSICAL_REASSEMBLY_SCHEMA, 'brickkit-physical-reassembly/1');
  assert.equal(VALIDATION_SCHEMA, 'brickkit-physical-reassembly-validation/1');
  assert.equal(SUMMARY_SCHEMA, 'brickkit-physical-reassembly-summary/1');
  assert.deepEqual([...REASSEMBLY_RESULTS], ['planned', 'in-progress', 'passed', 'failed', 'blocked']);
});

test('createBlankReassemblyRecord 生成合法 planned 空白记录，不伪造通过', () => {
  const rec = createBlankReassemblyRecord({ objectId: 'lantern-01-r1', familyId: 'lantern-01', now: NOW });
  assert.equal(rec.schema, PHYSICAL_REASSEMBLY_SCHEMA);
  assert.equal(rec.result, 'planned');
  assert.equal(rec.objectId, 'lantern-01-r1');
  assert.equal(rec.familyId, 'lantern-01');
  assert.equal(rec.modelDigest, null);
  assert.equal(rec.bookletDigest, null);
  assert.equal(rec.reassemblerAlias, '');
  assert.equal(rec.startedAt, null);
  assert.equal(rec.finishedAt, null);
  assert.deepEqual(rec.steps, []);
  assert.equal(rec.observations, '');
  assert.equal(rec.identityAccepted, false);
  assert.equal(rec.applied, 0);
  assert.equal(rec.createdAt, '2026-12-20T00:00:00.000Z');
  const check = validateReassemblyRecord(rec, { now: NOW });
  assert.equal(check.ok, true, JSON.stringify(check.errors));
});

test('createBlankReassemblyRecord 拒绝不安全 objectId/familyId/id', () => {
  assert.throws(() => createBlankReassemblyRecord({ objectId: '../secret' }), TypeError);
  assert.throws(() => createBlankReassemblyRecord({ objectId: 'a/b' }), TypeError);
  assert.throws(() => createBlankReassemblyRecord({ familyId: 'C:\\temp' }), TypeError);
  assert.throws(() => createBlankReassemblyRecord({ objectId: 'a', familyId: 'b', id: 'has space' }), TypeError);
});

// ---------------------------------------------------------------------------
// 模块：严格校验（object / family / digest / alias / date / time / steps / result）
// ---------------------------------------------------------------------------

test('validateReassemblyRecord 接受完整 passed 记录', () => {
  const check = validateReassemblyRecord(makePassed(), { now: NOW });
  assert.equal(check.ok, true, JSON.stringify(check.errors));
  assert.equal(check.result, 'passed');
  assert.equal(check.stepCount, 2);
});

test('拒绝非对象与错误 schema', () => {
  assert.equal(validateReassemblyRecord(null, { now: NOW }).ok, false);
  assert.equal(validateReassemblyRecord([], { now: NOW }).ok, false);
  const bad = validateReassemblyRecord(makePassed({ schema: 'wrong/1' }), { now: NOW });
  assert.ok(codes(bad).includes('schema-invalid'));
});

test('严格校验 id / objectId / familyId：拒绝路径、遍历、空串', () => {
  for (const field of ['id', 'objectId', 'familyId']) {
    const bad = validateReassemblyRecord(makePassed({ [field]: '../escape' }), { now: NOW });
    assert.equal(bad.ok, false, field);
    assert.ok(codes(bad).some((c) => c.includes('id-invalid')), `${field}: ${JSON.stringify(codes(bad))}`);
  }
  assert.ok(codes(validateReassemblyRecord(makePassed({ objectId: '' }), { now: NOW })).includes('object-id-invalid'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ familyId: 'a/b' }), { now: NOW })).includes('family-id-invalid'));
});

test('严格校验 digest：必须为 64 位小写 sha256 或 null', () => {
  assert.ok(codes(validateReassemblyRecord(makePassed({ modelDigest: 'not-hex' }), { now: NOW })).includes('model-digest-invalid'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ bookletDigest: 'A'.repeat(64) }), { now: NOW })).includes('booklet-digest-invalid'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ modelDigest: 123 }), { now: NOW })).includes('model-digest-invalid'));
  // 空白态允许 null。
  const blank = createBlankReassemblyRecord({ objectId: 'o', familyId: 'f', now: NOW });
  assert.equal(validateReassemblyRecord(blank, { now: NOW }).ok, true);
});

test('严格校验 alias：空串可接受，填了必须是脱敏别名（拒绝真实姓名写法/中文/空格）', () => {
  assert.ok(codes(validateReassemblyRecord(makePassed({ reassemblerAlias: '张三' }), { now: NOW })).includes('alias-invalid'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ reassemblerAlias: 'John Smith' }), { now: NOW })).includes('alias-invalid'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ reassemblerAlias: 7 }), { now: NOW })).includes('alias-invalid'));
  assert.equal(validateReassemblyRecord(makePassed({ reassemblerAlias: '' }), { now: NOW }).ok, false); // passed 必须有别名
  assert.ok(codes(validateReassemblyRecord(makePassed({ reassemblerAlias: '' }), { now: NOW })).includes('passed-alias-required'));
});

test('严格校验时间：真实日期、先后、未来时间一律拒绝', () => {
  assert.ok(codes(validateReassemblyRecord(makePassed({ startedAt: '2026-02-30T00:00:00.000Z' }), { now: NOW })).includes('started-at-invalid'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ startedAt: 'not-a-date' }), { now: NOW })).includes('started-at-invalid'));
  const future = codes(validateReassemblyRecord(makePassed({ startedAt: '2099-01-01T00:00:00.000Z' }), { now: NOW }));
  assert.ok(future.includes('started-at-future'), JSON.stringify(future));
  assert.ok(codes(validateReassemblyRecord(makePassed({ finishedAt: '2019-01-01T00:00:00.000Z' }), { now: NOW })).includes('time-order-invalid'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ createdAt: '2099-01-01T00:00:00.000Z' }), { now: NOW })).includes('created-at-future'));
  assert.ok(codes(validateReassemblyRecord(makePassed({
    steps: [{ step: 1, label: 'x', checked: true, checkedAt: '2099-01-01T00:00:00.000Z' }],
  }), { now: NOW })).includes('step-checked-at-future'));
  // in-progress 必须有开始、无结束。
  assert.ok(codes(validateReassemblyRecord(makePassed({ result: 'in-progress', finishedAt: null }), { now: NOW })).includes('in-progress-start-required') === false);
  const inprog = makePassed({ result: 'in-progress', finishedAt: null });
  assert.equal(validateReassemblyRecord(inprog, { now: NOW }).ok, true);
});

test('禁止真实姓名/路径/BOM/原图：字段与自由文本双重拦截', () => {
  // 禁止字段（夹带真值/原图/BOM/真实姓名）。
  for (const field of ['truth', 'modelPath', 'photos', 'bom', 'parts', 'realName', 'name']) {
    const bad = validateReassemblyRecord(makePassed({ [field]: 'x' }), { now: NOW });
    assert.equal(bad.ok, false, field);
    assert.ok(codes(bad).includes('unknown-field') || codes(bad).includes('forbidden-field'), field);
  }
  // 自由文本：路径。
  assert.ok(codes(validateReassemblyRecord(makePassed({ observations: '见 C:\\secret\\photo.png' }), { now: NOW })).includes('path-like'));
  // 原图引用。
  assert.ok(codes(validateReassemblyRecord(makePassed({ observations: '对照原图确认' }), { now: NOW })).includes('original-image-ref'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ observations: 'flat_0.png' }), { now: NOW })).includes('original-image-ref'));
  // BOM 内容。
  assert.ok(codes(validateReassemblyRecord(makePassed({ observations: '按 BOM 表清点' }), { now: NOW })).includes('bom-content'));
  // 字节序 BOM 字符。
  assert.ok(codes(validateReassemblyRecord(makePassed({ observations: '\uFEFF隐藏标记' }), { now: NOW })).includes('byte-order-mark'));
  // 显式真实姓名声明。
  assert.ok(codes(validateReassemblyRecord(makePassed({ observations: '记录人：李四' }), { now: NOW })).includes('real-name-declaration'));
  // step 内夹带原图路径同样被拦截。
  const stepBad = makePassed({ steps: [{ step: 1, label: '看 photos/a.png', checked: true }] });
  assert.ok(codes(validateReassemblyRecord(stepBad, { now: NOW })).includes('original-image-ref'));
});

test('统一门禁：identityAccepted 必须 false，applied 必须 0', () => {
  assert.ok(codes(validateReassemblyRecord(makePassed({ identityAccepted: true }), { now: NOW })).includes('identity-accepted-must-be-false'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ applied: 1 }), { now: NOW })).includes('applied-must-be-zero'));
});

test('passed 必须有人工逐步勾选、起止时间、版本摘要、顺续步骤', () => {
  assert.ok(codes(validateReassemblyRecord(makePassed({ modelDigest: null }), { now: NOW })).includes('passed-model-digest-required'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ bookletDigest: null }), { now: NOW })).includes('passed-booklet-digest-required'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ startedAt: null }), { now: NOW })).includes('passed-start-required'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ finishedAt: null }), { now: NOW })).includes('passed-finish-required'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ steps: [] }), { now: NOW })).includes('passed-steps-required'));
  assert.ok(codes(validateReassemblyRecord(makePassed({
    steps: [{ step: 1, label: 'x', checked: false }],
  }), { now: NOW })).includes('passed-step-not-checked'));
  assert.ok(codes(validateReassemblyRecord(makePassed({
    steps: [{ step: 2, label: 'x', checked: true }],
  }), { now: NOW })).includes('passed-steps-not-sequential'));
  // steps 序号必须为正整数且不重复。
  assert.ok(codes(validateReassemblyRecord(makePassed({
    result: 'planned', steps: [{ step: 0, label: 'x', checked: true }], startedAt: null, finishedAt: null,
  }), { now: NOW })).includes('step-number-invalid'));
});

test('非 passed 状态按各自门槛校验，不冒充通过', () => {
  const blocked = makePassed({ result: 'blocked', observations: '缺少标尺，阻断' });
  assert.equal(validateReassemblyRecord(blocked, { now: NOW }).ok, true);
  const failed = makePassed({ result: 'failed', observations: '机关卡死，重试失败' });
  assert.equal(validateReassemblyRecord(failed, { now: NOW }).ok, true);
  assert.ok(codes(validateReassemblyRecord(makePassed({ result: 'failed', observations: '' }), { now: NOW })).includes('failed-observations-required'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ result: 'blocked', observations: '' }), { now: NOW })).includes('blocked-observations-required'));
  assert.ok(codes(validateReassemblyRecord(makePassed({ result: 'planned' }), { now: NOW })).includes('planned-time-must-be-empty'));
});

// ---------------------------------------------------------------------------
// 模块：只读汇总
// ---------------------------------------------------------------------------

test('summarizeReassembly 空集合诚实 not-collected，不宣称 physical-build', () => {
  const s = summarizeReassembly({ records: [], now: NOW });
  assert.equal(s.schema, SUMMARY_SCHEMA);
  assert.equal(s.recordCount, 0);
  assert.equal(s.passedCount, 0);
  assert.equal(s.physicalBuildClaimed, false);
  assert.equal(s.identityAccepted, false);
  assert.equal(s.applied, 0);
  assert.equal(s.readiness.state, 'not-collected');
  assert.equal(s.readiness.passed, false);
  assert.equal(s.readiness.reason, 'physical-reassembly-not-collected');
});

test('summarizeReassembly 有非法记录标记 invalid；仅计划态标记 in-progress；有通过才 passed', () => {
  const invalid = summarizeReassembly({ records: [null], now: NOW });
  assert.equal(invalid.readiness.state, 'invalid');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.invalidCount, 1);

  const blank = createBlankReassemblyRecord({ objectId: 'o', familyId: 'f', now: NOW });
  const planned = summarizeReassembly({ records: [blank], now: NOW });
  assert.equal(planned.readiness.state, 'in-progress');
  assert.equal(planned.readiness.passed, false);
  assert.equal(planned.byResult.planned, 1);

  const passed = summarizeReassembly({ records: [makePassed()], now: NOW });
  assert.equal(passed.readiness.state, 'passed');
  assert.equal(passed.readiness.passed, true);
  assert.equal(passed.passedCount, 1);
  assert.equal(passed.physicalBuildClaimed, false);
});

// ---------------------------------------------------------------------------
// CLI：init 只建新目录、不覆盖；validate/summarize 只读
// ---------------------------------------------------------------------------

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'orca53b-reassembly-'));
test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 只清理自建目录 */ }
});

test('CLI --help 退出 0，混用参数退出 2', () => {
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /physical-reassembly/);
  assert.equal(run(['--help', 'validate']).status, 2);
  assert.equal(run(['bogus']).status, 2);
  assert.equal(run(['validate', '--out', 'x']).status, 2);
  assert.equal(run(['init', '--out', 'x', '--out', 'y']).status, 2);
  assert.equal(run(['validate']).status, 2);
});

test('CLI init 只在全新目录创建空白记录，拒绝已存在目录且不覆盖', () => {
  const target = path.join(TMP, 'fresh-dir');
  const r = run(['init', '--out', target, '--object-id', 'lantern-01-r1', '--family-id', 'lantern-01']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const body = JSON.parse(r.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.created, true);
  assert.equal(body.result, 'planned');
  const recordFile = path.join(target, 'reassembly.json');
  assert.ok(fs.existsSync(recordFile));
  const before = fs.readFileSync(recordFile, 'utf8');
  const record = JSON.parse(before);
  assert.equal(record.schema, PHYSICAL_REASSEMBLY_SCHEMA);
  assert.equal(record.result, 'planned');

  // 再次 init 同一目录：拒绝，且原文件字节不变。
  const again = run(['init', '--out', target]);
  assert.equal(again.status, 2);
  assert.ok(JSON.parse(again.stdout).errors.some((e) => e.code === 'target-exists'));
  assert.equal(fs.readFileSync(recordFile, 'utf8'), before);
});

test('CLI init 拒绝不安全 object-id/family-id 与无父目录路径', () => {
  assert.equal(run(['init', '--out', path.join(TMP, 'bad-id'), '--object-id', '../x']).status, 2);
  assert.equal(run(['init', '--out', path.join(TMP, 'bad-fam'), '--family-id', 'a/b']).status, 2);
  assert.equal(run(['init', '--out', path.join(TMP, 'missing-parent', 'child')]).status, 2);
});

test('CLI validate 只读：合法 0、非法 1，文件不被改写', () => {
  const dir = path.join(TMP, 'validate-dir');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'reassembly.json');
  fs.writeFileSync(file, JSON.stringify(makePassed(), null, 2));
  const before = fs.readFileSync(file, 'utf8');

  const ok = run(['validate', '--record', file]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(JSON.parse(ok.stdout).ok, true);

  const badFile = path.join(dir, 'bad.json');
  fs.writeFileSync(badFile, JSON.stringify(makePassed({ modelDigest: null })));
  const bad = run(['validate', '--record', badFile]);
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).ok, false);

  // 只读保证：两份文件内容均未变化。
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.ok(fs.existsSync(badFile));
});

test('CLI summarize 只读汇总目录；空目录诚实 not-collected', () => {
  const empty = path.join(TMP, 'empty-dir');
  fs.mkdirSync(empty);
  const e = run(['summarize', '--records', empty]);
  assert.equal(e.status, 0, e.stdout + e.stderr);
  const eBody = JSON.parse(e.stdout);
  assert.equal(eBody.readiness.state, 'not-collected');
  assert.equal(eBody.passedCount, 0);
  assert.equal(eBody.physicalBuildClaimed, false);

  const dir = path.join(TMP, 'sum-dir');
  fs.mkdirSync(dir);
  const f1 = path.join(dir, 'a.json');
  const f2 = path.join(dir, 'b.json');
  fs.writeFileSync(f1, JSON.stringify(makePassed()));
  fs.writeFileSync(f2, JSON.stringify(createBlankReassemblyRecord({ objectId: 'o', familyId: 'f' })));
  const before1 = fs.readFileSync(f1, 'utf8');
  const before2 = fs.readFileSync(f2, 'utf8');

  const s = run(['summarize', '--records', dir]);
  assert.equal(s.status, 0, s.stdout + s.stderr);
  const body = JSON.parse(s.stdout);
  assert.equal(body.recordCount, 2);
  assert.equal(body.passedCount, 1);
  assert.equal(body.byResult.passed, 1);
  assert.equal(body.byResult.planned, 1);
  assert.equal(body.physicalBuildClaimed, false);

  // 只读保证。
  assert.equal(fs.readFileSync(f1, 'utf8'), before1);
  assert.equal(fs.readFileSync(f2, 'utf8'), before2);
});

test('CLI validate/summarize 输出不回显绝对路径、原图、BOM、真实姓名', () => {
  const dir = path.join(TMP, 'redact-dir');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'r.json');
  fs.writeFileSync(file, JSON.stringify(makePassed({
    observations: '见 C:\\secret\\flat_0.png，记录人：王五，按 BOM 表',
  })));
  const v = run(['validate', '--record', file]);
  assert.equal(v.status, 1);
  assert.ok(!v.stdout.includes('C:\\secret'));
  assert.ok(!v.stdout.includes('flat_0.png'));
  assert.ok(!v.stdout.includes('王五'));
  assert.ok(!v.stdout.includes('BOM 表'));
  const s = run(['summarize', '--records', dir]);
  assert.equal(s.status, 0);
  assert.ok(!s.stdout.includes('C:\\secret'));
  assert.ok(!s.stdout.includes(TMP));
});
