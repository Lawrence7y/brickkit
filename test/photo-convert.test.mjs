import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';

import {
  initPhotoSet,
  proposeSubject,
  computeModelSpan,
  solveDimensions,
  computeLayerProfile,
  findFreeStuds,
  analyzePartPositionSymmetry,
  generatePrescriptions,
  analyzeSeamContinuity,
  diagnoseConversion,
  generateScaffoldCode,
  planScaffold,
  detectCentralHole,
  buildBaselineModel,
  tileFootprint,
  classifyLayerShape,
  SHAPE_CANDIDATE_PARTS,
} from '../src/core/photo-convert.js';
import { checkPhotos, mergeCatalogParts, validate } from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';

const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cat = {
  parts: mergeCatalogParts(
    readJSON('catalog/parts-ldraw.json').parts,
    readJSON('catalog/parts.json').parts
  ),
  colors: readJSON('catalog/colors.json').colors,
};

test('proposeSubject：干净白底+居中物体（单基准成立且未裁切）不强加截断式 subject', async () => {
  const w = 400, h = 400;
  const raw = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      if (x >= 120 && x < 280 && y >= 120 && y < 280) {
        raw[idx] = 200; raw[idx + 1] = 30; raw[idx + 2] = 30; raw[idx + 3] = 255;
      } else {
        raw[idx] = 250; raw[idx + 1] = 250; raw[idx + 2] = 250; raw[idx + 3] = 255;
      }
    }
  }
  const buf = await sharp(raw, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const subj = await proposeSubject(buf);
  assert.equal(subj, null, '干净白底单基准成立时应返回 null，不强加 subject 框');
});

test('proposeSubject：贴边杂色背景提议紧致主体框并消除 degraded', async () => {
  const w = 400, h = 400;
  const raw = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      // 居中主体：蓝色 120x160 矩形 (x: 140..260, y: 120..280)
      if (x >= 140 && x < 260 && y >= 120 && y < 280) {
        raw[idx] = 20; raw[idx + 1] = 50; raw[idx + 2] = 210; raw[idx + 3] = 255;
      } else if (x < 30 || x >= 370 || y < 30 || y >= 370) {
        // 四周外带杂色（左深灰、右亮黄、上噪点、下红斑）
        if (x < 30) {
          raw[idx] = 40; raw[idx + 1] = 40; raw[idx + 2] = 40; raw[idx + 3] = 255;
        } else if (x >= 370) {
          raw[idx] = 240; raw[idx + 1] = 220; raw[idx + 2] = 30; raw[idx + 3] = 255;
        } else if (y < 30) {
          raw[idx] = 120; raw[idx + 1] = 130; raw[idx + 2] = 120; raw[idx + 3] = 255;
        } else {
          raw[idx] = 200; raw[idx + 1] = 40; raw[idx + 2] = 40; raw[idx + 3] = 255;
        }
      } else {
        // 背景桌面：淡灰
        raw[idx] = 220; raw[idx + 1] = 220; raw[idx + 2] = 220; raw[idx + 3] = 255;
      }
    }
  }
  const buf = await sharp(raw, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const subj = await proposeSubject(buf);
  assert.ok(Array.isArray(subj), '杂色背景下应成功提议主体框');
  assert.equal(subj.length, 4, '主体框应为 [x, y, w, h]');
  const [rx, ry, rw, rh] = subj;
  assert.ok(rx <= 0.35 && rx + rw >= 0.65, `X 范围覆盖主体：rx=${rx}, rw=${rw}`);
  assert.ok(ry <= 0.30 && ry + rh >= 0.70, `Y 范围覆盖主体：ry=${ry}, rh=${rh}`);
});

test('initPhotoSet：扫描临时目录，生成合规 photoset 清单、SHA-256、宽高与机位推断', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-photo-test-'));

  // 创建测试图片
  const createImg = async (filename, color, w = 3200, h = 3200) => {
    const raw = new Uint8Array(400 * 400 * 4);
    for (let i = 0; i < 400 * 400; i++) {
      raw[i * 4] = color[0]; raw[i * 4 + 1] = color[1]; raw[i * 4 + 2] = color[2]; raw[i * 4 + 3] = 255;
    }
    const buf = await sharp(raw, { raw: { width: 400, height: 400, channels: 4 } })
      .resize(w, h)
      .jpeg()
      .toBuffer();
    fs.writeFileSync(path.join(tmpDir, filename), buf);
    return buf;
  };

  const bufFront = await createImg('front_a000_e05.jpg', [200, 200, 200]);
  const bufRight = await createImg('right_a090_e05.jpg', [180, 180, 180]);
  const bufBack = await createImg('back_a180_e05.jpg', [190, 190, 190]);
  const bufLeft = await createImg('left_a270_e05.jpg', [170, 170, 170]);
  const bufTop = await createImg('top_e90.jpg', [210, 210, 210]);
  const bufBottom = await createImg('bottom_e-90.jpg', [160, 160, 160]);

  const pset = await initPhotoSet(tmpDir, { noSubject: true });

  assert.equal(pset.format, 'brickbuild-photos');
  assert.equal(pset.version, '0.2');
  assert.equal(pset.photos.length, 6);

  // 验证每个文件的 SHA-256 和推断机位
  const pFront = pset.photos.find((p) => p.file === 'front_a000_e05.jpg');
  assert.ok(pFront);
  assert.equal(pFront.azimuth, 0);
  assert.equal(pFront.elevation, 5);
  assert.equal(pFront.kind, 'exterior');
  assert.equal(pFront.sha256, crypto.createHash('sha256').update(bufFront).digest('hex'));
  assert.equal(pFront.width, 3200);
  assert.equal(pFront.height, 3200);

  const pRight = pset.photos.find((p) => p.file === 'right_a090_e05.jpg');
  assert.equal(pRight.azimuth, 90);
  assert.equal(pRight.elevation, 5);

  const pBack = pset.photos.find((p) => p.file === 'back_a180_e05.jpg');
  assert.equal(pBack.azimuth, 180);

  const pLeft = pset.photos.find((p) => p.file === 'left_a270_e05.jpg');
  assert.equal(pLeft.azimuth, 270);

  const pTop = pset.photos.find((p) => p.file === 'top_e90.jpg');
  assert.equal(pTop.elevation, 90);

  const pBottom = pset.photos.find((p) => p.file === 'bottom_e-90.jpg');
  assert.equal(pBottom.kind, 'bottom');
  assert.equal(pBottom.elevation, -90);

  // 运行 checkPhotos
  const chk = checkPhotos(pset);
  assert.ok(chk.total === 6);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('initPhotoSet：支持参考清单继承机位与自定义属性', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-ref-test-'));
  const raw = new Uint8Array(100 * 100 * 4);
  const buf = await sharp(raw, { raw: { width: 100, height: 100, channels: 4 } }).png().toBuffer();
  fs.writeFileSync(path.join(tmpDir, 'custom_photo.png'), buf);

  const refSet = {
    format: 'brickbuild-photos',
    version: '0.2',
    photos: [
      {
        id: 'p_custom_1',
        file: 'custom_photo.png',
        kind: 'exterior',
        azimuth: 45,
        elevation: 30,
        state: 'closed',
        note: '参考机位',
      },
    ],
  };

  const pset = await initPhotoSet(tmpDir, { reference: refSet, noSubject: true });
  assert.equal(pset.photos.length, 1);
  const p = pset.photos[0];
  assert.equal(p.id, 'p_custom_1');
  assert.equal(p.azimuth, 45);
  assert.equal(p.elevation, 30);
  assert.equal(p.note, '参考机位');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('computeModelSpan：三向尺寸与真实物理跨度计算', () => {
  const cottage = readJSON('examples/cottage.brick.json');
  const span = computeModelSpan(cottage, cat);

  assert.equal(span.minX, 0);
  assert.equal(span.maxX, 8);
  assert.equal(span.xStuds, 8);
  assert.equal(span.zStuds, 8);
  assert.equal(span.yPlates, 29);
  assert.equal(span.yStuds, 11.6);
  assert.equal(span.xMm, 64);
  assert.equal(span.zMm, 64);
  assert.equal(span.yMm, 92.8);
  assert.equal(span.aspect.xy, +(8 / 11.6).toFixed(3));
});

test('solveDimensions：三向 3D 包围盒比例反解', () => {
  const modelSpan = {
    xStuds: 8,
    zStuds: 8,
    yPlates: 29,
    yStuds: 11.6,
    xMm: 64,
    zMm: 64,
    yMm: 92.8,
    aspect: { xy: 0.69, zy: 0.69, xz: 1 },
  };

  // 实拍正视目标宽高比 0.85，侧视 0.70，俯视 1.2
  const photoAspects = {
    targetXY: 0.85,
    targetZY: 0.70,
    targetXZ: 1.2,
  };

  // 以 yPlates 为基准
  const solY = solveDimensions(modelSpan, photoAspects, { base: 'yPlates' });
  assert.equal(solY.targets.targetYPlates, 29);
  assert.equal(solY.targets.deltaYPlates, 0);
  // targetX = 11.6 * 0.85 = 9.86
  assert.equal(solY.targets.targetXStuds, 9.86);
  assert.equal(solY.targets.deltaXStuds, +(9.86 - 8).toFixed(2));
  // targetZ = 11.6 * 0.70 = 8.12
  assert.equal(solY.targets.targetZStuds, 8.12);
  assert.equal(solY.targets.deltaZStuds, +(8.12 - 8).toFixed(2));

  // 以 xStuds 为基准
  const solX = solveDimensions(modelSpan, photoAspects, { base: 'xStuds' });
  assert.equal(solX.targets.targetXStuds, 8);
  assert.equal(solX.targets.deltaXStuds, 0);
  // targetYStuds = 8 / 0.85 = 9.4117 -> targetYPlates = 9.4117 * 2.5 = 23.5
  assert.equal(solX.targets.targetYPlates, 23.5);
  assert.equal(solX.targets.deltaYPlates, -5.5);
});

test('computeLayerProfile：高度分带、零件映射、相对宽度与颜色差异', () => {
  const cottage = readJSON('examples/cottage.brick.json');

  // 构建模拟的渲染与实拍掩膜
  const w = 100, h = 100;
  const rMask = new Uint8Array(w * h);
  const pMask = new Uint8Array(w * h);

  // 渲染掩膜：顶部宽度 40，底部宽度 80
  for (let y = 10; y < 90; y++) {
    const rw = Math.round(40 + (y - 10) * 0.5);
    const rx0 = 50 - Math.floor(rw / 2);
    for (let x = rx0; x < rx0 + rw; x++) rMask[y * w + x] = 1;
  }

  // 实拍掩膜：顶部宽度 60（比模型宽），底部宽度 80
  for (let y = 10; y < 90; y++) {
    const pw = Math.round(60 + (y - 10) * 0.25);
    const px0 = 50 - Math.floor(pw / 2);
    for (let x = px0; x < px0 + pw; x++) pMask[y * w + x] = 1;
  }

  const profile = computeLayerProfile(
    cottage,
    cat,
    { mask: rMask, w, h },
    { mask: pMask, w, h },
    { bands: 5 }
  );

  assert.equal(profile.length, 5);
  // 检查第 1 带（顶层）
  const band1 = profile[0];
  assert.equal(band1.band, 1);
  assert.deepEqual(band1.yPlates, [23.2, 29]);
  assert.ok(band1.parts.length > 0, '顶层应包含屋顶零件');
  assert.ok(band1.deltaStuds > 0, '实拍相对宽度大于模型，deltaStuds 应大于 0');

  // 检查第 5 带（底层）
  const band5 = profile[4];
  assert.equal(band5.band, 5);
  assert.deepEqual(band5.yPlates, [0, 5.8]);
  assert.ok(band5.parts.length > 0, '底层应包含地基零件');
});

test('findFreeStuds：准确检出模型空闲凸点与朝向', () => {
  const cottage = readJSON('examples/cottage.brick.json');
  const free = findFreeStuds(cottage, cat);
  assert.ok(free.length > 0, '小屋应有空闲凸点');

  // 验证字段完整性
  const s0 = free[0];
  assert.ok(s0.part);
  assert.ok(typeof s0.stud === 'number');
  assert.ok(typeof s0.dir === 'string');
  assert.ok(Array.isArray(s0.pos) && s0.pos.length === 3);

  // 验证按高度与方向过滤
  const topOnly = findFreeStuds(cottage, cat, { yRange: [28, 30], dir: '+y' });
  for (const s of topOnly) {
    assert.equal(s.dir, '+y');
    assert.ok(s.pos[1] >= 28 && s.pos[1] <= 30);
  }
});

test('generatePrescriptions：生成结构化、按优先级排序的改模处方', () => {
  const modelSpan = {
    xStuds: 10,
    zStuds: 10,
    yPlates: 30,
    yStuds: 12,
    aspect: { xy: 0.83, zy: 0.83, xz: 1 },
  };

  const mockProfile = [
    {
      band: 1,
      yPlates: [24, 30],
      deltaStuds: 2.5, // 严重偏窄 -> high
      missingColors: ['红'],
    },
    {
      band: 2,
      yPlates: [18, 24],
      deltaStuds: 0.2, // 匹配良好，但缺颜色 -> low/medium
      missingColors: ['蓝'],
    },
    {
      band: 3,
      yPlates: [12, 18],
      deltaStuds: -1.2, // 偏宽 -> medium
      missingColors: [],
    },
    {
      band: 4,
      yPlates: [6, 12],
      deltaStuds: 0.1, // 良好无问题 -> 不产生处方
      missingColors: [],
    },
  ];

  const mockFreeStuds = [
    { part: 'p_roof', stud: 0, partNo: '3001', color: 0, dir: '+y', pos: [2, 28, 2] },
    { part: 'p_roof', stud: 1, partNo: '3001', color: 0, dir: '+y', pos: [2, 28, 3] },
    { part: 'p_wall', stud: 0, partNo: '3001', color: 1, dir: '+y', pos: [2, 20, 2] },
    { part: 'p_mid', stud: 0, partNo: '3001', color: 2, dir: '+y', pos: [2, 15, 2] },
  ];

  const prescriptions = generatePrescriptions(mockProfile, mockFreeStuds, modelSpan);

  assert.equal(prescriptions.length, 3);
  // high 优先级排在第一
  assert.equal(prescriptions[0].priority, 'high');
  assert.equal(prescriptions[0].band, 1);
  assert.ok(prescriptions[0].issue.includes('偏窄 2.5 格'));
  assert.ok(prescriptions[0].availableParents.some((p) => p.part === 'p_roof'));

  // medium 优先级排在第二
  assert.equal(prescriptions[1].priority, 'medium');
  assert.equal(prescriptions[1].band, 3);
});

test('diagnoseConversion：纯计算/无渲染模式下完整闭环诊断', async () => {
  const cottage = readJSON('examples/cottage.brick.json');
  const photoset = readJSON('examples/cottage.photos.json');

  const diag = await diagnoseConversion(cottage, cat, photoset, 'examples', {
    noRender: true,
    bands: 5,
  });

  assert.equal(diag.ok, true);
  assert.ok(diag.modelSpan);
  assert.equal(diag.modelSpan.xStuds, 8);
  assert.equal(diag.modelSpan.yPlates, 29);

  assert.ok(diag.dimensionSolver);
  assert.ok(diag.dimensionSolver.targets);
  assert.equal(diag.dimensionSolver.targets.base, 'yPlates');

  assert.ok(diag.layerProfile);
  assert.equal(diag.layerProfile.bands5.length, 5);
  assert.equal(diag.layerProfile.bands10.length, 10);

  assert.ok(diag.freeStudsTotal > 0);
  assert.ok(Array.isArray(diag.prescriptions));
});

test('CLI 命令：photo-init 与 convert-diagnose 正确执行并输出 JSON', async () => {
  const { execFileSync } = await import('node:child_process');
  const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-cli-test-'));
  const initOut = path.join(tmpOutDir, 'init.photos.json');
  const diagOut = path.join(tmpOutDir, 'diag.json');

  // 1. photo-init
  const initStdout = execFileSync(
    process.execPath,
    ['cli/brickkit.mjs', 'photo-init', 'examples/lantern-photos-gt', '-o', initOut, '--no-subject'],
    { encoding: 'utf8' }
  );
  const initRes = JSON.parse(initStdout);
  assert.equal(initRes.ok, true);
  assert.ok(fs.existsSync(initOut));
  assert.equal(initRes.count, 4);

  // 2. convert-diagnose
  const diagStdout = execFileSync(
    process.execPath,
    [
      'cli/brickkit.mjs',
      'convert-diagnose',
      'examples/cottage.brick.json',
      '--photos',
      'examples/cottage.photos.json',
      '--dir',
      'examples',
      '--no-render',
      '-o',
      diagOut,
      '--bands',
      '5',
    ],
    { encoding: 'utf8' }
  );
  const diagRes = JSON.parse(diagStdout);
  assert.equal(diagRes.ok, true);
  assert.ok(fs.existsSync(diagOut));
  assert.ok(diagRes.dimensionSolver);
  assert.ok(diagRes.layerProfile);
  assert.ok(diagRes.prescriptions);

  fs.rmSync(tmpOutDir, { recursive: true, force: true });
});

test('computeLayerProfile + generatePrescriptions：识破“单层薄板伪装多层厚砖”（以板代砖告警）', () => {
  const cottage = readJSON('examples/cottage.brick.json');
  const w = 100, h = 100;
  const rMask = new Uint8Array(w * h);
  const pMask = new Uint8Array(w * h);

  // 实拍掩膜：底层 (y: 74..89) 整块都是宽 80 的厚砖结构
  // 渲染掩膜：底层只有 y=89 这一行是宽 80 的单层薄板，y: 74..88 只有宽 20 的细柱
  for (let y = 10; y < 90; y++) {
    const pw = 80;
    const rw = y >= 74 && y < 89 ? 20 : 80;
    for (let x = 50 - pw / 2; x < 50 + pw / 2; x++) pMask[y * w + x] = 1;
    for (let x = 50 - rw / 2; x < 50 + rw / 2; x++) rMask[y * w + x] = 1;
  }

  const profile = computeLayerProfile(cottage, cat, { mask: rMask, w, h }, { mask: pMask, w, h }, { bands: 5 });
  const botBand = profile[4];
  // 最大行宽相等（deltaStuds === 0），旧版会误判“宽度匹配良好”
  assert.equal(botBand.deltaStuds, 0);
  // 新版通过层内均宽差检出严重以板代砖
  assert.ok(botBand.thicknessMismatch > 0.4, `thicknessMismatch=${botBand.thicknessMismatch} 应显著大于 0.18`);

  const pres = generatePrescriptions(profile, [], computeModelSpan(cottage, cat));
  assert.equal(pres.length, 1);
  assert.equal(pres[0].priority, 'high');
  assert.ok(pres[0].issue.includes('以板代砖告警'));
});

test('analyzePartPositionSymmetry + generatePrescriptions：检出四向悬臂偏置（风车状不对称零件位置）', () => {
  // 模拟 v10 端盖偏置：4×4 中央平台 (x:3..6, z:3..6) 只有 z=3/z=4 挂臂，x=5..6, z=5..6 鼓包裸露
  const lopsidedModel = {
    parts: [
      { id: 'hub', part: '3031', color: 29, at: [3, 0, 3], rot: 0, step: 1 }, // 4x4 plate at x:3..6, z:3..6
      { id: 'arm_px', part: '3622', color: 29, at: [7, 1, 3], rot: 90, step: 1 }, // +X arm at z=3 (offset!)
      { id: 'arm_nx', part: '3622', color: 29, at: [0, 1, 4], rot: 90, step: 1 }, // -X arm at z=4 (offset!)
      { id: 'arm_pz', part: '3622', color: 29, at: [3, 1, 7], rot: 0, step: 1 },  // +Z arm at x=3 (offset!)
      { id: 'arm_nz', part: '3622', color: 29, at: [4, 1, 0], rot: 0, step: 1 },  // -Z arm at x=4 (offset!)
    ],
  };
  const sym = analyzePartPositionSymmetry(lopsidedModel, cat);
  assert.equal(sym.hasHorizontalAsymmetry, true);
  assert.ok(sym.symX < 0.72 || sym.symZ < 0.72, `symX=${sym.symX}, symZ=${sym.symZ} 应显著低于对称阈值`);
  assert.ok(sym.asymmetricParts.length > 0, '应定位出偏置零件 ID');

  const pres = generatePrescriptions([], [], computeModelSpan(lopsidedModel, cat), sym);
  assert.equal(pres.length, 1);
  assert.equal(pres[0].priority, 'high');
  assert.ok(pres[0].issue.includes('零件位置偏置/不对称告警'));
  assert.ok(pres[0].issue.includes('diagonalQuad'));
});

test('builder.diagonalQuad + analyzePartPositionSymmetry：检出负向悬臂起点坐标陷阱并用 diagonalQuad 自动实现双对角严格对称', async () => {
  const { createBuilder } = await import('../src/core/builder.js');
  // 1) 手写负向悬臂时漏加偏移（把 1×2 窄砖放在 x=0 / z=0 而非 x=1 / z=1）
  const trapModel = {
    parts: [
      { id: 'c1', part: '3001', color: 31, at: [3, 0, 3], rot: 0, step: 1 },
      { id: 'c2', part: '3001', color: 31, at: [3, 0, 5], rot: 0, step: 1 },
      { id: 'w1', part: '3622', color: 31, at: [7, 0, 5], rot: 0, step: 1 },
      { id: 'w2', part: '3622', color: 31, at: [0, 0, 4], rot: 0, step: 1 },
      { id: 'w3', part: '3622', color: 31, at: [5, 0, 7], rot: 90, step: 1 },
      { id: 'w4', part: '3622', color: 31, at: [4, 0, 0], rot: 90, step: 1 },
      { id: 'n_px', part: '3004', color: 31, at: [7, 3, 5], rot: 0, step: 2 },
      { id: 'n_nx_trap', part: '3004', color: 31, at: [0, 3, 4], rot: 0, step: 2 }, // 错误：放在 0 而非 1
      { id: 'n_pz', part: '3004', color: 31, at: [5, 3, 7], rot: 90, step: 2 },
      { id: 'n_nz_trap', part: '3004', color: 31, at: [4, 3, 0], rot: 90, step: 2 }, // 错误：放在 0 而非 1
    ],
  };
  const trapSym = analyzePartPositionSymmetry(trapModel, cat);
  assert.equal(trapSym.symDiag1, 1);
  assert.ok(trapSym.symDiag2 < 0.96, `symDiag2=${trapSym.symDiag2} 应反映负向悬臂起点错位`);
  assert.ok(trapSym.diagonalMismatchParts.includes('n_nx_trap'));
  const trapPres = generatePrescriptions([], [], computeModelSpan(trapModel, cat), trapSym);
  assert.equal(trapPres.length, 1);
  assert.ok(trapPres[0].issue.includes('负向悬臂起点坐标陷阱'));

  // 2) 使用 b.diagonalQuad 自动推导四向坐标：symDiag1 === 1 且 symDiag2 === 1
  const b = createBuilder({ catalog: cat });
  b.add('3001', 31, { at: [3, 0, 3], step: 1 });
  b.add('3001', 31, { at: [3, 0, 5], step: 1 });
  b.diagonalQuad('3622', 31, { at: [7, 0, 5], center: 5, step: 1 });
  b.add('3001', 31, { at: [3, 3, 3], step: 2 });
  b.add('3001', 31, { at: [3, 3, 5], step: 2 });
  b.diagonalQuad('3004', 31, { at: [7, 3, 5], center: 5, step: 2 });
  const cleanSym = analyzePartPositionSymmetry(b.model(), cat);
  assert.equal(cleanSym.symDiag1, 1);
  assert.equal(cleanSym.symDiag2, 1);
  assert.equal(cleanSym.diagonalMismatchParts.length, 0);
});

// ------------------------------------------------------------------ generateScaffoldCode / scaffold 子命令
test('tileFootprint：标准件铺满矩形（含中央孔洞）且互不重叠', () => {
  const tiles = tileFootprint({ w: 9, d: 7 });
  const occ = new Map();
  for (const t of tiles) {
    for (let z = t.z; z < t.z + t.d; z++) {
      for (let x = t.x; x < t.x + t.w; x++) {
        const k = x + ',' + z;
        assert.ok(!occ.has(k), '格子 ' + k + ' 被两块零件重复覆盖');
        occ.set(k, t.part);
      }
    }
  }
  assert.equal(occ.size, 63, '必须完整铺满 9x7 的矩形');

  const holed = tileFootprint({ w: 9, d: 9, hole: { x: 3, z: 3, w: 3, d: 3 } });
  const occ2 = new Set();
  for (const t of holed) {
    for (let z = t.z; z < t.z + t.d; z++) for (let x = t.x; x < t.x + t.w; x++) occ2.add(x + ',' + z);
  }
  assert.equal(occ2.size, 72, '中央 3x3 孔洞必须留空');
  for (let z = 3; z < 6; z++) for (let x = 3; x < 6; x++) assert.ok(!occ2.has(x + ',' + z), '孔洞格必须留空');
});

test('detectCentralHole：环状掩膜检出中央孔洞，实心/边缘凹陷掩膜不误报', () => {
  const w = 80, h = 80;
  const mk = (fn) => {
    const mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (fn(x, y)) mask[y * w + x] = 1;
    return { mask, w, h };
  };
  const ringBox = (x, y) => x >= 10 && x < 70 && y >= 10 && y < 70;
  const inner = (x, y) => x >= 30 && x < 50 && y >= 30 && y < 50;

  const ring = detectCentralHole(mk((x, y) => ringBox(x, y) && !inner(x, y)), { photoId: 'top' });
  assert.equal(ring.present, true, '环状结构应检出中央孔洞');
  assert.ok(ring.holeWFrac > 0.2 && ring.holeHFrac > 0.2, '孔洞跨度应占包围盒 20% 以上');
  assert.equal(ring.touchesEdge, false);
  assert.equal(ring.isRadial4, true, '环状结构四象限应近似均分');

  const solid = detectCentralHole(mk(ringBox));
  assert.equal(solid.present, false);
  assert.equal(solid.reason, 'solid-center');

  const notch = detectCentralHole(mk((x, y) => ringBox(x, y) && !(x >= 30 && x < 50 && y < 30)));
  assert.equal(notch.present, false, '与外轮廓连通的凹陷不算中央孔洞');
  assert.equal(notch.touchesEdge, true);
});

test('planScaffold：按求解尺寸生成分层砖层与色带（Y 片区间 / 目标宽度自底向上单调收窄）', () => {
  const diagnosis = {
    solvedDimensions: { xStuds: 10, zStuds: 10, yPlates: 21 },
    layerProfile: {
      profile: [
        { band: 1, fromTopPct: 0, toTopPct: 50, photoRelWidth: 0.5, photoDominantColor: '红' },
        { band: 2, fromTopPct: 50, toTopPct: 100, photoRelWidth: 1, photoDominantColor: '蓝' },
      ],
    },
    symmetryDiagnosis: { symX: 1, symZ: 1, symDiag1: 1, symDiag2: 1, rot90Sym: 1, bestMirrorSym: 1 },
    orthoHole: { center: { present: false } },
  };
  const plan = planScaffold(diagnosis, { name: 'unit' });
  assert.equal(plan.dims.xStuds, 10);
  assert.equal(plan.dims.yPlates, 21);
  assert.equal(plan.courses.length, 7, '21 片 = 7 层 3 片砖');
  assert.equal(plan.plates.length, 0);
  assert.ok(plan.courses[0].w >= plan.courses[plan.courses.length - 1].w, '顶层不应比底层更宽');
  assert.equal(plan.courses[0].color, 1, '底层取下半色带的蓝(1)');
  assert.equal(plan.courses[plan.courses.length - 1].color, 4, '顶层取上半色带的红(4)');
  assert.equal(plan.courses[0].pattern, 'A');
  assert.equal(plan.courses[1].pattern, 'B', '相邻砖层必须 A/B 交替错缝');
  assert.equal(plan.symmetry.mode, 'diagonalQuad', '正方形 + 偶数中心 + 对角对称 -> diagonalQuad');
  assert.ok(plan.cap, '应生成顶盖十字');
});

test('generateScaffoldCode：生成脚本语法合法、可执行、产物通过 validate', async () => {
  const { execFileSync } = await import('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-scaffold-'));
  const cottage = readJSON('examples/cottage.brick.json');
  const photoset = readJSON('examples/cottage.photos.json');
  const diag = await diagnoseConversion(cottage, cat, photoset, 'examples', { noRender: true, bands: 5 });

  const code = generateScaffoldCode(diag, {
    name: 'unit-scaffold',
    outRel: 'out/unit-scaffold.brick.json',
    sources: { photos: 'examples/cottage.photos.json', model: 'examples/cottage.brick.json' },
  });

  assert.ok(code.startsWith('#!/usr/bin/env node'), '脚手架应带 shebang');
  assert.ok(code.includes('createBuilder({'), '应包含 createBuilder 初始化');
  assert.ok(code.includes("catalog', 'parts.json'"), '应从仓库目录加载零件表');
  assert.ok(code.includes('b.assert();'), '应自动附 b.assert()');
  assert.ok(code.includes('b.save(outFile)'), '应自动附 b.save(...)');
  assert.ok(/b[.](diagonalQuad|orthoQuad|mirror[(])/.test(code), '应预填对称模板调用');
  assert.ok(code.includes('const COURSES = ['), '应输出分层砖层骨架');
  assert.ok(/y\[\d+[.][.]\d+[)]/.test(code), '每层应标注 Y 片区间');

  const script = path.join(tmp, 'unit-scaffold.mjs');
  const modelFile = path.join(tmp, 'unit-scaffold.brick.json');
  fs.writeFileSync(script, code, 'utf8');
  execFileSync(process.execPath, ['--check', script], { stdio: 'pipe' });
  const runOut = execFileSync(process.execPath, [script, '--out', modelFile], {
    encoding: 'utf8',
    env: { ...process.env, BRICKKIT_ROOT: process.cwd() },
  });
  const runRes = JSON.parse(runOut.trim().split('\n').pop());
  assert.equal(runRes.ok, true);
  assert.ok(runRes.parts > 0);
  assert.ok(fs.existsSync(modelFile));

  const model = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
  const res = validate(model, cat);
  assert.equal(res.errors.length, 0, '脚手架产物不应有校验错误：' + JSON.stringify(res.errors.slice(0, 3)));

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('CLI scaffold：带参考模型与纯照片两种模式都能跑通 check/执行/validate 全链条', async () => {
  const { execFileSync } = await import('node:child_process');
  fs.mkdirSync('out', { recursive: true });
  const outScript = 'out/scaffold-lantern-test.mjs';
  const outModel = 'out/scaffold-lantern-test.brick.json';

  const stdout = execFileSync(process.execPath, [
    'cli/brickkit.mjs', 'scaffold',
    '--photos', 'examples/lantern.photos.gt.json',
    '--dir', 'examples/lantern-photos-gt',
    '-m', 'examples/lantern.reconstructed.v9.brick.json',
    '-o', outScript,
  ], { encoding: 'utf8' });
  const res = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'with-model');
  assert.ok(res.dimensions.xStuds >= 2 && res.dimensions.yPlates >= 2);
  assert.ok(fs.existsSync(outScript));

  execFileSync(process.execPath, ['--check', outScript], { stdio: 'pipe' });
  execFileSync(process.execPath, [outScript], { stdio: 'pipe' });
  assert.ok(fs.existsSync(outModel));
  const v = validate(JSON.parse(fs.readFileSync(outModel, 'utf8')), cat);
  assert.equal(v.ok, true);
  assert.equal(v.errors.length, 0);

  const poStdout = execFileSync(process.execPath, [
    'cli/brickkit.mjs', 'scaffold',
    '--photos', 'examples/lantern.photos.gt.json',
    '--dir', 'examples/lantern-photos-gt',
    '-o', 'out/scaffold-photo-only.mjs',
    '--dims', '10x10x30',
  ], { encoding: 'utf8' });
  const po = JSON.parse(poStdout.trim().split('\n').pop());
  assert.equal(po.ok, true);
  assert.equal(po.mode, 'photo-only');
  assert.deepEqual(po.dimensions, { xStuds: 10, zStuds: 10, yPlates: 30 });
  execFileSync(process.execPath, ['--check', 'out/scaffold-photo-only.mjs'], { stdio: 'pipe' });
  execFileSync(process.execPath, ['out/scaffold-photo-only.mjs'], { stdio: 'pipe' });
  const poVal = validate(JSON.parse(fs.readFileSync('out/scaffold-photo-only.brick.json', 'utf8')), cat);
  assert.equal(poVal.ok, true);
  assert.equal(poVal.errors.length, 0);
});

// ---------------------------------------------------------------- P1 脚手架契约补强

/** 构造一份最小可用 diagnosis（5 条色带 + 指定对称指标），避免每个用例都跑完整 diagnoseConversion */
function synthDiagnosis({ xStuds = 8, zStuds = 8, yPlates = 21, bands = 5, sym = {}, radial4 = false, prescriptions = [] } = {}) {
  const profile = [];
  for (let i = 0; i < bands; i++) {
    profile.push({
      band: i + 1,
      fromTopPct: +(i * 100 / bands).toFixed(1),
      toTopPct: +((i + 1) * 100 / bands).toFixed(1),
      photoRelWidth: +(1 - i * 0.08).toFixed(3),
      photoDominantColor: ['红', '蓝', '绿', '橙黄', '白'][i % 5],
      photoColors: [['红', '蓝', '绿', '橙黄', '白'][i % 5]],
      yPlates: [Math.round(yPlates * (1 - (i + 1) / bands)), Math.round(yPlates * (1 - i / bands))],
      deltaStuds: i % 2 === 0 ? 1.5 : 0,
      thicknessMismatch: i % 2 === 0 ? 0.4 : 0,
      missingColors: i % 2 === 0 ? ['蓝'] : [],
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
      targets: {
        base: 'yPlates',
        targetXStuds: xStuds + 0.24,
        targetZStuds: zStuds - 0.31,
        targetYPlates: yPlates,
      },
    },
    layerProfile: { bands, profile },
    symmetryDiagnosis: sym,
    orthoHole: { center: { present: false }, top: { present: false, isRadial4: radial4 } },
    prescriptions,
  };
}

/** 去掉行注释后的可执行代码（用于判断模板是真调用还是仅注释示例） */
const stripLineComments = (code) => code.split('\n')
  .map((line) => line.replace(/^\s*\/\/.*$/, ''))
  .join('\n');

test('generateScaffoldCode 产物契约：每个 band 一块注释，同时含 y[a..b] 片区间 / 目标格数 / LDraw 色号 / 候选零件号', () => {
  const diag = synthDiagnosis({
    xStuds: 8, zStuds: 8, yPlates: 21,
    sym: { symX: 1, symZ: 1, symDiag1: 1, symDiag2: 1, rot90Sym: 1 },
  });
  const code = generateScaffoldCode(diag, { name: 'contract', outRel: 'out/contract.brick.json' });

  // ① 初始化 / 收尾四件套
  assert.ok(/^const b = createBuilder\(\{/m.test(code), '应包含 createBuilder 初始化');
  assert.ok(/readJson\(path\.join\(ROOT, 'catalog', 'parts\.json'\)\)\.parts/.test(code), 'A1：应从 ROOT 解析 catalog/parts.json');
  assert.ok(/BRICKKIT_ROOT/.test(code), 'A1：应支持 BRICKKIT_ROOT 覆盖仓库根');
  assert.ok(/^\s*b\.assert\(\);\s*$/m.test(code), 'A4：应自动附 b.assert()');
  assert.ok(/const saved = b\.save\(outFile\);/.test(code), 'A4：应自动附 b.save(outFile)');
  assert.ok(/argOf\("model-out"\) \|\| argOf\("out"\)/.test(code), 'A4：b.save 路径应可被 --model-out / --out 覆盖');

  // ② 每条 band 必须有一块注释，且三要素齐全
  const bandRe = /^\/\/\s+band\s+(\d+)\s+y\[(\d+)\.\.(\d+)\]\s+片\s+目标宽\s+(\d+)\/(\d+)\s+格\s+主色\s+(\d+)\((.+?)\)/gm;
  const hits = [...code.matchAll(bandRe)];
  assert.equal(hits.length, diag.layerProfile.profile.length,
    `band 注释数量应等于 layerProfile.profile 条数（实际 ${hits.length}）`);
  const profile = diag.layerProfile.profile;
  hits.forEach((m, i) => {
    const [, bandNo, y0, y1, w, X, color, colorName] = m;
    assert.equal(Number(bandNo), profile[i].band, `第 ${i + 1} 块注释的 band 号应与 profile 顺序一致`);
    assert.ok(Number(y1) > Number(y0), '片区间必须递增：' + m[0]);
    assert.ok(Number(w) >= 2 && Number(w) <= Number(X), '目标格数必须落在 [2, X]：' + m[0]);
    assert.ok(Number(color) >= 0, '必须给出数值 LDraw 色号：' + m[0]);
    assert.ok(colorName && !/^未识别$/.test(colorName), 'band ' + bandNo + ' 应带真实色名（合成诊断都有主色）');
  });

  // ③ 候选零件号（A2）：band 级别的候选行数量必须与色带数一致
  const candidateHits = code.match(/^\/\/\s+候选砖（宽度 ≤ \d+ 格，可直接替换占位砖号）：\d{4,5}\(/gm) || [];
  assert.equal(candidateHits.length, profile.length, '每个 band 都应给出候选零件号');
  assert.ok(/3001\(4×2\)/.test(code), '候选零件应带真实尺寸，如 3001(4×2)');
  const courseCandidateHits = code.match(/^\s+\/\/\s+候选砖号（宽 ≤ \d+ 格）：\d{4,5}/gm) || [];
  assert.ok(courseCandidateHits.length >= 1, '每个砖层也应给出候选砖号');
  assert.ok(/candidateParts: \["\d{4,5}"/.test(code), 'COURSES 数据字段应带候选砖号数组');

  // ④ 分层砖层骨架
  assert.ok(/^const COURSES = \[$/m.test(code), '应输出 COURSES 骨架');
  const courseComments = code.match(/^\s+\/\/ 层 layer\d+ \| y\[\d+\.\.\d+\) 片 \| 实拍带宽 \d+x\d+ 格 \| LDraw 主色 \d+\(.+?\)/gm) || [];
  assert.ok(courseComments.length >= 1, '砖层注释应含 y[a..b) 片区间 + 带宽格数 + 色号');

  // ⑤ 对称模板：偶数中心 + 正方形 + 对角对称 -> diagonalQuad 真调用
  assert.ok(/^\s*b\.diagonalQuad\(c\.cap\.part/m.test(code), '偶数中心正方形应对角四臂模板（非注释）');
  assert.ok(/^\s*b\.orthoQuad\(c\.cap\.part/m.test(code) || /^\s*b\.mirror\(\[src\.id\]/m.test(code),
    '生成脚本应内置其余模板分支');

  // ⑥ 尺寸来源注释（--dims 时明确说明覆盖关系）
  assert.ok(/const SOLVED = \{"xStuds":8,"zStuds":8,"yPlates":21\};/.test(code), 'SOLVED 应写入实际采用的整数尺寸');
  assert.ok(/const SOLVED_RAW = \{"xStuds":8\.24,"zStuds":7\.69,"yPlates":21\};/.test(code),
    'SOLVED_RAW 应记录诊断反解的浮点值，便于核对取整差异');
});

test('planScaffoldSymmetry：中心奇偶与正方形性驱动模板选择（偶数中心 diagonalQuad / 同奇偶 orthoQuad / 奇偶不一致 mirror）', () => {
  const full = { symX: 1, symZ: 1, symDiag1: 1, symDiag2: 1, rot90Sym: 1, bestMirrorSym: 1 };

  // ① 正方形 + 偶数中心 -> diagonalQuad（D_2 对角双轴）
  const even = planScaffold(normalizeFor(8, 8, full), { name: 'even' });
  assert.equal(even.symmetry.mode, 'diagonalQuad');
  assert.equal(even.symmetry.evenCenterX, true);
  assert.equal(even.symmetry.evenCenterZ, true);
  assert.match(even.symmetry.reason, /偶数格/);
  assert.equal(even.cap.mode, 'diagonalQuad', '偶数中心正方形应真的用 diagonalQuad 落位');

  // ② 正方形 + 奇数中心 -> orthoQuad（C4；半整数中心仍映射回整数格）
  const odd = planScaffold(normalizeFor(7, 7, full), { name: 'odd' });
  assert.equal(odd.symmetry.mode, 'orthoQuad', '奇数中心正方形不能选 diagonalQuad（四臂会差 1 格）');
  assert.equal(odd.cap.mode, 'orthoQuad');
  assert.match(odd.symmetry.reason, /奇数格/);

  // ③ 非正方形 + 偶数中心 -> orthoQuad（对角镜像要求 X=Z）
  const rect = planScaffold(normalizeFor(8, 10, full), { name: 'rect' });
  assert.equal(rect.symmetry.mode, 'orthoQuad', '非正方形不能选 diagonalQuad');
  assert.match(rect.symmetry.reason, /非正方形/);

  // ④ X/Z 中心奇偶不一致（7×8，cx=3.5、cz=4）-> 90° 旋转必差 1 格，退回 mirror
  const mixed = planScaffold(normalizeFor(7, 8, full), { name: 'mixed' });
  assert.equal(mixed.symmetry.evenCenterX, false);
  assert.equal(mixed.symmetry.evenCenterZ, true);
  assert.equal(mixed.symmetry.mode, 'mirror', '奇偶不一致时四臂 90° 旋转会风车偏置，必须退回 mirror');
  assert.match(mixed.symmetry.reason, /奇偶不一致/);
  assert.equal(mixed.cap.mode, 'mirror');

  // ⑤ 无旋转/对角对称、仅左右镜像 -> mirror
  const onlyMirror = planScaffold(normalizeFor(8, 8, { symX: 0.95, symZ: 0.95, symDiag1: 0.4, symDiag2: 0.4, rot90Sym: 0.3 }), { name: 'm' });
  assert.equal(onlyMirror.symmetry.mode, 'mirror');

  // ⑥ 什么都不成立 -> none
  const none = planScaffold(normalizeFor(8, 8, { symX: 0.2, symZ: 0.2, symDiag1: 0.1, symDiag2: 0.1, rot90Sym: 0.1 }), { name: 'n' });
  assert.equal(none.symmetry.mode, 'none');

  // ⑦ 显式 --symmetry 覆盖时，reason 说明是强制指定
  const forced = planScaffold(normalizeFor(7, 8, full), { name: 'f', symmetry: 'orthoQuad' });
  assert.equal(forced.symmetry.mode, 'orthoQuad');
  assert.match(forced.symmetry.reason, /--symmetry 显式指定/);

  // 构造：在指定 X/Z 下把 dims 写成 solvedDimensions（不经过照片诊断）
  function normalizeFor(xStuds, zStuds, sym) {
    return {
      solvedDimensions: {
        xStuds, zStuds, yPlates: 21,
        center: [xStuds / 2, zStuds / 2],
        evenCenterX: xStuds % 2 === 0,
        evenCenterZ: zStuds % 2 === 0,
        isSquare: xStuds === zStuds,
      },
      layerProfile: {
        profile: [
          { band: 1, fromTopPct: 0, toTopPct: 50, photoRelWidth: 1, photoDominantColor: '蓝' },
          { band: 2, fromTopPct: 50, toTopPct: 100, photoRelWidth: 1, photoDominantColor: '红' },
        ],
      },
      symmetryDiagnosis: sym,
      orthoHole: { center: { present: false } },
    };
  }
});

test('奇数中心 7x7 脚手架：orthoQuad 四臂落整数格，脚本可执行且产物通过 validate', async () => {
  const { execFileSync } = await import('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-scaffold-'));
  const diag = synthDiagnosis({
    xStuds: 7, zStuds: 7, yPlates: 21,
    sym: { symX: 1, symZ: 1, symDiag1: 1, symDiag2: 1, rot90Sym: 1, bestMirrorSym: 1 },
  });
  const plan = planScaffold(diag, { name: 'odd7' });
  assert.equal(plan.symmetry.mode, 'orthoQuad');
  assert.equal(plan.cap.center[0] % 1 !== 0, true, '7 格中心应为半整数 3.5');

  const code = generateScaffoldCode(diag, { name: 'odd7', outRel: 'out/odd7.brick.json' });
  // 四臂坐标必须全为整数格（builder orthoQuad 内部保证；此处确认模板没被降级成注释）
  assert.ok(/^\s*b\.orthoQuad\(c\.cap\.part/m.test(stripLineComments(code)),
    '7x7 奇数中心应产生真的 orthoQuad 调用');

  const script = path.join(tmp, 'odd7.mjs');
  const modelFile = path.join(tmp, 'odd7.brick.json');
  fs.writeFileSync(script, code, 'utf8');
  execFileSync(process.execPath, ['--check', script], { stdio: 'pipe' });
  const runOut = execFileSync(process.execPath, [script, '--out', modelFile], {
    encoding: 'utf8',
    env: { ...process.env, BRICKKIT_ROOT: process.cwd() },
  });
  assert.equal(JSON.parse(runOut.trim().split('\n').pop()).ok, true);

  const model = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
  for (const p of model.parts) {
    for (const v of p.at) assert.ok(Number.isInteger(v), `${p.id}(${p.part}) 的 at 必须是整数格，收到 ${JSON.stringify(p.at)}`);
  }
  const res = validate(model, cat);
  assert.equal(res.errors.length, 0, '奇数中心脚手架不应有校验错误：' + JSON.stringify(res.errors.slice(0, 3)));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('scaffold 产物：不依赖 cwd 能在仓库任意子目录运行；仓库外给出中文报错而不是 ERR_MODULE_NOT_FOUND', async () => {
  const { execFileSync, spawnSync } = await import('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-scaffold-'));
  const diag = synthDiagnosis({ xStuds: 6, zStuds: 6, yPlates: 9, sym: { symX: 1, symZ: 1, symDiag1: 1, symDiag2: 1, rot90Sym: 1 } });
  const code = generateScaffoldCode(diag, { name: 'cwdprobe', outRel: 'out/cwdprobe.brick.json' });

  // ① 放进仓库内两层深的新子目录，从仓库外的 cwd 启动（不设 BRICKKIT_ROOT）
  const inRepoDir = path.join('out', 'p1-cwd-probe', String(Date.now()));
  fs.mkdirSync(inRepoDir, { recursive: true });
  const inRepoScript = path.join(inRepoDir, 'cwdprobe.mjs');
  const inRepoModel = path.join(inRepoDir, 'cwdprobe.brick.json');
  fs.writeFileSync(inRepoScript, code, 'utf8');
  const envNoRoot = { ...process.env };
  delete envNoRoot.BRICKKIT_ROOT;
  const runOut = execFileSync(process.execPath, [path.resolve(inRepoScript), '--out', path.resolve(inRepoModel)], {
    encoding: 'utf8', cwd: os.tmpdir(), env: envNoRoot,
  });
  const runRes = JSON.parse(runOut.trim().split('\n').pop());
  assert.equal(runRes.ok, true, '仓库内任意子目录的脚本应能从任意 cwd 运行成功');
  assert.ok(fs.existsSync(inRepoModel));
  assert.equal(validate(JSON.parse(fs.readFileSync(inRepoModel, 'utf8')), cat).errors.length, 0);
  fs.rmSync(path.join('out', 'p1-cwd-probe'), { recursive: true, force: true });

  // ② 复制到仓库外执行 -> 非 0 退出 + 中文错误 + 不是 ERR_MODULE_NOT_FOUND
  const outside = path.join(tmp, 'outside.mjs');
  fs.writeFileSync(outside, code, 'utf8');
  const bad = spawnSync(process.execPath, [outside], { encoding: 'utf8', cwd: tmp, env: envNoRoot });
  assert.notEqual(bad.status, 0, '仓库外执行必须非 0 退出');
  const errText = (bad.stderr || '') + (bad.stdout || '');
  assert.match(errText, /brickkit 仓库|BRICKKIT_ROOT/, '应给出中文仓库根提示');
  assert.doesNotMatch(errText, /ERR_MODULE_NOT_FOUND/, '不应以模块解析错误收场');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('scaffold --dims：纯照片模式下 solvedDimensions 与 --dims 完全一致，且脚本可执行并通过 validate', async () => {
  const { execFileSync } = await import('node:child_process');
  fs.mkdirSync('out', { recursive: true });
  const script = 'out/p1-dims-probe.mjs';
  const model = 'out/p1-dims-probe.brick.json';
  const stdout = execFileSync(process.execPath, [
    'cli/brickkit.mjs', 'scaffold',
    '--photos', 'examples/lantern.photos.gt.json',
    '--dir', 'examples/lantern-photos-gt',
    '-o', script,
    '--dims', '10x10x30',
  ], { encoding: 'utf8' });
  const res = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'photo-only');
  assert.deepEqual(res.dimensions, { xStuds: 10, zStuds: 10, yPlates: 30 });
  assert.deepEqual(res.dimsSpecified, { xStuds: 10, zStuds: 10, yPlates: 30 });

  const code = fs.readFileSync(script, 'utf8');
  assert.match(code, /const SOLVED = \{"xStuds":10,"zStuds":10,"yPlates":30\};/,
    '产物 SOLVED 必须与 --dims 逐字段一致');
  assert.match(code, /--dims 显式指定/, '脚本头注释应说明尺寸由 --dims 指定');
  assert.match(code, /const SOLVED_RAW = \{/, '应保留诊断反解浮点值作对照（取整差异有注释说明）');

  execFileSync(process.execPath, ['--check', script], { stdio: 'pipe' });
  execFileSync(process.execPath, [script], { stdio: 'pipe' });
  const v = validate(JSON.parse(fs.readFileSync(model, 'utf8')), cat);
  assert.equal(v.ok, true);
  assert.equal(v.errors.length, 0);
});

test('scaffold -m：prescriptions 内联为逐条 TODO 块，含层厚告警原文 / module 定位 / 颜色候选 / 可用父件', async () => {
  const { execFileSync } = await import('node:child_process');
  fs.mkdirSync('out', { recursive: true });
  const script = 'out/p1-rx-probe.mjs';
  const stdout = execFileSync(process.execPath, [
    'cli/brickkit.mjs', 'scaffold',
    '--photos', 'examples/lantern.photos.gt.json',
    '--dir', 'examples/lantern-photos-gt',
    '-m', 'examples/lantern.reconstructed.v9.brick.json',
    '-o', script,
  ], { encoding: 'utf8' });
  const res = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(res.ok, true);
  assert.ok(res.prescriptions > 0, 'v9 模型应产出改模处方');

  const code = fs.readFileSync(script, 'utf8');
  const todoBlocks = code.match(/^\/\/ ===== TODO\[(HIGH|MEDIUM|LOW)\] 层 /gm) || [];
  assert.equal(todoBlocks.length, Math.min(res.prescriptions, 12),
    `TODO 块数量应与 prescriptions 条数一致（prescriptions=${res.prescriptions}）`);
  // 实跑产物里 v9 的处方文案是【以板代砖告警】
  assert.match(code, /【以板代砖告警】/, '应内联 convert-diagnose 的层厚告警原文');
  assert.match(code, /实拍层内均宽比/, '应保留处方原文的关键判据');
  assert.match(code, /\/\/\s+对应 module：layer\d+\(y\[\d+\.\.\d+\)/, '每条处方应指向具体 COURSES module');
  assert.match(code, /\/\/\s+宽度修正：实拍相对模型 偏宽 \+/, '应给出宽度修正方向与格数');
  assert.match(code, /\/\/\s+层厚修正：thicknessMismatch=/, '应给出层厚修正建议');
  assert.match(code, /\/\/\s+缺失实拍颜色：.+(?:LDraw 候选)/, '缺失颜色应带 LDraw 色号候选');
  assert.match(code, /\/\/\s+可用父件（空闲凸点，可直接 on\/stud 扣装）：\w+\(\w+\/色\d+, 凸点#/, '应列出可用父件与凸点号');
});

test('scaffold 错误路径：缺 --photos / --dims 格式非法 / -m 文件不存在 均非 0 退出并有中文提示', async () => {
  const { spawnSync } = await import('node:child_process');
  const run = (argv) => spawnSync(process.execPath, ['cli/brickkit.mjs', 'scaffold', ...argv], { encoding: 'utf8' });
  const text = (r) => (r.stdout || '') + (r.stderr || '');

  const noPhotos = run(['--dir', 'examples/lantern-photos-gt', '-o', 'out/p1-err.mjs']);
  assert.notEqual(noPhotos.status, 0);
  assert.match(text(noPhotos), /缺少 --photos/);

  const noDir = run(['--photos', 'examples/lantern.photos.gt.json', '-o', 'out/p1-err.mjs']);
  assert.notEqual(noDir.status, 0);
  assert.match(text(noDir), /缺少 --dir/);

  const badDims = run([
    '--photos', 'examples/lantern.photos.gt.json', '--dir', 'examples/lantern-photos-gt',
    '-o', 'out/p1-err.mjs', '--dims', '10x10',
  ]);
  assert.notEqual(badDims.status, 0);
  assert.match(text(badDims), /--dims 格式非法/);
  assert.match(text(badDims), /10x10x30/, '错误提示应给出正确格式示例');

  const missingModel = run([
    '--photos', 'examples/lantern.photos.gt.json', '--dir', 'examples/lantern-photos-gt',
    '-m', 'examples/__no_such_model__.brick.json', '-o', 'out/p1-err.mjs',
  ]);
  assert.notEqual(missingModel.status, 0);
  assert.match(text(missingModel), /ENOENT|不存在|no such file/, '缺文件应明确报错');

  const missingPhotoDir = run([
    '--photos', 'examples/lantern.photos.gt.json', '--dir', 'examples/__no_such_dir__', '-o', 'out/p1-err.mjs',
  ]);
  assert.notEqual(missingPhotoDir.status, 0);
  assert.match(text(missingPhotoDir), /照片目录不存在|缺少 --dir/);
});

test('scaffold -h：打印本条用法且不落盘、不误报缺参', async () => {
  const { spawnSync } = await import('node:child_process');
  const helpFile = 'out/p1-help-probe.mjs';
  fs.rmSync(helpFile, { force: true });
  const r = spawnSync(process.execPath, ['cli/brickkit.mjs', 'scaffold', '-h'], { encoding: 'utf8' });
  assert.equal(r.status, 0, 'scaffold -h 应以 0 退出');
  const res = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(res.ok, true);
  assert.equal(res.command, 'scaffold');
  assert.match(res.usage, /scaffold --photos/);
  assert.match(res.usage, /--dims/);
  assert.ok(res.args['--model-out'], '用法应列出 --model-out');
  assert.doesNotMatch(r.stdout, /缺少 --photos/, '不应把 -h 当成缺参');
  assert.equal(fs.existsSync(helpFile), false);
  // 顶层 help 仍列出 scaffold
  const top = spawnSync(process.execPath, ['cli/brickkit.mjs', 'help'], { encoding: 'utf8' });
  assert.equal(top.status, 0);
  assert.match(top.stdout, /^\s+scaffold --photos/m, '顶层 help 必须列出 scaffold 用法行');
});

// ---------------------------------------------------------------- P6 砖缝识别与错缝脚手架升级

/** 构造一份带接缝风险的 diagnosis（8×8 正方形 + 偶数中心 -> diagonalQuad 顶盖 + interlockedCross）。
 *  注意：函数声明在文件末尾也没问题——这些 test() 回调在整文件求值之后才执行。
 *
 *  photoRelWidth 必须**全层等宽**（=1）：synthDiagnosis 的默认剖面是自底向上单调收窄，
 *  顶层 w 会掉到 6 格而 z 向仍是 8 格 → 顶盖平台 pw≠pd → interlockedCross（正方核）不可用、
 *  interlock 退化为 null，本用例就永远走不到主分支。 */
function synthSeamDiagnosis() {
  const diag = synthDiagnosis({
    xStuds: 8, zStuds: 8, yPlates: 21,
    sym: { symX: 1, symZ: 1, symDiag1: 1, symDiag2: 1, rot90Sym: 1, bestMirrorSym: 1 },
  });
  for (const b of diag.layerProfile.profile) b.photoRelWidth = 1;
  diag.seamDiagnosis = {
    hasDetachedCantilevers: true,
    hasVerticalThroughSeams: true,
    detachedPairs: [
      { a: 'p1', b: 'p2', seamAxis: 'x', seamCoord: 4, yRange: [9, 12], localPathHops: null },
    ],
    throughSeams: [
      { axis: 'x', coord: 4, y0: 9, y1: 12, partIds: ['p1', 'p2'] },
    ],
    window: 6,
  };
  return diag;
}

/** 中心 4×4 核（两块 2×4）+ 四向 1 格宽悬臂，臂**不穿芯**（只在核外贴边顶住）。
 *  借助底座+5 根立柱抬离地面（y=13..16），使远端绕行路径超出 ±6 片局部窗口（M10 口径统一后
 *  groundY=0 底座平铺不再误报悬臂断连）：外臂与中心核在交界面上没有任何跨缝件，实物一掰就散。 */
function buildDetachedCantilever() {
  const b = createBuilder({ catalog: cat });
  // 底座与桥接板（y=0..2）将 5 根立柱连成单一刚体
  b.add('3031', 0, { at: [3, 0, 3], step: 1 });              // 中心 4×4 板 [3,7)×[3,7)
  b.add('3623', 0, { at: [0, 0, 4], step: 1 });              // -x 1×3 板 [0,3)×[4,5)
  b.add('3623', 0, { at: [7, 0, 5], step: 1 });              // +x 1×3 板 [7,10)×[5,6)
  b.add('3623', 0, { at: [5, 0, 7], rot: 90, step: 1 });     // +z 1×3 板 [5,6)×[7,10)
  b.add('3623', 0, { at: [4, 0, 0], rot: 90, step: 1 });     // -z 1×3 板 [4,5)×[0,3)
  b.add('3023', 0, { at: [2, 1, 4], step: 2 });              // -x 桥接 [2,4)×[4,5)
  b.add('3023', 0, { at: [6, 1, 5], step: 2 });              // +x 桥接 [6,8)×[5,6)
  b.add('3023', 0, { at: [5, 1, 6], rot: 90, step: 2 });     // +z 桥接 [5,6)×[6,8)
  b.add('3023', 0, { at: [4, 1, 2], rot: 90, step: 2 });     // -z 桥接 [4,5)×[2,4)
  // 5 根立柱（y=1..13，共 4 层砖 = 12 片，远超 ±6 片窗口）
  for (let i = 0; i < 4; i++) {
    const y = 1 + i * 3;
    const s = 3 + i;
    b.add('3003', 0, { at: [4, y, 4], step: s });
    b.add('3005', 0, { at: [0, y, 4], step: s });
    b.add('3005', 0, { at: [9, y, 5], step: s });
    b.add('3005', 0, { at: [5, y, 9], step: s });
    b.add('3005', 0, { at: [4, y, 0], step: s });
  }
  b.add('3001', 0, { at: [3, 13, 3], step: 7 });            // 核 [3,7) × [3,5)
  b.add('3001', 0, { at: [3, 13, 5], step: 7 });            // 核 [3,7) × [5,7)
  b.add('3622', 0, { at: [7, 13, 5], step: 8 });            // +x 臂 [7,10) × [5,6)
  b.add('3622', 0, { at: [0, 13, 4], step: 8 });            // -x 臂 [0,3) × [4,5)
  b.add('3622', 0, { at: [5, 13, 7], rot: 90, step: 8 });   // +z 臂 [5,6) × [7,10)
  b.add('3622', 0, { at: [4, 13, 0], rot: 90, step: 8 });   // -z 臂 [4,5) × [0,3)
  return b;
}

test('seamDiagnosis：中心核 + 未咬合悬臂（仅靠远端绕行）应检出 hasDetachedCantilevers 并给出高优先级处方', () => {
  const b = buildDetachedCantilever();
  b.assert();
  const model = b.model();

  const seam = analyzeSeamContinuity(model, cat);
  assert.equal(seam.hasDetachedCantilevers, true,
    `未咬合悬臂必须被检出，实际：${JSON.stringify(seam.detachedPairs.slice(0, 3))}`);
  assert.equal(seam.window, 6, '默认局部窗口应为 ±6 片');
  assert.ok(seam.detachedPairs.length >= 4, `四条臂各至少一组断连，实际 ${seam.detachedPairs.length}`);
  for (const d of seam.detachedPairs) {
    assert.ok(typeof d.a === 'string' && typeof d.b === 'string', 'detachedPairs 必须给 a/b 零件 id');
    assert.ok(d.seamAxis === 'x' || d.seamAxis === 'z', `seamAxis 必须是 x/z，实际 ${d.seamAxis}`);
    assert.equal(typeof d.seamCoord, 'number', 'seamCoord 必须是数字');
    assert.ok(Array.isArray(d.yRange) && d.yRange.length === 2, 'yRange 必须是 [lo,hi]');
    // 必须**排除 A—B 自身接缝边**后再算跳数：否则恒为 1，指标失效
    assert.ok(d.localPathHops === null || d.localPathHops >= 3,
      `局部跳数必须 ≥3 或不可达（2 = 有跨缝件，属正常），实际 ${d.localPathHops}`);
  }

  // 处方：high 优先级 + 真实 y 区间 + 点名 interlockedCross
  const seamRx = generatePrescriptions([], [], computeModelSpan(model, cat), null, seam)
    .filter((p) => /【悬臂断连\/垂直通缝告警】/.test(p.issue));
  assert.equal(seamRx.length, 1, '应恰好一条接缝处方');
  const rx = seamRx[0];
  assert.equal(rx.priority, 'high');
  assert.ok(Array.isArray(rx.layerRange) && rx.layerRange.length === 2);
  assert.ok(rx.layerRange[1] > rx.layerRange[0], `layerRange 必须 lo<hi，实际 ${JSON.stringify(rx.layerRange)}`);
  assert.match(rx.issue, /interlockedCross/);
  assert.match(rx.issue, /mode: 'penetrate' \| 'cap'/);
  for (const k of ['layerRange', 'band', 'issue', 'targetDeltaStuds', 'thicknessMismatch', 'missingColors', 'availableParents', 'freeStudsCount', 'freeStuds']) {
    assert.ok(Object.prototype.hasOwnProperty.call(rx, k), `处方必须复用既有字段结构，缺 ${k}`);
  }
});

test('seamDiagnosis：v10 真实缺陷（顶盖无跨缝件）报检，diagonalQuad + 跨缝板的合成对称模型不误报', () => {
  // 负样本用**固化的缺陷快照**（P7 修复前的 81 件版本），而不是当前的 examples/lantern.reconstructed.v10。
  // P7 已用 b.interlockedCross 把顶盖改成穿芯咬合，当前 v10 的 detachedPairs 已归零；
  // 若这里继续指向当前 v10，「把缺陷修好」反而会让测试失败——那是把测试写成缺陷快照，不是回归保护。
  const v10 = readJSON('examples/fixtures/lantern.v10.seam-defects.brick.json');
  const v10Seam = analyzeSeamContinuity(v10, cat);
  assert.equal(v10Seam.hasDetachedCantilevers, true, 'v10 顶盖 y=28..34 确实没有跨缝件，必须检出');
  const topPair = v10Seam.detachedPairs.find((d) => d.a === 'p067' && d.b === 'p068');
  assert.ok(topPair, `应检出 p067↔p068（3001 x[3,7) ↔ 3622 x[7,10)）的断连，实际：${JSON.stringify(v10Seam.detachedPairs.filter((d) => d.yRange[0] >= 28))}`);
  assert.equal(topPair.seamAxis, 'x');
  assert.equal(topPair.seamCoord, 7);
  assert.deepEqual(topPair.yRange, [28, 31]);
  // 垂直通缝（M10 口径统一到 throughRun=6 + ±1 片跨接规则）：
  // 顶盖四周 x=3, x=7, z=3, z=7 在 y[28,34)（6 片高）连续无跨接件，与 validate --seam-audit 及 viewer-xray 对齐；
  // （z=5 上下端有 p037@y[27,28) 与 p080/p081@y[35,36) 跨接，中间仅 3 片未跨缝，不再按通缝误报）
  assert.equal(v10Seam.hasVerticalThroughSeams, true);
  assert.deepEqual(
    v10Seam.throughSeams.map((s) => `${s.axis}=${s.coord}@${s.y0}..${s.y1}`).sort(),
    ['x=3@28..34', 'x=7@28..34', 'z=3@28..34', 'z=7@28..34'],
    `应检出顶盖四周 4 条 >=6 片垂直通缝，实际：${JSON.stringify(v10Seam.throughSeams.map((s) => [s.axis, s.coord, s.y0, s.y1]))}`
  );

  // 合成对称模型：diagonalQuad 四臂 + 一层 2×4 跨缝锁砖。
  // 跨缝件必须**同时压在中心核与一条外臂上**（单边贴着核不算），否则四臂仍只能靠「砖下方的核」绕行。
  // 四条跨缝砖的覆盖范围（砖高 3 片 → 锁层在 y=3）：
  //   +x: x[6,10) z[4,6) 跨 x=7，并同时压住 +x 臂与 z=5 缝
  //   -x: x[0,4)  z[4,6) 跨 x=3
  //   +z: x[4,6)  z[6,10) 跨 z=7
  //   -z: x[4,6)  z[0,4)  跨 z=3
  const b = createBuilder({ catalog: cat });
  b.add('3001', 0, { at: [3, 0, 3], step: 1 });
  b.add('3001', 0, { at: [3, 0, 5], step: 1 });
  b.diagonalQuad('3004', 0, { at: [7, 0, 5], center: 5, step: 2 });
  b.add('3001', 0, { at: [6, 3, 4], step: 3 });
  b.add('3001', 0, { at: [0, 3, 4], step: 3 });
  b.add('3001', 0, { at: [4, 3, 6], rot: 90, step: 3 });
  b.add('3001', 0, { at: [4, 3, 0], rot: 90, step: 3 });
  b.assert();
  const model = b.model();
  const v = validate(model, cat);
  assert.equal(v.errors.length, 0, `合成对称模型必须零错误：${JSON.stringify(v.errors.slice(0, 3))}`);

  const seam = analyzeSeamContinuity(model, cat);
  assert.equal(seam.hasDetachedCantilevers, false,
    `diagonalQuad + 跨缝板的对称模型不应误报断连，实际：${JSON.stringify(seam.detachedPairs.slice(0, 3))}`);
});

test('scaffold 升级：铺砖层正交交替 + interlockedCross 优雅降级，node --check / 执行 / validate 全通过', async () => {
  const { execFileSync } = await import('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-seam-scaffold-'));
  const code = generateScaffoldCode(synthSeamDiagnosis(), {
    name: 'seam-scaffold',
    outRel: 'out/seam-scaffold.brick.json',
  });

  // ① 注释与数据层必须体现正交交替
  assert.match(code, /相邻层正交交替/, '头注释应写明「相邻层正交交替」');
  assert.match(code, /共面垂直通缝/, '头注释应说明交替的目的是杜绝共面垂直通缝');
  assert.match(code, /parity: \d+, mainAxis: "(x|z)"/, 'COURSES 每层应带 parity 与 mainAxis');
  assert.match(code, /mainAxis: "x"/);
  assert.match(code, /mainAxis: "z"/);
  // 逐层 mainAxis 必须交替（不能全同向）
  const axes = [...code.matchAll(/, mainAxis: "(x|z)"/g)].map((m) => m[1]);
  assert.ok(axes.length >= 4, `应有至少 4 层双轴数据，实际 ${axes.length}`);
  for (let i = 1; i < axes.length; i++) {
    assert.notEqual(axes[i], axes[i - 1], `第 ${i + 1} 层的 mainAxis 必须与上一层交替，实际 ${axes.join(',')}`);
  }

  // ② interlockedCross + typeof 守卫 + 降级分支
  assert.match(code, /const SEAM_RISK = true;/, '接缝风险应写进生成脚本');
  assert.match(code, /typeof b\.interlockedCross === 'function'/, '必须有 typeof 守卫（P5 未落地时不能直接调用）');
  assert.match(code, /b\.interlockedCross\(c\.color, \{/, '接缝风险时应调用 interlockedCross');
  assert.match(code, /mode: 'penetrate'/, "interlockedCross 必须用 mode: 'penetrate'");
  assert.match(code, /降级分支/, '必须有降级分支说明');
  assert.match(code, /b\.diagonalQuad\(/, '降级分支仍应保留 diagonalQuad 调用');

  // ③ 语法自检 + 直接执行（当前 builder 有 interlockedCross 走主分支）
  const script = path.join(tmp, 'seam-scaffold.mjs');
  const modelFile = path.join(tmp, 'seam-scaffold.brick.json');
  fs.writeFileSync(script, code, 'utf8');
  execFileSync(process.execPath, ['--check', script], { stdio: 'pipe' });
  const runOut = execFileSync(process.execPath, [script, '--out', modelFile], {
    encoding: 'utf8',
    env: { ...process.env, BRICKKIT_ROOT: process.cwd() },
  });
  const runRes = JSON.parse(runOut.trim().split('\n').pop());
  assert.equal(runRes.ok, true);
  const model = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
  assert.ok(model.parts.some((p) => /交错咬合十字/.test(p.note || '')), '主分支产物应含 interlockedCross 的族标记');
  const res = validate(model, cat);
  assert.equal(res.errors.length, 0, `脚手架产物不应有校验错误：${JSON.stringify(res.errors.slice(0, 3))}`);

  // ④ 降级分支：把生成代码里的 typeof 守卫改成检查一个不存在的成员，
  //    模拟旧构建器（没有 interlockedCross）——脚本必须仍能跑通且产物 validate 零错误。
  const downgraded = code.replace(
    'typeof b.interlockedCross === \'function\'',
    'typeof b.__noSuchMethod__ === \'function\'',
  );
  assert.notEqual(downgraded, code, '降级改写必须真的命中 typeof 守卫');
  const script2 = path.join(tmp, 'seam-scaffold-legacy.mjs');
  const modelFile2 = path.join(tmp, 'seam-scaffold-legacy.brick.json');
  fs.writeFileSync(script2, downgraded, 'utf8');
  execFileSync(process.execPath, ['--check', script2], { stdio: 'pipe' });
  const runOut2 = execFileSync(process.execPath, [script2, '--out', modelFile2], {
    encoding: 'utf8',
    env: { ...process.env, BRICKKIT_ROOT: process.cwd() },
  });
  const runRes2 = JSON.parse(runOut2.trim().split('\n').pop());
  assert.equal(runRes2.ok, true, '降级分支必须能成功执行');
  const model2 = JSON.parse(fs.readFileSync(modelFile2, 'utf8'));
  assert.equal(model2.parts.some((p) => /交错咬合十字/.test(p.note || '')), false,
    '降级分支不应产出 interlockedCross 的零件');
  const res2 = validate(model2, cat);
  assert.equal(res2.errors.length, 0, `降级产物不应有校验错误：${JSON.stringify(res2.errors.slice(0, 3))}`);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('diff 数值不回归：JOINT_W 权重常量精确锁定（几何 0.95 / 颜色 0.05，internalEdgeSim 不得入内）', async () => {
  const { JOINT_W, jointScore, internalEdgeSim } = await import('../src/core/diff.js');
  assert.deepEqual({ ...JOINT_W }, { iou: 0.45, aspect: 0.10, color: 0.05, structure: 0.22, rawIou: 0.18 },
    'JOINT_W 由 P2 锁定，任何改动都会改变 v10 的 0.9225238241575111 基线');
  const wSum = JOINT_W.iou + JOINT_W.aspect + JOINT_W.color + JOINT_W.structure + JOINT_W.rawIou;
  assert.equal(wSum, 1, `权重和必须为 1，实际 ${wSum}`);
  assert.ok(Math.abs(JOINT_W.iou + JOINT_W.aspect + JOINT_W.structure + JOINT_W.rawIou - 0.95) < 1e-12,
    '几何项必须恰好占 0.95');
  assert.ok(Math.abs(JOINT_W.color - 0.05) < 1e-12, '颜色项必须恰好占 0.05');

  // internalEdgeSim 只能旁挂：即使把它塞进 metrics，jointScore 也完全不看它
  const base = { silhouetteIoU: 0.9, bboxAspectSim: 0.8, colorSim: 0.7, structureSim: 0.85, silhouetteIoURaw: 0.88 };
  const withEdge = { ...base, internalEdgeSim: 1 };
  assert.equal(jointScore(withEdge), jointScore(base),
    'jointScore 必须完全忽略 internalEdgeSim（否则它就是第二个 jointScore 输入，会破坏 v10 基线）');
  const expect = 0.45 * 0.9 + 0.10 * 0.8 + 0.05 * 0.7 + 0.22 * 0.85 + 0.18 * 0.88;
  assert.ok(Math.abs(jointScore(base) - expect) < 1e-15, `jointScore 数值应逐位等于手算值，实际 ${jointScore(base)} vs ${expect}`);

  // internalEdgeSim 是纯函数：同输入必须给出同输出，且值域落在 [0,1]
  assert.equal(typeof internalEdgeSim, 'function', 'internalEdgeSim 必须从 diff.js 导出（供报告与工具使用）');
  const W = 64, H = 64;
  const mk = (fill) => {
    const mask = new Uint8Array(W * H), rgba = new Uint8Array(W * H * 4);
    for (let y = 4; y < H - 4; y++) for (let x = 4; x < W - 4; x++) {
      mask[y * W + x] = 1;
      const i = (y * W + x) * 4;
      const v = fill(x, y);
      rgba[i] = v; rgba[i + 1] = v; rgba[i + 2] = v; rgba[i + 3] = 255;
    }
    return { mask, rgba, w: W, h: H };
  };
  // A：密竖条纹（每 4px 一条缝，即「实拍里密布砖缝」）；B：稀竖条纹（每 16px 一条）。
  // 两者对比度相同、总像素相同，唯一差别是**缝的密度**——正是这个指标要区分的信号。
  const A = mk((x) => (x % 4 === 0 ? 30 : 220));
  const B = mk((x) => (x % 16 === 0 ? 30 : 220));
  const r1 = internalEdgeSim(A, B, A.mask, B.mask, W, H);
  const r2 = internalEdgeSim(A, B, A.mask, B.mask, W, H);
  assert.deepEqual(r1, r2, 'internalEdgeSim 必须是纯函数（同输入逐位同输出）');
  assert.ok(r1.internalEdgeSim !== null && r1.internalEdgeSim >= 0 && r1.internalEdgeSim <= 1,
    `internalEdgeSim 必须落在 [0,1]，实际 ${r1.internalEdgeSim}`);
  assert.ok(r1.internalEdgeSim < 1, `缝密度差 4 倍时相似度必须明显小于 1，实际 ${r1.internalEdgeSim}`);
  assert.ok(r1.edgeDensityA > r1.edgeDensityB,
    `密缝一侧的边缘密度必须高于稀缝一侧（dA=${r1.edgeDensityA}, dB=${r1.edgeDensityB}）`);
  // 完全相同的两图 → 相似度必须是 1（恒等性；证明指标不会对同图自罚）
  const rSame = internalEdgeSim(A, A, A.mask, A.mask, W, H);
  assert.equal(rSame.internalEdgeSim, 1, `同图对比必须恰好为 1，实际 ${rSame.internalEdgeSim}`);
});

// ---------------------------------------------------------------- P10 层带截面形状识别
/**
 * 合成剪影：rows 按像素 y 升序（模型顶 → 底），xLeft/xRight/w 为像素坐标/宽度。
 * 合成数据不经过照片流水线，因此调用 classifyLayerShape 时不传 studsPerPx —— 默认 1 像素 = 1 格。
 */
const mkSilhouette = (n, widthAt, opts = {}) => {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const w = widthAt(i / (n - 1), i);
    const left = opts.leftAt ? opts.leftAt(i / (n - 1), i) : 0;
    const right = left + w;
    const runs = opts.runsAt ? opts.runsAt(i / (n - 1), i, w) : [w];
    rows.push({ y: i, xLeft: left, xRight: right, w, runs });
  }
  return rows;
};

const mkMask = (w, h, fn) => {
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (fn(x, y)) mask[y * w + x] = 1;
  return { mask, w, h };
};

test('classifyLayerShape：单侧上窄下宽线性收缩 -> slope，首选 3039', () => {
  // 12 片高，宽度自上而下 2 -> 8 格线性增宽（左侧固定、只从右侧外扩），中点恰为首尾均值
  const silhouette = mkSilhouette(48, (t) => 2 + 6 * t);
  const r = classifyLayerShape({ yPlates: [0, 12], xStuds: 8, silhouette }, { azimuth: 0 });
  assert.equal(r.shapeHint, 'slope', `应判为线性斜坡，实际 ${r.shapeHint}（${r.reason}）`);
  assert.equal(r.candidateParts[0], '3039', '线性斜坡首选 3039（Slope 45 2×2）');
  assert.ok(r.candidateParts.includes('3037') && r.candidateParts.includes('85984'), '候选表应含 3037/85984');
  assert.ok(Number.isFinite(r.confidence) && r.confidence > 0.5, `置信度应可比较，实际 ${r.confidence}`);
  // 单侧（右侧）内收：az=0 时屏幕向右 = +x
  assert.equal(r.slopeDir, '+x', `右侧内收应指向 +x，实际 ${r.slopeDir}`);
});

test('classifyLayerShape：凸弧收缩（中点明显更宽）-> cslope，首选 11477', () => {
  // 同上总收缩量，但中点明显外凸（幂次 0.45 让下半段迅速变宽）
  const silhouette = mkSilhouette(48, (t) => 2 + 6 * Math.pow(t, 0.45));
  const r = classifyLayerShape({ yPlates: [0, 12], xStuds: 8, silhouette }, { azimuth: 0 });
  assert.equal(r.shapeHint, 'cslope', `应判为凸弧斜坡，实际 ${r.shapeHint}（${r.reason}）`);
  assert.equal(r.candidateParts[0], '11477', '凸弧斜坡首选 11477（Slope Curved 2×1）');
  assert.ok(r.candidateParts.includes('15068') && r.candidateParts.includes('61678'), '候选表应含 15068/61678');
});

test('classifyLayerShape：2×2 周期缩颈（宽度固定、每 3 片边缘凹 0.1）-> round-core，首选 3941', () => {
  // 8 片高 = 48 行，每片 6 行；每 3 片中的第 1 片缩颈 0.1 格 —— 典型 2×2 圆砖凸点颈凹槽
  const silhouette = mkSilhouette(48, (t, i) => {
    const plate = i / 6;
    return 2 - (plate % 3 < 1 ? 0.1 : 0);
  });
  const r = classifyLayerShape({ yPlates: [0, 8], xStuds: 8, silhouette }, {});
  assert.equal(r.shapeHint, 'round-core', `应判为 2×2 圆芯柱，实际 ${r.shapeHint}（${r.reason}）`);
  assert.equal(r.candidateParts[0], '3941', '2×2 圆芯柱首选 3941（Brick Round 2×2）');
  assert.ok(r.candidateParts.includes('4032') && r.candidateParts.includes('3003'), '候选表应含 4032/3003');
  assert.match(r.reason, /缩颈/, '判据应写明「缩颈」证据');
});

test('classifyLayerShape：1×1 细柱（8 片高、周期缩颈）-> round-column，首选 3062b', () => {
  const silhouette = mkSilhouette(48, (t, i) => {
    const plate = i / 6;
    return 1 - (plate % 3 < 1 ? 0.12 : 0);
  });
  const r = classifyLayerShape({ yPlates: [0, 8], xStuds: 8, silhouette }, {});
  assert.equal(r.shapeHint, 'round-column', `应判为 1×1 圆柱，实际 ${r.shapeHint}（${r.reason}）`);
  assert.equal(r.candidateParts[0], '3062b', '1×1 圆柱首选 3062b（Brick Round 1×1）');
  assert.ok(r.candidateParts.includes('3005'), '候选表应含 3005（方形 1×1 作为退路）');
});

test('classifyLayerShape：正交截面「中心核 + 四向悬臂、四角留空」-> interlocked-cross', () => {
  // 200x200 十字：中心 40x40 核 + 四向 40x150 臂
  const orthoMask = mkMask(200, 200, (x, y) => (Math.abs(x - 100) <= 20 && Math.abs(y - 100) <= 75)
    || (Math.abs(y - 100) <= 20 && Math.abs(x - 100) <= 75));
  const band = { yPlates: [0, 6], xStuds: 8, silhouette: mkSilhouette(36, () => 8) };
  const r = classifyLayerShape(band, { orthoMask });
  assert.equal(r.shapeHint, 'interlocked-cross', `十字截面应判为 interlocked-cross，实际 ${r.shapeHint}（${r.reason}）`);
  assert.deepEqual(r.candidateParts, [], '十字截面不是单件，候选零件表应为空（由 b.interlockedCross 原语落位）');
  assert.match(r.reason, /interlockedCross/, '判据应指向 b.interlockedCross 原语');
});

test('classifyLayerShape：普通实心矩形 + 方形正交图 -> box（不误判成十字/圆柱）', () => {
  const squareOrtho = mkMask(200, 200, (x, y) => x >= 30 && x < 170 && y >= 30 && y < 170);
  const sil = mkSilhouette(48, () => 8);
  assert.equal(classifyLayerShape({ yPlates: [0, 12], xStuds: 8, silhouette: sil }, {}).shapeHint, 'box', '无正交图时应为 box');
  assert.equal(
    classifyLayerShape({ yPlates: [0, 12], xStuds: 8, silhouette: sil }, { orthoMask: squareOrtho }).shapeHint,
    'box',
    '方形正交截面绝不能误判成 interlocked-cross',
  );
  // 完全没有剪影数据也不能崩，且必须有可读理由
  const noSil = classifyLayerShape({ yPlates: [0, 6] }, {});
  assert.equal(noSil.shapeHint, 'box');
  assert.match(noSil.reason, /无剪影轮廓数据/);
});

test('computeLayerProfile：新增 silhouette 逐行左右边界，且既有字段值完全不变', () => {
  // 合成 100x100 掩膜：渲染与实拍都是「顶宽 40、底宽 80」的梯形（与既有用例同形状）
  const w = 100, h = 100;
  const rMask = new Uint8Array(w * h);
  const pMask = new Uint8Array(w * h);
  for (let y = 10; y < 90; y++) {
    const rw = Math.round(40 + (y - 10) * 0.5);
    const rx0 = 50 - Math.floor(rw / 2);
    for (let x = rx0; x < rx0 + rw; x++) rMask[y * w + x] = 1;
  }
  for (let y = 10; y < 90; y++) {
    const pw = Math.round(60 + (y - 10) * 0.25);
    const px0 = 50 - Math.floor(pw / 2);
    for (let x = px0; x < px0 + pw; x++) pMask[y * w + x] = 1;
  }
  const cottage = readJSON('examples/cottage.brick.json');
  const profile = computeLayerProfile(cottage, cat, { mask: rMask, w, h }, { mask: pMask, w, h }, { bands: 5 });

  assert.equal(profile.length, 5);
  const b1 = profile[0];
  // ① 既有字段的值不变（与 P1~P9 的既有断言逐字对齐）
  assert.deepEqual(b1.yPlates, [23.2, 29]);
  assert.ok(b1.deltaStuds > 0);
  assert.deepEqual(profile[4].yPlates, [0, 5.8]);
  assert.equal(b1.photoRelWidth, 0.8, '顶层实拍相对宽度不受新增字段影响');
  assert.equal(b1.modelRelWidth, 0.6, '顶层模型相对宽度不受新增字段影响');

  // ② 新增字段：每行都带 xLeft/xRight（像素坐标），w 与 xRight-xLeft+1 自洽
  for (const band of profile) {
    assert.ok(Array.isArray(band.silhouette) && band.silhouette.length > 0, 'band 应带照片剪影');
    assert.ok(Array.isArray(band.modelSilhouette) && band.modelSilhouette.length > 0, 'band 应带模型剪影');
    for (const row of band.silhouette) {
      assert.equal(row.w, row.xRight - row.xLeft + 1, `行宽必须与左右边界自洽：${JSON.stringify(row)}`);
      assert.ok(Array.isArray(row.runs) && row.runs.length >= 1, '每行应记录前景连通段宽度');
    }
    // 剪影按 y 升序（顶 → 底）
    const ys = band.silhouette.map((r) => r.y);
    assert.deepEqual(ys, [...ys].sort((a, b) => a - b), '剪影必须按 y 升序');
    assert.ok(Number.isFinite(band.dPlates) && band.dPlates > 0, 'band 应带该带高度（片）');
    assert.ok(Number.isFinite(band.studsPerPx) && band.studsPerPx > 0, 'band 应带格/像素换算比');
    assert.ok(Number.isFinite(band.xStuds) && band.xStuds > 0, 'band 应带模型 X 格数');
  }
});

test('diagnoseConversion：真实 v10 灯笼的通道层给出 3941 / 3062b 圆构件候选', async () => {
  // v10 真实结构：芯柱 5 节 3941（2×2 圆砖）+ 外圈 7 节 3062b（1×1 圆砖立柱），中部通道层必须被识别成圆构件。
  // noRender: true 走纯照片口径（照片剪影 + 顶/底正交照片），不启浏览器，~1 秒完成。
  const model = readJSON('examples/lantern.reconstructed.v10.brick.json');
  const photoset = readJSON('examples/lantern.photos.gt.json');
  const diag = await diagnoseConversion(model, cat, photoset, 'examples/lantern-photos-gt', {
    noRender: true,
    bands: 5,
  });
  assert.equal(diag.ok, true);
  const profile = diag.layerProfile.profile;
  assert.equal(profile.length, 5);

  // 每个 band 都必须带 P10 字段
  for (const b of profile) {
    assert.ok(typeof b.shapeHint === 'string' && b.shapeHint, `band ${b.band} 应带 shapeHint`);
    assert.ok(Number.isFinite(b.shapeConfidence), `band ${b.band} 应带 shapeConfidence`);
    assert.ok(typeof b.shapeReason === 'string' && b.shapeReason.length > 10, `band ${b.band} 应带 shapeReason`);
    assert.ok(Array.isArray(b.candidateParts), `band ${b.band} 应带 candidateParts`);
  }

  // 中部通道层（band 2/3/4，y 大致 7..29 片）应命中圆构件，且首选 3941
  const mid = profile.filter((b) => b.yPlates[0] >= 5 && b.yPlates[1] <= 30);
  assert.ok(mid.length >= 2, `应至少 2 个中部通道层，实际 ${mid.length}`);
  const round = mid.filter((b) => b.shapeHint === 'round-core' || b.shapeHint === 'round-column');
  assert.ok(round.length >= 2,
    `中部通道层应识别为圆构件，实际：${JSON.stringify(mid.map((b) => [b.yPlates, b.shapeHint, b.shapeReason]))}`);
  for (const b of round) {
    assert.equal(b.candidateParts[0], '3941', `圆芯柱层首选必须是 3941，实际 ${b.candidateParts[0]}（band ${b.band}）`);
    assert.ok(b.candidateParts.includes('3062b'), `候选里必须同时含 3062b（同层外圈立柱），实际 ${JSON.stringify(b.candidateParts)}`);
  }
  // 顶部（y 28.8..36）是穿孔顶盖，应命中十字截面
  assert.equal(profile[0].shapeHint, 'interlocked-cross',
    `顶盖应识别为十字截面，实际 ${profile[0].shapeHint}（${profile[0].shapeReason}）`);
});

test('generateScaffoldCode：形状标签写进头注释与 COURSES，斜坡层附注释掉的替换模板', async () => {
  const { execFileSync } = await import('node:child_process');
  // 合成诊断：band1 = 斜坡、band2 = 圆芯柱、其余 box —— 直接给 shapeHint，避免依赖真实照片
  const bands = 4;
  const profile = [];
  for (let i = 0; i < bands; i++) {
    profile.push({
      band: i + 1,
      fromTopPct: +(i * 100 / bands).toFixed(1),
      toTopPct: +((i + 1) * 100 / bands).toFixed(1),
      photoRelWidth: i === 0 ? 0.6 : 1,
      photoDominantColor: '红',
      photoColors: ['红'],
      yPlates: [21 - (i + 1) * 5, 21 - i * 5],
      deltaStuds: 0,
      thicknessMismatch: 0,
      missingColors: [],
      shapeHint: i === 0 ? 'slope' : i === 1 ? 'round-core' : 'box',
      slopeDir: i === 0 ? '+x' : undefined,
      shapeConfidence: 0.8,
      shapeReason: '合成诊断（P10 单元测试）',
      candidateParts: i === 0 ? ['3039', '3040'] : i === 1 ? ['3941', '4032'] : [],
    });
  }
  const diag = synthDiagnosis({ xStuds: 8, zStuds: 8, yPlates: 21, bands });
  diag.layerProfile.profile = profile;

  const code = generateScaffoldCode(diag, { name: 'p10-shape', outRel: 'out/p10-shape.brick.json' });

  // ① 头注释：分层色带逐条带 [形状: ...]，且有总览行
  assert.match(code, /^\s*\/\/\s+band\s+1\s+y\[\d+\.\.\d+\]\s+片.*\[形状: slope \+x\]/m, 'band 1 应标 [形状: slope +x]');
  assert.match(code, /\[形状: round-core\]/, 'band 2 应标 [形状: round-core]');
  assert.match(code, /^\/\/ 层带形状 :/m, '头注释应有形状总览行');
  assert.match(code, /band 1=slope\/\+x\(3039 3040\)/, '形状总览应列出推荐异形件');
  assert.match(code, /异形件候选（线性斜坡）：3039 3040/, '应给出异形件候选清单');

  // ② COURSES 注释与数据字段
  assert.match(code, /^  \/\/ 层 layer\d+ \| y\[\d+\.\.\d+\) 片 \| 实拍带宽 \d+x\d+ 格 \| LDraw 主色 \d+\(.+?\).*\[形状: slope \+x\]/m,
    'COURSES 注释应在行尾追加 [形状: ...]（行首既有字段保持原样）');
  assert.match(code, /, shapeHint: "slope", slopeDir: "\+x"/, 'COURSES 数据应带 shapeHint 与 slopeDir');

  // ③ 斜坡替换模板：必须是**注释掉**的（去掉行注释后不得残留替换代码），且作用域在 placeCourse 内
  assert.match(code, /\/\/\s+>>> 斜坡层：本层可按斜坡替换为 3039/, 'COURSES 注释应指向斜坡替换模板');
  assert.match(code, /P10 斜坡替换模板/, 'placeCourse 内应给出斜坡替换模板块');
  assert.match(code, /\/\/\s+const SLOPE_PART = .*'3039'.*'11477'/, '模板应给出 slope/cslope 的零件选择');
  assert.match(code, /\/\/\s+const SLOPE_TILES = \[/, '模板应给出 SLOPE_TILES');
  assert.match(code, /\/\/\s+const partNo = \(t\.w === 2 && t\.d === 2\) \? SLOPE_PART : t\.part;/, '模板必须只把 2×2 槽位换成斜坡件');
  assert.match(code, /if \(c\.shapeHint === 'slope' \|\| c\.shapeHint === 'cslope'\) \{/, '模板应由 shapeHint 守卫');
  const executable = stripLineComments(code);
  assert.equal(/b\.add\(partNo/.test(executable), false, '斜坡替换模板必须整段注释掉，不得进入可执行代码');

  // ④ 既有 P1 契约不破：脚本仍可 --check
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p10-shape-'));
  const script = path.join(tmp, 'p10-shape.mjs');
  fs.writeFileSync(script, code, 'utf8');
  execFileSync(process.execPath, ['--check', script], { stdio: 'pipe' });
  fs.rmSync(tmp, { recursive: true, force: true });
});


test('generateScaffoldCode：斜坡替换模板机械取消注释后可执行、产物 validate 零错误（模板不是死注释）', async () => {
  const { execFileSync } = await import('node:child_process');
  const synthProfile = [];
  const bandsN = 4;
  for (let i = 0; i < bandsN; i++) {
    synthProfile.push({
      band: i + 1, fromTopPct: +(i * 100 / bandsN).toFixed(1), toTopPct: +((i + 1) * 100 / bandsN).toFixed(1),
      photoRelWidth: 1, photoDominantColor: '红', photoColors: ['红'],
      yPlates: [21 - (i + 1) * 5, 21 - i * 5], deltaStuds: 0, thicknessMismatch: 0, missingColors: [],
      // 第 2 带判为斜坡（对应一层不带 cap 的中间砖层，模板可直接接管该层）
      shapeHint: i === 1 ? 'slope' : 'box',
      slopeDir: i === 1 ? '+x' : undefined,
      shapeConfidence: 0.8, shapeReason: '合成诊断（P10 模板可用性测试）', candidateParts: [],
    });
  }
  const diag = synthDiagnosis({ xStuds: 8, zStuds: 8, yPlates: 21, bands: bandsN });
  diag.layerProfile.profile = synthProfile;
  const code = generateScaffoldCode(diag, { name: 'p10-slope-live', outRel: 'out/p10-slope-live.brick.json' });

  let L = code.split('\n');
  // ① 给平砖循环加守卫：斜坡层不再平铺（模板接管）
  const tIdx = L.findIndex((l) => /^  const tiles = tileRect\(\{ w: c\.w, d: c\.d, hole: c\.hole/.test(l));
  assert.ok(tIdx >= 0, '应能定位平砖 tiles 循环');
  const addIdx = L.findIndex((l, i) => i > tIdx && /^\s+b\.add\(t\.part, c\.color/.test(l));
  const closeIdx = addIdx + 1;
  L = [...L.slice(0, tIdx), "  if (!(c.shapeHint === 'slope' || c.shapeHint === 'cslope')) {",
    ...L.slice(tIdx, closeIdx + 1).map((l) => '  ' + l), '  }', ...L.slice(closeIdx + 1)];
  // ② 机械取消注释：模板块内所有 "    // " 开头的代码行去掉 "// "（说明性「注意」行保留）
  const s2 = L.findIndex((l) => /if \(c\.shapeHint === 'slope' \|\| c\.shapeHint === 'cslope'\) \{/.test(l));
  assert.ok(s2 >= 0, '应能定位斜坡模板块');
  let e2 = -1;
  for (let i = s2 + 1; i < L.length; i++) if (/^  \}$/.test(L[i])) { e2 = i; break; }
  for (let i = s2 + 1; i < e2; i++) {
    if (/^    \/\/ /.test(L[i]) && !/注意：/.test(L[i])) L[i] = L[i].replace(/^    \/\/ /, '    ');
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p10-live-'));
  const script = path.join(tmp, 'live.mjs');
  const modelFile = path.join(tmp, 'live.brick.json');
  fs.writeFileSync(script, L.join('\n'), 'utf8');
  execFileSync(process.execPath, ['--check', script], { stdio: 'pipe' });
  const runOut = execFileSync(process.execPath, [script, '--out', modelFile], {
    encoding: 'utf8',
    env: { ...process.env, BRICKKIT_ROOT: process.cwd() },
  });
  assert.equal(JSON.parse(runOut.trim().split('\n').pop()).ok, true);

  const model = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
  const n3039 = model.parts.filter((p) => p.part === '3039').length;
  assert.ok(n3039 > 0, `取消注释后应真的铺出 3039 斜坡件，实际 ${n3039}`);
  const v = validate(model, cat);
  assert.equal(v.errors.length, 0, `斜坡模板产物不应有校验错误：${JSON.stringify(v.errors.slice(0, 3))}`);
  assert.equal(v.warnings.length, 0, `斜坡模板产物不应有警告：${JSON.stringify(v.warnings.slice(0, 3))}`);

  fs.rmSync(tmp, { recursive: true, force: true });
});
