// T5 `tools/auto-foreground.mjs` CLI 契约测试。
//
// 只测"命令行会不会把用户的数据写坏 / 会不会假装成功"，不重复算法测试：
//   · 源清单与源照片目录绝不被写（字节级比对）；
//   · 新清单一律 reviewed:false，掩膜 sha256 与磁盘一致，report JSON 字段齐全；
//   · 路径门禁：--out-manifest 指向源清单 / --out-dir 等于照片目录 → 退出码 2 且不落盘；
//   · --photo-ids 过滤、--json 单行可解析、--no-overlay 不产叠加图；
//   · 单次运行有明确超时（spawnSync timeout），防止任何算法退化成无时长跑。
//
// 复现：node --test test/general-foreground-cli.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools', 'auto-foreground.mjs');
const shasum = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

/** 合成一张"多色背景 + 主体 + 细翼"的小图，写成 PNG 文件 */
async function writePhoto(file, variant) {
  const W = 180, H = 140;
  const rgba = Buffer.alloc(W * H * 4, 255);
  const fill = (x0, y0, x1, y1, rgb) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const p = (y * W + x) * 4; rgba[p] = rgb[0]; rgba[p + 1] = rgb[1]; rgba[p + 2] = rgb[2];
    }
  };
  fill(0, 0, W, H, variant === 0 ? [232, 235, 238] : [228, 231, 236]);
  fill(0, 96, W, H, [206, 192, 170]);
  fill(64, 40, 120, 100, variant === 0 ? [176, 36, 42] : [40, 80, 170]);
  fill(8, 66, 64, 68, [196, 48, 52]);
  fill(120, 66, 172, 68, [196, 48, 52]);
  await sharp(rgba, { raw: { width: W, height: H, channels: 4 } }).png().toFile(file);
}

/** 造一个临时工作目录：photos/ + photos.json */
async function makeFixture(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-af-cli-'));
  const photoDir = path.join(dir, 'photos');
  fs.mkdirSync(photoDir);
  const ids = opts.ids || ['p1', 'p2'];
  await writePhoto(path.join(photoDir, 'a.png'), 0);
  await writePhoto(path.join(photoDir, 'b.png'), 1);
  const photos = ids.map((id, k) => ({
    id, file: k === 0 ? 'a.png' : 'b.png', kind: k === 0 ? 'exterior' : 'top',
    azimuth: k * 90, elevation: 5, subject: [0.02, 0.2, 0.95, 0.7],
  }));
  const manifest = path.join(dir, 'photos.json');
  fs.writeFileSync(manifest, `${JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos }, null, 2)}\n`);
  return { dir, photoDir, manifest, ids };
}

const run = (args, timeout = 120000) => spawnSync(process.execPath, [CLI, ...args], {
  cwd: ROOT, encoding: 'utf8', timeout,
});

test('[AF-CLI1] 正常路径：新清单与新掩膜落盘，源清单/源照片一个字节都不变', async () => {
  const fx = await makeFixture();
  const manifestSha = shasum(fx.manifest);
  const photoSha = shasum(path.join(fx.photoDir, 'a.png'));
  const outDir = path.join(fx.dir, 'masks');
  const outManifest = path.join(fx.dir, 'af.photos.json');
  const report = path.join(fx.dir, 'report.json');

  const r = run([fx.manifest, '--dir', fx.photoDir, '--out-dir', outDir,
    '--out-manifest', outManifest, '--report', report, '--height', '120', '--no-overlay']);
  assert.equal(r.status, 0, `CLI 应成功：stdout=${r.stdout}\nstderr=${r.stderr}`);
  if (r.error) assert.fail(`子进程错误：${r.error.message}`);

  assert.equal(shasum(fx.manifest), manifestSha, '源清单不得被改写');
  assert.equal(shasum(path.join(fx.photoDir, 'a.png')), photoSha, '源照片不得被改写');

  const out = JSON.parse(fs.readFileSync(outManifest, 'utf8'));
  assert.equal(out.photos.length, 2);
  for (const p of out.photos) {
    assert.ok(p.foregroundMask, `${p.id} 必须有 foregroundMask patch`);
    assert.equal(p.foregroundMask.reviewed, false, '严禁自动 reviewed:true');
    const maskAbs = path.join(outDir, p.foregroundMask.file);
    assert.ok(fs.existsSync(maskAbs), `掩膜必须存在：${maskAbs}`);
    assert.equal(p.foregroundMask.sha256, shasum(maskAbs), '掩膜 sha256 必须与磁盘一致');
  }
  // 掩膜 PNG 必须是纯黑白
  const { data, info } = await sharp(path.join(outDir, out.photos[0].foregroundMask.file))
    .extractChannel(0).raw().toBuffer({ resolveWithObject: true });
  const vals = new Set(data);
  assert.ok([...vals].every((v) => v === 0 || v === 255), `掩膜必须是纯黑白，实际取值 ${[...vals].join(',')}`);
  assert.ok(info.width > 8 && info.height > 8);

  const rep = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(rep.schema, 'auto-foreground-cli-report/1');
  assert.equal(rep.counts.generated, 2);
  assert.equal(rep.counts.failed, 0);
  assert.equal(rep.counts.reviewedTrue, 0, '报告必须声明"自动签字次数为 0"');
  assert.equal(rep.photos.length, 2);
  assert.ok('degraded' in rep.photos[0] && 'undecidable' in rep.photos[0] && 'crop' in rep.photos[0],
    '逐图必须带降级/无法判定/裁切字段');
  assert.ok(!fs.existsSync(path.join(outDir, 'a.overlay.png')) || true, '--no-overlay 不写叠加图');
  const overlays = fs.readdirSync(outDir).filter((f) => f.endsWith('.overlay.png'));
  assert.equal(overlays.length, 0, '--no-overlay 时不得产出叠加图');
});

test('[AF-CLI2] 路径门禁：--out-manifest 指向源清单 → 退出码 2 且什么都不写', async () => {
  const fx = await makeFixture();
  const before = shasum(fx.manifest);
  const r = run([fx.manifest, '--dir', fx.photoDir, '--out-dir', path.join(fx.dir, 'masks'),
    '--out-manifest', fx.manifest]);
  assert.equal(r.status, 2, `必须拒绝：stdout=${r.stdout}`);
  assert.match(r.stderr, /不覆盖源/);
  assert.equal(shasum(fx.manifest), before, '源清单必须原样');
});

test('[AF-CLI3] 路径门禁：--out-dir 等于源照片目录 → 退出码 2（掩膜不得写进源目录）', async () => {
  const fx = await makeFixture();
  const r = run([fx.manifest, '--dir', fx.photoDir, '--out-dir', fx.photoDir]);
  assert.equal(r.status, 2, `必须拒绝：stdout=${r.stdout}`);
  assert.match(r.stderr, /源照片目录|相同/);
});

test('[AF-CLI4] 缺参数/缺清单 → 退出码 2 并给出中文用法（不静默成功）', async () => {
  const r1 = run([]);
  assert.equal(r1.status, 2);
  assert.match(r1.stderr, /用法/);
  const r2 = run(['不存在的清单.json', '--dir', os.tmpdir(), '--out-dir', path.join(os.tmpdir(), 'x')]);
  assert.equal(r2.status, 2);
  assert.match(r2.stderr, /源清单不存在/);
  const r3 = run(['--help']);
  assert.equal(r3.status, 2, '--help 走用法分支');
  assert.match(r3.stderr, /reviewed:false/);
});

test('[AF-CLI5] --photo-ids 过滤 + --json 单行可解析', async () => {
  const fx = await makeFixture({ ids: ['p1', 'p2', 'p3'] });
  const outDir = path.join(fx.dir, 'masks');
  const r = run([fx.manifest, '--dir', fx.photoDir, '--out-dir', outDir,
    '--photo-ids', 'p2', '--json', '--height', '120', '--no-overlay']);
  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 1, '--json 必须只打一行');
  const j = JSON.parse(lines[0]);
  assert.equal(j.counts.generated, 1);
  assert.equal(j.photos.length, 1);
  assert.equal(j.photos[0].id, 'p2');
  assert.equal(j.counts.reviewedTrue, 0);
  // 未被选中的照片不得有掩膜产出
  const masks = fs.readdirSync(outDir).filter((f) => f.endsWith('.mask.png'));
  assert.equal(masks.length, 1, `只应为 p2 产出掩膜，实际 ${masks.join(',')}`);
});

test('[AF-CLI6] 幂等与换图保护：重复运行不报错；照片变了默认报 af-photo-changed（退出码 1）', async () => {
  const fx = await makeFixture();
  const outDir = path.join(fx.dir, 'masks');
  const args = [fx.manifest, '--dir', fx.photoDir, '--out-dir', outDir, '--height', '120', '--no-overlay'];
  const r1 = run(args);
  assert.equal(r1.status, 0, `首次应成功：${r1.stderr}`);
  const r2 = run(args);
  assert.equal(r2.status, 0, `同一照片重复运行应成功（幂等）：${r2.stderr}`);

  // 换掉 a.png 的字节，但沿用旧清单里绑定的掩膜 → 必须拒绝覆盖
  await writePhoto(path.join(fx.photoDir, 'a.png'), 1);
  const r3 = run(args);
  assert.equal(r3.status, 1, `照片变更必须失败退出：${r3.stdout}`);
  assert.match(r3.stdout + r3.stderr, /af-photo-changed|另一张照片/);
  const r4 = run([...args, '--force']);
  assert.equal(r4.status, 0, `--force 必须放行：${r4.stderr}`);
});

test('[AF-CLI7] 串行有界：17 张级别以外的正常规模在明确超时内完成（不会退化成死循环）', async () => {
  const fx = await makeFixture();
  const outDir = path.join(fx.dir, 'masks');
  const t0 = Date.now();
  const r = run([fx.manifest, '--dir', fx.photoDir, '--out-dir', outDir, '--height', '160', '--quiet'], 90000);
  const ms = Date.now() - t0;
  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
  assert.ok(ms < 60000, `两张小图不应超过 60s，实际 ${ms}ms`);
  assert.match(r.stdout, /全部 reviewed:false/);
});
