import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';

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

function makeTinySynthPhoto(filePath, w = 200, h = 160) {
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(40, 35, 120, 90);
  ctx.fillStyle = '#facc15';
  ctx.fillRect(65, 50, 70, 35);
  fs.writeFileSync(filePath, canvas.toBuffer('image/png'));
}

test('MCP visual feedback: tools/list, model_render, photo_crop, diff_run images', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-mcp-vis-'));
  const client = new McpStdioClient();
  t.after(async () => {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const init = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    clientInfo: { name: 'mcp-visual-test', version: '1.0' },
  });
  assert.equal(init.result.serverInfo.name, 'brickkit-mcp');
  client.notify('notifications/initialized');

  // 1) tools/list exposes model_render, photo_crop, and diff_run includeImages
  const listRes = await client.request('tools/list');
  const tools = new Map(listRes.result.tools.map((tool) => [tool.name, tool]));
  assert.ok(tools.has('model_render'), 'tools/list must expose model_render');
  assert.ok(tools.has('photo_crop'), 'tools/list must expose photo_crop');
  const diffProps = tools.get('diff_run')?.inputSchema?.properties || {};
  assert.ok(diffProps.includeImages, 'diff_run schema must include includeImages');
  assert.ok(diffProps.whiteRescue, 'diff_run schema must include whiteRescue');
  assert.ok(diffProps.roll, 'diff_run schema must include roll');

  const tinyModel = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'tiny-mcp-vis', front: '+z' },
    steps: [{ n: 1, title: 'base' }],
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3004', color: 14, at: [1, 3, 0], rot: 0, up: '+y', step: 1 },
    ],
  };

  // 2) model_render four-view with CPU raster + grid + file output
  const fourOut = path.join(tmpDir, 'four-view.png');
  const rFour = await client.request('tools/call', {
    name: 'model_render',
    arguments: {
      model: tinyModel,
      preset: 'four-view',
      noBrowser: true,
      showGrid: true,
      width: 192,
      outPath: fourOut,
    },
  });
  assert.equal(rFour.result.isError, false);
  const scFour = rFour.result.structuredContent;
  assert.equal(scFour.ok, true);
  assert.equal(scFour.method, 'cpu-approx');
  assert.equal(scFour.views.length, 4);
  assert.equal(scFour._mcpImages, undefined, '_mcpImages must not leak into structuredContent');
  assert.equal(scFour.pngBuffer, undefined, 'pngBuffer must not leak into structuredContent');
  assert.equal(rFour.result.content.length, 2, 'content must have text + image');
  assert.equal(rFour.result.content[0].type, 'text');
  assert.equal(rFour.result.content[1].type, 'image');
  assert.equal(rFour.result.content[1].mimeType, 'image/png');
  const fourBuf = Buffer.from(rFour.result.content[1].data, 'base64');
  assert.deepEqual(fourBuf.subarray(0, 8), PNG_MAGIC, 'MCP image must be valid PNG');
  assert.equal(fs.existsSync(fourOut), true, 'outPath PNG must be written');
  assert.deepEqual(fs.readFileSync(fourOut).subarray(0, 8), PNG_MAGIC);

  // 3) model_render six-view with module isolation & mech state + includeImage: false
  const rSix = await client.request('tools/call', {
    name: 'model_render',
    arguments: {
      modelPath: 'examples/cottage.brick.json',
      preset: 'six-view',
      module: 'walls',
      mech: 'door:90',
      width: 128,
      noBrowser: true,
      includeImage: false,
    },
  });
  assert.equal(rSix.result.isError, false);
  assert.equal(rSix.result.structuredContent.ok, true);
  assert.equal(rSix.result.structuredContent.views.length, 6);
  assert.deepEqual(rSix.result.structuredContent.partsFilter, { module: 'walls' });
  assert.equal(rSix.result.structuredContent.mech, 'door:90');
  assert.equal(rSix.result.content.length, 1, 'includeImage:false must return text only');

  // 4) model_render single with noBrowser: false (succeeds via Chromium or graceful cpu-approx fallback)
  const rSingle = await client.request('tools/call', {
    name: 'model_render',
    arguments: {
      model: tinyModel,
      preset: 'single',
      az: 45,
      el: 25,
      width: 160,
      noBrowser: false,
    },
  });
  assert.equal(rSingle.result.isError, false);
  assert.equal(rSingle.result.structuredContent.ok, true);
  assert.ok(
    ['ldraw-chromium', 'param-chromium', 'cpu-approx'].includes(rSingle.result.structuredContent.method),
    `unexpected render method: ${rSingle.result.structuredContent.method}`,
  );
  assert.equal(rSingle.result.content.length, 2);
  assert.equal(rSingle.result.content[1].type, 'image');

  // 5) photo_crop with rectNorm and pixel coordinate grid
  const photoFile = path.join(tmpDir, 'synth.png');
  makeTinySynthPhoto(photoFile, 200, 160);
  const rCrop = await client.request('tools/call', {
    name: 'photo_crop',
    arguments: {
      photoPath: photoFile,
      rectNorm: [0.1, 0.2, 0.5, 0.5],
      maxWidth: 320,
      showGrid: true,
    },
  });
  assert.equal(rCrop.result.isError, false);
  assert.equal(rCrop.result.structuredContent.ok, true);
  assert.deepEqual(rCrop.result.structuredContent.cropRect, { x: 20, y: 32, w: 100, h: 80 });
  assert.equal(rCrop.result.content.length, 2);
  assert.equal(rCrop.result.content[1].type, 'image');
  assert.equal(rCrop.result.content[1].mimeType, 'image/png');
  assert.deepEqual(Buffer.from(rCrop.result.content[1].data, 'base64').subarray(0, 8), PNG_MAGIC);

  // 6) diff_run with noBrowser: true — first without images, then with includeImages: true
  const photosDir = path.join(tmpDir, 'photos');
  fs.mkdirSync(photosDir, { recursive: true });
  makeTinySynthPhoto(path.join(photosDir, 'front.png'), 200, 160);
  const photosJson = path.join(tmpDir, 'photos.json');
  fs.writeFileSync(photosJson, JSON.stringify({
    format: 'brickbuild-photos',
    version: '0.2',
    photos: [
      { id: 'front', file: 'front.png', kind: 'exterior', azimuth: 0, elevation: 5, state: 'closed' },
    ],
  }, null, 2));

  const diffOutNoImg = path.join(tmpDir, 'diff-no-img');
  const rDiffText = await client.request('tools/call', {
    name: 'diff_run',
    arguments: {
      model: tinyModel,
      photosPath: photosJson,
      dir: photosDir,
      outDir: diffOutNoImg,
      width: 160,
      noBrowser: true,
    },
  });
  assert.equal(rDiffText.result.content.length, 1, 'diff_run without includeImages must remain text-only');
  assert.equal(rDiffText.result.structuredContent.attachedImages, undefined);

  const diffOutImg = path.join(tmpDir, 'diff-with-img');
  const rDiffImg = await client.request('tools/call', {
    name: 'diff_run',
    arguments: {
      model: tinyModel,
      photosPath: photosJson,
      dir: photosDir,
      outDir: diffOutImg,
      width: 160,
      noBrowser: true,
      includeImages: true,
      maxImages: 2,
    },
  });
  assert.ok(rDiffImg.result.content.length >= 2, 'diff_run with includeImages must attach MCP image blocks');
  assert.equal(rDiffImg.result.content[1].type, 'image');
  assert.deepEqual(Buffer.from(rDiffImg.result.content[1].data, 'base64').subarray(0, 8), PNG_MAGIC);
  assert.ok(Array.isArray(rDiffImg.result.structuredContent.attachedImages));
  assert.ok(rDiffImg.result.structuredContent.attachedImages.length >= 1);
  assert.equal(rDiffImg.result.structuredContent._mcpImages, undefined);
});
