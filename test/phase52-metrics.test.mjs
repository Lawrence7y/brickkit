// Phase 52B：干预指标与只读报告 CLI 回归。
// 只使用本地仓库 Node 与内置模块；不联网、不改旧会话、不写生产目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  computeInterventionMetrics,
  mergeSessionInput,
  METRICS_SCHEMA_VERSION,
  CYCLE_EVENT_FILE,
  CYCLE_STATE_FILE,
  TASKS_FILE,
  STATE_FILE,
} from '../src/core/session-intervention-metrics.js';
import {
  run,
  parseArgs,
  buildReportFromSession,
  assertSanitized,
  defaultRoot,
} from '../tools/session-cycle-report.mjs';

const V = Object.freeze({ modelSha: 'a'.repeat(64), photoHash: 'b'.repeat(64) });
const V_OLD = Object.freeze({ modelSha: 'c'.repeat(64), photoHash: 'b'.repeat(64) });
const T0 = '2026-01-01T00:00:00.000Z';
const T5 = '2026-01-01T00:00:05.000Z';
const T12 = '2026-01-01T00:00:12.000Z';
const T20 = '2026-01-01T00:00:20.000Z';

function gapCodes(metrics) {
  return metrics.gaps.map((g) => g.code);
}

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'phase52-metrics-'));
}

function makeSession(root, id = 'metrics-session') {
  const dir = path.join(root, 'work', id);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function snapshotTree(dir) {
  const out = {};
  const walk = (p) => {
    for (const name of fs.readdirSync(p).sort()) {
      const full = path.join(p, name);
      const st = fs.statSync(full, { bigint: true });
      out[path.relative(dir, full).split(path.sep).join('/')] = `${st.mtimeNs}:${st.size}`;
      if (st.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

test('等待时间：createdAt→startedAt 与运行/总耗时只用显式时间戳', () => {
  const tasks = [Object.freeze({
    id: 'task-000001', kind: 'photo-register-retake', status: 'ok',
    createdAt: T0, startedAt: T5, endedAt: T20, inputVersion: V,
  })];
  const metrics = computeInterventionMetrics({ events: [], tasks, state: { version: V } });
  assert.equal(metrics.durations.queueMs, 5000);
  assert.equal(metrics.durations.runMs, 15000);
  assert.equal(metrics.durations.totalMs, 20000);
  assert.equal(metrics.durations.tasks[0].queueMs, 5000);
  assert.equal(metrics.durations.tasks[0].runMs, 15000);
  assert.equal(metrics.durations.tasks[0].totalMs, 20000);
  assert.equal(metrics.durations.tasks[0].versionCurrent, true);
  assert.equal(metrics.schemaVersion, METRICS_SCHEMA_VERSION);
  assert.deepEqual(metrics.safe, { identityAccepted: false, applied: 0 });
});

test('重启/中断任务：不补造 still-running 时长，披露 interrupted 缺口', () => {
  const tasks = [
    { id: 'task-000001', kind: 'photo-part-review', status: 'interrupted', createdAt: T0, startedAt: T5, endedAt: T12, inputVersion: V },
    { id: 'task-000002', kind: 'review-global-assembly', status: 'running', createdAt: T0, startedAt: T5, endedAt: null, inputVersion: V },
  ];
  deepFreeze(tasks);
  const metrics = computeInterventionMetrics({ events: [], tasks, state: { version: V } });
  const codes = gapCodes(metrics);
  assert.ok(codes.includes('interrupted-task'));
  assert.ok(codes.includes('not-finished'));
  // 中断任务有显式 endedAt，可报告实测等待/运行；running 任务没有 endedAt → null。
  assert.equal(metrics.durations.tasks[0].queueMs, 5000);
  assert.equal(metrics.durations.tasks[1].runMs, null);
  assert.equal(metrics.durations.tasks[1].totalMs, null);
  assert.equal(metrics.durations.tasks[1].status, 'running');
});

test('缺时间：null 且逐字段披露缺口，不取当前时间', () => {
  const tasks = [
    { id: 'task-000001', kind: 'photo-part-review', status: 'ok', createdAt: T0, startedAt: null, endedAt: T20 },
    { id: 'task-000002', kind: 'review-global-assembly', status: 'ok', createdAt: null, startedAt: T5, endedAt: T20 },
  ];
  const metrics = computeInterventionMetrics({ events: [], tasks, state: { version: V } });
  assert.equal(metrics.durations.tasks[0].queueMs, null);
  assert.equal(metrics.durations.tasks[0].runMs, null);
  assert.equal(metrics.durations.tasks[0].totalMs, 20000);
  assert.equal(metrics.durations.tasks[1].queueMs, null);
  const codes = gapCodes(metrics);
  assert.ok(codes.includes('missing-time'));
  const missingFields = metrics.gaps.filter((g) => g.code === 'missing-time').map((g) => g.field);
  assert.ok(missingFields.includes('startedAt'));
  assert.ok(missingFields.includes('createdAt'));
});

test('倒序：负时长返回 null 并披露 reverse-time', () => {
  const tasks = [
    { id: 'task-000001', kind: 'photo-part-review', status: 'ok', createdAt: T20, startedAt: T5, endedAt: T0 },
  ];
  const events = [
    { eventId: 'e1', type: 'EVIDENCE_READY', at: T20, version: V },
    { eventId: 'e2', type: 'REVIEW_COMPLETED', at: T5, version: V },
  ];
  const metrics = computeInterventionMetrics({ events, tasks, state: { version: V } });
  assert.equal(metrics.durations.tasks[0].queueMs, null);
  assert.equal(metrics.durations.tasks[0].runMs, null);
  assert.equal(metrics.durations.tasks[0].totalMs, null);
  assert.ok(gapCodes(metrics).includes('reverse-time'));
  assert.ok(metrics.gaps.some((g) => g.code === 'reverse-time' && g.source === 'events'));
  // 倒序只披露、不丢事件计数。
  assert.equal(metrics.counts.reviewCount, 1);
});

test('跨版本：旧版本确认/拒绝不计入当前结论，VERSION_CHANGED 仍计入失效', () => {
  const events = [
    { eventId: 'e1', type: 'USER_CONFIRMED', at: T0, version: V_OLD },
    { eventId: 'e2', type: 'USER_REJECTED', at: T5, version: V_OLD },
    { eventId: 'e3', type: 'VERSION_CHANGED', at: T12, version: V_OLD },
    { eventId: 'e4', type: 'USER_CONFIRMED', at: T20, version: V },
  ];
  const tasks = [
    { id: 'task-000001', kind: 'photo-part-review', status: 'ok', createdAt: T0, startedAt: T5, endedAt: T12, inputVersion: V_OLD },
  ];
  const metrics = computeInterventionMetrics({ events, tasks, state: { version: V } });
  assert.equal(metrics.counts.confirmationCount, 1);
  assert.equal(metrics.counts.rejectionCount, 0);
  assert.equal(metrics.counts.versionInvalidations, 1);
  assert.equal(metrics.excluded.crossVersion, 2);
  assert.ok(gapCodes(metrics).includes('cross-version-event'));
  assert.ok(gapCodes(metrics).includes('cross-version-task'));
  assert.equal(metrics.durations.tasks[0].versionCurrent, false);
});

test('重复事件：相同 eventId 只计一次并披露 duplicate', () => {
  const event = { eventId: 'same-id', type: 'USER_CONFIRMED', at: T0, version: V };
  const metrics = computeInterventionMetrics({
    events: [event, { ...event }, event],
    tasks: [],
    state: { version: V },
  });
  assert.equal(metrics.counts.confirmationCount, 1);
  assert.equal(metrics.excluded.duplicate, 2);
  assert.ok(gapCodes(metrics).includes('duplicate-event'));
});

test('无显式事件时只从任务终态推断，确认/拒绝保守为 null', () => {
  const tasks = [
    { id: 'task-000001', kind: 'photo-register-retake', status: 'ok', createdAt: T0, startedAt: T5, endedAt: T12 },
    { id: 'task-000002', kind: 'photo-part-review', status: 'ok', createdAt: T0, startedAt: T5, endedAt: T12 },
    { id: 'task-000003', kind: 'review-global-assembly', status: 'stale', createdAt: T0, startedAt: null, endedAt: T12 },
  ];
  const metrics = computeInterventionMetrics({ tasks, state: { version: V } });
  assert.equal(metrics.counts.retakeCount, 1);
  assert.equal(metrics.counts.reviewCount, 1);
  assert.equal(metrics.counts.globalRecomputeCount, 0);
  assert.equal(metrics.counts.versionInvalidations, 1);
  assert.equal(metrics.counts.confirmationCount, null);
  assert.equal(metrics.counts.rejectionCount, null);
  assert.equal(metrics.counts.interventionCount, null);
  assert.ok(gapCodes(metrics).includes('missing-events'));
});

test('输入不变：冻结输入后计算不得改写任何字段', () => {
  const input = deepFreeze({
    events: [
      { eventId: 'e1', type: 'RETAKE_REGISTERED', at: T0, version: V, secret: 'do-not-touch' },
    ],
    tasks: [
      { id: 'task-000001', kind: 'photo-register-retake', status: 'ok', createdAt: T0, startedAt: T5, endedAt: T20, inputVersion: V },
    ],
    state: { version: V, hidden: 'untouched' },
  });
  const before = JSON.stringify(input);
  const a = computeInterventionMetrics(input);
  const b = computeInterventionMetrics(input);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(a, b);
});

test('mergeSessionInput 合并显式来源且不读时钟', () => {
  const merged = mergeSessionInput({
    events: [{ eventId: 'e1', type: 'RETAKE_REQUESTED', at: T0, version: V }],
    cycleDoc: { state: { version: V }, events: [{ eventId: 'e2', type: 'RETAKE_REGISTERED', at: T5, version: V }] },
    tasksDoc: { tasks: [{ id: 'task-000001', status: 'ok' }] },
    storeState: { photoVersion: { hash: 'b'.repeat(64) } },
  });
  assert.equal(merged.events.length, 2);
  assert.equal(merged.tasks.length, 1);
  assert.equal(merged.state.version.modelSha, V.modelSha);
});

test('CLI：合法会话输出脱敏 JSON，退出码 0', () => {
  const root = tempRoot();
  const dir = makeSession(root);
  fs.writeFileSync(path.join(dir, CYCLE_EVENT_FILE), [
    JSON.stringify({ eventId: 'e1', type: 'USER_CONFIRMED', at: T0, version: V }),
    JSON.stringify({ eventId: 'e2', type: 'RETAKE_REGISTERED', at: T5, version: V }),
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, CYCLE_STATE_FILE), JSON.stringify({ state: { version: V }, events: [] }));
  fs.writeFileSync(path.join(dir, TASKS_FILE), JSON.stringify({
    tasks: [{ id: 'task-000001', kind: 'photo-register-retake', status: 'ok', createdAt: T0, startedAt: T5, endedAt: T20, inputVersion: V }],
  }));
  fs.writeFileSync(path.join(dir, STATE_FILE), JSON.stringify({ version: V }));
  const before = snapshotTree(dir);
  let out = '';
  let err = '';
  const code = run(['--session', 'metrics-session', '--root', root], {
    root,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
  });
  assert.equal(code, 0, err);
  assert.equal(err, '');
  const report = JSON.parse(out);
  assert.equal(report.sessionId, 'metrics-session');
  assert.equal(report.counts.confirmationCount, 1);
  assert.equal(report.counts.retakeCount, 1);
  assert.equal(report.durations.queueMs, 5000);
  assert.deepEqual(report.safe, { identityAccepted: false, applied: 0 });
  assert.ok(!out.includes(root));
  assert.ok(!out.includes('\\'));
  assert.deepEqual(snapshotTree(dir), before, 'CLI 不得写会话目录');
  fs.rmSync(root, { recursive: true, force: true });
});

test('CLI：非法输入一律退出 2，且不打印绝对路径', () => {
  const root = tempRoot();
  const dir = makeSession(root, 'bad-input');
  fs.writeFileSync(path.join(dir, TASKS_FILE), '{not json');
  const cases = [
    [],
    ['--session', '../escape'],
    ['--session', 'bad-input', '--session-dir', dir],
    ['--session', 'bad-input', '--extra'],
    ['--session', 'bad-input', '--root', root, '--session-dir', dir],
  ];
  for (const argv of cases) {
    let out = '';
    let err = '';
    const code = run(argv, { root, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    assert.equal(code, 2, JSON.stringify(argv));
    assert.equal(out, '');
    assert.ok(!err.includes(root), err);
  }
  // 非法 JSON 也退出 2。
  let err = '';
  const code = run(['--session', 'bad-input', '--root', root], { root, stdout: { write() {} }, stderr: { write: (s) => { err += s; } } });
  assert.equal(code, 2);
  assert.ok(/invalid|非法|失败|JSON/i.test(err));
  fs.rmSync(root, { recursive: true, force: true });
});

test('CLI：路径越界（符号链接）退出 2', () => {
  const root = tempRoot();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'phase52-outside-'));
  const dir = makeSession(root, 'linked');
  const link = path.join(dir, 'escape');
  try {
    fs.symlinkSync(outside, link, 'junction');
  } catch {
    // 某些平台不允许创建 junction；跳过符号链接子用例。
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    return;
  }
  let err = '';
  const code = run(['--session-dir', link, '--root', root], { root, stdout: { write() {} }, stderr: { write: (s) => { err += s; } } });
  assert.equal(code, 2);
  assert.ok(!err.includes(root));
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test('CLI：--help 退出 0；parseArgs 拒绝缺值与未知参数', () => {
  let out = '';
  const code = run(['--help'], { stdout: { write: (s) => { out += s; } }, stderr: { write() {} } });
  assert.equal(code, 0);
  assert.ok(out.includes('session-cycle-report'));
  assert.throws(() => parseArgs(['--session']), /需要一个值/);
  assert.throws(() => parseArgs(['--session', 'abc', 'stray']), /未知参数/);
  assert.equal(parseArgs(['--session', 'abc']).sessionId, 'abc');
  assert.ok(path.isAbsolute(defaultRoot()));
  assert.equal(buildReportFromSession(['--help'], { root: tempRoot() }), null);
});

test('脱敏：输入里的路径/原图/真值不进入输出，assertSanitized 拒绝危险字段', () => {
  const root = tempRoot();
  const dir = makeSession(root, 'redaction');
  const leak = `${path.sep}secret${path.sep}raw${path.sep}truth.jpg`;
  fs.writeFileSync(path.join(dir, CYCLE_EVENT_FILE), JSON.stringify({
    eventId: 'e1', type: 'USER_CONFIRMED', at: T0, version: V,
    file: leak, rawImageBase64: 'AAAA', truth: { partId: 'p1', score: 1 },
  }) + '\n');
  fs.writeFileSync(path.join(dir, TASKS_FILE), JSON.stringify({
    tasks: [{
      id: 'task-000001', kind: 'photo-part-review', status: 'ok',
      createdAt: T0, startedAt: T5, endedAt: T20, inputVersion: V,
      result: { image: leak, truth: 'secret' }, log: [{ at: T0, message: leak }],
    }],
  }));
  let out = '';
  const code = run(['--session', 'redaction', '--root', root], { root, stdout: { write: (s) => { out += s; } }, stderr: { write() {} } });
  assert.equal(code, 0);
  assert.ok(!out.includes('secret'));
  assert.ok(!out.includes('raw'));
  assert.ok(!out.includes('truth'));
  assert.ok(!out.includes('image'));
  assert.ok(!out.includes('result'));
  assert.ok(!out.includes(leak));
  assert.throws(() => assertSanitized({ file: 'a.jpg' }), /白名单/);
  assert.throws(() => assertSanitized({ value: leak }), /路径/);
  assert.doesNotThrow(() => assertSanitized({ counts: { retakeCount: 1 }, version: V }));
  fs.rmSync(root, { recursive: true, force: true });
});

test('CLI 子进程：--root 参数生效，非法输入退出码为 2', () => {
  const root = tempRoot();
  const dir = makeSession(root, 'subprocess');
  fs.writeFileSync(path.join(dir, CYCLE_EVENT_FILE), JSON.stringify({
    eventId: 'e1', type: 'USER_CONFIRMED', at: T0, version: V,
  }) + '\n');
  const script = fileURLToPath(new URL('../tools/session-cycle-report.mjs', import.meta.url));
  const ok = spawnSync(process.execPath, [script, '--session', 'subprocess', '--root', root], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).counts.confirmationCount, 1);
  const bad = spawnSync(process.execPath, [script, '--session', '../escape', '--root', root], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.ok(!bad.stdout.includes(root));
  fs.rmSync(root, { recursive: true, force: true });
});

test('兼容 Phase 52A 状态：history/expect 版本键可直接喂给指标', () => {
  const merged = mergeSessionInput({
    cycleDoc: {
      version: V,
      history: [
        { eventId: 'e1', type: 'USER_CONFIRMED', at: T0, expect: V },
        { eventId: 'e2', type: 'VERSION_CHANGED', at: T5, expect: V_OLD },
      ],
    },
  });
  assert.equal(merged.events.length, 2);
  const metrics = computeInterventionMetrics(merged);
  assert.equal(metrics.counts.confirmationCount, 1);
  assert.equal(metrics.counts.versionInvalidations, 1);
  assert.equal(metrics.sources.state.version.modelSha, V.modelSha);
});
