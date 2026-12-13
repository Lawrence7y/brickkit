import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

import { createMcpServer } from '../src/mcp/server.js';
import { listMcpPrompts, getMcpPrompt } from '../src/mcp/prompts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const PLAYBOOK_PATH = path.join(ROOT, 'docs/VLM-RECONSTRUCTION-PLAYBOOK.md');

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

  request(method, params = {}, timeoutMs = 20000) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout for ${method} (stderr: ${this.stderr})`));
      }, timeoutMs);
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

test('Playbook Section II covers 100% of registered MCP tools with zero misspelled/invented names', () => {
  const srv = createMcpServer({ rootDir: ROOT });
  const registeredNames = new Set(srv.tools.map((t) => t.name));
  assert.equal(registeredNames.size, 40);
  assert.ok(registeredNames.has('photo_choices'), 'missing MCP tool: photo_choices');

  const md = fs.readFileSync(PLAYBOOK_PATH, 'utf8');
  const sec2Start = md.indexOf('## 二、');
  const sec3Start = md.indexOf('## 三、');
  assert.ok(sec2Start >= 0 && sec3Start > sec2Start, 'missing Section II/III headings in playbook');
  const sec2 = md.slice(sec2Start, sec3Start);

  // Every registered MCP tool must appear in the quick-reference tables
  for (const name of registeredNames) {
    assert.ok(sec2.includes(`\`${name}\``), `Playbook Section II is missing registered tool: ${name}`);
  }

  // Every tool row (`| \`<tool_name>\` |`) in Section II must exist in server.tools
  const listedTools = new Set();
  for (const match of sec2.matchAll(/^\|\s*`([a-z][a-z0-9_]+)`\s*\|/gm)) {
    const name = match[1];
    assert.ok(registeredNames.has(name), `Playbook Section II lists unknown tool: ${name}`);
    listedTools.add(name);
  }
  assert.equal(listedTools.size, registeredNames.size, 'listed table tools count must equal registered tools count');
});

test('src/mcp/prompts.js lists and renders all 4 parameterized workflow prompts and validates args', () => {
  const prompts = listMcpPrompts();
  assert.deepEqual(
    prompts.map((p) => p.name),
    ['reconstruct-from-photos', 'refine-model-regions', 'verify-and-rig-mechanisms', 'pick-part-visually'],
  );
  for (const p of prompts) {
    assert.equal(typeof p.description, 'string');
    assert.ok(p.description.length > 10);
    assert.ok(Array.isArray(p.arguments) && p.arguments.length >= 2);
  }

  const p1 = getMcpPrompt('reconstruct-from-photos', {
    photosDir: 'photos/car',
    modelName: 'sports-car',
    backgroundMode: 'mat',
    colorAvailabilityPath: 'catalog/avail.csv',
  });
  assert.equal(p1.messages[0].role, 'user');
  assert.ok(p1.messages[0].content.text.includes('photos/car'));
  assert.ok(p1.messages[0].content.text.includes('sports-car'));
  assert.ok(p1.messages[0].content.text.includes('calibration_mat_detect'));
  assert.ok(p1.messages[0].content.text.includes('catalog/avail.csv'));

  const p2 = getMcpPrompt('refine-model-regions', {
    modelPath: 'examples/cottage.brick.json',
    photosPath: 'examples/cottage.photos.json',
    photosDir: 'examples/photos',
    focusArea: '前墙门框高度差',
  });
  assert.ok(p2.messages[0].content.text.includes('region_diagnose'));
  assert.ok(p2.messages[0].content.text.includes('前墙门框高度差'));

  const p3 = getMcpPrompt('verify-and-rig-mechanisms', {
    modelPath: 'examples/cottage.brick.json',
    module: 'door',
    outPath: 'out/cottage-mech.brick.json',
  });
  assert.ok(p3.messages[0].content.text.includes('mechanism_discover'));
  assert.ok(p3.messages[0].content.text.includes('out/cottage-mech.brick.json'));

  const p4 = getMcpPrompt('pick-part-visually', {
    photoPath: 'crops/clip.png',
    query: '1x2 clip',
    colorFilter: 'not-an-int',
  });
  assert.ok(p4.messages[0].content.text.includes('crops/clip.png'));
  assert.ok(!p4.messages[0].content.text.includes('NaN'));

  assert.throws(
    () => getMcpPrompt('nonexistent-prompt', {}),
    (err) => err.code === -32602,
  );
  assert.throws(
    () => getMcpPrompt('reconstruct-from-photos', { photosDir: 'photos/car' }),
    (err) => err.code === -32602 && /modelName/.test(err.message),
  );
});

test('MCP stdio E2E exposes vlm-playbook resource and 4 prompts cleanly', async () => {
  const client = new McpStdioClient();
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'playbook-e2e', version: '1.0' },
    });
    assert.ok(init.result.capabilities.prompts);
    assert.ok(init.result.capabilities.resources);
    client.notify('notifications/initialized');

    const rList = await client.request('resources/list');
    const uris = rList.result.resources.map((r) => r.uri);
    assert.ok(uris.includes('brickkit://docs/vlm-playbook'));
    assert.ok(uris.includes('brickkit://docs/workflow'));

    const rPlaybook = await client.request('resources/read', { uri: 'brickkit://docs/vlm-playbook' });
    assert.equal(rPlaybook.result.contents[0].mimeType, 'text/markdown');
    assert.ok(rPlaybook.result.contents[0].text.includes('VLM 大脑 × BrickKit'));

    const pList = await client.request('prompts/list');
    assert.equal(pList.result.prompts.length, 4);
    assert.deepEqual(
      pList.result.prompts.map((p) => p.name),
      ['reconstruct-from-photos', 'refine-model-regions', 'verify-and-rig-mechanisms', 'pick-part-visually'],
    );

    const pGet = await client.request('prompts/get', {
      name: 'reconstruct-from-photos',
      arguments: {
        photosDir: 'C:/photos/lego_model',
        modelName: 'custom-mecha',
        backgroundMode: 'chroma-baseplate',
      },
    });
    const text = pGet.result.messages[0].content.text;
    assert.ok(text.includes('C:/photos/lego_model'));
    assert.ok(text.includes('custom-mecha'));
    assert.ok(text.includes('chroma-baseplate'));

    const errMissing = await client.request('prompts/get', {
      name: 'reconstruct-from-photos',
      arguments: { photosDir: 'C:/photos/lego_model' },
    });
    assert.equal(errMissing.error.code, -32602);

    const errUnknown = await client.request('prompts/get', {
      name: 'does-not-exist',
      arguments: {},
    });
    assert.equal(errUnknown.error.code, -32602);
  } finally {
    await client.close();
  }
});
