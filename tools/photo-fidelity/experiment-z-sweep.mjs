/**
 * 实验 B：固定 X/Y/主翼件号/颜色/朝向/定位算法，只改规划 Z，看主翼误差如何变化。
 *
 * Z ∈ {22, 19, 16}；16 是依据照片实测 15.70 格选的点。
 * 每组都重新用新的 Z 把照片比例换算成格坐标，走 Builder 重新生成合法模型，
 * 再用已冻结的 wing-metrics-v2 量翼根/翼尖与可见翼形。
 *
 * 用法：node tools/photo-fidelity/experiment-z-sweep.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const RUN = path.join(ROOT, 'out/photo-fidelity');
const OUT = path.join(RUN, 'round3', 'B');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const METRIC = path.join(ROOT, 'tools/photo-fidelity/wing-metrics-v2.mjs');
const PHOTOS = path.join(RUN, 'baseline-local/photos.verified.json');
const ANNO = path.join(RUN, 'baseline-local/annotation/wings.annotation.json');
const DIR = 'D:\\bingdown\\黄灰小飞船';

const CALIB = {
  pxPerStud: 64, pxPerStudU: 64, pxPerStudV: 64,
  angleRad: -1 * Math.PI / 180, angleDeg: -1, originPx: [395, 640],
  uncertainty: { readingPx: 5, pxPerStudSpread: 0, angleDeg: 1 },
  uncertaintyPx: 10, uncertaintyStuds: 0.156,
};
fs.mkdirSync(OUT, { recursive: true });
const calibFile = path.join(OUT, 'calib.json');
fs.writeFileSync(calibFile, JSON.stringify(CALIB, null, 2));

function run(cmd, args, cwd = ROOT) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 900000, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
const lastJson = (s) => { try { return JSON.parse((s || '').trim().split('\n').pop()); } catch { return null; } };

const rows = [];
for (const Z of [22, 19, 16]) {
  const dir = path.join(OUT, `z${Z}`);
  fs.mkdirSync(dir, { recursive: true });
  const gen = path.join(dir, 'gen.mjs');
  const model = path.join(dir, 'model.brick.json');

  // 1) scaffold：固定 X=13、Y=15，只改 Z
  const sc = run(process.execPath, [CLI, 'scaffold', '--photos', PHOTOS, '--dir', DIR,
    '--dims', `13x${Z}x15`, '--archetype', 'fuselage-wing', '--white-rescue',
    '-o', gen, '--model-out', model]);
  const scJson = lastJson(sc.stdout);

  // 2) 生成
  const genRun = run(process.execPath, [gen]);

  // 3) validate（含结构审计）
  const val = run(process.execPath, [CLI, 'validate', model, '--photos', PHOTOS, '--seam-audit', '--motion-audit']);
  const valJson = lastJson(val.stdout);

  // 4) 量尺
  const met = run(process.execPath, [METRIC, '--annotation', ANNO, '--model', model, '--photos', PHOTOS,
    '--dir', DIR, '--calib', calibFile, '--model-label', `Z${Z}`]);
  const metJson = lastJson(met.stdout);

  const modelObj = JSON.parse(fs.readFileSync(model, 'utf8'));
  const wingParts = modelObj.parts.filter((p) => p.module === 'wings');
  rows.push({
    plannedZ: Z,
    scaffoldOk: scJson?.ok ?? null,
    genOk: lastJson(genRun.stdout)?.ok ?? null,
    parts: modelObj.parts.length,
    wingParts: wingParts.map((p) => `${p.part}@${p.at.join(',')}r${p.rot}`),
    wingZ0: wingParts.length ? Math.min(...wingParts.map((p) => p.at[2])) : null,
    validate: valJson ? { ok: valJson.ok, errors: valJson.errors.length, warnings: (valJson.warnings || []).length } : null,
    actualBBox: metJson?.modelFrame ? { X: metJson.modelFrame.span.X, Z: metJson.modelFrame.length.Z } : null,
    tips: metJson?.summary?.tipTotalStuds ?? null,
    roots: metJson?.summary?.rootTotalStuds ?? null,
    perSide: metJson?.sides ? Object.fromEntries(Object.entries(metJson.sides).map(([k, v]) => [k,
      v.ok ? {
        root: v.rootMid.error, tip: v.tip.error,
        span: v.spanStuds, rootChord: v.rootChordStuds, tipChord: v.tipChordStuds,
      } : { ok: false, reason: v.reason }])) : null,
    coverage: metJson?.coverage ? Object.fromEntries(Object.entries(metJson.coverage).map(([k, v]) => [k,
      v.ok ? { iou: v.iou, under: v.underCoverageStuds2, over: v.overCoverageStuds2, anno: v.annotationAreaStuds2, model: v.modelAreaStuds2 } : v])) : null,
    bevel: metJson?.bevel ? Object.fromEntries(Object.entries(metJson.bevel).map(([k, v]) => [k, v.lean])) : null,
  });
  console.log(`Z=${Z} done: gen=${rows.at(-1).genOk} validate=${JSON.stringify(rows.at(-1).validate)} tips=${JSON.stringify(rows.at(-1).tips)} roots=${JSON.stringify(rows.at(-1).roots)}`);
}

fs.writeFileSync(path.join(OUT, 'sweep.json'), JSON.stringify(rows, null, 2));
console.log(JSON.stringify(rows.map((r) => ({
  Z: r.plannedZ, parts: r.parts, wingZ0: r.wingZ0, bboxZ: r.actualBBox?.Z,
  tips: r.tips, roots: r.roots, validate: r.validate?.ok,
  rootLat: r.perSide ? [r.perSide['-x'].root?.lateralStuds, r.perSide['+x'].root?.lateralStuds] : null,
  rootLon: r.perSide ? [r.perSide['-x'].root?.longitudinalStuds, r.perSide['+x'].root?.longitudinalStuds] : null,
  iou: r.coverage ? [r.coverage['-x'].iou, r.coverage['+x'].iou] : null,
})), null, 2));
