/**
 * Phase 16 包 B —— CLI 闭环缺陷修复 + AI 模型能力分级标准（回归）。
 *
 * 本文件守住三件互不相同、但都属于「CLI 说了假话」的事：
 *
 *   A 组（`P16B.*`）  `brickkit diff` 的**降级视角假绿**：
 *     `structuralGate` 只审非降级视角（对的），副作用是关键视角一旦降级就从门禁里整段消失，
 *     于是 `diff` 可以在关键视角根本没量到时输出 `ok: true` + exit 0。实测真身是黄灰小飞船的
 *     `top_88 = 0.273` 被标 `degraded` 后豁免。
 *     修法：`degradedAudit` 旁挂 + `--strict-degraded` 显式拦截，**默认行为逐字节不变**。
 *
 *   B 组（`P16B.*`）  `brickkit eval-gt --ceilings` 的**空合同**：
 *     `README.md` 声明它会追加 `partF1Gate` 并在不过时 exit 1，但 CLI 根本没读 `--ceilings`。
 *     修法：接上 `tools/part-f1-gate.mjs`，契约与 `tools/eval-gt.mjs` 逐字一致（含 fail-closed）。
 *
 *   C 组（`P16B.*`）  `brickkit booklet` 的**虚报页数**：
 *     回包 `pages` 是 DOM `.page` 计数（灯笼 17），`page.pdf()` 真实产物是 19 页。
 *     修法：落盘后用 `pdfjs-dist` 读真实 `numPages` 当 `pages`，DOM 计数降级为 `domPages`。
 *
 *   D 组（`P16T.*`）  `tools/eval-agent-tier.mjs` 的四维门槛与三档定级（纯函数，零 I/O）。
 *
 * 运行成本：A/B 组各起一两次真实 CLI（`--no-browser` CPU 渲染，单次约 3–7 s）；
 * C 组只验证页数读取助手本身（手工拼 3 页 PDF，**不**起 Chromium）；
 * D 组全是内存对象，毫秒级。整文件实测 < 40 s（见文件末尾的耗时备注）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildDegradedAudit, isCriticalDegradedView, countPdfPages,
} from '../cli/brickkit.mjs';
import {
  evaluateSingleModelRun, classifyAgentTier, renderMarkdownTierReport,
  evaluatePhysical, evaluateVisual, evaluateFidelity, evaluatePedigree,
  normalizeExpectedDims, normalizeVisualRating,
  STRUCTURAL_AUDIT_CODES, TIER_THRESHOLDS, EXAM_CASES, VISUAL_RATING_ITEMS,
} from '../tools/eval-agent-tier.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const TIER_TOOL = path.join(ROOT, 'tools/eval-agent-tier.mjs');
const STANDARD_DOC = path.join(ROOT, 'docs/model-tier-standard.md');

/** 起一次真实 CLI；`windowsHide: true`（用户硬要求：Windows 下不许弹黑窗），不用 shell/detached。 */
function runCli(args, env = process.env) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 300000, windowsHide: true, env,
  });
  let json = null;
  const text = (res.stdout || '').trim();
  if (text) {
    try { json = JSON.parse(text); } catch {
      const last = text.split('\n').pop();
      try { json = JSON.parse(last); } catch { json = null; }
    }
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * 异步起一次真实 CLI（只为**并行**跑多个互相独立的子进程）。
 * 与 `runCli` 同样的硬要求：`windowsHide: true`、不用 shell、不用 detached。
 * 两个 `diff` 各约 5.5 s，串行就是 11 s——这是本文件在 `test:fast`（< 90 s）里的主要成本，
 * 而它们之间没有任何依赖，没理由排队。
 */
function runCliAsync(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => {
      let json = null;
      const text = stdout.trim();
      if (text) {
        try { json = JSON.parse(text); } catch {
          const last = text.split('\n').pop();
          try { json = JSON.parse(last); } catch { json = null; }
        }
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

// ================================================================ A) degradedAudit（纯函数层）

test('P16B.1: isCriticalDegradedView —— 顶/底端面、|el|≥70、正交四向 exterior 才关键', () => {
  // 关键：顶/底 kind
  assert.equal(isCriticalDegradedView({ kind: 'top' }), true);
  assert.equal(isCriticalDegradedView({ kind: 'bottom' }), true);
  // 关键：|elevation| >= 70（不论 kind）
  assert.equal(isCriticalDegradedView({ kind: 'exterior', elevation: 88 }), true);
  assert.equal(isCriticalDegradedView({ kind: 'exterior', elevation: -90 }), true);
  assert.equal(isCriticalDegradedView({ kind: 'detail', elevation: 70 }), true);
  // 关键：exterior 且方位角接近正交四向（±10°）
  for (const az of [0, 90, 180, 270, 360, 350, 10, 85, 95, 265]) {
    assert.equal(isCriticalDegradedView({ kind: 'exterior', elevation: 0, azimuth: az }), true, `az=${az} 应判关键视角`);
  }
  // 非关键：斜视（不在四向 ±10° 内）、平视低角度但斜向、非 exterior 的斜视
  assert.equal(isCriticalDegradedView({ kind: 'exterior', elevation: 0, azimuth: 45 }), false);
  assert.equal(isCriticalDegradedView({ kind: 'exterior', elevation: 30, azimuth: 135 }), false);
  assert.equal(isCriticalDegradedView({ kind: 'detail', elevation: 0, azimuth: 0 }), false, 'detail 不在关键集（它不是整体轮廓视角）');
  // 边界：79 与 80 之间的 ±10° 判定按最近四向取整
  assert.equal(isCriticalDegradedView({ kind: 'exterior', elevation: 0, azimuth: 79 }), false, '79° 距 90° 差 11° > 10°，非关键');
  assert.equal(isCriticalDegradedView({ kind: 'exterior', elevation: 0, azimuth: 80 }), true, '80° 距 90° 差 10°，判关键');
  // 脏输入不得抛错
  assert.equal(isCriticalDegradedView(null), false);
  assert.equal(isCriticalDegradedView({}), false);
  assert.equal(isCriticalDegradedView({ kind: 'exterior', azimuth: 'x' }), false);
});

test('P16B.2: buildDegradedAudit —— 记全量降级视角、单独点名关键视角、warning 只在有假绿风险时出现', () => {
  const clean = buildDegradedAudit([
    { id: 'front_0', kind: 'exterior', azimuth: 0, elevation: 0, score: 0.9, degraded: false },
    { id: 'top_88', kind: 'exterior', azimuth: 0, elevation: 88, score: 0.9, degraded: false },
  ]);
  assert.deepEqual(clean.degradedViews, []);
  assert.deepEqual(clean.degradedCriticalViews, []);
  assert.equal(clean.totalDegraded, 0);
  assert.equal(clean.hasCriticalDegraded, false);
  assert.equal(clean.warning, null, '没有降级就不该打扰调用方');

  // 真身复现：黄灰小飞船 top_88 被标 degraded
  const fake = buildDegradedAudit([
    { id: 'front_0', kind: 'exterior', azimuth: 0, elevation: 0, score: 0.4571, degraded: false },
    { id: 'back_180', kind: 'exterior', azimuth: 180, elevation: 0, score: 0.3942, degraded: false },
    { id: 'top_88', kind: 'exterior', azimuth: 0, elevation: 88, score: 0.273, degraded: true },
  ]);
  assert.equal(fake.totalDegraded, 1);
  assert.deepEqual(fake.degradedViews, ['top_88']);
  assert.deepEqual(fake.degradedCriticalViews, ['top_88']);
  assert.equal(fake.hasCriticalDegraded, true);
  assert.match(fake.warning, /关键视角降级豁免/);
  assert.match(fake.warning, /top_88/);
  // warning 必须给出可执行的复核路径，而不是只说「有问题」
  assert.match(fake.warning, /--white-rescue/);
  assert.doesNotMatch(fake.warning, /--low-contrast-mask/);
  assert.match(fake.warning, /subject/);
  assert.match(fake.warning, /--strict-degraded/);

  // 非关键视角降级：仍然要记账，但不算关键（不触发 strict 拦截）
  const nonCritical = buildDegradedAudit([
    { id: 'oblique_45', kind: 'exterior', azimuth: 45, elevation: 30, score: 0.5, degraded: true },
  ]);
  assert.equal(nonCritical.totalDegraded, 1);
  assert.deepEqual(nonCritical.degradedCriticalViews, []);
  assert.equal(nonCritical.hasCriticalDegraded, false);
  assert.equal(nonCritical.warning, null);

  // 脏输入
  const empty = buildDegradedAudit(undefined);
  assert.equal(empty.totalDegraded, 0);
  assert.equal(empty.hasCriticalDegraded, false);
});

test('P16B.args: 拼错的严格开关和 diff 不支持的掩膜选项在读输入前明确报错', () => {
  for (const [opt, reason] of [
    ['--strict-degradedd', /未知参数.*strict-degradedd/],
    ['--low-contrast-mask', /diff 不支持.*low-contrast-mask.*white-rescue/],
  ]) {
    const r = runCli(['diff', 'not-a-real-model.json', opt]);
    assert.equal(r.status, 2, r.stderr);
    assert.equal(r.json?.ok, false);
    assert.match(r.json.error, reason);
  }
});

test('P16B.warnings: 校验警告可被明确升格为验收失败，不改变历史默认', () => {
  const path = 'examples/fixtures/lantern.v10.seam-defects.brick.json';
  const args = ['validate', path, '--seam-audit'];
  const plain = runCli(args);
  const strict = runCli([...args, '--fail-on-warning']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(plain.json?.warnings.some((w) => w.code === 'seam-disconnected'));
  assert.equal(strict.status, 1, strict.stderr);
  assert.equal(strict.json?.ok, false);
  assert.equal(strict.json?.failedBy, 'warnings');
  assert.deepEqual(strict.json.warnings, plain.json.warnings);
});

// ================================================================ A) degradedAudit（真 CLI 端到端）

/** 造一张「四面高频噪声 + 中央彩色主体」的合成照片：掩膜只能退回椭圆保底 → degraded: true。 */
async function makeDegradedPhoto(dir) {
  const { default: sharp } = await import('sharp');
  const W = 200, H = 200;
  const data = Buffer.alloc(W * H * 4);
  let seed = 424242;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = 0; i < W * H; i++) {
    data[i * 4] = Math.floor(rnd() * 256);
    data[i * 4 + 1] = Math.floor(rnd() * 256);
    data[i * 4 + 2] = Math.floor(rnd() * 256);
    data[i * 4 + 3] = 255;
  }
  const png = await sharp(data, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer();
  fs.writeFileSync(path.join(dir, 'noise.png'), png);
  fs.writeFileSync(path.join(dir, 'noise.photos.json'), JSON.stringify({
    format: 'brickbuild-photos',
    version: '1.2',
    photos: [{ id: 'noise_top', file: 'noise.png', kind: 'exterior', azimuth: 0, elevation: -90 }],
  }, null, 2));
}

test('P16B.3: CLI diff —— 默认恒带 degradedAudit 且退出码语义不变；--strict-degraded 才拦关键降级', async (t) => {
  const dir = mkTmp('bk-p16b-diff-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await makeDegradedPhoto(dir);
  // 用仓库内真实模型（88 件灯笼）：`--no-browser` CPU 渲染，单次约 5.5 s；两次运行互相独立，并行跑。
  const model = path.join(ROOT, 'examples/lantern.reconstructed.v10.brick.json');
  const common = [
    'diff', model, '--photos', path.join(dir, 'noise.photos.json'), '--dir', dir,
    '--no-browser', '--mode', 'fixed', '--w', '96',
  ];
  const [plain, strict] = await Promise.all([
    runCliAsync([...common, '--out-dir', path.join(dir, 'out-plain')]),
    runCliAsync([...common, '--out-dir', path.join(dir, 'out-strict'), '--strict-degraded']),
  ]);

  // ① 默认：ok:true（总分与 gate 都过），但 degradedAudit 必须点名 critical
  assert.ok(plain.json, `diff 必须回可解析 JSON（stderr: ${plain.stderr}）`);
  assert.equal(plain.status, 0, `默认路径不应因降级而失败（退出码语义必须向后兼容），实测 ${plain.status}`);
  assert.equal(plain.json.ok, true);
  assert.equal(plain.json.failedBy, undefined, '默认不传 --strict-degraded 时不得出现 failedBy');
  assert.equal(plain.json.strictDegraded, undefined);
  const audit = plain.json.degradedAudit;
  assert.ok(audit, 'diff 回包必须恒带 degradedAudit');
  for (const k of ['totalDegraded', 'degradedViews', 'degradedCriticalViews', 'hasCriticalDegraded', 'warning']) {
    assert.ok(k in audit, `degradedAudit 缺字段 ${k}`);
  }
  assert.equal(audit.totalDegraded, 1, `合成噪声照片应被判降级（实际 ${JSON.stringify(audit)}）`);
  assert.deepEqual(audit.degradedViews, ['noise_top']);
  assert.deepEqual(audit.degradedCriticalViews, ['noise_top'], 'el=-90 属关键视角');
  assert.equal(audit.hasCriticalDegraded, true);
  assert.ok(typeof audit.warning === 'string' && audit.warning.length > 20);

  // ② --strict-degraded：同一份报告被升级成失败
  assert.ok(strict.json, `--strict-degraded 也必须回可解析 JSON（stderr: ${strict.stderr}）`);
  assert.equal(strict.status, 1, `有关键视角降级时必须 exit 1，实测 ${strict.status}`);
  assert.equal(strict.json.ok, false);
  assert.equal(strict.json.failedBy, 'degraded-critical-view');
  assert.equal(strict.json.strictDegraded, true);
  assert.deepEqual(strict.json.degradedAudit.degradedCriticalViews, ['noise_top']);
  // 分数本身没变（strict 只加拦截，不动评分）
  assert.equal(strict.json.overall.score, plain.json.overall.score, '严格模式不得改动任何评分');
  assert.equal(strict.json.structuralGate.passed, plain.json.structuralGate.passed);
});

// ================================================================ B) eval-gt --ceilings

test('P16B.4: CLI eval-gt --ceilings —— 过/不过/缺上界/不传 四种契约', (t) => {
  const tmp = mkTmp('bk-p16b-evalgt-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ceilings = path.join(ROOT, 'bench/fixtures/part-f1-ceilings.v1.json');
  // 一份四件小塔：对 88 件灯笼必然过不了门禁
  const tiny = path.join(tmp, 'tiny.brick.json');
  fs.writeFileSync(tiny, JSON.stringify({
    format: 'brickbuild', version: '0.2', meta: { name: 'tiny', front: '+z' },
    parts: [
      { id: 'g1', part: '3001', color: 71, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'g2', part: '3004', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    ],
    steps: [{ n: 1 }, { n: 2 }],
  }, null, 2));

  // ① 不传 --ceilings：回包逐字段保持旧契约（只有 ok/partIdentity/poseAlignment/connectionGraph/evidenceCoverage）
  const plain = runCli(['eval-gt', tiny, '--gt', 'examples/cottage.brick.json']);
  assert.equal(plain.status, 0);
  assert.ok(plain.json);
  assert.equal(plain.json.partF1Gate, undefined, '不传 --ceilings 时不得凭空出现门禁字段');
  assert.equal(plain.json.truthPath, undefined, '不传 --ceilings 时不得凭空出现 truthPath');
  assert.deepEqual(Object.keys(plain.json).sort(), [
    'connectionGraph', 'evidenceCoverage', 'ok', 'partIdentity', 'poseAlignment',
  ], '不传 --ceilings 时的顶层字段必须与旧版逐字一致');

  // ② 传 --ceilings 且真值路径能匹配上：必须回 partF1Gate + ceilingsSource，不过则 exit 1
  const gated = runCli(['eval-gt', tiny, '--gt', 'examples/lantern.reconstructed.v10.brick.json', '--ceilings', ceilings]);
  assert.equal(gated.status, 1, `门禁未通过必须 exit 1，实测 ${gated.status}`);
  assert.ok(gated.json, '门禁未通过时仍必须回完整 JSON（不能只报退出码）');
  assert.ok(gated.json.partF1Gate, '给了 --ceilings 就必须回 partF1Gate');
  assert.equal(gated.json.partF1Gate.ok, false);
  assert.ok(TIERLESS_CODES_OF_GATE().includes(gated.json.partF1Gate.code), `失败码必须是 gate 的合法码，实测 ${gated.json.partF1Gate.code}`);
  assert.equal(gated.json.ceilingsSource.matched, true);
  assert.equal(gated.json.ceilingsSource.tier, 'B1a');
  assert.equal(gated.json.truthPath, 'examples/lantern.reconstructed.v10.brick.json');
  assert.ok(gated.json.partF1Gate.reasons.length >= 1, '不通过必须给 reasons');

  // ③ 缺上界（真值路径匹配不到夹具条目，且 --model 也没指到有效键）→ ceiling-missing + exit 1
  const noCeil = runCli(['eval-gt', tiny, '--gt', 'examples/31062-bird.brick.json', '--ceilings', ceilings, '--model', '__no_such_model__']);
  assert.equal(noCeil.status, 1, `缺上界必须 fail-closed（exit 1），实测 ${noCeil.status}`);
  assert.ok(noCeil.json?.partF1Gate);
  assert.equal(noCeil.json.partF1Gate.ok, false);
  assert.equal(noCeil.json.partF1Gate.code, 'ceiling-missing', '缺上界是失败码，不是 warning，也不是「跳过」');
  assert.equal(noCeil.json.ceilingsSource.matched, false);

  // ④ --model 指定夹具键：真值路径匹配不到时能兜底命中
  const byModel = runCli(['eval-gt', tiny, '--gt', 'examples/31062-bird.brick.json', '--ceilings', ceilings, '--model', 'mecha']);
  assert.equal(byModel.json.ceilingsSource.matched, true, '--model 必须能兜底命中夹具条目');
  assert.equal(byModel.json.ceilingsSource.tier, 'B2');
  assert.equal(byModel.status, 1);

  // ⑤ 与 tools/eval-gt.mjs 的契约必须逐字段同构（同一份 part-f1-gate、同一套 required 算法）
  const toolPath = path.join(ROOT, 'tools/eval-gt.mjs');
  const viaTool = spawnSync(process.execPath, [
    toolPath, tiny, '--gt', 'examples/lantern.reconstructed.v10.brick.json', '--ceilings', ceilings,
  ], { cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true });
  const toolJson = JSON.parse(viaTool.stdout);
  assert.equal(viaTool.status, gated.status, 'CLI 与 tools/eval-gt.mjs 的退出码必须一致');
  assert.deepEqual(gated.json.partF1Gate.required, toolJson.partF1Gate.required, 'required 门槛必须逐字段相同');
  assert.deepEqual(gated.json.partF1Gate.observed, toolJson.partF1Gate.observed, 'observed 必须逐字段相同');
  assert.equal(gated.json.partF1Gate.code, toolJson.partF1Gate.code, '失败码必须相同');
  assert.deepEqual(gated.json.ceilingsSource, toolJson.ceilingsSource, 'ceilingsSource 必须相同');

  // ⑥ 参数错误：--ceilings 缺值 / 文件不存在 → exit 2（不是评测结论）
  const noVal = runCli(['eval-gt', tiny, '--gt', 'examples/cottage.brick.json', '--ceilings']);
  assert.equal(noVal.status, 2, '--ceilings 缺路径必须是参数错误 exit 2');
  const missingFile = runCli(['eval-gt', tiny, '--gt', 'examples/cottage.brick.json', '--ceilings', path.join(tmp, 'nope.json')]);
  assert.equal(missingFile.status, 2, '--ceilings 指向不存在的夹具也是参数错误 exit 2');
});

/** `part-f1-gate.mjs` 的合法失败码（这里只断言「是这几个之一」，不复制序列化实现）。 */
function TIERLESS_CODES_OF_GATE() {
  return ['part-only-low', 'part-color-low', 'conn-low', 'regression', 'ceiling-missing'];
}

// ================================================================ C) booklet 页数

test('P16B.5: countPdfPages —— 读真实 PDF 的 numPages（多页逐页/单页/坏文件各一次）', async (t) => {
  const tmp = mkTmp('bk-p16b-pdf-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 手工拼一份最小合法 PDF（不经 Chromium）：3 页，每页一句文本。
  const writePdf = (file, pageCount) => {
    const objs = [];
    const kids = [];
    for (let i = 0; i < pageCount; i++) kids.push(4 + i * 2);
    objs.push('1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj');
    objs.push(`2 0 obj<</Type/Pages/Count ${pageCount}/Kids [${kids.map((k) => `${k} 0 R`).join(' ')}]>>endobj`);
    objs.push('3 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj');
    for (let i = 0; i < pageCount; i++) {
      const pid = 4 + i * 2;
      objs.push(`${pid} 0 obj<</Type/Page/Parent 2 0 R/MediaBox [0 0 595 842]/Contents ${pid + 1} 0 R/Resources <</Font <</F1 3 0 R>>>>>>endobj`);
      const stream = `BT /F1 24 Tf 72 720 Td (Page ${i + 1}) Tj ET`;
      objs.push(`${pid + 1} 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream endobj`);
    }
    let out = '%PDF-1.4\n';
    const offsets = [];
    for (const o of objs) { offsets.push(out.length); out += `${o}\n`; }
    const xref = out.length;
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
    out += `trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
    fs.writeFileSync(file, out, 'latin1');
  };

  const pdf3 = path.join(tmp, 'three.pdf');
  writePdf(pdf3, 3);
  assert.equal(await countPdfPages(pdf3), 3, '必须读出真实页数 3');

  const pdf1 = path.join(tmp, 'one.pdf');
  writePdf(pdf1, 1);
  assert.equal(await countPdfPages(pdf1), 1);

  const pdf7 = path.join(tmp, 'seven.pdf');
  writePdf(pdf7, 7);
  assert.equal(await countPdfPages(pdf7), 7, '页数必须随文件变化，不能是常量');

  // 坏文件/不存在：返回 null（调用方据此回退并给 pageCountNote），绝不抛错也绝不编造页数
  const bad = path.join(tmp, 'bad.pdf');
  fs.writeFileSync(bad, 'not a pdf at all');
  assert.equal(await countPdfPages(bad), null, '坏 PDF 必须返回 null 而不是抛错');
  assert.equal(await countPdfPages(path.join(tmp, 'missing.pdf')), null, '文件不存在必须返回 null');
});

test('P16B.6: booklet 回包契约 —— pages 取真实 PDF 页数、domPages 为 DOM 计数、两者不等时给 pageCountNote', () => {
  // 直接读 CLI 源码钉住接线（booklet 的真实导出要起 Chromium，单测不起；
  // 端到端页数一致性由 tools/photo-loop-delivery-verify.mjs 的 02 pdf 步骤覆盖）。
  const src = fs.readFileSync(CLI, 'utf8');
  const caseStart = src.indexOf("case 'booklet':");
  assert.ok(caseStart > 0, 'CLI 必须仍有 booklet 分支');
  const caseEnd = src.indexOf('case ', caseStart + 10);
  const caseSrc = src.slice(caseStart, caseEnd > 0 ? caseEnd : undefined);
  assert.match(caseSrc, /countPdfPages\(o\)/, 'booklet 必须用 countPdfPages 读真实 PDF 页数');
  assert.match(caseSrc, /pages:\s*[^,\n]*\bpages\b|pages,/, '回包必须带 pages');
  assert.match(caseSrc, /domPages/, '回包必须带 domPages（DOM .page 计数）');
  assert.match(caseSrc, /pageCountSource/, '回包必须标明 pages 的来源（pdf / dom-fallback）');
  assert.match(caseSrc, /pageCountNote/, '两者不等时必须给 pageCountNote');
  // `pages` 必须来自真实 PDF，不得直接用 booklet() 的返回值
  assert.match(caseSrc, /const domPages = await booklet\(/, 'booklet() 的返回值必须降级命名为 domPages');
  assert.match(caseSrc, /const pages = pdfPages \?\? domPages;/, 'pages 必须优先取真实 PDF 页数');
});

// ================================================================ D) eval-agent-tier 四维门槛

/** 一份「四维全过 A 档」的输入（纯内存构造，不碰磁盘）。 */
function goodRunInput(overrides = {}) {
  return {
    caseType: 'symmetric',
    label: 'good',
    validateCommand: 'brickkit validate m.brick.json --seam-audit --motion-audit',
    validate: {
      ok: true, errors: [], warnings: [],
      stats: { parts: 40, connectedComponents: 1, largestComponentRatio: 1 },
    },
    diff: {
      mode: 'joint',
      overall: { score: 0.82 },
      structuralGate: { passed: true, minPhotoScore: 0.71, failedViews: [] },
      photos: [
        { id: 'front_0', kind: 'exterior', azimuth: 0, elevation: 0, score: 0.82, degraded: false },
        { id: 'top_88', kind: 'exterior', azimuth: 0, elevation: 88, score: 0.71, degraded: false },
        { id: 'side_45', kind: 'exterior', azimuth: 45, elevation: 10, score: 0.77, degraded: false },
      ],
    },
    diagnose: {
      modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 },
      layerProfile: {
        bands5: [
          { band: 1, yPlates: [28.8, 36], thicknessMismatch: 0.03 },
          { band: 2, yPlates: [14.4, 28.8], thicknessMismatch: -0.08 },
        ],
      },
    },
    expectedDims: '10x10x36',
    evalGt: {
      truthPath: 'examples/lantern.reconstructed.v10.brick.json',
      partIdentity: { partOnly: { f1: 0.72 } },
      connectionGraph: { overall: { f1: 0.41 } },
      poseAlignment: { positionAccuracy: 0.55 },
    },
    predModel: 'out/tier/pred.brick.json',
    ...overrides,
  };
}

test('P16T.1: Tier A —— 四维同时达 A 档', () => {
  const run = evaluateSingleModelRun(goodRunInput());
  assert.equal(run.graded, true);
  assert.equal(run.tier, 'A', `应判 A 档，实测失败项：${JSON.stringify(run.failures?.filter((f) => f.tier === 'A'))}`);
  assert.equal(run.blockers.length, 0);
  assert.deepEqual(run.caveats, []);
  assert.equal(run.dimensions.physical.pass, true);
  assert.equal(run.dimensions.visual.passA, true);
  assert.equal(run.dimensions.fidelity.passA, true);
  assert.equal(run.dimensions.pedigree.passA, true);
  assert.equal(run.metrics.overallScore, 0.82);
  assert.equal(run.metrics.minViewScore, 0.71);
  assert.equal(run.metrics.degradedCriticalViews.length, 0);
});

test('P16T.2: Tier B —— D1 通过但视觉落 B 区间（总分 0.68 / 单视角 0.58）', () => {
  const run = evaluateSingleModelRun(goodRunInput({
    diff: {
      mode: 'joint',
      overall: { score: 0.68 },
      structuralGate: { passed: true, minPhotoScore: 0.58, failedViews: [] },
      photos: [
        { id: 'front_0', kind: 'exterior', azimuth: 0, elevation: 0, score: 0.68, degraded: false },
        { id: 'top_88', kind: 'exterior', azimuth: 0, elevation: 88, score: 0.58, degraded: false },
      ],
    },
  }));
  assert.equal(run.graded, true);
  assert.equal(run.tier, 'B', `应判 B 档，实测 failuresA=${JSON.stringify(run.failures.filter((f) => f.tier === 'A'))}`);
  assert.equal(run.dimensions.visual.passB, true);
  assert.ok(run.failures.some((f) => f.tier === 'A' && /overall\.score/.test(f.msg)));
});

test('P16T.3: Tier C —— 物理一票否决（validate 有 error），其余维度再高也不看', () => {
  const run = evaluateSingleModelRun(goodRunInput({
    validate: {
      ok: false,
      errors: [{ code: 'overlap', msg: 'p1 与 p2 穿模' }],
      warnings: [],
      stats: { parts: 40, connectedComponents: 1, largestComponentRatio: 1 },
    },
  }));
  assert.equal(run.graded, true);
  assert.equal(run.tier, 'C');
  assert.match(run.verdict, /一票否决/);
  // 其余维度仍留结论供归因（不能被抹掉）
  assert.equal(run.dimensions.visual.passA, true);

  // D1 坏 + 别的维度缺证据：判 C，不判「未定级」。
  // 「拼不起来」是已知的坏，「还没量到」才是不知道——两者不能互换。
  const bothBad = evaluateSingleModelRun({
    caseType: 'symmetric',
    validate: { ok: false, errors: [{ code: 'overlap' }], warnings: [], stats: { connectedComponents: 1 } },
  });
  assert.equal(bothBad.graded, true, 'D1 已经判死时仍应给出 C 档结论');
  assert.equal(bothBad.tier, 'C');
  assert.ok(bothBad.blockers.length > 0, '缺证据的 blockers 仍要如实列出（C 不等于证据齐全）');
});

test('P16T.4: Tier C —— 六个结构审计码任一非 0（逐个验证，不是只看一个）', () => {
  for (const code of STRUCTURAL_AUDIT_CODES) {
    const run = evaluateSingleModelRun(goodRunInput({
      validate: {
        ok: true, errors: [], warnings: [{ code, msg: `${code} 命中` }],
        stats: { parts: 40, connectedComponents: 1, largestComponentRatio: 1 },
      },
    }));
    assert.equal(run.tier, 'C', `结构码 ${code} 非 0 必须一票否决到 C`);
    assert.ok(run.dimensions.physical.failures.some((m) => m.includes(code)), `${code} 必须出现在 physical.failures`);
  }
  // 非单一刚体同样是 D1 失败
  const split = evaluateSingleModelRun(goodRunInput({
    validate: { ok: true, errors: [], warnings: [], stats: { parts: 40, connectedComponents: 3, largestComponentRatio: 0.6 } },
  }));
  assert.equal(split.tier, 'C');
  assert.ok(split.dimensions.physical.failures.some((m) => /3 个互不相连的刚体/.test(m)));
});

test('P16T.5: 假绿拦阻 —— 关键视角降级豁免直接否决 A 档（CLI 报 ok:true 也拦得住）', () => {
  // 复刻黄灰小飞船的真身：总分 0.69（过 CLI 0.6 门槛）、gate 也过，但 top_88 被标 degraded 而豁免
  const run = evaluateSingleModelRun(goodRunInput({
    diff: {
      mode: 'joint',
      overall: { score: 0.69 },
      structuralGate: { passed: true, minPhotoScore: 0.55, failedViews: [] },
      photos: [
        { id: 'front_0', kind: 'exterior', azimuth: 0, elevation: 0, score: 0.69, degraded: false },
        { id: 'top_88', kind: 'exterior', azimuth: 0, elevation: 88, score: 0.273, degraded: true },
      ],
    },
  }));
  assert.equal(run.graded, true);
  assert.notEqual(run.tier, 'A', '有关键视角降级豁免时绝不能判 A');
  assert.deepEqual(run.metrics.degradedCriticalViews, ['top_88']);
  assert.equal(run.metrics.hasCriticalDegraded, true);
  assert.ok(run.caveats.some((c) => c.code === 'fake-green-risk'), '必须记一条 fake-green-risk caveat');
  assert.ok(run.failures.some((f) => /降级豁免/.test(f.msg)));

  // 极端情形：总分 0.95 但关键视角被豁免 —— 仍然不是 A（假绿最危险的地方）
  const highButFake = evaluateSingleModelRun(goodRunInput({
    diff: {
      mode: 'joint',
      overall: { score: 0.95 },
      structuralGate: { passed: true, minPhotoScore: 0.9, failedViews: [] },
      photos: [
        { id: 'front_0', kind: 'exterior', azimuth: 0, elevation: 0, score: 0.95, degraded: false },
        { id: 'top_88', kind: 'exterior', azimuth: 0, elevation: 88, score: 0.2, degraded: true },
      ],
    },
  }));
  assert.notEqual(highButFake.tier, 'A', '总分再高，关键视角降级也不能算通过');

  // 非关键视角降级：不否决 A 档（但 CLI 审计里仍会记账）
  const nonCritical = evaluateSingleModelRun(goodRunInput({
    diff: {
      mode: 'joint',
      overall: { score: 0.82 },
      structuralGate: { passed: true, minPhotoScore: 0.71, failedViews: [] },
      photos: [
        { id: 'front_0', kind: 'exterior', azimuth: 0, elevation: 0, score: 0.82, degraded: false },
        { id: 'oblique_45', kind: 'exterior', azimuth: 45, elevation: 20, score: 0.71, degraded: true },
      ],
    },
  }));
  assert.equal(nonCritical.tier, 'A', '非关键斜视降级不影响 A 档（它有别的视角覆盖）');
  assert.equal(nonCritical.metrics.degradedCriticalViews.length, 0);
});

test('P16T.6: 层厚拦阻（v1.1 校准）—— mean(|thicknessMismatch|) ≥ 0.25 否决 A 档；≥ 0.35 掉到 C 档，且单带透视尖峰不误杀', () => {
  const mild = evaluateSingleModelRun(goodRunInput({
    diagnose: {
      modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 },
      layerProfile: { bands5: [{ band: 2, yPlates: [14.4, 28.8], thicknessMismatch: -0.28 }] },
    },
  }));
  assert.equal(mild.tier, 'B', '层厚均值 0.28（A 门槛 0.25 / B 地板 0.35）应落 B 档');
  assert.ok(mild.failures.some((f) => f.tier === 'A' && /层厚失配均值/.test(f.msg)));
  assert.ok(mild.caveats.some((c) => c.code === 'thickness-mismatch'));

  // 边界必须与标准文档「< 0.25 / < 0.35」逐字对齐：恰好 0.25 也否决 A 档，恰好 0.35 否决 B 档
  const exact = evaluateFidelity({
    modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 },
    layerProfile: { bands5: [{ band: 1, yPlates: [0, 36], thicknessMismatch: 0.25 }] },
  }, '10x10x36');
  assert.equal(exact.passA, false, '恰好 0.25 必须否决 A 档（文档口径是 >= 0.25）');
  assert.equal(exact.passB, true);
  const justUnder = evaluateFidelity({
    modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 },
    layerProfile: { bands5: [{ band: 1, yPlates: [0, 36], thicknessMismatch: 0.249 }] },
  }, '10x10x36');
  assert.equal(justUnder.passA, true, '0.249 < 0.25 应通过 A 档');
  const atB = evaluateFidelity({
    modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 },
    layerProfile: { bands5: [{ band: 1, yPlates: [0, 36], thicknessMismatch: 0.35 }] },
  }, '10x10x36');
  assert.equal(atB.passB, false, '恰好 0.35 必须否决 B 档');

  // 单带透视尖峰不误杀（复现真实飞船 1:1 复刻模型：bands5 均值 0.208 < 0.25，但 bands10 顶带 0.373）
  const spikeButClean = evaluateFidelity({
    modelSpan: { xStuds: 14, zStuds: 16, yPlates: 12 },
    layerProfile: {
      bands5: [0.351, 0.348, -0.221, -0.025, 0.096].map((v, i) => ({ band: i + 1, thicknessMismatch: v })),
      bands10: [{ band: 2, thicknessMismatch: 0.373 }],
    },
  }, '13x16x13');
  assert.equal(spikeButClean.metrics.meanAbsThicknessMismatch, 0.2082);
  assert.equal(spikeButClean.metrics.maxAbsThicknessMismatch, 0.373);
  assert.equal(spikeButClean.passA, true, '主 5 带均值 0.2082 < 0.25 应通过 A 档，不被单带透视尖峰误杀');

  const severe = evaluateSingleModelRun(goodRunInput({
    diagnose: {
      modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 },
      layerProfile: { bands5: [{ band: 2, yPlates: [14.4, 28.8], thicknessMismatch: 0.42 }] },
    },
  }));
  assert.equal(severe.tier, 'C', '层厚均值 0.42 超过 B 地板 0.35，应掉到 C');
  // 缺 bands5 时退回 bands10 依然生效
  const onlyBands10 = evaluateSingleModelRun(goodRunInput({
    diagnose: {
      modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 },
      layerProfile: { bands10: [{ band: 4, yPlates: [21.6, 25.2], thicknessMismatch: -0.27 }] },
    },
  }));
  assert.equal(onlyBands10.tier, 'B', '无 bands5 时 bands10 里的层厚缺陷也必须被扫到');
  assert.ok(onlyBands10.failures.some((f) => f.tier === 'A' && /bands10/.test(f.msg)));
});

test('P16T.7: 跨度误差拦阻 —— > 15% 否决 A 档，> 25% 掉到 C 档', () => {
  const off = evaluateSingleModelRun(goodRunInput({
    diagnose: {
      modelSpan: { xStuds: 8, zStuds: 8, yPlates: 36 }, // X/Z 各 -20%
      layerProfile: { bands5: [{ band: 1, yPlates: [0, 36], thicknessMismatch: 0.02 }] },
    },
  }));
  assert.equal(off.tier, 'B', '跨度 -20%（A 门槛 15% / B 地板 25%）应落 B 档');
  assert.ok(off.failures.some((f) => f.tier === 'A' && /跨度误差/.test(f.msg)));
  assert.equal(off.metrics.spanError, 0.2);

  const wayOff = evaluateSingleModelRun(goodRunInput({
    diagnose: {
      modelSpan: { xStuds: 5, zStuds: 5, yPlates: 36 }, // X/Z 各 -50%
      layerProfile: { bands5: [{ band: 1, yPlates: [0, 36], thicknessMismatch: 0.02 }] },
    },
  }));
  assert.equal(wayOff.tier, 'C');
});

test('P16T.8: validate 失败一票否决 + 结构码全 0 才算 D1 通过（含审计旗标自证）', () => {
  // 审计旗标有三种状态，必须区分开（不能把「没提交命令」与「提交了但没旗标」混为一谈）：
  //   ① 完全不提供 validateCommand → 只能按回包判，定级照跑但记 caveat；
  //   ② 提供且含两个旗标 → 已自证；
  //   ③ 提供但缺任一旗标 → D1 直接失败（提交了一份没有结构审计的命令，那不是证据）。
  const noCommand = evaluateSingleModelRun(goodRunInput({ validateCommand: null }));
  assert.equal(noCommand.tier, 'A', '完全没给 validateCommand 时不阻断定级（只能按回包判断）');
  assert.ok(noCommand.caveats.some((c) => c.code === 'audit-flags-unverified'), '缺审计旗标自证必须记 caveat');
  assert.equal(noCommand.dimensions.physical.metrics.auditFlagsVerified, false);

  const noFlags = evaluateSingleModelRun(goodRunInput({ validateCommand: 'brickkit validate m.brick.json' }));
  assert.equal(noFlags.tier, 'C', '提交了不含审计旗标的 validate 命令 → D1 失败（回包干净也不算证据）');
  assert.ok(noFlags.dimensions.physical.failures.some((m) => /--seam-audit/.test(m)));

  // 只给 --seam-audit 漏 --motion-audit：D1 直接失败
  const halfFlags = evaluatePhysical(
    { ok: true, errors: [], warnings: [], stats: { connectedComponents: 1 } },
    { validateCommand: 'brickkit validate m.brick.json --seam-audit' },
  );
  assert.equal(halfFlags.pass, false, '缺 --motion-audit 必须判 D1 不通过');
  assert.ok(halfFlags.failures.some((m) => /--motion-audit/.test(m)));

  // 完全干净的 D1
  const ok = evaluatePhysical(
    { ok: true, errors: [], warnings: [], stats: { connectedComponents: 1, parts: 88 } },
    { validateCommand: 'brickkit validate m.brick.json --seam-audit --motion-audit' },
  );
  assert.equal(ok.pass, true);
  assert.equal(ok.metrics.auditFlagsVerified, true);
  assert.equal(ok.metrics.structuralCodesTotal, 0);
});

test('P16T.9: fail-closed —— 缺任何必需报告都「不予定级」，绝不用默认值补分', () => {
  const cases = [
    ['缺 validate', { validate: null }, 'physical'],
    ['缺 diff', { diff: null }, 'visual'],
    ['缺 diagnose', { diagnose: null }, 'fidelity'],
    ['缺 eval-gt（对称题）', { evalGt: null }, 'pedigree'],
    ['缺 expectedDims', { expectedDims: null }, 'fidelity'],
  ];
  for (const [name, override, dimension] of cases) {
    const run = evaluateSingleModelRun(goodRunInput(override));
    assert.equal(run.graded, false, `${name}：必须 graded=false`);
    assert.equal(run.tier, null, `${name}：tier 必须为 null`);
    assert.equal(run.tierOrder, 0, `${name}：未定级必须排在 C 之下`);
    assert.ok(run.blockers.some((b) => b.dimension === dimension), `${name}：必须报 ${dimension} 维 blocker，实测 ${JSON.stringify(run.blockers)}`);
    assert.match(run.verdict, /fail-closed|不予定级/);
  }

  // diff 缺 structuralGate：不得读成通过
  const noGate = evaluateSingleModelRun(goodRunInput({
    diff: { mode: 'joint', overall: { score: 0.9 }, photos: [{ id: 'f', kind: 'exterior', azimuth: 0, elevation: 0, score: 0.9, degraded: false }] },
  }));
  assert.equal(noGate.graded, false);
  assert.ok(noGate.blockers.some((b) => /structuralGate/.test(b.msg)));

  // diff 不是 joint：分数不可与同卷比较
  const sweep = evaluateSingleModelRun(goodRunInput({
    diff: { mode: 'sweep', overall: { score: 0.9 }, structuralGate: { passed: true, failedViews: [] }, photos: [{ id: 'f', kind: 'exterior', azimuth: 0, elevation: 0, score: 0.9, degraded: false }] },
  }));
  assert.equal(sweep.graded, false);
  assert.ok(sweep.blockers.some((b) => /不是 joint/.test(b.msg)));

  // --no-render 的 diagnose（modelMeanRelWidth 全 0）：层带 thicknessMismatch 缺失 → blocker
  const noRender = evaluateSingleModelRun(goodRunInput({
    diagnose: { modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 }, layerProfile: { bands5: [{ band: 1, yPlates: [0, 36] }] } },
  }));
  assert.equal(noRender.graded, false);
  assert.ok(noRender.blockers.some((b) => /no-render/.test(b.msg)), '必须点明多半是 --no-render 的假值');
});

test('P16T.10: 自比守卫 —— 被判模型与真值同一份文件时不予定级（自比 F1=1 不是保真度）', () => {
  const run = evaluateSingleModelRun(goodRunInput({
    predModel: 'examples/lantern.reconstructed.v10.brick.json',
    evalGt: {
      truthPath: './examples/lantern.reconstructed.v10.brick.json',
      partIdentity: { partOnly: { f1: 1 } },
      connectionGraph: { overall: { f1: 1 } },
      poseAlignment: { positionAccuracy: 1 },
    },
  }));
  assert.equal(run.graded, false, '自比必须判「证据不全」');
  assert.equal(run.tier, null);
  assert.ok(run.blockers.some((b) => b.code === 'self-compare'), '必须报 self-compare blocker');
  // Windows 上同一文件的 ./ 前缀与反斜杠写法不能绕过守卫
  const backslash = evaluateSingleModelRun(goodRunInput({
    predModel: 'examples\\lantern.reconstructed.v10.brick.json',
    evalGt: { truthPath: 'examples/lantern.reconstructed.v10.brick.json', partIdentity: { partOnly: { f1: 1 } }, connectionGraph: { overall: { f1: 1 } }, poseAlignment: { positionAccuracy: 1 } },
  }));
  assert.equal(backslash.graded, false, '反斜杠写法也必须被识别为自比');
});

test('P16T.11: asymmetric 题 —— 4 项盲审评分（缺评分 fail-closed，均分决定档位）', () => {
  const base = goodRunInput({ caseType: 'asymmetric', evalGt: null, expectedDims: '13x22x15' });
  base.diagnose = {
    modelSpan: { xStuds: 13, zStuds: 22, yPlates: 15 },
    layerProfile: { bands5: [{ band: 1, yPlates: [0, 15], thicknessMismatch: 0.05 }] },
  };

  // 缺评分：不予定级
  const noRating = evaluateSingleModelRun(base);
  assert.equal(noRating.graded, false);
  assert.ok(noRating.blockers.some((b) => /visual-rating/.test(b.msg)));

  // 高分：A
  const high = evaluateSingleModelRun({ ...base, visualRating: [5, 4, 4, 4] });
  assert.equal(high.graded, true);
  assert.equal(high.tier, 'A');
  assert.equal(high.metrics.visualRatingMean, 4.25);

  // 单个整体印象分也接受
  const single = evaluateSingleModelRun({ ...base, visualRating: 4.5 });
  assert.equal(single.tier, 'A');

  // 中分：B
  const mid = evaluateSingleModelRun({ ...base, visualRating: [4, 3, 3, 3] });
  assert.equal(mid.tier, 'B', '均分 3.25（A 门槛 4.0 / B 地板 3.0）应落 B 档');

  // 低分：C
  const low = evaluateSingleModelRun({ ...base, visualRating: [2, 2, 2, 2] });
  assert.equal(low.tier, 'C');

  // 越界/项数不对：不能静默当 3 分
  assert.equal(normalizeVisualRating([6, 4, 4, 4]), null, '越界分值必须被拒');
  assert.equal(normalizeVisualRating([4, 4]), null, '项数不齐必须被拒（4 项）');
  assert.equal(normalizeVisualRating('abc'), null);
});

test('P16T.12: normalizeVisualRating —— 单项整体分 vs 4 项逐项分，mean 计算正确', () => {
  const one = normalizeVisualRating(4);
  assert.deepEqual(one.values, [4]);
  assert.equal(one.mean, 4);
  const four = normalizeVisualRating([5, 3, 4, 4]);
  assert.deepEqual(four.values, [5, 3, 4, 4]);
  assert.equal(four.mean, 4);
  assert.deepEqual(four.items, VISUAL_RATING_ITEMS.map((i) => i.key));
  const obj = normalizeVisualRating({ endProfile: 5, spanAndAngle: 4, layerThickness: 3, colorAndTrim: 4 });
  assert.equal(obj.mean, 4);
  // 边界：1 与 5 合法，0 与 5.1 非法
  assert.equal(normalizeVisualRating(1).mean, 1);
  assert.equal(normalizeVisualRating(5).mean, 5);
  assert.equal(normalizeVisualRating(0), null);
  assert.equal(normalizeVisualRating(5.1), null);
  assert.equal(normalizeVisualRating(null), null);
});

test('P16T.13: 多题汇总定级 —— 取最差档、齐卷才 official、任一题未定级则汇总未定级', () => {
  const A = evaluateSingleModelRun(goodRunInput({ label: '灯笼 A', caseType: 'symmetric' }));
  assert.equal(A.tier, 'A');
  const B = evaluateSingleModelRun(goodRunInput({
    label: '飞船 B', caseType: 'asymmetric', evalGt: null, expectedDims: '13x22x15',
    diagnose: { modelSpan: { xStuds: 13, zStuds: 22, yPlates: 15 }, layerProfile: { bands5: [{ band: 1, yPlates: [0, 15], thicknessMismatch: 0.05 }] } },
    visualRating: [4, 3, 3, 3],
  }));
  assert.equal(B.tier, 'B');
  const C = evaluateSingleModelRun(goodRunInput({
    label: '飞船 C', caseType: 'asymmetric', evalGt: null,
    validate: { ok: false, errors: [{ code: 'overlap' }], warnings: [], stats: { connectedComponents: 1 } },
  }));
  assert.equal(C.tier, 'C');

  // 齐卷 + 最差档
  const suiteAB = classifyAgentTier([A, B], { model: 'm', suiteId: 's' });
  assert.equal(suiteAB.graded, true);
  assert.equal(suiteAB.official, true, '两类考卷齐卷且全部可定级 → official');
  assert.equal(suiteAB.tier, 'B', '汇总取最差档（A + B = B）');
  assert.match(suiteAB.tierLabel, /Tier B/);
  assert.deepEqual(suiteAB.missingCases, []);

  const suiteAC = classifyAgentTier([A, C]);
  assert.equal(suiteAC.tier, 'C', '一题 C 就是 C（单题高分不能替另一题兜底）');

  // 只有一题：可以定级，但不是 official（固定考卷未齐）
  const single = classifyAgentTier([A]);
  assert.equal(single.tier, 'A');
  assert.equal(single.official, false, '单题结论不得作为正式定级');
  assert.deepEqual(single.missingCases, ['asymmetric']);
  assert.ok(single.caveats.some((c) => c.code === 'incomplete-exam'));

  // 任一题未定级 → 汇总也未定级
  const ungraded = evaluateSingleModelRun(goodRunInput({ label: '缺证据', evalGt: null }));
  assert.equal(ungraded.graded, false);
  const mixed = classifyAgentTier([A, ungraded, B]);
  assert.equal(mixed.graded, false);
  assert.equal(mixed.tier, null);
  assert.equal(mixed.official, false);
  assert.ok(mixed.blockers.some((b) => b.code === 'run-ungraded'));

  // 空套件：不得定级
  const empty = classifyAgentTier([]);
  assert.equal(empty.graded, false);
  assert.equal(empty.tier, null);
  assert.ok(empty.blockers.some((b) => b.code === 'empty-suite'));

  // 考卷固定不可替换：两题同类型也不是齐卷
  const dup = classifyAgentTier([A, evaluateSingleModelRun(goodRunInput({ label: '灯笼 2' }))]);
  assert.equal(dup.official, false, '两道同类题不算齐卷');
  assert.deepEqual(dup.missingCases, ['asymmetric']);
  assert.deepEqual(EXAM_CASES.map((c) => c.key), ['symmetric', 'asymmetric']);
});

test('P16T.14: Markdown 报告渲染 —— 含结论/逐题表/四维表/风险与阻断项', () => {
  const A = evaluateSingleModelRun(goodRunInput({ label: '灯笼 A' }));
  const B = evaluateSingleModelRun(goodRunInput({
    label: '飞船 B', caseType: 'asymmetric', evalGt: null, expectedDims: '13x22x15',
    diagnose: { modelSpan: { xStuds: 13, zStuds: 22, yPlates: 15 }, layerProfile: { bands5: [{ band: 1, yPlates: [0, 15], thicknessMismatch: 0.28 }] } },
    visualRating: [4, 4, 4, 4],
  }));
  const suite = classifyAgentTier([A, B], { model: 'test/model', suiteId: 'phase16-tier-v1' });
  const md = renderMarkdownTierReport(suite);
  assert.match(md, /^# BrickKit 模型能力分级报告/m);
  assert.match(md, /test\/model/);
  assert.match(md, /Tier B（基础可用/);
  assert.match(md, /## 逐题结论/);
  assert.match(md, /\| 题目 \| 类型 \| 档位 \|/);
  assert.match(md, /灯笼 A/);
  assert.match(md, /飞船 B/);
  assert.match(md, /## 四维门槛/);
  assert.match(md, /## 风险与提示/);
  assert.match(md, /thickness-mismatch/);
  assert.match(md, /docs\/model-tier-standard\.md/);
  // 未定级也要能渲染（不能因为 tier=null 就崩）
  const ungradedMd = renderMarkdownTierReport(classifyAgentTier([evaluateSingleModelRun({ caseType: 'symmetric' })]));
  assert.match(ungradedMd, /未定级/);
  assert.match(ungradedMd, /## 阻断项/);
});

test('P16T.15: 门槛常量与标准文档一致（防止文档与代码各说一套）', () => {
  assert.ok(fs.existsSync(STANDARD_DOC), 'docs/model-tier-standard.md 必须存在');
  const doc = fs.readFileSync(STANDARD_DOC, 'utf8');
  // 文档必须写出每一个数值门槛，且与代码常量一致
  const check = (v) => {
    assert.ok(doc.includes(String(v)), `标准文档必须写明门槛 ${v}（代码里是 TIER_THRESHOLDS 的同一数值）`);
  };
  check(TIER_THRESHOLDS.visual.A.overallScoreMin);
  check(TIER_THRESHOLDS.visual.A.minViewScoreMin);
  check(TIER_THRESHOLDS.visual.B.overallScoreMin);
  check(TIER_THRESHOLDS.visual.B.minViewScoreMin);
  check(TIER_THRESHOLDS.fidelity.A.meanAbsThicknessMismatch);
  check(TIER_THRESHOLDS.fidelity.B.meanAbsThicknessMismatch);
  check(TIER_THRESHOLDS.fidelity.A.maxSpanError * 100);
  check(TIER_THRESHOLDS.pedigree.A.partOnlyF1Min);
  check(TIER_THRESHOLDS.pedigree.A.connectionF1Min);
  check(TIER_THRESHOLDS.pedigree.A.positionAccuracyMin);
  check(TIER_THRESHOLDS.pedigree.A.visualRatingMin);

  // 三档名称与定义必须在文档里出现
  for (const needle of ['Tier A', 'Tier B', 'Tier C', '推荐', '基础可用', '不推荐']) {
    assert.ok(doc.includes(needle), `标准文档缺少「${needle}」`);
  }
  // 固定考卷两道题、盲测规则、四维（D1-D4）都要写清
  for (const needle of ['固定盲测考卷', '禁止读取历史答案', '禁止修改源码', 'D1', 'D2', 'D3', 'D4',
    '关键视角', 'degradedAudit', '--strict-degraded', '以板代砖', 'thicknessMismatch', 'self-compare',
    '预备数据']) {
    assert.ok(doc.includes(needle), `标准文档缺少关键条目「${needle}」`);
  }
  // 首版预备记录表必须诚实标注「单题预备」且声明不得提前定级
  assert.match(doc, /单题预备数据/);
  assert.match(doc, /不得.*正式定级|待 Phase 16 合入后/);
  // 两条证据路径（symmetric 走 eval-gt / asymmetric 走盲审）都要写明
  assert.match(doc, /symmetric/);
  assert.match(doc, /asymmetric/);
  assert.ok(VISUAL_RATING_ITEMS.every((i) => doc.includes(i.key)), '文档必须写出 4 项盲审的 key');
});

test('P16T.16: 归一化工具 —— expectedDims 复用 scale-gate 解析器（WxDxH 顺序不得另写一套）', () => {
  assert.deepEqual(normalizeExpectedDims('10x10x36'), { xStuds: 10, zStuds: 10, yPlates: 36 });
  assert.deepEqual(normalizeExpectedDims('13x22x15'), { xStuds: 13, zStuds: 22, yPlates: 15 });
  assert.deepEqual(normalizeExpectedDims({ xStuds: 8, zStuds: 6, yPlates: 20 }), { xStuds: 8, zStuds: 6, yPlates: 20 });
  assert.equal(normalizeExpectedDims('10x10'), null, '缺轴必须返回 null（不猜默认值）');
  assert.equal(normalizeExpectedDims('1x1x1'), null, '任一轴 < 2 必须返回 null（与 scale-gate 同口径）');
  assert.equal(normalizeExpectedDims(null), null);
  // 顺序语义：第一段是 X(宽)、第二段是 Z(深)、第三段是 Y(片)
  const d = normalizeExpectedDims('13x22x15');
  assert.equal(d.xStuds, 13);
  assert.equal(d.zStuds, 22);
  assert.equal(d.yPlates, 15);
});

test('P16T.17: evaluateFidelity 单独可测 —— 三个层带来源都扫、缺渲染如实报 blocker', () => {
  const want = '10x10x36';
  // profile / bands5 / bands10 三个来源都参与（仅提供一种时即作为主层带）
  for (const key of ['profile', 'bands5', 'bands10']) {
    const r = evaluateFidelity({
      modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 },
      layerProfile: { [key]: [{ band: 1, yPlates: [0, 36], thicknessMismatch: -0.28 }] },
    }, want);
    assert.equal(r.evaluated, true, `${key} 路径应可评测`);
    assert.equal(r.metrics.meanAbsThicknessMismatch, 0.28, `${key} 的层厚均值必须被扫到`);
    assert.equal(r.metrics.maxAbsThicknessMismatch, 0.28, `${key} 的层厚峰值必须被扫到`);
    assert.equal(r.passA, false, `${key}: 0.28 >= 0.25 应否 A 档`);
    assert.equal(r.passB, true, `${key}: 0.28 < 0.35 仍可 B 档`);
  }
  // 层带对象用 key 索引（bands5 有时是 {'0':…} 形态）
  const asObject = evaluateFidelity({
    modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 },
    layerProfile: { bands5: { 0: { band: 1, yPlates: [0, 36], thicknessMismatch: 0.11 } } },
  }, want);
  assert.equal(asObject.evaluated, true);
  assert.equal(asObject.metrics.maxAbsThicknessMismatch, 0.11);
  assert.equal(asObject.passA, true);
  // 没有任何层带：blocker（并点明 no-render 的陷阱）
  const none = evaluateFidelity({ modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 }, layerProfile: {} }, want);
  assert.equal(none.evaluated, false);
  assert.ok(none.blockers.some((b) => /no-render/.test(b)));
});

test('P16T.17b: --no-render 的假值必须被拒 —— modelMeanRelWidth 全 0 时 thicknessMismatch 不是真缺陷', () => {
  const want = '10x10x36';
  // 真身复现：`convert-diagnose --no-render` 不渲染模型侧，modelMeanRelWidth 全填 0，
  // 于是 thicknessMismatch = photoMeanRelWidth − 0 = photoMeanRelWidth（实测 0.995）。
  // 若只看「thicknessMismatch 存在」就会判「层厚失配 0.995」——那是机器造出来的假值。
  const noRender = evaluateFidelity({
    modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 },
    layerProfile: {
      bands5: [
        { band: 1, yPlates: [28.8, 36], photoMeanRelWidth: 0.836, modelMeanRelWidth: 0, thicknessMismatch: 0.836 },
        { band: 2, yPlates: [0, 28.8], photoMeanRelWidth: 0.995, modelMeanRelWidth: 0, thicknessMismatch: 0.995 },
      ],
    },
  }, want);
  assert.equal(noRender.evaluated, false, '--no-render 的层带不可用于 D3');
  assert.ok(noRender.blockers.some((b) => /modelMeanRelWidth 全为 0/.test(b)), '必须点明根因是渲染侧宽度全 0');
  assert.ok(noRender.blockers.some((b) => /去掉 --no-render|带渲染重跑/.test(b)), '必须给出可执行的补救路径');
  assert.equal(noRender.passA, false);
  assert.equal(noRender.passB, false, '假值既不能过 A 也不能过 B（不是「分低」，是「没量到」）');

  // 真实带渲染的同一份数据（modelMeanRelWidth > 0）才可评测
  const rendered = evaluateFidelity({
    modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 },
    layerProfile: {
      bands5: [
        { band: 1, yPlates: [28.8, 36], photoMeanRelWidth: 0.836, modelMeanRelWidth: 0.871, thicknessMismatch: -0.035 },
        { band: 2, yPlates: [0, 28.8], photoMeanRelWidth: 0.732, modelMeanRelWidth: 0.998, thicknessMismatch: -0.266 },
      ],
    },
  }, want);
  assert.equal(rendered.evaluated, true);
  assert.equal(rendered.metrics.maxAbsThicknessMismatch, 0.266);
  assert.equal(rendered.passB, true);

  // 混合形态：只要有一层是真的渲染侧宽度，就说明这条诊断确实渲染过（不因个别层缺分量就整份作废）
  const mixed = evaluateFidelity({
    modelSpan: { xStuds: 10, zStuds: 10, yPlates: 36 },
    layerProfile: {
      bands5: [
        { band: 1, yPlates: [0, 18], photoMeanRelWidth: 0.8, modelMeanRelWidth: 0.9, thicknessMismatch: -0.1 },
        { band: 2, yPlates: [18, 36], thicknessMismatch: 0.05 },
      ],
    },
  }, want);
  assert.equal(mixed.evaluated, true, '有任一层带渲染侧宽度即可评测');
});

test('P16T.18: evaluateVisual / evaluatePedigree 单独可测 —— 边界与 fail-closed', () => {
  // visual：单视角崩溃但均值过线 → A 不过（均值不能替崩溃视角背书）
  const v = evaluateVisual({
    mode: 'joint',
    overall: { score: 0.80 },
    structuralGate: { passed: true, failedViews: [] },
    photos: [
      { id: 'good', kind: 'exterior', azimuth: 0, elevation: 0, score: 0.95, degraded: false },
      { id: 'bad', kind: 'exterior', azimuth: 90, elevation: 0, score: 0.31, degraded: false },
    ],
  });
  assert.equal(v.evaluated, true);
  assert.equal(v.metrics.minViewScore, 0.31);
  assert.equal(v.passA, false, '单视角 0.31 < 0.60 必须否决 A');
  assert.equal(v.passB, false, '单视角 0.31 < 0.48 连 B 都不过');
  assert.ok(v.failuresA.some((m) => /单视角最低 bad/.test(m)));

  // visual：structuralGate 否决 → 两档都不过
  const g = evaluateVisual({
    mode: 'joint', overall: { score: 0.9 },
    structuralGate: { passed: false, failedViews: [{ id: 'front_0' }] },
    photos: [{ id: 'front_0', kind: 'exterior', azimuth: 0, elevation: 0, score: 0.9, degraded: false }],
  });
  assert.equal(g.passA, false);
  assert.equal(g.passB, false);
  assert.ok(g.failuresA.some((m) => /front_0/.test(m)), '必须点名否决视角');

  // pedigree：symmetric 走真值三条线
  const p = evaluatePedigree('symmetric', {
    evalGt: { partIdentity: { partOnly: { f1: 0.5 } }, connectionGraph: { overall: { f1: 0.2 } }, poseAlignment: { positionAccuracy: 0.3 } },
  });
  assert.equal(p.evaluated, true);
  assert.equal(p.passA, false, 'Part-only 0.5 < 0.65 / Conn 0.2 < 0.30 / PosAcc 0.3 < 0.35 全部不过 A');
  assert.equal(p.passB, true, '0.5/0.2/0.3 均在 B 地板之上（0.40/0.15/0.20）');
  assert.equal(p.metrics.partOnlyF1, 0.5);

  // pedigree：缺字段 → blocker，不得当 0
  const missing = evaluatePedigree('symmetric', { evalGt: { partIdentity: {} } });
  assert.equal(missing.evaluated, false);
  assert.ok(missing.blockers.some((b) => /Connection F1/.test(b)));

  // pedigree：非法 caseType
  const bad = evaluatePedigree('unknown', {});
  assert.equal(bad.evaluated, false);
  assert.ok(bad.blockers.some((b) => /case-type/.test(b)));
});

// ================================================================ E) CLI 参数契约

test('P16T.19: eval-agent-tier CLI —— --help / 参数非法 exit 2 / 单题 --json 输出可解析', async (t) => {
  const tmp = mkTmp('bk-p16t-cli-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // 每次起工具都要先加载整条核心栈（约 0.5 s），互不依赖的调用并行跑，省下串行排队时间。
  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [TIER_TOOL, ...args], { cwd: ROOT, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

  const w = (name, obj) => {
    const p = path.join(tmp, name);
    fs.writeFileSync(p, JSON.stringify(obj));
    return p;
  };
  const good = goodRunInput();
  const vPath = w('v.json', good.validate);
  const dPath = w('d.json', good.diff);
  const gPath = w('g.json', good.diagnose);
  const ePath = w('e.json', good.evalGt);
  const badDiff = w('d2.json', { ...good.diff, overall: { score: 0.62 }, structuralGate: { passed: true, failedViews: [] } });
  const suiteCfg = w('runs.json', {
    suiteId: 'phase16-tier-test',
    model: 'test/case',
    runs: [{ label: 'cli-case', caseType: 'symmetric', validate: 'v.json', diff: 'd.json', diagnose: 'g.json', evalGt: 'e.json', expectedDims: '10x10x36', validateCommand: 'brickkit validate m --seam-audit --motion-audit' }],
  });
  const missingCfg = w('runs-missing.json', {
    runs: [{ label: 'x', caseType: 'symmetric', diff: 'does-not-exist.json' }],
  });
  const mdPath = path.join(tmp, 'report.md');
  const singleArgs = ['--validate', vPath, '--diff', dPath, '--diagnose', gPath, '--eval-gt', ePath,
    '--expected-dims', '10x10x36', '--case-type', 'symmetric', '--label', 'cli-case'];
  const flagCmd = ['--validate-command', 'brickkit validate m --seam-audit --motion-audit'];

  const [help, unknown, none, badCase, badPath,
    res, resB, suiteRes, missingRes] = await Promise.all([
    run(['--help']),
    run(['--nope']),
    run([]),
    run(['--diff', path.join(tmp, 'x.json'), '--case-type', 'weird']),
    run(['--diff', path.join(tmp, 'nope.json')]),
    run([...singleArgs, ...flagCmd, '--json']),
    run(['--validate', vPath, '--diff', badDiff, '--diagnose', gPath, '--eval-gt', ePath,
      '--expected-dims', '10x10x36', '--case-type', 'symmetric', ...flagCmd]),
    run(['--suite-config', suiteCfg, '--json', '--md', mdPath]),
    run(['--suite-config', missingCfg, '--json']),
  ]);

  assert.equal(help.status, 0);
  assert.match(help.stdout, /eval-agent-tier/);
  assert.match(help.stdout, /--suite-config/);
  assert.match(help.stdout, /--visual-rating/);

  // 未知参数 / 一个报告都不给 / 非法 case-type / 指向不存在的报告 → 一律 exit 2（参数错误，不是评测结论）
  assert.equal(unknown.status, 2);
  assert.equal(none.status, 2);
  assert.equal(badCase.status, 2);
  assert.equal(badPath.status, 2);

  // 单题 --json：合法 JSON 且 tier 正确
  assert.equal(res.status, 0, `Tier A 应 exit 0，实测 ${res.status}：${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.tier, 'A');
  assert.equal(parsed.label, 'cli-case');

  // 非 A → exit 1；默认输出是 Markdown
  assert.equal(resB.status, 1, 'Tier B 必须 exit 1');
  assert.match(resB.stdout, /# BrickKit 模型能力分级报告/);
  assert.match(resB.stdout, /Tier B/);

  // --suite-config：路径按 config 目录解析；--md 落盘
  // 单题 Tier A 时 suite CLI 的退出码仍按本工具的规则（tier A → 0）；official=false 只进报告。
  assert.equal(suiteRes.status, 0, `tier=A 的单题套件应 exit 0，实测 ${suiteRes.status}：${suiteRes.stderr}`);
  const suite = JSON.parse(suiteRes.stdout);
  assert.equal(suite.tier, 'A');
  assert.equal(suite.official, false, '只有一题不得 official');
  assert.deepEqual(suite.missingCases, ['asymmetric']);
  assert.ok(fs.existsSync(mdPath));
  assert.match(fs.readFileSync(mdPath, 'utf8'), /Tier A/);

  // suite-config 指向不存在的文件：不得静默跳过，必须落到「未定级」
  assert.equal(missingRes.status, 1);
  const missingSuite = JSON.parse(missingRes.stdout);
  assert.equal(missingSuite.graded, false);
  assert.equal(missingSuite.tier, null);
  assert.ok(missingSuite.blockers.some((b) => b.code === 'config-path-missing'));
});

// ================================================================ F) 工程卫生

/**
 * 包 B 产品文件（= `262a92f6` 的实际产物清单）。
 *
 * **测试文件不算包 B 产品**：改 `test/*.test.mjs`（含本文件）不是包 B 交付物变更，
 * 不能把包 A 的 convert 改动拖成违约。
 */
const PACKAGE_B_PRODUCT_FILES = Object.freeze([
  'cli/brickkit.mjs',
  'tools/eval-agent-tier.mjs',
  'tools/run-fast-tests.mjs',
  'docs/model-tier-standard.md',
]);

/** 任何情况下都不许改的冻结文件（原 P16T.20 的硬编码清单，逐条保留）。 */
const FORBIDDEN_ALWAYS = Object.freeze([
  /^src\/core\/core\.js$/,
  /^src\/core\/diff\.js$/,
  /^src\/core\/diff\//,
  /^src\/core\/photo-convert\.js$/,
  /^bench\/manifests\//,
  /^bench\/fixtures\/part-f1-ceilings\.v1\.json$/,
  /^(AGENTS|CLAUDE|SKILL)\.md$/,
]);

/** 包 A 独占目录：只在「本次变更未触及包 B 产品」时允许单独修改（原禁止规则原样保留在这里）。 */
const PACKAGE_A_EXCLUSIVE = /^src\/core\/convert\//;

/**
 * `bench/manifests/*.json` 按 git blob 哈希冻结的 `src/core/convert/` 路径。
 *
 * 现状 = `src/core/convert/scale-gate.js`（三份 manifest 的 `frozen.hashAlgorithm` 都是
 * `sha1-git-blob-lf-v1`）。这些路径**即使单独修改也必须拒**：包间隔离不放宽哈希冻结。
 * 从 manifest 现取而不是再抄一份硬编码，manifest 增删冻结项时这里自动跟上。
 */
function manifestFrozenConvertPaths(manifestDir = path.join(ROOT, 'bench/manifests')) {
  const paths = new Set();
  const walk = (value) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { for (const item of value) walk(item); return; }
    for (const [key, val] of Object.entries(value)) {
      if (key === 'path' && typeof val === 'string') paths.add(val);
      walk(val);
    }
  };
  try {
    for (const name of fs.readdirSync(manifestDir)) {
      if (!name.endsWith('.json')) continue;
      try { walk(JSON.parse(fs.readFileSync(path.join(manifestDir, name), 'utf8'))); } catch { /* 坏 manifest 由基准套件负责 */ }
    }
  } catch { /* 目录缺失时退化为空集合：FORBIDDEN_ALWAYS 仍完整生效 */ }
  return [...paths].filter((p) => PACKAGE_A_EXCLUSIVE.test(p)).sort();
}

/**
 * `git status --porcelain` → 变更路径数组。
 *
 * 两件必须做的事：
 *   · 重命名行 `R  old -> new` 的**两侧**都要参与判定，否则把冻结文件改个名就能绕过；
 *   · 去重：`D  x` + `?? x`（删除后同名未跟踪文件又出现）会把同一路径报两次。
 *
 * @param {string} stdout `git status --porcelain` 的输出
 * @returns {string[]}
 */
function changedPathsFromPorcelain(stdout = '') {
  return [...new Set(String(stdout).split('\n')
    .flatMap((line) => line.slice(3).split(' -> '))
    .map((p) => p.trim())
    .filter(Boolean))];
}

/**
 * 包 A / 包 B 的改动隔离判定（纯函数、零 I/O —— 合成用例直接喂路径数组）。
 *
 * 语义（三条，缺一不可）：
 *   1. `FORBIDDEN_ALWAYS` + manifest 哈希冻结路径：**任何情况下**改了就是违约；
 *   2. `src/core/convert/`（包 A 独占）：仅当同一变更**没有**触及包 B 产品文件时可单独修改；
 *   3. 包 B 产品与 convert 同改 → 原禁止规则完整生效，convert 一并判违约。
 *
 * 不掺入分支名 / 环境变量 / 具体修复文件白名单 / git 暂存态：判定只依赖「变更了哪些路径」。
 *
 * @param {string[]} changedFiles `git status --porcelain` 的文件路径
 * @param {{frozen?:RegExp[], manifestFrozenConvert?:string[], packageBProducts?:string[]}} [opts]
 * @returns {{ok:boolean, violations:Array<{file:string, reason:string, rule:string}>, packageBProductsTouched:string[], convertChanged:boolean}}
 */
function evaluatePackageIsolation(changedFiles = [], opts = {}) {
  const normalize = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  const files = (Array.isArray(changedFiles) ? changedFiles : []).map(normalize).filter(Boolean);
  const frozen = opts.frozen || FORBIDDEN_ALWAYS;
  const manifestFrozen = opts.manifestFrozenConvert || manifestFrozenConvertPaths();
  const products = opts.packageBProducts || PACKAGE_B_PRODUCT_FILES;
  const packageBProductsTouched = files.filter((f) => products.includes(f));
  const violations = [];
  for (const file of files) {
    if (manifestFrozen.includes(file)) {
      violations.push({ file, reason: 'manifest-frozen', rule: 'bench/manifests 按哈希冻结，任何情况下不得改动' });
      continue;
    }
    const hit = frozen.find((re) => re.test(file));
    if (hit) {
      violations.push({ file, reason: 'frozen', rule: String(hit) });
      continue;
    }
    if (PACKAGE_A_EXCLUSIVE.test(file) && packageBProductsTouched.length) {
      violations.push({
        file,
        reason: 'package-isolation',
        rule: `包 B 产品同时被改（${packageBProductsTouched.join(', ')}），包 A 独占目录不得改动`,
      });
    }
  }
  return {
    ok: violations.length === 0,
    violations,
    packageBProductsTouched,
    convertChanged: files.some((f) => PACKAGE_A_EXCLUSIVE.test(f)),
  };
}

test('P16T.20: 工程卫生 —— 不碰冻结文件、不写套装硬编码、不起黑窗、doc/工具在允许边界内', () => {
  const gitStatus = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8', windowsHide: true, shell: false });
  // 工作区隔离只适用于 Phase 16 分包交付。当今的通用快测仍运行下面的源码检查，
  // 以及后面的纯函数正反例；其他工作不该因恰好有 core.js 等未提交修改而失败。
  if (process.env.BRICKKIT_VERIFY_PHASE16_SCOPE === '1' && gitStatus.status === 0) {
    const changed = changedPathsFromPorcelain(gitStatus.stdout);
    const isolation = evaluatePackageIsolation(changed);
    assert.deepEqual(
      isolation.violations.map((v) => `${v.file} [${v.reason}] ${v.rule}`),
      [],
      `包 B 不得改动冻结 / 包 A 独占文件（本次触及的包 B 产品：${isolation.packageBProductsTouched.join(', ') || '无'}）`,
    );
  }

  // 新增工具里不得出现套装名/套装号条件分支（仓库既有不变量：改成数据驱动）。
  // `cli/brickkit.mjs` 是既有大文件、含历史遗留的 `catForModel` 分支，所以对 CLI 只检查
  // **本包新增的行**（git diff 的 `+` 行）——新增代码引入套装分支才是本包的违约。
  const tierSrc = fs.readFileSync(TIER_TOOL, 'utf8');
  const tierCode = tierSrc.replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  assert.doesNotMatch(tierCode, /if\s*\([^)]*\b(60239|lantern|cottage|mecha)\b/i, 'eval-agent-tier.mjs 出现了套装条件分支');

  const diffRes = spawnSync('git', ['diff', '-U0', '--', 'cli/brickkit.mjs'], { cwd: ROOT, encoding: 'utf8', windowsHide: true, shell: false });
  if (diffRes.status === 0) {
    const added = diffRes.stdout.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
    for (const line of added) {
      const code = line.slice(1).replace(/\/\/.*$/, '');
      assert.doesNotMatch(code, /if\s*\([^)]*\b(60239|lantern|cottage|mecha)\b/i, `CLI 新增行里出现了套装条件分支：${line}`);
    }
  }

  // 子进程必须 windowsHide: true，且不得 detached / shell（用户硬要求：Windows 不弹黑窗）
  const toolSrc = fs.readFileSync(TIER_TOOL, 'utf8');
  assert.doesNotMatch(toolSrc, /detached\s*:/, 'eval-agent-tier 不得用 detached');
  assert.doesNotMatch(toolSrc, /shell\s*:\s*true/, 'eval-agent-tier 不得用 shell: true');
  assert.doesNotMatch(toolSrc, /child_process/, 'eval-agent-tier 是纯函数 + 无子进程工具，不应引入 child_process');
  // CLI 的 booklet 页数读取必须走 pdfjs legacy 构建（v6 主构建用 Promise.try，Node 22 不可用）
  const cliSrc = fs.readFileSync(CLI, 'utf8');
  assert.match(cliSrc, /pdfjs-dist\/legacy\/build\/pdf\.mjs/, 'countPdfPages 必须用 pdfjs legacy 构建');
});

test('P16T.20b: 包间隔离判定的合成正反例（只有 convert 可单独改；包 B 同改仍拒；真冻结单改也拒）', () => {
  const CONVERT = 'src/core/convert/parts/surface-classifier.js';
  const SELF = 'test/phase16-cli-gates-and-model-tier.test.mjs';

  const allowed = (files) => {
    const r = evaluatePackageIsolation(files);
    assert.equal(r.ok, true, `${files.join(' + ') || '(空)'} 应放行，实际违约：${JSON.stringify(r.violations)}`);
    return r;
  };
  const rejected = (files, reason, expectFile = null) => {
    const r = evaluatePackageIsolation(files);
    assert.equal(r.ok, false, `${files.join(' + ')} 应判违约（reason=${reason}）`);
    assert.ok(
      r.violations.some((v) => v.reason === reason && (expectFile === null || v.file === expectFile)),
      `${files.join(' + ')} 应报出 ${reason}${expectFile ? ` on ${expectFile}` : ''}，实际 ${JSON.stringify(r.violations)}`,
    );
    return r;
  };

  // 正例：包 A 独占目录单独开发。
  allowed([]);
  allowed([CONVERT]);
  // 测试文件不是包 B 产品：改本文件不得把 convert 拖成违约。
  allowed([CONVERT, SELF]);
  allowed([CONVERT, 'test/vlm-observation-priors.test.mjs']);
  // 与包 A/包 B 都无关的产品改动不得被误伤。
  allowed(['src/mcp/server.js', 'src/mcp/scaffold-observations.js']);
  const convertOnly = allowed([CONVERT]);
  assert.equal(convertOnly.convertChanged, true);
  assert.deepEqual(convertOnly.packageBProductsTouched, []);

  // 反例一：包 B 产品与 convert 同改 → 原禁止规则完整生效（逐个包 B 产品都验一遍）。
  assert.ok(PACKAGE_B_PRODUCT_FILES.length >= 4, '包 B 产品清单不得为空');
  for (const product of PACKAGE_B_PRODUCT_FILES) {
    assert.ok(fs.existsSync(path.join(ROOT, product)), `包 B 产品清单里的 ${product} 必须真实存在（防清单写错）`);
    const r = rejected([CONVERT, product], 'package-isolation', CONVERT);
    assert.deepEqual(r.packageBProductsTouched, [product]);
  }

  // 反例二：真正冻结的文件即使单改也仍拒（原硬编码清单逐条验证）。
  const frozenSamples = [
    ['src/core/core.js', 'frozen'],
    ['src/core/diff.js', 'frozen'],
    ['src/core/diff/mask-extract.js', 'frozen'],
    ['src/core/photo-convert.js', 'frozen'],
    ['bench/manifests/lantern-gt.v1.json', 'frozen'],
    ['bench/fixtures/part-f1-ceilings.v1.json', 'frozen'],
    ['AGENTS.md', 'frozen'],
    ['CLAUDE.md', 'frozen'],
    ['SKILL.md', 'frozen'],
  ];
  for (const [file, reason] of frozenSamples) rejected([file], reason, file);

  // 反例三：convert 里被 bench/manifests 哈希冻结的路径单独修改也必须拒（包间隔离不放宽哈希冻结）。
  const manifestFrozen = manifestFrozenConvertPaths();
  assert.ok(manifestFrozen.includes('src/core/convert/scale-gate.js'),
    `bench/manifests 应冻结 src/core/convert/scale-gate.js（实际 ${JSON.stringify(manifestFrozen)}）`);
  for (const file of manifestFrozen) rejected([file], 'manifest-frozen', file);
  // 未冻结的 convert 路径不受这条影响
  const cleanConvert = manifestFrozen.includes(CONVERT) ? 'src/core/convert/parts/course-phase.js' : CONVERT;
  allowed([cleanConvert]);

  // 反例四：冻结路径与包 B 产品同改也仍是违约（不能只报一条）
  const mixed = rejected(['src/core/core.js', ...PACKAGE_B_PRODUCT_FILES.slice(0, 1)], 'frozen', 'src/core/core.js');
  assert.ok(mixed.violations.length >= 1);

  // `git status --porcelain` 的解析：重命名两侧都参与判定，删除+同名未跟踪不重复报。
  assert.deepEqual(changedPathsFromPorcelain(''), []);
  assert.deepEqual(
    changedPathsFromPorcelain(' M src/core/convert/a.js\n?? src/mcp/x.js\nD  src/core/core.js\n?? src/core/core.js'),
    ['src/core/convert/a.js', 'src/mcp/x.js', 'src/core/core.js'],
  );
  const renamed = changedPathsFromPorcelain('R  src/core/diff.js -> src/core/diff-renamed.js');
  assert.deepEqual(renamed, ['src/core/diff.js', 'src/core/diff-renamed.js']);
  // 把冻结文件改名后，旧路径（改名源）必须仍命中冻结正则
  rejected(renamed, 'frozen', 'src/core/diff.js');
});

test('P16T.21: 回归：CLI 仍按入口守卫执行 main（import 时不跑主流程）', () => {
  const cliSrc = fs.readFileSync(CLI, 'utf8');
  assert.match(
    cliSrc,
    /if \(process\.argv\[1\] && path\.resolve\(process\.argv\[1\]\) === fileURLToPath\(import\.meta\.url\)\) \{\s*\n\s*main\(\)\.catch/,
    'CLI 必须用 import.meta.url 守卫 main()，否则被单测 import 会立刻按测试进程 argv 解析子命令并 exit',
  );
});
