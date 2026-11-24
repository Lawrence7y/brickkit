/**
 * 实验：单变量 Y 扫描（固定 X=13、Z=15、主翼件号/横向/纵向位置，只改 Y 片数）。
 *
 * 组别：Y = 15（基线）、12（中间值）、11、10（右视估计附近）。
 * 每组：scaffold --dims 13x15xY → gen.mjs → Builder 重建 → validate → 六视角 diff（白底修复）
 *       → 冻结量尺复测翼根/翼尖。
 *
 * 输出 out/photo-fidelity/round4/Y/sweep.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const OUT = path.join(ROOT, 'out/photo-fidelity/round4/Y');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const METRIC = path.join(ROOT, 'tools/photo-fidelity/wing-metrics-v2.mjs');
const PHOTOS = path.join(ROOT, 'out/photo-fidelity/baseline-local/photos.verified.json');
const ANNO = path.join(ROOT, 'out/photo-fidelity/baseline-local/annotation/wings.annotation.json');
const CALIB = path.join(ROOT, 'out/photo-fidelity/round3/B/calib.json');
const DIR = 'D:\\bingdown\\黄灰小飞船';

fs.mkdirSync(OUT, { recursive: true });
const run = (cmd, args) => spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', timeout: 1800000, maxBuffer: 128 * 1024 * 1024 });
const lastJson = (s) => { try { return JSON.parse((s || '').trim().split('\n').pop()); } catch { return null; } };

const rows = [];
for (const Y of [15, 12, 11, 10]) {
  const dir = path.join(OUT, `y${Y}`);
  fs.mkdirSync(dir, { recursive: true });
  const gen = path.join(dir, 'gen.mjs');
  const model = path.join(dir, 'model.brick.json');

  const sc = lastJson(run(process.execPath, [CLI, 'scaffold', '--photos', PHOTOS, '--dir', DIR,
    '--dims', `13x15x${Y}`, '--archetype', 'fuselage-wing', '--white-rescue',
    '-o', gen, '--model-out', model]).stdout);
  const genRes = lastJson(run(process.execPath, [gen]).stdout);
  const val = lastJson(run(process.execPath, [CLI, 'validate', model, '--photos', PHOTOS, '--seam-audit', '--motion-audit']).stdout);

  // 六视角 diff（白底修复；与 round3 同口径）
  const diffOut = path.join(dir, 'diff-wr');
  const diffRun = run(process.execPath, [CLI, 'diff', model, '--photos', PHOTOS, '--dir', DIR,
    '--out-dir', diffOut, '--white-rescue', '--pretty']);
  const diffJson = lastJson(diffRun.stdout);

  const met = lastJson(run(process.execPath, [METRIC, '--annotation', ANNO, '--model', model, '--photos', PHOTOS,
    '--dir', DIR, '--calib', CALIB, '--model-label', `Y${Y}`]).stdout);

  const modelObj = JSON.parse(fs.readFileSync(model, 'utf8'));
  const wing = modelObj.parts.filter((p) => p.module === 'wings');
  const bbox = (pts) => ({ x0: Math.min(...pts.map((p) => p[0])), x1: Math.max(...pts.map((p) => p[0])) });

  rows.push({
    Y,
    parts: modelObj.parts.length,
    geomHeightPlates: (() => {
      // 用 partBoxes 求真实几何高度
      let y0 = Infinity, y1 = -Infinity;
      for (const p of modelObj.parts) y0 = Math.min(y0, p.at[1]); // 保守：用 at 的 y 与件高无法直接得，交由 validate/diff 侧
      return null;
    })(),
    wingParts: wing.map((p) => `${p.part}@${p.at.join(',')}r${p.rot}`),
    wingXRange: bbox(wing.map((p) => [p.at[0], 0])),
    wingZ0: wing.length ? Math.min(...wing.map((p) => p.at[2])) : null,
    validate: val ? { ok: val.ok, errors: val.errors.length, warnings: (val.warnings || []).length } : null,
    diff: diffJson ? {
      score: diffJson.overall.score, gate: diffJson.structuralGate.passed,
      perPhoto: Object.fromEntries((diffJson.photos || []).map((p) => [p.id, {
        score: p.score, iou: p.silhouetteIoU, periph: p.peripheralIoU,
        struct: p.structureSim, aspect: p.bboxAspectSim, position: p.positionSim,
        photoSym: p.photoSymmetry, renderSym: p.renderSymmetry, chiral: p.chiralMismatch,
      }])),
    } : null,
    metrics: met ? { tips: met.summary.tipTotalStuds, roots: met.summary.rootTotalStuds } : null,
  });
  console.log(`Y=${Y} parts=${rows.at(-1).parts} validate=${rows.at(-1).validate?.ok} score=${rows.at(-1).diff?.score?.toFixed(4)} gate=${rows.at(-1).diff?.gate}`);
}

fs.writeFileSync(path.join(OUT, 'sweep.json'), JSON.stringify(rows, null, 2));
const brief = rows.map((r) => ({
  Y: r.Y, parts: r.parts, ok: r.validate?.ok,
  score: r.diff?.score != null ? +r.diff.score.toFixed(4) : null,
  gate: r.diff?.gate ?? null,
  front: r.diff?.perPhoto?.front_0?.iou != null ? +r.diff.perPhoto.front_0.iou.toFixed(3) : null,
  right: r.diff?.perPhoto?.right_90?.iou != null ? +r.diff.perPhoto.right_90.iou.toFixed(3) : null,
  back: r.diff?.perPhoto?.back_180?.iou != null ? +r.diff.perPhoto.back_180.iou.toFixed(3) : null,
  rightPeriph: r.diff?.perPhoto?.right_90?.periph != null ? +r.diff.perPhoto.right_90.periph.toFixed(3) : null,
  top: r.diff?.perPhoto?.top_88?.iou != null ? +r.diff.perPhoto.top_88.iou.toFixed(3) : null,
  bottom: r.diff?.perPhoto?.bottom_88?.iou != null ? +r.diff.perPhoto.bottom_88.iou.toFixed(3) : null,
  tips: r.metrics?.tips ?? null, roots: r.metrics?.roots ?? null,
}));
console.log(JSON.stringify(brief, null, 2));
