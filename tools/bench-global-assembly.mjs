/**
 * Phase 51E — independent synthetic end-to-end control benchmark for bounded
 * global pose + connection joint assembly solving.
 *
 * Only this file and `test/phase51-bench.test.mjs` are added by this task.
 * Fixtures are built with the production `createBuilder` + merged catalog and
 * validated with `recompute` + `validate(..., STRICT_OPTS)` for both hidden
 * truth and baseline models.  Multi-view PNGs and binary masks are rendered
 * synthetically inside a fresh `os.tmpdir()` directory with dual SHA-256
 * bindings and removed in a `finally` block.
 *
 * Dynamic integration (never fakes missing modules):
 *   - A: `src/core/repair/global-position-candidates.js` (`enumerateGlobalPositionCandidates`)
 *   - B: `src/core/repair/global-connection-evidence.js` (`evaluateGlobalConnections`)
 *   - C: `src/core/repair/solve-global-assembly.js` (`solveGlobalAssembly`)
 *   - D CLI:   `node tools/review-global-assembly.mjs --model M --photos P --dir DIR --mode bom|photo [--part-numbers ...] --max-trials N`
 *   - D Score: `tools/score-global-assembly.mjs` exporting `scoreGlobalAssembly({ truth, baseline, proposed })`
 *
 * Zero ground truth, target instance hints, candidate answers, or answer
 * filenames are passed to the inference CLI.  In `mode: "bom"`, only the
 * scenario's declared BOM part-number set (no poses, no colors, no targets) is
 * passed via `--part-numbers`; in `mode: "photo"`, no `--part-numbers` flag
 * is passed.  When A/B/C/D are absent, no fake output or score is fabricated:
 * fixtures and controls are still built and verified, and the report marks
 * `available: false`, `status: "pending-integration"`, listing every pending
 * retest.
 *
 * Synthetic disclaimer: rendered views are flat-colored LDraw fine-triangle
 * projections, NOT real photography, and never read any holdout or real
 * inventory.  Do not treat synthetic metrics as real-world accuracy.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';

import { createBuilder } from '../src/core/builder.js';
import {
  mergeCatalogParts,
  validate,
  recompute,
  partConnectors,
  connectorPairMatches,
} from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { loadFreshCorrectionContext } from '../src/core/repair/suggest-corrections.js';
import { createBaselineProjectionFrame } from '../src/core/repair/visibility.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView } from '../src/core/photos/fine-part-raster.js';
import { REGISTER_PAD } from '../src/core/photos/register-views.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOD_POSITION = path.join(ROOT, 'src/core/repair/global-position-candidates.js');
const MOD_CONNECTIONS = path.join(ROOT, 'src/core/repair/global-connection-evidence.js');
const MOD_SOLVER = path.join(ROOT, 'src/core/repair/solve-global-assembly.js');
const REVIEW_CLI = path.join(ROOT, 'tools/review-global-assembly.mjs');
const SCORE_MODULE = path.join(ROOT, 'tools/score-global-assembly.mjs');

const GENERATOR = 'phase51-global-assembly-bench/1';
const SYNTHETIC_METHOD = 'synthetic truth-model LDraw fine-triangle projection with catalog RGB (not real photography)';
const PHOTO_BG_RGB = Object.freeze([245, 245, 245]);
const TIE_FALLBACK_RGB = Object.freeze([128, 128, 128]);

/** Production working grid size (FRAME_LONG_EDGE) so masks are not upscaled. */
const SIZE = 224;
export const DEFAULT_MAX_TRIALS = 32;

/** Six strictly neutral views; no part numbers, color names, or answer hints. */
export const VIEWS = Object.freeze([
  Object.freeze({ id: 'v01', az: 0, el: 20 }),
  Object.freeze({ id: 'v02', az: 90, el: 20 }),
  Object.freeze({ id: 'v03', az: 180, el: 20 }),
  Object.freeze({ id: 'v04', az: 270, el: 20 }),
  Object.freeze({ id: 'v05', az: 0, el: 45 }),
  Object.freeze({ id: 'v06', az: 180, el: 45 }),
]);

export const REQUIRED_KINDS = Object.freeze([
  'translation',
  'rotation',
  'wrong-connection',
  'technic-connection',
  'missing-part',
  'extra-part',
  'no-change',
  'ambiguous',
]);

function addStandardDeck(b) {
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3003', 15, { id: 'railW', on: 'deck', stud: 0, step: 2 });
  b.add('3003', 15, { id: 'railS', on: 'deck', stud: 2, step: 2 });
}

function addTechnicAxleAndRim(b, cat, opts = {}) {
  const axle = b.tryAdd('18892', 71, {
    id: 'axle',
    on: 'deck',
    stud: 16,
    minEngagedConnectors: 2,
    rot: 0,
    step: 2,
  });
  if (!axle.ok) throw new Error(`technic fixture failed to add axle: ${axle.error}`);
  const cands = b.findCandidates('11208', {
    on: 'axle',
    requireStudKinds: ['pin'],
    requireReceptorKinds: ['axle'],
    minEngagedConnectors: 1,
  });
  const pick = cands.find((c) => c.at[0] >= 8) || cands[0];
  if (!pick) throw new Error('technic fixture found no legal pin->axle candidate for 11208');
  if (opts.includeRim !== false) {
    b.add('11208', opts.rimColor ?? 71, {
      id: 'rim',
      on: 'axle',
      stud: pick.stud,
      receptor: pick.receptor,
      rot: pick.rot,
      up: pick.up,
      requireStudKinds: ['pin'],
      requireReceptorKinds: ['axle'],
      minEngagedConnectors: 1,
      step: 3,
    });
  }
  void cat;
}

/**
 * Ten synthetic control scenarios spanning both `bom` and `photo` modes,
 * covering translation, rotation, wrong local connection, legal Technic
 * pin->axle connection, missing part, extra part, no-change, and symmetric
 * multi-solution abstention.
 */
const SCENARIO_DEFS = Object.freeze({
  translationBom: Object.freeze({
    id: 'translationBom',
    kind: 'translation',
    mode: 'bom',
    label: '平移错位 (BOM)',
    bomPartNumbers: Object.freeze(['3003', '3004', '3035']),
    expectedAbstention: false,
    buildBaseline(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 20, step: 2 });
    },
    buildTruth(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 24, step: 2 });
    },
  }),
  translationPhoto: Object.freeze({
    id: 'translationPhoto',
    kind: 'translation',
    mode: 'photo',
    label: '平移错位 (photo)',
    bomPartNumbers: null,
    expectedAbstention: false,
    buildBaseline(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 20, step: 2 });
    },
    buildTruth(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 24, step: 2 });
    },
  }),
  rotationBom: Object.freeze({
    id: 'rotationBom',
    kind: 'rotation',
    mode: 'bom',
    label: '旋转错位 (BOM)',
    bomPartNumbers: Object.freeze(['3003', '3004', '3035']),
    expectedAbstention: false,
    buildBaseline(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 24, rot: 0, step: 2 });
    },
    buildTruth(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 24, rot: 90, step: 2 });
    },
  }),
  rotationPhoto: Object.freeze({
    id: 'rotationPhoto',
    kind: 'rotation',
    mode: 'photo',
    label: '旋转错位 (photo)',
    bomPartNumbers: null,
    expectedAbstention: false,
    buildBaseline(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 24, rot: 0, step: 2 });
    },
    buildTruth(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 24, rot: 90, step: 2 });
    },
  }),
  wrongConnection: Object.freeze({
    id: 'wrongConnection',
    kind: 'wrong-connection',
    mode: 'bom',
    label: '局部错连 (BOM)',
    bomPartNumbers: Object.freeze(['3003', '3004', '3023', '3035']),
    expectedAbstention: false,
    buildBaseline(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3023', 14, { id: 'cap', on: 'railS', stud: 0, step: 3 });
    },
    buildTruth(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3023', 14, { id: 'cap', on: 'postA', stud: 0, step: 3 });
    },
  }),
  technicLegal: Object.freeze({
    id: 'technicLegal',
    kind: 'technic-connection',
    mode: 'photo',
    label: '合法科技连接 (photo)',
    bomPartNumbers: null,
    expectedAbstention: false,
    expectTechnicEdge: true,
    buildBaseline(b, cat) {
      addStandardDeck(b);
      addTechnicAxleAndRim(b, cat, { includeRim: true, rimColor: 71 });
    },
    buildTruth(b, cat) {
      addStandardDeck(b);
      addTechnicAxleAndRim(b, cat, { includeRim: true, rimColor: 71 });
    },
  }),
  missingPart: Object.freeze({
    id: 'missingPart',
    kind: 'missing-part',
    mode: 'photo',
    label: '缺件 (photo)',
    bomPartNumbers: null,
    expectedAbstention: false,
    buildBaseline(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
    },
    buildTruth(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 24, step: 2 });
    },
  }),
  extraPart: Object.freeze({
    id: 'extraPart',
    kind: 'extra-part',
    mode: 'bom',
    label: '多件 (BOM)',
    bomPartNumbers: Object.freeze(['3003', '3004', '3035']),
    expectedAbstention: false,
    buildBaseline(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 24, step: 2 });
    },
    buildTruth(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
    },
  }),
  noChange: Object.freeze({
    id: 'noChange',
    kind: 'no-change',
    mode: 'photo',
    label: '无变化对照 (photo)',
    bomPartNumbers: null,
    expectedAbstention: false,
    buildBaseline(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 24, step: 2 });
    },
    buildTruth(b) {
      addStandardDeck(b);
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 24, step: 2 });
    },
  }),
  ambiguousAbstain: Object.freeze({
    id: 'ambiguousAbstain',
    kind: 'ambiguous',
    mode: 'photo',
    label: '多解弃权 (对称平局)',
    bomPartNumbers: null,
    expectedAbstention: true,
    buildBaseline(b) {
      b.add('3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 0, step: 2 });
    },
    buildTruth(b) {
      b.add('3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
      b.add('3004', 14, { id: 'slotB', on: 'deck', stud: 12, step: 2 });
    },
  }),
  /**
   * Genuine-tie control (Phase 56A): two IDENTICAL 1x2 bricks on a 4x8 deck.
   * The truth moves ONE of them; the fixed-camera evidence cannot tell which
   * one, so "b1 -> truth pose" and "b2 -> truth pose" own exactly the same
   * photo-missing pixels and score identically. The truth itself is one of the
   * two tied candidates, so the case is decided by evidence, not by budget:
   * with 6 registered independent views and an untruncated raster budget the
   * solver MUST abstain (top-candidates-tied) instead of picking one.
   */
  symmetricTie: Object.freeze({
    id: 'symmetricTie',
    kind: 'ambiguous',
    mode: 'photo',
    label: '真平局对照 (对称孪生姿态)',
    bomPartNumbers: null,
    expectedAbstention: true,
    buildBaseline(b) {
      b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
      b.add('3004', 14, { id: 'b1', on: 'deck', stud: 4, step: 2 });
      b.add('3004', 14, { id: 'b2', on: 'deck', stud: 12, step: 2 });
    },
    buildTruth(b) {
      b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
      b.add('3004', 14, { id: 'b1', on: 'deck', stud: 2, step: 2 });
      b.add('3004', 14, { id: 'b2', on: 'deck', stud: 12, step: 2 });
    },
  }),
});

export const SCENARIO_IDS = Object.freeze(Object.keys(SCENARIO_DEFS).sort());

export const SUITES = Object.freeze({
  full: SCENARIO_IDS,
  quick: Object.freeze([
    'ambiguousAbstain',
    'noChange',
    'technicLegal',
    'translationBom',
    'wrongConnection',
  ]),
});

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = Object.freeze({
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
});

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort(byString).map((k) => [k, canonical(value[k])]));
  }
  return value;
}

const stableJson = (value) => JSON.stringify(canonical(value));

function compactText(value, max = 240) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function hexToRgb(hex) {
  if (typeof hex !== 'string') return null;
  const match = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!match) return null;
  const n = Number.parseInt(match[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function colorRgb(colorCode) {
  const entry = catalog.colors[String(colorCode)];
  const rgb = entry ? hexToRgb(entry.hex) : null;
  if (!rgb) throw new Error(`benchmark fixture: unknown LDraw color ${colorCode}`);
  return rgb;
}

function buildStrictModel(name, buildFn) {
  const b = createBuilder({ catalog, meta: { name, front: '+z' } });
  buildFn(b, catalog);
  const model = b.model();
  recompute(model, catalog);
  const check = validate(model, catalog, STRICT_OPTS);
  if (!check || check.ok !== true || (Array.isArray(check.errors) && check.errors.length > 0)) {
    throw new Error(`benchmark fixture ${name} is not strict-valid: ${stableJson(check?.errors || [])}`);
  }
  return { model, check };
}

/** Build and strictly validate both baseline and hidden truth models for a scenario. */
export function buildFixtureModels(scenarioId) {
  const def = SCENARIO_DEFS[scenarioId];
  if (!def) throw new Error(`unknown scenario: ${scenarioId}`);
  const baselineBuilt = buildStrictModel(`phase51-${scenarioId}-baseline`, def.buildBaseline);
  const truthBuilt = buildStrictModel(`phase51-${scenarioId}-truth`, def.buildTruth);
  const scenario = Object.freeze({
    id: def.id,
    kind: def.kind,
    mode: def.mode,
    label: def.label,
    bomPartNumbers: def.bomPartNumbers ? [...def.bomPartNumbers] : null,
    expectedAbstention: Boolean(def.expectedAbstention),
    expectTechnicEdge: Boolean(def.expectTechnicEdge),
  });
  return {
    scenario,
    baseline: baselineBuilt.model,
    baselineCheck: baselineBuilt.check,
    truth: truthBuilt.model,
    truthCheck: truthBuilt.check,
  };
}

/** Compute real connector-graph edges using production `partConnectors` + `connectorPairMatches`. */
export function extractConnectionGraph(model) {
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const conns = parts.map((p) => {
    const def = catalog.parts[p.part];
    return def ? partConnectors(p, def) : { studs: [], receptors: [] };
  });
  const edges = [];
  for (let i = 0; i < parts.length; i += 1) {
    for (let j = i + 1; j < parts.length; j += 1) {
      const a = parts[i];
      const b = parts[j];
      const defA = catalog.parts[a.part];
      const defB = catalog.parts[b.part];
      if (!defA || !defB) continue;
      let matched = null;
      for (const s of conns[i].studs) {
        for (const r of conns[j].receptors) {
          if (connectorPairMatches(s, r)) {
            matched = { studKind: s.kind, receptorKind: r.kind, from: a.id, to: b.id };
            break;
          }
        }
        if (matched) break;
      }
      if (!matched) {
        for (const s of conns[j].studs) {
          for (const r of conns[i].receptors) {
            if (connectorPairMatches(s, r)) {
              matched = { studKind: s.kind, receptorKind: r.kind, from: b.id, to: a.id };
              break;
            }
          }
          if (matched) break;
        }
      }
      if (matched) {
        const pair = [matched.from, matched.to].sort(byString);
        const kind = matched.studKind === 'pin' && (matched.receptorKind === 'axle' || matched.receptorKind === 'hole')
          ? `${matched.studKind}->${matched.receptorKind}`
          : `${matched.studKind}->${matched.receptorKind}`;
        edges.push(canonical({ a: pair[0], b: pair[1], kind }));
      }
    }
  }
  edges.sort((e1, e2) => byString(`${e1.a}|${e1.b}|${e1.kind}`, `${e2.a}|${e2.b}|${e2.kind}`));
  return edges;
}

function poseItemsOf(model) {
  return model.parts
    .map((p) => canonical({
      partNo: String(p.part),
      color: Number(p.color),
      at: [Number(p.at[0]), Number(p.at[1]), Number(p.at[2])],
      rot: Number(p.rot ?? 0),
      up: String(p.up ?? '+y'),
    }))
    .sort((a, b) => byString(stableJson(a), stableJson(b)));
}

function edgeSetKey(edge) {
  const pair = [String(edge.a), String(edge.b)].sort(byString);
  return `${pair[0]}--${pair[1]}:${edge.kind || 'snap'}`;
}

function computeExpectedDelta(truthModel, baselineModel, truthEdges, baselineEdges) {
  const tParts = new Map();
  const bParts = new Map();
  for (const p of truthModel.parts) tParts.set(p.id, p);
  for (const p of baselineModel.parts) bParts.set(p.id, p);
  const allIds = [...new Set([...tParts.keys(), ...bParts.keys()])].sort(byString);

  let missingParts = 0;
  let extraParts = 0;
  let translatedParts = 0;
  let rotatedParts = 0;
  for (const id of allIds) {
    const t = tParts.get(id);
    const b = bParts.get(id);
    if (t && !b) missingParts += 1;
    else if (!t && b) extraParts += 1;
    else if (t && b) {
      if (t.at[0] !== b.at[0] || t.at[1] !== b.at[1] || t.at[2] !== b.at[2]) translatedParts += 1;
      if ((t.rot ?? 0) !== (b.rot ?? 0) || (t.up ?? '+y') !== (b.up ?? '+y')) rotatedParts += 1;
    }
  }
  const tEdgeKeys = new Set(truthEdges.map(edgeSetKey));
  const bEdgeKeys = new Set(baselineEdges.map(edgeSetKey));
  let edgeDiffCount = 0;
  for (const k of new Set([...tEdgeKeys, ...bEdgeKeys])) {
    if (tEdgeKeys.has(k) !== bEdgeKeys.has(k)) edgeDiffCount += 1;
  }
  return canonical({
    truthPartCount: truthModel.parts.length,
    baselinePartCount: baselineModel.parts.length,
    missingParts,
    extraParts,
    translatedParts,
    rotatedParts,
    truthEdgeCount: truthEdges.length,
    baselineEdgeCount: baselineEdges.length,
    edgeDiffCount,
    hasTechnicPinAxleEdge: truthEdges.some((e) => e.kind === 'pin->axle'),
  });
}

function truthFineItems(truth) {
  const provider = createFineGeometryProvider(catalog);
  const items = [];
  const colorById = new Map();
  for (const p of truth.parts) {
    const def = catalog.parts[p.part];
    if (!def || def.occupies === false) continue;
    const wt = provider.worldTrianglesFor(p);
    if (!wt || !wt.triangles) {
      throw new Error(`truth part ${p.id}/${p.part} has no real LDraw fine geometry`);
    }
    items.push({ id: p.id, triangles: wt.triangles });
    colorById.set(p.id, colorRgb(p.color));
  }
  return { items, colorById };
}

async function renderSyntheticView(baseline, truthFine, view) {
  const frame = createBaselineProjectionFrame(baseline, catalog, {
    az: view.az, el: view.el, w: SIZE, h: SIZE, pad: REGISTER_PAD,
  });
  const raster = rasterizeFineView(truthFine.items, frame, { allowExpand: true });
  if (!raster || raster.degenerate === true || raster.rasterBoundsExceeded === true) {
    throw new Error(`synthetic view ${view.id} failed or exceeded fixed baseline frame`);
  }
  const rawPhoto = Buffer.alloc(SIZE * SIZE * 4);
  const rawMask = Buffer.alloc(SIZE * SIZE * 4);
  let fgPixels = 0;
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const lx = x - raster.offX;
      const ly = y - raster.offY;
      const outIdx = (y * SIZE + x) * 4;
      let on = false;
      let rgb = PHOTO_BG_RGB;
      if (lx >= 0 && lx < raster.rw && ly >= 0 && ly < raster.rh) {
        const rIdx = ly * raster.rw + lx;
        if (raster.mask[rIdx]) {
          on = true;
          fgPixels += 1;
          const owner = raster.owners[rIdx];
          if (owner >= 0) {
            const ownerId = raster.ids[owner];
            rgb = truthFine.colorById.get(ownerId) || TIE_FALLBACK_RGB;
          } else {
            rgb = TIE_FALLBACK_RGB;
          }
        }
      }
      rawPhoto[outIdx] = rgb[0];
      rawPhoto[outIdx + 1] = rgb[1];
      rawPhoto[outIdx + 2] = rgb[2];
      rawPhoto[outIdx + 3] = 255;
      const mv = on ? 255 : 0;
      rawMask[outIdx] = mv;
      rawMask[outIdx + 1] = mv;
      rawMask[outIdx + 2] = mv;
      rawMask[outIdx + 3] = 255;
    }
  }
  if (fgPixels <= 0 || fgPixels >= SIZE * SIZE) {
    throw new Error(`synthetic view ${view.id} foreground is empty or full-frame`);
  }
  const photo = await sharp(rawPhoto, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  const mask = await sharp(rawMask, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  return { photo, mask, fgPixels };
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function walkFiles(dir) {
  const rows = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => byString(a.name, b.name))) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        rows.push(`${rel}/`);
        walk(full);
      } else {
        rows.push(`${rel}@${sha256Hex(fs.readFileSync(full))}`);
      }
    }
  };
  walk(dir);
  return rows.sort(byString);
}

const directoryDigest = (dir) => sha256Hex(Buffer.from(walkFiles(dir).join('\n'), 'utf8'));

export async function writeFixture(root, baseline, truth) {
  const truthFine = truthFineItems(truth);
  const photosDir = path.join(root, 'photos');
  const masksDir = path.join(photosDir, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });

  const manifest = [];
  const fgPixelsByView = [];
  for (const view of VIEWS) {
    const rendered = await renderSyntheticView(baseline, truthFine, view);
    fgPixelsByView.push(rendered.fgPixels);
    const fileName = `${view.id}.png`;
    const maskRelPath = `masks/${fileName}`;
    const photoPath = path.join(photosDir, fileName);
    const maskPath = path.join(masksDir, fileName);
    fs.writeFileSync(photoPath, rendered.photo);
    fs.writeFileSync(maskPath, rendered.mask);
    const photoSha = sha256Hex(rendered.photo);
    const maskSha = sha256Hex(rendered.mask);
    manifest.push({
      id: view.id,
      file: fileName,
      kind: 'exterior',
      azimuth: view.az,
      elevation: view.el,
      width: SIZE,
      height: SIZE,
      sha256: photoSha,
      foregroundMask: {
        file: maskRelPath,
        photoSha256: photoSha,
        sha256: maskSha,
        method: SYNTHETIC_METHOD,
        reviewed: true,
        note: 'synthetic; not real photography',
      },
    });
  }

  const modelFile = path.join(root, 'model.brick.json');
  const photosFile = path.join(root, 'photos.json');
  writeJson(modelFile, baseline);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });

  let bindingOk = true;
  const shaBindings = manifest.map((entry) => {
    const resolvedMask = path.resolve(photosDir, entry.foregroundMask.file);
    const insidePhotosDir = resolvedMask.startsWith(`${path.resolve(photosDir)}${path.sep}`);
    const actualPhoto = sha256Hex(fs.readFileSync(path.join(photosDir, entry.file)));
    const actualMask = sha256Hex(fs.readFileSync(resolvedMask));
    const ok = insidePhotosDir
      && !path.isAbsolute(entry.foregroundMask.file)
      && actualPhoto === entry.sha256
      && actualMask === entry.foregroundMask.sha256
      && entry.foregroundMask.photoSha256 === actualPhoto;
    if (!ok) bindingOk = false;
    return canonical({
      id: entry.id,
      photoShaMatchesFile: actualPhoto === entry.sha256,
      maskShaMatchesFile: actualMask === entry.foregroundMask.sha256,
      maskPhotoShaMatchesPhoto: entry.foregroundMask.photoSha256 === actualPhoto,
      maskRelativeInsideDir: insidePhotosDir && !path.isAbsolute(entry.foregroundMask.file),
      ok,
    });
  });

  return {
    modelFile,
    photosFile,
    photosDir,
    masksDir,
    manifest,
    photosSummary: canonical({
      count: manifest.length,
      size: [SIZE, SIZE],
      views: VIEWS.map((v) => canonical({ id: v.id, az: v.az, el: v.el })),
      foregroundPixels: fgPixelsByView,
      bindingOk,
      shaBindings,
      filenamesNeutral: manifest.every((m) => /^v\d{2}\.png$/.test(m.file)),
      maskPathsRelative: manifest.every((m) => !path.isAbsolute(m.foregroundMask.file) && /^masks\/v\d{2}\.png$/.test(m.foregroundMask.file)),
      projection: 'truth hidden model LDraw fine triangles inside baseline fixed projection frame',
      appearance: 'flat LDraw catalog RGB per visible owner pixel (synthetic; not real photography)',
    }),
  };
}

function checkNoPathLeak(jsonObj, fixtureRoot) {
  const text = JSON.stringify(jsonObj);
  const leaks = [];
  const escapedRoot = JSON.stringify(ROOT).slice(1, -1);
  const escapedTmp = JSON.stringify(os.tmpdir()).slice(1, -1);
  const escapedFix = JSON.stringify(fixtureRoot).slice(1, -1);
  if (text.includes(escapedRoot)) leaks.push('repo-root-path');
  if (text.includes(escapedTmp)) leaks.push('os-tmpdir-path');
  if (text.includes(escapedFix)) leaks.push('fixture-root-path');
  if (/[A-Za-z]:\\\\/.test(text)) leaks.push('drive-absolute-path');
  return leaks;
}

function validatePoseArray(arr) {
  if (!Array.isArray(arr)) return false;
  return arr.every((row) => isRecord(row)
    && typeof row.partNo === 'string' && row.partNo.length > 0
    && Number.isInteger(row.color)
    && Array.isArray(row.at) && row.at.length === 3 && row.at.every(Number.isFinite)
    && Number.isFinite(row.rot)
    && typeof row.up === 'string' && row.up.length > 0);
}

function runReviewCli(fixture, scenario, maxTrials, evidencePolicy = 'default') {
  // Strictly no truth, target instance hints, candidate answers, or filename answers.
  const args = [
    REVIEW_CLI,
    '--model', fixture.modelFile,
    '--photos', fixture.photosFile,
    '--dir', fixture.photosDir,
    '--mode', scenario.mode,
    '--max-trials', String(maxTrials),
    '--evidence-policy', evidencePolicy,
  ];
  if (scenario.mode === 'bom' && Array.isArray(scenario.bomPartNumbers) && scenario.bomPartNumbers.length > 0) {
    args.push('--part-numbers', JSON.stringify(scenario.bomPartNumbers));
  }
  const res = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 180000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  let json = null;
  let parseOk = false;
  try {
    json = JSON.parse((res.stdout || '').trim());
    parseOk = true;
  } catch {
    json = null;
  }
  return {
    status: res.status,
    signal: res.signal ?? null,
    parseOk,
    json,
    flagsPassed: args.slice(1).filter((a) => a.startsWith('--')),
    stderr: compactText(res.stderr || '', 320),
    stdoutSample: parseOk ? null : compactText(res.stdout || '', 320),
  };
}

async function probeModule(filePath, expectedExport) {
  const present = fs.existsSync(filePath);
  const rel = path.relative(ROOT, filePath).split(path.sep).join('/');
  if (!present) {
    return canonical({ present: false, exportOk: false, file: rel, error: null });
  }
  if (!expectedExport) {
    return canonical({ present: true, exportOk: true, file: rel, error: null });
  }
  try {
    const mod = await import(pathToFileURL(filePath).href);
    const fn = mod[expectedExport];
    return {
      meta: canonical({
        present: true,
        exportOk: typeof fn === 'function',
        file: rel,
        error: typeof fn === 'function' ? null : `${rel} does not export function ${expectedExport}`,
      }),
      fn: typeof fn === 'function' ? fn : null,
    };
  } catch (err) {
    return canonical({
      present: true,
      exportOk: false,
      file: rel,
      error: compactText(err?.message || String(err), 240),
    });
  }
}

function parseCliOptions(argv) {
  let suite = 'full';
  let maxTrials = DEFAULT_MAX_TRIALS;
  let evidencePolicy = 'default';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--suite' && i + 1 < argv.length) {
      suite = argv[i + 1];
      i += 1;
    } else if (arg === '--max-trials' && i + 1 < argv.length) {
      const n = Number(argv[i + 1]);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid --max-trials: ${argv[i + 1]}`);
      maxTrials = n;
      i += 1;
    } else if (arg === '--evidence-policy' && i + 1 < argv.length) {
      const p = argv[i + 1];
      if (p !== 'default' && p !== 'complete') throw new Error(`invalid --evidence-policy: ${p}`);
      evidencePolicy = p;
      i += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (suite !== 'full' && suite !== 'quick') {
    throw new Error(`unknown suite: ${suite}`);
  }
  return { suite, maxTrials, evidencePolicy };
}

/**
 * Build one scenario's synthetic multi-view fixture inside `root` and load the
 * REAL registered contexts for it. Exposed so tests can drive the production
 * A/C modules with genuine fixed-camera views (not a stub), exactly like the
 * review CLI does. The truth model is used only to RENDER the photos — it is
 * never handed to the solver.
 */
export async function buildScenarioFixture(scenarioId, root) {
  const { baseline, truth } = buildFixtureModels(scenarioId);
  fs.mkdirSync(root, { recursive: true });
  const fixture = await writeFixture(root, baseline, truth);
  const model = JSON.parse(fs.readFileSync(fixture.modelFile, 'utf8'));
  const photos = JSON.parse(fs.readFileSync(fixture.photosFile, 'utf8'));
  const sink = { errors: [], warnings: [], seen: new Set(), stats: { repeatedIssues: 0, stages: {}, skipped: {} }, views: [] };
  const fresh = await loadFreshCorrectionContext(model, photos, catalog, {
    dir: fixture.photosDir,
    modelSha256: sha256Hex(fs.readFileSync(fixture.modelFile)),
  }, sink);
  return {
    ...fixture,
    model,
    photos,
    contexts: Array.isArray(fresh?.contexts) ? fresh.contexts : [],
    review: fresh?.review ?? null,
  };
}

/**
 * Machine-checked causes that explain "the scenario declared a repair but the
 * solver abstained". Only these reason codes count as an explanation; any
 * other deviation stays unexplained.
 */
const EVIDENCE_ABSENCE_REASONS = new Set([
  'no-photo-evidence',
  'no-registered-views',
  'no-position-support',
  'single-view-support',
  'single-group-support',
  'evidence-fallback',
  'evidence-incomplete',
  'budget-truncated',
  'photo-raster-budget-exhausted',
  'evidence-coverage-truncated',
  'position-candidates-truncated',
  'top-candidates-tied',
  'evaluation-budget-exhausted',
  'connection-evidence-truncated',
  'no-feasible-candidate',
  'no-admitted-candidates',
]);

/**
 * Expectation accounting (Phase 56A).
 *
 * Every scenario declares what the solver is expected to do:
 *   - `expectedAbstention:true`  → it must abstain (an ambiguity control);
 *   - `expectedAbstention:false` → it must NOT abstain (a repair is expected).
 *
 * `failedCases` counts runtime / integrity failures only, so it can NEVER
 * stand in for "the declared expectation was met". The report therefore states
 * the literal satisfaction flag AND lists every deviation together with its
 * machine-checked cause (`explainedBy`); a deviation without a named cause
 * stays in `unexplainedDeviations`.
 */
function evaluateExpectation(scenario, abstention, evidencePolicy) {
  const expected = scenario.expectedAbstention ? 'abstain' : 'recommend';
  const observed = abstention && abstention.abstained === true ? 'abstain' : 'recommend';
  const reasons = Array.isArray(abstention?.decisionReasons) ? abstention.decisionReasons : [];
  let explainedBy = null;
  if (expected !== observed) {
    if (expected === 'abstain' && observed === 'recommend'
      && evidencePolicy === 'complete' && abstention?.decision === 'review-candidate') {
      // The opt-in complete-evidence policy resolved a fixture that the
      // Phase 51E declaration marked as an abstention control. Documented in
      // docs/phase56-solver.md — disclosed, never counted as "met".
      explainedBy = 'complete-evidence-policy-resolved-the-declared-abstention';
    } else if (expected === 'recommend' && observed === 'abstain') {
      const cause = reasons.find((r) => EVIDENCE_ABSENCE_REASONS.has(r));
      if (cause) explainedBy = `evidence-insufficient:${cause}`;
    }
  }
  return canonical({
    expected,
    observed,
    met: expected === observed,
    explainedBy,
    decision: abstention?.decision ?? null,
    bestId: abstention?.bestId ?? null,
    decisionReasons: reasons,
  });
}

/**
 * Run the Phase 51E synthetic end-to-end global assembly benchmark.
 * Never fabricates A/B/C/D output when any dependency is absent.
 * @param {{ suite?: 'full'|'quick', maxTrials?: number, evidencePolicy?: 'default'|'complete' }} [options]
 */
export async function runBenchmark(options = {}) {
  const suite = options.suite === undefined ? 'full' : options.suite;
  const maxTrials = options.maxTrials === undefined ? DEFAULT_MAX_TRIALS : options.maxTrials;
  const evidencePolicy = options.evidencePolicy === undefined ? 'default' : options.evidencePolicy;
  if (suite !== 'full' && suite !== 'quick') throw new Error(`unknown suite: ${suite}`);
  if (!Number.isInteger(maxTrials) || maxTrials <= 0) throw new Error(`invalid maxTrials: ${maxTrials}`);
  if (evidencePolicy !== 'default' && evidencePolicy !== 'complete') throw new Error(`invalid evidencePolicy: ${evidencePolicy}`);

  const posProbe = await probeModule(MOD_POSITION, 'enumerateGlobalPositionCandidates');
  const connProbe = await probeModule(MOD_CONNECTIONS, 'evaluateGlobalConnections');
  const solverProbe = await probeModule(MOD_SOLVER, 'solveGlobalAssembly');
  const scoreProbe = await probeModule(SCORE_MODULE, 'scoreGlobalAssembly');
  const reviewCliPresent = fs.existsSync(REVIEW_CLI);

  const posMeta = posProbe.meta || posProbe;
  const connMeta = connProbe.meta || connProbe;
  const solverMeta = solverProbe.meta || solverProbe;
  const scoreMeta = scoreProbe.meta || scoreProbe;
  const scoreGlobalAssembly = scoreProbe.fn || null;

  const dependencies = canonical({
    positionCandidates: posMeta,
    connectionEvidence: connMeta,
    solver: solverMeta,
    reviewCli: { present: reviewCliPresent, file: 'tools/review-global-assembly.mjs' },
    scoreModule: scoreMeta,
  });

  const canRunEndToEnd = posMeta.exportOk === true
    && connMeta.exportOk === true
    && solverMeta.exportOk === true
    && reviewCliPresent
    && scoreMeta.exportOk === true
    && typeof scoreGlobalAssembly === 'function';

  const missingDeps = [];
  if (!posMeta.exportOk) missingDeps.push('A:src/core/repair/global-position-candidates.js');
  if (!connMeta.exportOk) missingDeps.push('B:src/core/repair/global-connection-evidence.js');
  if (!solverMeta.exportOk) missingDeps.push('C:src/core/repair/solve-global-assembly.js');
  if (!reviewCliPresent) missingDeps.push('D:tools/review-global-assembly.mjs');
  if (!scoreMeta.exportOk) missingDeps.push('D:tools/score-global-assembly.mjs');

  const scenarioIds = [...SUITES[suite]];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase51-global-bench-'));

  try {
    const scenarios = [];
    const failures = [];
    const abstentions = [];
    const pendingRetests = [];

    for (const id of scenarioIds) {
      const { scenario, baseline, baselineCheck, truth, truthCheck } = buildFixtureModels(id);
      const baselineEdges = extractConnectionGraph(baseline);
      const truthEdges = extractConnectionGraph(truth);
      const expectedDelta = computeExpectedDelta(truth, baseline, truthEdges, baselineEdges);
      const truthPoseItems = poseItemsOf(truth);
      const baselinePoseItems = poseItemsOf(baseline);

      const caseRoot = path.join(tmpRoot, id);
      fs.mkdirSync(caseRoot, { recursive: true });
      const fixture = await writeFixture(caseRoot, baseline, truth);

      const baseRecord = {
        id: scenario.id,
        kind: scenario.kind,
        mode: scenario.mode,
        label: scenario.label,
        expectedAbstention: scenario.expectedAbstention,
        models: canonical({
          baselineValid: baselineCheck.ok === true,
          truthValid: truthCheck.ok === true,
          baselineErrors: baselineCheck.errors.length,
          truthErrors: truthCheck.errors.length,
          baselinePartCount: baseline.parts.length,
          truthPartCount: truth.parts.length,
          baselineEdgeCount: baselineEdges.length,
          truthEdgeCount: truthEdges.length,
          baselineEdges,
          truthEdges,
        }),
        expectedDelta,
        photos: fixture.photosSummary,
        inputs: canonical({
          mode: scenario.mode,
          bomPartNumbersCount: scenario.bomPartNumbers ? scenario.bomPartNumbers.length : 0,
          noTruthPassed: true,
          noCandidateHintPassed: true,
          noTargetHintPassed: true,
          noFilenameAnswer: fixture.photosSummary.filenamesNeutral,
          maxTrials,
          evidencePolicy,
        }),
      };

      if (!canRunEndToEnd) {
        pendingRetests.push(canonical({ id: scenario.id, kind: scenario.kind, mode: scenario.mode, missing: missingDeps }));
        scenarios.push(canonical({
          ...baseRecord,
          status: 'pending-integration',
          decision: null,
          baseline: null,
          proposed: null,
          cli: null,
          scores: null,
          abstention: null,
          safety: null,
          failures: [],
        }));
        continue;
      }

      const beforeDigest = directoryDigest(caseRoot);
      const cli = runReviewCli(fixture, scenario, maxTrials, evidencePolicy);
      const afterDigest = directoryDigest(caseRoot);
      const unchangedOnDisk = beforeDigest === afterDigest;
      const caseFailures = [];

      if (cli.status !== 0 || !cli.parseOk || !isRecord(cli.json)) {
        caseFailures.push({ code: 'cli-failed', msg: cli.stderr || cli.stdoutSample || `exit=${cli.status}` });
      }
      if (!unchangedOnDisk) {
        caseFailures.push({ code: 'fixture-mutated', msg: 'CLI modified files inside fixture directory' });
      }

      const report = cli.json;
      let scores = null;
      let abstention = null;
      let safety = null;
      let decision = null;
      let baselineOut = null;
      let proposedOut = null;
      let pathLeaks = [];

      if (isRecord(report)) {
        pathLeaks = checkNoPathLeak(report, caseRoot);
        if (pathLeaks.length > 0) {
          caseFailures.push({ code: 'path-leak', msg: `CLI output leaked: ${pathLeaks.join(', ')}` });
        }
        decision = typeof report.decision === 'string' ? report.decision : null;
        safety = canonical({
          ok: report.ok ?? null,
          identityAccepted: report.identityAccepted ?? null,
          applied: report.applied ?? null,
          unchangedOnDisk,
          pathLeaks,
        });
        if (report.identityAccepted !== false || report.applied !== 0) {
          caseFailures.push({ code: 'safety-violation', msg: `identityAccepted=${report.identityAccepted}, applied=${report.applied}` });
        }

        baselineOut = Array.isArray(report.baseline) ? report.baseline : null;
        proposedOut = Array.isArray(report.proposed) ? report.proposed : null;
        if (validatePoseArray(baselineOut) && validatePoseArray(proposedOut)) {
          try {
            const truthArg = truthPoseItems.map((p) => ({ ...p, at: [...p.at] }));
            const baseArg = baselineOut.map((p) => ({ ...p, at: [...p.at] }));
            const propArg = proposedOut.map((p) => ({ ...p, at: [...p.at] }));
            truthArg.connections = truthEdges;
            baseArg.connections = baselineEdges;
            propArg.connections = Array.isArray(report.connectionEdges) ? report.connectionEdges : baselineEdges;
            scores = canonical(scoreGlobalAssembly({
              truth: truthArg,
              baseline: baseArg,
              proposed: propArg,
            }));
          } catch (err) {
            caseFailures.push({ code: 'score-threw', msg: compactText(err?.message || String(err), 240) });
          }
        } else if (baselineOut !== null || proposedOut !== null) {
          caseFailures.push({ code: 'invalid-pose-arrays', msg: 'D CLI returned malformed baseline/proposed pose arrays' });
        }

        const isAbstain = decision === 'ambiguous' || decision === 'insufficient';
        const decisionReasons = Array.isArray(report?.stats?.decisionReasons)
          ? report.stats.decisionReasons.filter((x) => typeof x === 'string')
          : [];
        const viewStats = isRecord(report?.stats?.views) ? report.stats.views : {};
        abstention = canonical({
          decision,
          abstained: isAbstain,
          expectedAbstention: scenario.expectedAbstention,
          bestId: report.bestId ?? null,
          truncated: Boolean(report.truncated),
          decisionReasons,
          evidence: canonical({
            registeredViews: Number.isInteger(viewStats.registered) ? viewStats.registered : null,
            independentGroups: Number.isInteger(viewStats.independentGroups) ? viewStats.independentGroups : null,
            unionGroups: Number.isInteger(viewStats.unionGroups) ? viewStats.unionGroups : null,
            unmeasured: Number.isInteger(viewStats.unmeasured) ? viewStats.unmeasured : null,
            viewsTruncated: viewStats.truncated === true,
          }),
        });
        if (isAbstain) {
          abstentions.push(canonical({ id: scenario.id, kind: scenario.kind, mode: scenario.mode, ...abstention }));
        }
      }

      for (const f of caseFailures) {
        failures.push(canonical({ id: scenario.id, ...f }));
      }
      scenarios.push(canonical({
        ...baseRecord,
        status: caseFailures.length === 0 ? 'ran' : 'failed',
        decision,
        baseline: baselineOut ?? baselinePoseItems,
        proposed: proposedOut,
        cli: canonical({
          status: cli.status,
          signal: cli.signal,
          parseOk: cli.parseOk,
          flagsPassed: cli.flagsPassed,
          stderr: cli.stderr,
          beforeDigest,
          afterDigest,
          unchangedOnDisk,
          ok: report?.ok ?? null,
          truncated: report?.truncated ?? null,
          hypothesesCount: Array.isArray(report?.hypotheses) ? report.hypotheses.length : null,
        }),
        scores,
        abstention,
        expectation: abstention ? evaluateExpectation(scenario, abstention, evidencePolicy) : null,
        safety,
        failures: caseFailures,
      }));
    }

    const scoredCases = scenarios.filter((s) => s.scores && isRecord(s.scores));
    const mean = (vals) => (vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 1e6) / 1e6 : null);

    // Declared-expectation accounting (independent of `failedCases`).
    const expectationRows = scenarios
      .filter((s) => s.expectation)
      .map((s) => canonical({ id: s.id, ...s.expectation }));
    const expectationDeviations = expectationRows.filter((r) => r.met !== true);
    const unexplainedDeviations = expectationDeviations.filter((r) => !r.explainedBy);

    const summary = canonical({
      totalCases: scenarios.length,
      ranCases: scenarios.filter((s) => s.status === 'ran').length,
      failedCases: scenarios.filter((s) => s.status === 'failed').length,
      pendingCases: scenarios.filter((s) => s.status === 'pending-integration').length,
      abstentionCases: abstentions.length,
      bomCases: scenarios.filter((s) => s.mode === 'bom').length,
      photoCases: scenarios.filter((s) => s.mode === 'photo').length,
      allFixturesStrictValid: scenarios.every((s) => s.models.baselineValid && s.models.truthValid),
      allShaBindingsOk: scenarios.every((s) => s.photos.bindingOk),
      allFilenamesNeutral: scenarios.every((s) => s.photos.filenamesNeutral),
      meanProposedPartF1: mean(scoredCases.map((s) => s.scores?.proposed?.partF1 ?? s.scores?.partF1).filter(Number.isFinite)),
      meanProposedPositionAccuracy: mean(scoredCases.map((s) => s.scores?.proposed?.positionAccuracy ?? s.scores?.positionAccuracy).filter(Number.isFinite)),
      meanProposedConnectionF1: mean(scoredCases.map((s) => s.scores?.proposed?.connectionF1 ?? s.scores?.connectionF1).filter(Number.isFinite)),
      // `failedCases` is a RUNTIME counter and never means "expectations met".
      expectation: canonical({
        declared: expectationRows.length,
        met: expectationRows.length - expectationDeviations.length,
        satisfied: expectationDeviations.length === 0,
        deviationCases: expectationDeviations.map((r) => r.id),
        unexplainedDeviationCases: unexplainedDeviations.map((r) => r.id),
        deviations: expectationDeviations,
        note: 'failedCases 只统计运行/完整性失败，不能代替“声明预期是否满足”；deviations 逐条列出预期、实际与机器可核对的原因。',
      }),
    });

    return canonical({
      generator: GENERATOR,
      suite,
      synthetic: true,
      available: canRunEndToEnd,
      status: canRunEndToEnd ? (failures.length === 0 ? 'completed' : 'completed-with-failures') : 'pending-integration',
      unavailableReason: canRunEndToEnd ? null : `missing required dependencies: ${missingDeps.join(', ')}`,
      disclaimer: 'SYNTHETIC ONLY: 图像与前景掩膜均由真值模型的 LDraw 精细三角面与目录 RGB 合成，不是实拍，未读取任何留出集或真实清点记录；严禁将合成分数宣称为实物准确率，本基准不确认零件身份也不自动改模。',
      experiment: {
        cliCommand: 'node tools/review-global-assembly.mjs --model M --photos P --dir DIR --mode bom|photo [--part-numbers ...] --max-trials N',
        noTruthHint: true,
        noCandidateHint: true,
        noTargetHint: true,
        noFilenameAnswers: true,
        maxTrials,
        evidencePolicy,
        viewsPerScenario: VIEWS.length,
        size: [SIZE, SIZE],
        fixtureRoot: '<os.tmpdir; cleaned in finally>',
      },
      dependencies,
      summary,
      scenarios,
      failures,
      abstentions,
      pendingRetests,
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export default runBenchmark;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCliOptions(process.argv.slice(2));
    const report = await runBenchmark(opts);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`usage: node tools/bench-global-assembly.mjs [--suite full|quick] [--max-trials 32]\n${err?.message || err}\n`);
    process.exitCode = 2;
  }
}
