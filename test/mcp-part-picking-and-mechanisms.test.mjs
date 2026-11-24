import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';

import { validate, mergeCatalogParts, snapPart } from '../src/core/core.js';
import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';
import { renderCatalogContactSheet, renderMechanismPreview } from '../src/core/mcp-visual.js';
import { manageModule, discoverMechanisms, manageMechanism } from '../src/core/module-mech-edit.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function loadMergedCat() {
  const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
  const extPath = path.join(ROOT, 'catalog/parts-ldraw.json');
  const ext = fs.existsSync(extPath) ? JSON.parse(fs.readFileSync(extPath, 'utf8')).parts : {};
  const colors = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors;
  return { parts: mergeCatalogParts(ext, curated), curated, ext, colors };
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

  request(method, params = {}, timeoutMs = 45000) {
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

test('renderCatalogContactSheet generates dual-view labeled PNGs in CPU and Chromium modes', async () => {
  const cat = loadMergedCat();
  const sampleParts = ['3001', '3023', '48336', '60470', '99780', '41769'];

  const cpuSheet = await renderCatalogContactSheet(sampleParts, cat, {
    color: 71,
    limit: 6,
    dualView: true,
    tileSize: 128,
    noBrowser: true,
  });
  assert.equal(cpuSheet.ok, true);
  assert.equal(cpuSheet.method, 'cpu-approx');
  assert.equal(cpuSheet.count, 6);
  assert.equal(cpuSheet.dualView, true);
  assert.ok(Buffer.isBuffer(cpuSheet.pngBuffer));
  assert.ok(cpuSheet.pngBuffer.subarray(0, 8).equals(PNG_MAGIC));
  assert.ok(cpuSheet.width > 400 && cpuSheet.height > 300);

  const byId = new Map(cpuSheet.parts.map((p) => [p.part, p]));
  assert.ok(byId.get('48336').badges.includes('bar'));
  assert.ok(byId.get('60470').badges.includes('clip'));
  assert.ok(byId.get('99780').badges.includes('SNOT'));

  // Chromium single-session LDraw contact sheet (gracefully tolerates headless unavailability if any)
  const realSheet = await renderCatalogContactSheet(['3001', '48336'], cat, {
    color: 4,
    limit: 2,
    dualView: true,
    tileSize: 128,
    noBrowser: false,
  });
  assert.equal(realSheet.ok, true);
  assert.equal(realSheet.count, 2);
  assert.ok(realSheet.pngBuffer.subarray(0, 8).equals(PNG_MAGIC));
  assert.ok(['ldraw-chromium', 'param-chromium', 'cpu-approx'].includes(realSheet.method));
});

test('module_manage creates subassembly with autoAttachStep, enforces schema keys, and supports assign/remove', () => {
  const cat = loadMergedCat();
  const b1 = { id: 'b1', part: '3001', color: 71, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const snapTop = snapPart(b1, cat.parts['3001'], 0, { part: '3001', rot: 0 }, cat.parts['3001'], 0);
  const b2 = { id: 'b2', part: '3001', color: 4, at: snapTop.at, rot: snapTop.rot, up: snapTop.up, step: 2 };
  const snapTop2 = snapPart(b2, cat.parts['3001'], 0, { part: '3004', rot: 0 }, cat.parts['3004'], 0);
  const b3 = { id: 'b3', part: '3004', color: 14, at: snapTop2.at, rot: snapTop2.rot, up: snapTop2.up, step: 2 };

  const baseModel = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'mod-test', front: '+z' },
    steps: [{ n: 1, title: '底砖' }, { n: 2, title: '顶部子组件' }],
    parts: [b1, b2, b3],
  };

  // Upsert subassembly module with name/label + partIds + autoAttachStep
  const res = manageModule(baseModel, cat, {
    op: 'upsert',
    id: 'cap',
    name: '红色顶盖',
    subassembly: true,
    explode: [0, 12, 0],
    partIds: ['b2', 'b3'],
    autoAttachStep: true,
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.after.errors, 0);
  const mod = res.model.modules.find((m) => m.id === 'cap');
  assert.ok(mod);
  assert.equal(mod.label, '红色顶盖');
  assert.equal('name' in mod, false, 'modules[] must strictly follow schema and use label instead of name');
  assert.equal(mod.subassembly, true);
  assert.deepEqual(mod.explode, [0, 12, 0]);
  const attachStep = res.model.steps.find((s) => s.attach === 'cap');
  assert.ok(attachStep && attachStep.n === 3);

  const v = validate(res.model, cat, { seamAudit: true, motionAudit: true });
  assert.equal(v.ok, true, JSON.stringify(v.errors));

  // Remove module cleans part.module and attach step
  const rem = manageModule(res.model, cat, { op: 'remove', id: 'cap' });
  assert.equal(rem.ok, true);
  assert.equal(rem.model.modules.length, 0);
  assert.equal(rem.model.parts.some((p) => p.module === 'cap'), false);
  assert.equal(rem.model.steps.some((s) => s.attach === 'cap'), false);
});

test('discoverMechanisms and manageMechanism handle cottage door/roof, locked parts, and connector hinges', async () => {
  const cat = loadMergedCat();
  const cottageRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/cottage.brick.json'), 'utf8'));
  const cottageNoMech = { ...cottageRaw, mechanisms: [] };

  // 1) Cottage door discovery (catalog hinge)
  const doorDisc = discoverMechanisms(cottageNoMech, cat, { module: 'door', id: 'door' });
  assert.equal(doorDisc.ok, true);
  assert.equal(doorDisc.rigidLocks.length, 0);
  assert.ok(doorDisc.hingeAxes.length >= 1);
  const doorAxis = doorDisc.hingeAxes[0];
  assert.equal(doorAxis.source, 'catalog');
  assert.deepEqual(doorAxis.axis, [0, 1, 0]);
  assert.ok(Math.hypot(doorAxis.pivot[0] - 2.4, doorAxis.pivot[1] - 1, doorAxis.pivot[2] - 5.25) < 0.05);
  assert.ok(doorAxis.maxPosDeg >= 90, `expected door to open >=90 deg, got ${doorAxis.maxPosDeg}`);

  // 2) Cottage roof discovery (removable liftUp)
  const roofDisc = discoverMechanisms(cottageNoMech, cat, { module: 'roof' });
  assert.equal(roofDisc.ok, true);
  assert.equal(roofDisc.removableClearance.liftUp.clear, true);

  // 3) Model-wide scan finds door with hingeAxes first
  const scanDisc = discoverMechanisms(cottageNoMech, cat, {});
  assert.equal(scanDisc.ok, true);
  assert.equal(scanDisc.mode, 'scan');
  assert.ok(scanDisc.candidates[0].hingeAxes.length > 0);
  assert.equal(scanDisc.candidates[0].module, 'door');

  // 4) manageMechanism autoAxis upsert + preview rendering
  const mechUp = manageMechanism(cottageNoMech, cat, {
    op: 'upsert',
    id: 'door',
    label: '前门',
    type: 'hinge',
    module: 'door',
    autoAxis: true,
    rejectOnNewError: true,
  });
  assert.equal(mechUp.ok, true, mechUp.error);
  assert.equal(mechUp.committed, true);
  assert.equal(mechUp.mechanismIssues.filter((i) => i.severity === 'error').length, 0);

  const preview = await renderMechanismPreview(mechUp.model, cat, mechUp.mechanism, {
    width: 192,
    noBrowser: true,
  });
  assert.equal(preview.ok, true);
  assert.ok(preview.pngBuffer.subarray(0, 8).equals(PNG_MAGIC));
  assert.ok(preview.openVal >= 90);

  // 5) Real bar<->clip connector hinge discovery + clearance blocker detection
  const connectorModel = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'bar-clip-rig', front: '+z' },
    steps: [{ n: 1 }, { n: 2 }],
    modules: [{ id: 'base', label: '底座' }, { id: 'flap', label: '翻板' }],
    parts: [
      { id: 'p1', part: '48336', color: 71, at: [0, 0, 0], rot: 0, up: '+y', step: 1, module: 'base' },
      { id: 'p2', part: '63868', color: 4, at: [0.5, -5.25, 1.1], rot: 180, up: '+z', snot: 0, step: 2, module: 'flap' },
      // Blocking brick behind the clip/bar prevents full +180 rotation
      { id: 'blk', part: '3001', color: 1, at: [0, 3, -1], rot: 0, up: '+y', step: 1, module: 'base' },
    ],
  };
  const connDisc = discoverMechanisms(connectorModel, cat, { module: 'flap', range: [-150, 150] });
  assert.equal(connDisc.ok, true);
  assert.equal(connDisc.rigidLocks.length, 0);
  assert.ok(connDisc.hingeAxes.length >= 1);
  const connAxis = connDisc.hingeAxes[0];
  assert.equal(connAxis.source, 'connector');
  assert.ok(connAxis.connectors.some((c) => c.kinds === 'bar↔clip'));
  assert.deepEqual(connAxis.axis, [1, 0, 0]);
  assert.equal(connAxis.requestedRangeCheck.clear, false);
  assert.ok(connAxis.blockers.length >= 1);

  // Test excessive range via manageMechanism op:'test' without mutating
  const testFail = manageMechanism(connectorModel, cat, {
    op: 'test',
    id: 'flap',
    type: 'hinge',
    module: 'flap',
    autoAxis: true,
    range: [-150, 150],
  });
  assert.equal(testFail.ok, false);
  assert.equal(testFail.committed, false);
  assert.ok(testFail.mechanismIssues.some((i) => i.code === 'mech-clearance'));

  // 6) Locked stud-on-stud part detection
  const b1 = { id: 'b1', part: '3001', color: 71, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const b2 = { id: 'b2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 };
  const lockedDisc = discoverMechanisms({
    format: 'brickbuild',
    version: '0.2',
    parts: [b1, b2],
  }, cat, { partIds: ['b2'] });
  assert.equal(lockedDisc.ok, true);
  assert.ok(lockedDisc.rigidLocks.some((l) => l.moving === 'b2' && l.fixed === 'b1'));
});

test('MCP stdio E2E: visual contact sheets, color_availability_check, module_manage, mechanism_discover, mechanism_manage', async () => {
  const cat = loadMergedCat();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-phase3-mcp-'));
  const client = new McpStdioClient();
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'phase3-test', version: '1.0' },
    });
    assert.equal(init.result.serverInfo.name, 'brickkit-mcp');
    client.notify('notifications/initialized');

    const tList = await client.request('tools/list');
    const names = new Set(tList.result.tools.map((t) => t.name));
    for (const toolName of ['color_availability_check', 'module_manage', 'mechanism_discover', 'mechanism_manage']) {
      assert.ok(names.has(toolName), `missing MCP tool: ${toolName}`);
    }

    // Prepare offline color availability JSON & Rebrickable CSV fixture
    const availJsonPath = path.join(tmpDir, 'avail.json');
    fs.writeFileSync(availJsonPath, JSON.stringify({
      3001: [4, 14, 15, 71],
      3004: [4, 71],
      48336: [0, 71],
      60470: [0, 71],
    }, null, 2));

    // 1) catalog_search default stays text-only (backward compatible)
    const searchPlain = await client.request('tools/call', {
      name: 'catalog_search',
      arguments: { query: 'brick', limit: 4 },
    });
    assert.equal(searchPlain.result.content.length, 1);
    assert.equal(searchPlain.result.content[0].type, 'text');

    // 2) catalog_search with includeImage:true + colorAvailabilityPath + colorFilter
    const searchImg = await client.request('tools/call', {
      name: 'catalog_search',
      arguments: {
        query: '3001',
        includeImage: true,
        previewLimit: 4,
        noBrowser: true,
        colorAvailabilityPath: availJsonPath,
        colorFilter: 71,
      },
    });
    assert.equal(searchImg.result.structuredContent.ok, true);
    assert.equal(searchImg.result.structuredContent._mcpImages, undefined);
    assert.equal(searchImg.result.content.length, 2);
    assert.equal(searchImg.result.content[1].type, 'image');
    assert.equal(searchImg.result.content[1].mimeType, 'image/png');
    const decodedSheet = Buffer.from(searchImg.result.content[1].data, 'base64');
    assert.ok(decodedSheet.subarray(0, 8).equals(PNG_MAGIC));
    const p3001 = searchImg.result.structuredContent.parts.find((p) => p.part === '3001');
    assert.equal(p3001.colorAvailable, true);
    assert.equal(p3001.availableColorsCount, 4);

    // 3) identify_part with includeImage:true + colorAvailabilityPath
    const proj = projectModelBoxesOrtho({
      format: 'brickbuild',
      version: '0.2',
      parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
    }, cat, { az: 0, el: 0, w: 120, h: 120 });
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
    const partImgPath = path.join(tmpDir, 'part3001.png');
    fs.writeFileSync(partImgPath, canvas.toBuffer('image/png'));

    const idRes = await client.request('tools/call', {
      name: 'identify_part',
      arguments: {
        imagePath: partImgPath,
        topK: 4,
        includeImage: true,
        noBrowser: true,
        colorAvailabilityPath: availJsonPath,
        previewColor: 4,
      },
    });
    assert.equal(idRes.result.structuredContent.ok, true);
    assert.equal(idRes.result.structuredContent._mcpImages, undefined);
    assert.equal(idRes.result.content.length, 2);
    assert.equal(idRes.result.content[1].type, 'image');
    assert.ok(Buffer.from(idRes.result.content[1].data, 'base64').subarray(0, 8).equals(PNG_MAGIC));
    assert.ok(idRes.result.structuredContent.topMatches.some((m) => m.availableColorsCount !== undefined));

    // 4) color_availability_check (single-part lookup + model audit)
    const partOk = await client.request('tools/call', {
      name: 'color_availability_check',
      arguments: { availabilityPath: availJsonPath, part: '3004b', color: 71 },
    });
    assert.equal(partOk.result.structuredContent.ok, true);
    assert.equal(partOk.result.structuredContent.normalizedPart, '3004');
    assert.equal(partOk.result.structuredContent.available, true);

    const partBad = await client.request('tools/call', {
      name: 'color_availability_check',
      arguments: { availabilityPath: availJsonPath, part: '3004', color: 14 },
    });
    assert.equal(partBad.result.structuredContent.available, false);
    assert.ok(partBad.result.structuredContent.suggestedColors.length >= 1);

    const partUnk = await client.request('tools/call', {
      name: 'color_availability_check',
      arguments: { availabilityPath: availJsonPath, part: '99780', color: 71 },
    });
    assert.equal(partUnk.result.structuredContent.inIndex, false);
    assert.equal(partUnk.result.structuredContent.available, null);

    const modelAuditBad = await client.request('tools/call', {
      name: 'color_availability_check',
      arguments: {
        availabilityPath: availJsonPath,
        model: {
          format: 'brickbuild',
          version: '0.2',
          parts: [{ id: 'p1', part: '3004', color: 14, at: [0, 0, 0], step: 1 }],
        },
      },
    });
    assert.equal(modelAuditBad.result.structuredContent.ok, false);
    assert.equal(modelAuditBad.result.structuredContent.unavailable.length, 1);

    // 5) module_manage + mechanism_discover + mechanism_manage on cloned cottage file
    const cottageRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/cottage.brick.json'), 'utf8'));
    const cottageTemp = path.join(tmpDir, 'cottage-test.brick.json');
    fs.writeFileSync(cottageTemp, JSON.stringify({ ...cottageRaw, mechanisms: [] }, null, 2));

    const modRes = await client.request('tools/call', {
      name: 'module_manage',
      arguments: {
        modelPath: cottageTemp,
        outPath: cottageTemp,
        op: 'upsert',
        id: 'front_door_mod',
        label: '前门模块',
        partIds: ['p062'],
      },
    });
    assert.equal(modRes.result.structuredContent.ok, true);

    const discRes = await client.request('tools/call', {
      name: 'mechanism_discover',
      arguments: { modelPath: cottageTemp, module: 'front_door_mod', id: 'door' },
    });
    assert.equal(discRes.result.structuredContent.ok, true);
    assert.ok(discRes.result.structuredContent.hingeAxes[0].maxPosDeg >= 90);

    const mechRes = await client.request('tools/call', {
      name: 'mechanism_manage',
      arguments: {
        modelPath: cottageTemp,
        outPath: cottageTemp,
        op: 'upsert',
        id: 'door',
        label: '前门',
        type: 'hinge',
        module: 'front_door_mod',
        autoAxis: true,
        rejectOnNewError: true,
        includeImage: true,
        noBrowser: true,
        width: 192,
      },
    });
    assert.equal(mechRes.result.structuredContent.ok, true);
    assert.equal(mechRes.result.structuredContent.committed, true);
    assert.equal(mechRes.result.content.length, 2);
    assert.equal(mechRes.result.content[1].type, 'image');
    assert.ok(Buffer.from(mechRes.result.content[1].data, 'base64').subarray(0, 8).equals(PNG_MAGIC));

    const testBadMech = await client.request('tools/call', {
      name: 'mechanism_manage',
      arguments: {
        modelPath: cottageTemp,
        op: 'test',
        id: 'bad_hinge',
        type: 'hinge',
        parts: ['p002'],
        pivot: [999, 1, 999],
        axis: [0, 1, 0],
        range: [0, 90],
      },
    });
    assert.equal(testBadMech.result.structuredContent.ok, false);
    assert.equal(testBadMech.result.structuredContent.committed, false);
    assert.ok(testBadMech.result.structuredContent.mechanismIssues.some((i) => i.code === 'mech-axis'));
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
