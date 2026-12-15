#!/usr/bin/env node
/**
 * Phase 29 实拍同图对照工具（**只读**：不写掩膜、不写清单、不复制照片）。
 *
 * 它把 `docs/phase29-foreground.md` §5.4 的实拍对照逻辑做成可复用命令：同一份照片清单、同一批照片、
 * 同一个粗主体框下，跑一遍 `v1`（默认策略）与 `p29`（显式策略），把逐图结果与均值 JSON 打到 stdout。
 *
 * 三种“参考掩膜”来源都不需要本工具维护：
 *   · 清单里 `photos[].foregroundMask`（例如人工粗多边形 `reviewed:true / coarse-polygon`）→ 算 `iouVsReference`；
 *   · 清单里有但文件不存在 → 该图 `iouVsReference:null` 并记 `ref-missing` 警告（不静默跳过）；
 *   · 清单里没有 → 同样 `null`，只报两策略各自的统计。
 * **参考掩膜是人工粗描时，IoU 只用于同口径对照，不等于分割正确率**——工具会在 JSON 里带上
 * `referenceMask.reviewed` / `method` 与全局 `note`，避免下游把粗掩膜当精标。
 *
 * 输出（stdout 单行或多行 JSON，`--pretty` 可读格式）：
 *   schema / sourceManifest / photoDir / refDir / height / subjectMode / params / warnings / failed /
 *   counts / summary{...} / photos[{ id, file, subjectSource, subject, work,
 *   referenceMask{file,reviewed,method,sha256} , v1{iouVsReference,fgRatio,holes,degraded,reasons,...},
 *   p29{...}, delta }]
 *
 * 四条纪律：
 *   1) **只读**：源清单/源照片/参考掩膜全部只读，工具没有任何写盘路径；
 *   2) **无硬编码**：照片目录、清单、参考掩膜目录、工作高度、是否用 `proposeSubject()` 都是参数；
 *   3) **不收录照片**：输出里只有文件名、尺寸、哈希与指标，不含图像数据，也不复制任何文件；
 *   4) **可复核重复性**：每张图输出两策略掩膜的 `maskSha256`；`--deterministic` 还会去掉时间戳与耗时，
 *      于是同一输入两次运行的 stdout 应逐字节相同（可用 `diff <(...) <(...)` 验证）。
 *
 * 退出码：0 = 全部成功；1 = 有照片处理失败（见 `failed[]`）；2 = 参数/路径门禁拒绝。
 *
 * 用法：
 *   node tools/phase29-compare.mjs <photos.json> --dir <照片目录> [--ref-dir <参考掩膜目录>]
 *     [--height 512] [--photo-ids a,b] [--proposed-subject] [--deterministic] [--pretty]
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import sharp from 'sharp';

import {
  extractAutoForeground, extractAutoForegroundAutoSubject,
  AUTO_FOREGROUND_POLICY_V1, AUTO_FOREGROUND_POLICY_P29,
} from '../src/core/photos/auto-foreground.js';
import { maskIoU } from '../src/core/photos/auto-foreground-region.js';
import { proposeSubject } from '../src/core/convert/subject.js';

export const PHASE29_COMPARE_SCHEMA = 'phase29-compare/1';
const POLICIES = [AUTO_FOREGROUND_POLICY_V1, AUTO_FOREGROUND_POLICY_P29];
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const args = process.argv.slice(2);
const flag = (name, dflt = null) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = args[i + 1];
  return v == null || v.startsWith('--') ? true : v;
};
const has = (name) => args.includes(`--${name}`);
const numFlag = (name, dflt) => {
  const n = Number(flag(name, null));
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

function usage(msg) {
  if (msg) process.stderr.write(`\n[phase29-compare] ${msg}\n`);
  process.stderr.write(`
用法：
  node tools/phase29-compare.mjs <photos.json> --dir <照片目录> [选项]

必填：
  <photos.json>          照片清单（只读；只在内存里用，不会被改写）
  --dir <目录>           照片所在目录（只读）

参考掩膜（可选，用于 iouVsReference）：
  --ref-dir <目录>       清单里 foregroundMask.file 所在目录，默认与 --dir 相同
                         （粗多边形参考掩膜只作同口径对照，不代表分割正确率）

范围与参数：
  --height <px>          工作高度，默认 512
  --photo-ids a,b        只处理这些 id
  --proposed-subject     用 proposeSubject() 提议粗框；返回 null 时落回清单 subject 并标注 proposed-null
  --auto-subject         自动主体定位：候选框 + 可靠性评分；结果附 subjectSelection（含逐候选指标）
                         与 --proposed-subject 互斥
  --reestimate-gate <k>  可选（仅 --policy p29 生效）：迭代重估门控倍率 k；取消
                         “背景→前景”且屏障 < k × priorCut 的重估翻转（防背景泄漏）；缺省 0=关闭

输出：
  --deterministic        去掉 generatedAt 与 elapsedMs，使同一输入两次运行 stdout 逐字节相同
  --pretty               JSON 缩进输出（默认单行）
  -h, --help             本帮助

说明：本工具**只读**，不写掩膜/清单/照片；输出只含**源文件与目录的 basename**、尺寸、哈希与指标，
不含绝对路径（sourceManifest / photoDir / refDir 与 photos[].file 都已压成 basename）。
`);
  process.exit(2);
}

const VALUE_FLAGS = new Set(['dir', 'ref-dir', 'height', 'photo-ids', 'policy', 'reestimate-gate']);
const positional = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith('--')) {
    if (VALUE_FLAGS.has(a.slice(2))) i++;
    continue;
  }
  positional.push(a);
}
if (has('help') || has('h')) usage();

const manifestArg = positional[0];
if (!manifestArg) usage('缺少源照片清单 <photos.json>');
const dirArg = flag('dir', null);
if (!dirArg || dirArg === true) usage('缺少 --dir <照片目录>');
const refDirArg = flag('ref-dir', null);

const manifestPath = path.resolve(manifestArg);
const photoDir = path.resolve(dirArg);
const refDir = !refDirArg || refDirArg === true ? photoDir : path.resolve(refDirArg);
const height = numFlag('height', 512);
// auto 搜索本身只跑一个策略（默认 p29；v1 没有颜色闸门，也能跑但收益小）
const policyForAuto = flag('policy', AUTO_FOREGROUND_POLICY_P29) === AUTO_FOREGROUND_POLICY_V1
  ? AUTO_FOREGROUND_POLICY_V1 : AUTO_FOREGROUND_POLICY_P29;
const photoIds = (() => {
  const v = flag('photo-ids', null);
  if (!v || v === true) return null;
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
})();
const useProposed = has('proposed-subject');
const useAutoSubject = has('auto-subject');
const reestimateGateVal = (() => {
  // --reestimate-gate 严格解析：缺值（结尾或紧接着另一个 --flag）、空白、非十进制数字、
  // 负数、非有限值一律在分割/写盘之前拒绝（退出 2）；合法 0、0.5 与不传（=0）行为不变。
  const raw = flag('reestimate-gate', null);
  if (raw == null) return 0;
  if (raw === true) usage('--reestimate-gate 缺少取值（必须是非负有限十进制数，例如 0 或 0.5）');
  const s = typeof raw === 'string' ? raw : '';
  if (s === '' || s !== s.trim() || !/^\d+(?:\.\d+)?$/.test(s)) {
    usage(`--reestimate-gate 取值非法（必须是非负有限十进制数，例如 0 或 0.5）：${JSON.stringify(raw)}`);
  }
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) usage(`--reestimate-gate 必须是非负有限数：${JSON.stringify(raw)}`);
  return n;
})();
if (useProposed && useAutoSubject) usage('--proposed-subject 与 --auto-subject 互斥，请只选一个');
const deterministic = has('deterministic');
const pretty = has('pretty');

if (!fs.existsSync(manifestPath)) usage(`源清单不存在：${manifestPath}`);
if (!fs.existsSync(photoDir) || !fs.statSync(photoDir).isDirectory()) usage(`照片目录不存在：${photoDir}`);
if (!fs.existsSync(refDir) || !fs.statSync(refDir).isDirectory()) usage(`参考掩膜目录不存在：${refDir}`);

let photosSet;
try {
  photosSet = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (e) {
  usage(`源清单不是合法 JSON：${e.message}`);
}
if (!photosSet || !Array.isArray(photosSet.photos)) usage('源清单缺少 photos 数组');

/**
 * 读参考掩膜（灰度 >127 = 前景），最近邻缩放到工作尺寸。**不抛异常**：
 *   · 文件不存在 → `{ status: 'missing' }`（调用方只记一条 warning，不算失败）；
 *   · 文件损坏/不是图片 → `{ status: 'corrupt', message }`（调用方记结构化失败并继续其它图片）；
 *   · 正常 → `{ status: 'ok', mask, sha256, w, h }`。
 */
async function readReferenceMask(file, tw, th) {
  const abs = path.isAbsolute(file) ? file : path.join(refDir, file);
  if (!fs.existsSync(abs)) return { status: 'missing' };
  try {
    const { data, info } = await sharp(abs).extractChannel(0)
      .resize(tw, th, { kernel: 'nearest' }).raw().toBuffer({ resolveWithObject: true });
    const mask = new Uint8Array(info.width * info.height);
    for (let i = 0; i < mask.length; i++) mask[i] = data[i] > 127 ? 1 : 0;
    return { status: 'ok', mask, sha256: sha256(fs.readFileSync(abs)), w: info.width, h: info.height };
  } catch (e) {
    return { status: 'corrupt', message: e && e.message ? e.message : String(e) };
  }
}

const wanted = photoIds ? new Set(photoIds) : null;
const warnings = [];
const failed = [];
const rows = [];

for (const p of photosSet.photos) {
  if (!p || typeof p.id !== 'string') continue;
  if (wanted && !wanted.has(p.id)) continue;
  const file = typeof p.file === 'string' ? p.file : null;
  if (!file) {
    failed.push({ id: p.id, code: 'missing-file', msg: `${p.id} 缺少 photos[].file` });
    continue;
  }
  const absPhoto = path.isAbsolute(file) ? file : path.join(photoDir, file);
  let photoBuf;
  try {
    photoBuf = fs.readFileSync(absPhoto);
  } catch {
    failed.push({ id: p.id, code: 'photo-unreadable', msg: `${p.id} 照片读不到：${path.basename(absPhoto)}` });
    continue;
  }

  let subject = p.subject ?? null;
  let subjectSource = 'manifest';
  if (!useAutoSubject && useProposed) {
    let proposed = null;
    try {
      proposed = await proposeSubject(photoBuf);
    } catch (e) {
      warnings.push({ id: p.id, code: 'proposed-failed', msg: `${p.id} proposeSubject 失败（${e.message}），落回清单 subject` });
    }
    if (proposed) { subject = proposed; subjectSource = 'proposed'; } else { subjectSource = 'proposed-null'; }
  }

  // 自动主体搜索（--auto-subject）：结果自带所选框与逐候选指标；p29 那一列直接用这份结果。
  let autoSubject = null;
  if (useAutoSubject) {
    try {
      autoSubject = await extractAutoForegroundAutoSubject(photoBuf, {
        height, subject: p.subject ?? null, policy: policyForAuto,
        // 确定性输出必须连**嵌套**耗时一起去掉（subjectSelection.elapsedMs / 逐候选 metrics.elapsedMs）
        includeTiming: !deterministic,
        ...(reestimateGateVal > 0 ? { p29: { reestimateGate: reestimateGateVal } } : {}),
      });
      subjectSource = `auto:${autoSubject.subjectSelection.chosen.source}`;
      subject = autoSubject.subjectSelection.chosen.box;
    } catch (e) {
      failed.push({ id: p.id, code: 'auto-subject-failed', msg: `${p.id} 自动主体搜索失败：${e.message}` });
    }
  }

  const row = {
    id: p.id,
    file: path.basename(file),      // 只输出 basename：清单里若写的是绝对路径或带子目录，都不外泄本机路径
    kind: typeof p.kind === 'string' ? p.kind : null,
    azimuth: Number.isFinite(p.azimuth) ? p.azimuth : null,
    elevation: Number.isFinite(p.elevation) ? p.elevation : null,
    subjectSource,
    subject,
    work: null,
    subjectSelection: autoSubject ? autoSubject.subjectSelection : null,
    referenceMask: null,
    v1: null,
    p29: null,
    delta: null,
  };
  // 参考掩膜**每图只读一次**：第一次成功分割拿到工作尺寸后读，状态缓存；
  // 缺失/损坏都不重试，也不让第二策略重复读盘。
  let refState = null;
  for (const policy of POLICIES) {
    let res;
    try {
      res = (autoSubject && policy === policyForAuto)
        ? autoSubject
        : await extractAutoForeground(photoBuf, {
          height, subject, policy,
          ...(reestimateGateVal > 0 ? { p29: { reestimateGate: reestimateGateVal } } : {}),
        });
    } catch (e) {
      failed.push({ id: p.id, code: 'extract-failed', policy, msg: `${p.id} 分割失败（${policy}）：${e.message}` });
      row[policy] = { error: e.message };
      continue;
    }
    row.work = `${res.w}x${res.h}`;
    if (refState == null && p.foregroundMask && typeof p.foregroundMask.file === 'string') {
      refState = await readReferenceMask(p.foregroundMask.file, res.w, res.h);
      if (refState.status === 'missing') {
        warnings.push({
          id: p.id, code: 'ref-missing',
          msg: `${p.id} 清单声明了参考掩膜 ${path.basename(p.foregroundMask.file)}，但在 ${path.basename(refDir) || '.'} 下找不到（不作为失败，只是没有 iouVsReference）`,
        });
      } else if (refState.status === 'corrupt') {
        failed.push({
          id: p.id, code: 'ref-corrupt',
          msg: `${p.id} 的参考掩膜 ${path.basename(p.foregroundMask.file)} 读不出来（${refState.message}）：该图 iouVsReference 置空，其余图片继续`,
        });
      } else {
        row.referenceMask = {
          file: path.basename(p.foregroundMask.file),
          reviewed: p.foregroundMask.reviewed === true,
          method: typeof p.foregroundMask.method === 'string' ? p.foregroundMask.method : null,
          sha256: refState.sha256,
        };
        if (row.referenceMask.method === 'coarse-polygon') {
          warnings.push({
            id: p.id, code: 'ref-coarse',
            msg: `${p.id} 的参考掩膜是人工粗多边形（coarse-polygon）：iouVsReference 只作同口径对照，不是分割正确率`,
          });
        }
      }
    }
    const refUsable = refState && refState.status === 'ok'
      && refState.w === res.w && refState.h === res.h;
    const iou = refUsable ? maskIoU(res.mask, refState.mask) : null;
    row[policy] = {
      maskSha256: sha256(Buffer.from(res.mask)),
      iouVsReference: iou == null ? null : +iou.toFixed(4),
      fgRatio: +res.stats.foregroundRatio.toFixed(4),
      holes: res.stats.holes,
      degraded: res.degraded,
      undecidable: res.undecidable,
      crop: res.crop,
      confidence: res.confidence,
      reasons: res.reasons.map((r) => r.code),
      barrierCut: res.stats.barrierCut,
      priorCut: res.stats.priorCut,
      boxCoverage: res.stats.boxCoverage,
      thinRescue: res.stats.thinRescue,
      evidence: res.stats.evidence,
      ...(res.stats.reestimateGate ? { reestimateGate: res.stats.reestimateGate } : {}),
      ...(deterministic ? {} : { elapsedMs: res.stats.elapsedMs }),
    };
  }
  if (Number.isFinite(row.v1 && row.v1.iouVsReference) && Number.isFinite(row.p29 && row.p29.iouVsReference)) {
    row.delta = +(row.p29.iouVsReference - row.v1.iouVsReference).toFixed(4);
  }
  rows.push(row);
}

if (wanted && rows.length === 0) {
  warnings.push({ code: 'filter-matched-nothing', msg: `--photo-ids ${[...wanted].join(',')} 没有匹配到任何 photos[].id` });
}
// 汇总只统计“两策略 IoU 都是有限数”的配对：缺参考掩膜、参考损坏、或某策略分割失败的图一律不计入，
// 否则均值/胜负会被 null/NaN 悄悄污染。
const withRef = rows.filter((r) => Number.isFinite(r.v1 && r.v1.iouVsReference)
  && Number.isFinite(r.p29 && r.p29.iouVsReference));
const mean = (arr) => (arr.length ? arr.reduce((a, v) => a + v, 0) / arr.length : null);
const sumMs = (key) => rows.reduce((a, r) => a + (r[key] && Number.isFinite(r[key].elapsedMs) ? r[key].elapsedMs : 0), 0);
const summary = {
  photos: rows.length,
  withReference: withRef.length,
  v1MeanIoU: mean(withRef.map((r) => r.v1.iouVsReference)),
  p29MeanIoU: mean(withRef.map((r) => r.p29.iouVsReference)),
  wins: withRef.filter((r) => r.delta > 0.001).length,
  losses: withRef.filter((r) => r.delta < -0.001).length,
  ties: withRef.filter((r) => Math.abs(r.delta) <= 0.001).length,
  ...(deterministic ? {} : { v1TotalMs: sumMs('v1'), p29TotalMs: sumMs('p29') }),
};
if (summary.v1MeanIoU != null) summary.v1MeanIoU = +summary.v1MeanIoU.toFixed(4);
if (summary.p29MeanIoU != null) summary.p29MeanIoU = +summary.p29MeanIoU.toFixed(4);

const out = {
  schema: PHASE29_COMPARE_SCHEMA,
  ...(deterministic ? {} : { generatedAt: new Date().toISOString() }),
  sourceManifest: path.basename(manifestPath),
  photoDir: path.basename(photoDir) || '.',
  refDir: path.basename(refDir) || '.',
  height,
  subjectMode: useAutoSubject ? 'auto' : (useProposed ? 'proposed' : 'manifest'),
  params: { height, photoIds, proposedSubject: useProposed, autoSubject: useAutoSubject, autoPolicy: policyForAuto, reestimateGate: reestimateGateVal, deterministic },
  note:
    '参考掩膜若是人工粗描（例如 method=coarse-polygon，或 reviewed:false 的自动掩膜），'
    + 'IoU 只用于同一口径下的对照，不等于分割正确率；本工具只读，不写掩膜/清单/照片；'
    + '本输出只含源文件与目录的 basename，不含本机绝对路径。',
  warnings,
  failed,
  counts: { total: photosSet.photos.length, processed: rows.length, failed: failed.length },
  summary,
  photos: rows,
};

process.stdout.write(`${JSON.stringify(out, null, pretty ? 2 : 0)}\n`);
process.exit(failed.length ? 1 : 0);
