#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluatePartVisual } from '../src/core/photos/part-visual.js';
import { extractPhotoMask, ROOT } from '../src/core/diff/mask-extract.js';
import { loadRepoCatalog, catalogForModel } from './repair-visible.mjs';

const REPORT_FORMAT = 'brickkit-part-visual-set';
const REPORT_VERSION = '2.0';

function options(argv) {
  const values = {}; const flags = new Set(['force', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (!x.startsWith('--')) { (values._ ??= []).push(x); continue; }
    const k = x.slice(2);
    if (flags.has(k)) { values[k] = true; continue; }
    if (!['dir', 'out', 'photo', 'resolution'].includes(k) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`未知或缺值选项: ${x}`);
    values[k] = argv[++i];
  }
  return values;
}

function externalEvidence(p, verification, { valid, actual = null, errorCode = null } = {}) {
  const ext = p.foregroundMask;
  return {
    source: 'external-mask-png',
    verification,
    valid,
    errorCode,
    maskPath: 'external-mask-png',
    declared: { file: ext?.file ?? null, maskSha256: ext?.sha256 ?? null, photoSha256: ext?.photoSha256 ?? null, method: ext?.method ?? null, reviewed: ext?.reviewed === true },
    actual,
    reviewed: ext?.reviewed === true,
    reviewMeaning: '调用方审查声明；不是独立语义真值证明',
    degraded: valid !== true || ext?.reviewed !== true,
  };
}

function automaticEvidence(mask) {
  const degraded = mask.degraded ?? mask.maskDigest?.degraded ?? null;
  return {
    source: 'automatic-foreground',
    verification: 'no-external-mask-declaration',
    valid: null,
    errorCode: null,
    maskPath: mask.maskPath ?? mask.maskDigest?.maskPath ?? 'automatic-foreground',
    declared: null,
    actual: null,
    reviewed: null,
    reviewMeaning: '无外部掩膜审查声明；自动分割结果不能当作外部二值掩膜的可信证据',
    degraded,
  };
}

export async function runPartVisual(argv = []) {
  let a;
  try { a = options(argv); } catch (e) { return { code: 2, error: e.message }; }
  if (a.help) return { code: 0, help: 'node tools/part-visual.mjs <model.brick.json> <photos.json> --dir <照片目录> --out <report.json> [--resolution n] [--photo id] [--force]' };
  if (a._?.length !== 2 || !a.out || !a.dir) return { code: 2, error: '需要模型和照片清单，并提供 --dir、--out' };
  const resolution = Number(a.resolution ?? 256);
  if (!Number.isInteger(resolution) || resolution < 16 || resolution > 256) return { code: 2, error: `--resolution 必须是 16..256 的整数（收到 ${a.resolution ?? 256}）` };
  const [modelFile, photosFile] = a._.map((f) => path.resolve(f)), outFile = path.resolve(a.out);
  if ([modelFile, photosFile].some((p) => !fs.existsSync(p))) return { code: 2, error: '模型或照片清单不存在' };
  if (outFile === modelFile || outFile === photosFile) return { code: 2, error: '输出不得覆盖输入文件' };
  if (fs.existsSync(outFile) && !a.force) return { code: 2, error: `输出已存在（需 --force）: ${outFile}` };
  let model, manifest;
  try { model = JSON.parse(fs.readFileSync(modelFile, 'utf8')); manifest = JSON.parse(fs.readFileSync(photosFile, 'utf8')); }
  catch (e) { return { code: 2, error: `JSON 读取失败: ${e.message}` }; }
  const cat = catalogForModel(model, loadRepoCatalog(ROOT));
  const dir = path.resolve(a.dir);
  const photos = (manifest.photos ?? []).filter((p) => (!a.photo || p.id === a.photo) && ['exterior', 'top', 'bottom'].includes(p.kind ?? 'exterior') && (!p.state || p.state === 'closed'));
  if (!photos.length) return { code: 2, error: '没有匹配的整机照片' };
  const results = [];
  for (const p of photos) {
    const file = path.resolve(dir, p.file);
    if (!file.startsWith(`${dir}${path.sep}`) || !fs.existsSync(file)) { results.push({ photo: p.id, status: 'unknown', reason: 'photo-missing-or-outside-dir', maskEvidence: p.foregroundMask != null ? externalEvidence(p, 'rejected', { valid: false, errorCode: 'photo-missing-or-outside-dir' }) : automaticEvidence({}) }); continue; }
    const declaredExternal = p.foregroundMask != null;
    try {
      const buf = fs.readFileSync(file);
      // An explicitly supplied external mask is mandatory evidence: the shared
      // loader validates the photo SHA-256 and the mask-byte SHA-256 and throws
      // on any mismatch. There is deliberately no retry with subject/background
      // segmentation, so a broken declaration can never look like a clean result.
      const mask = await extractPhotoMask(buf, {
        height: resolution,
        subject: declaredExternal ? null : p.subject,
        foregroundMask: p.foregroundMask ?? null,
        dir,
        elevation: p.elevation,
      });
      if (declaredExternal && !mask.externalMask) {
        const err = new Error('声明了外部掩膜但读取结果不是外部掩膜（拒绝静默改用自动分割）');
        err.code = 'external-mask-not-honored';
        throw err;
      }
      const maskEvidence = declaredExternal
        ? externalEvidence(p, 'dual-sha256-verified', { valid: true, actual: { maskSha256: mask.externalMask?.sha256 ?? null, photoSha256: mask.externalMask?.photoSha256 ?? null } })
        : automaticEvidence(mask);
      const report = evaluatePartVisual(model, cat, { rgba: mask.rgba, photoMask: mask.mask, w: mask.w, h: mask.h, camera: { azimuth: p.azimuth ?? 0, elevation: p.elevation ?? 0, roll: p.roll ?? 0 }, maskEvidence });
      results.push({ photo: p.id, file: p.file, kind: p.kind ?? 'exterior', source: p.source ?? manifest.capture?.device ?? 'unspecified', maskEvidence, ...report });
    } catch (e) {
      results.push({
        photo: p.id, file: p.file, kind: p.kind ?? 'exterior', status: 'unknown',
        reason: `evaluation-failed: ${e.message}`, errorCode: e.code ?? null,
        maskEvidence: declaredExternal
          ? externalEvidence(p, 'rejected', { valid: false, errorCode: e.code ?? null })
          : { ...automaticEvidence({}), source: 'automatic-foreground', verification: 'failed', valid: false, degraded: true, errorCode: e.code ?? null },
      });
    }
  }

  const partRows = results.reduce((n, p) => n + (p.counts?.parts ?? 0), 0);
  const partJudgeable = results.reduce((n, p) => n + (p.coverage?.judgeable ?? 0), 0);
  const unknownReasons = {};
  for (const p of results) for (const [reason, count] of Object.entries(p.unknownReasons ?? {})) unknownReasons[reason] = (unknownReasons[reason] ?? 0) + count;
  const riskFlags = {};
  let lowConfidenceJudgments = 0;
  for (const p of results) for (const part of p.parts ?? []) {
    if (part.confidence === 'low') lowConfidenceJudgments++;
    for (const flag of part.riskFlags ?? []) riskFlags[flag] = (riskFlags[flag] ?? 0) + 1;
  }
  const maskSources = { 'external-mask-png': 0, 'automatic-foreground': 0, other: 0 };
  const verification = { 'dual-sha256-verified': 0, rejected: 0, 'no-external-mask-declaration': 0, other: 0 };
  for (const p of results) {
    const ev = p.maskEvidence ?? {};
    if (ev.source === 'external-mask-png') maskSources['external-mask-png']++;
    else if (ev.source === 'automatic-foreground') maskSources['automatic-foreground']++;
    else maskSources.other++;
    if (ev.verification === 'dual-sha256-verified') verification['dual-sha256-verified']++;
    else if (ev.verification === 'rejected' || ev.verification === 'failed') verification.rejected++;
    else if (ev.verification === 'no-external-mask-declaration') verification['no-external-mask-declaration']++;
    else verification.other++;
  }
  const summary = {
    photos: results.length,
    evaluated: results.filter((p) => p.status === 'evaluated').length,
    unknown: results.filter((p) => p.status === 'unknown').length,
    partMismatches: results.reduce((n, p) => n + (p.counts?.mismatch ?? 0), 0),
    partConsistent: results.reduce((n, p) => n + (p.counts?.consistent ?? 0), 0),
    partUnknown: results.reduce((n, p) => n + (p.counts?.unknown ?? 0), 0),
    partRows,
    judgeableParts: partJudgeable,
    judgeableCoverage: partRows ? +(partJudgeable / partRows).toFixed(4) : 0,
    maskSources,
    verification,
    reviewedMasks: results.filter((p) => p.maskEvidence?.reviewed === true).length,
    degradedMasks: results.filter((p) => p.maskEvidence?.degraded === true).length,
    alignmentGateFailures: results.filter((p) => p.alignment?.gate?.passed === false).length,
    lowConfidenceJudgments,
    riskFlags,
    unknownReasons,
  };
  const report = {
    format: REPORT_FORMAT, version: REPORT_VERSION,
    model: { file: modelFile, name: model.meta?.name ?? null, partCount: model.parts.length },
    maskPolicy: 'explicit external masks are mandatory evidence: dual SHA-256 (photo + mask bytes) verified before use; a failed declaration is reported as rejected and never retried with automatic segmentation',
    interpretation: 'status "unknown" is not agreement: unknown rows carry evidence gaps; judgeableCoverage only counts rows the run was willing to judge (consistent + mismatch).',
    photos: results, summary,
  };
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const data = `${JSON.stringify(report, null, 2)}\n`;
  // Single write-only artifact: never touch the model, manifest, photo or mask bytes.
  fs.writeFileSync(outFile, data, 'utf8');
  return { code: 0, report, outFile };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const result = await runPartVisual(process.argv.slice(2));
  if (result.help) process.stdout.write(`${result.help}\n`);
  else if (result.error) process.stderr.write(`${result.error}\n`);
  else { process.stdout.write(`${JSON.stringify(result.report.summary)}\n${result.outFile}\n`); }
  process.exitCode = result.code;
}
