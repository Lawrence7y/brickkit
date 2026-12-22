/**
 * Phase 44 A: structured lock provenance for the part-hypotheses solver.
 *
 * Provenance is attached to each per-solve locks Map via a module-local
 * Symbol (non-enumerable, not global state). A Map without provenance is
 * treated as unknown and therefore strict. Source tags are structured tokens,
 * never parsed from localized messages.
 */
export const LOCK_SOURCE = Object.freeze({
  SNAP_PARENT: 'snap-parent',
  MODULE_MEMBER: 'module-member',
  MECHANISM: 'mechanism',
  SUPPORT: 'support',
  MOUNT_PARENT: 'mount-parent',
  SUBASSEMBLY_ANCHOR_PARENT: 'subassembly-anchor-parent',
  EXPLICIT_PROTECTED: 'explicit-protected',
  MANUAL: 'manual',
  USER_CONFIRMED: 'user-confirmed',
  CONFIRMED: 'confirmed',
  ROOT_OFFSET: 'root-offset',
  GROUP_LOCK: 'explicit-group-lock',
  MODULE_CONTAINER_LOCK: 'module-container-lock',
  SUBASSEMBLY_CONTAINER_LOCK: 'subassembly-container-lock',
  PART_FIELD_LOCK: 'part-field-lock',
  PART_SUBASSEMBLY_OR_MOUNT: 'part-subassembly-or-mount',
  ILLEGAL_LINK: 'illegal-link',
  FIELD_GUARD: 'field-guard',
  REVIEW_MANUAL_OR_CONFIRMED: 'review-manual-or-confirmed',
  REVIEW_PROTECTED_UNKNOWN: 'review-protected-unknown',
  REVIEW_BASELINE_LOCK: 'review-baseline-lock',
});

const META = Symbol('brickkit.part-hypothesis-lock-sources');

function metaOf(locks, create = false) {
  if (!locks || typeof locks.get !== 'function' || typeof locks.has !== 'function') return null;
  let meta = locks[META];
  if (!meta && create) {
    meta = { byId: new Map(), global: new Set() };
    Object.defineProperty(locks, META, {
      value: meta, enumerable: false, configurable: false, writable: false,
    });
  }
  return meta || null;
}

export function recordLockSource(locks, partId, source) {
  if (typeof partId !== 'string' || !partId) return;
  if (typeof source !== 'string' || !source) return;
  const meta = metaOf(locks, true);
  if (!meta) return;
  let set = meta.byId.get(partId);
  if (!set) {
    set = new Set();
    meta.byId.set(partId, set);
  }
  set.add(source);
}

export function markAllLocksStrict(locks, source) {
  const meta = metaOf(locks, true);
  if (!meta || typeof source !== 'string' || !source) return;
  meta.global.add(source);
}

export function lockSourcesOf(locks, partId) {
  const meta = metaOf(locks, false);
  if (!meta) return [];
  const all = new Set(meta.global);
  const local = meta.byId.get(partId);
  if (local) for (const source of local) all.add(source);
  return [...all].sort();
}

/**
 * True only when the lock entry actually exists, has structured provenance,
 * has no global strict source (e.g. active field guard) and every recorded
 * source is a snap-parent dependency. Any manual/confirmed/observation/module/
 * mechanism/support/mount/subassembly/explicit/unknown/field source makes
 * this false.
 */
export function isPureSnapDependencyLock(locks, partId) {
  if (!locks || typeof locks.has !== 'function' || !locks.has(partId)) return false;
  const meta = metaOf(locks, false);
  if (!meta) return false;
  if (meta.global.size > 0) return false;
  const local = meta.byId.get(partId);
  if (!local || local.size === 0) return false;
  for (const source of local) {
    if (source !== LOCK_SOURCE.SNAP_PARENT) return false;
  }
  return true;
}
