// 真实浏览器链路验证（S10）：会话页里的「自动优化」面板能启动、能看进展、能读结论。
//
// 与 test/photo-optimize-http.test.mjs 的分工：
//   · HTTP 用例证明服务端接线与语义（未知 kind 被拒、CPU-only 不被正式采纳）；
//   · 本脚本证明**真实产物**（dist/viewer.html）在真实浏览器里能操作这条链路。
// 用 CPU 近似（noBrowser）跑，避免验收脚本依赖 20 分钟级的多视角渲染；
// 真实渲染的采纳轨迹由 `node tools/photo-loop.mjs <session> optimize` 的日志提供。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

import { createSessionServer } from '../src/core/session-server.js';
import { createSessionStore } from '../src/core/session-store.js';
import { createPhotoLoopExecutors } from './photo-loop-executors.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'audit-run');
const quietLog = { log() {}, warn() {}, error() {} };
const HOST = '127.0.0.1';

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  process.exitCode = 1;
}
const ok = (msg) => console.log(`ok   ${msg}`);

/**
 * 建一个真实会话：5 张合成渲染照片 + 一个「16 件 3004 被错误改成白色」的模型。
 *
 * 为什么用这个模型：它让浏览器链路里真的会出现一个**可采纳**候选（R3 把颜色改回来），
 * 从而验证「采纳」不是只能在 CLI 上发生。照片取自既有合成夹具（逐字节复制），
 * 不是 mock：diff 打分用的就是这些真实 PNG。
 */
function makeSession(root, sessionId) {
  const sessionDir = path.join(root, 'work', sessionId);
  const photosDir = path.join(sessionDir, 'photos');
  const loopDir = path.join(sessionDir, 'loop');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(loopDir, { recursive: true });
  const srcPhotos = path.join(ROOT, 'bench/fixtures/cottage-photos');
  const srcManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench/fixtures/cottage.bench.photos.json'), 'utf8'));
  const photos = [];
  for (const p of srcManifest.photos) {
    fs.copyFileSync(path.join(srcPhotos, p.file), path.join(photosDir, p.file));
    photos.push({ ...p });
  }
  fs.writeFileSync(path.join(loopDir, 'photos.json'), `${JSON.stringify({ photos }, null, 2)}\n`);

  // 基线模型：cottage 的 3004 全部改成白色（15）。cottage 原件在 examples/，这里读它再扰动，
  // 保证模型本身结构合法（validate 0 error），只有颜色与实拍不符。
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/cottage.brick.json'), 'utf8'));
  for (const p of base.parts) {
    if (p.part === '3004' && Number(p.color) === 19) p.color = 15;
  }
  base.meta = { ...(base.meta || {}), name: 'opt-ui-perturbed' };
  fs.writeFileSync(path.join(sessionDir, 'model.brick.json'), `${JSON.stringify(base, null, 2)}\n`);
  // 会话级备件表：R3 改色需要「目标色的同件号备件」，否则会被库存硬约束拒绝。
  fs.writeFileSync(path.join(sessionDir, 'spare.json'), `${JSON.stringify([
    { part: '3004', color: 14, qty: 24 },
  ], null, 2)}\n`);
  // 会话级优化配置：页面主界面不暴露内部预算，验收要压预算就写这里（真实产品的同一入口）。
  fs.writeFileSync(path.join(sessionDir, 'optimize.json'), `${JSON.stringify({
    maxRounds: 1, patience: 1, renderWidth: 320, reviseMaxActions: 24,
  }, null, 2)}\n`);
  return { sessionDir, photosDir, loopDir };
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-opt-ui-'));
  const sessionId = 'opt-ui';
  makeSession(root, sessionId);
  // 会话服务在 `<root>/dist/` 下找页面。这里把**真实构建产物**逐字节复制过去
  // （不是 mock：同一份 dist/viewer.html），临时 root 才能既隔离又不丢真实产物。
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'dist/viewer.html'), path.join(root, 'dist/viewer.html'));
  const store = createSessionStore({ root, sessionId, log: quietLog });
  const app = createSessionServer({
    root, sessionId, executors: createPhotoLoopExecutors(), pollIntervalMs: 100, allowTaskRun: true, log: quietLog,
  });
  await new Promise((r) => app.server.listen(0, HOST, r));
  const { port } = app.server.address();
  const base = `http://${HOST}:${port}`;

  const chromePath = [process.env.CHROMIUM_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean).find((f) => fs.existsSync(f));
  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  // 404 单独记录 URL，便于区分「产品资源缺失」与「验收环境没复制某个静态文件」。
  const failedRequests = [];
  page.on('response', (res) => { if (res.status() >= 400) failedRequests.push(`${res.status()} ${res.url()}`); });

  try {
    // 会话服务在 `/` 提供 dist/viewer.html（不是 /dist/viewer.html）。
    await page.goto(`${base}/?session=${sessionId}`, { waitUntil: 'domcontentloaded' });
    // 会话模式加载完毕：优化面板出现
    await page.waitForSelector('#sl-opt-start', { state: 'visible', timeout: 30000 });
    ok('会话页出现「自动优化」面板与启动按钮');

    const summary0 = await page.textContent('#sl-opt-summary');
    if (!/尚未运行自动优化/.test(summary0 || '')) fail(`未运行时的提示不正确：${summary0}`);
    else ok('未运行状态文案正确');

    // 点击启动：**真实渲染**的多视角闭环（要证明「采纳」能在浏览器链路里发生）。
    // 预算来自会话配置 `optimize.json`（1 轮），单次 diff 约 25s，整链约 2–3 分钟。
    await page.click('#sl-opt-start');

    // 等待任务终态 + 面板出现轮次/预算/候选结论
    await page.waitForFunction(() => {
      const el = document.querySelector('#sl-opt-summary');
      return el && /轮次 \d+/.test(el.textContent || '');
    }, null, { timeout: 240000 });
    const summary1 = await page.textContent('#sl-opt-summary');
    ok(`优化面板渲染出轮次与预算：${(summary1 || '').replace(/\s+/g, ' ').slice(0, 160)}`);

    const decisions = await page.textContent('#sl-opt-decisions');
    const note = await page.textContent('#sl-opt-note');
    ok(`候选去留列表：${(decisions || '').replace(/\s+/g, ' ').slice(0, 160) || '(空)'}`);
    if (!/不等于|不可/.test(note || '')) fail(`面板必须声明「收敛不等于可交付」，实际：${note}`);
    else ok('面板声明了「已收敛不等于可交付」');

    // 停止优化不得伪造交付：页面读取的 delivery.formal 必须仍是「草稿预览」
    const deliveryText = await page.textContent('#sl-delivery').catch(() => '');
    if (deliveryText && /正式交付（机位覆盖齐备/.test(deliveryText)) {
      fail(`停止优化后不得声称正式交付：${deliveryText}`);
    } else ok('停止优化后未冒充正式交付');

    fs.mkdirSync(OUT, { recursive: true });
    await page.screenshot({ path: path.join(OUT, 'optimize-ui.png'), fullPage: false });
    fs.writeFileSync(path.join(OUT, 'optimize-ui.txt'), [
      `session=${sessionId}`,
      `summary=${summary0}`,
      `summary_after=${summary1}`,
      `decisions=${decisions}`,
      `note=${note}`,
      `delivery=${deliveryText}`,
      `consoleErrors=${JSON.stringify(consoleErrors.slice(0, 10))}`,
    ].join('\n'));

    // 只把「页面自身的 JS 异常」当失败；静态资源 404 单独列出（隔离 root 只复制了 viewer.html，
    // 几何/贴图等外链资源不在这条验收链的范围内，但必须如实打印出来，不能隐藏）。
    const scriptErrors = consoleErrors.filter((t) => !/Failed to load resource/i.test(t));
    if (scriptErrors.length) fail(`浏览器脚本错误：${scriptErrors.slice(0, 3).join(' | ')}`);
    else ok('浏览器无脚本错误');
    if (failedRequests.length) {
      console.log(`note 隔离验收环境下的资源未命中（${failedRequests.length} 条，非产品缺陷）：${[...new Set(failedRequests)].slice(0, 5).join(' , ')}`);
    }

    // 服务端落盘的优化结论必须存在且给出明确 stopReason
    const optFile = path.join(root, 'work', sessionId, 'optimize', 'optimize-run.json');
    if (!fs.existsSync(optFile)) fail('服务端没有写出 optimize-run.json');
    else {
      const run = JSON.parse(fs.readFileSync(optFile, 'utf8'));
      ok(`服务端结论：status=${run.status} stopReason=${run.stopReason} rounds=${run.used?.rounds} candidates=${run.used?.candidates}`);
      if (run.deliveryEligible !== false) fail('确认停止优化后把 deliveryEligible 写成了非 false');
      const all = (run.rounds || []).flatMap((r) => r.candidates || []);
      const accepted = all.filter((c) => c.decision === 'accepted');
      const rejected = all.filter((c) => c.decision === 'rejected');
      if (!all.length) fail('浏览器链路里没有产出任何候选：无法证明「采纳/淘汰」在页面上可见');
      else ok(`候选：采纳 ${accepted.length} / 淘汰 ${rejected.length} / 无法判定 ${all.length - accepted.length - rejected.length}`);
      if (!accepted.length) fail(`预期至少一条候选被采纳，实际 ${accepted.length}`);
      else {
        // 采纳必须真的改了正式模型：模型 sha 与起始不同
        const store2 = createSessionStore({ root, sessionId, log: quietLog });
        const after = store2.getVersions();
        if (after.model.sha === run.baseline.modelSha) fail('采纳后正式模型版本没有变化');
        else ok(`正式模型已更新：v${after.model.n}（${String(after.model.sha).slice(0, 12)}）`);
      }
      const acceptedCpu = accepted.filter((c) => c.evaluation?.source === 'cpu-approx');
      if (acceptedCpu.length) fail(`CPU-only 候选被采纳了 ${acceptedCpu.length} 条`);
      else ok('没有 CPU-only 候选被采纳');
    }
  } finally {
    await page.close().catch(() => {});
    await browser.close().catch(() => {});
    await new Promise((r) => app.server.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(process.exitCode ? 'BROWSER CHAIN FAILED' : 'BROWSER CHAIN PASSED');
}

main().catch((err) => { console.error(err); process.exit(1); });
