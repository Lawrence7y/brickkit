// 照片捕获分层规范、BOM 约束与目录过滤助手模块
// 对应 docs/源码深度诊断与演进规划-20261113.md §P1

import fs from 'node:fs';
import path from 'node:path';

/**
 * 3 种显式上传/捕获层级定义
 */
export const PHOTO_TIERS = Object.freeze({
  'ortho-minimal': Object.freeze({
    id: 'ortho-minimal',
    name: '正交五向极简',
    minPhotos: 5,
    description: '4 张正交平视 (0°, 90°, 180°, 270°) + 1 张顶视 (top)，无需 8 张斜视轨道或底视',
  }),
  'set-bom': Object.freeze({
    id: 'set-bom',
    name: '已知套装与BOM约束',
    minPhotos: 3,
    description: '已知官方套装零件清单 (BOM)，至少 3 张视角覆盖正、侧、顶锁定比例与朝向',
  }),
  'full-orbit': Object.freeze({
    id: 'full-orbit',
    name: '14机位完整环拍',
    minPhotos: 14,
    description: '8 张斜俯环拍 + 4 张平视 + 1 顶视 + 1 底视完整机位槽',
  }),
});

/** 最小角距离计算 (0..180) */
const angDist = (a, b) => {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return Math.min(d, 360 - d);
};

/**
 * 标准 14 槽位定义（不修改 core.js 的 PHOTO_SLOTS）
 */
export const FULL_ORBIT_SLOTS = Object.freeze([
  ...[0, 45, 90, 135, 180, 225, 270, 315].map((az) => ({
    id: `orbit-${az}`,
    group: '基础外观 · 斜上方一圈',
    az,
    el: [15, 50],
    hint: `方位 ${az}°、俯角约 30°`,
  })),
  ...[0, 90, 180, 270].map((az) => ({
    id: `flat-${az}`,
    group: '基础外观 · 平视',
    az,
    el: [-10, 15],
    hint: `方位 ${az}°、相机与模型同高`,
  })),
  { id: 'top', group: '基础外观 · 顶视', el: [70, 90], hint: '正上方往下拍' },
  { id: 'bottom', group: '基础外观 · 底视', kind: 'bottom', hint: '翻过来拍底面；不能翻就在 skipped 里说明原因' },
]);

/**
 * 正交五向槽位定义
 */
export const ORTHO_MINIMAL_SLOTS = Object.freeze([
  { id: 'flat-0', group: '正交外观 · 正面平视', az: 0, el: [-15, 25], hint: '正面正视 (0°)' },
  { id: 'flat-90', group: '正交外观 · 右面平视', az: 90, el: [-15, 25], hint: '右侧正视 (90°)' },
  { id: 'flat-180', group: '正交外观 · 背面平视', az: 180, el: [-15, 25], hint: '背面正视 (180°)' },
  { id: 'flat-270', group: '正交外观 · 左面平视', az: 270, el: [-15, 25], hint: '左侧正视 (270°)' },
  { id: 'top', group: '正交外观 · 顶视', el: [65, 90], hint: '正上方往下拍 (俯角 70°~90° 或 kind: top)' },
]);

/**
 * 规范化 BOM 数据输入
 * 支持：
 *   1. tools/fetch-bom.mjs 产出的 JSON 对象或文件路径 ({ format: 'brickkit-bom', parts: [...] })
 *   2. { parts: { [partNo]: count } }
 *   3. { [partNo]: count }
 *   4. [ { ldraw: '3001', qty: 4 }, ... ]
 */
export function normalizeBom(bom) {
  if (!bom) return null;
  let data = bom;
  if (typeof bom === 'string') {
    const trimmed = bom.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        data = JSON.parse(trimmed);
      } catch {
        return null;
      }
    } else {
      try {
        const content = fs.readFileSync(bom, 'utf8');
        data = JSON.parse(content);
      } catch {
        return null;
      }
    }
  }

  if (!data || typeof data !== 'object') return null;

  const entries = [];
  const counts = Object.create(null);
  let totalParts = 0;
  let set = null;

  if (typeof data.set === 'string') set = data.set;

  if (Array.isArray(data.parts)) {
    for (const item of data.parts) {
      if (!item) continue;
      const partId = String(item.ldraw || item.design || item.part || item.id || '').trim();
      if (!partId) continue;
      const qty = Number(item.qty ?? item.count ?? 1);
      const color = item.color !== undefined ? item.color : null;
      entries.push({ partId, qty, color, name: item.name || null });
      counts[partId] = (counts[partId] || 0) + qty;
      totalParts += qty;
    }
  } else if (data.parts && typeof data.parts === 'object') {
    for (const [k, v] of Object.entries(data.parts)) {
      const partId = String(k).trim();
      const qty = typeof v === 'number' ? v : Number(v?.qty ?? v?.count ?? 1);
      if (!partId || Number.isNaN(qty)) continue;
      entries.push({ partId, qty, color: v?.color ?? null, name: v?.name ?? null });
      counts[partId] = (counts[partId] || 0) + qty;
      totalParts += qty;
    }
  } else if (Array.isArray(data)) {
    for (const item of data) {
      if (!item) continue;
      if (typeof item === 'string') {
        const partId = item.trim();
        if (!partId) continue;
        entries.push({ partId, qty: 1, color: null, name: null });
        counts[partId] = (counts[partId] || 0) + 1;
        totalParts += 1;
      } else {
        const partId = String(item.ldraw || item.design || item.part || item.id || '').trim();
        if (!partId) continue;
        const qty = Number(item.qty ?? item.count ?? 1);
        entries.push({ partId, qty, color: item.color ?? null, name: item.name || null });
        counts[partId] = (counts[partId] || 0) + qty;
        totalParts += qty;
      }
    }
  } else {
    // 可能是扁平字典 { '3001': 4, '3002': 2 }
    for (const [k, v] of Object.entries(data)) {
      if (k === 'format' || k === 'version' || k === 'set') continue;
      const partId = String(k).trim();
      const qty = typeof v === 'number' ? v : Number(v?.qty ?? v?.count ?? 1);
      if (!partId || Number.isNaN(qty)) continue;
      entries.push({ partId, qty, color: v?.color ?? null, name: v?.name ?? null });
      counts[partId] = (counts[partId] || 0) + qty;
      totalParts += qty;
    }
  }

  return {
    set,
    entries,
    counts,
    totalParts,
    uniqueParts: Object.keys(counts).length,
  };
}

/**
 * 校验指定照片清单在特定分层下的完整性
 * @param {object} manifest 照片清单 ({ photos: [...], skipped?: [...] })
 * @param {string|null} dir 照片所在目录
 * @param {object} [opts]
 * @param {'full-orbit'|'ortho-minimal'|'set-bom'} [opts.preset='full-orbit']
 * @param {object|string} [opts.bom=null]
 * @returns {{ ok: boolean, preset: string, missingSlots: Array, warnings: Array, bomSummary: object|null, recommendedNext: string, haveSlots: Array, photoCount: number }}
 */
export function checkPhotoTier(manifest, dir, { preset = 'full-orbit', bom = null } = {}) {
  const selectedPreset = PHOTO_TIERS[preset] ? preset : 'full-orbit';
  const photos = Array.isArray(manifest?.photos) ? manifest.photos : [];
  const skippedList = Array.isArray(manifest?.skipped) ? manifest.skipped : [];
  const skippedMap = new Map();
  for (const s of skippedList) {
    if (s?.slot && s?.reason) skippedMap.set(s.slot, s.reason);
  }

  const warnings = [];
  const missingSlots = [];
  const haveSlots = [];

  // 文件存在性检查
  if (dir && typeof dir === 'string') {
    for (const p of photos) {
      if (p.file) {
        const fileAbs = path.isAbsolute(p.file) ? p.file : path.join(dir, p.file);
        if (!fs.existsSync(fileAbs)) {
          warnings.push({
            code: 'missing-file',
            msg: `照片文件不存在：${p.file}`,
            photoId: p.id || p.file,
          });
        }
      }
    }
  }

  const ext = photos.filter((p) => {
    const kind = p.kind || 'exterior';
    const state = p.state || 'closed';
    return (kind === 'exterior' || kind === 'bottom' || kind === 'top') && state === 'closed';
  });

  let bomSummary = null;

  if (selectedPreset === 'full-orbit') {
    for (const slot of FULL_ORBIT_SLOTS) {
      const hit = slot.kind === 'bottom'
        ? ext.find((p) => p.kind === 'bottom' || (typeof p.elevation === 'number' && p.elevation <= -60))
        : ext.find((p) => {
          if (p.kind !== 'exterior' && p.kind !== 'top') return false;
          if (typeof p.elevation !== 'number') return false;
          if (p.elevation < slot.el[0] || p.elevation > slot.el[1]) return false;
          if (slot.az !== undefined && angDist(p.azimuth ?? 999, slot.az) > 20) return false;
          return true;
        });

      if (hit) {
        haveSlots.push({ slot: slot.id, photo: hit.id || hit.file });
      } else if (skippedMap.has(slot.id)) {
        haveSlots.push({ slot: slot.id, skipped: skippedMap.get(slot.id) });
      } else {
        missingSlots.push({ slot: slot.id, group: slot.group, hint: slot.hint });
      }
    }
  } else if (selectedPreset === 'ortho-minimal') {
    for (const slot of ORTHO_MINIMAL_SLOTS) {
      const hit = slot.id === 'top'
        ? ext.find((p) => p.kind === 'top' || (typeof p.elevation === 'number' && p.elevation >= slot.el[0]))
        : ext.find((p) => {
          if (typeof p.elevation !== 'number' || typeof p.azimuth !== 'number') return false;
          if (p.elevation < slot.el[0] || p.elevation > slot.el[1]) return false;
          return angDist(p.azimuth, slot.az) <= 20;
        });

      if (hit) {
        haveSlots.push({ slot: slot.id, photo: hit.id || hit.file });
      } else {
        missingSlots.push({ slot: slot.id, group: slot.group, hint: slot.hint });
      }
    }
  } else if (selectedPreset === 'set-bom') {
    const normalized = normalizeBom(bom);
    if (!normalized || normalized.totalParts === 0) {
      warnings.push({
        code: 'missing-bom',
        msg: 'set-bom 预设需要提供有效的 BOM 零件清单（tools/fetch-bom.mjs 格式或零件件数映射）',
      });
    } else {
      bomSummary = {
        set: normalized.set,
        totalParts: normalized.totalParts,
        uniqueParts: normalized.uniqueParts,
        counts: normalized.counts,
      };
    }

    // set-bom 需要至少 3 个覆盖前、侧、顶的独立机位
    const frontHit = ext.find((p) => {
      if (typeof p.elevation === 'number' && (p.elevation < -20 || p.elevation > 60)) return false;
      if (typeof p.azimuth !== 'number') return false;
      return angDist(p.azimuth, 0) <= 30 || angDist(p.azimuth, 180) <= 30;
    });
    const sideHit = ext.find((p) => {
      if (typeof p.elevation === 'number' && (p.elevation < -20 || p.elevation > 60)) return false;
      if (typeof p.azimuth !== 'number') return false;
      return angDist(p.azimuth, 90) <= 30 || angDist(p.azimuth, 270) <= 30;
    });
    const topHit = ext.find((p) => p.kind === 'top' || (typeof p.elevation === 'number' && p.elevation >= 60));

    if (frontHit) haveSlots.push({ slot: 'view-front', photo: frontHit.id || frontHit.file });
    else missingSlots.push({ slot: 'view-front', group: 'BOM 定位机位', hint: '正面或背面视角（方位 0° 或 180°）' });

    if (sideHit) haveSlots.push({ slot: 'view-side', photo: sideHit.id || sideHit.file });
    else missingSlots.push({ slot: 'view-side', group: 'BOM 定位机位', hint: '侧面视角（方位 90° 或 270°）' });

    if (topHit) haveSlots.push({ slot: 'view-top', photo: topHit.id || topHit.file });
    else missingSlots.push({ slot: 'view-top', group: 'BOM 定位机位', hint: '顶部俯视（俯角 ≥ 60° 或 kind: top）' });

    const distinctPhotos = new Set([frontHit?.id || frontHit?.file, sideHit?.id || sideHit?.file, topHit?.id || topHit?.file].filter(Boolean));
    if (distinctPhotos.size < 3) {
      warnings.push({
        code: 'insufficient-views',
        msg: `set-bom 要求至少 3 张不重叠的独立视角，当前仅匹配 ${distinctPhotos.size} 张`,
      });
    }
  }

  const ok = missingSlots.length === 0 && warnings.filter((w) => w.code === 'missing-bom' || w.code === 'missing-file' || w.code === 'insufficient-views').length === 0;

  let recommendedNext = '机位与约束已满足，可进入脚手架生成或结构校验';
  if (!ok) {
    if (warnings.some((w) => w.code === 'missing-bom')) {
      recommendedNext = '请提供官方套装 BOM 零件清单（例如运行 tools/fetch-bom.mjs）';
    } else if (missingSlots.length > 0) {
      recommendedNext = `请补齐缺失槽位：${missingSlots.map((s) => s.slot).join(', ')}`;
    } else if (warnings.some((w) => w.code === 'missing-file')) {
      recommendedNext = '清单中引用的部分照片文件不存在，请核实上传或路径';
    }
  }

  return {
    ok,
    preset: selectedPreset,
    missingSlots,
    warnings,
    bomSummary,
    recommendedNext,
    haveSlots,
    photoCount: photos.length,
  };
}

/**
 * 根据 BOM 清单过滤零件库目录（返回允许的零件 ID、约束上限与过滤后的零件字典）
 * @param {object} catalog 零件目录对象（含 .parts 字典，或直接是零件字典）
 * @param {object|string} bom BOM 清单数据或文件路径
 * @returns {{ catalog: object, parts: object, allowedPartIds: string[], bomCounts: Record<string, number>, bomTotal: number, missingFromCatalog: string[] }}
 */
export function filterCatalogByBom(catalog, bom) {
  const normalized = normalizeBom(bom);
  const rawParts = (catalog && typeof catalog === 'object' && catalog.parts && typeof catalog.parts === 'object')
    ? catalog.parts
    : (catalog && typeof catalog === 'object' ? catalog : {});

  if (!normalized || Object.keys(normalized.counts).length === 0) {
    const allKeys = Object.keys(rawParts);
    return {
      catalog: catalog && catalog.parts ? { ...catalog } : { parts: { ...rawParts } },
      parts: { ...rawParts },
      allowedPartIds: allKeys,
      bomCounts: {},
      bomTotal: 0,
      missingFromCatalog: [],
    };
  }

  const filteredParts = {};
  const missingFromCatalog = [];
  const bomCounts = { ...normalized.counts };

  for (const [partId, count] of Object.entries(bomCounts)) {
    if (rawParts[partId]) {
      filteredParts[partId] = rawParts[partId];
    } else {
      missingFromCatalog.push(partId);
    }
  }

  const allowedPartIds = Object.keys(filteredParts);
  const filteredCatalog = (catalog && catalog.parts)
    ? { ...catalog, parts: filteredParts, bomLimits: bomCounts }
    : { parts: filteredParts, bomLimits: bomCounts };

  return {
    catalog: filteredCatalog,
    parts: filteredParts,
    allowedPartIds,
    bomCounts,
    bomTotal: normalized.totalParts,
    missingFromCatalog,
  };
}
