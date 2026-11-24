// 优化快照与证据失效判定：把「一次优化决策所依赖的全部输入」压成一个可比较、可复核的快照。
//
// 边界（PRD §6 优化快照 / §7 候选回执的前置条件）：
//   · 本模块是纯函数层：不读模型语义、不渲染、不评估分数、不写文件、不取当前时间。
//     所有输入缺失一律落成 null / [] / 0，交给上层判定「证据够不够」，绝不抛错。
//   · 任何「内容摘要」都走 stableHash / sha256Bytes（session-store.js），禁止用 mtime、路径或
//     时间戳代替内容绑定。路径不变而内容被换掉（同一文件名重拍、掩膜重画、机位改标）
//     恰恰是最常见的一种，只有内容摘要能抓到。
//   · photosDir 只用于「文件是否存在」的探测（fs.existsSync），不参与任何内容摘要；
//     同一份内容放在不同目录得到的快照摘要必须相同（测试里钉住了这一条）。
//   · createdAt 只透传 input.createdAt，不自动 now()：同一输入必须得到同一快照。
//
// 规范化口径（决定了「什么改动必须让摘要变」）：
//   · 清单摘要 manifestDigest 覆盖照片的 id/file/sha256/kind/机位/state/subject/mechanism/掩膜，
//     以及清单级 skipped、mechanisms；条目按 id??file 排序，skipped 按 slot 排序，
//     mechanisms 按 id 排序——所以「只重排清单顺序」不产生新摘要，而「只改 roll / 只改 subject /
//     只撤 maskReviewed」必须产生新摘要。
//   · photoSetHash 走「按 file 排序的 file:sha256 行」的 sha256Bytes：优先 photoFiles（调用方
//     读过磁盘的字节摘要），缺失时退回清单里的 sha256 字段，都没有才为 null。
import fs from 'node:fs';
import path from 'node:path';

import { sha256Bytes, stableHash } from '../session-store.js';

export const OPTIMIZE_PROTOCOL = 'brickkit-optimization/1';
export const SNAPSHOT_SCHEMA = 'brickkit-optimization-snapshot/1';

/** 证据失效 code：数组顺序即 invalidateEvidence 的 push 顺序（机器可读，重排会破坏上层映射） */
export const EVIDENCE_CODES = Object.freeze([
  'model-mismatch',
  'photo-set-mismatch',
  'manifest-mismatch',
  'mask-bytes-mismatch',
  'mask-missing',
  'mask-review-revoked',
  'pose-mismatch',
  'scale-mismatch',
  'inventory-mismatch',
  'catalog-mismatch',
  'policy-mismatch',
  'algorithm-mismatch',
]);

// ---------------------------------------------------------------- 通用小工具

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** 有限数才保留，其余（null/NaN/Infinity/字符串）一律 null：摘要里不能混入不确定值 */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** 长哈希在 reason 里只留前 8 位；未绑定写成中文，便于直接读日志 */
const brief = (v) => {
  if (typeof v === 'string' && v) return v.slice(0, 8);
  return v === null || v === undefined ? '未绑定' : String(v);
};

/** 「有内容」判定：空对象/空数组视为没有（digest 落 null 而不是哈希一个空壳） */
function nonEmpty(value) {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

/** 现成摘要优先，否则对象非空时现算，都没有为 null */
function digestOf(given, value) {
  if (typeof given === 'string' && given) return given;
  return nonEmpty(value) ? stableHash(value) : null;
}

/** 探测存在性：任何 fs 异常都当成「不存在」，不向上抛（只影响 exists/missingFiles） */
function safeExists(target) {
  try {
    return fs.existsSync(target);
  } catch {
    return false;
  }
}

/** 清单对象可以是 {photos:[...]} 也可以直接是数组（调用方两种写法都出现过） */
function photoList(photos) {
  if (Array.isArray(photos)) return photos;
  if (photos && typeof photos === 'object' && Array.isArray(photos.photos)) return photos.photos;
  return null;
}

/** 主体框只认 4 个有限数，其余一律 null（subject 被改必须改变清单摘要） */
function subjectBox(subject) {
  if (!Array.isArray(subject) || subject.length !== 4) return null;
  const box = subject.map(num);
  return box.every((v) => v !== null) ? box : null;
}

// ---------------------------------------------------------------- 清单规范化

/**
 * 单个照片条目的清单投影。
 *
 * 规格清单之外只多一项 `maskReviewed`：只撤审核时其余 11 项完全相同，不纳入
 * manifestDigest 就会漏判「掩膜审核被撤销」这类最常见的证据退化。
 */
function manifestEntry(photo) {
  const p = photo && typeof photo === 'object' ? photo : {};
  const mask = typeof p.foregroundMask === 'string'
    ? { file: p.foregroundMask }
    : (p.foregroundMask && typeof p.foregroundMask === 'object' ? p.foregroundMask : null);
  return {
    id: p.id ?? null,
    file: p.file ?? null,
    sha256: p.sha256 ?? null,
    kind: p.kind ?? null,
    azimuth: num(p.azimuth),
    elevation: num(p.elevation),
    roll: num(p.roll),
    state: p.state ?? null,
    subject: subjectBox(p.subject),
    mechanism: p.mechanism ?? null,
    maskFile: p.maskFile ?? mask?.file ?? null,
    maskReviewed: p.maskReviewed === true || mask?.reviewed === true,
  };
}

const entryKey = (entry) => String(entry.id ?? entry.file ?? '');

/** 清单内容摘要：顺序无关，缺字段用 null；没有清单输入时为 null（= 未绑定） */
function manifestDigestOf(photos) {
  const list = photoList(photos);
  if (list === null) return null;
  const entries = list
    .map(manifestEntry)
    .sort((a, b) => cmp(entryKey(a), entryKey(b)));
  const source = photos && typeof photos === 'object' ? photos : {};
  const skipped = (Array.isArray(source.skipped) ? source.skipped : [])
    .map((s) => ({ slot: s?.slot ?? null, reason: s?.reason ?? null }))
    .sort((a, b) => cmp(String(a.slot ?? ''), String(b.slot ?? '')));
  const mechanisms = (Array.isArray(source.mechanisms) ? source.mechanisms : [])
    .map((m) => ({ id: m?.id ?? null, type: m?.type ?? null }))
    .sort((a, b) => cmp(String(a.id ?? ''), String(b.id ?? '')));
  return stableHash({ photos: entries, skipped, mechanisms });
}

/** 掩膜摘要条目：只有「确实有掩膜文件」的条目才产生一条 */
function maskDigestsOf(photos, digestByFile) {
  const list = photoList(photos) || [];
  const entries = [];
  const revoked = [];
  for (const photo of list) {
    const p = photo && typeof photo === 'object' ? photo : {};
    const mask = typeof p.foregroundMask === 'string'
      ? { file: p.foregroundMask }
      : (p.foregroundMask && typeof p.foregroundMask === 'object' ? p.foregroundMask : null);
    const file = p.maskFile ?? mask?.file ?? null;
    if (typeof file !== 'string' || !file) continue;   // 没有掩膜文件就没有掩膜字节可绑
    const fromFiles = digestByFile.get(file) || null;
    const reviewed = p.maskReviewed === true || mask?.reviewed === true;
    entries.push({
      id: p.id ?? null,
      file,
      sha256: (typeof mask?.sha256 === 'string' && mask.sha256) || p.maskSha256 || fromFiles?.sha256 || null,
      bytes: num(mask?.bytes ?? p.maskBytes ?? fromFiles?.bytes),
      reviewed,
    });
    if (!reviewed) revoked.push(p.id ?? file);
  }
  entries.sort((a, b) => cmp(String(a.id ?? a.file ?? ''), String(b.id ?? b.file ?? '')));
  revoked.sort((a, b) => cmp(String(a), String(b)));
  return { maskDigests: entries, maskReviewRevoked: revoked };
}

/** 「file:sha256」行：排序后拼字符串，顺序无关、改名必变 */
function fileShaLines(pairs) {
  const rows = [];
  for (const p of Array.isArray(pairs) ? pairs : []) {
    if (!p || typeof p.file !== 'string' || !p.file) continue;
    if (typeof p.sha256 !== 'string' || !p.sha256) continue;
    rows.push(`${p.file}:${p.sha256}`);
  }
  return rows.length ? rows.sort(cmp).join('\n') : null;
}

/** 库存规范化：part/color 可能是数字或字符串，统一 String() 后按 part|color 排序 */
function inventoryRow(item) {
  if (typeof item === 'string') return { part: item, color: '', qty: null };
  const o = item && typeof item === 'object' ? item : {};
  const part = o.part ?? o.id ?? '';
  const color = o.color ?? '';
  return {
    part: part === null || part === undefined ? '' : String(part),
    color: color === null || color === undefined ? '' : String(color),
    qty: num(o.qty ?? o.count),
  };
}

// ---------------------------------------------------------------- 快照构建

/**
 * 构建统一优化快照。所有输入可选；缺省一律 null / [] / 0，不抛错。
 * @param {object} [input] 见模块头与 PRD §6 的字段清单
 * @returns {object} 含 digest 的快照（digest = snapshotDigest(除 digest 外的全部字段)）
 */
export function buildOptimizationSnapshot(input = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const photos = source.photos ?? null;
  const list = photoList(photos);
  const photosDir = typeof source.photosDir === 'string' && source.photosDir ? source.photosDir : null;

  // 照片文件摘要：photoFiles 是「调用方读过磁盘后传入」的权威值，这里只做形状规范化
  const photoFiles = (Array.isArray(source.photoFiles) ? source.photoFiles : [])
    .filter((f) => f && typeof f === 'object' && typeof f.file === 'string' && f.file);
  const digestByFile = new Map();
  for (const f of photoFiles) {
    digestByFile.set(f.file, {
      sha256: typeof f.sha256 === 'string' && f.sha256 ? f.sha256 : null,
      bytes: num(f.bytes),
      exists: typeof f.exists === 'boolean' ? f.exists : null,
    });
  }

  const manifestFiles = [];
  const shaByFile = new Map();
  for (const p of list || []) {
    if (!p || typeof p !== 'object' || typeof p.file !== 'string' || !p.file) continue;
    if (!manifestFiles.includes(p.file)) manifestFiles.push(p.file);
    if (typeof p.sha256 === 'string' && p.sha256 && !shaByFile.has(p.file)) shaByFile.set(p.file, p.sha256);
  }

  // 文件字节表：photoFiles 条目 + （给了 photosDir 时）清单里出现的文件。
  //
  // **给了 photosDir 就必须真的读字节**：只探测「文件在不在」不足以做内容绑定——
  // 同一路径的照片被替换、被二次压缩、被重新导出，路径与 mtime 都可能不变。
  // 只有 `photoFiles` 显式传入却缺 sha256 时才退回「不读」（保持纯函数可测）。
  const files = new Set(digestByFile.keys());
  if (photosDir) for (const file of manifestFiles) files.add(file);
  const photoFileDigests = [];
  const missingFiles = [];
  for (const file of [...files].sort(cmp)) {
    const own = digestByFile.get(file) || null;
    let exists = typeof own?.exists === 'boolean' ? own.exists : null;
    // 优先级（内容绑定）：调用方显式给的 photoFiles 字节摘要 > **磁盘现读** > 清单登记值。
    // 清单登记的 sha256 只是「当初登记时」的声明，磁盘可能已被替换；只要给了 photosDir，
    // 就必须以磁盘字节为准，否则「换掉照片文件」检测不出来（PRD FR-02）。
    let sha256 = own?.sha256 ?? null;
    let bytes = own?.bytes ?? null;
    if (photosDir && !own?.sha256) {
      // 现读磁盘字节：读不到就是 missing（缺失本身必须改变摘要，不能当成 null 放过）。
      try {
        const buf = fs.readFileSync(path.join(photosDir, file));
        exists = true;
        sha256 = sha256Bytes(buf);
        bytes = buf.length;
      } catch {
        exists = false;
        sha256 = null;
        bytes = null;
      }
    } else if (photosDir) {
      exists = safeExists(path.join(photosDir, file));
    } else {
      // 没有 photosDir 时（纯函数调用）才用清单登记值：那是唯一可得的信息。
      sha256 = shaByFile.get(file) ?? null;
    }
    if (exists === false && !missingFiles.includes(file)) missingFiles.push(file);
    photoFileDigests.push({ file, sha256, bytes, exists });
  }
  missingFiles.sort(cmp);

  // 照片集内容哈希：photoFiles 完整 → 用它；否则用 photoFileDigests 里**现算出来**的字节摘要；
  // 两者都没有才退回清单登记的 sha256，最后才 null。
  //
  // 注意：`fileShaLines`/`computedLines` 必须统一成**字符串**再进 sha256Bytes。
  // 直接把数组传给 Buffer.from 会因为数组不是字符串而得到空串，哈希恒为「空集的 sha256」——
  // 那样无论照片怎么换，photoSetHash 都不变（实测踩到过）。
  const filesComplete = photoFiles.length > 0
    && photoFiles.every((f) => typeof f.sha256 === 'string' && f.sha256);
  const computedLines = photoFileDigests
    .filter((f) => typeof f.sha256 === 'string' && f.sha256)
    .map((f) => `${f.file}:${f.sha256}`)
    .sort(cmp)
    .join('\n');
  const setLines = (filesComplete ? fileShaLines(photoFiles) : null)
    ?? (computedLines || null)
    ?? fileShaLines([...shaByFile].map(([file, sha256]) => ({ file, sha256 })));
  const photoSetHash = (typeof source.photoSetHash === 'string' && source.photoSetHash)
    || (setLines ? sha256Bytes(Buffer.from(setLines, 'utf8')) : null);

  const { maskDigests, maskReviewRevoked } = maskDigestsOf(photos, digestByFile);

  // 机位：给了 poses 就用，否则从清单抽；按 id 排序使 poseDigest 与顺序无关
  const poseSource = Array.isArray(source.poses) ? source.poses : (list || []);
  const poses = poseSource
    .filter((p) => p && typeof p === 'object')
    .map((p) => ({ id: p.id ?? null, azimuth: num(p.azimuth), elevation: num(p.elevation), roll: num(p.roll) }))
    .sort((a, b) => cmp(String(a.id ?? ''), String(b.id ?? '')));

  const scale = source.scale && typeof source.scale === 'object' ? source.scale : null;
  const inventory = Array.isArray(source.inventory) ? source.inventory : null;
  const normalizedInventory = (inventory || [])
    .map(inventoryRow)
    .sort((a, b) => cmp(`${a.part}|${a.color}`, `${b.part}|${b.color}`));

  const model = source.model ?? null;
  const modelSha = (typeof source.modelSha === 'string' && source.modelSha)
    || (model !== null ? stableHash(model) : null);

  const snapshot = {
    schema: SNAPSHOT_SCHEMA,
    protocol: OPTIMIZE_PROTOCOL,
    createdAt: typeof source.createdAt === 'string' ? source.createdAt : null,
    objective: typeof source.objective === 'string' && source.objective ? source.objective : null,
    modelSha,
    photoSetHash,
    manifestDigest: manifestDigestOf(photos),
    maskDigests,
    maskReviewRevoked,
    poseDigest: poses.length ? stableHash(poses) : null,
    poses,
    scaleDigest: digestOf(source.scaleDigest, scale),
    scale,
    inventoryDigest: digestOf(source.inventoryDigest, normalizedInventory),
    inventoryCount: inventory ? inventory.length : null,
    catalogDigest: digestOf(source.catalogDigest, source.catalog),
    policyDigest: digestOf(source.policyDigest, source.policy),
    algorithmDigest: digestOf(source.algorithmDigest, source.algorithm),
    photoFileDigests,
    photoCount: list ? list.length : 0,
    missingFiles,
  };
  return { ...snapshot, digest: snapshotDigest(snapshot) };
}

/** 快照内容摘要：把除 digest 外的全部字段一起 stableHash（键序无关、跨平台一致） */
export function snapshotDigest(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  const { digest: _ignored, ...rest } = snapshot;
  return stableHash(rest);
}

// ---------------------------------------------------------------- 证据失效判定

/**
 * 证据是否仍然有效。用于「旧报告 / 旧掩膜 / 旧机位在编译动作前被发现」。
 *
 * 口径：逐项严格比对快照与证据；每一项不一致产生一个固定 code（顺序见 EVIDENCE_CODES）。
 * 证据字段为 null/undefined 表示「没有绑定」：只要快照绑定了这一项，就按不一致处理——
 * 不可证明一致就不能放行（「不要静默通过」）。反过来，两侧都没绑定（快照本来就没这一项）
 * 不产生 code：那不叫证据失效，叫「这次决策不依赖它」。
 * 唯一的例外是 modelSha：证据没绑定模型一律算不一致（reason 写明「证据未绑定模型」），
 * 因为任何优化决策都隐含「针对某个模型」。
 *
 * @param {object} snapshot buildOptimizationSnapshot 的产物
 * @param {object} evidence 旧报告/旧掩膜登记的证据引用
 * @param {object} [options] { strictUnbound = false }：true 时「两侧都没绑定」也算不一致
 *   （最严口径，任何未绑定的摘要都会报警）；默认只在快照绑定了该项时报。
 * @returns {{valid: boolean, codes: string[], reasons: string[]}}
 */
export function invalidateEvidence(snapshot, evidence, options = {}) {
  const strictUnbound = options?.strictUnbound === true;
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const ev = evidence && typeof evidence === 'object' ? evidence : {};
  const codes = [];
  const reasons = [];
  const fail = (code, reason) => {
    if (!codes.includes(code)) codes.push(code);
    reasons.push(reason);
  };

  const digestReason = (label, field, expected, actual) => {
    if (actual === null || actual === undefined) {
      return `${label}已变更：证据未绑定 ${field}（快照为 ${brief(expected)}），不可证明一致。`;
    }
    return `${label}已变更：快照 ${field}=${brief(expected)}，证据 ${field}=${brief(actual)}。`;
  };

  /** 摘要是否不一致：证据未绑定时，快照确实绑定了才算不一致（strictUnbound 下一律算） */
  const bound = (v) => v !== null && v !== undefined;
  const differs = (expected, actual) => (bound(actual) ? actual !== expected : bound(expected) || strictUnbound);

  // 1) 模型：证据未绑定模型一律算不一致（reason 要写明）
  if (ev.modelSha === null || ev.modelSha === undefined) {
    fail('model-mismatch', `证据未绑定模型：modelSha 为 ${ev.modelSha === undefined ? '缺失' : 'null'}，无法证明证据仍在快照模型（${brief(snap.modelSha)}）上。`);
  } else if (ev.modelSha !== snap.modelSha) {
    fail('model-mismatch', `模型已变更：快照 modelSha=${brief(snap.modelSha)}，证据 modelSha=${brief(ev.modelSha)}。`);
  }

  // 2) 照片集内容
  if (differs(snap.photoSetHash, ev.photoSetHash)) {
    fail('photo-set-mismatch', digestReason('照片集内容', 'photoSetHash', snap.photoSetHash, ev.photoSetHash));
  }

  // 3) 清单内容（机位 / kind / state / subject / skipped / 掩膜审核）
  if (differs(snap.manifestDigest, ev.manifestDigest)) {
    fail('manifest-mismatch', digestReason('照片清单内容（机位/kind/state/subject/skipped）', 'manifestDigest', snap.manifestDigest, ev.manifestDigest));
  }

  // 4) 掩膜字节：同一 id 的 sha256 不同即失效；证据里没有该掩膜则报 mask-missing
  const snapMasks = Array.isArray(snap.maskDigests) ? snap.maskDigests : [];
  const evMasks = Array.isArray(ev.maskDigests) ? ev.maskDigests.filter((m) => m && typeof m === 'object') : [];
  const evMaskByKey = new Map(evMasks.map((m) => [String(m.id ?? m.file ?? ''), m]));
  const missingMasks = [];
  for (const mask of snapMasks) {
    const key = String(mask.id ?? mask.file ?? '');
    const actual = evMaskByKey.get(key);
    if (!actual) {
      missingMasks.push(`${mask.id ?? mask.file ?? '?'}（${mask.file ?? '?'}）`);
      continue;
    }
    if (actual.sha256 === null || actual.sha256 === undefined || actual.sha256 !== mask.sha256) {
      fail('mask-bytes-mismatch', `掩膜字节已变更：photo ${mask.id ?? '?'}（${mask.file ?? '?'}）快照 sha256=${brief(mask.sha256)}，证据 sha256=${brief(actual.sha256)}。`);
    }
  }
  if (missingMasks.length) {
    fail('mask-missing', `证据未包含 ${missingMasks.length} 个掩膜的字节摘要：${missingMasks.join('、')}，无法证明掩膜未改。`);
  }

  // 5) 掩膜审核被撤销：快照自己就记着「不可用」，与证据无关
  const revoked = Array.isArray(snap.maskReviewRevoked) ? snap.maskReviewRevoked : [];
  if (revoked.length) {
    fail('mask-review-revoked', `掩膜审核已被撤销：photo ${revoked.join('、')} 的 reviewed 不是 true，该掩膜不能作为优化依据。`);
  }

  // 6) 其余内容摘要：机位 / 尺度 / 库存 / 目录 / 策略 / 算法
  const digestPairs = [
    ['pose-mismatch', '机位（azimuth/elevation/roll）', 'poseDigest', snap.poseDigest, ev.poseDigest],
    ['scale-mismatch', '尺度约定', 'scaleDigest', snap.scaleDigest, ev.scaleDigest],
    ['inventory-mismatch', '库存', 'inventoryDigest', snap.inventoryDigest, ev.inventoryDigest],
    ['catalog-mismatch', '零件/颜色目录', 'catalogDigest', snap.catalogDigest, ev.catalogDigest],
    ['policy-mismatch', '优化策略参数', 'policyDigest', snap.policyDigest, ev.policyDigest],
    ['algorithm-mismatch', '算法配置', 'algorithmDigest', snap.algorithmDigest, ev.algorithmDigest],
  ];
  for (const [code, label, field, expected, actual] of digestPairs) {
    if (differs(expected, actual)) {
      fail(code, digestReason(label, field, expected, actual));
    }
  }

  return { valid: codes.length === 0, codes, reasons };
}
