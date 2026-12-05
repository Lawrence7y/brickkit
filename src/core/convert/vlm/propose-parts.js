/**
 * Deterministic, offline observations-to-part proposal mapping.
 * This module only reads the supplied catalog object. It never guesses a part
 * number and never creates a placement or a coordinate.
 */

const asArray = (value) => (value == null ? [] : Array.isArray(value) ? value : [value]);
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sourceOrder = { inventory: 0, surface: 1, cavity: 2, assembly: 3 };

function catalogParts(catalog) {
  if (catalog?.parts && typeof catalog.parts === 'object') return catalog.parts;
  return isRecord(catalog) ? catalog : {};
}

function colorsFor(item) {
  const colors = asArray(item?.color);
  return colors.length ? colors : [item?.color ?? null];
}

function countFor(item) {
  if (Array.isArray(item?.count)) return { count: item.count.slice(0, 2), countRange: item.count.slice(0, 2) };
  if (item?.count !== undefined) return { count: item.count, countRange: [item.count, item.count] };
  const min = item?.min ?? 1;
  const max = item?.max ?? min;
  return { count: min === max ? min : [min, max], countRange: [min, max] };
}

function hintRecord(item, source, part, color, extra = {}) {
  const count = countFor(item);
  return {
    part,
    color,
    source,
    ...(item?.feature ? { feature: item.feature } : {}),
    ...(item?.id ? { observationId: item.id } : {}),
    ...(item?.evidence ? { evidence: asArray(item.evidence).slice() } : {}),
    ...count,
    ...extra,
  };
}

function addPart(part, item, source, parts, warnings, seenMissing, extra = {}) {
  if (part === undefined || part === null || part === '') return;
  const id = String(part);
  const defs = catalogParts(item.catalog);
  if (!defs[id]) {
    if (!seenMissing.has(`${source}|${id}`)) {
      seenMissing.add(`${source}|${id}`);
      warnings.push({ code: 'catalog-missing', part: id, source, msg: `观察中的零件 ${id} 不在目录中，已保留为告警` });
    }
    return;
  }
  for (const color of colorsFor(item.value)) {
    parts.push(hintRecord(item.value, source, id, color, extra));
  }
}

function addHints(item, source, parts, warnings, seenMissing, extra = {}) {
  const value = item.value;
  const hints = asArray(value?.partHints ?? value?.parts ?? value?.part);
  for (const hint of hints) {
    const part = isRecord(hint) ? (hint.part ?? hint.partId) : hint;
    addPart(part, { catalog: item.catalog, value }, source, parts, warnings, seenMissing, extra);
  }
}

/**
 * @param {object} observations ObservationSet v1/v2
 * @param {object} catalog Catalog with a parts object
 * @returns {{proposals:Array<object>, shapeHints:Array<object>, warnings:Array<object>}}
 */
export function proposeParts(observations = {}, catalog = {}) {
  if (isRecord(observations.observations) && (!catalog || !catalog.parts)) {
    catalog = observations.catalog || catalog;
    observations = observations.observations;
  }
  const wrapped = { catalog };
  const proposals = [];
  const shapeHints = [];
  const warnings = [];
  const seenMissing = new Set();

  for (const item of asArray(observations.inventory)) {
    const value = isRecord(item) ? item : {};
    for (const part of asArray(value.part)) {
      addPart(part, { ...wrapped, value }, 'inventory', proposals, warnings, seenMissing);
    }
  }

  for (const surface of asArray(observations.surfaces)) {
    const value = isRecord(surface) ? surface : {};
    const partHints = asArray(value.partHints).map((part) => isRecord(part) ? (part.part ?? part.partId) : part);
    shapeHints.push({
      source: 'surface',
      ...(value.id ? { id: value.id } : {}),
      ...(value.kind ? { kind: value.kind } : {}),
      ...(value.rot !== undefined ? { rot: value.rot } : {}),
      ...(value.region !== undefined ? { region: value.region } : {}),
      ...(partHints.length ? { partHints: partHints.slice() } : {}),
      ...(value.evidence ? { evidence: asArray(value.evidence).slice() } : {}),
      ...(value.confidence !== undefined ? { confidence: value.confidence } : {}),
    });
    for (const part of partHints) {
      addPart(part, { ...wrapped, value }, 'surface', proposals, warnings, seenMissing, {
        kind: value.kind,
        ...(value.rot !== undefined ? { rot: value.rot } : {}),
        ...(value.region !== undefined ? { region: value.region } : {}),
      });
    }
  }

  for (const cavity of asArray(observations.cavities)) {
    const value = isRecord(cavity) ? cavity : {};
    shapeHints.push({
      source: 'cavity',
      ...(value.id ? { id: value.id } : {}),
      ...(value.kind ? { kind: value.kind } : {}),
      ...(value.region !== undefined ? { region: value.region } : {}),
      ...(value.evidence ? { evidence: asArray(value.evidence).slice() } : {}),
      ...(value.confidence !== undefined ? { confidence: value.confidence } : {}),
    });
  }

  for (const assembly of asArray(observations.assemblies)) {
    const value = isRecord(assembly) ? assembly : {};
    shapeHints.push({
      source: 'assembly',
      ...(value.id ? { id: value.id } : {}),
      ...(value.mountOn ? { mountOn: value.mountOn } : {}),
      ...(value.faces ? { faces: value.faces } : {}),
      ...(value.up ? { up: value.up } : {}),
      ...(value.snot !== undefined ? { snot: value.snot } : {}),
    });
    addHints({ catalog, value }, 'assembly', proposals, warnings, seenMissing, {
      up: value.up,
      ...(value.snot !== undefined ? { snot: value.snot } : {}),
      ...(value.mountOn ? { mountOn: value.mountOn } : {}),
      ...(value.id ? { assemblyId: value.id } : {}),
    });
  }

  proposals.sort((a, b) => {
    const sourceDelta = (sourceOrder[a.source] ?? 99) - (sourceOrder[b.source] ?? 99);
    if (sourceDelta) return sourceDelta;
    const aKey = `${a.observationId ?? a.feature ?? a.assemblyId ?? ''}|${a.part}|${a.color ?? ''}|${a.kind ?? ''}`;
    const bKey = `${b.observationId ?? b.feature ?? b.assemblyId ?? ''}|${b.part}|${b.color ?? ''}|${b.kind ?? ''}`;
    return aKey.localeCompare(bKey);
  });
  shapeHints.sort((a, b) => `${a.source}|${a.id ?? ''}|${a.kind ?? ''}`.localeCompare(`${b.source}|${b.id ?? ''}|${b.kind ?? ''}`));
  warnings.sort((a, b) => `${a.code}|${a.source}|${a.part}`.localeCompare(`${b.code}|${b.source}|${b.part}`));

  return { proposals, shapeHints, warnings };
}

export const proposePartCandidates = proposeParts;
