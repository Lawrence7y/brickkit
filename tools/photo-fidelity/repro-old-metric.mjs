/**
 * 复现「旧量尺」的两个已知缺陷，并给出量化数字（写进复测报告）。
 *
 * 缺陷 1（对齐吸收翼展差）：v1 把候选模型自身 x/z 跨度线性拉伸到照片前景包围盒，
 *   于是翼件最外坐标必然落在包围盒边缘 ⇒ 翼尖横向误差被结构性压小。
 *   量化方法：造一系列「翼展逐格加宽」的模型，分别用 v1 与 v2 量，看读数随真实改动的响应。
 * 缺陷 2（模块名选件）：v1 用 module === 'wings' 取件且不看遮挡。
 *   量化方法：把旧模型的 40 块纵向锁片分别计入/排除，看 IoU 的分子分母怎么变。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const RUN = path.join(ROOT, 'out/photo-fidelity/baseline-local');
const V1 = path.join(ROOT, 'tools/photo-fidelity/wing-metrics.mjs');
const V2 = path.join(ROOT, 'tools/photo-fidelity/wing-metrics-v2.mjs');
const PHOTOS = path.join(RUN, 'photos.verified.json');
const ANNO = path.join(RUN, 'annotation/wings.annotation.json');
const DIR = 'D:\\bingdown\\黄灰小飞船';
const OUT = path.join(ROOT, 'out/photo-fidelity/round2');

const FROZEN_CALIB = {
  pxPerStud: 64, pxPerStudU: 64, pxPerStudV: 64,
  angleRad: -1 * Math.PI / 180, angleDeg: -1, originPx: [395, 640],
  uncertainty: { readingPx: 5, pxPerStudSpread: 0, angleDeg: 1 },
  uncertaintyPx: 10, uncertaintyStuds: 0.156,
};

function run(tool, modelFile, extra = []) {
  const res = spawnSync(process.execPath, [tool, '--annotation', ANNO, '--model', modelFile, '--photos', PHOTOS, '--dir', DIR, ...extra], {
    cwd: ROOT, encoding: 'utf8', timeout: 240000, maxBuffer: 32 * 1024 * 1024,
  });
  const line = (res.stdout || '').trim().split('\n').pop();
  try { return JSON.parse(line); } catch { return { ok: false, raw: (res.stdout || '').slice(0, 400), err: (res.stderr || '').slice(0, 400) }; }
}

/** 以新模型为底，把两侧楔形件沿 x 各外移 d 格（d 可为负 = 收窄） */
function widenModel(baseModel, d) {
  const m = JSON.parse(JSON.stringify(baseModel));
  for (const p of m.parts) {
    if (p.part !== '41769' && p.part !== '41770') continue;
    p.at = [p.at[0] + (p.part === '41770' ? -d : d), p.at[1], p.at[2]];
  }
  return m;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-repro-'));
const calibFile = path.join(tmp, 'calib.json');
fs.writeFileSync(calibFile, JSON.stringify(FROZEN_CALIB, null, 2));

// ---- 缺陷 1：翼展扫描 ----
const baseNew = JSON.parse(fs.readFileSync(path.join(RUN, 'after-wings/model.brick.json'), 'utf8'));
const sweep = [];
for (const d of [-2, -1, 0, 1, 2]) {
  const mf = path.join(tmp, `widen-${d}.brick.json`);
  fs.writeFileSync(mf, JSON.stringify(widenModel(baseNew, d), null, 2));
  const r1 = run(V1, mf);
  const r2 = run(V2, mf, ['--calib', calibFile]);
  const v1tips = (r1.rows || []).filter((r) => r.point === 'tip').map((r) => r.errorStuds);
  const v2tips = ['-x', '+x'].map((s) => r2.sides?.[s]?.tip?.error?.totalStuds ?? null);
  const v2lat = ['-x', '+x'].map((s) => r2.sides?.[s]?.tip?.error?.lateralStuds ?? null);
  sweep.push({
    widenStuds: d,
    v1_tipTotal: v1tips,
    v2_tipTotal: v2tips,
    v2_tipLateral: v2lat,
    v2_measuredSpan: ['-x', '+x'].map((s) => r2.sides?.[s]?.spanStuds ?? null),
    v2_modelX: r2.modelFrame?.span?.X ?? null,
  });
}

// ---- 缺陷 2：旧模型 IoU 的分子分母拆解 ----
const oldModel = JSON.parse(fs.readFileSync(path.join(RUN, 'explicit-fuselage/model.brick.json'), 'utf8'));
const lockParts = oldModel.parts.filter((p) => p.part === '3023' && p.module === 'wings');
const wedgeParts = oldModel.parts.filter((p) => p.part === '54383' || p.part === '54384');
const withoutLock = { ...oldModel, parts: oldModel.parts.filter((p) => !(p.part === '3023' && p.module === 'wings')) };
const oldFile = path.join(tmp, 'old.brick.json');
const oldNoLockFile = path.join(tmp, 'old-nolock.brick.json');
fs.writeFileSync(oldFile, JSON.stringify(oldModel, null, 2));
fs.writeFileSync(oldNoLockFile, JSON.stringify(withoutLock, null, 2));

const oldV1 = run(V1, oldFile);
const oldNoLockV1 = run(V1, oldNoLockFile);
const oldV2 = run(V2, oldFile, ['--calib', calibFile]);
const oldNoLockV2 = run(V2, oldNoLockFile, ['--calib', calibFile]);
const newV1 = run(V1, path.join(RUN, 'after-wings/model.brick.json'));
const newV2 = run(V2, path.join(RUN, 'after-wings/model.brick.json'), ['--calib', calibFile]);

const iouDetail = {
  note: '旧 modelCells/annoCells 是采样格数（v1 采样步长 4px）；新口径按格² 报面积，并给出遮挡后的可见翼面',
  v1: {
    old: { coverage: oldV1.coverage, moduleWingsParts: oldModel.parts.filter((p) => p.module === 'wings').length, lockParts: lockParts.length, wedgeParts: wedgeParts.length },
    oldWithoutLock: { coverage: oldNoLockV1.coverage },
    new: { coverage: newV1.coverage, moduleWingsParts: JSON.parse(fs.readFileSync(path.join(RUN, 'after-wings/model.brick.json'), 'utf8')).parts.filter((p) => p.module === 'wings').length },
  },
  v2: {
    old: { coverage: oldV2.coverage, visible: oldV2.visibleSurface, bevel: oldV2.bevel },
    oldWithoutLock: { coverage: oldNoLockV2.coverage, visible: oldNoLockV2.visibleSurface },
    new: { coverage: newV2.coverage, visible: newV2.visibleSurface, bevel: newV2.bevel },
  },
};

const report = { sweep, iouDetail };
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'repro-old-metric.json'), JSON.stringify(report, null, 2));
fs.rmSync(tmp, { recursive: true, force: true });
console.log(JSON.stringify(report, null, 2));
