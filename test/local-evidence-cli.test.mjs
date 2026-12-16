import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';

import {
  verifyLocalPhotoFiles,
  LOCAL_PHOTO_INTEGRITY_STATES,
} from '../src/core/local-photo-files.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function mkTmp(prefix = 'brickkit-local-ev-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCatalogPatchPng(patchHex, bgHex = '#808080', size = 120) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = bgHex;
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = patchHex;
  const x = Math.round(size * 0.2);
  const y = Math.round(size * 0.2);
  const w = Math.round(size * 0.5);
  const h = Math.round(size * 0.5);
  ctx.fillRect(x, y, w, h);
  return canvas.toBuffer('image/png');
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  let json = null;
  const text = (res.stdout || '').trim();
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      const last = text.split('\n').pop();
      try { json = JSON.parse(last); } catch { json = null; }
    }
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function makeSelfContainedFixtures(tmpDir, opts = {}) {
  const photoRoot = path.join(tmpDir, 'photos');
  fs.mkdirSync(path.join(photoRoot, 'sub'), { recursive: true });

  // 颜色与 catalog/colors.json 对应：4=Red(#B40000), 14=Yellow(#FAC80A)
  const detailBytes = makeCatalogPatchPng('#B40000');
  const moduleBytes = makeCatalogPatchPng('#FAC80A');
  const interiorBytes = makeCatalogPatchPng('#B40000');
  const exteriorBytes = makeCatalogPatchPng('#F4F4F4');

  fs.writeFileSync(path.join(photoRoot, 'detail1.png'), detailBytes);
  fs.writeFileSync(path.join(photoRoot, 'sub', 'module1.png'), moduleBytes);
  fs.writeFileSync(path.join(photoRoot, 'interior1.png'), interiorBytes);
  fs.writeFileSync(path.join(photoRoot, 'exterior1.png'), exteriorBytes);

  const model = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'local-evidence-fixture', front: '+z' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1, evidence: ['ph_detail'] },
      { id: 'p2', part: '3024', color: 14, at: [0, 3, 0], rot: 0, step: 2, evidence: ['ph_module'] },
    ],
  };

  const photoSet = {
    format: 'brickbuild-photos',
    version: '0.2',
    model: 'model.brick.json',
    photos: [
      {
        id: 'ph_ext',
        file: 'exterior1.png',
        kind: 'exterior',
        azimuth: 0,
        elevation: 15,
        width: 120,
        height: 120,
        sha256: sha256Hex(exteriorBytes),
      },
      {
        id: 'ph_detail',
        file: 'detail1.png',
        kind: 'detail',
        width: 120,
        height: 120,
        partIds: ['p1'],
        sha256: opts.detailSha ?? sha256Hex(detailBytes),
      },
      {
        id: 'ph_module',
        file: 'sub/module1.png',
        kind: 'module',
        width: 120,
        height: 120,
        partIds: ['p2'],
        sha256: opts.moduleSha ?? sha256Hex(moduleBytes),
      },
      {
        id: 'ph_interior',
        file: 'interior1.png',
        kind: 'interior',
        width: 120,
        height: 120,
        partIds: ['p1', 'p2'],
        ...(opts.omitInteriorSha ? {} : { sha256: sha256Hex(interiorBytes) }),
      },
    ],
  };

  const observations = {
    format: 'brickbuild-observations',
    version: '0.1',
    photos: photoSet.photos.map((p) => ({ id: p.id })),
    inventory: [
      { feature: '红砖', part: ['3001'], color: [4], count: [1, 1], evidence: ['ph_detail'] },
      { feature: '黄板', part: ['3024'], color: [14], count: [1, 1], evidence: ['ph_module'] },
    ],
  };

  const modelFile = path.join(tmpDir, 'model.brick.json');
  const photosFile = path.join(tmpDir, 'photos.json');
  const obsFile = path.join(tmpDir, 'observations.json');
  writeJson(modelFile, model);
  writeJson(photosFile, photoSet);
  writeJson(obsFile, observations);

  return {
    photoRoot,
    modelFile,
    photosFile,
    obsFile,
    model,
    photoSet,
    observations,
    detailBytes,
    moduleBytes,
    interiorBytes,
  };
}

// ================================================================ 1. 核心模块导出与 Help / 用法校验

test('必需核心模块 src/core/local-evidence.js 与 src/core/local-appearance.js 存在且导出约定函数', async () => {
  const evMod = await import('../src/core/local-evidence.js');
  assert.equal(typeof evMod.auditLocalEvidence, 'function', 'src/core/local-evidence.js 必须导出 auditLocalEvidence');

  const appMod = await import('../src/core/local-appearance.js');
  assert.equal(typeof appMod.compareLocalAppearance, 'function', 'src/core/local-appearance.js 必须导出 compareLocalAppearance');
});

test('CLI --help 与 local-evidence --help 均包含 local-evidence 用法与局限声明', () => {
  const rootHelp = runCli(['--help']);
  assert.equal(rootHelp.status, 0);
  assert.match(rootHelp.stdout, /local-evidence/);
  assert.match(rootHelp.stdout, /--regions/);

  const cmdHelp = runCli(['local-evidence', '--help', '--pretty']);
  assert.equal(cmdHelp.status, 0);
  assert.equal(cmdHelp.json?.ok, true);
  assert.equal(cmdHelp.json?.command, 'local-evidence');
  assert.ok(Array.isArray(cmdHelp.json?.limitations) && cmdHelp.json.limitations.length >= 2);
});

test('local-evidence 缺少参数或 --regions 无 --dir 时退出码为 2', () => {
  const tmp = mkTmp();
  try {
    const { modelFile, photosFile } = makeSelfContainedFixtures(tmp);
    const regionsFile = path.join(tmp, 'regions.json');
    writeJson(regionsFile, [{ photoId: 'ph_detail', partId: 'p1', rectNorm: [0.25, 0.25, 0.3, 0.3] }]);

    const noModel = runCli(['local-evidence']);
    assert.equal(noModel.status, 2);
    assert.equal(noModel.json?.ok, false);

    const noPhotos = runCli(['local-evidence', modelFile]);
    assert.equal(noPhotos.status, 2);
    assert.equal(noPhotos.json?.ok, false);

    const regionsNoDir = runCli(['local-evidence', modelFile, '--photos', photosFile, '--regions', regionsFile]);
    assert.equal(regionsNoDir.status, 2);
    assert.equal(regionsNoDir.json?.ok, false);
    assert.match(regionsNoDir.json?.error || '', /--dir/);

    const badDir = runCli(['local-evidence', modelFile, '--photos', photosFile, '--dir', path.join(tmp, 'missing-dir')]);
    assert.equal(badDir.status, 2);
    assert.equal(badDir.json?.ok, false);

    const notArrayRegions = path.join(tmp, 'bad-regions.json');
    writeJson(notArrayRegions, { photoId: 'ph_detail' });
    const badRegionsRes = runCli([
      'local-evidence', modelFile, '--photos', photosFile, '--dir', path.join(tmp, 'photos'), '--regions', notArrayRegions,
    ]);
    assert.equal(badRegionsRes.status, 2);
    assert.equal(badRegionsRes.json?.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ================================================================ 2. 磁盘原图完整性核心校验

test('verifyLocalPhotoFiles：不传 dir 时只做元数据占位标记（not-checked-no-dir），绝不冒充已验证', () => {
  const tmp = mkTmp();
  try {
    const { photoSet } = makeSelfContainedFixtures(tmp, { omitInteriorSha: true });
    const res = verifyLocalPhotoFiles(photoSet, { dir: null });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'metadata-only');
    assert.equal(res.dirProvided, false);
    assert.equal(res.checked, false);
    assert.equal(res.allDeclaredHashesVerified, false);
    assert.equal(res.stats.localPhotos, 3);
    assert.equal(res.stats.verified, 0);
    assert.equal(res.stats.notCheckedNoDir, 3);
    assert.equal(res.stats.missingDeclaredHash, 1);
    assert.ok(res.photos.every((r) => r.status === LOCAL_PHOTO_INTEGRITY_STATES.NO_DIR && r.verified === false));
    assert.equal(res.byId.get('ph_interior').hasDeclaredSha256, false);
    assert.equal(res.byId.get('ph_detail').hasDeclaredSha256, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('verifyLocalPhotoFiles：传入 --dir 且原图与 SHA-256 一致时逐件 verified', () => {
  const tmp = mkTmp();
  try {
    const { photoRoot, photoSet } = makeSelfContainedFixtures(tmp);
    const res = verifyLocalPhotoFiles(photoSet, { dir: photoRoot });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'on-disk-sha256');
    assert.equal(res.dirProvided, true);
    assert.equal(res.checked, true);
    assert.equal(res.allDeclaredHashesVerified, true);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(res.warnings, []);
    assert.equal(res.stats.localPhotos, 3);
    assert.equal(res.stats.verified, 3);
    assert.equal(res.stats.notCheckedNoDir, 0);
    assert.ok(res.photos.every((r) => r.status === LOCAL_PHOTO_INTEGRITY_STATES.VERIFIED && r.verified === true));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('verifyLocalPhotoFiles：清晰区分 missing-declared-hash 与 verified / no-dir', () => {
  const tmp = mkTmp();
  try {
    const { photoRoot, photoSet } = makeSelfContainedFixtures(tmp, { omitInteriorSha: true });
    const res = verifyLocalPhotoFiles(photoSet, { dir: photoRoot });
    assert.equal(res.ok, true);
    assert.equal(res.allDeclaredHashesVerified, false);
    assert.equal(res.stats.verified, 2);
    assert.equal(res.stats.missingDeclaredHash, 1);
    assert.equal(res.byId.get('ph_interior').status, LOCAL_PHOTO_INTEGRITY_STATES.MISSING_DECLARED_HASH);
    assert.equal(res.byId.get('ph_interior').verified, false);
    assert.match(res.byId.get('ph_interior').actualSha256 || '', /^[0-9a-f]{64}$/);
    assert.equal(res.warnings.filter((w) => w.code === 'local-photo-missing-sha256').length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('verifyLocalPhotoFiles：真实 SHA-256 不一致（磁盘文件被篡改）与缺失文件均必失败', () => {
  const tmp = mkTmp();
  try {
    const { photoRoot, photoSet } = makeSelfContainedFixtures(tmp);
    fs.writeFileSync(path.join(photoRoot, 'detail1.png'), makeCatalogPatchPng('#1E5AA8'));
    fs.unlinkSync(path.join(photoRoot, 'interior1.png'));

    const res = verifyLocalPhotoFiles(photoSet, { dir: photoRoot });
    assert.equal(res.ok, false);
    assert.equal(res.allDeclaredHashesVerified, false);
    assert.equal(res.stats.verified, 1);
    assert.equal(res.stats.hashMismatches, 1);
    assert.equal(res.stats.missingFiles, 1);
    assert.equal(res.byId.get('ph_detail').status, LOCAL_PHOTO_INTEGRITY_STATES.HASH_MISMATCH);
    assert.equal(res.byId.get('ph_interior').status, LOCAL_PHOTO_INTEGRITY_STATES.MISSING_FILE);
    assert.ok(res.errors.some((e) => e.code === 'local-photo-hash-mismatch' && e.photoId === 'ph_detail'));
    assert.ok(res.errors.some((e) => e.code === 'local-photo-missing' && e.photoId === 'ph_interior'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('verifyLocalPhotoFiles：阻止绝对路径、.. 路径穿越及符号链接/目录联接逃逸', () => {
  const tmp = mkTmp();
  try {
    const photoRoot = path.join(tmp, 'root');
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(photoRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const secretBytes = makeCatalogPatchPng('#B40000');
    const secretAbs = path.join(outsideDir, 'secret.png');
    fs.writeFileSync(secretAbs, secretBytes);
    const secretSha = sha256Hex(secretBytes);

    let symlinkRel = null;
    const fileLink = path.join(photoRoot, 'link-secret.png');
    try {
      fs.symlinkSync(secretAbs, fileLink, 'file');
      symlinkRel = 'link-secret.png';
    } catch {
      const dirLink = path.join(photoRoot, 'link-dir');
      try {
        fs.symlinkSync(outsideDir, dirLink, process.platform === 'win32' ? 'junction' : 'dir');
        symlinkRel = 'link-dir/secret.png';
      } catch {
        symlinkRel = null;
      }
    }

    const photos = [
      { id: 'ph_trav', file: '../outside/secret.png', kind: 'detail', sha256: secretSha },
      { id: 'ph_abs', file: secretAbs, kind: 'module', sha256: secretSha },
    ];
    if (symlinkRel) {
      photos.push({ id: 'ph_sym', file: symlinkRel, kind: 'interior', sha256: secretSha });
    }

    const res = verifyLocalPhotoFiles({ format: 'brickbuild-photos', photos }, { dir: photoRoot });
    assert.equal(res.ok, false);
    assert.equal(res.stats.verified, 0);
    assert.equal(res.stats.pathEscapes, photos.length);
    assert.equal(res.byId.get('ph_trav').status, LOCAL_PHOTO_INTEGRITY_STATES.PATH_ESCAPE);
    assert.equal(res.byId.get('ph_abs').status, LOCAL_PHOTO_INTEGRITY_STATES.PATH_ESCAPE);
    if (symlinkRel) {
      assert.equal(res.byId.get('ph_sym').status, LOCAL_PHOTO_INTEGRITY_STATES.PATH_ESCAPE);
    }
    assert.equal(res.errors.filter((e) => e.code === 'local-photo-path-escape').length, photos.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ================================================================ 3. CLI 端到端集成测试

test('CLI local-evidence：无 --dir 元数据审计退出 0 并带范围局限声明（checkedLocalPhotos=0）', () => {
  const tmp = mkTmp();
  try {
    const { modelFile, photosFile, obsFile } = makeSelfContainedFixtures(tmp, { omitInteriorSha: true });
    const res = runCli(['local-evidence', modelFile, '--photos', photosFile, '--observations', obsFile, '--pretty']);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.fileIntegrity?.mode, 'metadata-only');
    assert.equal(res.json?.fileIntegrity?.dirProvided, false);
    assert.equal(res.json?.fileIntegrity?.checked, false);
    assert.equal(res.json?.stats?.totalLocalPhotos, 3);
    assert.equal(res.json?.stats?.localPhotos, 3);
    assert.equal(res.json?.stats?.checkedLocalPhotos, 0);
    assert.equal(res.json?.stats?.notCheckedNoDirPhotos, 3);
    assert.equal(res.json?.stats?.errors, res.json?.errors?.length);
    assert.equal(res.json?.stats?.warnings, res.json?.warnings?.length);
    assert.equal(res.json?.scopeAndLimitations?.linkageNotVisualMatch, true);
    assert.equal(res.json?.scopeAndLimitations?.hashNotVisualMatch, true);
    assert.equal(res.json?.scopeAndLimitations?.noGlobalScoring, true);
    assert.equal(res.json?.scopeAndLimitations?.noGeometryConfirmation, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI local-evidence：--dir 真实哈希失败返回退出码 1、统计一致且保留嵌套明细', () => {
  const tmp = mkTmp();
  try {
    const { photoRoot, modelFile, photosFile } = makeSelfContainedFixtures(tmp);
    fs.writeFileSync(path.join(photoRoot, 'detail1.png'), makeCatalogPatchPng('#1E5AA8'));
    const res = runCli(['local-evidence', modelFile, '--photos', photosFile, '--dir', photoRoot]);
    assert.equal(res.status, 1);
    assert.equal(res.json?.ok, false);
    assert.ok(res.json?.errors?.some((e) => e.code === 'local-photo-hash-mismatch'));
    assert.equal(res.json?.stats?.totalLocalPhotos, 3);
    assert.equal(res.json?.stats?.checkedLocalPhotos, 3);
    assert.equal(res.json?.stats?.hashMismatchPhotos, 1);
    assert.equal(res.json?.stats?.fileIntegrityErrors, 1);
    assert.equal(res.json?.stats?.errors, res.json?.errors?.length);
    assert.equal(res.json?.stats?.warnings, res.json?.warnings?.length);
    assert.equal(res.json?.fileIntegrity?.ok, false);
    assert.equal(res.json?.fileIntegrity?.errors?.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI local-evidence：--dir 完整通过与缺声明哈希区分', () => {
  const tmp = mkTmp();
  try {
    const { photoRoot, modelFile, photosFile } = makeSelfContainedFixtures(tmp, { omitInteriorSha: true });
    const res = runCli(['local-evidence', modelFile, '--photos', photosFile, '--dir', photoRoot]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.fileIntegrity?.mode, 'on-disk-sha256');
    assert.equal(res.json?.fileIntegrity?.allDeclaredHashesVerified, false);
    assert.equal(res.json?.stats?.totalLocalPhotos, 3);
    assert.equal(res.json?.stats?.checkedLocalPhotos, 3);
    assert.equal(res.json?.stats?.verifiedLocalPhotos, 2);
    assert.equal(res.json?.stats?.missingDeclaredHashPhotos, 1);
    assert.equal(res.json?.stats?.fileIntegrityWarnings, 1);
    assert.equal(res.json?.stats?.errors, res.json?.errors?.length);
    assert.equal(res.json?.stats?.warnings, res.json?.warnings?.length);
    assert.ok(res.json?.warnings?.some((w) => w.code === 'local-photo-missing-sha256'));
    const interiorRow = res.json?.photos?.find((p) => p.id === 'ph_interior');
    assert.equal(interiorRow?.fileIntegrity?.status, 'missing-declared-hash');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI local-evidence：--regions 真实 PNG 与匹配色块通过，非法区域或未知零件合并 errors 且退出码 1', () => {
  const tmp = mkTmp();
  try {
    const { photoRoot, modelFile, photosFile } = makeSelfContainedFixtures(tmp);

    const validRegionsFile = path.join(tmp, 'regions-valid.json');
    writeJson(validRegionsFile, [
      { photoId: 'ph_detail', partId: 'p1', rectNorm: [0.25, 0.25, 0.3, 0.3] },
    ]);
    const okRes = runCli([
      'local-evidence', modelFile, '--photos', photosFile, '--dir', photoRoot, '--regions', validRegionsFile,
    ]);
    assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
    assert.equal(okRes.json?.ok, true);
    assert.equal(okRes.json?.fileIntegrity?.allDeclaredHashesVerified, true);
    assert.equal(okRes.json?.stats?.checkedLocalPhotos, 3);
    assert.equal(okRes.json?.stats?.errors, okRes.json?.errors?.length);
    assert.equal(okRes.json?.stats?.warnings, okRes.json?.warnings?.length);
    assert.ok(okRes.json?.appearance && typeof okRes.json.appearance === 'object');
    assert.equal(okRes.json.appearance.ok, true);
    assert.equal(okRes.json.appearance.errors?.length ?? 0, 0);
    assert.ok(Array.isArray(okRes.json.appearance.comparisons) && okRes.json.appearance.comparisons.length === 1);
    assert.equal(okRes.json.appearance.comparisons[0]?.photoId, 'ph_detail');
    assert.equal(okRes.json.appearance.comparisons[0]?.partId, 'p1');

    const emptyRegionsFile = path.join(tmp, 'regions-empty.json');
    writeJson(emptyRegionsFile, []);
    const emptyRes = runCli([
      'local-evidence', modelFile, '--photos', photosFile, '--dir', photoRoot, '--regions', emptyRegionsFile,
    ]);
    assert.equal(emptyRes.status, 0, emptyRes.stderr || emptyRes.stdout);
    assert.equal(emptyRes.json?.appearance?.ok, true);
    assert.ok(emptyRes.json?.appearance?.warnings?.some((w) => w.code === 'no-regions'));
    assert.ok(emptyRes.json?.warnings?.some((w) => w.code === 'no-regions'));
    assert.equal(emptyRes.json?.stats?.appearanceWarnings, emptyRes.json?.appearance?.warnings?.length);
    assert.equal(emptyRes.json?.stats?.warnings, emptyRes.json?.warnings?.length);

    const invalidRectRegionsFile = path.join(tmp, 'regions-invalid-rect.json');
    writeJson(invalidRectRegionsFile, [
      { photoId: 'ph_detail', partId: 'p1', rectNorm: [1.2, 0.1, 0.2, 0.2] },
    ]);
    const badRectRes = runCli([
      'local-evidence', modelFile, '--photos', photosFile, '--dir', photoRoot, '--regions', invalidRectRegionsFile,
    ]);
    assert.equal(badRectRes.status, 1);
    assert.equal(badRectRes.json?.ok, false);
    assert.ok(badRectRes.json?.appearance && typeof badRectRes.json.appearance === 'object');
    assert.equal(badRectRes.json.appearance.ok, false);
    assert.ok(Array.isArray(badRectRes.json.appearance.errors) && badRectRes.json.appearance.errors.length > 0);
    assert.ok(badRectRes.json.errors?.some((e) => e.code === 'invalid-rect'));
    assert.equal(badRectRes.json.stats?.appearanceErrors, badRectRes.json.appearance.errors.length);
    assert.equal(badRectRes.json.stats?.errors, badRectRes.json.errors.length);
    assert.equal(badRectRes.json.stats?.warnings, badRectRes.json.warnings.length);

    const unknownPartRegionsFile = path.join(tmp, 'regions-unknown-part.json');
    writeJson(unknownPartRegionsFile, [
      { photoId: 'ph_detail', partId: 'unknown_part_xyz', rectNorm: [0.25, 0.25, 0.3, 0.3] },
    ]);
    const badPartRes = runCli([
      'local-evidence', modelFile, '--photos', photosFile, '--dir', photoRoot, '--regions', unknownPartRegionsFile,
    ]);
    assert.equal(badPartRes.status, 1);
    assert.equal(badPartRes.json?.ok, false);
    assert.ok(badPartRes.json?.appearance && typeof badPartRes.json.appearance === 'object');
    assert.equal(badPartRes.json.appearance.ok, false);
    assert.ok(Array.isArray(badPartRes.json.appearance.errors) && badPartRes.json.appearance.errors.length > 0);
    assert.ok(badPartRes.json.errors?.some((e) => e.code === 'unknown-part'));
    assert.equal(badPartRes.json.stats?.appearanceErrors, badPartRes.json.appearance.errors.length);
    assert.equal(badPartRes.json.stats?.errors, badPartRes.json.errors.length);
    assert.equal(badPartRes.json.stats?.warnings, badPartRes.json.warnings.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI local-evidence：大体积 --pretty JSON 报告通过 stdout 管道完整刷新不截断', () => {
  const tmp = mkTmp();
  try {
    const parts = Array.from({ length: 600 }, (_, i) => ({
      id: `p_${i + 1}`,
      part: '3001',
      color: 4,
      at: [i * 2, 0, 0],
      rot: 0,
      step: i + 1,
      status: 'confirmed',
      evidence: [`ph_${(i % 20) + 1}`],
    }));
    const photos = Array.from({ length: 20 }, (_, i) => ({
      id: `ph_${i + 1}`,
      file: `detail_${i + 1}.png`,
      kind: 'detail',
    }));
    const modelFile = path.join(tmp, 'large.brick.json');
    const photosFile = path.join(tmp, 'large.photos.json');
    writeJson(modelFile, { format: 'brickbuild', version: '0.2', parts });
    writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos });

    const res = runCli(['local-evidence', modelFile, '--photos', photosFile, '--pretty']);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.ok(res.stdout.length > 65536, `预期 stdout > 64KB，实际 ${res.stdout.length}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.stats.totalLocalPhotos, 20);
    assert.equal(parsed.stats.checkedLocalPhotos, 0);
    assert.equal(parsed.stats.notCheckedNoDirPhotos, 20);
    assert.equal(parsed.parts.length, 600);
    assert.equal(parsed.photos.length, 20);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
