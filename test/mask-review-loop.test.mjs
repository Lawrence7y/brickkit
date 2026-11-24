// test/mask-review-loop.test.mjs
// P1 照片分级、BOM约束辅助与浏览器前景掩膜审核循环综合测试。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PHOTO_TIERS,
  checkPhotoTier,
  filterCatalogByBom,
  normalizeBom,
} from '../src/core/photo-tiers.js';
import { createSessionServer } from '../src/core/session-server.js';
import { loadExternalPhotoMask, ExternalPhotoMaskError, EXTERNAL_MASK_SCHEMA } from '../src/core/external-photo-mask.js';

const sharp = (await import('sharp')).default;

const tempDirs = [];
after(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-mask-review-' + prefix + '-'));
  tempDirs.push(dir);
  return dir;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function makePhotoPng(w, h, rgb = [200, 100, 50]) {
  const buf = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    buf[i * 3] = rgb[0];
    buf[i * 3 + 1] = rgb[1];
    buf[i * 3 + 2] = rgb[2];
  }
  return sharp(buf, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

/** 生成二值掩膜 PNG（必须为三通道或单通道的不透明黑白）。 */
async function makeMaskPng(w, h, pixelAt, channels = 3) {
  const buf = Buffer.alloc(w * h * channels);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = pixelAt(x, y);
      const base = (y * w + x) * channels;
      for (let c = 0; c < channels; c++) {
        buf[base + c] = px[c] !== undefined ? px[c] : px[0];
      }
    }
  }
  return sharp(buf, { raw: { width: w, height: h, channels } }).png().toBuffer();
}

const rectPainter = (x0, y0, x1, y1) => (x, y) =>
  x >= x0 && x < x1 && y >= y0 && y < y1 ? [255, 255, 255] : [0, 0, 0];

function makeRoot() {
  const root = makeTempDir('server-root');
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist', 'viewer.html'), '<!doctype html><title>test</title>');
  return root;
}

const quietLog = { log() {}, warn() {}, error() {} };

async function startServer(t, { sessionId = 'test-session' } = {}) {
  const root = makeRoot();
  const app = createSessionServer({ root, sessionId, log: quietLog, allowTaskRun: true });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await app.close();
  });
  return {
    app,
    root,
    port,
    baseUrl,
    get: (p) => fetch(baseUrl + p),
    json: async (p) => {
      const r = await fetch(baseUrl + p);
      return { status: r.status, body: await r.json() };
    },
    postJson: async (p, obj) => {
      const r = await fetch(baseUrl + p, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(obj),
      });
      return { status: r.status, body: await r.json() };
    },
    uploadPhoto: async (name, buf, extra = '') => {
      const r = await fetch(`${baseUrl}/api/photos?name=${encodeURIComponent(name)}${extra}`, {
        method: 'POST',
        body: buf,
      });
      return { status: r.status, body: await r.json() };
    },
  };
}

// ─────────────────────────────────────────────────────────────
// 单元测试：checkPhotoTier & filterCatalogByBom
// ─────────────────────────────────────────────────────────────

test('checkPhotoTier: ortho-minimal 分级验收', async () => {
  const dir = makeTempDir('tier-ortho');
  for (const f of ['f.png', 'r.png', 'b.png', 'l.png', 'top.png']) {
    fs.writeFileSync(path.join(dir, f), 'fake-png-bytes');
  }

  // 1. 满足四正交 + 顶俯视图（5 张）
  const manifestFull = {
    photos: [
      { id: 'p0', file: 'f.png', azimuth: 0, elevation: 0 },
      { id: 'p90', file: 'r.png', azimuth: 90, elevation: 0 },
      { id: 'p180', file: 'b.png', azimuth: 180, elevation: 0 },
      { id: 'p270', file: 'l.png', azimuth: 270, elevation: 0 },
      { id: 'ptop', file: 'top.png', azimuth: 0, elevation: 85, kind: 'top' },
    ],
  };

  const res = checkPhotoTier(manifestFull, dir, { preset: 'ortho-minimal' });
  assert.equal(res.ok, true);
  assert.equal(res.preset, 'ortho-minimal');
  assert.deepEqual(res.missingSlots, []);
  assert.equal(res.haveSlots.length, 5);

  // 2. 缺失背面 (180) -> 不合格，missingSlots 包含 az=180
  const manifestMissingBack = {
    photos: [
      { id: 'p0', file: 'f.png', azimuth: 0, elevation: 0 },
      { id: 'p90', file: 'r.png', azimuth: 90, elevation: 0 },
      { id: 'p270', file: 'l.png', azimuth: 270, elevation: 0 },
      { id: 'ptop', file: 'top.png', azimuth: 0, elevation: 85 },
    ],
  };
  const resMissing = checkPhotoTier(manifestMissingBack, dir, { preset: 'ortho-minimal' });
  assert.equal(resMissing.ok, false);
  assert.ok(resMissing.missingSlots.some((s) => s.slot === 'flat-180'));

  // 3. 缺失顶视 (top) -> 不合格
  const manifestMissingTop = {
    photos: [
      { id: 'p0', file: 'f.png', azimuth: 0, elevation: 0 },
      { id: 'p90', file: 'r.png', azimuth: 90, elevation: 0 },
      { id: 'p180', file: 'b.png', azimuth: 180, elevation: 0 },
      { id: 'p270', file: 'l.png', azimuth: 270, elevation: 0 },
    ],
  };
  const resNoTop = checkPhotoTier(manifestMissingTop, dir, { preset: 'ortho-minimal' });
  assert.equal(resNoTop.ok, false);
  assert.ok(resNoTop.missingSlots.some((s) => s.slot === 'top'));
});

test('checkPhotoTier: set-bom 分级与 BOM 结构解析', async () => {
  const dir = makeTempDir('tier-bom');
  for (const f of ['front.png', 'side.png', 'top.png']) {
    fs.writeFileSync(path.join(dir, f), 'data');
  }

  const bomObj = {
    parts: [
      { ldraw: '3001', qty: 4, name: 'Brick 2x4' },
      { ldraw: '3004', qty: 10, name: 'Brick 1x2' },
      { ldraw: '99999_custom', qty: 1, name: 'Unknown' },
    ],
  };

  const manifest = {
    photos: [
      { id: 'p1', file: 'front.png', azimuth: 0, elevation: 15 },
      { id: 'p2', file: 'side.png', azimuth: 90, elevation: 20 },
      { id: 'p3', file: 'top.png', azimuth: 45, elevation: 80, kind: 'top' },
    ],
  };

  const res = checkPhotoTier(manifest, dir, { preset: 'set-bom', bom: bomObj });
  assert.equal(res.ok, true);
  assert.equal(res.preset, 'set-bom');
  assert.equal(res.bomSummary.totalParts, 15);
  assert.equal(res.bomSummary.uniqueParts, 3);
  assert.deepEqual(res.missingSlots, []);

  // 只有 2 个视角 -> 不足 3 个正交/大视角覆盖
  const manifestFew = {
    photos: [
      { id: 'p1', file: 'front.png', azimuth: 0, elevation: 10 },
      { id: 'p2', file: 'side.png', azimuth: 15, elevation: 12 },
    ],
  };
  const resFew = checkPhotoTier(manifestFew, dir, { preset: 'set-bom', bom: bomObj });
  assert.equal(resFew.ok, false);
  assert.ok(resFew.warnings.some((w) => (w.msg || w).includes('独立视角') || w.code === 'insufficient-views'));
});

test('filterCatalogByBom: 目录按零件清单准确收敛', () => {
  const sampleCatalog = {
    parts: {
      '3001': { name: 'Brick 2x4', size: [2, 4, 3], kind: 'brick' },
      '3004': { name: 'Brick 1x2', size: [1, 2, 3], kind: 'brick' },
      '3020': { name: 'Plate 2x4', size: [2, 4, 1], kind: 'plate' },
      '3023': { name: 'Plate 1x2', size: [1, 2, 1], kind: 'plate' },
    },
  };

  const bomData = {
    parts: [
      { ldraw: '3001', qty: 5 },
      { ldraw: '3023', qty: 2 },
    ],
  };

  const filtered = filterCatalogByBom(sampleCatalog, bomData);
  assert.deepEqual(Object.keys(filtered.catalog.parts).sort(), ['3001', '3023']);
  assert.equal(filtered.bomCounts['3001'], 5);
  assert.equal(filtered.bomCounts['3023'], 2);
  assert.equal(filtered.missingFromCatalog.length, 0);

  // 包含未知零件号
  const bomWithUnknown = {
    parts: {
      '3004': 3,
      '999999': 1,
    },
  };
  const filteredUnknown = filterCatalogByBom(sampleCatalog, bomWithUnknown);
  assert.deepEqual(Object.keys(filteredUnknown.catalog.parts), ['3004']);
  assert.deepEqual(filteredUnknown.missingFromCatalog, ['999999']);
});

// ─────────────────────────────────────────────────────────────
// 会话服务器集成测试：POST /api/photos/:id/mask
// ─────────────────────────────────────────────────────────────

test('session-server: 上传照片并提交合法二值掩膜', async (t) => {
  const s = await startServer(t);

  // 1. 上传真实 200x200 PNG 照片
  const photoW = 200;
  const photoH = 200;
  const photoBytes = await makePhotoPng(photoW, photoH, [180, 80, 40]);
  const photoHash = sha256(photoBytes);

  const uploadRes = await s.uploadPhoto('test-shot.png', photoBytes, '&azimuth=0&elevation=15');
  assert.equal(uploadRes.status, 201);
  assert.ok(uploadRes.body.ok);
  const photoFile = uploadRes.body.file;
  assert.ok(photoFile);

  // 2. 生成合法的二值掩膜：中间 60..140 矩形为白(255)，四周为黑(0)
  const maskBytes = await makeMaskPng(photoW, photoH, rectPainter(60, 60, 140, 140), 3);
  const maskHash = sha256(maskBytes);
  const maskDataUrl = 'data:image/png;base64,' + maskBytes.toString('base64');

  // 3. 调用 POST /api/photos/:id/mask
  const maskRes = await s.postJson(`/api/photos/${photoFile}/mask`, {
    pngDataUrl: maskDataUrl,
    method: 'manual-brush',
  });
  assert.equal(maskRes.status, 201);
  assert.equal(maskRes.body.ok, true);
  assert.equal(maskRes.body.reviewed, true);
  assert.equal(maskRes.body.sha256, maskHash);
  assert.equal(maskRes.body.photoSha256, photoHash);
  assert.ok(maskRes.body.file);

  // 4. 通过 GET /masks/<file> 获取保存的掩膜
  const getMaskRes = await s.get(`/masks/${maskRes.body.file}`);
  assert.equal(getMaskRes.status, 200);
  assert.equal(getMaskRes.headers.get('content-type'), 'image/png');
  const downloadedMaskBuf = Buffer.from(await getMaskRes.arrayBuffer());
  assert.equal(sha256(downloadedMaskBuf), maskHash);

  // 5. 检查 GET /api/info 快照中掩膜状态
  const infoRes = await s.json('/api/info');
  assert.equal(infoRes.status, 200);
  const savedPhoto = infoRes.body.photos.find((p) => p.file === photoFile || p.name === photoFile);
  assert.ok(savedPhoto);
  assert.equal(savedPhoto.maskReviewed, true);
  assert.equal(savedPhoto.maskFile, maskRes.body.maskFile);
  assert.equal(savedPhoto.maskSha256, maskHash);

  // 6. 验证保存的掩膜经 loadExternalPhotoMask 加载成功且 reviewed 为 true
  const ref = {
    file: `masks/${maskRes.body.file}`,
    sha256: maskHash,
    photoSha256: photoHash,
    reviewed: true,
  };
  const sessionDir = path.join(s.root, 'work', 'test-session');
  const loaded = await loadExternalPhotoMask(photoBytes, ref, sessionDir);
  assert.equal(loaded.maskPath, 'external-mask-png');
  assert.equal(loaded.degraded, false);
  assert.equal(loaded.degraded, false);
  assert.equal(loaded.externalMask.reviewed, true);
  assert.equal(loaded.externalMask.sha256, maskHash);
  assert.equal(loaded.externalMask.photoSha256, photoHash);
  assert.ok(loaded.mask instanceof Uint8Array);
});

test('session-server: 掩膜接口异常输入严格拒绝（4xx）', async (t) => {
  const s = await startServer(t);

  // 准备一张 100x100 的照片
  const photoBytes = await makePhotoPng(100, 100, [100, 150, 200]);
  const up = await s.uploadPhoto('img.png', photoBytes);
  assert.equal(up.status, 201);
  const photoFile = up.body.file;

  // 1. 照片不存在 -> 404
  const notFound = await s.postJson('/api/photos/non-existent-id/mask', {
    pngBase64: 'abc',
  });
  assert.equal(notFound.status, 404);

  // 2. 缺少掩膜数据 -> 400
  const noData = await s.postJson(`/api/photos/${photoFile}/mask`, {});
  assert.equal(noData.status, 400);

  // 3. 损坏的 Base64 / 非 PNG 格式 -> 400
  const badPng = await s.postJson(`/api/photos/${photoFile}/mask`, {
    pngBase64: Buffer.from('not-a-png-stream').toString('base64'),
  });
  assert.equal(badPng.status, 400);
  assert.equal(badPng.body.code, 'mask-not-png');

  // 4. 非二值掩膜（含灰阶 intermediate grey） -> 400
  const greyMaskBytes = await makeMaskPng(
    100,
    100,
    (x, y) => (x < 50 ? [128, 128, 128] : [0, 0, 0]),
    3
  );
  const greyRes = await s.postJson(`/api/photos/${photoFile}/mask`, {
    pngBase64: greyMaskBytes.toString('base64'),
  });
  assert.equal(greyRes.status, 400);
  assert.equal(greyRes.body.code, 'mask-not-binary');

  // 5. 含有透明通道（alpha != 255） -> 400
  const transparentMaskBytes = await makeMaskPng(
    100,
    100,
    (x, y) => (x < 50 ? [255, 255, 255, 128] : [0, 0, 0, 255]),
    4
  );
  const transRes = await s.postJson(`/api/photos/${photoFile}/mask`, {
    pngBase64: transparentMaskBytes.toString('base64'),
  });
  assert.equal(transRes.status, 400);
  assert.equal(transRes.body.code, 'mask-not-opaque');

  // 6. 纵横比不匹配（照片 100x100，掩膜 100x50） -> 400
  const aspectMaskBytes = await makeMaskPng(100, 50, rectPainter(20, 10, 80, 40), 3);
  const aspectRes = await s.postJson(`/api/photos/${photoFile}/mask`, {
    pngBase64: aspectMaskBytes.toString('base64'),
  });
  assert.equal(aspectRes.status, 400);
  assert.equal(aspectRes.body.code, 'mask-aspect-mismatch');

  // 7. 全黑或全白掩膜 -> 400
  const allBlackMask = await makeMaskPng(100, 100, () => [0, 0, 0], 3);
  const allBlackRes = await s.postJson(`/api/photos/${photoFile}/mask`, {
    pngBase64: allBlackMask.toString('base64'),
  });
  assert.equal(allBlackRes.status, 400);
  assert.equal(allBlackRes.body.code, 'empty-mask');
});

test('session-server: GET /masks/<name> 路径穿越防范', async (t) => {
  const s = await startServer(t);
  const traversal1 = await s.get('/masks/../../package.json');
  assert.ok(traversal1.status === 400 || traversal1.status === 404);

  const traversal2 = await s.get('/masks/%2e%2e%2fpackage.json');
  assert.ok(traversal2.status === 400 || traversal2.status === 404);
});
