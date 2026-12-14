// test/photo-convert-boundary.test.mjs
//
// Phase 4 P1-3 回归：`diagnoseConversion` / `analyzeModelLayers` 对**非法照片输入**必须 fail-closed。
//
// 审计原状（out/phase4-audit/AUDIT-REPORT.md §P1-3，probes-run.log 的
// `C-phase3-fail-closed.diagnosePhotoDirNull` / `.diagnosePhotoDirTraversal`）：
//   · `path.resolve(photoDir)` 对 `null` 直接抛 `TypeError`，整条诊断崩在入口；
//   · `../../package.json` 未做目录边界判断就被读入，随后在图像解码处抛未捕获的
//     `Input buffer contains unsupported image format`。
// 两者都是「输入不合法 → 未捕获异常」，调用方拿不到任何结构化信息。
//
// 本文件钉住四件事：
//   1. 非法 photoDir 返回结构化结果（`photoDirValid: false` + `photo-dir-invalid`），不抛异常；
//   2. 越界照片路径**不读取目标文件**（用 fs.readFileSync 探针断言零次命中），
//      记 `photo-path-out-of-bounds` 后跳过；
//   3. 合法路径但非图片内容 → `photo-decode-failed`，不抛异常；
//   4. 合法照片集的诊断数值与改动前逐字相同（向后兼容），且合法输入不新增任何 ioWarnings。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { diagnoseConversion, analyzeModelLayers } from '../src/core/photo-convert.js';
import { createRenderSession, createCpuRenderSession } from '../src/core/diff.js';
import { mergeCatalogParts } from '../src/core/core.js';
import {
  PHOTO_IO_CODES, normalizePhotoDir, resolveSafePhotoPath, readPhotoBufferSafe, readPhotoMask, isPhotoPathSafe,
} from '../src/core/convert/photo-io.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const CATALOG = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};
const LANTERN_DIR = path.join(ROOT, 'examples/lantern-photos-gt');
const LANTERN_PHOTOS = readJson('examples/lantern.photos.gt.json');

const tmpRoots = [];
const mkTmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-photo-io-'));
  tmpRoots.push(d);
  return d;
};
test.after(() => { for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

/** 极小的合法照片集：模型故意为空，只关心「照片输入边界」这一层，不掺任何几何判定。 */
const EMPTY_MODEL = { meta: { name: 'boundary' }, parts: [] };

/** 用 fs.readFileSync 探针记录诊断过程中真正读过的路径（不改变任何读取结果）。 */
async function withReadProbe(fn) {
  const reads = [];
  const orig = fs.readFileSync;
  fs.readFileSync = function probe(p, ...rest) { reads.push(String(p)); return orig.call(fs, p, ...rest); };
  try {
    return { value: await fn(), reads };
  } finally {
    fs.readFileSync = orig;
  }
}

// ---------------------------------------------------------------- 1) 非法 photoDir

test('P1-3: diagnoseConversion(model, catalog, photoSet, null) 返回结构化结果，不抛异常且带 photo-dir-invalid', async () => {
  // 审计原状：`path.resolve(null)` 抛 TypeError，整个调用失败。
  const diag = await diagnoseConversion(EMPTY_MODEL, CATALOG, { photos: [] }, null, { noRender: true });

  assert.equal(diag.ok, true, 'photoDir 非法不应让诊断本身失败');
  assert.equal(diag.photoDirValid, false, '必须显式标注 photoDir 无效，而不是静默当成合法空目录');
  assert.ok(Array.isArray(diag.ioWarnings) && diag.ioWarnings.length >= 1, '必须带至少一条具名 warning');
  assert.equal(diag.ioWarnings[0].code, PHOTO_IO_CODES.dirInvalid);
  // 其余诊断链路照旧可用（模型侧几何不依赖照片目录）
  assert.ok(diag.modelSpan && diag.dimensionSolver && Array.isArray(diag.prescriptions));
});

test('P1-3: photoDir 为 undefined / 空串 / 非字符串同样 fail-closed 且不抛异常', async () => {
  for (const bad of [undefined, '', '   ', 42, {}, []]) {
    const diag = await diagnoseConversion(EMPTY_MODEL, CATALOG, { photos: [] }, bad, { noRender: true });
    assert.equal(diag.ok, true, `photoDir=${JSON.stringify(bad)} 不应让诊断失败`);
    assert.equal(diag.photoDirValid, false, `photoDir=${JSON.stringify(bad)} 必须标 photoDirValid:false`);
    assert.ok(diag.ioWarnings.some((w) => w.code === PHOTO_IO_CODES.dirInvalid), `photoDir=${JSON.stringify(bad)} 缺 photo-dir-invalid`);
  }
});

test('P1-3: analyzeModelLayers 对非法 photoDir 同样 fail-closed（不抛 TypeError）', async () => {
  const res = await analyzeModelLayers(null, { photos: [{ id: 'p', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 0 }] }, { bands: 3 });
  assert.equal(res.ok, true);
  assert.equal(res.photos.length, 0, '无有效 photoDir 时不应产出任何照片切片');
  assert.ok(res.ioWarnings.some((w) => w.code === PHOTO_IO_CODES.dirInvalid));
});

// ---------------------------------------------------------------- 2) 越界路径

test('P1-3: 越界照片路径（../../package.json）不读取目标文件、不抛异常且带 photo-path-out-of-bounds', async () => {
  const photoSet = { photos: [{ id: 'escape', file: '../../package.json', kind: 'exterior', azimuth: 0, elevation: 0 }] };

  // 审计原状：越界文件被读入后抛 `Input buffer contains unsupported image format`。
  const { value: diag, reads } = await withReadProbe(
    () => diagnoseConversion(EMPTY_MODEL, CATALOG, photoSet, LANTERN_DIR, { noRender: true }),
  );

  assert.equal(diag.ok, true, '越界照片应被跳过，而不是让整条诊断崩掉');
  const w = diag.ioWarnings.find((x) => x.code === PHOTO_IO_CODES.outOfBounds);
  assert.ok(w, '必须带 photo-path-out-of-bounds 具名 warning');
  assert.equal(w.photoId, 'escape');
  assert.equal(w.file, '../../package.json');

  // 硬要求：**不读取越界文件**。不是在读了之后丢弃，而是根本不做 fs 调用。
  const escapedAbs = path.join(ROOT, 'package.json');
  const escaped = reads.filter((p) => path.resolve(p) === escapedAbs);
  assert.deepEqual(escaped, [], `越界路径不得被读取，实际读到：${escaped.join(', ')}`);
});

test('P1-3: 绝对路径指向照片目录之外同样被拒（越界判定不依赖相对写法）', async () => {
  const outsideAbs = path.join(ROOT, 'package.json');
  const photoSet = { photos: [{ id: 'abs_escape', file: outsideAbs, kind: 'exterior', azimuth: 0, elevation: 0 }] };
  const { value: diag, reads } = await withReadProbe(
    () => diagnoseConversion(EMPTY_MODEL, CATALOG, photoSet, LANTERN_DIR, { noRender: true }),
  );
  assert.equal(diag.ok, true);
  assert.ok(diag.ioWarnings.some((x) => x.code === PHOTO_IO_CODES.outOfBounds && x.photoId === 'abs_escape'));
  assert.deepEqual(reads.filter((p) => path.resolve(p) === outsideAbs), [], '绝对路径越界同样不得被读取');
});

test('P1-3: resolveSafePhotoPath 只做词法判断，越界时不触碰文件系统', () => {
  const dirInfo = normalizePhotoDir(LANTERN_DIR);
  assert.equal(dirInfo.ok, true);

  const ok = resolveSafePhotoPath(dirInfo, 'lantern_gt_base_ortho.jpg');
  assert.equal(ok.ok, true);
  assert.equal(ok.path, path.join(LANTERN_DIR, 'lantern_gt_base_ortho.jpg'));

  // 注意：`../lantern-photos-gt/x.png` 会解析回照片目录自身，属于**合法**写法（不是越界）；
  // 真正越界的是 `..` 之后再往别的目录去。
  for (const bad of ['../../package.json', '..', '../cottage.photos.json', '/etc/passwd']) {
    const r = resolveSafePhotoPath(dirInfo, bad);
    assert.equal(r.ok, false, `${bad} 必须被判越界`);
    assert.equal(r.code, PHOTO_IO_CODES.outOfBounds, `${bad} 的 code 必须是 photo-path-out-of-bounds`);
  }

  // 目录自身（file='.'）不算越界，但也不是照片：由 readPhotoBufferSafe 判缺失。
  assert.equal(resolveSafePhotoPath(dirInfo, '.').ok, true);

  // 非字符串 / 空串 file
  for (const bad of [null, undefined, '', '  ', 12]) {
    const r = resolveSafePhotoPath(dirInfo, bad);
    assert.equal(r.ok, false);
    assert.equal(r.code, PHOTO_IO_CODES.fileInvalid);
  }
});

test('P1-3: 越界路径下 readPhotoBufferSafe 不返回任何字节', () => {
  const dirInfo = normalizePhotoDir(LANTERN_DIR);
  const r = readPhotoBufferSafe(dirInfo, '../../package.json');
  assert.equal(r.ok, false);
  assert.equal(r.code, PHOTO_IO_CODES.outOfBounds);
  assert.equal(r.buf, undefined, '越界路径不得带回任何文件内容');
});

test('P1-3: 越界照片不会从 calibratePoses / L4 这类自行读盘的子诊断漏出去', async () => {
  // 只把 diagnoseConversion 的入口收成 fail-closed 是不够的：calibratePoses 会自己按
  // `photoDir + p.file` 再读一遍，L4 重建也会自己读层图。所以渲染口径下（有 session 时
  // calibratePoses 才会跑）也要断言越界文件零次被读。
  const photoSet = {
    photos: [
      { id: 'escape', file: '../../package.json', kind: 'exterior', azimuth: 0, elevation: 5 },
      ...LANTERN_PHOTOS.photos,
    ],
  };
  // 这条断言必须真的跑到 calibratePoses 才算数，而它只在拿到渲染会话时才会跑。
  // 无 Chromium 的环境里 createRenderSession 会抛错、diagnoseConversion 静默把 session
  // 置 null，于是本用例看起来"通过"的东西其实是空数组——真实失败点会落到下面那条
  // poseCalibration 断言上。所以这里显式准备会话：优先真浏览器，起不来就用仓库既有的
  // CPU 近似会话（diff.js 同款回退），保证任何环境都按渲染口径验证。
  const model = readJson('examples/lantern.reconstructed.v10.brick.json');
  let renderSession = null;
  try {
    renderSession = await createRenderSession(model, null);
  } catch {
    renderSession = createCpuRenderSession(model, CATALOG);
  }
  let diag, reads;
  try {
    ({ value: diag, reads } = await withReadProbe(
      () => diagnoseConversion(model, CATALOG, photoSet, LANTERN_DIR, {
        bands: 5, geom: 'param', sweepAzRange: [0], sweepElRange: [0], renderSession,
      }),
    ));
  } finally {
    await renderSession.close().catch(() => {});
  }
  assert.equal(diag.ok, true);
  assert.ok(diag.ioWarnings.some((w) => w.code === PHOTO_IO_CODES.outOfBounds && w.photoId === 'escape'));
  // 只盯**那个越界目标**（仓库根的 package.json）：playwright 等依赖自己也会读各自的 package.json。
  const escapedAbs = path.join(ROOT, 'package.json');
  const escaped = reads.filter((p) => path.resolve(p) === escapedAbs);
  assert.deepEqual(escaped, [], `越界目标不得被任何子诊断读取，实际读到：${escaped.join(', ')}`);
  // 合法照片仍照常参与机位标定
  assert.ok(diag.poseCalibration.length >= 1, '合法照片仍应参与机位标定');
});

test('P1-3: isPhotoPathSafe 对越界/非法 file 返回 false，内联像素与层网格直接放行', () => {
  const dirInfo = normalizePhotoDir(LANTERN_DIR);
  assert.equal(isPhotoPathSafe(dirInfo, { file: 'lantern_gt_base_ortho.jpg' }), true);
  assert.equal(isPhotoPathSafe(dirInfo, { file: '../../package.json' }), false);
  assert.equal(isPhotoPathSafe(dirInfo, { file: '' }), false);
  assert.equal(isPhotoPathSafe(dirInfo, {}), false);
  assert.equal(isPhotoPathSafe(normalizePhotoDir(null), { file: 'a.png' }), false);
  // 不需要读盘的内联数据不该被文件路径判定挡住
  assert.equal(isPhotoPathSafe(dirInfo, { grid: [[1]] }), true);
  assert.equal(isPhotoPathSafe(dirInfo, { rgba: [0, 0, 0, 255], width: 1, height: 1 }), true);
});

// ---------------------------------------------------------------- 3) 不可解码文件

test('P1-3: 合法路径但非图片内容 → photo-decode-failed，不抛未捕获异常', async () => {
  const dir = mkTmp();
  // 真实的「合法路径 + 非图片字节」：把 package.json 复制进照片目录。
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'not-an-image.png'));
  // 顺便放一张真照片，确认坏文件被跳过、好文件照常参与诊断。
  fs.copyFileSync(path.join(LANTERN_DIR, 'lantern_gt_base_ortho.jpg'), path.join(dir, 'good.jpg'));

  const photoSet = {
    photos: [
      { id: 'broken', file: 'not-an-image.png', kind: 'exterior', azimuth: 0, elevation: 0 },
      { id: 'good', file: 'good.jpg', kind: 'exterior', azimuth: 0, elevation: 0 },
    ],
  };

  const diag = await diagnoseConversion(EMPTY_MODEL, CATALOG, photoSet, dir, { noRender: true });
  assert.equal(diag.ok, true, '解码失败必须被吞成 warning，不能让诊断整体失败');
  const w = diag.ioWarnings.find((x) => x.code === PHOTO_IO_CODES.decodeFailed);
  assert.ok(w, '必须带 photo-decode-failed 具名 warning');
  assert.equal(w.photoId, 'broken');
  // 坏文件被跳过不影响好文件：维度反解仍拿到了这张照片的宽高比证据。
  assert.ok(diag.dimensionSolver?.aspectRatios?.target, '正常照片仍应参与反解');
});

test('P1-3: analyzeModelLayers 对不可解码文件同样 fail-closed', async () => {
  const dir = mkTmp();
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(dir, 'broken.png'));
  const res = await analyzeModelLayers(dir, { photos: [{ id: 'broken', file: 'broken.png', kind: 'exterior', azimuth: 0, elevation: 0 }] }, { bands: 3 });
  assert.equal(res.ok, true);
  assert.equal(res.photos.length, 0);
  assert.ok(res.ioWarnings.some((w) => w.code === PHOTO_IO_CODES.decodeFailed));
});

test('P1-3: 外部实拍掩膜的绑定失败仍原样上抛（安全判定不得降级成 warning）', async () => {
  const dir = mkTmp();
  fs.copyFileSync(path.join(LANTERN_DIR, 'lantern_gt_base_ortho.jpg'), path.join(dir, 'photo.jpg'));
  const photo = {
    id: 'bad-mask', file: 'photo.jpg', kind: 'exterior', azimuth: 0, elevation: 0,
    // 哈希对不上的外部掩膜：必须抛 ExternalPhotoMaskError，而不是被 photo-decode-failed 吞掉。
    foregroundMask: { file: 'photo.jpg', sha256: 'a'.repeat(64), photoSha256: 'b'.repeat(64) },
  };
  await assert.rejects(
    () => readPhotoMask(normalizePhotoDir(dir), photo, { dir, height: 320 }),
    (e) => e?.name === 'ExternalPhotoMaskError',
  );
});

// ---------------------------------------------------------------- 4) 向后兼容

test('P1-3: 合法照片集的诊断数值与既有基线一致，且不新增任何 ioWarnings', async () => {
  const diag = await diagnoseConversion(readJson('examples/lantern.reconstructed.v10.brick.json'), CATALOG, LANTERN_PHOTOS, LANTERN_DIR, {
    noRender: true, bands: 5,
  });

  // 与 `out/phase4-audit/p13-baseline/before/diagnose.lantern-gt.norender.json` 同源的一组锚点值：
  // 改动前后逐字节相同（见 AUDIT 修复记录）。这里只钉几个最能反映「照片读取路径没被改坏」的数。
  assert.equal(diag.ok, true);
  assert.equal(diag.photoDirValid, undefined, '合法输入不得新增 photoDirValid 字段');
  assert.equal(diag.ioWarnings, undefined, '合法输入不得产生任何 ioWarnings');
  assert.equal(diag.modelSpan.xStuds, 10);
  assert.equal(diag.modelSpan.yPlates, 36);
  assert.equal(diag.solvedDimensions.xStuds, 9);
  assert.equal(diag.solvedDimensions.yPlates, 36);
  assert.equal(diag.dimensionSolver.aspectRatios.target.xy, 0.591);
  assert.equal(diag.dimensionSolver.aspectRatios.target.xz, 0.993);
  assert.equal(diag.prescriptions.length, 5);
  // 四张 GT 照片全部参与反解（照片读取路径仍按原口径工作）
  assert.equal(diag.dimensionSolver.aspectRatios.sources.xy.count, 2);
  assert.equal(diag.dimensionSolver.aspectRatios.sources.xz.count, 2);
});

test('P1-3: 缺失照片沿用历史口径静默跳过（不新增 warning、不改变结果）', async () => {
  const photoSet = {
    photos: [
      { id: 'missing', file: 'does-not-exist.png', kind: 'exterior', azimuth: 0, elevation: 0 },
      ...LANTERN_PHOTOS.photos,
    ],
  };
  const diag = await diagnoseConversion(readJson('examples/lantern.reconstructed.v10.brick.json'), CATALOG, photoSet, LANTERN_DIR, {
    noRender: true, bands: 5,
  });
  assert.equal(diag.ok, true);
  assert.equal(diag.ioWarnings, undefined, '缺失文件是历史静默口径，不得因此新增 warning');
  assert.equal(diag.prescriptions.length, 5, '缺失照片不得改变诊断结果');
});
