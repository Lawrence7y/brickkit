/**
 * @fileoverview 局部照片（detail / module / interior）证据链接审计——纯函数，不做任何像素/图像核验。
 *
 * 目的：把「模型零件声明的证据照片」与「照片清单里的局部照片」逐条对账，找**可复核的链接缺口**：
 *   - 哪些局部照片没有被任何模型零件显式引用（`local-photo-unlinked`）；
 *   - 哪些零件没有任何局部照片链接（`part-no-local-evidence`，区分完全无证据 / 只有非局部照片）；
 *   - 哪些零件仍是 inferred / uncertain / 没写 status（`part-status-*`，**绝不把缺省当 confirmed**）；
 *   - 可选的 observations.inventory 条目引用了某张局部照片，但该照片没有任何**显式链接且零件号/颜色
 *     兼容**的模型零件（`obs-local-photo-unlinked`）——哪怕模型全局 BOM 里存在同类零件。
 *
 * 明确不做的事：
 *   - 不读图片、不比较像素、不声称「照片里确实有/有几件某零件」，也不从 inventory.count 推断单图数量；
 *   - 不改动模型、照片清单或观察清单（输入保持原样，输出顺序确定）；
 *   - 不参与整机 diff / structuralGate，也不替代 validate / checkObservations。
 *
 * 局部照片 kind 只有 `detail` / `module` / `interior`（见 `LOCAL_PHOTO_KINDS`）；`exterior` / `bottom` /
 * `top` / `manual` / `layer` / `mechanism` 等一律视为非局部（不进入局部照片行，也不计入局部链接）。
 *
 * 判定分层：
 *   - `errors`：输入畸形（不是对象、photos/parts 不是数组、缺 id/kind、重复 id、非法字段、模型 evidence
 *     引用未知照片、observations 结构/字段非法等）→ `ok=false`；
 *   - `warnings`：链接不完整 / 需要人工复核（缺局部证据、未链接局部照片、未确认状态、inventory 引用的
 *     局部照片无兼容链接）→ 带 `priority`（1 最高，3 最低），不影响 `ok`；
 *   - `review`：按 priority 升序（同优先级保持生成顺序）排好的复核待办副本；
 *   - `photos`：局部照片行 `{ id, kind, partIds }`（partIds 为显式引用它且 id 合法的模型零件，去重、按零件输入序）；
 *   - `parts`：模型零件行 `{ id, part, color, status, localPhotoIds }`（localPhotoIds 为去重后的局部照片 id，
 *     按 evidence 出现顺序；无 status 时是 `null`，不是 `'confirmed'`）。
 */
import { OBSERVATION_FORMAT } from './convert/vlm/observation-schema.js';

/** photos.json 的 format 常量（format 缺省时按局部对象宽容处理，写了别的值报错）。 */
export const PHOTO_SET_FORMAT = 'brickbuild-photos';
/** observations.json 的 format 常量（同上，缺省宽容、写错报错）。 */
export const OBSERVATIONS_FORMAT = OBSERVATION_FORMAT;

/** 只有这三类 kind 算「局部照片」；其余（含未知 kind）都不是局部证据。 */
export const LOCAL_PHOTO_KINDS = Object.freeze(['detail', 'module', 'interior']);

const PART_STATUSES = Object.freeze(['confirmed', 'inferred', 'uncertain']);

/** warning.code → 复核优先级：1 最高（先看），3 最低。 */
export const REVIEW_PRIORITIES = Object.freeze({
  'obs-local-photo-unlinked': 1,
  'part-status-uncertain': 1,
  'obs-evidence-unknown': 2,
  'local-photo-unlinked': 2,
  'part-status-inferred': 2,
  'part-status-missing': 2,
  'part-no-local-evidence': 3,
});

/** 单个 kind 是否属于局部照片。 */
export function isLocalPhotoKind(kind) {
  return LOCAL_PHOTO_KINDS.includes(kind);
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';

/** 从 evidence 条目（字符串或 `{ photo }` / `{ photoId }` 引用对象）取照片 id；非法返回 null。 */
function evidencePhotoId(entry) {
  if (nonEmptyString(entry)) return entry;
  if (isRecord(entry)) {
    for (const key of ['photo', 'photoId']) {
      if (nonEmptyString(entry[key])) return entry[key];
    }
  }
  return null;
}

/** 唯一化并保持首次出现顺序。 */
function uniquePreserve(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

const canonicalPart = (value) => String(value).trim();
const canonicalColor = (value) => String(value).trim();

/** observations 的 feature / part / color：接受标量或数组，返回去重后的规范字符串。 */
function parseObsList(raw, kind) {
  const values = [];
  const errors = [];
  if (raw === undefined || raw === null) return { values, errors };
  const items = Array.isArray(raw) ? raw : [raw];
  for (let i = 0; i < items.length; i++) {
    const value = items[i];
    if (kind === 'part') {
      if (typeof value === 'string' && value.trim() !== '') values.push(value.trim());
      else if (typeof value === 'number' && Number.isFinite(value)) values.push(String(value));
      else errors.push({ index: i, value });
    } else if (kind === 'color') {
      if (typeof value === 'number' && Number.isFinite(value)) values.push(String(value));
      else if (typeof value === 'string' && value.trim() !== '') values.push(value.trim());
      else errors.push({ index: i, value });
    } else { // feature
      if (typeof value === 'string' && value.trim() !== '') values.push(value.trim());
      else if (typeof value === 'number' && Number.isFinite(value)) values.push(String(value));
      else errors.push({ index: i, value });
    }
  }
  return { values: uniquePreserve(values), errors };
}

/** observations 的 evidence：接受标量/数组的字符串或 `{photo}` 引用，返回去重后的照片 id。 */
function parseObsEvidence(raw) {
  const values = [];
  const errors = [];
  if (raw === undefined || raw === null) return { values, errors };
  const items = Array.isArray(raw) ? raw : [raw];
  for (let i = 0; i < items.length; i++) {
    const id = evidencePhotoId(items[i]);
    if (id == null) errors.push({ index: i, value: items[i] });
    else values.push(id);
  }
  return { values: uniquePreserve(values), errors };
}

/**
 * 审计模型局部照片证据的链接关系（纯函数）。
 *
 * @param {{parts?: object[]}} model 模型对象（只读 `model.parts`）
 * @param {{format?: string, photos?: object[]}} photoSet photos.json 内容或含 `photos` 数组的局部包装
 * @param {{format?: string, inventory?: object[]}|null} [observations] 可选观察清单（只读 `observations.inventory`）
 * @returns {{
 *   ok: boolean,
 *   errors: object[],
 *   warnings: object[],
 *   stats: object,
 *   photos: Array<{id:string, kind:string, partIds:string[]}>,
 *   parts: Array<{id:string, part:string|null, color:number|string|null, status:string|null, localPhotoIds:string[]}>,
 *   review: object[]
 * }}
 */
export function auditLocalEvidence(model, photoSet, observations = null) {
  /** @type {object[]} */
  const errors = [];
  /** @type {object[]} */
  const warnings = [];

  const addWarning = (code, msg, extra = {}) => {
    const priority = REVIEW_PRIORITIES[code] ?? 3;
    warnings.push({ code, msg, priority, ...extra });
  };

  // ───────────────────────────── 1. 模型零件（结构校验 + 原始证据引用收集） ─────────────────────────────
  const modelReadable = isRecord(model) && Array.isArray(model.parts);
  if (!isRecord(model)) {
    errors.push({ code: 'model-invalid', msg: 'model 必须是含 parts 数组的对象' });
  } else if (!Array.isArray(model.parts)) {
    errors.push({ code: 'model-invalid', msg: 'model.parts 必须是数组', field: 'parts' });
  }

  /** @type {Array<{id:string,index:number,row:object,refs:string[],statusState:string,hasEvidenceField:boolean,nonLocalPhotoIds:string[]}>} */
  const partStates = [];
  const partStateById = new Map();

  if (modelReadable) {
    for (let index = 0; index < model.parts.length; index++) {
      const p = model.parts[index];
      if (!isRecord(p)) {
        errors.push({ code: 'part-invalid', msg: `parts[${index}] 必须是对象`, index });
        continue;
      }
      if (!nonEmptyString(p.id)) {
        errors.push({ code: 'part-id-missing', msg: `parts[${index}] 缺少非空字符串 id`, index, value: p.id ?? null });
        continue;
      }
      const partId = p.id;
      const first = partStateById.get(partId);
      if (first) {
        errors.push({
          code: 'part-id-duplicate',
          msg: `零件 id 重复：${partId}（parts[${index}] 与 parts[${first.index}]）`,
          id: partId, index, firstIndex: first.index,
        });
        continue;
      }

      // part（零件号）
      let partValue = null;
      if (nonEmptyString(p.part)) partValue = p.part;
      else errors.push({
        code: 'part-number-invalid',
        msg: `零件 ${partId} 的 part 必须是非空字符串（收到 ${JSON.stringify(p.part ?? null)}）`,
        partId, index, value: p.part ?? null,
      });

      // color
      let colorValue = null;
      if (typeof p.color === 'number' && Number.isFinite(p.color)) colorValue = p.color;
      else errors.push({
        code: 'part-color-invalid',
        msg: `零件 ${partId} 的 color 必须是有限数字（收到 ${JSON.stringify(p.color ?? null)}）`,
        partId, index, value: p.color ?? null,
      });

      // status：缺省/空串 = missing（绝不默认 confirmed）；非法枚举单独报错
      let statusValue = null;
      let statusState = 'missing';
      const rawStatus = p.status;
      if (rawStatus !== undefined && rawStatus !== null && rawStatus !== '') {
        if (typeof rawStatus === 'string' && PART_STATUSES.includes(rawStatus)) {
          statusValue = rawStatus;
          statusState = rawStatus;
        } else {
          statusState = 'invalid';
          errors.push({
            code: 'part-status-invalid',
            msg: `零件 ${partId} 的 status 只能是 confirmed / inferred / uncertain（收到 ${JSON.stringify(rawStatus)}）`,
            partId, index, status: rawStatus,
          });
        }
      }

      // evidence：数组（或 null/缺省），条目为字符串或 { photo } / { photoId }
      const rawRefs = [];
      const hasEvidenceField = p.evidence !== undefined && p.evidence !== null;
      if (hasEvidenceField) {
        if (!Array.isArray(p.evidence)) {
          errors.push({
            code: 'part-evidence-invalid',
            msg: `零件 ${partId} 的 evidence 必须是照片 id 数组（收到 ${typeof p.evidence}）`,
            partId, index, evidence: p.evidence,
          });
        } else {
          for (let ei = 0; ei < p.evidence.length; ei++) {
            const photoId = evidencePhotoId(p.evidence[ei]);
            if (photoId == null) {
              errors.push({
                code: 'part-evidence-invalid',
                msg: `零件 ${partId} 的 evidence[${ei}] 必须是非空照片 id 字符串或 { photo } 引用`,
                partId, index, evidenceIndex: ei, value: p.evidence[ei] ?? null,
              });
              continue;
            }
            rawRefs.push(photoId);
          }
        }
      }
      const refs = uniquePreserve(rawRefs);
      const row = { id: partId, part: partValue, color: colorValue, status: statusValue, localPhotoIds: [] };
      const state = { id: partId, index, row, refs, statusState, hasEvidenceField, nonLocalPhotoIds: [] };
      partStates.push(state);
      partStateById.set(partId, state);
    }
  }

  // ───────────────────────────── 2. 照片清单（局部照片识别 + 重复/非法校验） ─────────────────────────────
  let photosetReadable = false;
  /** @type {Map<string, {id:string, kind:string|null, local:boolean, valid:boolean}>} */
  const photoById = new Map();
  const localPhotoRows = [];
  const localPhotoRowById = new Map();
  let validPhotoCount = 0;
  let nonLocalPhotoCount = 0;

  if (!isRecord(photoSet)) {
    errors.push({ code: 'photoset-invalid', msg: 'photoSet 必须是含 photos 数组的对象' });
  } else {
    if (photoSet.format !== undefined && photoSet.format !== PHOTO_SET_FORMAT) {
      errors.push({
        code: 'photoset-format',
        msg: `照片清单 format 应为 "${PHOTO_SET_FORMAT}"，收到 ${JSON.stringify(photoSet.format)}`,
        format: photoSet.format,
      });
    }
    if (!Array.isArray(photoSet.photos)) {
      errors.push({ code: 'photoset-invalid', msg: 'photoSet.photos 必须是数组', field: 'photos' });
    } else {
      photosetReadable = true;
      const seenPhotoIndex = new Map();
      for (let index = 0; index < photoSet.photos.length; index++) {
        const ph = photoSet.photos[index];
        if (!isRecord(ph)) {
          errors.push({ code: 'photo-invalid', msg: `photos[${index}] 必须是对象`, index });
          continue;
        }
        if (!nonEmptyString(ph.id)) {
          errors.push({ code: 'photo-id-missing', msg: `photos[${index}] 缺少非空字符串 id`, index, value: ph.id ?? null });
          continue;
        }
        const photoId = ph.id;
        if (seenPhotoIndex.has(photoId)) {
          errors.push({
            code: 'photo-id-duplicate',
            msg: `照片 id 重复：${photoId}（photos[${index}] 与 photos[${seenPhotoIndex.get(photoId)}]）`,
            id: photoId, index, firstIndex: seenPhotoIndex.get(photoId),
          });
          continue;
        }
        seenPhotoIndex.set(photoId, index);
        if (!nonEmptyString(ph.kind)) {
          // 登记 id，避免引用它的零件再叠加「未知引用」噪声；但它不是有效照片。
          photoById.set(photoId, { id: photoId, kind: null, local: false, valid: false });
          errors.push({
            code: 'photo-kind-invalid',
            msg: `照片 ${photoId} 的 kind 必须是非空字符串（收到 ${JSON.stringify(ph.kind ?? null)}）`,
            photoId, index, kind: ph.kind ?? null,
          });
          continue;
        }
        const kind = ph.kind;
        const local = LOCAL_PHOTO_KINDS.includes(kind);
        photoById.set(photoId, { id: photoId, kind, local, valid: true });
        validPhotoCount++;
        if (local) {
          const row = { id: photoId, kind, partIds: [] };
          localPhotoRows.push(row);
          localPhotoRowById.set(photoId, row);
        } else {
          nonLocalPhotoCount++;
        }
      }
    }
  }

  // ───────────────────────────── 3. 模型 evidence 解析（按照片 id 索引、去重、未知引用报错） ─────────────────────────────
  const photoToPartIds = new Map();
  let localLinks = 0;
  let unknownModelRefs = 0;

  if (photosetReadable) {
    for (const state of partStates) {
      for (const photoId of state.refs) {
        const meta = photoById.get(photoId);
        if (!meta) {
          unknownModelRefs++;
          errors.push({
            code: 'part-evidence-unknown',
            msg: `零件 ${state.id} 引用的照片 ${photoId} 不在照片清单 photos[].id 中`,
            partId: state.id, photoId,
          });
          continue;
        }
        if (meta.local) {
          if (!localPhotoRowById.has(photoId)) continue; // 理论不可达：local 必有行
          state.row.localPhotoIds.push(photoId);
          let linked = photoToPartIds.get(photoId);
          if (!linked) { linked = []; photoToPartIds.set(photoId, linked); }
          linked.push(state.id);
          localLinks++;
        } else {
          state.nonLocalPhotoIds.push(photoId);
        }
      }
    }
    for (const row of localPhotoRows) {
      row.partIds = [...(photoToPartIds.get(row.id) || [])];
    }
  }

  // ───────────────────────────── 4. 模型侧复核项（状态 + 无局部引用 + 未链接局部照片） ─────────────────────────────
  const statusCounts = { confirmed: 0, inferred: 0, uncertain: 0, missing: 0, invalid: 0 };

  for (const state of partStates) {
    statusCounts[state.statusState] = (statusCounts[state.statusState] ?? 0) + 1;
    const { id: partId, row } = state;
    if (state.statusState === 'inferred') {
      addWarning('part-status-inferred', `零件 ${partId} 状态是 inferred（推断，未确认）`, {
        partId, part: row.part, color: row.color, status: 'inferred',
      });
    } else if (state.statusState === 'uncertain') {
      addWarning('part-status-uncertain', `零件 ${partId} 状态是 uncertain（存疑，需人工确认）`, {
        partId, part: row.part, color: row.color, status: 'uncertain',
      });
    } else if (state.statusState === 'missing') {
      addWarning('part-status-missing', `零件 ${partId} 没有写 status，不能视为 confirmed`, {
        partId, part: row.part, color: row.color, status: null,
      });
    }
  }

  if (photosetReadable && modelReadable) {
    for (const state of partStates) {
      const { id: partId, row } = state;
      if (row.localPhotoIds.length > 0) continue;
      const reason = state.refs.length === 0
        ? 'no-evidence'
        : (state.nonLocalPhotoIds.length > 0 ? 'non-local-only' : 'no-local-unknown-or-unresolved');
      const detail = reason === 'no-evidence'
        ? '没有声明任何证据照片'
        : reason === 'non-local-only'
          ? `只引用了非局部照片（${state.nonLocalPhotoIds.join('、')}），没有 detail/module/interior`
          : '引用的照片都不是可识别的局部照片';
      addWarning('part-no-local-evidence', `零件 ${partId}（${row.part ?? '?'}/${row.color ?? '?'}）没有局部照片引用：${detail}`, {
        partId, part: row.part, color: row.color, reason,
        ...(state.nonLocalPhotoIds.length ? { nonLocalPhotoIds: [...state.nonLocalPhotoIds] } : {}),
      });
    }
    for (const row of localPhotoRows) {
      if (row.partIds.length > 0) continue;
      addWarning('local-photo-unlinked', `局部照片 ${row.id}（${row.kind}）没有被任何模型零件显式引用`, {
        photoId: row.id, kind: row.kind,
      });
    }
  }

  // ───────────────────────────── 5. 可选 observations.inventory 对账（只查链接，不推单图） ─────────────────────────────
  let inventoryCount = 0;
  let inventoryValid = 0;
  let inventoryLocalRefs = 0;
  let inventoryLocalUnlinked = 0;
  let inventoryUnknownRefs = 0;

  const compatibilityOf = (state, claimedParts, claimedColors) => {
    const { row } = state;
    if (claimedParts.length > 0) {
      if (row.part == null) return false;
      if (!claimedParts.includes(canonicalPart(row.part))) return false;
    }
    if (claimedColors.length > 0) {
      if (row.color == null) return false;
      if (!claimedColors.includes(canonicalColor(row.color))) return false;
    }
    return true;
  };

  if (observations !== undefined && observations !== null) {
    if (!isRecord(observations)) {
      errors.push({ code: 'obs-invalid', msg: 'observations 必须是对象或 null' });
    } else {
      if (observations.format !== undefined && observations.format !== OBSERVATIONS_FORMAT) {
        errors.push({
          code: 'obs-format',
          msg: `观察清单 format 应为 "${OBSERVATIONS_FORMAT}"，收到 ${JSON.stringify(observations.format)}`,
          format: observations.format,
        });
      }
      const inventory = observations.inventory;
      if (inventory !== undefined && inventory !== null && !Array.isArray(inventory)) {
        errors.push({ code: 'obs-inventory-invalid', msg: 'observations.inventory 必须是数组', field: 'inventory' });
      } else if (Array.isArray(inventory)) {
        inventoryCount = inventory.length;
        for (let itemIndex = 0; itemIndex < inventory.length; itemIndex++) {
          const item = inventory[itemIndex];
          const owner = `inventory[${itemIndex}]`;
          if (!isRecord(item)) {
            errors.push({ code: 'obs-item-invalid', msg: `${owner} 必须是对象`, itemIndex, owner });
            continue;
          }
          let itemValid = true;

          const featureRes = parseObsList(item.feature, 'feature');
          for (const bad of featureRes.errors) {
            itemValid = false;
            errors.push({
              code: 'obs-feature-invalid',
              msg: `${owner} 的 feature 值非法（必须是字符串/数字，或它们的数组）`,
              itemIndex, owner, valueIndex: bad.index, value: bad.value ?? null,
            });
          }
          const partsRes = parseObsList(item.part, 'part');
          for (const bad of partsRes.errors) {
            itemValid = false;
            errors.push({
              code: 'obs-part-invalid',
              msg: `${owner} 的 part 值非法（必须是零件号字符串/数字，或它们的数组）`,
              itemIndex, owner, valueIndex: bad.index, value: bad.value ?? null,
            });
          }
          const colorsRes = parseObsList(item.color, 'color');
          for (const bad of colorsRes.errors) {
            itemValid = false;
            errors.push({
              code: 'obs-color-invalid',
              msg: `${owner} 的 color 值非法（必须是颜色号/颜色名，或它们的数组）`,
              itemIndex, owner, valueIndex: bad.index, value: bad.value ?? null,
            });
          }
          const evidenceRes = parseObsEvidence(item.evidence);
          for (const bad of evidenceRes.errors) {
            itemValid = false;
            errors.push({
              code: 'obs-evidence-invalid',
              msg: `${owner} 的 evidence 值非法（必须是照片 id 字符串或 { photo } 引用，或它们的数组）`,
              itemIndex, owner, valueIndex: bad.index, value: bad.value ?? null,
            });
          }
          // item.count 有意不参与本审计：不根据 inventory 推断单张照片的数量或身份。
          if (!itemValid) continue;
          inventoryValid++;

          const claimedParts = partsRes.values;
          const claimedColors = colorsRes.values;
          const featureLabel = featureRes.values.length
            ? featureRes.values.join('/')
            : (claimedParts.length ? `零件 ${claimedParts.join('/')}` : '(未命名)');

          if (!photosetReadable) continue;
          for (const photoId of evidenceRes.values) {
            const meta = photoById.get(photoId);
            if (!meta) {
              inventoryUnknownRefs++;
              addWarning('obs-evidence-unknown', `${owner}（${featureLabel}）引用的照片 ${photoId} 不在照片清单 photos[].id 中`, {
                owner, itemIndex, feature: featureLabel, photoId,
              });
              continue;
            }
            if (!meta.local) continue;
            if (!modelReadable) continue;
            inventoryLocalRefs++;
            const linkedPartIds = photoToPartIds.get(photoId) || [];
            const compatibleLinked = linkedPartIds.filter((partId) => {
              const state = partStateById.get(partId);
              return state ? compatibilityOf(state, claimedParts, claimedColors) : false;
            });
            if (compatibleLinked.length > 0) continue;

            inventoryLocalUnlinked++;
            const globalCompatible = partStates
              .filter((state) => compatibilityOf(state, claimedParts, claimedColors))
              .map((state) => state.id);
            addWarning('obs-local-photo-unlinked',
              `${owner}（${featureLabel}）引用的局部照片 ${photoId} 没有任何显式链接且兼容的模型零件`
              + `（声明零件 ${claimedParts.length ? claimedParts.join('/') : '不限'} × 颜色 ${claimedColors.length ? claimedColors.join('/') : '不限'}；`
              + `该照片显式链接的零件：${linkedPartIds.length ? linkedPartIds.join('、') : '无'}；`
              + `模型全局同类零件 ${globalCompatible.length} 个${globalCompatible.length ? `：${globalCompatible.join('、')}` : ''}）`
              + '——这是「证据链接缺口」，仅凭该 inventory 条目与全局 BOM 不能认定照片里的零件，需补链接或人工复核原图',
              {
                owner, itemIndex, feature: featureLabel, photoId,
                claimedParts, claimedColors,
                linkedPartIds: [...linkedPartIds],
                globalCompatiblePartIds: globalCompatible,
              });
          }
        }
      }
    }
  }

  // ───────────────────────────── 6. 汇总（确定性顺序 + 复核优先级） ─────────────────────────────
  const review = warnings
    .map((warning, order) => ({ warning, order }))
    .sort((a, b) => (a.warning.priority - b.warning.priority) || (a.order - b.order))
    .map(({ warning }) => ({ ...warning }));

  const linkedParts = partStates.filter((state) => state.row.localPhotoIds.length > 0).length;
  const unlinkedPhotos = localPhotoRows.filter((row) => row.partIds.length === 0).length;
  const unlinkedParts = partStates.length - linkedParts;

  const stats = {
    parts: partStates.length,
    localPhotos: localPhotoRows.length,
    linkedParts,
    unlinkedPhotos,
    unlinkedParts,
    linkedPhotos: localPhotoRows.length - unlinkedPhotos,
    nonLocalPhotos: nonLocalPhotoCount,
    allPhotos: validPhotoCount,
    localLinks,
    status: { ...statusCounts },
    inventory: inventoryCount,
    inventoryValid,
    inventoryLocalRefs,
    inventoryLocalUnlinked,
    inventoryUnknownRefs,
    unknownModelRefs,
    errors: errors.length,
    warnings: warnings.length,
    reviewItems: review.length,
    reviewHigh: review.filter((warning) => warning.priority === 1).length,
    reviewMedium: review.filter((warning) => warning.priority === 2).length,
    reviewLow: review.filter((warning) => warning.priority === 3).length,
  };

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats,
    photos: localPhotoRows.map((row) => ({ id: row.id, kind: row.kind, partIds: [...row.partIds] })),
    parts: partStates.map((state) => ({
      id: state.row.id,
      part: state.row.part,
      color: state.row.color,
      status: state.row.status,
      localPhotoIds: [...state.row.localPhotoIds],
    })),
    review,
  };
}
