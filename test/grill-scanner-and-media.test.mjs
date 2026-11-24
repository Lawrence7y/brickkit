import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { scanGrillCandidates, renderGrillAnnotationCard } from '../src/core/grill/scanner.js';
import { GRILL_SCHEMA, GRILL_CATEGORIES, applyGrillAnswers } from '../src/core/grill/ledger.js';
import {
  scoreFrameSharpness,
  computeDHash,
  hammingDistance,
  selectDiverseKeyframes,
  extractVideoKeyframes,
} from '../src/core/photos/video-init.js';
import {
  parseObjMesh,
  parseAsciiPlyMesh,
  parseGlbMesh,
  voxelizeMeshToLegoGrid,
} from '../src/core/convert/mesh-voxelizer.js';

function makeBoxRgba(w, h, fn) {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = fn(x, y);
      const i = (y * w + x) * 4;
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = 255;
    }
  }
  return rgba;
}

function makeCubeObj(sx = 32, sy = 16, sz = 24) {
  return [
    '# cube',
    `v 0 0 0`,
    `v ${sx} 0 0`,
    `v ${sx} ${sy} 0`,
    `v 0 ${sy} 0`,
    `v 0 0 ${sz}`,
    `v ${sx} 0 ${sz}`,
    `v ${sx} ${sy} ${sz}`,
    `v 0 ${sy} ${sz}`,
    'f 1/1/1 4/4/1 3/3/1 2/2/1',
    'f 5 6 7 8',
    'f 1 2 6 5',
    'f 2 3 7 6',
    'f 3 4 8 7',
    'f 4 1 5 8',
  ].join('\n');
}

function makeCubePly(sx = 32, sy = 16, sz = 24) {
  return [
    'ply',
    'format ascii 1.0',
    'element vertex 8',
    'property float x',
    'property float y',
    'property float z',
    'property uchar red',
    'element face 6',
    'property list uchar int vertex_indices',
    'end_header',
    `0 0 0 255`,
    `${sx} 0 0 255`,
    `${sx} ${sy} 0 255`,
    `0 ${sy} 0 255`,
    `0 0 ${sz} 255`,
    `${sx} 0 ${sz} 255`,
    `${sx} ${sy} ${sz} 255`,
    `0 ${sy} ${sz} 255`,
    '4 0 3 2 1',
    '4 4 5 6 7',
    '4 0 1 5 4',
    '4 1 2 6 5',
    '4 2 3 7 6',
    '4 3 0 4 7',
  ].join('\n');
}

function buildCubeGlb(sx = 32, sy = 16, sz = 24) {
  const positions = new Float32Array([
    0, 0, 0,
    sx, 0, 0,
    sx, sy, 0,
    0, sy, 0,
    0, 0, sz,
    sx, 0, sz,
    sx, sy, sz,
    0, sy, sz,
  ]);
  const indices = new Uint16Array([
    0, 3, 2, 0, 2, 1,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    1, 2, 6, 1, 6, 5,
    2, 3, 7, 2, 7, 6,
    3, 0, 4, 3, 4, 7,
  ]);
  const posBytes = Buffer.from(positions.buffer);
  const idxBytes = Buffer.from(indices.buffer);
  const binRaw = Buffer.concat([posBytes, idxBytes]);
  const binPadLen = Math.ceil(binRaw.length / 4) * 4;
  const binBuf = Buffer.concat([binRaw, Buffer.alloc(binPadLen - binRaw.length, 0)]);

  const jsonObj = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: binRaw.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBytes.length },
      { buffer: 0, byteOffset: posBytes.length, byteLength: idxBytes.length },
    ],
    accessors: [
      { bufferView: 0, byteOffset: 0, componentType: 5126, count: 8, type: 'VEC3' },
      { bufferView: 1, byteOffset: 0, componentType: 5123, count: 36, type: 'SCALAR' },
    ],
    meshes: [{
      primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }],
    }],
  };
  const jsonRaw = Buffer.from(JSON.stringify(jsonObj), 'utf8');
  const jsonPadLen = Math.ceil(jsonRaw.length / 4) * 4;
  const jsonBuf = Buffer.concat([jsonRaw, Buffer.alloc(jsonPadLen - jsonRaw.length, 0x20)]);

  const totalLen = 12 + 8 + jsonBuf.length + 8 + binBuf.length;
  const glb = Buffer.alloc(totalLen);
  glb.writeUInt32LE(0x46546C67, 0); // 'glTF'
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(totalLen, 8);
  glb.writeUInt32LE(jsonBuf.length, 12);
  glb.writeUInt32LE(0x4E4F534A, 16); // 'JSON'
  jsonBuf.copy(glb, 20);
  const binHdrOff = 20 + jsonBuf.length;
  glb.writeUInt32LE(binBuf.length, binHdrOff);
  glb.writeUInt32LE(0x004E4942, binHdrOff + 4); // 'BIN\0'
  binBuf.copy(glb, binHdrOff + 8);
  return glb;
}

test('M18 scanner: scanGrillCandidates 综合 5 类不确定性、遵循预算上限并支持多轮收敛', () => {
  const photosSet = {
    photos: [
      { id: 'front_0', kind: 'exterior', state: 'closed' },
      { id: 'left_270', kind: 'exterior', state: 'closed' },
    ],
  };
  const model = {
    parts: [
      { id: 'wing_l', part: '41769', color: 15, status: 'uncertain', alternatives: ['54383', '41769'] },
      { id: 'nose_1', part: '3023', color: 19, status: 'uncertain' },
    ],
    mechanisms: [{ id: 'cockpit', parts: ['canopy_1'] }],
  };
  const preflightReport = {
    photos: [
      { id: 'left_270', action: 'fragmented', maskMainRatio: 0.44, fragmentation: { verdict: 'fragmented', main: 0.44, count: 5 } },
    ],
  };
  const diffReport = {
    photos: [
      {
        id: 'front_0',
        maskMainRatio: 0.85,
        prescriptions: [
          {
            code: 'color-shift',
            region: { x: 0.2, y: 0.3, w: 0.25, h: 0.2 },
            msg: '机鼻偏色',
            evidence: { sampled: { color: 19, name: 'Tan(19)' }, rendered: { color: 15, name: 'White(15)' } },
          },
          {
            code: 'slope-vs-stair',
            region: { x: 0.1, y: 0.4, w: 0.3, h: 0.3 },
            msg: '外缘阶梯应改楔形板',
            action: '改用 54383/54384',
          },
        ],
      },
    ],
  };
  const diagnoseReport = {
    seamDiagnosis: {
      detachedPairs: [{ a: 'p1', b: 'p2', seamAxis: 'x', seamCoord: 4 }],
      throughSeams: [],
    },
  };

  const r1 = scanGrillCandidates({
    photosSet, model, diffReport, preflightReport, diagnoseReport,
    observations: { lockedFacts: [], grillSkipped: [] },
    round: 1,
    maxQuestions: 3,
    maxRounds: 3,
  });

  assert.equal(r1.schema, GRILL_SCHEMA);
  assert.equal(r1.round, 1);
  assert.equal(r1.done, false);
  assert.equal(r1.questions.length, 3, '每轮最多 3 题硬预算');
  assert.ok(r1.totalCandidates >= 7, `应综合覆盖 5 类候选，实际 ${r1.totalCandidates}`);

  // 确认全部 5 类问题都能产出（含 deferred）
  const allCats = new Set([...r1.questions, ...r1.deferred].map((q) => q.category));
  for (const cat of ['anchor', 'mask-disambig', 'color-disambig', 'ab-choice', 'capture-photo', 'capture-video']) {
    assert.ok(allCats.has(cat), `缺少类别 ${cat}，实际 ${[...allCats]}`);
    assert.ok(GRILL_CATEGORIES.includes(cat));
  }
  // 性价比降序
  for (let i = 1; i < r1.questions.length; i++) {
    assert.ok(r1.questions[i - 1].score >= r1.questions[i].score);
  }

  // 第一轮回答后进入第二轮：已答/已跳过不得复问
  const obs1 = { format: 'brickbuild-observations', lockedFacts: [], grillSkipped: [], grillCandidates: [...r1.questions, ...r1.deferred] };
  const applied = applyGrillAnswers(obs1, model, [
    { id: r1.questions[0].id, action: 'confirm', value: 'ok' },
    { id: r1.questions[1].id, action: 'skip' },
  ]);
  const r2 = scanGrillCandidates({
    photosSet, model: applied.model, diffReport, preflightReport, diagnoseReport,
    observations: applied.observations,
    round: 2,
    maxQuestions: 3,
    maxRounds: 3,
  });
  assert.equal(r2.round, 2);
  assert.equal(r2.skippedCount, 1);
  const r2Ids = new Set(r2.questions.map((q) => q.id));
  assert.ok(!r2Ids.has(r1.questions[0].id));
  assert.ok(!r2Ids.has(r1.questions[1].id));

  // 超出 maxRounds 自动结束
  const r4 = scanGrillCandidates({ photosSet, model, round: 4, maxRounds: 3 });
  assert.equal(r4.done, true);
  assert.equal(r4.questions.length, 0);
});

test('M18 scanner: brickbuild 0.3 对象形 part.alternatives[] 不得出现 [object Object]', () => {
  const model = {
    parts: [
      {
        id: 'p036', part: '3023', color: 272, status: 'uncertain',
        alternatives: [{ part: '3069b', color: 272, reason: '翼尖条亦可能为 1x2 光面板', confidence: 0.4 }],
      },
      {
        id: 'p056', part: '2877', color: 84, status: 'uncertain',
        alternatives: [
          { part: '2412b', color: 19, reason: '鼻端格栅亦可能是格栅光面板贴面', confidence: 0.3 },
          '54383',
          { part: '3070b' },
          { color: 70, reason: '仅换色候选继承当前件号', confidence: 0.25 },
        ],
      },
    ],
  };
  const res = scanGrillCandidates({
    model,
    observations: { lockedFacts: [], grillSkipped: [] },
    round: 1,
    maxQuestions: 10,
  });
  const all = [...res.questions, ...res.deferred];
  const json = JSON.stringify(all);
  assert.ok(!json.includes('[object Object]'), `输出里出现了 [object Object]：${json.slice(0, 400)}`);

  const q36 = all.find((q) => q.id === 'ab-choice:part:p036');
  assert.ok(q36, '应生成 p036 的 ab-choice');
  const alt36 = q36.options.find((o) => o.id === '3069b@272');
  assert.ok(alt36, `应有 id=3069b@272 的选项，实际 ${JSON.stringify(q36.options)}`);
  assert.deepEqual(alt36.value, { part: '3069b', color: 272, confidence: 0.4 });
  assert.match(alt36.label, /^替换为 3069b（色号 272） — 翼尖条亦可能为 1x2 光面板$/);

  const q56 = all.find((q) => q.id === 'ab-choice:part:p056');
  assert.deepEqual(q56.options.map((o) => o.id), ['2877', '2412b@19', '54383', '3070b', '2877@70']);
  assert.equal(q56.options[2].value, '54383');
  assert.equal(q56.options[3].label, '替换为 3070b');
  assert.equal(q56.options[4].label, '替换为 2877（色号 70） — 仅换色候选继承当前件号');
  for (const o of q56.options) {
    assert.equal(typeof o.id, 'string');
    assert.equal(typeof o.label, 'string');
  }

  // 选项必须能被 ledger 的 choose 动作解析（用 optionId）
  const applied = applyGrillAnswers(
    { format: 'brickbuild-observations', lockedFacts: [], grillCandidates: all },
    model,
    [{ id: 'ab-choice:part:p036', action: 'choose', optionId: '3069b@272' }],
  );
  assert.equal(applied.errors.length, 0);
  assert.deepEqual(applied.observations.lockedFacts[0].value.id, '3069b@272');
});

test('M18 renderGrillAnnotationCard: 在底图绘制红框/箭头/标签并写出有效 PNG', async () => {
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const srcCanvas = createCanvas(200, 150);
  const sctx = srcCanvas.getContext('2d');
  sctx.fillStyle = '#e2e8f0';
  sctx.fillRect(0, 0, 200, 150);
  const srcBuf = srcCanvas.toBuffer('image/png');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-grill-card-'));
  try {
    const outFile = path.join(tmpDir, 'card.png');
    const res = await renderGrillAnnotationCard(srcBuf, {
      region: { x: 0.4, y: 0.4, w: 0.3, h: 0.3 },
      arrowFrom: [0.15, 0.18],
      label: 'Check seam',
      outFile,
    });
    assert.equal(res.width, 200);
    assert.equal(res.height, 150);
    assert.ok(fs.existsSync(outFile));
    assert.ok(Buffer.isBuffer(res.buffer) && res.buffer.length > 200);
    // PNG magic bytes
    assert.deepEqual([...res.buffer.subarray(0, 4)], [0x89, 0x50, 0x4E, 0x47]);

    // 读回像素验证红框区域确实有高红低绿像素
    const outImg = await loadImage(res.buffer);
    const check = createCanvas(200, 150);
    const cctx = check.getContext('2d');
    cctx.drawImage(outImg, 0, 0);
    const pix = cctx.getImageData(0, 0, 200, 150).data;
    let redPixels = 0;
    for (let i = 0; i < pix.length; i += 4) {
      if (pix[i] > 200 && pix[i + 1] < 100 && pix[i + 2] < 100) redPixels++;
    }
    assert.ok(redPixels >= 40, `输出图像应包含明显的红色框线与箭头，实际红像素 ${redPixels}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M17b video-init: 清晰度评分、dHash 去重与轨道均匀抽帧', async () => {
  const w = 48, h = 48;
  const flat = makeBoxRgba(w, h, () => [128, 128, 128]);
  assert.equal(scoreFrameSharpness(flat, w, h), 0);

  const sharpChecker = makeBoxRgba(w, h, (x, y) => (((Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0) ? [240, 240, 240] : [20, 20, 20]));
  const blurryGrad = makeBoxRgba(w, h, (x) => {
    const v = Math.round((x / w) * 120 + 60);
    return [v, v, v];
  });
  const sSharp = scoreFrameSharpness(sharpChecker, w, h);
  const sBlurry = scoreFrameSharpness(blurryGrad, w, h);
  assert.ok(sSharp > sBlurry * 10, `棋盘格清晰度(${sSharp})应远高于平滑渐变(${sBlurry})`);

  const h1 = computeDHash(sharpChecker, w, h);
  const h2 = computeDHash(blurryGrad, w, h);
  const h1Dup = computeDHash(makeBoxRgba(w, h, (x, y) => {
    const base = ((Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0) ? 235 : 25;
    return [base, base, base];
  }), w, h);
  assert.equal(hammingDistance(h1, h1Dup), 0, '同构亮度模式 dHash 汉明距应为 0');
  assert.ok(hammingDistance(h1, h2) >= 6, `不同构图像 dHash 汉明距应 >=6，实际 ${hammingDistance(h1, h2)}`);

  // 合成 6 帧：前 3 帧近似（1 清晰 + 2 模糊重复），后 3 帧不同视角（不同斜条纹方向/频率）
  const patA = makeBoxRgba(w, h, (x, y) => ((x + y) % 12 < 6 ? [230, 230, 230] : [30, 30, 30]));
  const patADup = makeBoxRgba(w, h, (x, y) => ((x + y) % 12 < 6 ? [150, 150, 150] : [110, 110, 110]));
  const patB = makeBoxRgba(w, h, (x, y) => ((x * 2 - y + 96) % 16 < 8 ? [240, 240, 240] : [20, 20, 20]));
  const patC = makeBoxRgba(w, h, (x) => (x < w / 2 ? [250, 250, 250] : [10, 10, 10]));
  const frames = [
    { index: 0, rgba: patADup, w, h },
    { index: 1, rgba: patA, w, h },
    { index: 2, rgba: patADup, w, h },
    { index: 3, rgba: patB, w, h },
    { index: 4, rgba: patC, w, h },
    { index: 5, rgba: sharpChecker, w, h },
  ];
  const selected = selectDiverseKeyframes(frames, { maxFrames: 4, minHamming: 6 });
  assert.equal(selected.length, 4);
  // 应选出最清晰的 patA(index=1) 而淘汰 index=0/2 的低对比副本
  assert.ok(selected.some((f) => f.index === 1));
  assert.ok(!selected.some((f) => f.index === 0 || f.index === 2));
  // 返回按时间顺序排列
  for (let i = 1; i < selected.length; i++) assert.ok(selected[i].index > selected[i - 1].index);

  // ffmpeg 缺失时给出清晰中文报错
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-vid-missing-'));
  try {
    const fakeVid = path.join(tmpDir, 'turntable.mp4');
    fs.writeFileSync(fakeVid, 'stub');
    await assert.rejects(
      () => extractVideoKeyframes(fakeVid, { outDir: path.join(tmpDir, 'out'), ffmpegBin: 'nonexistent-ffmpeg-bin-brickkit' }),
      /未检测到 ffmpeg/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M17b extractVideoKeyframes: 注入 mock ffmpeg 跑通落盘与精选输出', async () => {
  const { createCanvas } = await import('@napi-rs/canvas');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-vid-mock-'));
  try {
    const fakeVid = path.join(tmpDir, 'orbit.mp4');
    const outDir = path.join(tmpDir, 'frames');
    fs.writeFileSync(fakeVid, 'mp4-stub');

    const mockSpawn = (_bin, args) => {
      if (args[0] === '-version') return { status: 0, stdout: 'ffmpeg mock', stderr: '' };
      const pattern = args[args.length - 1];
      const dir = path.dirname(pattern);
      for (let i = 1; i <= 4; i++) {
        const c = createCanvas(32, 32);
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, 32, 32);
        ctx.fillStyle = '#111111';
        // 每帧不同位置矩形，产生高差异 dHash
        ctx.fillRect((i - 1) * 7, 4, 8, 22);
        fs.writeFileSync(path.join(dir, `raw_${String(i).padStart(5, '0')}.png`), c.toBuffer('image/png'));
      }
      return { status: 0, stdout: '', stderr: '' };
    };

    const res = await extractVideoKeyframes(fakeVid, {
      outDir,
      fps: 2,
      maxFrames: 3,
      minHamming: 4,
      spawnSyncFn: mockSpawn,
    });
    assert.equal(res.totalExtracted, 4);
    assert.equal(res.selected.length, 3);
    for (const s of res.selected) {
      assert.ok(fs.existsSync(s.path));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M17c mesh-voxelizer: OBJ / ASCII PLY / GLB v2 解析与 LEGO 体素网格量化', () => {
  const obj = parseObjMesh(makeCubeObj(32, 16, 24));
  assert.equal(obj.vertexCount, 8);
  assert.equal(obj.triangleCount, 12);

  const ply = parseAsciiPlyMesh(makeCubePly(32, 16, 24));
  assert.equal(ply.vertexCount, 8);
  assert.equal(ply.triangleCount, 12);
  assert.throws(() => parseAsciiPlyMesh('ply\nformat binary_little_endian 1.0\nend_header\n'), /仅支持 ASCII PLY/);

  const glb = parseGlbMesh(buildCubeGlb(32, 16, 24));
  assert.equal(glb.vertexCount, 8);
  assert.equal(glb.triangleCount, 12);

  // 32mm × 16mm × 24mm 实体长方体：按 8.0mm stud / 3.2mm plate 应为 4 × 5 × 3 = 60 体素
  for (const mesh of [obj, ply, glb]) {
    const vox = voxelizeMeshToLegoGrid(mesh, { unitScaleMm: 1, fillInterior: true });
    assert.deepEqual(vox.dims, { xStuds: 4, yPlates: 5, zStuds: 3 });
    assert.equal(vox.scaleMmPerUnit, 1);
    assert.equal(vox.occupancy.length, 60);
    assert.equal(vox.voxelCount, 60);
  }

  // targetStudsX 自动等比缩放到目标格数
  const scaled = voxelizeMeshToLegoGrid(obj, { targetStudsX: 8, fillInterior: true });
  assert.deepEqual(scaled.dims, { xStuds: 8, yPlates: 10, zStuds: 6 });
  assert.equal(scaled.scaleMmPerUnit, 2);
  assert.equal(scaled.voxelCount, 8 * 10 * 6);

  // fillInterior: false 时空心壳体素数严格小于实心体素数
  const bigObj = parseObjMesh(makeCubeObj(40, 19.2, 40)); // 5 × 6 × 5 = 150
  const solid = voxelizeMeshToLegoGrid(bigObj, { fillInterior: true });
  const hollow = voxelizeMeshToLegoGrid(bigObj, { fillInterior: false });
  assert.deepEqual(solid.dims, { xStuds: 5, yPlates: 6, zStuds: 5 });
  assert.equal(solid.voxelCount, 150);
  assert.ok(hollow.voxelCount < solid.voxelCount, `空心表面体素(${hollow.voxelCount})应小于实心(${solid.voxelCount})`);
});
