// 权重 / 双门槛口径一致性：CLI 帮助文本、页面工作台趋势分、基准 manifest 的三处口径必须同源。
//
// 背景（审查 W4 遗留 + 本次一致性收口）：
//   · `cli/brickkit.mjs` 的 diff 帮助曾写 0.35/0.15/0.20/0.20/0.10（已废弃的 sweep 权重）；
//   · `src/viewer/photo-workbench.js` 的浏览器趋势分也照抄了同一组旧权重；
//   · 真值是 `src/core/diff.js` 的 `JOINT_W = {iou .45, aspect .10, color .05, structure .22, rawIou .18}`，
//     基准 manifest 的 `config.jointW` 与之逐字段相等。
// 本文件只读源码文本与导出常量，不跑 CLI 测量、不启浏览器。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { JOINT_W } from '../src/core/diff.js';
import { TREND_WEIGHTS } from '../src/viewer/photo-workbench.js';
import { deriveStaleAwareStatus } from '../src/viewer/session-workflow.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const MANIFEST_REL = 'bench/manifests/lantern-gt.v1.json';

test('权重单一来源：JOINT_W / TREND_WEIGHTS / manifest.config.jointW 逐字段相等且合计 1', () => {
  const manifest = JSON.parse(read(MANIFEST_REL));
  assert.deepEqual({ ...TREND_WEIGHTS }, { ...JOINT_W }, '页面趋势分权重必须与 diff.js 的 JOINT_W 相同');
  assert.deepEqual(manifest.config.jointW, { ...JOINT_W }, '基准 manifest 的 jointW 必须与 diff.js 相同');
  const sum = Object.values(JOINT_W).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `权重合计必须是 1，实得 ${sum}`);
  // 几何合计 0.95、颜色 0.05（AGENTS.md 的「零件位置占 95%」口径）。
  const geometry = JOINT_W.iou + JOINT_W.aspect + JOINT_W.structure + JOINT_W.rawIou;
  assert.ok(Math.abs(geometry - 0.95) < 1e-9, `几何权重合计应为 0.95，实得 ${geometry}`);
  assert.equal(JOINT_W.color, 0.05);
});

test('photo-workbench 源码里不再出现旧 sweep 权重组合', () => {
  const src = read('src/viewer/photo-workbench.js');
  // 旧组合是 0.35 / 0.15 / 0.20 / 0.20 / 0.10（sweep 公式），页面不得再硬编码。
  assert.doesNotMatch(src, /0\.35\s*\*\s*silhouetteIoU/, '趋势分不得再用 0.35 归一 IoU 权重');
  assert.doesNotMatch(src, /0\.15\s*\*\s*bboxAspectSim/, '趋势分不得再用 0.15 长宽比权重');
  assert.match(src, /TREND_WEIGHTS\.iou/, '趋势分必须取自 TREND_WEIGHTS');
  assert.match(src, /TREND_WEIGHTS\.structure/);
});

test('CLI diff 帮助：权重与双门槛口径都和代码真值一致', () => {
  const src = read('cli/brickkit.mjs');
  const line = src.split('\n').find((l) => /0\.45 归一IoU/.test(l));
  assert.ok(line, 'diff 帮助必须写明 0.45 归一 IoU（JOINT_W 真值）');
  assert.match(line, /0\.10 长宽比/);
  assert.match(line, /0\.05 颜色直方图/);
  assert.match(line, /0\.22 色块结构/);
  assert.match(line, /0\.18 未归一IoU/);
  // 旧权重不得再出现在帮助里（判读以代码真值为准，帮助也必须一致）。
  assert.doesNotMatch(line, /0\.35 归一IoU/, '不得再写 0.35 归一 IoU');
  assert.doesNotMatch(line, /0\.20 颜色直方图/, '不得再写 0.20 颜色权重');
  // 双门槛：总分 + structuralGate 必须同时写明，并列出五个单视角否决条件。
  assert.match(line, /structuralGate\.passed/);
  assert.match(line, /score<0\.48/);
  assert.match(line, /silhouetteIoU<0\.54/);
  assert.match(line, /peripheralIoU<0\.42/);
  assert.match(line, /chiralMismatch/);
  assert.match(line, /structureSim<0\.22 且 colorSim<0\.25/);
});

test('CLI diff 帮助不再把「总分 ≥ 0.6」单独写成通过条件', () => {
  const src = read('cli/brickkit.mjs');
  assert.doesNotMatch(src, /overall\.score ≥ 0\.6 退出 0，低于退出 1/, '旧文案把双门槛写成了单门槛');
  // 退出码语义必须与 cli 代码一致：0 = 总分 + gate 同时达标。
  assert.match(src, /const pass = report\.overall\.score >= 0\.6 && gatePassed;/);
});

test('状态页对账口径与 diff 一致：0.6 且 gate.passed（调用真实 deriveStaleAwareStatus）', () => {
  // 旧断言只读 session.js 源码正则；判定已迁入 session-workflow.js，改为调用真实函数验证行为。
  const view = (diff) => deriveStaleAwareStatus({ status: { diff } }).diff;

  // ① 0.6 门槛：低于 0.6 即使 gatePassed / ok 为真也不得写成通过；0.6 是正例。
  const low = view({ score: 0.55, gatePassed: true, ok: true });
  assert.match(low.text, /未达 0\.6/, '低分必须显示「未达 0.6」');
  assert.doesNotMatch(low.text, /双门槛通过/);
  const edge = view({ score: 0.6, gatePassed: true, ok: true });
  assert.match(edge.text, /双门槛通过/, '0.6 且其余齐备必须通过');
  assert.equal(edge.tone, 'sb-ok');

  // ② 结构门禁：gatePassed=false 即使高分且 ok 为真也不得写成通过。
  const structure = view({ score: 0.86, gatePassed: false, ok: true });
  assert.match(structure.text, /结构门禁未过/, '结构失败必须显示对应文案');
  assert.doesNotMatch(structure.text, /双门槛通过/);

  // ③ 服务端判定：ok=false 即使高分且 gatePassed 为真也不得写成通过。
  const serverFail = view({ score: 0.86, gatePassed: true, ok: false });
  assert.match(serverFail.text, /服务端未判通过/, '服务端判失败必须显示对应文案');
  assert.doesNotMatch(serverFail.text, /双门槛通过/);

  // ④ 双门槛正例 + 趋势不是验收：通过文案仍声明「仍不等于人工确认」，失败文案明示趋势参考。
  const pass = view({ score: 0.93, gatePassed: true, ok: true });
  assert.match(pass.text, /双门槛通过/);
  assert.match(pass.title, /仍不等于人工确认/, '通过也不等于验收');
  for (const diff of [
    { score: 0.55, gatePassed: true, ok: false },
    { score: 0.86, gatePassed: false, ok: true },
    { score: 0.7, gatePassed: true, ok: false },
  ]) {
    const v = view(diff);
    assert.doesNotMatch(v.text, /双门槛通过/, `${JSON.stringify(diff)} 不得冒充双门槛通过`);
    assert.match(v.title, /趋势参考/);
    assert.match(v.title, /不是验收通过/);
  }

  // 缺字段不误报：缺 ok / 缺 gatePassed 都不得显示通过；缺 score 不冒充分数；仅趋势提示保持。
  assert.doesNotMatch(view({ score: 0.86, gatePassed: true }).text, /双门槛通过/);
  assert.doesNotMatch(view({ score: 0.86, ok: true }).text, /双门槛通过/);
  assert.equal(view({ gatePassed: true, ok: true }).hidden, true);
  assert.match(view({ note: '仅作趋势参考' }).text, /趋势记录/);

  // 版本失效时旧对账结论整体失效，不受本门槛文案影响。
  const stale = deriveStaleAwareStatus({
    status: { diff: { score: 0.93, gatePassed: true, ok: true }, statusModelStale: true },
    freshness: { expired: true, warning: '模型已更新，旧结论失效' },
  }).diff;
  assert.match(stale.text, /旧版结论已失效/);
  assert.doesNotMatch(stale.text, /双门槛通过/);
});
