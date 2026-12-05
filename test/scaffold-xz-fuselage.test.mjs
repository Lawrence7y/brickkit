import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';

import {
  estimateStudPitch,
  solveDimensions,
} from '../src/core/convert/layer-profile.js';
import {
  resolveScaffoldArchetype,
  planScaffold,
  generateScaffoldCode,
} from '../src/core/convert/scaffold-plan.js';
import { diagnoseConversion } from '../src/core/photo-convert.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';

const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cat = {
  parts: mergeCatalogParts(
    readJSON('catalog/parts-ldraw.json').parts,
    readJSON('catalog/parts.json').parts,
  ),
  colors: readJSON('catalog/colors.json').colors,
};

function makeStudTextureMask({ w = 240, h = 180, x0 = 48, y0 = 48, bw = 144, bh = 84, pitch = 12, notched = false, withRgba = true } = {}) {
  const mask = new Uint8Array(w * h);
  const rgba = withRgba ? new Uint8Array(w * h * 4) : null;
  if (rgba) {
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = 246; rgba[i * 4 + 1] = 246; rgba[i * 4 + 2] = 246; rgba[i * 4 + 3] = 255;
    }
  }
  for (let y = y0; y < y0 + bh; y++) {
    for (let x = x0; x < x0 + bw; x++) {
      const lx = (x - x0) % pitch;
      const ly = (y - y0) % pitch;
      if (notched && (y === y0 || y === y0 + bh - 1) && lx >= Math.floor(pitch * 0.5)) continue;
      const i = y * w + x;
      mask[i] = 1;
      if (rgba) {
        const inRing = Math.hypot(lx - pitch / 2, ly - pitch / 2) <= pitch * 0.30;
        const v = inRing ? 75 : 155;
        rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v;
      }
    }
  }
  return { mask, w, h, ...(rgba ? { rgba } : {}), degraded: false };
}

test('M6 estimateStudPitch：RGBA 底板纹理与锯齿二值掩膜均可反解 Stud Pitch；纯平与降级掩膜正确拒绝', () => {
  const tex = makeStudTextureMask({ bw: 144, bh: 84, pitch: 12, withRgba: true });
  const rTex = estimateStudPitch(tex);
  assert.equal(rTex.ok, true, `应解出 pitch: ${JSON.stringify(rTex)}`);
  assert.equal(rTex.pitchPx, 12);
  assert.equal(rTex.xStuds, 12);
  assert.equal(rTex.zStuds, 7);

  const notch = makeStudTextureMask({ bw: 100, bh: 60, pitch: 10, notched: true, withRgba: false });
  const rNotch = estimateStudPitch(notch);
  assert.equal(rNotch.ok, true, `锯齿边缘应解出 pitch: ${JSON.stringify(rNotch)}`);
  assert.equal(rNotch.pitchPx, 10);
  assert.equal(rNotch.xStuds, 10);
  assert.equal(rNotch.zStuds, 6);

  // 纯平无周期纹理矩形 → no-pitch
  const flat = makeStudTextureMask({ bw: 120, bh: 60, pitch: 12, notched: false, withRgba: false });
  const rFlat = estimateStudPitch(flat);
  assert.equal(rFlat.ok, false);
  assert.equal(rFlat.reason, 'no-pitch');

  // 降级掩膜 → degraded-mask
  const rDeg = estimateStudPitch({ ...tex, degraded: true });
  assert.equal(rDeg.ok, false);
  assert.equal(rDeg.reason, 'degraded-mask');
});

test('M6 solveDimensions：默认 yPlates 不变；base: xz / bottom_xz 优先锁底板 X×Z 并反推 Y 片，无峰时回退 yPlates', () => {
  const modelSpan = {
    xStuds: 8, zStuds: 8, yPlates: 20, yStuds: 8,
    aspect: { xy: 1, zy: 1, xz: 1 },
  };
  const photoAspects = { targetXY: 2.0, targetZY: 1.0, targetXZ: 2.0 };

  // 1) 默认口径不变
  const def = solveDimensions(modelSpan, photoAspects);
  const expY = solveDimensions(modelSpan, photoAspects, { base: 'yPlates' });
  assert.deepEqual(def, expY);
  assert.equal(def.targets.base, 'yPlates');

  // 2) base: 'xz' + 可解析 Stud Pitch 底图（12×7 @ pitch=12）
  const tex = makeStudTextureMask({ bw: 144, bh: 84, pitch: 12, withRgba: true });
  const solPitch = solveDimensions(modelSpan, { targetXY: 2.5, targetZY: 1.46, targetXZ: 1.714 }, {
    dimsBase: 'xz',
    orthoMask: tex,
  });
  assert.equal(solPitch.targets.base, 'xz');
  assert.equal(solPitch.targets.targetXStuds, 12);
  assert.equal(solPitch.targets.targetZStuds, 7);
  assert.equal(solPitch.targets.targetYPlates, 12); // (12 / 2.5) * 2.5 = 12
  assert.equal(solPitch.studPitchEstimate.ok, true);

  // 3) 别名 'bottom_xz' + 显式 baseWidth/baseDepth
  const solAlias = solveDimensions(modelSpan, photoAspects, {
    dimsBase: 'bottom_xz',
    baseWidth: 16,
    baseDepth: 8,
  });
  assert.equal(solAlias.targets.base, 'xz');
  assert.equal(solAlias.targets.targetXStuds, 16);
  assert.equal(solAlias.targets.targetZStuds, 8);
  assert.equal(solAlias.targets.targetYPlates, 20); // (16 / 2.0) * 2.5 = 20

  // 4) 无像素峰的实心底板 → 回退 yPlates 并记录 baseFallback: 'no-pitch'
  const flat = makeStudTextureMask({ bw: 120, bh: 60, pitch: 12, notched: false, withRgba: false });
  const solFallback = solveDimensions(modelSpan, photoAspects, { dimsBase: 'xz', orthoMask: flat });
  assert.equal(solFallback.targets.base, 'yPlates');
  assert.equal(solFallback.targets.baseFallback, 'no-pitch');
  assert.equal(solFallback.targets.targetXStuds, expY.targets.targetXStuds);
});

test('M6 diagnoseConversion：dimsBase: xz 透传并写回 solvedDimensions.base 与 studPitchEstimate，默认路径零改变', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-m6-diag-'));
  const W = 320, H = 320;
  const makeSolidPng = async (rx0, ry0, rw, rh, rgb) => {
    const raw = new Uint8Array(W * H * 4);
    for (let i = 0; i < W * H; i++) { raw[i * 4] = 245; raw[i * 4 + 1] = 245; raw[i * 4 + 2] = 245; raw[i * 4 + 3] = 255; }
    for (let y = ry0; y < ry0 + rh; y++) for (let x = rx0; x < rx0 + rw; x++) {
      const o = (y * W + x) * 4;
      raw[o] = rgb[0]; raw[o + 1] = rgb[1]; raw[o + 2] = rgb[2];
    }
    return sharp(raw, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer();
  };
  // bottom 图：120×72（10×6 格，pitch=12px），内含周期底孔明暗点阵
  const botRaw = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) { botRaw[i * 4] = 245; botRaw[i * 4 + 1] = 245; botRaw[i * 4 + 2] = 245; botRaw[i * 4 + 3] = 255; }
  for (let y = 124; y < 196; y++) {
    for (let x = 100; x < 220; x++) {
      const lx = (x - 100) % 12, ly = (y - 124) % 12;
      const hole = Math.hypot(lx - 6, ly - 6) <= 3.5;
      const o = (y * W + x) * 4;
      botRaw[o] = hole ? 50 : 130; botRaw[o + 1] = hole ? 50 : 130; botRaw[o + 2] = hole ? 50 : 130;
    }
  }
  fs.writeFileSync(path.join(tmpDir, 'bottom.png'), await sharp(botRaw, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer());
  fs.writeFileSync(path.join(tmpDir, 'front.png'), await makeSolidPng(60, 120, 200, 80, [40, 60, 180])); // aspect=2.5
  fs.writeFileSync(path.join(tmpDir, 'right.png'), await makeSolidPng(100, 120, 120, 80, [40, 60, 180])); // aspect=1.5

  const baseline = readJSON('examples/cottage.brick.json');
  const pset = {
    format: 'brickbuild-photos',
    version: '0.2',
    photos: [
      { id: 'bottom', file: 'bottom.png', kind: 'bottom', azimuth: 0, elevation: -90 },
      { id: 'front', file: 'front.png', kind: 'exterior', azimuth: 0, elevation: 5 },
      { id: 'right', file: 'right.png', kind: 'exterior', azimuth: 90, elevation: 5 },
    ],
  };

  const diagDefault = await diagnoseConversion(baseline, cat, pset, tmpDir, { noRender: true });
  assert.equal(diagDefault.dimensionSolver.targets.base, 'yPlates');
  assert.equal(diagDefault.solvedDimensions.base, 'yPlates');

  const diagXz = await diagnoseConversion(baseline, cat, pset, tmpDir, { noRender: true, dimsBase: 'xz' });
  assert.equal(diagXz.solvedDimensions.base, 'xz');
  assert.equal(diagXz.solvedDimensions.studPitchEstimate?.ok, true);
  assert.equal(diagXz.solvedDimensions.xStuds, 10);
  assert.equal(diagXz.solvedDimensions.zStuds, 6);
  // xStuds=10, front aspect=2.5 => yPlates = (10 / 2.5) * 2.5 = 10
  assert.equal(diagXz.solvedDimensions.yPlates, 10);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function synthVehicleDiag(xStuds, zStuds, yPlates, extra = {}) {
  const bands = 3;
  const profile = [];
  for (let i = 0; i < bands; i++) {
    profile.push({
      band: i + 1,
      fromTopPct: +(i * 100 / bands).toFixed(1),
      toTopPct: +((i + 1) * 100 / bands).toFixed(1),
      photoRelWidth: 1,
      photoDominantColor: ['白', '灰', '灰'][i],
      photoColors: [['白', '灰', '灰'][i]],
      yPlates: [Math.round(yPlates * (1 - (i + 1) / bands)), Math.round(yPlates * (1 - i / bands))],
      deltaStuds: 0,
      thicknessMismatch: 0,
      missingColors: [],
    });
  }
  return {
    solvedDimensions: {
      xStuds, zStuds, yPlates,
      center: [xStuds / 2, zStuds / 2],
      evenCenterX: xStuds % 2 === 0,
      evenCenterZ: zStuds % 2 === 0,
      isSquare: xStuds === zStuds,
    },
    dimensionSolver: {
      targets: { base: 'xz', targetXStuds: xStuds, targetZStuds: zStuds, targetYPlates: yPlates },
      aspectRatios: { target: { xz: +(xStuds / zStuds).toFixed(3) } },
    },
    layerProfile: { bands, profile },
    symmetryDiagnosis: { symX: 1, symZ: 1, symDiag1: 0.4, symDiag2: 0.4, rot90Sym: 0.4 },
    orthoHole: { center: { present: false } },
    bottomMaskSingleConnected: true,
    prescriptions: [],
    ...extra,
  };
}

test('M7 resolveScaffoldArchetype：高塔保持 tower，扁平宽翼载具 auto 自动识别 fuselage-wing', () => {
  const tower = resolveScaffoldArchetype(synthVehicleDiag(8, 8, 21), { xStuds: 8, zStuds: 8, yPlates: 21 });
  assert.equal(tower.archetype, 'tower');

  const smallSquare = resolveScaffoldArchetype(synthVehicleDiag(6, 6, 9), { xStuds: 6, zStuds: 6, yPlates: 9 });
  assert.equal(smallSquare.archetype, 'tower');

  const shipAuto = resolveScaffoldArchetype(synthVehicleDiag(18, 8, 9), { xStuds: 18, zStuds: 8, yPlates: 9 });
  assert.equal(shipAuto.archetype, 'fuselage-wing');

  const forcedTower = resolveScaffoldArchetype(synthVehicleDiag(18, 8, 9), { xStuds: 18, zStuds: 8, yPlates: 9 }, { archetype: 'tower' });
  assert.equal(forcedTower.archetype, 'tower');

  const forcedShip = resolveScaffoldArchetype(synthVehicleDiag(8, 8, 21), { xStuds: 8, zStuds: 8, yPlates: 21 }, { archetype: 'fuselage-wing' });
  assert.equal(forcedShip.archetype, 'fuselage-wing');
});

test('M7 resolveScaffoldArchetype：高耸灯笼/站立机甲的微小折角外伸不得被误判为 fuselage-wing，真扁平飞船仍正常命中', () => {
  const mkWe = (span) => ({
    ok: true,
    sides: {
      '+x': { spanStuds: span, chordStuds: 1.3, hasSlantEdge: true },
      '-x': { spanStuds: span, chordStuds: 1.3, hasSlantEdge: true },
    },
  });
  // 灯笼（10×10×36，高耸塔体，仅 1.37 格八角折角）→ 必须保持 tower
  const lantern = resolveScaffoldArchetype(synthVehicleDiag(10, 10, 36), { xStuds: 10, zStuds: 10, yPlates: 36 }, { wingEvidence: mkWe(1.37) });
  assert.equal(lantern.archetype, 'tower');

  // 站立机甲（12×6×29，仅 1.31 格肩甲外伸）→ 必须保持 tower
  const mecha = resolveScaffoldArchetype(synthVehicleDiag(12, 6, 29), { xStuds: 12, zStuds: 6, yPlates: 29 }, { wingEvidence: mkWe(1.31) });
  assert.equal(mecha.archetype, 'tower');

  // 真实近方形平面飞船（16×16×9，双翼外伸 3.5 格）→ 仍由翼形证据命中 fuselage-wing
  const ship = resolveScaffoldArchetype(synthVehicleDiag(16, 16, 9), { xStuds: 16, zStuds: 16, yPlates: 9 }, { wingEvidence: mkWe(3.5) });
  assert.equal(ship.archetype, 'fuselage-wing');

  // 边界负例 1：中高塔（10×10×22，yPlates > 18）即使带 1.8 格斜边外伸也必须保持 tower
  const midTower = resolveScaffoldArchetype(synthVehicleDiag(10, 10, 22), { xStuds: 10, zStuds: 10, yPlates: 22 }, { wingEvidence: mkWe(1.8) });
  assert.equal(midTower.archetype, 'tower');

  // 边界负例 2：wingEvidence 缺失 hasSlantEdge（或为 undefined）不得当作斜边成立
  const missingSlant = resolveScaffoldArchetype(
    synthVehicleDiag(16, 16, 9),
    { xStuds: 16, zStuds: 16, yPlates: 9 },
    { wingEvidence: { ok: true, sides: { '+x': { spanStuds: 3.5 }, '-x': { spanStuds: 3.5 } } } },
  );
  assert.equal(missingSlant.archetype, 'tower');
  const undefSlant = resolveScaffoldArchetype(
    synthVehicleDiag(16, 16, 9),
    { xStuds: 16, zStuds: 16, yPlates: 9 },
    { wingEvidence: { ok: true, sides: { '+x': { spanStuds: 3.5, hasSlantEdge: undefined }, '-x': { spanStuds: 3.5, hasSlantEdge: undefined } } } },
  );
  assert.equal(undefSlant.archetype, 'tower');
});

test('M7 generateScaffoldCode(fuselage-wing)：4 段式脚手架语法合法、可执行、产物通过 validate(--seam-audit) 零错误零警告', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-m7-fw-'));
  for (const [X, Z, Y] of [[16, 8, 9], [11, 8, 9], [8, 6, 6], [18, 10, 12]]) {
    const diag = synthVehicleDiag(X, Z, Y);
    const plan = planScaffold(diag, { name: `ship-${X}x${Z}x${Y}`, archetype: 'fuselage-wing' });
    assert.equal(plan.archetype, 'fuselage-wing');
    const code = generateScaffoldCode(diag, {
      name: `ship-${X}x${Z}x${Y}`,
      archetype: 'fuselage-wing',
      outRel: `out/ship-${X}x${Z}x${Y}.brick.json`,
    });

    assert.match(code, /b\.alternatingCore\(/, 'Stage 1 必须包含机腹 alternatingCore');
    assert.match(code, /b\.addMirroredPair\(/, 'Stage 3 必须包含对称翼 b.addMirroredPair');
    assert.match(code, /54383\/54384/, '应包含楔形机翼候选 54383/54384');
    assert.match(code, /41769\/41770/, '应包含楔形机翼候选 41769/41770');
    assert.match(code, /11211/, 'Stage 4 应包含 11211 SNOT 接口');
    assert.match(code, /snot:\s*0/, 'Stage 4 第一层侧装件必须预置 snot: 0');
    assert.match(code, /第一层侧装必须 snot: 0/, '注释应明示 SNOT 铁律');

    const script = path.join(tmp, `ship-${X}x${Z}x${Y}.mjs`);
    const modelFile = path.join(tmp, `ship-${X}x${Z}x${Y}.brick.json`);
    fs.writeFileSync(script, code, 'utf8');
    execFileSync(process.execPath, ['--check', script], { stdio: 'pipe' });
    const out = execFileSync(process.execPath, [script, '--out', modelFile], {
      encoding: 'utf8',
      env: { ...process.env, BRICKKIT_ROOT: process.cwd() },
    });
    const runRes = JSON.parse(out.trim().split('\n').pop());
    assert.equal(runRes.ok, true);
    assert.equal(runRes.archetype, 'fuselage-wing');

    const model = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
    const v = validate(model, cat, { seamAudit: true });
    assert.equal(v.ok, true, `${X}x${Z}x${Y} validate 失败: ${JSON.stringify(v.errors)}`);
    assert.equal(v.errors.length, 0, `${X}x${Z}x${Y} 不应有 errors: ${JSON.stringify(v.errors)}`);
    assert.equal(v.warnings.length, 0, `${X}x${Z}x${Y} 不应有 seam-audit warnings: ${JSON.stringify(v.warnings)}`);
    assert.equal(v.stats.connectedComponents, 1, `${X}x${Z}x${Y} 必须为单一连通刚体`);
    assert.ok(model.parts.some((p) => p.snot === 0), '产物必须包含 snot: 0 侧装件');
    assert.ok(model.parts.some((p) => p.part === '54383' || p.part === '43722'), '产物必须包含左翼件');
    assert.ok(model.parts.some((p) => p.part === '54384' || p.part === '43723'), '产物必须包含对称右翼手性件');
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});
