// test/photo-aspects.test.mjs
//
// 照片机位分桶（axial / oblique）与长宽比聚合的单元测试。
//
// 背景：`diagnoseConversion` 原先按「az 距 0/180 ≤ 25° 记 front，否则 front」手写分桶，
// 45° 斜视图因此被塞进 front 组，且 `pickBestAspect` 直接取列表首张——
// 同一组照片换个文件顺序就换一个 targetXY。本文件把三件事钉住：
//   1. 45°/135° 这类斜视必须判为 oblique，不能冒充 front；
//   2. 同组合成用排序后的中位数，结果与输入顺序无关；
//   3. 只有 front/side 允许「无轴向时退回斜视」，且 source 必须显式标注；top 永不退回。

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AXIAL_TOLERANCE_DEG,
  ORTHO_ELEVATION_DEG,
  classifyAspectPose,
  elevationFor,
  pickAspectItem,
  pickPreferredPhoto,
  summarizeAspectGroup,
  aggregatePhotoAspects,
} from '../src/core/convert/photo-aspects.js';

/** 构造一条与 photo-convert.js 同形的 aspect item（只含本模块关心的字段）。 */
function item(id, { azimuth = 0, elevation = 0, aspect = 1, file = null, clipped = false, degraded = false } = {}) {
  return {
    photo: { id, file: file ?? `${id}.jpg`, azimuth, elevation },
    aspect,
    isClipped: clipped,
    maskInfo: { degraded },
    poseClass: classifyAspectPose({ azimuth, elevation }),
  };
}

// ------------------------------------------------------------------ 1) 分类

test('classifyAspectPose：容差常量与 45°/135° 斜视', () => {
  assert.equal(AXIAL_TOLERANCE_DEG, 25);
  assert.equal(classifyAspectPose({ azimuth: 45, elevation: 30 }), 'oblique');
  assert.equal(classifyAspectPose({ azimuth: 135, elevation: 30 }), 'oblique');
  assert.equal(classifyAspectPose({ azimuth: 225, elevation: 0 }), 'oblique');
  assert.equal(classifyAspectPose({ azimuth: 315, elevation: 0 }), 'oblique');
});

test('classifyAspectPose：front/side 的边界与跨 0/360 的回绕', () => {
  for (const az of [0, 180, 25, 335, 155, 205]) {
    assert.equal(classifyAspectPose({ azimuth: az, elevation: 5 }), 'front', `az ${az} 应判 front`);
  }
  for (const az of [90, 270, 65, 115, 245, 295]) {
    assert.equal(classifyAspectPose({ azimuth: az, elevation: 5 }), 'side', `az ${az} 应判 side`);
  }
  // 26° 已经超出 25° 容差，既不是 front 也不是 side
  assert.equal(classifyAspectPose({ azimuth: 26, elevation: 5 }), 'oblique');
  assert.equal(classifyAspectPose({ azimuth: 64, elevation: 5 }), 'oblique');
});

test('classifyAspectPose：|el| ≥ 70 优先生成 top/bottom（与方位角无关），ORTHO_ELEVATION_DEG 已导出', () => {
  assert.equal(ORTHO_ELEVATION_DEG, 70, '阈值必须导出，供 photo-convert.js 复用而不是各写一份');
  assert.equal(classifyAspectPose({ azimuth: 0, elevation: 88 }), 'top');
  assert.equal(classifyAspectPose({ azimuth: 45, elevation: 70 }), 'top');
  assert.equal(classifyAspectPose({ azimuth: 45, elevation: -70 }), 'bottom');
  assert.equal(classifyAspectPose({ azimuth: 180, elevation: -88 }), 'bottom');
  // 69° 仍在水平组内
  assert.equal(classifyAspectPose({ azimuth: 0, elevation: 69 }), 'front');
});

test('classifyAspectPose：elevation 缺失时按 kind 推导（top→88 / bottom→-88）', () => {
  // 照片清单里顶/底照片常常只写 kind，不写 elevation：不推导就会因 elevation=0 判成 front。
  assert.equal(classifyAspectPose({ azimuth: 0, kind: 'top' }), 'top');
  assert.equal(classifyAspectPose({ azimuth: 0, kind: 'bottom' }), 'bottom');
  assert.equal(classifyAspectPose({ azimuth: 45, kind: 'top' }), 'top', 'kind 优先于方位角');
  // 显式 elevation 优先于 kind（kind 只是缺省值来源）
  assert.equal(classifyAspectPose({ azimuth: 0, elevation: 5, kind: 'top' }), 'front');
  assert.equal(classifyAspectPose({ azimuth: 0, elevation: 88, kind: 'exterior' }), 'top');
  // 其它 kind（exterior/mechanism/...) 仍是水平机位
  assert.equal(classifyAspectPose({ azimuth: 0, kind: 'exterior' }), 'front');
  assert.equal(classifyAspectPose({ azimuth: 90, kind: 'exterior' }), 'side');
  assert.equal(classifyAspectPose({ azimuth: 45, kind: 'exterior' }), 'oblique');
});

test('classifyAspectPose：undefined / null / 空对象等边界一律不抛错', () => {
  for (const pose of [undefined, null, {}, { azimuth: undefined, elevation: undefined }]) {
    assert.equal(classifyAspectPose(pose), 'front', `${JSON.stringify(pose)} 应按 az=0/el=0 判 front`);
  }
  // 非有限数值（NaN / 字符串 / Infinity）退回缺省值，而不是产生 NaN 比较
  assert.equal(classifyAspectPose({ azimuth: Number.NaN, elevation: Number.NaN }), 'front');
  assert.equal(classifyAspectPose({ azimuth: 'abc', elevation: 'xyz' }), 'front');
  assert.equal(classifyAspectPose({ azimuth: Infinity, elevation: 0 }), 'front');
  // 字符串数字仍可用（照片清单里 elevation 偶尔写成 "88"）
  assert.equal(classifyAspectPose({ azimuth: '90', elevation: '5' }), 'side');
  assert.equal(classifyAspectPose({ azimuth: 0, elevation: '88' }), 'top');
});

test('classifyAspectPose：elevation 为 null/空串时视为缺省并回落 kind（不得当成显式 0°）', () => {
  // Number(null) === 0 且 Number('') === 0 —— 只做 Number.isFinite 检查的话，
  // 这两种"缺省写法"会被当成显式 0° 提前返回，kind 推导根本没机会跑。
  for (const missing of [null, undefined, '']) {
    assert.equal(classifyAspectPose({ azimuth: 0, elevation: missing, kind: 'top' }), 'top',
      `elevation=${JSON.stringify(missing)} + kind:top 必须判 top，不能判 front`);
    assert.equal(classifyAspectPose({ azimuth: 0, elevation: missing, kind: 'bottom' }), 'bottom',
      `elevation=${JSON.stringify(missing)} + kind:bottom 必须判 bottom`);
  }
  // 与 photo-convert.js 的 `p.elevation ?? kind` 同口径：0 是**合法的显式值**（正视平视），
  // 不能被当成缺省——`{kind:'top', elevation:0}` 应判 front 而不是 top。
  assert.equal(classifyAspectPose({ azimuth: 0, elevation: 0, kind: 'top' }), 'front',
    '显式 0° 是合法机位，不得被 kind 顶替');
  // 字符串 "0" 同样是显式值
  assert.equal(classifyAspectPose({ azimuth: 0, elevation: '0', kind: 'top' }), 'front');
});

test('classifyAspectPose：已算好的 poseClass 直接透传（避免两处兜底重复推导）', () => {
  // photo-convert.js 已经按 kind 兜过底算出 el，再传 elevation 时不应重算；
  // poseClass 存在时直接返回，保证「分类结果」只有一个来源。
  assert.equal(classifyAspectPose({ poseClass: 'top' }), 'top');
  assert.equal(classifyAspectPose({ poseClass: 'oblique', azimuth: 0, elevation: 0 }), 'oblique');
});

test('classifyAspectPose：poseClass 透传仅接受白名单，非法值忽略并走正常分类', () => {
  // 合法值透传（供已分类的 item 复用，避免重算）
  for (const cls of ['top', 'bottom', 'front', 'side', 'oblique']) {
    assert.equal(classifyAspectPose({ poseClass: cls }), cls, `合法 poseClass ${cls} 应透传`);
  }
  // 非法值必须被忽略：否则一个拼写错误就会让照片悄悄落进错误的组，而下游只读这个字段。
  assert.equal(classifyAspectPose({ poseClass: 'TOP', azimuth: 0, elevation: 0 }), 'front', '大小写不匹配应忽略');
  assert.equal(classifyAspectPose({ poseClass: 'bogus', azimuth: 90, elevation: 0 }), 'side', '未知值应回落到正常分类');
  assert.equal(classifyAspectPose({ poseClass: '', azimuth: 45, elevation: 0 }), 'oblique', '空串应忽略');
  assert.equal(classifyAspectPose({ poseClass: null, azimuth: 0, elevation: 88 }), 'top', 'null 应忽略');
  assert.equal(classifyAspectPose({ poseClass: 123, azimuth: 0, elevation: 0 }), 'front', '非字符串应忽略');
});

test('elevationFor 已导出且是唯一实现：photo-convert.js 直接复用它', () => {
  assert.equal(elevationFor({ elevation: 30 }), 30);
  assert.equal(elevationFor({ elevation: null, kind: 'top' }), 88);
  assert.equal(elevationFor({ elevation: '', kind: 'bottom' }), -88);
  assert.equal(elevationFor({}), 0);
});

test('poseOf 通过 item.photo 携带 kind：kind:top 且无 elevation 不得判成 front', () => {
  // 这是 photo-convert.js 真实存在的输入形态：只写 kind、没有 elevation。
  // summarizeAspectGroup 走 poseOf(item.photo)，若不把 kind 传下去，这张会被当 front。
  const topOnly = { photo: { id: 't1', kind: 'top', azimuth: 0 }, aspect: 1.0, isClipped: false, maskInfo: { degraded: false } };
  assert.equal(classifyAspectPose(topOnly.photo), 'top');
  const res = summarizeAspectGroup([topOnly], { allowOblique: false });
  assert.equal(res.aspect, 1.0);
  assert.equal(res.source, 'axial', 'kind:top 的照片不是斜视，不得标成 oblique-fallback');
});

// ------------------------------------------------------------------ 2) 中位数与顺序无关

test('summarizeAspectGroup：取数值中位数、与输入顺序无关、spread 为绝对差', () => {
  const a = item('p_a', { azimuth: 0, aspect: 0.5 });
  const b = item('p_b', { azimuth: 0, aspect: 0.6 });
  const c = item('p_c', { azimuth: 0, aspect: 0.7 });

  const forward = summarizeAspectGroup([a, b, c]);
  const backward = summarizeAspectGroup([c, b, a]);
  const shuffled = summarizeAspectGroup([b, c, a]);

  assert.equal(forward.aspect, 0.6);
  assert.deepEqual(forward, backward);
  assert.deepEqual(forward, shuffled);
  assert.equal(forward.count, 3);
  assert.equal(forward.source, 'axial');
  // spread 是绝对差 max-min = 0.7-0.5 = 0.2（不是相对差 0.3333）
  assert.equal(forward.spread, 0.2);
});

test('summarizeAspectGroup：id 顺序与 aspect 数值顺序不一致时，必须按数值取中位数（含离群值）', () => {
  // 三条照片：id 序的中间项恰好是那个离群值（高反光让掩膜贴边，aspect 翻到 9.0）。
  // · 按 photo.id 排序取中间项 → 取到 m2 = 9.0（错误，离群值当众数）
  // · 按 aspect 数值排序取中位数 → 0.55（正确）
  const outlierById = [
    item('m1', { azimuth: 0, aspect: 0.5 }),
    item('m2', { azimuth: 0, aspect: 9.0 }),
    item('m3', { azimuth: 0, aspect: 0.55 }),
  ];
  const res = summarizeAspectGroup(outlierById);
  assert.equal(res.aspect, 0.55, '中位数必须是数值中位数，不能取 id 序中间项 9.0');
  assert.equal(res.spread, 8.5, 'max-min = 9.0-0.5 = 8.5（说明离群值确实在池里）');
  assert.equal(res.count, 3);
  // 输入顺序与 id 命名顺序都不能改变结果
  assert.equal(summarizeAspectGroup([...outlierById].reverse()).aspect, 0.55);

  // 偶数张时同理：数值序为 0.50/0.52/0.54/9.00，中位数 0.53；
  // 若按 id 序取中间两项（q_002/q_003）会得到 0.51。
  const even = [
    item('q_001', { azimuth: 0, aspect: 9.0 }),
    item('q_002', { azimuth: 0, aspect: 0.5 }),
    item('q_003', { azimuth: 0, aspect: 0.52 }),
    item('q_004', { azimuth: 0, aspect: 0.54 }),
  ];
  const evenRes = summarizeAspectGroup(even);
  assert.equal(evenRes.aspect, 0.53, '(0.52+0.54)/2 = 0.53，不是 id 序的 (0.5+0.52)/2 = 0.51');
  assert.equal(evenRes.photoId, 'q_003', '代表项为数值序中间偏下那张');
});

test('summarizeAspectGroup：偶数个取中间两张均值，photoId 取数值中位偏下那张（确定性）', () => {
  const list = [
    item('p_4', { azimuth: 0, aspect: 1.0 }),
    item('p_1', { azimuth: 0, aspect: 0.4 }),
    item('p_3', { azimuth: 0, aspect: 0.8 }),
    item('p_2', { azimuth: 0, aspect: 0.6 }),
  ];
  const res = summarizeAspectGroup(list);
  assert.equal(res.aspect, 0.7, '(0.6+0.8)/2 = 0.7');
  assert.equal(res.photoId, 'p_2', '数值序 0.4/0.6/0.8/1.0，中间偏下是 0.6 的 p_2');
  assert.equal(res.count, 4);
  assert.deepEqual(summarizeAspectGroup([...list].reverse()), res);
});

test('summarizeAspectGroup：优先未裁切且未降级，其次未裁切，最后全量；count 报入选池长度', () => {
  const clipped = item('p_1', { azimuth: 0, aspect: 9, clipped: true });
  const degraded = item('p_2', { azimuth: 0, aspect: 8, degraded: true });
  const clean = item('p_3', { azimuth: 0, aspect: 2 });

  assert.equal(summarizeAspectGroup([clipped, degraded, clean]).aspect, 2);
  // 没有全干净的照片时退回「未裁切」（允许降级）
  assert.equal(summarizeAspectGroup([clipped, degraded]).aspect, 8);
  // 全都裁切时仍要给结果，而不是 null
  assert.equal(summarizeAspectGroup([clipped]).aspect, 9);
  // count = 实际入选池长度（优先 clean 池），因此这里只剩 clean 那张
  assert.equal(summarizeAspectGroup([clipped, degraded, clean]).count, 1);
  // 没有 clean 时池是「未裁切」，count = 1（degraded 那张）
  assert.equal(summarizeAspectGroup([clipped, degraded]).count, 1);
  // 三张全裁切时池是全量，count = 1
  assert.equal(summarizeAspectGroup([clipped]).count, 1);
  // clean 全占时 count 等于全组
  assert.equal(summarizeAspectGroup([clean, item('p_4', { azimuth: 0, aspect: 2.2 })]).count, 2);
});

test('summarizeAspectGroup：photo.id 缺失时退回 file，代表项按数值序而非 file 序', () => {
  const noId = (file, aspect) => ({ photo: { file }, aspect, isClipped: false, maskInfo: { degraded: false } });
  // 数值序 0.4(a.jpg) / 0.6(c.jpg) / 0.8(b.jpg) → 中位数是 c.jpg 的 0.6
  const res = summarizeAspectGroup([noId('b.jpg', 0.8), noId('a.jpg', 0.4), noId('c.jpg', 0.6)]);
  assert.equal(res.aspect, 0.6);
  assert.equal(res.photoId, 'c.jpg');
});

test('pickAspectItem 与 summarizeAspectGroup 选中同一张（避免 id 往返反查错位）', () => {
  // 当前实现里 photoId 只标识「代表那张」，偶数张时它的 aspect 不等于组中位数（中位数是均值），
  // 因此这里只断言**选中的是同一张照片**，不断言 aspect 相等。
  const list = [
    item('p_d', { azimuth: 0, aspect: 1.4 }),
    item('p_b', { azimuth: 0, aspect: 0.8 }),
    item('p_a', { azimuth: 0, aspect: 0.4 }),
    item('p_c', { azimuth: 0, aspect: 1.2 }),
  ];
  const picked = pickAspectItem(list);
  const summary = summarizeAspectGroup(list);
  assert.equal(picked.photo.id, summary.photoId);
  assert.equal(summary.aspect, 1, '(0.8+1.2)/2 = 1');
  assert.equal(picked.aspect, 0.8, '代表项是中间偏下那张，其自身 aspect 不等于中位数');
  // id 缺失时也一致（photoId 退回 file）
  const noId = (file, aspect) => ({ photo: { file }, aspect, isClipped: false, maskInfo: { degraded: false } });
  const noIdList = [noId('z.jpg', 0.5), noId('m.jpg', 0.9), noId('a.jpg', 0.7)];
  assert.equal(pickAspectItem(noIdList).photo.file, summarizeAspectGroup(noIdList).photoId);
});

test('pickPreferredPhoto：代表照片按 id/file 取首张，与 pickAspectItem（数值中位）明确分开', () => {
  const list = [
    item('p_c', { azimuth: 0, aspect: 0.55 }),
    item('p_a', { azimuth: 0, aspect: 9.0 }),   // 离群值，但 id 序排第一
    item('p_b', { azimuth: 0, aspect: 0.5 }),
  ];
  // 代表照片（抽掩膜用）：稳定排序取首张 → p_a
  assert.equal(pickPreferredPhoto(list).photo.id, 'p_a');
  assert.equal(pickPreferredPhoto([...list].reverse()).photo.id, 'p_a', '与输入顺序无关');
  // 长宽比代表项（统计用）：数值中位 → p_c(0.55)
  assert.equal(pickAspectItem(list).photo.id, 'p_c');
  // 两者不同，正是「代表掩膜」与「数值统计」两个口径必须分开的证据
  assert.notEqual(pickPreferredPhoto(list).photo.id, pickAspectItem(list).photo.id);
});

test('summarizeAspectGroup：空组/无效 aspect/allowOblique:false 一律 null', () => {
  assert.equal(summarizeAspectGroup([]), null);
  assert.equal(summarizeAspectGroup(null), null);
  assert.equal(summarizeAspectGroup([{ photo: { id: 'x' }, aspect: 0 }, { photo: { id: 'y' }, aspect: Number.NaN }]), null);

  const oblique = item('p_o', { azimuth: 45, aspect: 0.8 });
  const axial = item('p_f', { azimuth: 0, aspect: 0.6 });
  assert.equal(summarizeAspectGroup([oblique], { allowOblique: false }), null);
  // 混合组里关掉斜视后只剩轴向那张
  assert.equal(summarizeAspectGroup([oblique, axial], { allowOblique: false }).aspect, 0.6);
});

test('summarizeAspectGroup：斜视参与的组必须显式标记 source=oblique-fallback', () => {
  const oblique = item('p_o', { azimuth: 45, aspect: 0.8 });
  assert.equal(summarizeAspectGroup([oblique]).source, 'oblique-fallback');
  assert.equal(summarizeAspectGroup([oblique, item('p_f', { azimuth: 0, aspect: 0.6 })]).source, 'oblique-fallback');
  assert.equal(summarizeAspectGroup([item('p_f', { azimuth: 0, aspect: 0.6 })]).source, 'axial');
});

// ------------------------------------------------------------------ 3) 三向聚合与 fallback 规则

test('aggregatePhotoAspects：三向各取各的组，sources 标注来源照片', () => {
  const out = aggregatePhotoAspects({
    frontPhotos: [item('f_1', { azimuth: 0, aspect: 2.0 })],
    sidePhotos: [item('s_1', { azimuth: 90, aspect: 3.0 })],
    topPhotos: [item('t_1', { azimuth: 0, elevation: 88, aspect: 4.0 })],
    obliquePhotos: [],
  });
  assert.equal(out.targetXY, 2.0);
  assert.equal(out.targetZY, 3.0);
  assert.equal(out.targetXZ, 4.0);
  assert.equal(out.sources.xy.photoId, 'f_1');
  assert.equal(out.sources.zy.photoId, 's_1');
  assert.equal(out.sources.xz.photoId, 't_1');
  assert.equal(out.sources.xy.source, 'axial');
  assert.equal(out.sources.xz.source, 'axial');
});

test('aggregatePhotoAspects：front 缺失才允许斜视兜底，且 source 显式', () => {
  const oblique = item('o_1', { azimuth: 45, aspect: 0.9 });
  const side = item('s_1', { azimuth: 90, aspect: 3.0 });

  const out = aggregatePhotoAspects({ frontPhotos: [], sidePhotos: [side], topPhotos: [], obliquePhotos: [oblique] });
  assert.equal(out.targetXY, 0.9);
  assert.equal(out.sources.xy.source, 'oblique-fallback');
  assert.equal(out.sources.xy.photoId, 'o_1');
  // 轴向可用的轴不受影响
  assert.equal(out.targetZY, 3.0);
  assert.equal(out.sources.zy.source, 'axial');
  // top 不允许兜底
  assert.equal(out.targetXZ, undefined);
  assert.equal(out.sources.xz, undefined);
});

test('aggregatePhotoAspects：top 缺失时不得用斜视当俯视，front 存在时也不得被斜视顶替', () => {
  const front = item('f_1', { azimuth: 0, aspect: 2.0 });
  const oblique = item('o_1', { azimuth: 45, aspect: 0.9 });
  const out = aggregatePhotoAspects({ frontPhotos: [front], sidePhotos: [], topPhotos: [], obliquePhotos: [oblique] });
  assert.equal(out.targetXY, 2.0);
  assert.equal(out.sources.xy.photoId, 'f_1');
  assert.equal(out.targetZY, 0.9, 'side 缺失时允许斜视兜底');
  assert.equal(out.sources.zy.source, 'oblique-fallback');
  assert.equal(out.targetXZ, undefined);
});

test('aggregatePhotoAspects：xz 模块自身拒绝斜视（即使调用方误塞进 topPhotos）', () => {
  // 把斜视照片误放进 topPhotos：targetXZ 必须来自真正的正交照片，不能被斜视顶替。
  const realTop = item('t_top', { azimuth: 90, elevation: 88, aspect: 1.0 });
  const strayOblique = item('t_stray', { azimuth: 45, elevation: 30, aspect: 2.5 });
  const out = aggregatePhotoAspects({ frontPhotos: [], sidePhotos: [], topPhotos: [realTop, strayOblique], obliquePhotos: [] });
  assert.equal(out.targetXZ, 1.0, 'xz 只能取正交照片');
  assert.equal(out.sources.xz.photoId, 't_top');
  assert.equal(out.sources.xz.source, 'axial');

  // 只有斜视被误塞进 topPhotos 时，不能用它兜底
  const onlyStray = aggregatePhotoAspects({ topPhotos: [strayOblique], obliquePhotos: [strayOblique] });
  assert.equal(onlyStray.targetXZ, undefined, 'top 组全是斜视时必须留空，不得兜底');
  assert.equal(onlyStray.sources.xz, undefined);
});

test('aggregatePhotoAspects：全空时返回可安全展开的空结构', () => {
  const out = aggregatePhotoAspects({});
  assert.deepEqual(out.targetXY, undefined);
  assert.deepEqual(out.targetZY, undefined);
  assert.deepEqual(out.targetXZ, undefined);
  assert.deepEqual(out.sources, {});
});
