import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import sharp from 'sharp';
import { createCanvas, loadImage } from '@napi-rs/canvas';

import { analyzeRegionalInternalFit } from '../src/core/diff/regional-internal.js';
import {
  generateCalibrationMatSvg,
  getCalibrationMatMetadata,
  STUD_PITCH_MM,
  A4_LANDSCAPE,
} from '../src/core/photos/calibration-mat.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

class McpStdioClient {
  constructor() {
    this.proc = spawn(process.execPath, [CLI, 'mcp'], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.proc.stderr.on('data', (d) => { this.stderr += d.toString('utf8'); });
    this.proc.stdout.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout for ${method} (stderr: ${this.stderr})`));
      }, 45000);
      this.pending.set(id, {
        resolve: (msg) => { clearTimeout(timer); resolve(msg); },
      });
      this.proc.stdin.write(payload);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async close() {
    this.proc.stdin.end();
    await new Promise((resolve) => {
      this.proc.once('exit', resolve);
      setTimeout(() => { try { this.proc.kill(); } catch {} resolve(); }, 1500);
    });
  }
}

function makeTwoToneBox(W, H, box, splitY) {
  const rgba = new Uint8Array(W * H * 4);
  const mask = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const inside = x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1;
      if (inside) {
        mask[i] = 1;
        const isTop = y < splitY;
        rgba[i * 4] = isTop ? 210 : 30;
        rgba[i * 4 + 1] = isTop ? 35 : 70;
        rgba[i * 4 + 2] = isTop ? 35 : 215;
        rgba[i * 4 + 3] = 255;
      } else {
        rgba[i * 4] = 245;
        rgba[i * 4 + 1] = 245;
        rgba[i * 4 + 2] = 245;
        rgba[i * 4 + 3] = 255;
      }
    }
  }
  return { rgba, mask };
}

async function buildMatPhotoFile(filePath) {
  const svg = generateCalibrationMatSvg({ theme: 'neutral-gray' });
  const meta = getCalibrationMatMetadata({ theme: 'neutral-gray' });
  const { data: matPng, info: matInfo } = await sharp(Buffer.from(svg), { density: 100 })
    .png()
    .toBuffer({ resolveWithObject: true });

  const mw = matInfo.width;
  const mh = matInfo.height;
  const pad = 80;
  const canvas = createCanvas(mw + pad * 2, mh + pad * 2);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#3b2d22';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const matImg = await loadImage(matPng);
  ctx.drawImage(matImg, pad, pad, mw, mh);

  const pxPerMm = mw / A4_LANDSCAPE.widthMm;
  const g = meta.studGrid;
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(
    pad + (g.originMm[0] + 6 * STUD_PITCH_MM) * pxPerMm,
    pad + (g.originMm[1] + 4 * STUD_PITCH_MM) * pxPerMm,
    Math.round(5 * STUD_PITCH_MM * pxPerMm),
    Math.round(4 * STUD_PITCH_MM * pxPerMm),
  );
  fs.writeFileSync(filePath, canvas.toBuffer('image/png'));
  return { expectedPxPerStud: STUD_PITCH_MM * pxPerMm };
}

test('[P2-REG-1] analyzeRegionalInternalFit 识别相同外轮廓下的面内垂直边界 8px 偏移', () => {
  const W = 200;
  const H = 160;
  const box = { x0: 40, y0: 25, x1: 159, y1: 134 };

  // 1) 完全一致：红/蓝交界同在 y=80
  const photo = makeTwoToneBox(W, H, box, 80);
  const identical = makeTwoToneBox(W, H, box, 80);
  const resSame = analyzeRegionalInternalFit(photo.rgba, photo.mask, identical.rgba, identical.mask, W, H, {
    regionNorm: [0.2, 0.25, 0.6, 0.5],
  });
  assert.equal(resSame.ok, true);
  assert.ok(resSame.overallInternalEdgeSim > 0.85, `相同图 internalEdgeSim=${resSame.overallInternalEdgeSim}`);
  assert.ok(resSame.overallColorAgreement > 0.95, `相同图 colorAgreement=${resSame.overallColorAgreement}`);
  assert.ok(resSame.customRegion.estimatedShiftY === null || resSame.customRegion.estimatedShiftY === 0);

  // 2) 外轮廓 100% 相同（IoU=1.0），但渲染图内部红/蓝交界线整体下移 +8px（80 -> 88）
  const shifted = makeTwoToneBox(W, H, box, 88);
  const resShift = analyzeRegionalInternalFit(photo.rgba, photo.mask, shifted.rgba, shifted.mask, W, H, {
    regionNorm: [0.2, 0.25, 0.6, 0.5],
  });
  assert.equal(resShift.ok, true);
  assert.equal(resShift.regions.length, 9);
  assert.ok(resShift.worstRegions.length >= 1);
  const dyCustom = resShift.customRegion?.estimatedShiftY;
  const dyCenter = resShift.regions.find((r) => r.name === 'center')?.estimatedShiftY;
  assert.ok(dyCustom !== null && Math.abs(dyCustom - 8) <= 2, `customRegion 应检出约 +8px 偏移，实测 ${dyCustom}`);
  assert.ok(dyCenter !== null && Math.abs(dyCenter - 8) <= 2, `center 应检出约 +8px 偏移，实测 ${dyCenter}`);
  assert.ok(resShift.customRegion.regionHealth < resSame.customRegion.regionHealth, '偏移后区域健康度必须明显下降');
});

test('[P2-MCP-1] CLI calibration-mat-detect 与 MCP calibration_mat_detect / mask_gen(mat) / region_diagnose 全链路', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p2-mcp-'));
  const client = new McpStdioClient();
  t.after(async () => {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const photosDir = path.join(tmpDir, 'photos');
  const masksDir = path.join(tmpDir, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  const matPhoto = path.join(photosDir, 'mat_01.png');
  const { expectedPxPerStud } = await buildMatPhotoFile(matPhoto);

  // 1) CLI calibration-mat-detect
  const cliRes = spawnSync(process.execPath, [CLI, 'calibration-mat-detect', matPhoto], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
    shell: false,
  });
  assert.equal(cliRes.status, 0, cliRes.stderr || cliRes.stdout);
  const cliJson = JSON.parse(cliRes.stdout.trim().split('\n').pop());
  assert.equal(cliJson.detected, true);
  assert.equal(cliJson.fiducialsFound, 4);

  // 2) MCP initialize + tools/list
  await client.request('initialize', {
    protocolVersion: '2024-11-05',
    clientInfo: { name: 'p2-mcp-test', version: '1.0' },
  });
  client.notify('notifications/initialized');

  const listRes = await client.request('tools/list');
  const tools = new Map(listRes.result.tools.map((x) => [x.name, x]));
  assert.ok(tools.has('calibration_mat_detect'), 'must expose calibration_mat_detect');
  assert.ok(tools.has('region_diagnose'), 'must expose region_diagnose');
  const mgProps = tools.get('mask_gen')?.inputSchema?.properties || {};
  assert.ok(mgProps.strategy && mgProps.chromaColor, 'mask_gen schema must include strategy and chromaColor');

  // 3) MCP calibration_mat_detect
  const detRes = await client.request('tools/call', {
    name: 'calibration_mat_detect',
    arguments: { photoPath: matPhoto, theme: 'neutral-gray' },
  });
  assert.equal(detRes.result.isError, false);
  assert.equal(detRes.result.structuredContent.detected, true);
  assert.equal(detRes.result.structuredContent.fiducialsFound, 4);
  const relErr = Math.abs(detRes.result.structuredContent.scale.pxPerStud - expectedPxPerStud) / expectedPxPerStud;
  assert.ok(relErr < 0.025, `MCP pxPerStud relErr=${relErr}`);

  // 4) MCP mask_gen with strategy='mat'
  const outPhotosJson = path.join(tmpDir, 'photos.masked.json');
  const mgRes = await client.request('tools/call', {
    name: 'mask_gen',
    arguments: {
      photoSet: { format: 'brickbuild-photos', version: '0.2', photos: [{ id: 'mat_01', file: 'mat_01.png', kind: 'exterior' }] },
      dir: photosDir,
      outDir: masksDir,
      strategy: 'mat',
      writePhotosPath: outPhotosJson,
    },
  });
  assert.equal(mgRes.result.isError, false);
  assert.equal(mgRes.result.structuredContent.ok, true);
  assert.equal(mgRes.result.structuredContent.generated.length, 1);
  assert.equal(mgRes.result.structuredContent.generated[0].maskPath, 'calibration-mat');
  assert.equal(fs.existsSync(outPhotosJson), true);

  // 5) MCP region_diagnose with noBrowser=true & valid PNG image attachment
  const synthPhoto = path.join(tmpDir, 'two-tone.png');
  const synthCanvas = createCanvas(200, 160);
  const sctx = synthCanvas.getContext('2d');
  sctx.fillStyle = '#f8fafc';
  sctx.fillRect(0, 0, 200, 160);
  sctx.fillStyle = '#dc2626';
  sctx.fillRect(40, 30, 120, 50);
  sctx.fillStyle = '#2563eb';
  sctx.fillRect(40, 80, 120, 50);
  fs.writeFileSync(synthPhoto, synthCanvas.toBuffer('image/png'));

  const tinyModel = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'region-diag-demo', front: '+z' },
    steps: [{ n: 1, title: 'base' }],
    parts: [
      { id: 'p1', part: '3001', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 1 },
    ],
  };

  const regRes = await client.request('tools/call', {
    name: 'region_diagnose',
    arguments: {
      model: tinyModel,
      photoPath: synthPhoto,
      az: 0,
      el: 5,
      regionNorm: [0.1, 0.1, 0.8, 0.8],
      width: 192,
      noBrowser: true,
    },
  });
  assert.equal(regRes.result.isError, false);
  const sc = regRes.result.structuredContent;
  assert.equal(sc.ok, true);
  assert.equal(sc.renderMethod, 'cpu-approx');
  assert.equal(sc.diagnosis.ok, true);
  assert.equal(sc.diagnosis.regions.length, 9);
  assert.ok(Array.isArray(sc.diagnosis.worstRegions) && sc.diagnosis.worstRegions.length >= 1);
  assert.equal(regRes.result.content.length, 2);
  assert.equal(regRes.result.content[1].type, 'image');
  assert.equal(regRes.result.content[1].mimeType, 'image/png');
  assert.deepEqual(Buffer.from(regRes.result.content[1].data, 'base64').subarray(0, 8), PNG_MAGIC);
});
