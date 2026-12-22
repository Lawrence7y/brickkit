// Phase 56B —— 31099 简化飞机可拼装顺序修复的回归测试。
//
// 覆盖：
//   ① 提交样例在 --assembly-audit --motion-audit --seam-audit 全开时 errors=0 / warnings=0；
//   ② axle+nose 同一步预组装，且用户可见步骤明确「先插轴、再将机头整体扣到脊梁」；
//      组合件压入路径用「从完全脱离高度到原位」的连续竖直扫掠包围盒验证，含挡块负例；
//   ③ panel 先于 tail（panel=6、tail=7），反序复现 insertion-blocked 的负例；
//   ④ 步骤编号连续（1..N，无跳号），且每个 steps[] 都被 parts[].step 用到；
//   ⑤ 零件/配色/几何/来源说明未被改动（冻结 SHA-256 摘要）；
//   ⑥ 生成产物一致性：用 -o 在独立临时目录生成对比并清理，绝不改写 examples。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validate, partBoxes, boxesCollide } from '../src/core/core.js';
import { mergeCatalogParts, loadCatalogOverrides } from '../src/core/catalog/merge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL_REL = 'examples/31099-propeller-plane.brick.json';
const GEN_REL = 'scripts/gen-31099-propeller-plane.mjs';
const MODEL_PATH = path.join(ROOT, MODEL_REL);
const GEN_PATH = path.join(ROOT, GEN_REL);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const catalog = {
  parts: mergeCatalogParts(
    readJson('catalog/parts-ldraw.json').parts,
    readJson('catalog/parts.json').parts,
    loadCatalogOverrides(path.join(ROOT, 'catalog/overrides.json')),
  ),
  colors: readJson('catalog/colors.json').colors,
};

/** 冻结摘要：排除装配顺序字段（step/steps），只覆盖零件、配色、几何与来源说明。 */
const FROZEN_GEOMETRY_SHA256 = '6c8bc94156db20030cdfd1791e8f161157b37b3caaf27707f841aa758fcb87c5';
const geometryDigest = (m) => {
  const frozen = {
    format: m.format,
    version: m.version,
    meta: m.meta,
    parts: m.parts.map(({ step, ...p }) => p),
  };
  return crypto.createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
};

const audit = (m) => validate(m, catalog, { assemblyAudit: true, motionAudit: true, seamAudit: true });

test('31099 plane: all audits clean (assembly/motion/seam), errors and warnings both zero', () => {
  const res = audit(readJson(MODEL_REL));
  assert.deepEqual(res.errors, [], JSON.stringify(res.errors));
  assert.deepEqual(res.warnings, [], JSON.stringify(res.warnings));
  assert.equal(res.ok, true);
  // 只允许格式升级提示这类 info，不得出现任何装配/结构告警。
  for (const code of ['insertion-blocked', 'step-order', 'step-cantilever']) {
    assert.equal(res.warnings.some((w) => w.code === code), false, `不应有 ${code} 告警`);
  }
});

test('31099 plane: panel precedes tail; reverse order reproduces insertion-blocked', () => {
  const m = readJson(MODEL_REL);
  const byId = new Map(m.parts.map((p) => [p.id, p]));
  const panelStep = byId.get('panel').step;
  const tailStep = byId.get('tail').step;
  // 明确先后：panel 必须在 tail 之前；二者并未彼此扣合，不能靠同一步掩盖阻塞。
  assert.ok(panelStep < tailStep, `panel(${panelStep}) 必须先于 tail(${tailStep})`);
  assert.equal(panelStep, 6);
  assert.equal(tailStep, 7);

  // 反序负例：仅交换 panel/tail 的 step，复现「从上方压入会撞 tail」的 insertion-blocked。
  const reversed = structuredClone(m);
  for (const p of reversed.parts) {
    if (p.id === 'panel') p.step = tailStep;
    else if (p.id === 'tail') p.step = panelStep;
  }
  const res = audit(reversed);
  const blocked = res.warnings.filter((w) => w.code === 'insertion-blocked');
  assert.equal(blocked.length, 1, JSON.stringify(res.warnings));
  assert.equal(blocked[0].step, tailStep);
  assert.ok(blocked[0].parts.includes('panel') && blocked[0].parts.includes('tail'));
  assert.match(blocked[0].msg, /先装 panel，再装 tail/);
});

test('31099 plane: axle+nose share a step with explicit user-visible intra-step order', () => {
  const m = readJson(MODEL_REL);
  const byId = new Map(m.parts.map((p) => [p.id, p]));
  assert.equal(byId.get('axle').step, byId.get('nose').step, 'axle 与 nose 同一步预组装');
  const s4 = m.steps.find((s) => s.n === byId.get('nose').step);
  assert.match(s4.title, /先插轴/, '图纸步骤须明确先插轴');
  assert.match(s4.title, /机头整体扣到脊梁/, '图纸步骤须明确再将机头整体扣到脊梁');
});

test('31099 plane: nose+axle subassembly continuous vertical sweep onto spine is unobstructed', () => {
  const m = readJson(MODEL_REL);
  const byId = new Map(m.parts.map((p) => [p.id, p]));
  const step = byId.get('nose').step;
  const boxesOf = (p) => partBoxes(p, catalog.parts[p.part]);

  // 确认 partBoxes 的坐标字段与单位：{x0,x1,y0,y1,z0,z1} 均为有限数且起止有序；
  // x/z 单位为格(stud)、y 单位为片(plate) —— 3832 是 2×10 板，故 x 跨 2、z 跨 10、y 跨 1 片。
  const assertBoxes = (boxes, tag) => {
    assert.ok(boxes.length > 0, `${tag} 无实体盒`);
    for (const b of boxes) {
      for (const k of ['x0', 'x1', 'y0', 'y1', 'z0', 'z1']) {
        assert.ok(Number.isFinite(b[k]), `${tag} box.${k} 非有限数`);
      }
      assert.ok(b.x0 <= b.x1 && b.y0 <= b.y1 && b.z0 <= b.z1, `${tag} box 起止顺序错误`);
    }
  };
  const spineBoxes = boxesOf(byId.get('spine'));
  assertBoxes(spineBoxes, 'spine');
  assert.equal(spineBoxes[0].x1 - spineBoxes[0].x0, 2, 'x 单位应为格：3832 宽 2 格');
  assert.equal(spineBoxes[0].z1 - spineBoxes[0].z0, 10, 'z 单位应为格：3832 长 10 格');
  assert.equal(spineBoxes[0].y1 - spineBoxes[0].y0, 1, 'y 单位应为片：3832 高 1 片');

  // 组合件 nose+axle 作为刚体整体压入；求出其最低点与所有已装件的最高点（单位：片）。
  const subBoxes = [...boxesOf(byId.get('nose')), ...boxesOf(byId.get('axle'))];
  assertBoxes(subBoxes, 'nose+axle');
  const installed = m.parts.filter((p) => p.step < step);
  assert.ok(installed.length > 0, '应已有先装件（spine/wing/body）');
  const installedBoxes = installed.flatMap(boxesOf);
  const maxTop = Math.max(...installedBoxes.map((b) => b.y1));
  const subBottom = Math.min(...subBoxes.map((b) => b.y0));
  // 完全脱离高度：组合件最低点高于所有已装件最高点，再留 1 片余量。
  const startOffset = maxTop - subBottom + 1;

  // 连续竖直扫掠（从 startOffset 单调下降到 0）：单轴平移下，扫掠体的精确包围盒 =
  // 每个盒保留原位 y0、y1 取原位 y1+startOffset，x/z 不变。逐已装件做 boxesCollide。
  const swept = subBoxes.map((b) => ({ ...b, y1: b.y1 + startOffset }));
  for (const q of installed) {
    assert.equal(boxesCollide(swept, boxesOf(q)), null, `压入扫掠路径被先装件 ${q.id} 阻挡`);
  }

  // 负例：在 nose 最终的顶面之上、但仍落在扫掠区内的位置放一块挡块，必须被检出碰撞，
  // 证明该扫掠检查确实能拦住路径中的障碍物（而不是恒真）。
  const noseTop = Math.max(...boxesOf(byId.get('nose')).map((b) => b.y1));
  const blocker = { x0: 0, x1: 2, y0: noseTop + 0.5, y1: noseTop + 1.5, z0: 0, z1: 1 };
  assert.ok(noseTop + 0.5 < Math.max(...swept.map((b) => b.y1)), '挡块须落在扫掠区内');
  assert.ok(boxesCollide(swept, [blocker]), '挡块负例应被扫掠检测为碰撞');

  // 且该步无 insertion-blocked 告警。
  assert.equal(audit(m).warnings.some((w) => w.code === 'insertion-blocked' && w.step === step), false);
});

test('31099 plane: step numbers are continuous and match the declared steps', () => {
  const m = readJson(MODEL_REL);
  const used = [...new Set(m.parts.map((p) => p.step))].sort((a, b) => a - b);
  assert.deepEqual(used, Array.from({ length: used.length }, (_, i) => i + 1), '步骤不得跳号');
  assert.deepEqual(m.steps.map((s) => s.n), used, 'steps[] 必须与 parts[].step 一一对应');
  for (const p of m.parts) assert.ok(Number.isInteger(p.step) && p.step >= 1, `${p.id} step 非法`);
});

test('31099 plane: parts, colors, geometry and provenance notes are unchanged', () => {
  const m = readJson(MODEL_REL);
  assert.equal(geometryDigest(m), FROZEN_GEOMETRY_SHA256);
  assert.equal(m.parts.length, 19);
  // 来源说明必须保留（官方说明书 URL 与「非逐件复刻」声明）。
  assert.match(m.meta.sourceUrl, /lego\.com\/.*31099/);
  assert.match(m.meta.description, /不是逐页复刻|非逐件复刻/);
  assert.match(m.meta.scope, /非逐件复刻|非逐页复刻/);
  // 该模型没有配套照片，不得声称有照片证据。
  assert.equal(m.meta.photos, undefined);
  assert.equal(m.meta.photosJson, undefined);
});

test('31099 plane: generator -o writes to temp dir, matches committed example, examples untouched', () => {
  const committed = fs.readFileSync(MODEL_PATH, 'utf8');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase56-plane-'));
  try {
    const out = path.join(tmp, 'nested', 'gen.brick.json');
    const r = spawnSync(process.execPath, [GEN_PATH, '-o', out], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /validate ok: true errors: 0 warnings: 0/);
    const generated = fs.readFileSync(out, 'utf8');
    assert.equal(generated, committed, '生成器输出与提交样例不一致');
    // 关键：绝不改写 examples/。
    assert.equal(fs.readFileSync(MODEL_PATH, 'utf8'), committed, 'examples 被改写');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert.equal(fs.existsSync(tmp), false, '临时目录未清理');
});
