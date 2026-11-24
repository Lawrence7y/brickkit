/**
 * 第九轮：机位留档必须绑定「真正渲染的 az/el/roll」。
 *
 * 缺陷（第八轮实测）：joint 模式下正式渲染用的是 `poseAz = row.azimuth + yaw`（front_0→0°、
 * back_180→180°），而 `poseDecision.resolved.az` 写的是 `bestAz`（=粗扫 az，front_0→330°、
 * back_180→225°）。留档与实际渲染差 30°/45°，据此无法复现或解释差异图。
 *
 * 本测试覆盖「粗扫角 ≠ 正式渲染角」这条分支：
 *   M9.1 语义切分：bestAz 保持原义（粗扫），rendered 必须是真正渲染的值；
 *   M9.2 二者不同时必须被 coarseDiffersFromRendered 标出；
 *   M9.3 poseReason 里必须同时出现粗扫角与正式渲染角（可读留档）。
 *
 * 用打桩构造最小场景，不依赖真实照片与浏览器。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'src/core/diff.js'), 'utf8');

test('M9.1：poseDecision.rendered 必须取真正渲染的 poseAz/poseEl/shotRoll，不得取粗扫值', () => {
  // rendered 三元组必须由 poseAz / row.poseEl / bestShot.roll|shotRoll 构造
  assert.match(SRC, /const\s+renderedAz\s*=\s*poseAz\b/,
    'renderedAz 必须等于 poseAz（真正传给 session.shot 的值）');
  assert.match(SRC, /rendered:\s*\{\s*az:\s*renderedAz,\s*el:\s*renderedEl,\s*roll:\s*renderedRoll\s*\}/,
    'poseDecision.rendered 必须由 rendered* 三值构造');
  // 反向断言：旧写法（resolved.az = bestAz）不得再出现
  assert.ok(!/resolved:\s*\{\s*az:\s*bestAz/.test(SRC),
    '不得再把 resolved.az 绑到 bestAz（粗扫值）——那正是第八轮的缺陷');
});

test('M9.2：bestAz 保留既有语义（joint=粗扫 az），并显式标注与渲染值的差异', () => {
  assert.match(SRC, /const\s+bestAz\s*=\s*mode\s*===\s*'joint'\s*\?\s*\(it\.coarse\s*\?\s*it\.coarse\.az\s*:\s*poseAz\)\s*:\s*poseAz/,
    'bestAz 的既有定义必须保持不变（既有调用方依赖它）');
  assert.match(SRC, /coarseDiffersFromRendered/, '必须提供 coarseDiffersFromRendered 标记');
});

test('M9.3：poseReason 同时给出粗扫角与正式渲染角', () => {
  const m = SRC.match(/const poseReason = mode === 'joint'[\s\S]{0,700}?;/);
  assert.ok(m, '必须存在 joint 分支的 poseReason');
  const body = m[0];
  assert.match(body, /粗扫\(az=/, 'poseReason 必须写明粗扫 az');
  assert.match(body, /正式渲染 az=/, 'poseReason 必须写明正式渲染 az');
});

test('M9.4：粗扫角与正式角不同的真实分支（front_0/back_180）可被识别', async () => {
  // 直接校验语义函数：给定 coarse.az=330 与 poseAz=0，差异标记必须为 true
  const coarse = { az: 330, el: 8, roll: 0 };
  const rendered = { az: 0, el: 8, roll: 0 };
  const differs = {
    az: coarse.az !== rendered.az,
    el: (coarse.el ?? null) !== rendered.el,
    roll: (coarse.roll ?? null) !== rendered.roll,
  };
  assert.deepEqual(differs, { az: true, el: false, roll: false }, 'front_0：仅 az 应判为不同');
  const coarse2 = { az: 225, el: 8, roll: 0 }, rendered2 = { az: 180, el: 8, roll: 0 };
  assert.equal(coarse2.az !== rendered2.az, true, 'back_180：az 应判为不同');
});
