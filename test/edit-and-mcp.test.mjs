import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';

import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));

function runCli(cliArgs) {
  const res = spawnSync(process.execPath, [CLI, ...cliArgs], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    shell: false,
  });
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    json: (() => { try { return JSON.parse(res.stdout.trim().split('\n').pop()); } catch { return null; } })(),
  };
}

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
      }, 20000);
      this.pending.set(id, {
        resolve: (msg) => { clearTimeout(timer); resolve(msg); },
      });
      this.proc.stdin.write(payload);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  sendRaw(line) {
    this.proc.stdin.write(line);
  }

  async close() {
    this.proc.stdin.end();
    await new Promise((resolve) => {
      this.proc.once('exit', resolve);
      setTimeout(() => { try { this.proc.kill(); } catch {} resolve(); }, 1500);
    });
  }
}

test('W2.1: CLI brickkit edit add/set/move/remove with local error diff & snap', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-edit-'));
  try {
    const modelFile = path.join(tmpDir, 'm.brick.json');
    fs.writeFileSync(modelFile, JSON.stringify({
      format: 'brickbuild',
      version: '0.2',
      meta: { name: 'edit-demo', front: '+z' },
      steps: [{ n: 1, title: '底' }, { n: 2, title: '顶' }],
      parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
    }, null, 2));

    // 1) add by --on snap
    const rAdd = runCli(['edit', modelFile, 'add', '--id', 'p2', '--part', '3004', '--color', '14', '--on', 'p1', '--stud', '0', '--step', '2', '--in-place']);
    assert.equal(rAdd.status, 0, rAdd.stdout + rAdd.stderr);
    assert.equal(rAdd.json.ok, true);
    assert.equal(rAdd.json.after.parts, 2);
    assert.equal(rAdd.json.diff.addedErrors.length, 0);

    // 2) set status & color
    const rSet = runCli(['edit', modelFile, 'set', '--id', 'p2', '--status', 'uncertain', '--color', '1', '--in-place']);
    assert.equal(rSet.status, 0);
    assert.equal(rSet.json.afterPart.status, 'uncertain');
    assert.equal(rSet.json.afterPart.color, 1);

    // 3) add third stacked brick on p2, then remove p2 -> detects newly added floating error
    const rAdd3 = runCli(['edit', modelFile, 'add', '--id', 'p3', '--part', '3004', '--color', '4', '--at', '0,6,0', '--step', '2', '--in-place']);
    assert.equal(rAdd3.status, 0);
    assert.equal(rAdd3.json.after.errors, 0);

    const rRemoveDry = runCli(['edit', modelFile, 'remove', '--id', 'p2', '--dry-run']);
    assert.equal(rRemoveDry.status, 0);
    assert.ok(rRemoveDry.json.diff.addedErrors.some((e) => e.code === 'floating'), 'removing supporting brick must report local addedErrors floating');

    // 4) --reject-on-new-error blocks removing p2
    const rReject = runCli(['edit', modelFile, 'remove', '--id', 'p2', '--reject-on-new-error']);
    assert.equal(rReject.status, 1);
    assert.equal(rReject.json.committed, false);

    // 5) move p3 with --delta and check overlap rejection when moving into p1
    const rMoveBad = runCli(['edit', modelFile, 'move', '--id', 'p3', '--delta', '0,-6,0', '--reject-on-new-error']);
    assert.equal(rMoveBad.status, 1);
    assert.ok(rMoveBad.json.diff.addedErrors.some((e) => e.code === 'overlap'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('W2.2: brickkit mcp real stdio child process handshake, tools/resources & full modeling chain', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-mcp-'));
  const client = new McpStdioClient();
  try {
    // 1. Initialize handshake & ping
    const init = await client.request('initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'test-client', version: '1.0' } });
    assert.equal(init.result.serverInfo.name, 'brickkit-mcp');
    assert.ok(init.result.capabilities.tools);
    assert.ok(init.result.capabilities.resources);
    client.notify('notifications/initialized');

    const ping = await client.request('ping');
    assert.deepEqual(ping.result, {});

    // 2. List tools & verify full required tool coverage
    const tList = await client.request('tools/list');
    const names = new Set(tList.result.tools.map((t) => t.name));
    for (const reqTool of [
      'catalog_search', 'colors_list', 'studs_inspect', 'snap_compute', 'candidates_enumerate',
      'photo_plan', 'photo_init', 'check_photos', 'photo_slice', 'sample_color', 'identify_part', 'convert_diagnose',
      'scaffold_generate', 'model_edit', 'actions_apply', 'auto_step',
      'model_validate', 'observations_check', 'plan_check', 'diff_run', 'calibrate_pose', 'optimize_run',
      'export_bundle',
    ]) {
      assert.ok(names.has(reqTool), `missing MCP tool: ${reqTool}`);
    }

    // 3. List & read resources
    const rList = await client.request('resources/list');
    const uris = rList.result.resources.map((r) => r.uri);
    assert.ok(uris.includes('brickkit://docs/workflow'));
    assert.ok(uris.includes('brickkit://schemas/brickbuild'));
    assert.ok(uris.includes('brickkit://catalog/summary'));

    const rSum = await client.request('resources/read', { uri: 'brickkit://catalog/summary' });
    const sumJson = JSON.parse(rSum.result.contents[0].text);
    assert.ok(sumJson.curatedCount >= 180 && sumJson.mergedCount >= 4000);

    const rMissing = await client.request('resources/read', { uri: 'brickkit://does/not/exist' });
    assert.equal(rMissing.error.code, -32002);

    // 4. End-to-end modeling/edit/inspect/validate/diagnose/export chain over MCP
    const catRes = await client.request('tools/call', { name: 'catalog_search', arguments: { query: '2x4', limit: 10 } });
    assert.equal(catRes.result.structuredContent.ok, true);
    assert.ok(catRes.result.structuredContent.parts.some((p) => (p.part || p.partId) === '3001'));

    const modelPath = path.join(tmpDir, 'mcp-tower.brick.json');
    fs.writeFileSync(modelPath, JSON.stringify({
      format: 'brickbuild',
      version: '0.2',
      meta: { name: 'mcp-tower', front: '+z' },
      parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
    }, null, 2));

    const snapRes = await client.request('tools/call', {
      name: 'snap_compute',
      arguments: { modelPath, parentId: 'p1', studIndex: 0, part: '3004' },
    });
    assert.equal(snapRes.result.structuredContent.ok, true);
    assert.equal(snapRes.result.structuredContent.placement.at[1], 3);

    const editRes = await client.request('tools/call', {
      name: 'model_edit',
      arguments: { modelPath, outPath: modelPath, op: 'add', id: 'p2', part: '3004', color: 14, on: 'p1', stud: 0, step: 2, status: 'confirmed' },
    });
    assert.equal(editRes.result.structuredContent.ok, true);
    assert.equal(editRes.result.structuredContent.after.parts, 2);

    const valRes = await client.request('tools/call', {
      name: 'model_validate',
      arguments: { modelPath, seamAudit: true, motionAudit: true },
    });
    assert.equal(valRes.result.structuredContent.ok, true);
    assert.equal(valRes.result.structuredContent.errors.length, 0);

    const stepRes = await client.request('tools/call', {
      name: 'auto_step',
      arguments: { modelPath, outPath: modelPath },
    });
    assert.equal(stepRes.result.structuredContent.ok, true);

    // Create sample photo & run sample_color + identify_part + convert_diagnose
    const proj = projectModelBoxesOrtho(JSON.parse(fs.readFileSync(modelPath, 'utf8')), cat, { az: 0, el: 0, w: 120, h: 120 });
    const canvas = createCanvas(160, 160);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 160, 160);
    const imgData = ctx.createImageData(120, 120);
    for (let i = 0; i < 120 * 120; i++) {
      const a = proj.rgba[i * 4 + 3];
      imgData.data[i * 4] = a ? proj.rgba[i * 4] : 255;
      imgData.data[i * 4 + 1] = a ? proj.rgba[i * 4 + 1] : 255;
      imgData.data[i * 4 + 2] = a ? proj.rgba[i * 4 + 2] : 255;
      imgData.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(imgData, 20, 20);
    const photoDir = path.join(tmpDir, 'photos');
    fs.mkdirSync(photoDir, { recursive: true });
    const photoFile = path.join(photoDir, 'front.png');
    fs.writeFileSync(photoFile, canvas.toBuffer('image/png'));

    const initRes = await client.request('tools/call', {
      name: 'photo_init',
      arguments: { dir: photoDir, outPath: path.join(tmpDir, 'photos.json') },
    });
    assert.equal(initRes.result.structuredContent.ok, true);

    const diagRes = await client.request('tools/call', {
      name: 'convert_diagnose',
      arguments: { modelPath, photosPath: path.join(tmpDir, 'photos.json'), dir: photoDir, noRender: true },
    });
    assert.equal(diagRes.result.structuredContent.ok, true);

    const expRes = await client.request('tools/call', {
      name: 'export_bundle',
      arguments: { modelPath, format: 'ldraw', outPath: path.join(tmpDir, 'out.ldr') },
    });
    assert.equal(expRes.result.structuredContent.ok, true);
    assert.ok(fs.existsSync(path.join(tmpDir, 'out.ldr')));

    // 5. Invalid params & unknown method & malformed JSON -> standard JSON-RPC errors
    const badSchema = await client.request('tools/call', { name: 'snap_compute', arguments: { parentId: 123 } });
    assert.equal(badSchema.error.code, -32602);

    const badTool = await client.request('tools/call', { name: 'nonexistent_tool', arguments: {} });
    assert.equal(badTool.error.code, -32602);

    const badMethod = await client.request('unknown/method');
    assert.equal(badMethod.error.code, -32601);

    const parseErrPromise = new Promise((resolve) => {
      const onData = (chunk) => {
        const text = chunk.toString('utf8');
        if (text.includes('-32700')) {
          client.proc.stdout.off('data', onData);
          resolve(JSON.parse(text.trim().split('\n').pop()));
        }
      };
      client.proc.stdout.on('data', onData);
    });
    client.sendRaw('{not valid json}\n');
    const parseErr = await parseErrPromise;
    assert.equal(parseErr.error.code, -32700);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
