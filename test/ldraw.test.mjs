// src/ldraw/ldraw.js 单元测试：引用路径安全、包围盒递归与矩阵、目录尺寸核对
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import path from 'path';
import { refCandidates, safeJoin, bboxFromText, studPositionsFromText, isPatternedOrDerivative, verifyPart, assertOfficialUrl } from '../src/ldraw/ldraw.js';

test('assertOfficialUrl 仅放行 https 官方库域名，拒绝环回/私有/保留地址', () => {
  assertOfficialUrl('https://library.ldraw.org/library/official/parts/3001.dat');
  assertOfficialUrl('https://www.ldraw.org/library/official/parts/3001.dat');
  for (const bad of [
    'http://library.ldraw.org/library/official/parts/3001.dat',
    'https://localhost/3001.dat',
    'https://127.0.0.1/3001.dat',
    'https://10.0.0.1/3001.dat',
    'https://192.168.1.1/3001.dat',
    'https://172.16.0.1/3001.dat',
    'https://169.254.1.1/3001.dat',
    'https://evil.example.com/3001.dat',
  ]) {
    assert.throws(() => assertOfficialUrl(bad), undefined, `应拒绝 ${bad}`);
  }
});

test('refCandidates 解析引用路径并拒绝越界或非法文件名', () => {
  assert.deepEqual(refCandidates('s\\3001s01.dat'), ['parts/s/3001s01.dat']);
  assert.deepEqual(refCandidates('48\\4-4edge.dat'), ['parts/48/4-4edge.dat', 'p/48/4-4edge.dat']);
  assert.deepEqual(refCandidates('3001.dat').length, 2);
  assert.deepEqual(refCandidates('..\\evil.dat'), []);
  assert.deepEqual(refCandidates('a b.dat'), []);
});

test('safeJoin 拒绝越出素材根目录的路径', () => {
  const root = path.join(os.tmpdir(), 'brickkit-ldraw-test');
  assert.equal(safeJoin(root, 'parts/3001.dat'), path.resolve(root, 'parts/3001.dat'));
  assert.equal(safeJoin(root, '..\\evil.dat'), null);
  assert.equal(safeJoin(root, 'parts/../../evil.dat'), null);
});

test('bboxFromText 沿矩阵链精确变换叶顶点（含仿射剪切）', () => {
  const files = {
    main: [
      '0 Test Brick 2 x 1 x 3',
      '1 16 0 0 0 1 0 0 0 1 0 0 0 1 s\\tsub.dat',
      '4 16 -20 0 -10 20 0 -10 20 24 -10 -20 24 -10',
    ].join('\n'),
    's\\tsub.dat': '0 Sub\n4 16 -20 24 -10 20 24 -10 20 24 10 -20 24 10',
  };
  const box = bboxFromText(files.main, (r) => files[r.toLowerCase()] ?? null);
  assert.deepEqual(box, { min: [-20, 0, -10], max: [20, 24, 10] });

  // 旋转矩阵把子引用绕 y 轴转 90°：子件 20×40 变为 40×40 的整体包围盒
  const rotated = files.main.replace('1 16 0 0 0 1 0 0 0 1 0 0 0 1', '1 16 0 0 0 0 0 1 0 1 0 -1 0 0');
  const box2 = bboxFromText(rotated, (r) => files[r.toLowerCase()] ?? null);
  assert.deepEqual(box2, { min: [-20, 0, -20], max: [20, 24, 20] });

  // 一般仿射（斜弧面技巧）：顶点必须沿复合矩阵变换，不能用子包围盒角点近似
  const sheared = files.main.replace('1 16 0 0 0 1 0 0 0 1 0 0 0 1', '1 16 10 24.972 20 0 -20 0 -28.9719 0 -28.9719 -40 0 40');
  const box3 = bboxFromText(sheared, (r) => files[r.toLowerCase()] ?? null);
  assert.ok(box3.min[0] < box.max[0] || box3.max[0] > box.max[0] || box3.max[2] > box.max[2]);
});

test('verifyPart 按 1格=20LDU、1片=8LDU 核对并分类差异', () => {
  const box = { min: [-20, 0, -10], max: [20, 24, 10] };
  assert.equal(verifyPart({ size: [2, 1], h: 3 }, box).status, 'match');
  // +4 LDU = 顶部凸点，可解释差异
  const stud = verifyPart({ size: [2, 1], h: 3 }, { min: [-20, 0, -10], max: [20, 28, 10] });
  assert.equal(stud.status, 'stud-offset');
  assert.equal(stud.ok, true);
  // 高度差无法用凸点解释 → 硬错误（11211 类目录错误）
  const bad = verifyPart({ size: [1, 1], h: 3 }, { min: [-10, 0, -10], max: [10, 40, 10] });
  assert.equal(bad.status, 'height-error');
  assert.equal(bad.ok, false);
  // 侧凸点横向突出 → protrudes（信息性）
  const prot = verifyPart({ size: [1, 1], h: 3 }, { min: [-10, 0, -10], max: [10, 28, 14] });
  assert.equal(prot.status, 'protrudes');
  assert.equal(prot.ok, true);
});

// —— 圆盘件（轮毂/轮胎）的高度口径 ——
// size/h 描述的是外接圆占用（外径 ÷ 20/8 取整），官方 bbox 量的是轴向厚度，两者语义不同。
// 旧实现把这类差异一律报 height-error，6014/11208/11209/87697 四件因此常年挂在硬冲突清单里。
test('verifyPart：wheel 件的高度差是外径口径差异，不算硬错误；x/z 仍如实报', () => {
  // 11208 实测：官方 bbox 36.4 / 36.4 / 25 LDU，目录 size [2,1]、h 5（=40 LDU）
  const box = { min: [-18.2, -12.5, -18.2], max: [18.2, 12.5, 18.2] };
  const wheel = { size: [2, 1], h: 5, wheel: { role: 'rim', axis: 'z', outer: 0.91, bore: 0.2, cy: 1 } };
  const v = verifyPart(wheel, box);
  assert.equal(v.axes.y.ok, true, '圆盘件的 h 不可按实心体高度核');
  assert.ok(v.flags.includes('round-profile'), '应标出这是圆盘口径差异');
  assert.ok(!v.flags.includes('height-error'));
  assert.equal(v.ok, true);
  // 同一件去掉 wheel 字段就退回实心体口径：同样的 25 LDU 对 40 LDU 必须是硬错误
  const solid = verifyPart({ size: [2, 1], h: 5 }, box);
  assert.equal(solid.status, 'height-error');
  assert.equal(solid.ok, false);
  // 圆盘件只豁免高度：x 超出网格仍报 protrudes，不因 wheel 字段被一起吞掉
  const wide = verifyPart(wheel, { min: [-30, -12.5, -18.2], max: [30, 12.5, 18.2] });
  assert.ok(wide.flags.includes('protrudes'));
});

// —— 侧凸点声明口径 ——
// 支架的基板（size）与墙板长度可以不同：2436/28802 是 1×2 基板 + 1×4 墙板，墙上有 4 个侧凸点。
// 旧实现用「sideRows 行数 × 基板宽度」推期望数 → 2×1=2 ≠ 实测 4，误报 side-count-mismatch。
// 目录已显式写出 4 个 sideStuds 时，应以该数组为声明口径。
test('verifyPart：显式 sideStuds 优先于「行数 × 基板宽度」的推算', () => {
  const official = [[1.5, -0.1, 0.7, '+z'], [0.5, -0.1, 0.7, '+z'], [-0.5, -0.1, 0.7, '+z'], [-1.5, -0.1, 0.7, '+z']];
  // 28802 真实定义：size [2,1]、dir down、4 个显式侧凸点（墙板 1×4）
  const def = {
    kind: 'bracket', size: [2, 1], h: 1, dir: 'down', vH: 3,
    sideFaces: ['+z'], sideStuds: official,
  };
  const box = { min: [-40, -4, -18], max: [40, 20, 10] };
  const v = verifyPart(def, box, { officialSideStuds: official });
  assert.ok(!v.flags.includes('side-count-mismatch'), '显式声明 4 个即 4 个，不该按基板宽 2 推成 2');
  // 少写一个 → 必须报出来（不是「有 sideStuds 就一律放行」）
  const short = verifyPart({ ...def, sideStuds: official.slice(0, 3) }, box, { officialSideStuds: official });
  assert.equal(short.flags.includes('side-count-mismatch'), true);
  assert.equal(short.ok, false);
  // 完全不给 sideFaces/sideStuds、且不是 snot/bracket → 不核对（4274 这类销件走自己的口径）
  const pin = verifyPart({ kind: 'technic', size: [1, 1], h: 1, sideStuds: [[0, 0.2, 0, '+x']] }, box, { officialSideStuds: official });
  assert.ok(!pin.flags.some((f) => f.startsWith('side-')));
});

test('studPositionsFromText 识别实心/空心顶凸点基元并过滤 SNOT 侧向凸点', () => {
  const txt = [
    '0 Test Part with Open Top Stud and Side Stud',
    '1 16 -10 0 0 1 0 0 0 1 0 0 0 1 stud.dat',
    '1 16 10 0 0 1 0 0 0 1 0 0 0 1 stud2.dat',
    '1 16 0 10 -10 1 0 0 0 0 1 0 1 0 stud2a.dat',
  ].join('\n');
  const pts = studPositionsFromText(txt, () => null);
  assert.deepEqual(pts, [[-10, 0, 0], [10, 0, 0]]);
});

test('isPatternedOrDerivative 过滤印刷/贴花/组合衍生件，保留基础素模', () => {
  assert.equal(isPatternedOrDerivative('3069b', 'Tile  1 x  2 with Groove'), false);
  assert.equal(isPatternedOrDerivative('11477', 'Slope Curved  2 x  1 No Studs'), false);
  assert.equal(isPatternedOrDerivative('3069bp01', 'Tile  1 x  2 with Arrow Pattern'), true);
  assert.equal(isPatternedOrDerivative('3001', 'Brick  2 x  4 with Red Stripe Printed'), true);
  assert.equal(isPatternedOrDerivative('2429c01', 'Hinge Plate  1 x  4 Swivel Complete'), true);
  assert.equal(isPatternedOrDerivative('10041', '~Motor Pull Back - Bottom'), true);
});
