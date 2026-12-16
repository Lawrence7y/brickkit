// V5 lower supports only. Run with `node scripts/flight1215-v5-base.mjs` to check in memory.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuilder } from '../src/core/builder.js';
import { loadRepoCatalog } from '../src/core/builder/catalog-source.js';
import { partConnectors, connectorPairMatches, validate } from '../src/core/core.js';
import { createBase as createFrameSource } from './gen-flight1215-v3-base.mjs';
import { buildMotionContext, admitJointRequest } from '../src/editor/motion-check.js';

// 61252.dat places clip6.dat 20 LDU from the stud. Its bore is 2 LDU below
// the stud plane. The generic 61252 entry uses the plane itself. Keep this
// correction local, since the CLI disallows shadowing a global part number.
export const basePack = {
  parts: {
    // 48336.dat: one continuous 28 LDU shaft with phandle1 supports at
    // x = ±17 LDU. Register each 8 LDU contact patch at its actual centre
    // so both the viewer and the static checker recognise the two bearings.
    bk1215bar: {
      name: '48336 handle, paired bearings', zh: '1×2 横杆 48336（双夹位）',
      kind: 'barplate', category: 'hinge', size: [2, 1], h: 1, studs: 2, ldrawOrigin: [0, 1, 0],
      bars: [[-.5,.3,1,'x',.2], [.5,.3,1,'x',.2]], needsExactBoxCheck: true,
      boxes: [[-1,1,0,1,-.5,.5], [-1,-.7,0,1.5,.5,1.3], [.7,1,0,1.5,.5,1.3],
              [-.7,.7,.25,1.25,.8,1.2]],
    },
    bk1215clip: {
      name: '61252 horizontal clip, measured axis', zh: '1×1 水平夹板 61252（轴心校准）',
      kind: 'clip', category: 'hinge', size: [1, 1], h: 1, studs: 1, ldrawOrigin: [0, 1, 0],
      clips: [[0, (8 - 2) / 20, 1, '+z']], needsExactBoxCheck: true,
      // Plate, throat and two jaw envelopes. The mating bar occupies the bore.
      boxes: [[-.5,.5,0,1,-.5,.5], [-.2,.2,0,1,.5,.8],
              [-.2,.2,-.1,.25,.8,1.2], [-.2,.2,1.25,1.65,.8,1.2]],
    },
  },
  files: Object.fromEntries([['bk1215clip', '61252'], ['bk1215bar', '48336']].map(([id, ref]) => [
    `${id}.dat`, `0 BrickKit ${ref}\n0 Name: ${id}.dat\n0 Author: BrickKit\n0 BFC NOCERTIFY\n1 16 0 0 0 1 0 0 0 1 0 0 0 1 ${ref}.dat\n`,
  ])),
};

// A clearance-constrained approximation of 211504. Yellow starts first,
// white passes it and stays slightly ahead while the two steps interleave.
// Ease the shared time once. Never ease each segment of the sampled table.
function travel(front) {
  return Array.from({length: 181}, (_, i) => {
    const u = i / 180, t = u * u * (3 - 2 * u);
    const lead = front ? .15 : .60 - 1.6 * (1 - t) ** 2;
    return [i / 2, 90 * (t + t * (1 - t) * lead)];
  });
}

export function createBase(catalog = loadRepoCatalog()) {
  Object.assign(catalog.parts, basePack.parts);
  const base = createFrameSource();
  base.meta.name = '飞行器底座 · 单格水平夹板';
  base.meta.description = '按 194522 复原内外两排同层扣件。夹口模号及白条端盖板后的短支架为推断。';
  const b = createBuilder({catalog, meta: base.meta});
  for (const p of base.parts.filter(p => p.module === 'frame')) {
    if (p.part === '48336') {
      p.part = 'bk1215bar';
      delete p.connectorFrame;
    }
    Object.assign(b.add(p.part, p.color, p), p);
  }
  const ports = p => partConnectors(p, catalog.parts[p.part]);
  const locks = (parent, child) => ports(parent).studs.filter(s =>
    ports(child).receptors.some(r => connectorPairMatches(s, r))).length;
  const fold = base.mechanisms[0];
  fold.label = '双脚合拢 · 黄条先动';
  fold.durationSeconds = 2.7;
  fold.note = '实拍动作顺序，数字避碰拟合。白条端先接近直角，黄条端随后贴合。';
  for (const [i, side] of ['front', 'back'].entries()) {
    const front = i === 0, start = front ? 1 : 4, body = front ? 72 : 0;
    const bar = base.parts.find(p => p.id === `${side}-bar`);
    const bearings = ports(bar).studs.filter(s => s.kind === 'bar').sort((a,b) => a.pos[0] - b.pos[0]);
    assert.equal(bearings.length, 2);
    const axis = fold.groupAxes[i];
    axis.pivot = bearings[0].pos.map((v, k) => (v + bearings[1].pos[k]) / 2);
    axis.travel = travel(front);
    const add = (suffix, part, color, parent, stud, receptor, opts = {}) => b.add(part, color, {
      id: `${side}-${suffix}`, module: side, step: start + 1, evidence: bar.evidence,
      on: parent.id, stud, receptor, up: '+y', status: 'inferred', ...opts,
    });
    const clips = bearings.map((bearing, k) => add(`clip${k}`, 'bk1215clip',
      (front ? [14,4] : [2,1])[k], bar, bearing.index, 1, {
        rot: front ? 180 : 0, note: '单格水平夹，61252 与 6019 的夹口轮廓尚无法从实拍区分。',
      }));
    // 3001 enumerates (x,z) in x-major order. On the white end the inner
    // row is z=1, so the near and far stud indices must be exchanged.
    const under = {under: true, step: start};
    const brick = add('brick', '3001', body, clips[0], 0, front ? 2 : 3, under);
    const strip = add('strip', '3710', body, brick, 1, 0, under);
    add('sole', '3710', front ? 14 : 15, strip, 0, 0, under);
    // The outer bracket sits directly on the same brick as the two clips.
    // A second long skirt here would cross the yellow sole near closure.
    const end = add('end', front ? '44728' : '99781', body, brick, front ? 3 : 2, front ? 0 : 1,
      front ? {rot: 0} : {rot: 180, note: '盖板遮挡，按合拢净空推断为单排侧凸点支架。'});
    const face = add('face', '3068b', 0, end, front ? 4 : 2, 1, {up: front ? '+z' : '-z'});
    const top = add('top', '3068b', front ? 0 : 15, clips[0], 0, front ? 0 : 1);
    for (const clip of clips) {
      assert.equal(clip.at[1], end.at[1]);
      assert.equal(locks(bar, clip), 1);
      assert.equal(locks(brick, clip), 1);
      assert.equal(locks(clip, top), 1);
    }
    assert.equal(locks(brick, end), 2);
    assert.equal(locks(end, top), 2);
    assert.equal(locks(end, face), front ? 4 : 2);
  }
  base.parts = b.model().parts;
  fold.pivot = fold.groupAxes[0].pivot;
  fold.groups = ['front', 'back'].map(side => base.parts.filter(p => p.module === side).map(p => p.id));
  fold.parts = fold.groups.flat();
  return base;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const catalog = loadRepoCatalog(), model = createBase(catalog);
  const result = validate(model, catalog, {seamAudit: true, motionAudit: true,
    strictAssembly: true, assemblyAudit: true, submodel: true});
  const ctx = buildMotionContext(model, catalog);
  for (const [base, target] of [[0,90], [90,0]]) {
    const request = admitJointRequest(ctx, 'fold', target, {base});
    assert.ok(request.ok, request.reason);
  }
  console.log(JSON.stringify({ok: result.ok, errors: result.errors, warnings: result.warnings, stats: result.stats}));
  if (!result.ok || result.warnings.length) process.exitCode = 1;
}
