/**
 * Phase 33 catalog search helper.
 *
 * Contract:
 *   - no query, no explicit scope: exactly the curated list (legacy behavior);
 *   - --all / scope=all: entire merged catalog (legacy filter behavior unchanged);
 *   - any exact merged part number (including alphanumeric IDs): findable without --all;
 *   - default query scope: curated + static verified high-use recommendations + alias targets;
 *   - alias links are ID mappings only; returned partId always names a real catalog entry;
 *   - mapped variants are labeled alternatives, never silent substitutions;
 *   - English/Chinese text keywords and dimensions keep the original search semantics.
 *
 * Does not read out/ audit files at runtime; metadata in ./search-metadata.mjs is static.
 */
import { partConnectors } from '../core.js';
import { parseDimensionQuery, searchByDimensions } from '../dimension-search.js';
import {
  ACTIVE_EXAMPLES_SOURCE, ALIAS_KIND_LABEL, ALIAS_LINKS, RECOMMENDED_EXT_ONLY,
  RELATED_ID_ENTRIES, RELATED_ID_SOURCE, SEARCH_METADATA_VERSION, SEARCH_NOTE_SOURCE,
  SEARCH_NOTES, USAGE_SOURCE, VARIANT_NOTES, VARIANT_SOURCE,
  ZH_ALIAS_OVERRIDES, ZH_DERIVED_SOURCE, deriveZhAlias,
} from './search-metadata.mjs';

export { searchByDimensions };

const norm = (v) => String(v ?? '').trim().toLowerCase();
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const lookupOwn = (obj, key) => (hasOwn(obj, key) ? obj[key] : undefined);
const PART_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/**
 * Exact part numbers must look like IDs: a single token, at least one digit, and not a
 * dimension expression. Without the digit guard, keywords such as "brick", "plate",
 * "snot", "hinge", "bracket" and "axle" were misread as IDs and returned zero hits.
 */
export function isExactPartQuery(query) {
  const q = String(query || '').trim();
  if (!q || !PART_ID_RE.test(q) || !/[0-9]/.test(q)) return false;
  return !parseDimensionQuery(q);
}

export function resolveScope({ all = false, scope = null } = {}) {
  if (all) return 'all';
  const s = norm(scope);
  if (s === 'all' || s === 'recommended' || s === 'curated') return s;
  return 'default';
}

function recommendationMap(merged) {
  const out = new Map();
  for (const [id, sets, src] of RECOMMENDED_EXT_ONLY) {
    if (merged[id]) out.set(id, { sets, src });
  }
  return out;
}

function recommendationSourcesFor(src) {
  if (src === 'u') return [USAGE_SOURCE];
  if (src === 'a') return [ACTIVE_EXAMPLES_SOURCE];
  if (src === 'ua') return [USAGE_SOURCE, ACTIVE_EXAMPLES_SOURCE];
  return [];
}

function sourceForScope(scope, hasQuery) {
  if (scope === 'all') return 'curated+ldraw-auto';
  if (scope === 'recommended') return 'curated+recommended-high-use+verified-aliases';
  if (scope === 'default' && hasQuery) return 'curated+recommended-high-use+verified-aliases';
  return 'curated';
}

function recommendedSourceMap(curated, merged, recMap) {
  const map = {};
  for (const [id, def] of Object.entries(curated)) map[id] = def;
  for (const id of recMap.keys()) {
    if (!Object.hasOwn(map, id)) map[id] = merged[id];
  }
  for (const link of ALIAS_LINKS) {
    if (merged[link.to] && !Object.hasOwn(map, link.to)) map[link.to] = merged[link.to];
  }
  return map;
}

function pickSourceMap({ curated, merged, scope, hasQuery, exactQuery, recMap }) {
  if (exactQuery && scope !== 'curated') return merged; // exact IDs search the live merged catalog
  if (scope === 'all') return merged;
  if (scope === 'curated') return curated;
  if (scope === 'recommended') return recommendedSourceMap(curated, merged, recMap);
  if (!hasQuery) return curated; // legacy default no-query contract
  return recommendedSourceMap(curated, merged, recMap);
}

function aliasIndex(merged) {
  const byFrom = new Map();
  const byTo = new Map();
  const targets = new Set();
  for (const link of ALIAS_LINKS) {
    if (!merged[link.to]) continue; // never advertise a target that is absent
    const label = lookupOwn(ALIAS_KIND_LABEL, link.kind) || link.kind;
    const row = { ...link, label };
    if (!byFrom.has(norm(link.from))) byFrom.set(norm(link.from), []);
    byFrom.get(norm(link.from)).push(row);
    if (!byTo.has(norm(link.to))) byTo.set(norm(link.to), []);
    byTo.get(norm(link.to)).push(row);
    targets.add(link.to);
  }
  return { byFrom, byTo, targets };
}

function relatedIndex() {
  const byFrom = new Map();
  for (const entry of RELATED_ID_ENTRIES) byFrom.set(norm(entry.from), entry);
  return byFrom;
}

function zhAliasesFor(id, def) {
  const manual = lookupOwn(ZH_ALIAS_OVERRIDES, id) || [];
  const translated = def && !def.zh ? deriveZhAlias(def.name) : '';
  return { aliases: [...new Set(manual.filter(Boolean))], translated };
}

function searchRows(sourceMap, query, filters) {
  const { hasConnectors, ...dimensionFilters } = filters || {};
  return searchByDimensions(sourceMap, query, dimensionFilters);
}

function hasConnector(def, id) {
  if (!def) return false;
  try {
    const connectors = partConnectors({
      id: `_catalog_${id}`,
      part: id,
      at: [0, 0, 0],
      rot: 0,
      up: '+y',
      snot: 0,
    }, def);
    return connectors.studs.length + connectors.receptors.length > 0;
  } catch {
    return false;
  }
}

function filterConnectors(rows, merged, enabled) {
  if (!enabled) return rows;
  return rows.filter((r) => hasConnector(merged[r.partId], r.partId));
}

function annotateRow(row, ctx, extras) {
  const id = row.partId;
  const def = ctx.merged[id] || {};
  const { aliases, translated } = zhAliasesFor(id, def);
  const rec = ctx.recMap.get(id);
  const derivedAliases = translated && translated !== def.name
    ? [...(aliases.length ? aliases : []), translated]
    : aliases;
  return {
    ...row,
    ...(def.zh && !row.zh ? { zh: def.zh } : {}),
    ...(derivedAliases.length ? { zhAliases: derivedAliases, zhAliasSource: derivedAliases.length === aliases.length ? 'manual-verified LDraw/common-name hint (non-official)' : ZH_DERIVED_SOURCE } : {}),
    ...(rec ? { recommended: true, recommendationSets: rec.sets, recommendationSources: recommendationSourcesFor(rec.src) } : {}),
    ...(ctx.aliasTargets.has(id) ? { aliasTarget: true } : {}),
    ...extras,
  };
}

function rowsForIds(ids, ctx, filters, makeExtras) {
  const map = {};
  for (const id of ids) if (ctx.merged[id]) map[id] = ctx.merged[id];
  if (!Object.keys(map).length) return [];
  // No query: include every requested ID, then apply connector filters.
  return searchRows(map, '', filters).map((r) => annotateRow(r, ctx, makeExtras(r)));
}

function dedupeRows(rows) {
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const key = `${norm(r.partId)}|${r.matchType || 'exact'}|${norm(r.matchedViaAlias?.from || '')}|${r.variant?.relation || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

function countsFromRows(rows) {
  let exactCount = 0;
  let aliasCount = 0;
  let alternativeCount = 0;
  let relatedCount = 0;
  for (const r of rows) {
    if (r.matchType === 'exact') exactCount += 1;
    else if (r.matchType === 'alias-target' || r.matchType === 'alias-sibling') aliasCount += 1;
    else if (r.matchType === 'variant-alternative') alternativeCount += 1;
    else if (r.matchType === 'related-alternative') relatedCount += 1;
  }
  return { exactCount, aliasCount, alternativeCount, relatedCount };
}

/**
 * Search the catalog with the Phase 33 reachability contract.
 * @param {object} args
 * @param {object} args.curated curated parts dictionary
 * @param {object} args.merged merged catalog parts dictionary (live; may include worker additions)
 * @param {string} [args.query]
 * @param {boolean} [args.all]
 * @param {'curated'|'recommended'|'all'} [args.scope]
 * @param {object} [args.filters] searchByDimensions capability filters plus hasConnectors
 */
export function searchCatalogParts({ curated = {}, merged = {}, query = '', all = false, scope = null, filters = {} } = {}) {
  const q = String(query || '').trim();
  const hasQuery = Boolean(q);
  const resolvedScope = resolveScope({ all, scope });
  const exact = hasQuery && isExactPartQuery(q);
  const key = norm(q);
  const recMap = recommendationMap(merged);
  const ctx = { merged, recMap, aliasTargets: aliasIndex(merged).targets };
  const { byFrom, byTo } = aliasIndex(merged);
  const relatedByFrom = relatedIndex();
  const sourceMap = pickSourceMap({ curated, merged, scope: resolvedScope, hasQuery, exactQuery: exact, recMap });

  let rows = [];
  const notes = [];

  if (exact) {
    // Exact ID first. --all keeps legacy searchByDimensions text/prefix semantics as well.
    const exactSource = resolvedScope === 'curated' ? curated : sourceMap;
    const legacyAllRows = resolvedScope === 'all'
      ? searchRows(exactSource, q, filters)
        .map((r) => annotateRow(r, ctx, { matchType: norm(r.partId) === key ? 'exact' : 'legacy-prefix' }))
        .sort((a, b) => Number(norm(b.partId) === key) - Number(norm(a.partId) === key))
      : [];
    const exactRows = legacyAllRows.length
      ? legacyAllRows
      : searchRows(exactSource, q, filters)
        .filter((r) => norm(r.partId) === key)
        .map((r) => annotateRow(r, ctx, { matchType: 'exact' }));
    rows.push(...exactRows);

    // 2) Alias source -> target (source not in catalog) or alias sibling (both in catalog).
    if (resolvedScope !== 'curated') {
      for (const link of byFrom.get(key) || []) {
        if (!merged[link.to]) continue;
        for (const r of searchRows({ [link.to]: merged[link.to] }, '', filters)) {
          rows.push(annotateRow(r, ctx, {
            matchType: 'alias-target',
            matchedViaAlias: { from: link.from, to: link.to, kind: link.kind, label: link.label, evidence: link.evidence, equivalence: 'unverified-id-mapping' },
          }));
        }
      }

      // 3) Alias target -> source lookup. Missing sources are metadata, not phantom rows.
      const incoming = byTo.get(key) || [];
      if (incoming.length) {
        for (const r of rows) {
          if (norm(r.partId) !== key) continue;
          r.aliases = [...(r.aliases || []), ...incoming.map((l) => ({
            from: l.from, to: l.to, kind: l.kind, label: l.label, evidence: l.evidence, equivalence: 'unverified-id-mapping',
          }))];
        }
        notes.push(...incoming.map((l) => `${l.from} → ${l.to}：${l.label}；仅 ID 映射，不代表几何/模具等价。`));
        const siblingIds = incoming.map((l) => l.from).filter((id) => merged[id] && norm(id) !== key);
        rows.push(...rowsForIds(siblingIds, ctx, filters, (r) => {
          const siblingId = norm(r.partId);
          const link = incoming.find((l) => norm(l.from) === siblingId) || incoming[0];
          return {
            matchType: 'alias-sibling',
            matchedViaAlias: { from: key, to: link.from, kind: link.kind, label: link.label, evidence: link.evidence, equivalence: 'unverified-id-mapping' },
          };
        }));
      }

      // 4) Same-name / cross-number related IDs from the verified source manifest.
      const related = relatedByFrom.get(key);
      if (related) {
        const present = related.to.filter((id) => merged[id]);
        for (const id of present) {
          for (const r of searchRows({ [id]: merged[id] }, '', filters)) {
            rows.push(annotateRow(r, ctx, {
              matchType: 'related-alternative',
              related: {
                from: related.from,
                to: id,
                kind: related.kind,
                evidence: related.evidence,
                note: related.note,
                source: RELATED_ID_SOURCE,
                equivalence: 'unverified-same-name-related',
                warning: '同号/关键词相关项或同一组件集的不同姿态；不是精确命中，不得静默替代。',
              },
            }));
          }
        }
        if (present.length) notes.push(`${related.from} → ${present.join(', ')}：${related.note}`);
      }

      // 5) High-use mapped variants: alternatives are never exact hits.
      const variant = lookupOwn(VARIANT_NOTES, q) || lookupOwn(VARIANT_NOTES, key);
      const searchNote = variant ? null : (lookupOwn(SEARCH_NOTES, q) || lookupOwn(SEARCH_NOTES, key));
      const noteEntry = variant || searchNote;
      if (noteEntry) {
        for (const alt of noteEntry.alternatives) {
          if (!merged[alt.id]) continue;
          for (const r of searchRows({ [alt.id]: merged[alt.id] }, '', filters)) {
            rows.push(annotateRow(r, ctx, {
              matchType: 'variant-alternative',
              variant: {
                query: q,
                note: noteEntry.note,
                relation: alt.relation,
                evidence: alt.evidence,
                equivalence: 'unverified',
                source: variant ? VARIANT_SOURCE : SEARCH_NOTE_SOURCE,
                warning: '未核实几何/模具等价；不得静默替代原编号。',
              },
            }));
          }
        }
        notes.push(noteEntry.note);
        if (!merged[key] && !noteEntry.alternatives.some((a) => merged[a.id])) notes.push('当前合并目录中没有可诚实列出的替代件。');
      }
    }
  } else {
    // Text/dimension query. Alias IDs and verified Chinese hints are added to searchable text,
    // while the original catalog name and all connector fields stay untouched.
    const augmented = {};
    for (const [id, def] of Object.entries(sourceMap)) {
      if (!def) continue;
      const { aliases, translated } = zhAliasesFor(id, def);
      const aliasIds = [
        ...(byFrom.get(norm(id)) || []).map((l) => l.from),
        ...(byTo.get(norm(id)) || []).map((l) => l.from),
      ];
      const extraText = [...aliases, translated, ...aliasIds].filter(Boolean).join(' ');
      augmented[id] = extraText ? { ...def, name: `${def.name || ''} ${extraText}` } : def;
    }
    rows = searchRows(augmented, q, filters).map((r) => {
      const original = sourceMap[r.partId] || {};
      return annotateRow({ ...r, name: original.name || r.name }, ctx, { matchType: 'text' });
    });
  }

  rows = dedupeRows(rows);
  rows = filterConnectors(rows, merged, Boolean(filters.hasConnectors));
  const { exactCount, aliasCount, alternativeCount, relatedCount } = countsFromRows(rows);
  const source = sourceForScope(resolvedScope, hasQuery);
  return {
    rows,
    meta: {
      scope: resolvedScope,
      source,
      exactCount,
      aliasCount,
      alternativeCount,
      relatedCount,
      metadataVersion: SEARCH_METADATA_VERSION,
      ...(notes.length ? { notes } : {}),
      ...(resolvedScope === 'recommended' || (resolvedScope === 'default' && hasQuery)
        ? {
          recommendation: {
            source: USAGE_SOURCE,
            activeExamplesSource: ACTIVE_EXAMPLES_SOURCE,
            recommendedCount: recMap.size,
          },
        }
        : {}),
      ...(hasQuery ? { provenance: { alias: 'LDraw local headers + OFFICIAL_ALIASES (ID mapping only)', variant: `${VARIANT_SOURCE}; ${SEARCH_NOTE_SOURCE}`, related: RELATED_ID_SOURCE } } : {}),
    },
  };
}
