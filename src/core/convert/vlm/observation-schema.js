/**
 * ObservationSet v1/v2 contract validation.
 *
 * The validator is deliberately independent of the BOM checker. It validates the
 * geometric intent fields introduced by v2 and keeps legacy v1 manifests permissive.
 */

export const OBSERVATION_FORMAT = 'brickbuild-observations';
export const OBSERVATION_SURFACE_KINDS = Object.freeze([
  'slope', 'cslope', 'round', 'tile', 'plate', 'arch', 'step', 'box',
]);
export const OBSERVATION_CAVITY_KINDS = Object.freeze([
  'through-hole', 'recess', 'hollow',
]);
export const OBSERVATION_UPS = Object.freeze(['+x', '-x', '+z', '-z', '+y']);

const asArray = (value) => (value == null ? [] : Array.isArray(value) ? value : [value]);
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function majorVersion(value) {
  if (value === undefined || value === null || value === '') return 1;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) return Number.parseInt(value, 10);
  return null;
}

function issue(code, message, extra = {}) {
  return { code, msg: message, ...extra };
}

function validateRegion(region, owner, errors) {
  if (region === undefined || region === null) return;
  if (!isRecord(region)) {
    errors.push(issue('obs-region-invalid', `${owner} 的 region 必须是对象`, { owner }));
    return;
  }
  for (const axis of ['x', 'y', 'z']) {
    if (region[axis] === undefined) continue;
    const value = region[axis];
    if (Number.isInteger(value)) continue;
    if (!Array.isArray(value) || value.length !== 2) {
      errors.push(issue('obs-region-invalid', `${owner} 的 region.${axis} 必须是整数或 [min, max]`, { owner, axis, value }));
      continue;
    }
    const [min, max] = value;
    if (!Number.isInteger(min) || !Number.isInteger(max)) {
      errors.push(issue('obs-region-non-integer', `${owner} 的 region.${axis} 区间端点必须是整数`, { owner, axis, value }));
      continue;
    }
    if (min >= max) {
      errors.push(issue('obs-region-order', `${owner} 的 region.${axis} 必须满足 min < max`, { owner, axis, min, max }));
    }
  }
}

function collectEvidence(observations) {
  const fields = ['inventory', 'decisions', 'surfaces', 'cavities', 'assemblies'];
  const refs = [];
  for (const field of fields) {
    for (const [index, item] of asArray(observations?.[field]).entries()) {
      if (!isRecord(item)) continue;
      for (const evidence of asArray(item.evidence)) refs.push({ evidence, owner: `${field}[${index}]` });
    }
  }
  return refs;
}

/**
 * Validate an observations manifest.
 *
 * @returns {{ok:boolean, version:number|null, errors:Array<object>, warnings:Array<object>}}
 */
export function validateObservationSet(observations) {
  const errors = [];
  const warnings = [];
  if (!isRecord(observations) || observations.format !== OBSERVATION_FORMAT) {
    errors.push(issue('obs-format', `观察清单 format 应为 "${OBSERVATION_FORMAT}"，收到 ${observations?.format ?? '(缺失)'}`));
    return { ok: false, version: null, errors, warnings };
  }

  const version = majorVersion(observations.version);
  if (version === null || version < 0 || version > 2) {
    errors.push(issue('obs-version', `观察清单 version 必须是 0.x/1.x 或 2.x，收到 ${JSON.stringify(observations.version)}`));
    return { ok: false, version, errors, warnings };
  }

  // v1 has no geometric sections and must retain the old permissive behavior.
  if (version >= 2) {
    for (const [index, surface] of asArray(observations.surfaces).entries()) {
      if (!isRecord(surface)) {
        errors.push(issue('obs-surface-invalid', `surfaces[${index}] 必须是对象`, { index }));
        continue;
      }
      if (!OBSERVATION_SURFACE_KINDS.includes(surface.kind)) {
        errors.push(issue('obs-surface-kind', `surfaces[${index}].kind 不受支持`, { index, kind: surface.kind }));
      }
      validateRegion(surface.region, `surfaces[${index}]`, errors);
    }
    for (const [index, cavity] of asArray(observations.cavities).entries()) {
      if (!isRecord(cavity)) {
        errors.push(issue('obs-cavity-invalid', `cavities[${index}] 必须是对象`, { index }));
        continue;
      }
      if (!OBSERVATION_CAVITY_KINDS.includes(cavity.kind)) {
        errors.push(issue('obs-cavity-kind', `cavities[${index}].kind 不受支持`, { index, kind: cavity.kind }));
      }
      validateRegion(cavity.region, `cavities[${index}]`, errors);
    }
    for (const [index, assembly] of asArray(observations.assemblies).entries()) {
      if (!isRecord(assembly)) {
        errors.push(issue('obs-assembly-invalid', `assemblies[${index}] 必须是对象`, { index }));
        continue;
      }
      if (!OBSERVATION_UPS.includes(assembly.up)) {
        errors.push(issue('obs-assembly-up', `assemblies[${index}].up 不受支持`, { index, up: assembly.up }));
      } else if (assembly.up !== '+y' && (!Number.isInteger(assembly.snot) || assembly.snot < 0)) {
        errors.push(issue('obs-snot-invalid', `assemblies[${index}] 的非 +y 朝向必须带有整数 snot >= 0`, {
          index, up: assembly.up, snot: assembly.snot,
        }));
      }
      validateRegion(assembly.region, `assemblies[${index}]`, errors);
    }
  }

  const photoIds = new Set(asArray(observations.photos).map((photo) => {
    if (isRecord(photo)) return photo.id;
    return typeof photo === 'string' ? photo : null;
  }).filter(Boolean));
  for (const { evidence, owner } of collectEvidence(observations)) {
    if (!photoIds.has(evidence)) {
      warnings.push(issue('obs-evidence-unknown', `${owner} 引用的照片 ${evidence} 不在 photos[].id 中`, {
        owner, photo: evidence,
      }));
    }
  }

  return { ok: errors.length === 0, version, errors, warnings };
}

export const validateObservations = validateObservationSet;
export const validateObservationSchema = validateObservationSet;
export const validateObservationV2 = validateObservationSet;
export const checkObservationSchema = validateObservationSet;
