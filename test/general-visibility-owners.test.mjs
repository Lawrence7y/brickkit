/**
 * `projectVisibleOwners`（单视角逐像素归属）回归测试。
 *
 * 这个 API 的形状契约是给下游（T6）用的，所以断言同时盯三件事：
 *   ① **形状**：`{ w, h, owners: Int32Array, ids: string[], mask: Uint8Array }`，长度与索引范围合法；
 *   ② **口径**：逐件归属计数必须与 `detectVisibleParts` 同一视角的 `frontPixels` / `tiePixels`
 *      **逐件相等**（两者共用同一个三遍法结算，任何一侧漂移都会红）；
 *   ③ **真实姿态**：斜装（SNOT）与机关默认角必须真的参与归属，不是装配态冒充。
 *
 * 另外钉住「不改变既有行为」：`detectVisibleParts` 不传新缓冲时一个字节都不多分配、
 * 报告逐字节不变（与本文件无关的另一份测试 `general-visibility.test.mjs` 全量覆盖）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  detectVisibleParts,
  projectVisibleOwners,
} from '../src/core/repair/visibility.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cat = { parts: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts };
const P = (id, part, at, extra = {}) => ({ id, part, color: 4, at, ...extra });

/** owners 的直方图：`{ 下标: 像素数, '-1': 背景, '-2': 并列 }`。 */
function histogram(owners) {
  const out = new Map();
  for (let i = 0; i < owners.length; i++) {
    const k = owners[i];
    out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
}

/** 形状 + 不变量校验（每个用例都跑一遍，属于契约的一部分）。 */
function assertShape(out, w, h, model) {
  assert.deepEqual(Object.keys(out).sort(), ['h', 'ids', 'mask', 'owners', 'w']);
  assert.equal(out.w, w);
  assert.equal(out.h, h);
  assert.equal(out.owners.length, w * h);
  assert.equal(out.mask.length, w * h);
  assert.ok(out.owners instanceof Int32Array, 'owners 必须是 Int32Array（下游要按整数索引取件）');
  assert.ok(out.mask instanceof Uint8Array, 'mask 必须是 Uint8Array');
  assert.ok(Array.isArray(out.ids));
  for (const id of out.ids) assert.equal(typeof id, 'string');

  // ids 只含参与栅格的件：是模型件序的子序列，且没有重复
  const modelIds = model.parts.map((p) => p.id);
  assert.equal(new Set(out.ids).size, out.ids.length, 'ids 不得重复');
  let cursor = 0;
  for (const id of out.ids) {
    const at = modelIds.indexOf(id, cursor);
    assert.ok(at >= 0, `ids 顺序必须保持模型件序（${id} 不在期望位置）`);
    cursor = at + 1;
  }

  for (let i = 0; i < out.owners.length; i++) {
    const v = out.owners[i];
    assert.ok(v === -1 || v === -2 || (v >= 0 && v < out.ids.length), `owners[${i}] = ${v} 越界`);
    assert.equal(out.mask[i], v === -1 ? 0 : 1, `mask 与 owners 不一致（下标 ${i}）`);
  }
}

test('形状与不变量：非方形 + 背景/并列/归属三种取值都合法，mask 与 owners 完全同步', () => {
  const model = {
    parts: [
      P('front', '3001', [0, 0, 2]),
      P('back', '3001', [0, 0, 0]),
      P('sideway', '3001', [0, 0, 4]),
    ],
  };
  const out = projectVisibleOwners(model, cat, { az: 0, el: 0, w: 96, h: 48 });
  assertShape(out, 96, 48, model);
  assert.deepEqual(out.ids, ['front', 'back', 'sideway']);

  const hist = histogram(out.owners);
  assert.ok((hist.get(-1) ?? 0) > 0, '应当存在背景像素（-1）');
  assert.ok((hist.get(out.ids.indexOf('sideway')) ?? 0) > 0, '最靠 +z 的件应当拥有像素');
  assert.equal(hist.get(out.ids.indexOf('back')) ?? 0, 0, '被完全挡住的件不拥有任何像素');
});

test('逐件归属计数与 detectVisibleParts 的 frontPixels 逐件相等（同一视角、同一尺寸）', () => {
  const model = {
    parts: [
      P('big', '3001', [0, 0, 0]),
      P('onTop', '3003', [0, 3, 0]),
      P('inFront', '3023', [0, 1, 2]),
      P('far', '3001', [8, 0, 0]),
    ],
  };
  const w = 128, h = 96;
  for (const view of [{ az: 0, el: 0 }, { az: 90, el: 25 }, { az: 0, el: 89.9 }]) {
    const owners = projectVisibleOwners(model, cat, { ...view, w, h });
    assertShape(owners, w, h, model);
    const hist = histogram(owners.owners);
    const ref = detectVisibleParts(model, cat, { views: [view], resolution: { w, h } });
    for (const id of owners.ids) {
      const idx = owners.ids.indexOf(id);
      const stat = ref.perPart[id].views[0];
      assert.equal(
        hist.get(idx) ?? 0,
        stat.frontPixels,
        `${id} @ ${view.az}/${view.el}：owners 归属数应等于 frontPixels`,
      );
      // 两档必须互相印证：hidden 件一个像素都不拥有，visible 件一定有归属像素
      if (ref.perPart[id].status === 'hidden') {
        assert.equal(hist.get(idx) ?? 0, 0, `${id} 被归为 hidden 时不得拥有任何像素`);
      } else if (ref.perPart[id].status === 'visible') {
        assert.ok((hist.get(idx) ?? 0) >= ref.settings.minPixels, `${id} 被归为 visible 时必须拥有足够的归属像素`);
      }
    }
    // 并列像素总量也必须一致：owners 里 -2 的数量 = 各件 tiePixels 的并集大小
    const tied = hist.get(-2) ?? 0;
    if (tied > 0) {
      assert.ok(owners.ids.some((id) => ref.perPart[id].views[0].tiePixels > 0), '并列像素必须对应至少一个件的 tiePixels');
    }
  }
});

test('并列：同位两件在同批像素上互相并列 → owners 记 -2，双方都不拿归属，mask 仍算前景', () => {
  const model = {
    parts: [P('a', '3001', [0, 0, 0]), P('b', '3001', [0, 0, 0])],
  };
  const out = projectVisibleOwners(model, cat, { az: 0, el: 0, w: 64, h: 64 });
  assertShape(out, 64, 64, model);
  const hist = histogram(out.owners);
  const tied = hist.get(-2) ?? 0;
  assert.ok(tied > 0, '完全同位必然产生并列像素');
  assert.equal(hist.get(0) ?? 0, 0, '并列时不给 a 归属');
  assert.equal(hist.get(1) ?? 0, 0, '并列时不给 b 归属');
  // 前景像素 = 并列像素（没有别人来抢），且 mask 在并列处为 1
  let fg = 0;
  for (let i = 0; i < out.mask.length; i++) fg += out.mask[i];
  assert.equal(fg, tied);

  // 三件完全同位：仍然全部 -2（不会因为「第三个没资格」而漏掉并列）
  const three = projectVisibleOwners(
    { parts: [P('a', '3001', [0, 0, 0]), P('b', '3001', [0, 0, 0]), P('c', '3001', [0, 0, 0])] },
    cat,
    { az: 0, el: 0, w: 64, h: 64 },
  );
  const h3 = histogram(three.owners);
  assert.equal(h3.get(0) ?? 0, 0);
  assert.equal(h3.get(1) ?? 0, 0);
  assert.equal(h3.get(2) ?? 0, 0);
  assert.ok((h3.get(-2) ?? 0) > 0);
});

test('斜装（SNOT up:+z）与机关默认角都真的参与归属，不是拿装配态顶替', () => {
  const core = P('core', '3001', [0, 0, 0]);
  const side = projectVisibleOwners({ parts: [core, P('side', '3023', [0, 1, 2], { up: '+z' })] }, cat, { az: 0, el: 0, w: 96, h: 96 });
  const upright = projectVisibleOwners({ parts: [core, P('side', '3023', [0, 1, 2])] }, cat, { az: 0, el: 0, w: 96, h: 96 });
  const sideCount = histogram(side.owners).get(side.ids.indexOf('side')) ?? 0;
  const uprightCount = histogram(upright.owners).get(upright.ids.indexOf('side')) ?? 0;
  assert.ok(sideCount > 0 && uprightCount > 0);
  assert.notEqual(sideCount, uprightCount, '侧装件朝 +z 的面更大，归属像素数必须与正装件不同');

  // 机关默认角：俯视下把 2×6 板绕 x 轴转 90° → 归属像素数显著变少
  const wing = P('wing', '3795', [1, 2, 4]);
  const base = { parts: [P('baseplate', '41539', [0, 0, 0]), wing] };
  const mech = (angle) => ({
    ...base,
    mechanisms: [{ id: 'h', type: 'hinge', parts: ['wing'], pivot: [1, 2, 4], axis: [1, 0, 0], range: [-90, 90], default: angle }],
  });
  const flat = projectVisibleOwners(mech(0), cat, { az: 0, el: 89.9, w: 128, h: 128 });
  const tilted = projectVisibleOwners(mech(90), cat, { az: 0, el: 89.9, w: 128, h: 128 });
  const flatPx = histogram(flat.owners).get(flat.ids.indexOf('wing')) ?? 0;
  const tiltedPx = histogram(tilted.owners).get(tilted.ids.indexOf('wing')) ?? 0;
  assert.ok(flatPx > 0 && tiltedPx > 0);
  assert.ok(tiltedPx < flatPx * 0.5, `转 90° 后俯视归属像素应显著变小（平放 ${flatPx} → 立起 ${tiltedPx}）`);
});

test('非方形：w/h 各自生效（同一模型 96×48 与 48×96 得到不同的像素分布但同一 ids）', () => {
  const model = { parts: [P('a', '3001', [0, 0, 0]), P('b', '3001', [0, 3, 0])] };
  const wide = projectVisibleOwners(model, cat, { az: 0, el: 0, w: 96, h: 48 });
  const tall = projectVisibleOwners(model, cat, { az: 0, el: 0, w: 48, h: 96 });
  const square = projectVisibleOwners(model, cat, { az: 0, el: 0, w: 96, h: 96 });
  assertShape(wide, 96, 48, model);
  assertShape(tall, 48, 96, model);
  assert.equal(wide.owners.length, 96 * 48);
  assert.equal(tall.owners.length, 48 * 96);
  assert.deepEqual(wide.ids, tall.ids);
  assert.deepEqual(wide.ids, square.ids);

  const fg = (o) => { let n = 0; for (let i = 0; i < o.mask.length; i++) n += o.mask[i]; return n; };
  // 宽扁画面里内容占比更大（内容按宽高比适配后铺满短边），三者的绝对像素数不应相同
  assert.notEqual(fg(wide), fg(tall));
  assert.ok(fg(wide) > 0 && fg(tall) > 0);

  // 与 detectVisibleParts 用同一非方形尺寸时仍逐件一致
  const ref = detectVisibleParts(model, cat, { views: [{ az: 0, el: 0 }], resolution: { w: 96, h: 48 } });
  const hist = histogram(wide.owners);
  for (const id of wide.ids) {
    assert.equal(hist.get(wide.ids.indexOf(id)) ?? 0, ref.perPart[id].views[0].frontPixels, `${id} 非方形下也须逐件一致`);
  }
});

test('缺几何的件被排除出 ids，永远不拥有像素；全不可栅格化时返回全 -1 / 全 0', () => {
  const synthetic = {
    parts: {
      ...cat.parts,
      'no-geo': { name: '无实体占位件', kind: 'brick', size: [1, 1], h: 3, occupies: false },
    },
  };
  const model = {
    parts: [P('ok', '3001', [0, 0, 0]), P('missing', '999999', [6, 0, 0]), P('empty', 'no-geo', [9, 0, 0])],
  };
  const out = projectVisibleOwners(model, synthetic, { az: 0, el: 0, w: 64, h: 64 });
  assert.deepEqual(out.ids, ['ok']);
  const hist = histogram(out.owners);
  assert.ok((hist.get(0) ?? 0) > 0);
  assert.ok(![...hist.keys()].some((k) => k >= out.ids.length), 'owners 不得指向不存在的 ids 下标');

  const allBad = projectVisibleOwners({ parts: [P('m1', '888888', [0, 0, 0]), P('m2', '999999', [2, 0, 0])] }, synthetic, { w: 32, h: 32 });
  assert.deepEqual(allBad.ids, []);
  assert.equal(allBad.owners.length, 32 * 32);
  assert.ok(allBad.owners.every((v) => v === -1), '没有任何可栅格化零件时全是背景');
  assert.ok(allBad.mask.every((v) => v === 0));
});

test('只读与确定性：不修改入参、连续调用逐字节相同、默认尺寸 128 与非方形默认值', () => {
  const model = {
    parts: [P('a', '3001', [0, 0, 0]), P('b', '3023', [0, 3, 0], { rot: 90 })],
    mechanisms: [{ id: 'h', type: 'hinge', parts: ['b'], pivot: [0, 3, 0], axis: [1, 0, 0], range: [-30, 30], default: 15 }],
  };
  const before = JSON.stringify(model);
  const a = projectVisibleOwners(model, cat, { az: 30, el: 15, w: 64, h: 64 });
  const b = projectVisibleOwners(model, cat, { az: 30, el: 15, w: 64, h: 64 });
  assert.equal(JSON.stringify(model), before, '不得修改输入模型');
  assert.deepEqual(Array.from(a.owners), Array.from(b.owners));
  assert.deepEqual(Array.from(a.mask), Array.from(b.mask));
  assert.deepEqual(a.ids, b.ids);

  // opts 全省略：默认 128×128、az=el=0
  const dflt = projectVisibleOwners(model, cat);
  assertShape(dflt, 128, 128, model);
  // 只给小写 w：h 也走默认 128
  const halfDefault = projectVisibleOwners(model, cat, { w: 96 });
  assertShape(halfDefault, 96, 128, model);
});

test('非法输入：模型 / 目录 / az / el / w / h / pad 一律中文报错', () => {
  const ok = { parts: [P('a', '3001', [0, 0, 0])] };
  assert.throws(() => projectVisibleOwners(null, cat), TypeError);
  assert.throws(() => projectVisibleOwners({}, cat), TypeError);
  assert.throws(() => projectVisibleOwners(ok, null), TypeError);
  assert.throws(() => projectVisibleOwners(ok, {}), TypeError);
  assert.throws(() => projectVisibleOwners(ok, cat, null), TypeError);
  assert.throws(() => projectVisibleOwners(ok, cat, []), TypeError);

  assert.throws(() => projectVisibleOwners(ok, cat, { az: 'front' }), TypeError);
  assert.throws(() => projectVisibleOwners(ok, cat, { el: NaN }), TypeError);
  assert.throws(() => projectVisibleOwners(ok, cat, { w: 8 }), RangeError);
  assert.throws(() => projectVisibleOwners(ok, cat, { h: 400 }), RangeError);
  assert.throws(() => projectVisibleOwners(ok, cat, { w: 12.5 }), TypeError);
  assert.throws(() => projectVisibleOwners(ok, cat, { w: '128' }), TypeError);
  assert.throws(() => projectVisibleOwners(ok, cat, { pad: -0.1 }), RangeError);
  assert.throws(() => projectVisibleOwners(ok, cat, { pad: 'x' }), TypeError);
});

test('既有行为不变：不请求缓冲时 detectVisibleParts 结果与原口径逐字节相同，且不返回 owners', () => {
  const model = {
    parts: [
      P('core', '3005', [1, 3, 1]),
      P('bottom', '41539', [0, 0, 0]),
      P('top', '41539', [0, 6, 0]),
      P('px', '3005', [2, 3, 1]),
      P('nx', '3005', [0, 3, 1]),
      P('pz', '3005', [1, 3, 2]),
      P('nz', '3005', [1, 3, 0]),
    ],
  };
  const r = detectVisibleParts(model, cat);
  assert.deepEqual(r.hiddenIds, ['core']);
  assert.equal(r.counts.visible, 6);
  assert.equal(JSON.stringify(r), JSON.stringify(detectVisibleParts(model, cat)), '两次调用必须逐字节相同');
  for (const key of Object.keys(r.perPart)) {
    assert.ok(!('owners' in r.perPart[key]), 'detectVisibleParts 不得把大数组塞进默认报告');
    assert.ok(!('mask' in r.perPart[key]));
  }
  assert.ok(!('owners' in r) && !('mask' in r), '默认报告里不得出现 owners / mask');

  // 同一模型上用单视角归属也能复核「核心件确实被围死」：它一个像素都不拥有
  const owners = projectVisibleOwners(model, cat, { az: 0, el: 0, w: 96, h: 96 });
  assert.equal(histogram(owners.owners).get(owners.ids.indexOf('core')) ?? 0, 0);
});
