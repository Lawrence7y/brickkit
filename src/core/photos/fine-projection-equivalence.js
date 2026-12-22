/**
 * 精细几何逐视角候选投影掩膜等价表的纯内存叶模块（无任何外部/I/O/LDraw 依赖）。
 *
 * 将 WeakMap 与只读/写入逻辑独立成零依赖叶模块，既保证 `disambiguate-parts.js`
 * 不静态依赖可选的 `fine-part-evidence.js`（也不会间接拉入 `node:fs` 或 LDraw Loader），
 * 又确保任何 JSON 反序列化/浅拷贝/字段伪造对象都无法冒充真实 `compareFinePartEvidence` 输出。
 */

const MASK_EQUIV_BY_RESULT = new WeakMap();
const MAX_EQUIV_MASK_BYTES = 16 * 1024 * 1024;

function masksByteEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function hashMaskPair(mask) {
  let fg = 0;
  let h1 = 2166136261 >>> 0;
  let h2 = 5381 >>> 0;
  for (let i = 0; i < mask.length; i += 1) {
    const v = mask[i];
    if (v) fg += 1;
    h1 = Math.imul(h1 ^ v, 16777619) >>> 0;
    h2 = (Math.imul(h2, 33) ^ (v + (i & 255))) >>> 0;
  }
  return { fg, key: `${mask.length}:${fg}:${h1}:${h2}` };
}

export function createMaskEquivTracker(viewCount) {
  const bucketsByView = Array.from({ length: viewCount }, () => new Map());
  let nextClassId = 1;
  let usedBytes = 0;
  return {
    record(viewIdx, mask) {
      if (!(mask instanceof Uint8Array) || viewIdx < 0 || viewIdx >= bucketsByView.length) return -1;
      const { key } = hashMaskPair(mask);
      const bucket = bucketsByView[viewIdx];
      const entries = bucket.get(key);
      if (entries) {
        for (const entry of entries) {
          if (masksByteEqual(mask, entry.mask)) return entry.classId;
        }
      }
      if (usedBytes + mask.byteLength > MAX_EQUIV_MASK_BYTES) return -1;
      usedBytes += mask.byteLength;
      const classId = nextClassId++;
      const entry = { classId, mask };
      if (entries) entries.push(entry);
      else bucket.set(key, [entry]);
      return classId;
    },
  };
}

export function recordFineProjectionEquivalence(result, byCand) {
  if (result && typeof result === 'object' && byCand instanceof Map) {
    MASK_EQUIV_BY_RESULT.set(result, byCand);
  }
}

/**
 * 仅向同进程可信消费方暴露当前 `fine` 对象自身的逐视角精细投影掩膜等价校验；
 * 若 `fine` 非本次 `compareFinePartEvidence` 实际返回对象，一律返回 null（fail-closed）。
 *
 * @param {object} fine `compareFinePartEvidence` 的原始返回值
 * @returns {((aId:string, bId:string, gid:number) => boolean) | null}
 */
export function readFineProjectionEquivalence(fine) {
  const byCand = fine && typeof fine === 'object' ? MASK_EQUIV_BY_RESULT.get(fine) : null;
  if (!byCand) return null;
  return (aId, bId, gid) => {
    const aList = byCand.get(aId);
    const bList = byCand.get(bId);
    if (!aList || !bList || aList.length !== bList.length || !Number.isInteger(gid)) return false;
    let count = 0;
    for (let i = 0; i < aList.length; i += 1) {
      const va = aList[i];
      const vb = bList[i];
      if (!va || !vb || va.photoId !== vb.photoId || va.group !== vb.group) return false;
      if (va.group !== gid) continue;
      count += 1;
      if (va.verdict !== 'support' || vb.verdict !== 'support') return false;
      if (va.clipped !== false || vb.clipped !== false) return false;
      if (!Number.isInteger(va.classId) || va.classId < 1 || va.classId !== vb.classId) return false;
      if (!Number.isFinite(va.delta) || !Number.isFinite(vb.delta) || va.delta !== vb.delta) return false;
    }
    return count > 0;
  };
}
