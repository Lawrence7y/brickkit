/**
 * Phase 32：`src/core/local-evidence.js` 的纯函数单测。
 *
 * 覆盖：局部 kind 判定（只认 detail/module/interior）、evidence 按照片 id 索引与去重、
 * 缺失/非法/重复 id/未知引用报 error、无局部引用/未链接局部照片/未确认状态作为复核项、
 * observations.inventory 引用的局部照片没有显式链接兼容零件时告警（即使全局 BOM 有同类零件）、
 * 标量或数组字段、畸形输入不抛异常、输入不变、确定性顺序与复核优先级。
 *
 * 本测试不读 out/ 下任何产物，也不读任何图片：本模块只做元数据链接对账，不做像素/图像核验。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  auditLocalEvidence,
  isLocalPhotoKind,
  LOCAL_PHOTO_KINDS,
  REVIEW_PRIORITIES,
  PHOTO_SET_FORMAT,
  OBSERVATIONS_FORMAT,
} from '../src/core/local-evidence.js';

// ───────────────────────── 合成输入助手（不依赖真实模型/目录/图片）

const clone = (value) => JSON.parse(JSON.stringify(value));

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

const photo = (id, kind) => ({ id, file: `${id}.jpg`, kind });
const makePhotos = (photos) => ({ format: PHOTO_SET_FORMAT, version: '0.2', photos });
const makeModel = (parts) => ({ format: 'brickbuild', version: '0.2', meta: { name: '合成局部证据模型' }, parts });
const part = (id, partId, color, status, evidence) => ({
  id,
  part: partId,
  color,
  ...(status !== undefined ? { status } : {}),
  ...(evidence !== undefined ? { evidence } : {}),
});
const codes = (issues) => issues.map((issue) => issue.code);
const byCode = (issues, code) => issues.filter((issue) => issue.code === code);
const cloneInputs = (model, photoSet, observations) => clone({ model, photoSet, observations });

// ───────────────────────── 1. 正例：分类、行结构、统计

test('正例：detail/module/interior 为局部照片，照片行/零件行/stats 精确且零 warning', () => {
  assert.deepEqual([...LOCAL_PHOTO_KINDS], ['detail', 'module', 'interior']);
  assert.equal(isLocalPhotoKind('detail'), true);
  assert.equal(isLocalPhotoKind('module'), true);
  assert.equal(isLocalPhotoKind('interior'), true);

  const photoSet = makePhotos([
    photo('L1', 'detail'),
    photo('L2', 'module'),
    photo('L3', 'interior'),
    photo('E1', 'exterior'),
    photo('L4', 'layer'),
  ]);
  const model = makeModel([
    part('b1', '3001', 4, 'confirmed', ['L1']),
    // 同一张 L1 在字符串与 { photo } 引用对象里重复出现，以及同数组重复：必须去重
    part('b2', '3002', 5, 'confirmed', ['L2', 'L1', { photo: 'L1' }]),
    part('b3', '3020', 4, 'confirmed', [{ photo: 'L3' }]),
  ]);

  const result = auditLocalEvidence(model, photoSet);

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.review, []);

  // 照片行：只有局部照片（E1/L4 被排除），partIds 按模型零件输入序且去重
  assert.deepEqual(result.photos, [
    { id: 'L1', kind: 'detail', partIds: ['b1', 'b2'] },
    { id: 'L2', kind: 'module', partIds: ['b2'] },
    { id: 'L3', kind: 'interior', partIds: ['b3'] },
  ]);

  // 零件行：localPhotoIds 按 evidence 出现顺序、去重，只含局部照片
  assert.deepEqual(result.parts, [
    { id: 'b1', part: '3001', color: 4, status: 'confirmed', localPhotoIds: ['L1'] },
    { id: 'b2', part: '3002', color: 5, status: 'confirmed', localPhotoIds: ['L2', 'L1'] },
    { id: 'b3', part: '3020', color: 4, status: 'confirmed', localPhotoIds: ['L3'] },
  ]);

  assert.equal(result.stats.parts, 3);
  assert.equal(result.stats.localPhotos, 3);
  assert.equal(result.stats.linkedParts, 3);
  assert.equal(result.stats.unlinkedPhotos, 0);
  assert.equal(result.stats.unlinkedParts, 0);
  assert.equal(result.stats.linkedPhotos, 3);
  assert.equal(result.stats.localLinks, 4);
  assert.equal(result.stats.nonLocalPhotos, 2);
  assert.equal(result.stats.allPhotos, 5);
  assert.deepEqual(result.stats.status, { confirmed: 3, inferred: 0, uncertain: 0, missing: 0, invalid: 0 });
  assert.equal(result.stats.errors, 0);
  assert.equal(result.stats.warnings, 0);
  assert.equal(result.stats.reviewItems, 0);
});

// ───────────────────────── 2. kind 边界：其余一律非局部

test('只有 detail/module/interior 算局部；其余 known/未知/大小写变体都非局部，不报错', () => {
  const nonLocalKinds = [
    'exterior', 'bottom', 'top', 'mechanism', 'layer', 'manual', 'exploded',
    'panorama', 'Detail',
  ];
  for (const kind of nonLocalKinds) assert.equal(isLocalPhotoKind(kind), false, kind);

  const photoSet = makePhotos([
    ...nonLocalKinds.map((kind, index) => photo(`N${index}`, kind)),
    photo('D1', 'detail'),
    photo('M1', 'module'),
    photo('I1', 'interior'),
  ]);
  const model = makeModel([
    part('p1', '3001', 4, 'confirmed', ['D1', 'M1', 'I1', 'N0', 'N1']),
  ]);

  const result = auditLocalEvidence(model, photoSet);

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.photos.map((row) => row.id), ['D1', 'M1', 'I1']);
  assert.deepEqual(result.photos.map((row) => row.kind), ['detail', 'module', 'interior']);
  assert.deepEqual(result.parts[0].localPhotoIds, ['D1', 'M1', 'I1']);
  assert.equal(result.stats.localPhotos, 3);
  assert.equal(result.stats.nonLocalPhotos, nonLocalKinds.length);
  assert.equal(result.stats.allPhotos, nonLocalKinds.length + 3);
  assert.equal(result.stats.unlinkedPhotos, 0);
});

// ───────────────────────── 3. evidence 去重（索引按照片 id）

test('evidence 按照片 id 去重：同一照片重复引用只建立一次链接', () => {
  const photoSet = makePhotos([photo('L1', 'detail'), photo('L2', 'module')]);
  const model = makeModel([
    part('a', '3001', 4, 'confirmed', ['L1', 'L1', { photo: 'L1' }, { photoId: 'L1' }, 'L2']),
    part('b', '3002', 5, 'confirmed', ['L1']),
  ]);

  const result = auditLocalEvidence(model, photoSet);

  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.parts[0].localPhotoIds, ['L1', 'L2']);
  assert.deepEqual(result.photos, [
    { id: 'L1', kind: 'detail', partIds: ['a', 'b'] },
    { id: 'L2', kind: 'module', partIds: ['a'] },
  ]);
  assert.equal(result.stats.localLinks, 3); // a-L1, a-L2, b-L1
});

// ───────────────────────── 4. 重复 id

test('重复照片 id 与重复零件 id 报 error，保留首个、不重复建链接', () => {
  const photoSet = makePhotos([
    photo('L1', 'detail'),
    photo('L1', 'module'), // 重复照片 id
    photo('L2', 'interior'),
  ]);
  const model = makeModel([
    part('p', '3001', 4, 'confirmed', ['L1']),
    part('p', '3002', 5, 'confirmed', ['L2']), // 重复零件 id，其 evidence 不应被索引
  ]);

  const result = auditLocalEvidence(model, photoSet);

  assert.equal(result.ok, false);
  const partDup = byCode(result.errors, 'part-id-duplicate');
  assert.equal(partDup.length, 1);
  assert.equal(partDup[0].id, 'p');
  assert.equal(partDup[0].index, 1);
  assert.equal(partDup[0].firstIndex, 0);
  const photoDup = byCode(result.errors, 'photo-id-duplicate');
  assert.equal(photoDup.length, 1);
  assert.equal(photoDup[0].id, 'L1');
  assert.equal(photoDup[0].index, 1);
  assert.equal(photoDup[0].firstIndex, 0);
  assert.equal(result.errors.length, 2);

  // 首个照片条目（detail）保留；重复照片条目被跳过；L2 有效但未链接
  assert.deepEqual(result.photos, [
    { id: 'L1', kind: 'detail', partIds: ['p'] },
    { id: 'L2', kind: 'interior', partIds: [] },
  ]);
  // 首个零件条目保留；重复零件条目的 L2 引用不生效 → L2 是未链接局部照片
  assert.deepEqual(result.parts, [
    { id: 'p', part: '3001', color: 4, status: 'confirmed', localPhotoIds: ['L1'] },
  ]);
  assert.equal(result.stats.parts, 1);
  assert.equal(result.stats.localPhotos, 2); // L1(detail) + L2(interior)，重复的 L1(module) 被跳过
  assert.equal(result.stats.localLinks, 1);
  assert.equal(result.stats.unlinkedPhotos, 1); // L2
  assert.deepEqual(codes(result.warnings), ['local-photo-unlinked']);
  assert.equal(result.warnings[0].photoId, 'L2');
});

// ───────────────────────── 5. 模型 evidence 非法/未知引用

test('模型 evidence 未知引用、非法条目、非数组分别报 error，同时保留有效引用，不抛异常', () => {
  const photoSet = makePhotos([photo('L1', 'detail'), photo('E1', 'exterior')]);
  const model = makeModel([
    part('p1', '3001', 4, 'confirmed', ['ghost']),
    part('p2', '3002', 5, 'confirmed', [42, { foo: 'bar' }, 'L1', { photo: 'L1' }]),
    part('p3', '3003', 6, 'confirmed', 'L1'), // 非数组
    part('p4', '3004', 7, 'confirmed', []),
    part('p5', '3005', 8, 'confirmed', ['E1']),
  ]);

  const result = auditLocalEvidence(model, photoSet);

  assert.equal(result.ok, false);
  const unknown = byCode(result.errors, 'part-evidence-unknown');
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0].partId, 'p1');
  assert.equal(unknown[0].photoId, 'ghost');

  const invalid = byCode(result.errors, 'part-evidence-invalid');
  // p2: 42 与 {foo} 两条；p3: evidence 不是数组一条
  assert.equal(invalid.length, 3);
  assert.deepEqual(invalid.map((issue) => issue.partId), ['p2', 'p2', 'p3']);
  assert.equal(result.errors.length, 4);
  assert.equal(result.stats.unknownModelRefs, 1);

  const row = (id) => result.parts.find((entry) => entry.id === id);
  assert.deepEqual(row('p1').localPhotoIds, []);
  assert.deepEqual(row('p2').localPhotoIds, ['L1']); // 有效引用仍保留
  assert.deepEqual(row('p3').localPhotoIds, []);
  assert.deepEqual(row('p4').localPhotoIds, []);
  assert.deepEqual(row('p5').localPhotoIds, []);

  const noLocal = byCode(result.warnings, 'part-no-local-evidence');
  assert.equal(noLocal.length, 4);
  const reasonOf = (id) => noLocal.find((warning) => warning.partId === id)?.reason;
  assert.equal(reasonOf('p1'), 'no-local-unknown-or-unresolved');
  assert.equal(reasonOf('p3'), 'no-evidence');
  assert.equal(reasonOf('p4'), 'no-evidence');
  assert.equal(reasonOf('p5'), 'non-local-only');
  assert.deepEqual(noLocal.find((warning) => warning.partId === 'p5').nonLocalPhotoIds, ['E1']);
  assert.equal(result.warnings.some((warning) => warning.code === 'local-photo-unlinked'), false);
});

// ───────────────────────── 6. status：缺省不默认 confirmed；inferred/uncertain/missing 复核项

test('status 缺省不默认 confirmed；inferred/uncertain/missing 进复核且 review 按 priority 排序', () => {
  const photoSet = makePhotos([photo('L1', 'detail')]);
  const model = makeModel([
    part('c1', '3001', 4, 'confirmed', ['L1']),
    part('i1', '3001', 4, 'inferred', ['L1']),
    part('u1', '3001', 4, 'uncertain', ['L1']),
    part('m1', '3001', 4, undefined, ['L1']), // 无 status 字段
    part('e1', '3001', 4, '', ['L1']),        // 空串同样视为 missing，不是 confirmed
  ]);

  const result = auditLocalEvidence(model, photoSet);

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  const statusWarnings = result.warnings.filter((warning) => warning.code.startsWith('part-status-'));
  assert.deepEqual(statusWarnings.map((warning) => warning.code), [
    'part-status-inferred', 'part-status-uncertain', 'part-status-missing', 'part-status-missing',
  ]);
  assert.deepEqual(statusWarnings.map((warning) => warning.partId), ['i1', 'u1', 'm1', 'e1']);
  assert.equal(result.warnings.every((warning) => typeof warning.priority === 'number'), true);

  const row = (id) => result.parts.find((entry) => entry.id === id);
  assert.equal(row('c1').status, 'confirmed');
  assert.equal(row('i1').status, 'inferred');
  assert.equal(row('u1').status, 'uncertain');
  assert.equal(row('m1').status, null); // 没有默认 confirmed
  assert.equal(row('e1').status, null);
  assert.notEqual(row('m1').status, 'confirmed');

  assert.deepEqual(result.stats.status, { confirmed: 1, inferred: 1, uncertain: 1, missing: 2, invalid: 0 });

  // 复核排序：priority 1（uncertain）先于 priority 2；同优先级保持 warnings 生成顺序
  assert.deepEqual(result.review.map((warning) => warning.code), [
    'part-status-uncertain', 'part-status-inferred', 'part-status-missing', 'part-status-missing',
  ]);
  assert.deepEqual(result.review.map((warning) => warning.priority), [1, 2, 2, 2]);
  assert.equal(result.stats.reviewHigh, 1);
  assert.equal(result.stats.reviewMedium, 3);
  assert.equal(result.stats.reviewLow, 0);
  assert.equal(result.stats.reviewItems, 4);
  // review 是副本，不与 warnings 共享对象身份
  assert.notEqual(result.review[0], result.warnings[1]);
  assert.deepEqual(result.review[0], result.warnings[1]);
});

// ───────────────────────── 7. 无局部引用 vs 未链接局部照片

test('区分「零件无局部引用」与「局部照片未被链接」，原因与统计分别正确', () => {
  const photoSet = makePhotos([
    photo('L1', 'detail'),
    photo('L2', 'module'),
    photo('L3', 'interior'),
    photo('E1', 'exterior'),
  ]);
  const model = makeModel([
    part('a', '3001', 4, 'confirmed', ['L1']),
    part('b', '3002', 5, 'confirmed', ['E1']), // 只有非局部照片
    part('c', '3003', 6, 'confirmed', []),      // 明示空 evidence
    part('d', '3004', 7, 'confirmed'),          // 没有 evidence 字段
  ]);

  const result = auditLocalEvidence(model, photoSet);

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.parts.map((entry) => entry.localPhotoIds), [['L1'], [], [], []]);
  assert.deepEqual(result.photos, [
    { id: 'L1', kind: 'detail', partIds: ['a'] },
    { id: 'L2', kind: 'module', partIds: [] },
    { id: 'L3', kind: 'interior', partIds: [] },
  ]);

  const noLocal = byCode(result.warnings, 'part-no-local-evidence');
  assert.equal(noLocal.length, 3);
  assert.deepEqual(noLocal.map((warning) => warning.partId), ['b', 'c', 'd']);
  assert.equal(noLocal.find((warning) => warning.partId === 'b').reason, 'non-local-only');
  assert.equal(noLocal.find((warning) => warning.partId === 'c').reason, 'no-evidence');
  assert.equal(noLocal.find((warning) => warning.partId === 'd').reason, 'no-evidence');
  assert.equal(noLocal.every((warning) => warning.priority === 3), true);

  const unlinked = byCode(result.warnings, 'local-photo-unlinked');
  assert.equal(unlinked.length, 2);
  assert.deepEqual(unlinked.map((warning) => warning.photoId), ['L2', 'L3']);
  assert.equal(unlinked.every((warning) => warning.priority === 2), true);

  // 全部 warning 都有 code/msg/priority，且 review 按优先级排序（局部照片缺口先于无局部引用）
  for (const warning of result.warnings) {
    assert.equal(typeof warning.code, 'string');
    assert.equal(typeof warning.msg, 'string');
    assert.equal(typeof warning.priority, 'number');
    assert.ok(warning.priority >= 1 && warning.priority <= 3);
  }
  assert.deepEqual(result.review.map((warning) => warning.priority), [2, 2, 3, 3, 3]);

  assert.equal(result.stats.parts, 4);
  assert.equal(result.stats.localPhotos, 3);
  assert.equal(result.stats.linkedParts, 1);
  assert.equal(result.stats.unlinkedParts, 3);
  assert.equal(result.stats.unlinkedPhotos, 2);
  assert.equal(result.stats.linkedPhotos, 1);
  assert.equal(result.stats.localLinks, 1);
  assert.equal(result.stats.reviewItems, 5);
});

// ───────────────────────── 8. observations：标量/数组字段正例

test('inventory 字段可为标量或数组：兼容链接命中时不误报', () => {
  const photoSet = makePhotos([photo('L1', 'detail'), photo('L2', 'module'), photo('E1', 'exterior')]);
  const model = makeModel([
    part('m1', '3001', 4, 'confirmed', ['L1']),
    part('m2', '3002', 5, 'confirmed', ['L2']),
  ]);
  const observations = {
    format: OBSERVATIONS_FORMAT,
    version: '0.1',
    inventory: [
      // 全标量
      { feature: '红砖', part: '3001', color: 4, evidence: 'L1' },
      // 全数组，候选含不匹配项，但有一项与显式链接零件兼容
      { feature: ['翼', '板'], part: ['9999', '3002'], color: [5, 7], evidence: ['L2'] },
      // 混合
      { feature: '板', part: ['3002'], color: 5, evidence: 'L2' },
      { feature: '板2', part: '3002', color: [7, 5], evidence: ['L2'] },
      // 引用非局部照片：不参与局部照片链接判定，不误报
      { feature: '红砖', part: '3001', color: 4, evidence: 'E1' },
      // 多张局部照片，两张都各自有兼容的显式链接零件
      { feature: '合', part: ['3001', '3002'], color: [4, 5], evidence: ['L1', 'L2'] },
      // evidence 引用对象
      { feature: '对象引用', part: '3001', color: 4, evidence: { photo: 'L1' } },
    ],
  };

  const result = auditLocalEvidence(model, photoSet, observations);

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.review, []);
  assert.equal(result.stats.inventory, 7);
  assert.equal(result.stats.inventoryValid, 7);
  assert.equal(result.stats.inventoryLocalRefs, 7);
  assert.equal(result.stats.inventoryLocalUnlinked, 0);
  assert.equal(result.stats.inventoryUnknownRefs, 0);
});

// ───────────────────────── 9. inventory：局部照片无显式链接兼容零件（即使全局 BOM 匹配）

test('inventory 引用局部照片但无显式链接兼容零件：即使全局 BOM 有同类也告警；补上显式兼容链接后消失', () => {
  // 两张局部照片：L2 被两个同 BOM 的「无关」零件链接，L1 没有被任何零件链接。
  // 全局 BOM 里确实存在 3001/4，但 inventory 引用的是 L1 → 必须报 obs-local-photo-unlinked。
  const photoSet = makePhotos([photo('L1', 'detail'), photo('L2', 'module')]);
  const model = makeModel([
    part('m1', '3001', 4, 'confirmed', ['L2']),
    part('m2', '3001', 4, 'confirmed', ['L2']),
  ]);
  const claim = { feature: '红砖', part: '3001', color: 4, evidence: 'L1', count: [2, 2] };

  const flagged = auditLocalEvidence(model, photoSet, { inventory: [claim] });

  assert.equal(flagged.ok, true); // 只有 warning，不误升为 error
  assert.deepEqual(flagged.errors, []);
  const obsWarnings = byCode(flagged.warnings, 'obs-local-photo-unlinked');
  assert.equal(obsWarnings.length, 1);
  const warning = obsWarnings[0];
  assert.equal(warning.priority, 1);
  assert.equal(warning.owner, 'inventory[0]');
  assert.equal(warning.feature, '红砖');
  assert.equal(warning.photoId, 'L1');
  assert.deepEqual(warning.claimedParts, ['3001']);
  assert.deepEqual(warning.claimedColors, ['4']);
  assert.deepEqual(warning.linkedPartIds, []);
  assert.deepEqual(warning.globalCompatiblePartIds, ['m1', 'm2']); // 全局 BOM 匹配，但都未显式链接 L1
  assert.ok(warning.msg.includes('L1'));
  assert.equal(flagged.stats.inventoryValid, 1);
  assert.equal(flagged.stats.inventoryLocalRefs, 1);
  assert.equal(flagged.stats.inventoryLocalUnlinked, 1);

  // 该局部照片本身未链接的 warning 也在；review 里 priority 1 的 inventory 矛盾排第一
  assert.deepEqual(codes(flagged.warnings), ['local-photo-unlinked', 'obs-local-photo-unlinked']);
  assert.equal(flagged.review[0].code, 'obs-local-photo-unlinked');
  assert.equal(flagged.review[0].priority, 1);

  // 正对照：增加一个显式链接到 L1 且兼容的模型零件后，告警消失（全局仍匹配）
  const fixedModel = makeModel([
    ...model.parts,
    part('m3', '3001', 4, 'confirmed', ['L1']),
  ]);
  const clean = auditLocalEvidence(fixedModel, photoSet, { inventory: [claim] });

  assert.equal(clean.ok, true);
  assert.deepEqual(clean.errors, []);
  assert.equal(byCode(clean.warnings, 'obs-local-photo-unlinked').length, 0);
  assert.equal(clean.stats.inventoryLocalUnlinked, 0);
  assert.deepEqual(clean.photos.find((row) => row.id === 'L1').partIds, ['m3']);
});

// ───────────────────────── 10. inventory 兼容性边界 / 不推单图数量

test('inventory 兼容性：颜色/零件候选、通配、多张引用逐张判定、非局部忽略；count 不参与推断', () => {
  const photoSet = makePhotos([
    photo('L1', 'detail'),
    photo('L2', 'module'),
    photo('E1', 'exterior'),
  ]);
  const model = makeModel([
    part('a', '3001', 4, 'confirmed', ['L1']),
    part('b', '3002', 5, 'confirmed', ['L1']),
    part('c', '3003', 6, 'confirmed', ['L2']),
  ]);
  const observations = {
    inventory: [
      // 零件对得上 a，但颜色 7 不匹配任何 L1 链接零件 → 告警
      { feature: '错色', part: '3001', color: 7, evidence: 'L1', count: [4, 4] },
      // 精确匹配 b；count 故意写夸张值，审计不得据此推断或报数量问题
      { feature: '板', part: '3002', color: 5, evidence: 'L1', count: [99, 99] },
      // 候选 3002/5 全局存在（b），但 L2 上只链接了 c(3003/6) → 逐张告警
      { feature: '错图', part: ['3002'], color: [5], evidence: 'L2' },
      // part/color 全缺省 → 通配；L2 上有显式链接零件 c → 不告警
      { feature: '通配', evidence: 'L2' },
      // 模型完全没有 9999，L2 上也没有兼容链接 → 告警
      { feature: '不存在', part: '9999', color: 5, evidence: 'L2' },
      // 同时引用 L1 与 L2：L1 有 a 兼容不告警，L2 无 3001/4 链接 → 对 L2 告警一次
      { feature: '逐张', part: '3001', color: 4, evidence: ['L1', 'L2'] },
      // 引用非局部照片 → 忽略，不告警也不计入 inventoryLocalRefs
      { feature: '非局部', part: '9999', color: 5, evidence: 'E1' },
      // 只有颜色约束（无 part）；L1 上 b 颜色 5 兼容 → 不告警
      { feature: '只颜色', color: 5, evidence: 'L1' },
      // 重复 evidence id 只检查一次
      { feature: '重复引用', part: '9999', color: 5, evidence: ['L2', 'L2'] },
    ],
  };

  const result = auditLocalEvidence(model, photoSet, observations);

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  const obsWarnings = byCode(result.warnings, 'obs-local-photo-unlinked');
  // 告警来自：错色(L1) / 错图(L2) / 不存在(L2) / 逐张(L2) / 重复引用(L2) = 5 条
  assert.equal(obsWarnings.length, 5);
  assert.deepEqual(obsWarnings.map((warning) => `${warning.feature}:${warning.photoId}`), [
    '错色:L1', '错图:L2', '不存在:L2', '逐张:L2', '重复引用:L2',
  ]);
  assert.deepEqual(obsWarnings.find((warning) => warning.feature === '逐张').claimedParts, ['3001']);
  assert.deepEqual(obsWarnings.find((warning) => warning.feature === '逐张').linkedPartIds, ['c']);
  assert.deepEqual(obsWarnings.find((warning) => warning.feature === '逐张').globalCompatiblePartIds, ['a']);
  assert.deepEqual(obsWarnings.find((warning) => warning.feature === '只颜色') || null, null);
  assert.equal(obsWarnings.every((warning) => warning.priority === 1), true);

  // 统计：localRefs 计数：错色1 + 板1 + 错图1 + 通配1 + 不存在1 + 逐张2 + 非局部0 + 只颜色1 + 重复引用1 = 9
  assert.equal(result.stats.inventory, 9);
  assert.equal(result.stats.inventoryValid, 9);
  assert.equal(result.stats.inventoryLocalRefs, 9);
  assert.equal(result.stats.inventoryLocalUnlinked, 5);
  assert.equal(result.stats.inventoryUnknownRefs, 0);

  // count 被有意忽略：没有任何数量类告警 code，且照片行只有 id/kind/partIds（无数量/身份推断字段）
  assert.equal(result.warnings.some((warning) => /count/i.test(warning.code)), false);
  assert.deepEqual(result.photos.map((row) => Object.keys(row).sort()), [
    ['id', 'kind', 'partIds'], ['id', 'kind', 'partIds'],
  ]);
  assert.equal(result.photos.length, 2);
});

// ───────────────────────── 11. inventory 引用未知照片

test('inventory 引用未知照片是 warning（incomplete link），不是 error；已知局部照片仍正常判定', () => {
  const photoSet = makePhotos([photo('L1', 'detail')]);
  const model = makeModel([part('a', '3001', 4, 'confirmed', ['L1'])]);
  const observations = {
    inventory: [
      { feature: '含未知', part: '3001', color: 4, evidence: ['ghost', 'L1'] },
      { feature: '仅未知', part: '3001', color: 4, evidence: 'ghost2', count: [1, 1] },
    ],
  };

  const result = auditLocalEvidence(model, photoSet, observations);

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  const unknown = byCode(result.warnings, 'obs-evidence-unknown');
  assert.equal(unknown.length, 2);
  assert.deepEqual(unknown.map((warning) => warning.photoId), ['ghost', 'ghost2']);
  assert.deepEqual(unknown.map((warning) => warning.owner), ['inventory[0]', 'inventory[1]']);
  assert.equal(unknown.every((warning) => warning.priority === 2), true);
  assert.equal(byCode(result.warnings, 'obs-local-photo-unlinked').length, 0);
  assert.equal(result.stats.inventoryUnknownRefs, 2);
  assert.equal(result.stats.inventoryLocalRefs, 1); // 仅 item0 引用的 L1
  assert.equal(result.stats.inventoryLocalUnlinked, 0);
  assert.equal(result.stats.inventoryValid, 2);
});

// ───────────────────────── 12. observations 畸形输入

test('observations 畸形输入报独立 error；合法空 observations 零 error', () => {
  const photoSet = makePhotos([photo('L1', 'detail')]);
  const model = makeModel([part('a', '3001', 4, 'confirmed', ['L1'])]);

  const badTop = auditLocalEvidence(model, photoSet, 'not-an-object');
  assert.equal(badTop.ok, false);
  assert.deepEqual(codes(badTop.errors), ['obs-invalid']);
  assert.equal(typeof badTop.errors[0].msg, 'string');

  const badFormat = auditLocalEvidence(model, photoSet, { format: 'brickbuild-wrong', inventory: [] });
  assert.equal(badFormat.ok, false);
  assert.deepEqual(codes(badFormat.errors), ['obs-format']);

  const badInventory = auditLocalEvidence(model, photoSet, { inventory: { feature: 'x' } });
  assert.equal(badInventory.ok, false);
  assert.deepEqual(codes(badInventory.errors), ['obs-inventory-invalid']);

  const badItems = auditLocalEvidence(model, photoSet, {
    inventory: [
      null,
      'item',
      { feature: { bad: true }, part: '3001', color: 4, evidence: 'L1' },
      { feature: '混合非法', part: [{}, '3001'], color: [true, 4], evidence: [42, 'L1'] },
    ],
  });
  assert.equal(badItems.ok, false);
  assert.deepEqual(badItems.errors.map((issue) => issue.code), [
    'obs-item-invalid',
    'obs-item-invalid',
    'obs-feature-invalid',
    'obs-part-invalid',
    'obs-color-invalid',
    'obs-evidence-invalid',
  ]);
  // 畸形条目不进入语义判定：不额外报 obs-local-photo-unlinked / obs-evidence-unknown
  assert.equal(badItems.stats.inventory, 4);
  assert.equal(badItems.stats.inventoryValid, 0);
  assert.equal(badItems.warnings.some((warning) => warning.code.startsWith('obs-')), false);

  // 合法空/缺省 observations 不报 error
  for (const observations of [undefined, null, {}, { inventory: [] }, { format: OBSERVATIONS_FORMAT, inventory: [] }]) {
    const result = auditLocalEvidence(model, photoSet, observations);
    assert.equal(result.ok, true);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.stats.inventory, 0);
    assert.equal(result.stats.inventoryValid, 0);
  }
});

// ───────────────────────── 13. model / photoSet 畸形输入

test('模型与照片集畸形输入：返回结构化 errors 而不抛异常', () => {
  // 模型缺失 / parts 不是数组
  for (const [model, label] of [[null, 'null'], [undefined, 'undefined'], ['x', 'string'], [{}, 'no-parts'], [{ parts: null }, 'parts-null']]) {
    const result = auditLocalEvidence(model, makePhotos([photo('L1', 'detail')]), null);
    assert.equal(result.ok, false, label);
    assert.equal(byCode(result.errors, 'model-invalid').length, 1, label);
    assert.equal(typeof result.errors[0].code, 'string');
    assert.equal(typeof result.errors[0].msg, 'string');
    assert.deepEqual(result.parts, []);
    assert.equal(result.stats.parts, 0);
    // 模型不可读时不产生误导性的局部链接复核项
    assert.equal(result.warnings.some((warning) => warning.code === 'part-no-local-evidence'), false);
    assert.equal(result.warnings.some((warning) => warning.code === 'local-photo-unlinked'), false);
  }

  // 照片集缺失 / photos 不是数组 / format 错误
  const model = makeModel([part('a', '3001', 4, 'confirmed', ['L1'])]);
  for (const [photoSet, label] of [[null, 'null'], [undefined, 'undefined'], ['x', 'string'], [{}, 'no-photos'], [{ photos: null }, 'photos-null']]) {
    const result = auditLocalEvidence(model, photoSet, null);
    assert.equal(result.ok, false, label);
    assert.equal(byCode(result.errors, 'photoset-invalid').length, 1, label);
    assert.deepEqual(result.parts[0].localPhotoIds, []);
    assert.equal(result.stats.localPhotos, 0);
    assert.equal(result.warnings.some((warning) => warning.code === 'part-no-local-evidence'), false);
  }
  const wrongFormat = auditLocalEvidence(model, { format: 'wrong', photos: [photo('L1', 'detail')] });
  assert.equal(wrongFormat.ok, false);
  assert.deepEqual(codes(wrongFormat.errors), ['photoset-format']);
  // format 错误但 photos 数组可读：仍建立链接，只是 ok=false
  assert.deepEqual(wrongFormat.parts[0].localPhotoIds, ['L1']);
  assert.equal(wrongFormat.stats.localLinks, 1);

  // 照片条目非法
  const badPhotos = auditLocalEvidence(model, makePhotos([
    null,
    42,
    { file: 'x.jpg' },
    { id: '', kind: 'detail' },
    { id: 'x', kind: 42 },
    photo('L1', 'detail'),
  ]));
  assert.equal(badPhotos.ok, false);
  assert.equal(byCode(badPhotos.errors, 'photo-invalid').length, 2);
  assert.equal(byCode(badPhotos.errors, 'photo-id-missing').length, 2);
  assert.equal(byCode(badPhotos.errors, 'photo-kind-invalid').length, 1);
  assert.deepEqual(badPhotos.photos, [{ id: 'L1', kind: 'detail', partIds: ['a'] }]);
  assert.equal(badPhotos.stats.localPhotos, 1);
});

test('模型零件字段畸形：逐项 error，行仍可追踪，非法 status 不会变成 confirmed', () => {
  const photoSet = makePhotos([photo('L1', 'detail')]);
  const model = makeModel([
    null,
    'x',
    { part: '3001', color: 4, evidence: ['L1'] },           // 缺 id
    { id: '', part: '3001', color: 4, evidence: ['L1'] },   // 空 id
    { id: 'p1', part: 3001, color: 4, evidence: ['L1'] },   // part 非字符串
    { id: 'p2', part: '3002', color: '4', evidence: ['L1'] }, // color 非数字
    { id: 'p3', part: '3003', color: 6, status: 'draft', evidence: ['L1'] }, // status 非法枚举
    { id: 'p4', part: '3004', color: 7, status: 'confirmed', evidence: ['L1'] },
  ]);

  const result = auditLocalEvidence(model, photoSet);

  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map((issue) => issue.code), [
    'part-invalid',
    'part-invalid',
    'part-id-missing',
    'part-id-missing',
    'part-number-invalid',
    'part-color-invalid',
    'part-status-invalid',
  ]);
  assert.equal(result.stats.parts, 4); // p1..p4 有合法 id，仍生成行
  const row = (id) => result.parts.find((entry) => entry.id === id);
  assert.equal(row('p1').part, null);
  assert.equal(row('p1').color, 4);
  assert.equal(row('p2').part, '3002');
  assert.equal(row('p2').color, null);
  assert.equal(row('p3').status, null);
  assert.equal(row('p3').status === 'confirmed', false);
  assert.equal(row('p3').localPhotoIds.includes('L1'), true);
  assert.equal(row('p4').status, 'confirmed');
  assert.deepEqual(result.stats.status, { confirmed: 1, inferred: 0, uncertain: 0, missing: 2, invalid: 1 });
  // 非法 status 只报 error；合法 status confirmed 的 p4 无 status warning；p1/p2 缺 status → missing warning
  assert.deepEqual(byCode(result.warnings, 'part-status-missing').map((warning) => warning.partId), ['p1', 'p2']);
});

// ───────────────────────── 14. 不可读输入下不误报语义结论

test('模型或照片集不可读时跳过依赖链接的语义判定；observations 结构错误仍报', () => {
  const observations = { inventory: [{ feature: '红砖', part: '3001', color: 4, evidence: ['L1', 'ghost'] }] };

  // 模型不可读：照片集可读 → 本地照片仍识别，但无法判定 inventory 局部链接；obs-local 不报
  const noModel = auditLocalEvidence(null, makePhotos([photo('L1', 'detail')]), observations);
  assert.equal(noModel.ok, false);
  assert.deepEqual(codes(noModel.errors), ['model-invalid']);
  assert.equal(noModel.stats.localPhotos, 1);
  assert.equal(noModel.stats.inventoryValid, 1);
  assert.equal(noModel.stats.inventoryLocalRefs, 0);
  assert.equal(noModel.warnings.some((warning) => warning.code === 'obs-local-photo-unlinked'), false);
  // 未知照片引用只依赖照片集，仍可报 warning
  assert.deepEqual(byCode(noModel.warnings, 'obs-evidence-unknown').map((warning) => warning.photoId), ['ghost']);

  // 照片集不可读：模型只报结构错误，不报未知证据/无局部引用/未链接照片
  const noPhotos = auditLocalEvidence(modelForNoPhotos(), null, observations);
  assert.equal(noPhotos.ok, false);
  assert.deepEqual(codes(noPhotos.errors), ['photoset-invalid']);
  assert.equal(byCode(noPhotos.warnings, 'obs-evidence-unknown').length, 0);
  assert.equal(byCode(noPhotos.warnings, 'obs-local-photo-unlinked').length, 0);
  assert.equal(byCode(noPhotos.warnings, 'part-no-local-evidence').length, 0);

  // 即使模型/照片集不可读，observations 自身畸形仍报
  const bothBad = auditLocalEvidence(null, null, []);
  assert.equal(bothBad.ok, false);
  assert.deepEqual(bothBad.errors.map((issue) => issue.code).sort(), ['model-invalid', 'obs-invalid', 'photoset-invalid']);
});

function modelForNoPhotos() {
  return makeModel([part('a', '3001', 4, 'confirmed', ['L1'])]);
}

// ───────────────────────── 15. 输入不变、确定性、顺序与可序列化

test('输入保持不变、结果确定、顺序按输入、JSON 可序列化、每个 issue 有 code/msg', () => {
  const photoSet = makePhotos([
    photo('L2', 'module'),
    photo('E1', 'exterior'),
    photo('L1', 'detail'),
  ]);
  const model = makeModel([
    part('p2', '3001', 4, 'confirmed', ['L2', 'L1']),
    part('p1', '3002', 5, 'inferred', ['L1']),
    part('p3', '3003', 6, undefined, []),
  ]);
  const observations = {
    format: OBSERVATIONS_FORMAT,
    inventory: [
      { feature: '来自照片2', part: '3001', color: 4, evidence: ['L2', 'L1'], count: [1, 1] },
      { feature: '未知', part: '3003', color: 6, evidence: ['ghost'] },
    ],
  };
  const snapshot = cloneInputs(model, photoSet, observations);
  deepFreeze(model);
  deepFreeze(photoSet);
  deepFreeze(observations);

  const first = auditLocalEvidence(model, photoSet, observations);
  const second = auditLocalEvidence(model, photoSet, observations);

  // 深冻结输入未被修改（严格模式下修改会抛异常），且内容前后一致
  assert.deepEqual(cloneInputs(model, photoSet, observations), snapshot);
  assert.equal(model.parts[0].evidence[0], 'L2');

  // 确定性：同输入重复调用结果深相等；可 JSON 往返
  assert.deepEqual(second, first);
  assert.deepEqual(JSON.parse(JSON.stringify(first)), first);

  // 顺序按输入：局部照片行按 photos 输入序（L2 在 L1 前），partIds 按零件输入序
  assert.deepEqual(first.photos.map((row) => row.id), ['L2', 'L1']);
  assert.deepEqual(first.photos.find((row) => row.id === 'L2').partIds, ['p2']);
  assert.deepEqual(first.photos.find((row) => row.id === 'L1').partIds, ['p2', 'p1']);
  // 零件行按 parts 输入序；localPhotoIds 按 evidence 顺序而非照片顺序
  assert.deepEqual(first.parts.map((row) => row.id), ['p2', 'p1', 'p3']);
  assert.deepEqual(first.parts[0].localPhotoIds, ['L2', 'L1']);
  assert.equal(first.parts[1].status, 'inferred');
  assert.equal(first.parts[2].status, null);

  // 每个 error/warning 都有 code/msg；warning 另有 priority；review 按 priority 稳定排序
  assert.equal(first.ok, true); // 本用例全部是链接/状态 warning，无结构 error
  for (const issue of [...first.errors, ...first.warnings]) {
    assert.equal(typeof issue.code, 'string');
    assert.equal(typeof issue.msg, 'string');
    assert.ok(issue.code.length > 0 && issue.msg.length > 0);
  }
  for (const warning of first.warnings) assert.ok([1, 2, 3].includes(warning.priority));
  for (let i = 1; i < first.review.length; i++) {
    assert.ok(first.review[i - 1].priority <= first.review[i].priority);
  }
  assert.deepEqual(byCode(first.warnings, 'obs-evidence-unknown').map((warning) => warning.photoId), ['ghost']);
  // 本用例没有 priority 1；review[0] 是 priority 2 的第一条（p1 inferred）
  assert.equal(first.review[0].priority, 2);
  assert.deepEqual(first.review.map((warning) => warning.code), [
    'part-status-inferred', 'part-status-missing', 'obs-evidence-unknown', 'part-no-local-evidence',
  ]);
  assert.equal(first.review.length, first.warnings.length);
  assert.deepEqual(
    first.review.map((warning) => `${warning.priority}:${warning.code}`),
    [...first.warnings]
      .map((warning, order) => ({ warning, order }))
      .sort((a, b) => (a.warning.priority - b.warning.priority) || (a.order - b.order))
      .map(({ warning }) => `${warning.priority}:${warning.code}`),
  );

  // 常量映射覆盖本模块所有 warning code
  for (const warning of first.warnings) {
    assert.equal(warning.priority, REVIEW_PRIORITIES[warning.code]);
  }
});
