// 真实 CLI 的 optimize 退出码契约（PRD FR-06 / 目标里的「否决与退出码」）：
//   0 = converged / budget-exhausted（有结论，无论是否接受过候选）
//   3 = needs-input（缺模型 / 缺清单 / 清单不可解析）——缺输入不是用法错误
//   1 = failed（执行异常）
//   2 = 用法错误（未知阶段、非法参数）——不应被缺输入冒用
//
// 这里用真实子进程跑 `tools/photo-loop.mjs`，不是调用 runCli 的返回值：
// 退出码只在真实进程边界上才有意义，函数返回值证明不了它。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function mkRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bk-opt-exit-'));
}

/** 建会话骨架；`withModel` 决定是否写模型，`modelText` 可注入非法内容。 */
function mkSession(root, id, { withModel = true, modelText = null, manifest = 'ok', photos = ['flat_0.png'] } = {}) {
  const sessionDir = path.join(root, 'work', id);
  fs.mkdirSync(path.join(sessionDir, 'photos'), { recursive: true });
  fs.mkdirSync(path.join(sessionDir, 'loop'), { recursive: true });
  for (const f of photos) {
    fs.copyFileSync(path.join(ROOT, 'bench/fixtures/cottage-photos', f), path.join(sessionDir, 'photos', f));
  }
  if (manifest === 'ok') {
    fs.writeFileSync(path.join(sessionDir, 'loop/photos.json'), `${JSON.stringify({
      photos: photos.map((f, i) => ({ id: f.replace('.png', ''), file: f, kind: 'exterior', azimuth: i * 90, elevation: 0, roll: 0 })),
    }, null, 2)}\n`);
  } else if (manifest === 'broken') {
    fs.writeFileSync(path.join(sessionDir, 'loop/photos.json'), '{ this is not json');
  } // manifest === 'missing' → 不写
  if (withModel) {
    const text = modelText ?? `${JSON.stringify({
      format: 'brickbuild', version: '0.2', meta: { name: id },
      steps: [{ n: 1, title: '底板' }],
      parts: [{ id: 'p1', part: '3007', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
    }, null, 2)}\n`;
    fs.writeFileSync(path.join(sessionDir, 'model.brick.json'), text);
  }
  return sessionDir;
}

function runCli(root, args) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/photo-loop.mjs'), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 600000, shell: false,
    env: { ...process.env },
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

test('退出码：缺模型 → needs-input（3），不是用法错误（2）', () => {
  const root = mkRoot();
  try {
    mkSession(root, 'exit-nomodel', { withModel: false });
    const r = runCli(root, ['exit-nomodel', 'optimize', '--work-root', root, '--json']);
    assert.equal(r.status, 3, `缺模型应退出 3，实际 ${r.status}\n${r.stderr}`);
    const summary = JSON.parse(r.stdout.trim());
    assert.equal(summary.optimize.status, 'needs-input');
    assert.equal(summary.optimize.stopReason, 'missing-evidence');
    assert.match(summary.optimize.stopDetail, /没有模型/);
    assert.equal(summary.exportGate.passed, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('退出码：清单缺失 → needs-input（3）', () => {
  const root = mkRoot();
  try {
    mkSession(root, 'exit-nomanifest', { manifest: 'missing' });
    const r = runCli(root, ['exit-nomanifest', 'optimize', '--work-root', root, '--json']);
    assert.equal(r.status, 3, `缺清单应退出 3，实际 ${r.status}\n${r.stderr}`);
    const summary = JSON.parse(r.stdout.trim());
    assert.equal(summary.optimize.status, 'needs-input');
    assert.match(summary.optimize.stopDetail, /照片清单/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('退出码：模型不是合法 JSON → needs-input（3），不抛 ENOENT/解析异常', () => {
  const root = mkRoot();
  try {
    mkSession(root, 'exit-badmodel', { modelText: '{ broken json' });
    const r = runCli(root, ['exit-badmodel', 'optimize', '--work-root', root, '--json']);
    assert.equal(r.status, 3, `模型不可解析应退出 3，实际 ${r.status}\n${r.stderr}`);
    const summary = JSON.parse(r.stdout.trim());
    assert.equal(summary.optimize.status, 'needs-input');
    assert.match(summary.optimize.stopDetail, /不是合法 JSON/);
    assert.doesNotMatch(r.stderr, /at Object\.readFileSync/, '不得把解析失败冒成未捕获异常栈');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('退出码：未知模式仍是用法错误（2）', () => {
  const root = mkRoot();
  try {
    mkSession(root, 'exit-usage');
    const r = runCli(root, ['exit-usage', 'optimise', '--work-root', root]);
    assert.equal(r.status, 2, `未知阶段应退出 2，实际 ${r.status}\n${r.stderr}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('退出码：缺输入时也写出 optimize-run.json，且不冒充可交付', () => {
  const root = mkRoot();
  try {
    const sessionDir = mkSession(root, 'exit-artifact', { withModel: false });
    const r = runCli(root, ['exit-artifact', 'optimize', '--work-root', root, '--json']);
    assert.equal(r.status, 3);
    const file = path.join(sessionDir, 'optimize', 'optimize-run.json');
    assert.ok(fs.existsSync(file), '缺输入也要留一份可读结论，便于页面显示原因');
    const run = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(run.status, 'needs-input');
    assert.equal(run.deliveryEligible, false);
    assert.equal(run.used.rounds, 0, '缺输入不得消耗轮次');
    assert.ok(Array.isArray(run.blocking) && run.blocking.length, '必须给出机器可读的缺项清单');
    assert.equal(run.blocking[0].code, 'model-missing');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
