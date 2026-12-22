/**
 * Phase 43C 辅助：不可辨/不可见实例的保守局部补拍指引（角度严格 null）。
 *
 * 只依据目录件号定义与候选变更的目录字段给出可核对特征；不凭坐标、旋转、颜色
 * 臆测「斜面/厚度」，不输出机位角度、不确认身份、不修改模型或锁。
 */

import { clipText } from './disambiguation-view-input.js';

const DETAIL_FEATURES = new Set(['厚度', '接口品种', '侧接口', '底孔', '外形尺寸', '局部接口细节']);

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const stable = (v) => (v === undefined ? null : JSON.stringify(v));

function catalogDef(catalog, partNumber) {
  if (typeof partNumber !== 'string') return null;
  const parts = isRecord(catalog?.parts) ? catalog.parts : catalog;
  const def = parts?.[partNumber];
  return isRecord(def) ? def : null;
}

function partOf(model, id) {
  return model.parts.find((p) => p.id === id) ?? null;
}

/** 目录件号差异 → 可人工核对的局部特征（保守白名单）。 */
export function detailFeatures(id, baseModel, hypotheses, catalog) {
  const base = partOf(baseModel, id);
  if (!base) return ['局部接口细节'];
  const features = new Set();
  for (const h of hypotheses) {
    const change = h.changes.find((c) => c.partId === id);
    if (!change) continue;
    const after = change.after;
    const baseDef = catalogDef(catalog, base.part);
    const candDef = catalogDef(catalog, after.part);
    if (baseDef && candDef) {
      if (baseDef.h !== candDef.h) features.add('厚度');
      if (baseDef.kind !== candDef.kind) features.add('接口品种');
      if (stable(baseDef.size) !== stable(candDef.size)) features.add('外形尺寸');
      if (stable(baseDef.sideFaces ?? baseDef.sideStuds) !== stable(candDef.sideFaces ?? candDef.sideStuds)) features.add('侧接口');
      if (stable(baseDef.recs ?? baseDef.receptors) !== stable(candDef.recs ?? candDef.receptors)) features.add('底孔');
    } else if (after.part !== base.part) {
      features.add('接口品种');
    }
  }
  const usable = [...features].filter((f) => DETAIL_FEATURES.has(f));
  return usable.length ? usable : ['局部接口细节'];
}

/**
 * 生成 detail 建议。situation 必须是已观察到的保守原因，不声称可区分。
 */
export function makeDetailSuggestion(id, situation, features = ['局部接口细节']) {
  const reason = `零件 ${id}：${situation}；仅能按目录件号定义保守核对${features.join('、')}差异，建议对该实例局部做特写补拍并保持光线与尺度稳定，供人工复核。此处仅为几何预测与拍摄建议，不代表实测机位或已可分辨，不确认身份、不修改模型或锁。`;
  return {
    kind: 'detail',
    partIds: [id],
    azimuth: null,
    elevation: null,
    reason: clipText(reason),
    precision: 'detail-only',
  };
}
