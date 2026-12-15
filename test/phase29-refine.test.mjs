// Phase 29 第三轮：**重估门控（reestimateGate）**回归。
//
// 覆盖三块：
//   1) 纯函数：`reestimateGateCut` / `gateReestimateAdditions` 只挡 `0→1` 且屏障不足的像素，
//      `1→0` 从不受限；阈值无效时安全回退（返回 0 = 不启用）；
//   2) 默认关闭：`reestimateGate: 0` 与不传 `p29.reestimateGate` 掩膜逐字节相同，
//      显式 `p29: { reestimateGate: 0 }` 也不改变 `v1`/`p29`/`--auto-subject` 任何既有行为；
//   3) 显式启用与 CLI/对照工具接线、确定性、以及“不伪造缺失主体 / 不裁出画侧 / reviewed:false”。
//
// 复现：node --test test/phase29-refine.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

import {
  buildFixture, fixtureTruthPng, measureFixture,
} from '../src/core/photos/auto-foreground-fixtures.js';
import {
  extractAutoForeground, extractAutoForegroundAutoSubject, generateAutoForegroundMasks,
  AUTO_FOREGROUND_POLICY_V1, AUTO_FOREGROUND_POLICY_P29,
  AUTO_FOREGROUND_P29_DEFAULTS,
} from '../src/core/photos/auto-foreground.js';
import {
  AF_REFINE_VERSION, gateReestimateAdditions, reestimateGateCut,
} from '../src/core/photos/foreground-refine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools', 'auto-foreground.mjs');
const COMPARE = path.join(ROOT, 'tools', 'phase29-compare.mjs');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const workDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p29-ref-'));

// ───────────────────────── 一、纯函数 ─────────────────────────

test('[P29R-U1] reestimateGateCut：k 非正 / priorCut 无效 → 0（不启用，安全回退）；否则 k×priorCut', () => {
  assert.equal(reestimateGateCut(0, 5), 0);
  assert.equal(reestimateGateCut(-1, 5), 0);
  assert.equal(reestimateGateCut(NaN, 5), 0);
  assert.equal(reestimateGateCut(0.5, NaN), 0);
  assert.equal(reestimateGateCut(0.5, 0), 0);
  assert.equal(reestimateGateCut(0.5, -2), 0);
  assert.equal(reestimateGateCut(0.5, 6), 3);
  assert.equal(reestimateGateCut(1, 6), 6);
  assert.equal(reestimateGateCut(0.25, 8), 2);
  assert.equal(typeof AF_REFINE_VERSION, 'string');
  assert.ok(AF_REFINE_VERSION.length > 0);
});

test('[P29R-U2] gateReestimateAdditions：只撤销 0→1 且 barrier<cut 的像素；1→0 从不受限；非法输入不动标签', () => {
  // before: [0,0,0,1,0,0]  labels: [1,0,1,0,1,0]  barrier: [1,9,1,9,5,9] cut=3
  const before = Uint8Array.from([0, 0, 0, 1, 0, 0]);
  const labels = Uint8Array.from([1, 0, 1, 0, 1, 0]);
  const barrier = Float32Array.from([1, 9, 1, 9, 5, 9]);
  const out = gateReestimateAdditions(labels, { before, barrier, cut: 3 });
  // idx0: 0→1 且 bar 1<3 → 撤销（回 0）
  assert.equal(labels[0], 0);
  // idx2: 0→1 且 bar 1<3 → 撤销
  assert.equal(labels[2], 0);
  // idx3: 1→0 不受限（保持 0）
  assert.equal(labels[3], 0);
  // idx4: 0→1 且 bar 5>=3 → 保留
  assert.equal(labels[4], 1);
  assert.equal(out.considered, 3, 'considered = 本轮 0→1 翻转数');
  assert.equal(out.blocked, 2, 'blocked = 被撤销数');
  // cut 无效 / 0：不撤销任何像素
  const l2 = Uint8Array.from([0, 0]); const b2 = Uint8Array.from([0, 0]); const bar2 = Float32Array.from([0, 0]);
  gateReestimateAdditions(l2, { before: b2, barrier: bar2, cut: 0 });
  assert.deepEqual(Array.from(l2), [0, 0]);
  // 长度不一致：不动
  const l3 = Uint8Array.from([0, 0]);
  gateReestimateAdditions(l3, { before: Uint8Array.from([0]), barrier: Float32Array.from([0, 0]), cut: 5 });
  assert.deepEqual(Array.from(l3), [0, 0]);
  // barrier 非有限（Infinity）：视为不可撤销（保守放行，不伪造空间证据）
  const l4 = Uint8Array.from([1]); const b4 = Uint8Array.from([0]);
  gateReestimateAdditions(l4, { before: b4, barrier: Float32Array.from([Infinity]), cut: 10 });
  assert.deepEqual(Array.from(l4), [1]);
});

test('[P29R-U3] 默认关闭：reestimateGate 默认 0；显式 0 与不传逐字节相同；policy v1 下参数不生效', async () => {
  assert.equal(AUTO_FOREGROUND_P29_DEFAULTS.reestimateGate, 0, '重估门控默认必须关闭');
  const fx = await buildFixture('shadow-dark');
  const a = await extractAutoForeground(fx.png, { height: fx.h, subject: fx.subject, policy: AUTO_FOREGROUND_POLICY_P29 });
  const b = await extractAutoForeground(fx.png, { height: fx.h, subject: fx.subject, policy: AUTO_FOREGROUND_POLICY_P29, p29: { reestimateGate: 0 } });
  assert.equal(sha256(Buffer.from(a.mask)), sha256(Buffer.from(b.mask)), '默认与显式 0 必须逐字节相同');
  assert.equal(a.stats.reestimateGate, null, '默认（0）时 stats.reestimateGate 必须为 null');
  assert.equal(a.report.refineVersion, AF_REFINE_VERSION);
  // v1 无 p29 语义：即使给了 reestimateGate 也不改变 v1
  const v1a = await extractAutoForeground(fx.png, { height: fx.h, subject: fx.subject, policy: AUTO_FOREGROUND_POLICY_V1 });
  const v1b = await extractAutoForeground(fx.png, { height: fx.h, subject: fx.subject, policy: AUTO_FOREGROUND_POLICY_V1, p29: { reestimateGate: 0.5 } });
  assert.equal(sha256(Buffer.from(v1a.mask)), sha256(Buffer.from(v1b.mask)), 'v1 不得受 reestimateGate 影响');
  assert.equal(v1b.stats.reestimateGate, null);
});

test('[P29R-E1] 启用后：报告 cut / k / 逐轮 considered/blocked，且 blocked ≤ considered；不引入任何新降级码', async () => {
  const fx = await buildFixture('shadow-dark');
  const r = await extractAutoForeground(fx.png, { height: fx.h, subject: fx.subject, policy: AUTO_FOREGROUND_POLICY_P29, p29: { reestimateGate: 0.5 } });
  const g = r.stats.reestimateGate;
  assert.ok(g && g.enabled === true, '启用后必须报告 stats.reestimateGate.enabled');
  assert.equal(g.k, 0.5);
  assert.ok(Number.isFinite(g.cut) && g.cut > 0);
  assert.ok(Array.isArray(g.rounds) && g.rounds.length >= 1);
  for (const rd of g.rounds) {
    assert.ok(rd.round >= 1);
    assert.ok(rd.blocked <= rd.considered, `blocked(${rd.blocked}) 不得大于 considered(${rd.considered})`);
    assert.ok(rd.blocked >= 0);
  }
  // 不因为门控新增任何降级原因
  const base = await extractAutoForeground(fx.png, { height: fx.h, subject: fx.subject, policy: AUTO_FOREGROUND_POLICY_P29 });
  const codes = new Set(r.reasons.map((x) => x.code));
  for (const x of base.reasons) assert.ok(codes.has(x.code), `启用门控不得丢掉已有降级码 ${x.code}`);
});

test('[P29R-E2] 反例不因门控失真：空背景 / 真出画 / 无 subject / 整幅 subject 必须保留原降级语义', async () => {
  for (const kind of ['neg-all-background', 'neg-border-crop', 'neg-no-subject', 'neg-full-frame']) {
    const fx = await buildFixture(kind);
    const base = await extractAutoForeground(fx.png, { height: fx.h, subject: fx.subject, policy: AUTO_FOREGROUND_POLICY_P29 });
    const on = await extractAutoForeground(fx.png, { height: fx.h, subject: fx.subject, policy: AUTO_FOREGROUND_POLICY_P29, p29: { reestimateGate: 0.5 } });
    const baseCodes = base.reasons.map((x) => x.code);
    const onCodes = on.reasons.map((x) => x.code);
    // 门控只会撤销“背景→前景”，因此它**可能**减少泄漏类告警的严重度（已实测：3126 的泄漏被修好），
    // 但不得创造新告警，也不得在空背景/无主体/整幅 上编造前景或降级消失。
    for (const c of onCodes) assert.ok(baseCodes.includes(c) || c === 'color-separation-weak' || c === 'subject-box-empty',
      `${kind}：门控不得引入无关新降级码 ${c}（base=${baseCodes} on=${onCodes}）`);
    if (kind === 'neg-all-background') {
      assert.ok(on.stats.foregroundRatio < 0.01, `空背景反例必须仍是空前景，实际 ${on.stats.foregroundRatio}`);
      assert.ok(on.reasons.some((r) => r.code === 'foreground-collapsed' || r.code === 'subject-box-empty' || r.code === 'boundary-unverifiable'),
        `空背景必须保持降级：${onCodes}`);
    }
    if (kind === 'neg-border-crop') {
      assert.ok(on.reasons.some((r) => r.code === 'foreground-touches-border'), '真出画不得被隐藏');
      assert.equal(on.crop.suspect, true);
    }
    if (kind === 'neg-no-subject') {
      // subject 为 null 时，不论是否启用门控，都不许伪造位置先验
      assert.equal(on.stats.subject ?? null, null);
    }
  }
});

test('[P29R-E3] 合成深色弱边 / 投影 / 换位置与尺度：启用门控不得变差（不因默认关闭而丢失安全底线）', async () => {
  const W = 160, H = 120;
  const make = async ({ seed = 5, objX = 30, objY = 20, objW = 80, objH = 70, shadow = true }) => {
    const buf = Buffer.alloc(W * H * 4, 255);
    const rect = (x0, y0, x1, y1, rgb, truth, tv = 1) => {
      for (let y = Math.max(0, y0); y < Math.min(H, y1); y++) for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) {
        const p = (y * W + x) * 4; buf[p] = rgb[0]; buf[p + 1] = rgb[1]; buf[p + 2] = rgb[2]; buf[p + 3] = 255;
        if (truth) truth[y * W + x] = tv;
      }
    };
    rect(0, 0, W, H, [226, 224, 218], null);
    if (shadow) rect(20, 70, 150, 118, [70, 72, 76], null);           // 大片平滑投影
    const truth = new Uint8Array(W * H);
    rect(objX, objY, objX + objW, objY + objH, [36, 36, 38], truth, 1); // 深色机身
    rect(objX + 6, objY + 6, objX + objW - 6, objY + 18, [200, 40, 44], truth, 1); // 彩色锚点
    rect(objX + 10, objY + 26, objX + objW - 10, objY + 34, [236, 234, 228], truth, 1); // 浅色板
    // 轻微噪点
    let s = seed >>> 0;
    for (let i = 0; i < W * H * 4; i += 4) { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; const n = (s / 4294967296 * 2 - 1) * 3; buf[i] = Math.max(0, Math.min(255, buf[i] + n)); buf[i + 1] = Math.max(0, Math.min(255, buf[i + 1] + n)); buf[i + 2] = Math.max(0, Math.min(255, buf[i + 2] + n)); }
    const png = await sharp(buf, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer();
    const subj = [Math.max(0, objX / W - 0.03), Math.max(0, objY / H - 0.03), Math.min(1, objW / W + 0.06), Math.min(1, objH / H + 0.06)];
    return { png, truth, subj };
  };
  const cases = [
    { name: 'base', objX: 40, objY: 20, objW: 80, objH: 70, shadow: true },
    { name: 'shift', objX: 60, objY: 30, objW: 70, objH: 60, shadow: true },
    { name: 'scale', objX: 30, objY: 15, objW: 100, objH: 85, shadow: true },
    { name: 'no-shadow', objX: 40, objY: 20, objW: 80, objH: 70, shadow: false },
  ];
  for (const c of cases) {
    const sc = await make(c);
    const base = await extractAutoForeground(sc.png, { height: H, subject: sc.subj, policy: AUTO_FOREGROUND_POLICY_P29 });
    const on = await extractAutoForeground(sc.png, { height: H, subject: sc.subj, policy: AUTO_FOREGROUND_POLICY_P29, p29: { reestimateGate: 0.5 } });
    const iou0 = measureFixture(base.mask, base.w, base.h, { truth: sc.truth, w: W, h: H, probes: {}, probeDir: {} }).iou;
    const iou1 = measureFixture(on.mask, on.w, on.h, { truth: sc.truth, w: W, h: H, probes: {}, probeDir: {} }).iou;
    assert.ok(iou1 >= iou0 - 1e-9, `${c.name}：启用门控不得使真值 IoU 变差（${iou0} → ${iou1}）`);
  }
});

// ───────────────────────── 二、接线段：CLI 与对照工具 ─────────────────────────

async function makeRefineFixture() {
  const dir = workDir();
  const photoDir = path.join(dir, 'photos');
  fs.mkdirSync(photoDir);
  const refDir = path.join(dir, 'refs');
  fs.mkdirSync(refDir);
  const fx = await buildFixture('shadow-dark');
  fs.writeFileSync(path.join(photoDir, 'a.png'), fx.png);
  fs.writeFileSync(path.join(refDir, 'a.ref.png'), await fixtureTruthPng(fx));
  const photos = [
    { id: 'a', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 5, subject: fx.subject,
      foregroundMask: { file: 'a.ref.png', reviewed: true, method: 'coarse-polygon' } },
  ];
  const manifest = path.join(dir, 'photos.json');
  fs.writeFileSync(manifest, `${JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos }, null, 2)}\n`);
  return { dir, photoDir, refDir, manifest, fx };
}

test('[P29R-C1] CLI --reestimate-gate：默认不带 flag 时报告 reestimateGate=0 且产物与旧口径一致；带值后 report/stats 记录并保持 reviewed:false', async () => {
  const fx = await makeRefineFixture();
  const outDir = path.join(fx.dir, 'm1');
  const outManifest = path.join(fx.dir, 'm1.photos.json');
  const report = path.join(fx.dir, 'r1.json');
  const r = spawnSync(process.execPath, [CLI, fx.manifest, '--dir', fx.photoDir, '--out-dir', outDir,
    '--out-manifest', outManifest, '--report', report, '--policy', 'p29', '--height', '160', '--no-overlay', '--quiet'],
  { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  assert.equal(r.status, 0, `默认 CLI 应成功：${r.stderr}`);
  const rep = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(rep.params.reestimateGate, 0, '默认必须报告 0（不启用）');
  assert.equal(rep.counts.reviewedTrue, 0);
  const out = JSON.parse(fs.readFileSync(outManifest, 'utf8'));
  assert.equal(out.photos[0].foregroundMask.reviewed, false);

  // 显式启用
  const outDir2 = path.join(fx.dir, 'm2');
  const outManifest2 = path.join(fx.dir, 'm2.photos.json');
  const report2 = path.join(fx.dir, 'r2.json');
  const r2 = spawnSync(process.execPath, [CLI, fx.manifest, '--dir', fx.photoDir, '--out-dir', outDir2,
    '--out-manifest', outManifest2, '--report', report2, '--policy', 'p29', '--auto-subject',
    '--reestimate-gate', '0.5', '--height', '160', '--no-overlay', '--quiet'],
  { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  assert.equal(r2.status, 0, `启用 gate 的 CLI 应成功：${r2.stderr}`);
  const rep2 = JSON.parse(fs.readFileSync(report2, 'utf8'));
  assert.equal(rep2.params.reestimateGate, 0.5, 'report 必须记录实际生效的 reestimateGate');
  assert.equal(rep2.counts.reviewedTrue, 0, '严禁自动 reviewed:true');
  const out2 = JSON.parse(fs.readFileSync(outManifest2, 'utf8'));
  const pm = out2.photos[0].foregroundMask;
  assert.equal(pm.reviewed, false);
  assert.equal(pm.sha256, sha256(fs.readFileSync(path.join(outDir2, pm.file))), '双 SHA 绑定保持不变');
  assert.equal(pm.photoSha256, sha256(fs.readFileSync(path.join(fx.photoDir, out2.photos[0].file))));
  // stats.reestimateGate 记录在报告里
  const rp = rep2.photos.find((x) => x.id === 'a');
  assert.ok(rp.stats.reestimateGate && rp.stats.reestimateGate.enabled === true);
  assert.equal(rp.stats.reestimateGate.k, 0.5);
});

test('[P29R-C2] CLI --reestimate-gate：真实有效清单下缺值/紧随其它 flag/空白/非法/负/非有限一律退出 2，且未写任何产物；合法 0、0.5 与不传照常', async () => {
  const fx = await makeRefineFixture();
  const badValues = [
    ['missing-end', []],                       // 结尾缺值
    ['next-flag', ['--quiet']],                // 紧随另一个 flag（不能把 flag 当值）
    ['empty', ['']],
    ['blank', [' ']],
    ['abc', ['abc']],
    ['neg', ['-1']],
    ['neg-half', ['-0.5']],
    ['inf', ['Infinity']],
    ['nan', ['NaN']],
    ['hex', ['0x10']],
    ['exp', ['1e2']],
    ['plus', ['+1']],
    ['dot5', ['.5']],
    ['1dot', ['1.']],
    ['0.5x', ['0.5x']],
  ];
  for (const [name, tail] of badValues) {
    const dir = path.join(fx.dir, `bad-${name}`);
    const outDir = path.join(dir, 'masks');
    const outManifest = path.join(dir, 'out.photos.json');
    const report = path.join(dir, 'report.json');
    const args = [CLI, fx.manifest, '--dir', fx.photoDir, '--out-dir', outDir,
      '--out-manifest', outManifest, '--report', report, '--policy', 'p29', '--height', '160', '--no-overlay', '--quiet',
      '--reestimate-gate', ...tail];
    const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 2, `${name}：必须退出 2，实际 ${r.status}（stderr=${r.stderr}）`);
    assert.match(r.stderr, /reestimate-gate/, `${name}：错误必须指名 --reestimate-gate`);
    assert.equal(fs.existsSync(outDir), false, `${name}：拒绝时不得创建掩膜目录/写掩膜`);
    assert.equal(fs.existsSync(outManifest), false, `${name}：拒绝时不得写新清单`);
    assert.equal(fs.existsSync(report), false, `${name}：拒绝时不得写报告`);
    // 源目录与源清单未被写
    assert.deepEqual(fs.readdirSync(fx.photoDir).sort(), ['a.png'], `${name}：不得写照片目录`);
  }
  // 合法 0、0.5 与不传：都成功且 report 记录正确
  for (const [name, tail, expect] of [
    ['none', [], 0], ['zero', ['--reestimate-gate', '0'], 0], ['half', ['--reestimate-gate', '0.5'], 0.5],
  ]) {
    const dir = path.join(fx.dir, `ok-${name}`);
    const outDir = path.join(dir, 'masks');
    const outManifest = path.join(dir, 'out.photos.json');
    const report = path.join(dir, 'report.json');
    const r = spawnSync(process.execPath, [CLI, fx.manifest, '--dir', fx.photoDir, '--out-dir', outDir,
      '--out-manifest', outManifest, '--report', report, '--policy', 'p29', '--height', '160', '--no-overlay', '--quiet', ...tail],
    { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
    assert.equal(r.status, 0, `${name}：合法取值必须成功（stderr=${r.stderr}）`);
    const rep = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.equal(rep.params.reestimateGate, expect, `${name}：report 必须记录 ${expect}`);
    assert.equal(fs.existsSync(outManifest), true);
  }
});

test('[P29R-C2b] 对照工具 --reestimate-gate：真实有效清单下缺值/紧随其它 flag/空白/非法/负/非有限一律退出 2，stdout 为空，不写任何文件；合法 0、0.5 与不传照常', async () => {
  const fx = await makeRefineFixture();
  const beforePhoto = fs.readdirSync(fx.photoDir).sort();
  const beforeRef = fs.readdirSync(fx.refDir).sort();
  const badValues = [
    ['missing-end', []],
    ['next-flag', ['--pretty']],
    ['empty', ['']],
    ['blank', [' ']],
    ['abc', ['abc']],
    ['neg', ['-1']],
    ['neg-half', ['-0.5']],
    ['inf', ['Infinity']],
    ['nan', ['NaN']],
    ['hex', ['0x10']],
    ['exp', ['1e2']],
    ['plus', ['+1']],
    ['dot5', ['.5']],
    ['1dot', ['1.']],
    ['0.5x', ['0.5x']],
  ];
  for (const [name, tail] of badValues) {
    const r = spawnSync(process.execPath, [COMPARE, fx.manifest, '--dir', fx.photoDir, '--ref-dir', fx.refDir,
      '--height', '160', '--deterministic', '--reestimate-gate', ...tail],
    { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 2, `${name}：必须退出 2，实际 ${r.status}（stderr=${r.stderr}）`);
    assert.match(r.stderr, /reestimate-gate/, `${name}：错误必须指名 --reestimate-gate`);
    assert.equal(r.stdout.trim(), '', `${name}：拒绝时 stdout 必须为空（不输出 JSON）`);
  }
  // 合法 0 == 不传 的行为；0.5 照常给结果；都不写照片/参考目录
  const run = (tail) => spawnSync(process.execPath, [COMPARE, fx.manifest, '--dir', fx.photoDir, '--ref-dir', fx.refDir,
    '--height', '160', '--deterministic', ...tail], { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  const none = run([]);
  const zero = run(['--reestimate-gate', '0']);
  const half = run(['--reestimate-gate', '0.5']);
  assert.equal(none.status, 0, none.stderr);
  assert.equal(zero.status, 0, zero.stderr);
  assert.equal(half.status, 0, half.stderr);
  const jn = JSON.parse(none.stdout.trim());
  const jz = JSON.parse(zero.stdout.trim());
  const jh = JSON.parse(half.stdout.trim());
  assert.equal(jn.params.reestimateGate, 0);
  assert.equal(jz.params.reestimateGate, 0);
  assert.equal(jh.params.reestimateGate, 0.5);
  // 显式 0 与不传的 p29 列必须一致（同一掩膜哈希、同一 IoU）
  assert.equal(jz.photos[0].p29.maskSha256, jn.photos[0].p29.maskSha256, '显式 0 与不传必须同掩膜');
  assert.equal(jz.photos[0].p29.iouVsReference, jn.photos[0].p29.iouVsReference);
  assert.ok(Number.isFinite(jh.photos[0].p29.iouVsReference));
  assert.deepEqual(fs.readdirSync(fx.photoDir).sort(), beforePhoto, '对照工具不得写照片目录');
  assert.deepEqual(fs.readdirSync(fx.refDir).sort(), beforeRef, '对照工具不得写参考掩膜目录');
});

test('[P29R-C3] 对照工具 --reestimate-gate：只读、确定性、参数记录、与 --auto-subject 兼容；默认不变', async () => {
  const fx = await makeRefineFixture();
  const before = fs.readdirSync(fx.photoDir).sort();
  const run = (extra) => spawnSync(process.execPath, [COMPARE, fx.manifest, '--dir', fx.photoDir, '--ref-dir', fx.refDir,
    '--height', '160', '--deterministic', ...extra],
  { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  const a = run([]);
  assert.equal(a.status, 0, `默认对照应成功：${a.stderr}`);
  const ja = JSON.parse(a.stdout.trim());
  assert.equal(ja.params.reestimateGate, 0);
  const b = run(['--reestimate-gate', '0.5', '--auto-subject']);
  assert.equal(b.status, 0, `带 gate 的对照应成功：${b.stderr}`);
  const jb = JSON.parse(b.stdout.trim());
  assert.equal(jb.params.reestimateGate, 0.5);
  assert.equal(jb.subjectMode, 'auto');
  assert.ok(Number.isFinite(jb.photos[0].p29.iouVsReference), '带 gate 时 p29 列仍必须给出结果');
  assert.ok(!('elapsedMs' in jb.photos[0].p29), '确定性输出无耗时');
  assert.deepEqual(fs.readdirSync(fx.photoDir).sort(), before, '对照工具不得写照片目录');
  const c = run(['--reestimate-gate', '-2']);
  assert.equal(c.status, 2, '非法 gate 值必须退出 2');
});

test('[P29R-C4] 生产路径一致性：generateAutoForegroundMasks(p29:{reestimateGate:0.5}) 与库直接调用掩膜逐像素一致；确定性', async () => {
  const fx = await makeRefineFixture();
  const outDir = path.join(fx.dir, 'eq-masks');
  const res = await generateAutoForegroundMasks(
    JSON.parse(fs.readFileSync(fx.manifest, 'utf8')),
    { dir: fx.photoDir, outDir, height: 160, writeOverlay: false, policy: AUTO_FOREGROUND_POLICY_P29, p29: { reestimateGate: 0.5 } },
  );
  assert.equal(res.failed.length, 0, JSON.stringify(res.failed));
  const photoBuf = fs.readFileSync(path.join(fx.photoDir, 'a.png'));
  const lib = await extractAutoForeground(photoBuf, { height: 160, subject: fx.fx.subject, policy: AUTO_FOREGROUND_POLICY_P29, p29: { reestimateGate: 0.5 } });
  const { data } = await sharp(path.join(outDir, res.generated[0].maskFile)).extractChannel(0).raw().toBuffer({ resolveWithObject: true });
  let diff = 0;
  for (let i = 0; i < lib.mask.length; i++) if ((data[i] > 127 ? 1 : 0) !== (lib.mask[i] ? 1 : 0)) diff++;
  assert.equal(diff, 0, 'CLI 产物必须与库直接调用逐像素一致');
  // 同一张图两次调用掩膜逐字节相同
  const again = await extractAutoForeground(photoBuf, { height: 160, subject: fx.fx.subject, policy: AUTO_FOREGROUND_POLICY_P29, p29: { reestimateGate: 0.5 } });
  assert.equal(sha256(Buffer.from(lib.mask)), sha256(Buffer.from(again.mask)), '启用门控后仍必须确定性');
});

test('[P29R-C5] 对照工具 --reestimate-gate --auto-subject --deterministic：连跑两次完整 stdout 逐字节相同，递归无耗时字段', async () => {
  const fx = await makeRefineFixture();
  const run = () => spawnSync(process.execPath, [COMPARE, fx.manifest, '--dir', fx.photoDir, '--ref-dir', fx.refDir,
    '--auto-subject', '--reestimate-gate', '0.5', '--height', '160', '--deterministic'],
  { cwd: ROOT, encoding: 'utf8', timeout: 240000 });
  const a = run(); const b = run();
  assert.equal(a.status, 0, `第一次应 exit 0：${a.stderr}`);
  assert.equal(b.status, 0, `第二次应 exit 0：${b.stderr}`);
  assert.ok(a.stdout.length > 0);
  assert.equal(a.stdout, b.stdout, '两次 stdout 必须逐字节相同');
  const j = JSON.parse(a.stdout);
  const timingKeys = [];
  (function walk(v, at) {
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${at}[${i}]`)); return; }
    if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) {
        if (/elapsed/i.test(k) || /TotalMs$/.test(k) || /^Ms$/.test(k)) timingKeys.push(`${at}.${k}`);
        walk(v[k], `${at}.${k}`);
      }
    }
  })(j, '$');
  assert.deepEqual(timingKeys, [], `确定性输出里不许有耗时字段：${timingKeys.join(',')}`);
});
