#!/usr/bin/env node
/** Independent visual part multiset scoring. */

const MAX_ITEMS = 10000;
const MAX_PART_NO_LENGTH = 200;
const MAX_COLOR = 1000000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateList(name, value) {
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array`);
  if (value.length > MAX_ITEMS) throw new RangeError(`${name} exceeds ${MAX_ITEMS} items`);
  return value.map((item, index) => {
    if (!isPlainObject(item)) throw new TypeError(`${name}[${index}] must be an object`);
    const { partNo, color } = item;
    if (typeof partNo !== 'string' || partNo.trim() === '' || partNo.length > MAX_PART_NO_LENGTH) {
      throw new TypeError(`${name}[${index}].partNo must be a bounded non-empty string`);
    }
    if (typeof color !== 'number' || !Number.isFinite(color) || !Number.isInteger(color)
      || color < 0 || color > MAX_COLOR) {
      throw new TypeError(`${name}[${index}].color must be a finite bounded integer`);
    }
    return { partNo, color };
  });
}

function countBy(items, key) {
  const counts = new Map();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) || 0) + 1);
  return counts;
}

function multisetMetrics(predicted, truth, key) {
  const pred = countBy(predicted, key);
  const gold = countBy(truth, key);
  let tp = 0;
  for (const [k, count] of pred) tp += Math.min(count, gold.get(k) || 0);
  const fp = predicted.length - tp;
  const fn = truth.length - tp;
  const precisionDenominator = predicted.length;
  const recallDenominator = truth.length;
  const precision = precisionDenominator === 0 ? (recallDenominator === 0 ? 1 : 0) : tp / precisionDenominator;
  const recall = recallDenominator === 0 ? (precisionDenominator === 0 ? 1 : 0) : tp / recallDenominator;
  const partF1 = tp * 2 + fp + fn === 0 ? 1 : (2 * tp) / (2 * tp + fp + fn);
  return { tp, fp, fn, precision, recall, partF1, precisionDenominator, recallDenominator };
}

function byPart(items) {
  return countBy(items, (item) => item.partNo);
}

function missingExtraByPart(predicted, truth) {
  const pred = byPart(predicted);
  const gold = byPart(truth);
  const missing = [];
  const extra = [];
  const keys = new Set([...pred.keys(), ...gold.keys()]);
  for (const partNo of [...keys].sort()) {
    const p = pred.get(partNo) || 0;
    const g = gold.get(partNo) || 0;
    if (g > p) missing.push({ partNo, count: g - p });
    if (p > g) extra.push({ partNo, count: p - g });
  }
  return { missing, extra };
}

function scoreOne(truth, prediction) {
  const part = multisetMetrics(prediction, truth, (item) => item.partNo);
  const color = multisetMetrics(prediction, truth, (item) => `${item.partNo}\u0000${item.color}`);
  const counts = missingExtraByPart(prediction, truth);
  const truthByPart = new Map();
  for (const item of truth) {
    if (!truthByPart.has(item.partNo)) truthByPart.set(item.partNo, []);
    truthByPart.get(item.partNo).push(item.color);
  }
  const predByPart = new Map();
  for (const item of prediction) {
    if (!predByPart.has(item.partNo)) predByPart.set(item.partNo, []);
    predByPart.get(item.partNo).push(item.color);
  }
  let wrongColorCount = 0;
  for (const [partNo, goldColors] of truthByPart) {
    const predColors = predByPart.get(partNo) || [];
    const goldCounts = countBy(goldColors, String);
    let same = 0;
    for (const color of predColors) {
      const available = goldCounts.get(String(color)) || 0;
      if (available > 0) { goldCounts.set(String(color), available - 1); same++; }
    }
    wrongColorCount += Math.min(goldColors.length, predColors.length) - same;
  }
  return {
    partF1: part.partF1,
    partColorF1: color.partF1,
    missing: counts.missing,
    extra: counts.extra,
    missingCount: part.fn,
    extraCount: part.fp,
    wrongColorCount,
    denominator: { predicted: prediction.length, truth: truth.length },
    tp: part.tp,
    fp: part.fp,
    fn: part.fn,
    partColor: { tp: color.tp, fp: color.fp, fn: color.fn },
    precision: part.precision,
    recall: part.recall,
  };
}

export function scoreVisualParts({ truth, baseline, proposed }) {
  const gold = validateList('truth', truth);
  const base = validateList('baseline', baseline);
  const next = validateList('proposed', proposed);
  return { baseline: scoreOne(gold, base), proposed: scoreOne(gold, next) };
}
