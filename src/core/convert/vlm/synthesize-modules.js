import { createBuilder } from '../../builder.js';
import { proposeParts } from './propose-parts.js';

const SIDE_UPS = new Set(['+x', '-x', '+z', '-z']);
const SIDE_PARTS = new Set(['4733', '11211', '87087', '22885', '99206']);
const asArray = (value) => (value == null ? [] : Array.isArray(value) ? value : [value]);
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function catalogForBuilder(catalog) {
  if (catalog?.parts) return catalog;
  return { parts: catalog || {} };
}

function defaultColor(catalog) {
  const colors = catalog?.colors;
  if (colors?.['16']) return 16;
  const first = colors && Object.keys(colors).find((key) => /^\d+$/.test(key));
  return first === undefined ? 16 : Number(first);
}

function proposalCount(proposal) {
  const count = proposal?.count;
  if (Array.isArray(count)) return Math.max(1, Number.isInteger(count[0]) ? count[0] : 1);
  if (Number.isInteger(count) && count > 0) return count;
  if (Number.isInteger(proposal?.min) && proposal.min > 0) return proposal.min;
  return 1;
}

function regionAnchor(region, fallback) {
  if (!isRecord(region)) return fallback;
  const value = (axis, otherwise) => {
    const axisValue = region[axis];
    if (Number.isInteger(axisValue)) return axisValue;
    if (Array.isArray(axisValue) && Number.isInteger(axisValue[0])) return axisValue[0];
    return otherwise;
  };
  return [value('x', fallback[0]), value('y', fallback[1]), value('z', fallback[2])];
}

function layerSpecs(assembly, fallbackColor) {
  const raw = assembly?.layers ?? assembly?.parts ?? assembly?.partHints ?? assembly?.part;
  const entries = asArray(raw);
  return entries.map((entry) => {
    if (isRecord(entry)) {
      return {
        part: entry.part ?? entry.partId,
        color: entry.color ?? fallbackColor,
        ...(entry.count !== undefined ? { count: entry.count } : {}),
        ...(entry.receptor !== undefined ? { receptor: entry.receptor } : {}),
        ...(entry.id !== undefined ? { id: entry.id } : {}),
      };
    }
    return { part: entry, color: fallbackColor };
  }).filter((entry) => entry.part !== undefined && entry.part !== null);
}

function assemblyDirection(assembly) {
  return assembly?.up || assembly?.faces || '+z';
}

function findPart(modelParts, id) {
  return modelParts.find((part) => part.id === id) || null;
}

/**
 * Convert offline proposals and assembly intent to a legal BrickBuild model.
 * All placement is delegated to createBuilder. In particular, side-mounted
 * pieces go through attachSnotCladding, which asks snapPart for every position.
 */
export function synthesizeModules(input = {}, catalog = {}, options = {}) {
  const supplied = Array.isArray(input) ? {} : (isRecord(input) ? input : {});
  const explicitProposals = Array.isArray(input)
    ? input
    : (Array.isArray(supplied.proposals) ? supplied.proposals : supplied.proposalResult?.proposals);
  const bundle = Array.isArray(explicitProposals)
    ? { ...supplied, proposals: explicitProposals }
    : proposeParts(supplied, catalog);
  const builderCatalog = catalogForBuilder(catalog);
  const warnings = [...(bundle.warnings || [])];
  const proposals = (bundle.proposals || []).filter((proposal) => builderCatalog.parts?.[String(proposal.part)]);
  const assemblies = asArray(supplied.assemblies || bundle.assemblies);
  const colorFallback = defaultColor(builderCatalog);
  const metadata = {
    name: options.name || supplied.model || 'observations-synthesized',
    front: options.front || '+z',
    generator: 'vlm-observations-v2',
  };
  const builder = createBuilder({ catalog: builderCatalog, meta: metadata });
  const origin = [0, 0, 0];

  let root = null;
  let rootProposal = null;
  const rootIndex = proposals.findIndex((proposal) => SIDE_PARTS.has(String(proposal.part)) || proposal.core === true);
  if (rootIndex >= 0) rootProposal = proposals[rootIndex];
  else if (proposals.length) rootProposal = proposals[0];

  if (rootProposal) {
    const part = String(rootProposal.part);
    const color = Number.isInteger(rootProposal.color) ? rootProposal.color : colorFallback;
    try {
      root = builder.add(part, color, {
        at: origin,
        step: 1,
        status: 'inferred',
        ...(rootProposal.evidence ? { evidence: rootProposal.evidence } : {}),
      });
    } catch (error) {
      warnings.push({ code: 'synthesis-placement-failed', part, msg: error.message });
    }
  }

  if (!root && assemblies.length) {
    try {
      root = builder.add('4733', colorFallback, { at: origin, step: 1, status: 'inferred' });
    } catch (error) {
      warnings.push({ code: 'synthesis-root-failed', part: '4733', msg: error.message });
    }
  }

  const placedByAssembly = new Set();
  for (const assembly of assemblies) {
    if (!root) break;
    const direction = assemblyDirection(assembly);
    const specs = layerSpecs(assembly, colorFallback);
    if (!specs.length) continue;

    let core = root;
    if (assembly.mountOn && assembly.mountOn !== 'core') {
      const candidate = findPart(builder.model().parts, assembly.mountOn);
      if (candidate) core = candidate;
    }

    if (SIDE_UPS.has(direction) && !SIDE_PARTS.has(String(core.part))) {
      try {
        core = builder.place('4733', Number.isInteger(assembly.color) ? assembly.color : colorFallback, {
          near: regionAnchor(assembly.region, [core.at[0], core.at[1] + 3, core.at[2]]),
          step: 1,
          status: 'inferred',
          module: assembly.id,
        });
      } catch (error) {
        warnings.push({ code: 'synthesis-adapter-failed', assembly: assembly.id, msg: error.message });
        continue;
      }
    }

    if (SIDE_UPS.has(direction)) {
      try {
        builder.attachSnotCladding(core.id, specs.map((spec) => ({
          ...spec,
          step: spec.step,
          status: 'inferred',
          module: assembly.id,
          ...(assembly.evidence ? { evidence: assembly.evidence } : {}),
        })), { dir: direction, module: assembly.id });
        for (const spec of specs) placedByAssembly.add(`${String(spec.part)}|${spec.color ?? colorFallback}`);
      } catch (error) {
        warnings.push({ code: 'synthesis-snot-failed', assembly: assembly.id, up: direction, msg: error.message });
      }
      continue;
    }

    for (const spec of specs) {
      const count = Number.isInteger(spec.count) ? spec.count : 1;
      for (let index = 0; index < count; index++) {
        try {
          builder.place(String(spec.part), Number.isInteger(spec.color) ? spec.color : colorFallback, {
            near: regionAnchor(assembly.region, [core.at[0], core.at[1] + 3, core.at[2]]),
            up: direction,
            step: 1,
            status: 'inferred',
            module: assembly.id,
          });
        } catch (error) {
          warnings.push({ code: 'synthesis-placement-failed', assembly: assembly.id, part: spec.part, msg: error.message });
        }
      }
    }
  }

  const lastAnchor = () => {
    const current = builder.model().parts;
    const last = current[current.length - 1];
    return last ? [last.at[0], last.at[1] + 3, last.at[2]] : origin;
  };
  for (const proposal of proposals) {
    const key = `${String(proposal.part)}|${proposal.color ?? colorFallback}`;
    if (proposal === rootProposal || placedByAssembly.has(key) || proposal.source === 'assembly') continue;
    const count = proposalCount(proposal);
    for (let index = 0; index < count; index++) {
      const part = String(proposal.part);
      const color = Number.isInteger(proposal.color) ? proposal.color : colorFallback;
      try {
        builder.place(part, color, {
          near: regionAnchor(proposal.region, lastAnchor()),
          ...(proposal.up ? { up: proposal.up } : {}),
          ...(Number.isInteger(proposal.snot) ? { snot: proposal.snot } : {}),
          step: 1,
          status: 'inferred',
          ...(proposal.assemblyId ? { module: proposal.assemblyId } : {}),
          ...(proposal.evidence ? { evidence: proposal.evidence } : {}),
        });
      } catch (error) {
        warnings.push({ code: 'synthesis-placement-failed', part, msg: error.message });
      }
    }
  }

  let stepSummary = null;
  try {
    stepSummary = builder.autoStep({ guide: true });
    if (stepSummary.guideFallback) warnings.push({code:'guide-fallback', msg:'未找到可独立回装的完整路径，请复核模块和扣位。'});
    warnings.push(...stepSummary.warnings.filter(w=>w.code==='insertion-blocked'));
  } catch (error) {
    warnings.push({ code: 'synthesis-step-failed', msg: error.message });
  }
  const model = builder.model();
  const validation = builder.validate({ seamAudit: true });
  return {
    ok: validation.errors.length === 0 && validation.stats.connectedComponents <= 1,
    model,
    validation,
    proposals: bundle.proposals || [],
    shapeHints: bundle.shapeHints || [],
    warnings,
    ...(stepSummary ? { steps: stepSummary } : {}),
  };
}

export const synthesizeModule = synthesizeModules;
