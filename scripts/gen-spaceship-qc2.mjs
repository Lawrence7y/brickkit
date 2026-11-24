import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuilder } from '../src/core/builder.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = JSON.parse(fs.readFileSync(path.join(root, 'catalog/parts.json'), 'utf8'));
const b = createBuilder({ catalog, meta: { name: 'yellow-gray-spaceship', front: '+z' } });

const EV = { front: ['front_0'], right: ['right_90'], left: ['left_270'], back: ['back_180'], top: ['top_88'], bottom: ['bottom_88'] };
const fails = [];
function tryAdd(part, color, opts) {
  const r = b.tryAdd(part, color, opts);
  if (!r.ok) fails.push({ part, at: opts.at, on: opts.on, up: opts.up, rot: opts.rot, error: r.error, msg: (r.message || '').slice(0, 140) });
  return r.ok ? r.part : null;
}
const dirStud = (id, dir) => {
  const hit = b.getFreeStuds(id).find(s => s.dir === dir);
  return hit ? hit.index : null;
};
function addSnot(color, at, dir, step, module, ev) {
  for (const rot of [0, 90, 180, 270]) {
    const p = tryAdd('11211', color, { at, rot, step, module, status: 'inferred', evidence: ev });
    if (p && dirStud(p?.id, dir) !== null) return p;
    if (p) b.remove(p.id);
  }
  return null;
}
const candPick = (part, on, pred, extra = {}) => {
  const cand = b.findCandidates(part, { on, ...extra });
  return (cand || []).find(c => c.at && pred(c.at)) || null;
};
const studNear = (id, x, z) => {
  const hit = b.getFreeStuds(id).find(s => Math.abs(s.pos[0] - x) < 0.6 && Math.abs(s.pos[2] - z) < 0.6);
  return hit ? hit.index : null;
};

// ---- step 1: belly ----
const h3 = tryAdd('3020', 0, { at: [-2, 0, 0], step: 1, module: 'hull', status: 'confirmed', evidence: EV.bottom });
const h1a = tryAdd('3031', 0, { at: [-2, 0, 2], step: 1, module: 'hull', status: 'confirmed', evidence: EV.bottom });
const h1b = tryAdd('3031', 0, { at: [-2, 0, 6], step: 1, module: 'hull', status: 'confirmed', evidence: EV.bottom });
const h2 = tryAdd('3031', 0, { at: [-2, 0, 10], step: 1, module: 'hull', status: 'confirmed', evidence: EV.bottom });
const sbL = tryAdd('3023', 0, { at: [-2, 1, 1], rot: 90, step: 1, module: 'hull', status: 'inferred', evidence: EV.bottom, note: 'belly 错缝压条' });
const sbR = tryAdd('3023', 0, { at: [1, 1, 1], rot: 90, step: 1, module: 'hull', status: 'inferred', evidence: EV.bottom });

// ---- step 2: lower course + wing supports ----
const a1 = tryAdd('3023', 2, { at: [-2, 1, 8], rot: 90, step: 2, module: 'hull', status: 'confirmed', evidence: EV.right });
const sup1 = tryAdd('3004', 0, { at: [-2, 1, 3], rot: 90, step: 2, module: 'wing_l', status: 'inferred', evidence: EV.right });
const sup2 = tryAdd('3004', 0, { at: [-2, 1, 6], rot: 90, step: 2, module: 'wing_l', status: 'inferred', evidence: EV.right });
const c1 = tryAdd('3001', 14, { at: [-1, 1, 2], rot: 90, step: 2, module: 'hull', status: 'confirmed', evidence: EV.right });
const c2 = tryAdd('3003', 4, { at: [-1, 1, 6], step: 2, module: 'hull', status: 'confirmed', evidence: EV.right });

// ---- step 3: wing layer y4..6 ----
const w1 = tryAdd('54384', 272, { at: [-7, 4, 3], rot: 270, step: 3, module: 'wing_l', status: 'confirmed', evidence: EV.bottom });
const wr1 = tryAdd('3022', 1, { at: [-3, 4, 6], step: 3, module: 'wing_l', status: 'confirmed', evidence: EV.bottom });
let w2 = null;
if (w1) {
  const pick = candPick('54384', w1?.id, a => a[0] === -7 && a[1] === 5 && a[2] === 3, { rot: 270 });
  if (pick) w2 = tryAdd('54384', 15, { on: w1?.id, stud: pick.stud, receptor: pick.receptor, rot: pick.rot, step: 3, module: 'wing_l', status: 'confirmed', evidence: EV.top });
}
let wr2 = null;
{
  const pick = candPick('3022', wr1?.id, a => a[2] >= 6);
  if (pick) wr2 = tryAdd('3022', 15, { on: wr1?.id, stud: pick.stud, receptor: pick.receptor, rot: pick.rot, step: 3, module: 'wing_l', status: 'confirmed', evidence: EV.top });
}
let tipM = null, tipN = null, g1 = null, g2 = null, bar = null;
if (w2) {
  tipM = tryAdd('3024', 320, { on: w2?.id, stud: 5, step: 4, module: 'wing_l', status: 'confirmed', evidence: EV.top });
  tipN = tryAdd('3023', 272, { on: w2?.id, stud: 3, rot: 0, step: 4, module: 'wing_l', status: 'uncertain', evidence: EV.top, note: '翼尖深灰蓝条，亦可能是 3069b 光面板' });
  g1 = tryAdd('3004', 4, { on: w2?.id, stud: 6, rot: 90, step: 4, module: 'wing_l', status: 'confirmed', evidence: EV.right });
  g2 = tryAdd('11476', 15, { on: w2?.id, stud: 7, rot: 90, step: 4, module: 'wing_l', status: 'confirmed', evidence: EV.right });
  if (g2) {
    for (const up of ['-z', '+z', '+x', '-x']) {
      const pick = candPick('87994', g2?.id, a => a[1] >= 6, { up });
      if (pick) { bar = tryAdd('87994', 19, { on: g2?.id, stud: pick.stud, receptor: pick.receptor, rot: pick.rot, up, step: 4, module: 'wing_l', status: 'uncertain', evidence: EV.right, note: '奶白横杆，亦可能 30374' }); if (bar) break; }
    }
  }
}

// ---- step 4: mid plates + upper course ----
const tb6 = tryAdd('3023', 0, { at: [0, 4, 5], rot: 90, step: 4, module: 'hull', status: 'inferred', evidence: EV.top, note: 'mid 跨缝压条' });
const mid1 = tryAdd('3022', 0, { at: [-1, 4, 2], step: 4, module: 'hull', status: 'inferred', evidence: EV.right });
const mid2 = tryAdd('3022', 0, { at: [-1, 4, 6], step: 4, module: 'hull', status: 'inferred', evidence: EV.right });
const mid3 = tryAdd('3022', 0, { at: [-1, 4, 8], step: 4, module: 'hull', status: 'inferred', evidence: EV.right });
const mid2a = tryAdd('3022', 0, { at: [-1, 5, 2], step: 4, module: 'hull', status: 'inferred', evidence: EV.right });
const mid2b = tryAdd('3022', 0, { at: [-1, 5, 6], step: 4, module: 'hull', status: 'inferred', evidence: EV.right });
const mid2c = tryAdd('3022', 0, { at: [-1, 5, 8], step: 4, module: 'hull', status: 'inferred', evidence: EV.right });
const d1 = tryAdd('3001', 14, { at: [-2, 6, 2], step: 5, module: 'hull', status: 'confirmed', evidence: EV.right, note: 'upper 跨翼根宽砖' });
const d2 = tryAdd('3001', 14, { at: [-1, 6, 5], rot: 90, step: 4, module: 'hull', status: 'confirmed', evidence: EV.top, note: 'deck 跨缝砖' });
const r1 = tryAdd('3003', 4, { at: [-1, 6, 9], step: 4, module: 'hull', status: 'confirmed', evidence: EV.right });
const t1 = tryAdd('3070b', 0, { on: d1?.id, stud: 0, step: 5, module: 'hull', status: 'confirmed', evidence: EV.top });
const t2 = tryAdd('3070b', 0, { on: d1?.id, stud: 1, step: 5, module: 'hull', status: 'confirmed', evidence: EV.top });

// ---- step 4: nose ----
const n1 = tryAdd('3001', 15, { at: [-1, 1, 9], rot: 90, step: 4, module: 'nose', status: 'confirmed', evidence: EV.front });
const n1b = tryAdd('3003', 15, { at: [-1, 4, 12], step: 4, module: 'nose', status: 'confirmed', evidence: EV.front });
const n2 = tryAdd('2877', 84, { at: [-1, 1, 13], step: 4, module: 'nose', status: 'uncertain', evidence: EV.front, note: '鼻前格栅砖，亦可能格栅光面板' });
const n3 = tryAdd('3020', 15, { at: [-2, 7, 11], step: 5, module: 'nose', status: 'confirmed', evidence: EV.front });
const psFinal = addSnot(0, [-2, 1, 10], '-x', 4, 'nose', EV.front);
let m1 = null, nv = null, arc1 = null;
if (psFinal) {
  const sx = dirStud(psFinal?.id, '-x');
  m1 = tryAdd('47457', 320, { on: psFinal?.id, stud: sx, up: '-x', step: 4, module: 'nose', status: 'uncertain', evidence: EV.front, note: '酒红弧面侧舱' });
  nv = m1 ? tryAdd('47457', 272, { on: m1?.id, stud: 0, up: '-x', step: 4, module: 'nose', status: 'confirmed', evidence: EV.front }) : null;
  arc1 = nv ? tryAdd('11477', 0, { on: nv?.id, stud: 0, up: '-x', step: 4, module: 'nose', status: 'confirmed', evidence: EV.right }) : null;
}
const ps2 = addSnot(0, [-2, 1, 12], '-x', 4, 'nose', EV.front);
const m1b = ps2 ? tryAdd('47457', 320, { on: ps2?.id, stud: dirStud(ps2?.id, '-x'), up: '-x', step: 4, module: 'nose', status: 'uncertain', evidence: EV.front, note: '鼻尖酒红侧角' }) : null;

// ---- step 5: tail ----
const s0a = tryAdd('3005', 0, { at: [-2, 1, 0], step: 5, module: 'tail', status: 'confirmed', evidence: EV.back });
const s1 = addSnot(0, [-1, 1, 0], '-z', 5, 'tail', EV.back);
const s2a = tryAdd('11211', 0, { at: [-1, 4, 0], rot: 180, step: 5, module: 'tail', status: 'inferred', evidence: EV.back });
const s2b = tryAdd('3003', 0, { at: [-1, 7, 0], step: 5, module: 'tail', status: 'confirmed', evidence: EV.back });
let s3 = null, s3b = null, bp1 = null, bp2 = null;
if (s2b) {
  const pL = candPick('3023', s2b?.id, a => a[1] === 10 && a[0] === -1 && a[2] === 0, { rot: 90 });
  if (pL) s3 = tryAdd('3023', 5, { on: s2b?.id, stud: pL.stud, receptor: pL.receptor, rot: 90, step: 6, module: 'tail', status: 'confirmed', evidence: EV.back });
  const pR = candPick('3023', s2b?.id, a => a[1] === 10 && a[0] === 0 && a[2] === 0, { rot: 90 });
  if (pR) s3b = tryAdd('3023', 5, { on: s2b?.id, stud: pR.stud, receptor: pR.receptor, rot: 90, step: 6, module: 'tail', status: 'confirmed', evidence: EV.back });
}
if (s2a) {
  const bL = candPick('3023', s2a?.id, a => a[0] === -1 && a[1] >= 4.5, { up: '-z' });
  if (bL) bp1 = tryAdd('3023', 1, { on: s2a?.id, stud: bL.stud, receptor: bL.receptor, rot: bL.rot, up: '-z', step: 5, module: 'tail', status: 'confirmed', evidence: EV.back });
  const bR = candPick('3023', s2a?.id, a => a[0] === 0 && a[1] >= 4.5, { up: '-z' });
  if (bR) bp2 = tryAdd('3023', 322, { on: s2a?.id, stud: bR.stud, receptor: bR.receptor, rot: bR.rot, up: '-z', step: 5, module: 'tail', status: 'confirmed', evidence: EV.back });
}
const exStud = s1 ? (b.getFreeStuds(s1?.id).find(x => x.dir === '-z' && x.pos[0] > 0) || {}).index ?? null : null;
const ex1 = exStud !== null && exStud !== undefined ? tryAdd('3062b', 15, { on: s1?.id, stud: exStud, up: '-z', step: 5, module: 'tail', status: 'confirmed', evidence: EV.back }) : null;
const ex2 = ex1 ? tryAdd('4073', 1, { on: ex1?.id, stud: 0, up: '-z', step: 5, module: 'tail', status: 'confirmed', evidence: EV.back }) : null;
let f1 = null;
if (s3) {
  const pick = candPick('43723', s3?.id, a => a[0] <= -3);
  if (pick) f1 = tryAdd('43723', 14, { on: s3?.id, stud: pick.stud, receptor: pick.receptor, rot: pick.rot, step: 6, module: 'tail', status: 'confirmed', evidence: EV.top });
}

// ---- right side ----
const EVR = { front: EV.front, right: EV.left, left: EV.right, back: EV.back, top: EV.top, bottom: EV.bottom };
const rightAdds = [];
const radd = (part, color, opts) => { const p = tryAdd(part, color, opts); if (p) rightAdds.push(p.id); return p; };
const a1R = radd('3023', 2, { at: [1, 1, 8], rot: 90, step: 7, module: 'hull', status: 'confirmed', evidence: EVR.right });
const sup1R = radd('3004', 0, { at: [1, 1, 3], rot: 90, step: 7, module: 'wing_r', status: 'inferred', evidence: EVR.right });
const sup2R = radd('3004', 0, { at: [1, 1, 6], rot: 90, step: 7, module: 'wing_r', status: 'inferred', evidence: EVR.right });
const w1R = radd('54383', 1, { at: [1, 4, 3], rot: 90, step: 7, module: 'wing_r', status: 'confirmed', evidence: EVR.bottom });
const wr1R = radd('3022', 1, { at: [1, 4, 6], step: 7, module: 'wing_r', status: 'confirmed', evidence: EVR.bottom });
let w2R = null;
if (w1R) {
  const pick = candPick('54383', w1R?.id, a => a[0] === 1 && a[1] === 5 && a[2] === 3, { rot: 90 });
  if (pick) w2R = radd('54383', 15, { on: w1R?.id, stud: pick.stud, receptor: pick.receptor, rot: pick.rot, step: 7, module: 'wing_r', status: 'confirmed', evidence: EVR.top });
}
let wr2R = null;
if (wr1R) {
  const pick = candPick('3022', wr1R?.id, a => a[2] >= 6);
  if (pick) wr2R = radd('3022', 15, { on: wr1R?.id, stud: pick.stud, receptor: pick.receptor, rot: pick.rot, step: 7, module: 'wing_r', status: 'confirmed', evidence: EVR.top });
}
let tipMR = null, tipNR = null, g1R = null, g2R = null, barR = null;
if (w2R) {
  const sM = studNear(w2R?.id, 6.5, 3.5), sN = studNear(w2R?.id, 3.5, 3.5), sG = studNear(w2R?.id, 1.5, 4.5), sC = studNear(w2R?.id, 2.5, 4.5);
  if (sM !== null) tipMR = radd('3024', 320, { on: w2R?.id, stud: sM, step: 7, module: 'wing_r', status: 'confirmed', evidence: EVR.top });
  if (sN !== null) tipNR = radd('3023', 272, { on: w2R?.id, stud: sN, rot: 0, step: 7, module: 'wing_r', status: 'uncertain', evidence: EVR.top, note: '翼尖深灰蓝条，亦可能是 3069b 光面板' });
  if (sG !== null) g1R = radd('3004', 4, { on: w2R?.id, stud: sG, rot: 90, step: 7, module: 'wing_r', status: 'confirmed', evidence: EVR.right });
  if (sC !== null) g2R = radd('11476', 15, { on: w2R?.id, stud: sC, rot: 270, step: 7, module: 'wing_r', status: 'confirmed', evidence: EVR.right });
  if (g2R) {
    for (const up of ['-z', '+z', '+x', '-x']) {
      const pick = candPick('87994', g2R?.id, a => a[1] >= 6, { up });
      if (pick) { barR = radd('87994', 19, { on: g2R?.id, stud: pick.stud, receptor: pick.receptor, rot: pick.rot, up, step: 7, module: 'wing_r', status: 'uncertain', evidence: EVR.right, note: '奶白横杆，亦可能 30374' }); if (barR) break; }
    }
  }
}
const psR = addSnot(0, [1, 1, 10], '+x', 7, 'nose', EVR.front);
let m1R = null, nvR = null, arcR = null;
if (psR) {
  const sx = dirStud(psR?.id, '+x');
  m1R = radd('47457', 320, { on: psR?.id, stud: sx, up: '+x', step: 7, module: 'nose', status: 'uncertain', evidence: EVR.front, note: '酒红弧面侧舱' });
  nvR = m1R ? radd('47457', 272, { on: m1R?.id, stud: 0, up: '+x', step: 7, module: 'nose', status: 'confirmed', evidence: EVR.front }) : null;
  arcR = nvR ? radd('11477', 0, { on: nvR?.id, stud: 0, up: '+x', step: 7, module: 'nose', status: 'confirmed', evidence: EVR.right }) : null;
}
const ps2R = addSnot(0, [1, 1, 12], '+x', 7, 'nose', EVR.front);
const m1bR = ps2R ? radd('47457', 320, { on: ps2R?.id, stud: dirStud(ps2R?.id, '+x'), up: '+x', step: 7, module: 'nose', status: 'uncertain', evidence: EVR.front, note: '鼻尖酒红侧角' }) : null;
const s0R = radd('3005', 0, { at: [1, 1, 0], step: 7, module: 'tail', status: 'confirmed', evidence: EVR.back });
let f1R = null;
if (s3b) {
  const pick = candPick('43722', s3b?.id, a => a[0] >= 1);
  if (pick) f1R = radd('43722', 14, { on: s3b?.id, stud: pick.stud, receptor: pick.receptor, rot: pick.rot, step: 7, module: 'tail', status: 'confirmed', evidence: EVR.top });
}
const mirrored = rightAdds.map(id => ({ id }));

const outDir = path.join(root, 'out/bench-tiers/gemini-4-pro');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'spaceship.brick.json');
const report = { fails, mirroredCount: mirrored.length };
try {
  b.assert();
  b.save(outFile);
  report.saved = true;
} catch (e) {
  report.assertError = String(e.message || e).slice(0, 500);
  b.save(outFile);
  report.saved = 'with-errors';
}

if (report.saved) {
  const model = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  const ALT = {
    '2877': [{ part: '2412b', color: 19, reason: '鼻端格栅亦可能是格栅光面板贴面', confidence: 0.3 }],
    '47457': [{ color: 70, reason: '侧舱酒红亦可能为红棕 70', confidence: 0.3 }],
    '87994': [{ color: 15, reason: '横杆奶白亦可能为纯白 15', confidence: 0.35 }],
    '3023': [{ part: '3069b', color: 272, reason: '翼尖条亦可能为 1x2 光面板', confidence: 0.4 }],
  };
  for (const p of model.parts) {
    if (p.status === 'uncertain' && ALT[p.part] && !p.alternatives) p.alternatives = ALT[p.part];
  }
  model.version = '0.3';
  fs.writeFileSync(outFile, JSON.stringify(model, null, 2));
  report.parts = model.parts.length;
}
console.log(JSON.stringify(report, null, 1));