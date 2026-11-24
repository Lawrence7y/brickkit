/**
 * @fileoverview 照片机位清单与角度完整性校验（checkPhotos / PHOTO_SLOTS / validatePhotoSkips）。
 */

// ---------------------------------------------------------------- 照片完整性检查
const angDist = (a, b) => { const d = Math.abs((((a - b) % 360) + 360) % 360); return Math.min(d, 360 - d); };
export const PHOTO_SLOTS = [
  ...[0, 45, 90, 135, 180, 225, 270, 315].map((az) => ({ id: `orbit-${az}`, group: '基础外观 · 斜上方一圈', az, el: [15, 50], hint: `方位 ${az}°、俯角约 30°` })),
  ...[0, 90, 180, 270].map((az) => ({ id: `flat-${az}`, group: '基础外观 · 平视', az, el: [-10, 15], hint: `方位 ${az}°、相机与模型同高` })),
  { id: 'top', group: '基础外观 · 顶视', el: [70, 90], hint: '正上方往下拍' },
  { id: 'bottom', group: '基础外观 · 底视', kind: 'bottom', hint: '翻过来拍底面；不能翻就在 skipped 里说明原因' },
];
/** 允许用 `skipped` 代替实拍的机位白名单（见 docs/拍摄规范.md §5）。
 *  规范只允许「底视实在拍不了」写 skipped；其余机位必须实拍，不得用 skipped 抬成 complete。 */
export const SKIPPABLE_SLOTS = Object.freeze(['bottom']);

/**
 * 校验 skipped 条目：返回 `{usable: Map<slot, reason>, invalid: [{slot, reason, why}]}`。
 *
 * 为什么收紧（P0-1）：旧实现把任何 `skipped` 槽位直接算作已覆盖，只要把缺的机位都写进
 * `skipped`，`check-photos.complete` 就变 true —— 1 张照片的会话、甚至 GT4 都能被抬成
 * 「正式交付」。现在只有白名单槽位（`bottom`）且 `reason` 非空才算覆盖，其余记进 `invalid`
 * 并让 `complete=false`。
 */
export function validatePhotoSkips(set) {
  const usable = new Map();
  const invalid = [];
  const raw = Array.isArray(set && set.skipped) ? set.skipped : [];
  for (const s of raw) {
    const slot = typeof s?.slot === 'string' ? s.slot.trim() : '';
    const reason = typeof s?.reason === 'string' ? s.reason.trim() : '';
    if (!slot) { invalid.push({ slot: slot || null, reason: reason || null, why: 'slot 缺失' }); continue; }
    if (!SKIPPABLE_SLOTS.includes(slot)) {
      invalid.push({ slot, reason: reason || null, why: `槽位 ${slot} 不在允许 skip 的白名单（${SKIPPABLE_SLOTS.join('/')}）` });
      continue;
    }
    if (!reason) { invalid.push({ slot, reason: null, why: `槽位 ${slot} 写了 skipped 但没有说明原因（reason 不能为空）` }); continue; }
    usable.set(slot, reason);
  }
  return { usable, invalid };
}

export function checkPhotos(set, model) {
  const photos = (set && set.photos) || [], missing = [], warnings = [], have = [];
  const { usable: skipped, invalid: invalidSkips } = validatePhotoSkips(set);
  for (const bad of invalidSkips) {
    warnings.push({ code: 'skip-invalid', msg: `skipped 条目不可用（${bad.slot ?? '无槽位'}）：${bad.why}` });
    // 不可用的 skip 视同该机位未覆盖：把对应标准槽位补回 missing（若存在）。
    const slotDef = PHOTO_SLOTS.find((x) => x.id === bad.slot);
    if (slotDef && !missing.some((m) => m.slot === slotDef.id)) {
      missing.push({ slot: slotDef.id, group: slotDef.group, hint: slotDef.hint });
    }
  }
  const ext = photos.filter((p) => (p.kind === 'exterior' || p.kind === 'bottom' || p.kind === 'top') && (!p.state || p.state === 'closed'));
  for (const slot of PHOTO_SLOTS) {
    const hit = slot.kind === 'bottom'
      ? ext.find((p) => p.kind === 'bottom' || (p.elevation ?? 0) <= -60)
      : slot.id === 'top'
        ? ext.find((p) => p.kind === 'top' || (p.kind === 'exterior' && typeof p.elevation === 'number' && p.elevation >= slot.el[0] && p.elevation <= slot.el[1]))
        : ext.find((p) => (p.kind === 'exterior' || p.kind === 'top') && typeof p.elevation === 'number' && p.elevation >= slot.el[0] && p.elevation <= slot.el[1] && (slot.az === undefined || angDist(p.azimuth ?? 999, slot.az) <= 20));
    if (hit) have.push({ slot: slot.id, photo: hit.id });
    else if (skipped.has(slot.id)) have.push({ slot: slot.id, skipped: skipped.get(slot.id) });
    else missing.push({ slot: slot.id, group: slot.group, hint: slot.hint });
  }
  const mechs = new Map();
  for (const m of (set && set.mechanisms) || []) mechs.set(m.id, m);
  for (const m of (model && model.mechanisms) || []) if (!mechs.has(m.id)) mechs.set(m.id, m);
  for (const m of mechs.values()) {
    const mp = photos.filter((p) => p.mechanism === m.id);
    const open = mp.filter((p) => p.state === 'open');
    const az = new Set(open.map((p) => Math.round((p.azimuth ?? -1) / 45)));
    const label = m.label || m.id;
    if (open.length < 2 || az.size < 2) missing.push({ slot: `mech-${m.id}-open`, group: `可开合 · ${label}`, hint: '完全打开状态，至少 2 个不同角度' });
    if (!mp.some((p) => p.kind === 'interior')) missing.push({ slot: `mech-${m.id}-interior`, group: `可开合 · ${label}`, hint: '打开后露出的内部，至少 1 张' });
    if (m.type === 'removable' && mp.filter((p) => p.kind === 'module').length < 2) missing.push({ slot: `mech-${m.id}-module`, group: `可开合 · ${label}`, hint: '取下的部件单独拍顶面和底面各 1 张' });
    if (m.type === 'hinge' || m.type === 'slide') if (!mp.some((p) => p.state === 'half')) warnings.push({ code: 'mech-half', msg: `${label}：建议补一张半开状态，方便判断转轴/滑轨位置` });
  }
  const ids = new Set();
  for (const p of photos) {
    if (!p.id) warnings.push({ code: 'photo-id', msg: `有照片缺少 id（${p.file || '未知文件'}）` });
    else if (ids.has(p.id)) warnings.push({ code: 'photo-dup', msg: `照片 id 重复：${p.id}` }); else ids.add(p.id);
    if (p.width && p.height && Math.max(p.width, p.height) < 3000) warnings.push({ code: 'resolution', msg: `${p.id}：长边 ${Math.max(p.width, p.height)}px，低于 3000px` });
  }
  if (!photos.some((p) => p.kind === 'detail')) warnings.push({ code: 'detail', msg: '没有细节特写；小零件、侧面拼装处建议补拍' });
  if (!(set && set.capture && set.capture.reference)) warnings.push({ code: 'reference', msg: 'capture.reference 未填写：建议垫 8mm 方格纸或乐高底板作为尺寸参照' });
  // 审计回归（docs/审计-5c1c2b9.md P1）：cli check-photos 打了 _missingFile 标记的照片说明文件不存在，
  // 机位覆盖再全也不能算 complete；同一张 file 被标成两个方位角差 >100° 的机位视为照片冲突。
  const missingFiles = photos.filter((p) => p._missingFile).map((p) => p.id);
  const byFile = new Map();
  for (const p of photos) if (p.file) { if (!byFile.has(p.file)) byFile.set(p.file, []); byFile.get(p.file).push(p); }
  for (const [file, group] of byFile) for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
    const a = group[i], b = group[j];
    if (typeof a.azimuth !== 'number' || typeof b.azimuth !== 'number') continue;
    const d = angDist(a.azimuth, b.azimuth);
    if (d > 100) warnings.push({ code: 'photo-conflict', msg: `${a.id} 与 ${b.id} 使用同一文件 ${file}，但方位角 ${a.azimuth}° 与 ${b.azimuth}° 相差 ${d}°，疑似同一张照片被标成两个机位` });
  }
  return { complete: missing.length === 0 && missingFiles.length === 0, total: photos.length, have, missing, warnings, missingFiles };
}
