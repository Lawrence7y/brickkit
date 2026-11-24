/**
 * @fileoverview 错缝铺砖与穿芯咬合几何引擎（alternatingCore / interlockedCross 底层原语）。
 */

// ---------------------------------------------------------------- 错缝铺砖引擎（alternatingCore / interlockedCross 共用）
//
// 两个原语共用同一套「整数格铺砖」内核，全部落位都用显式整数 at（不经 snapPart），因此
// 天然满足「无空洞、无重叠、无穿模」；跨层错缝由调用方传不同 parity（旋转 90° 的主方向）实现。
//
// 铺砖铁律：**2 格宽条带 + 1 格宽收边列**。矩形交叉方向按 2 格切条带，奇数跨度时最后一条
// 退化为 1 格宽；条带内部沿长度方向用「≤ 剩余长度的最长件」贪心切段。1 格宽的收边列在相邻层
// 旋转 90° 后必然被 2 格宽件压住，于是中心核内部不会留下共面垂直通缝。

/** 砖 / 板两套零件梯子：[零件号, 长边格数]，短边由 wide2（2 格）或 wide1（1 格）决定 */
const TILE_LADDERS = {
  3: { // 砖 h=3：3001 2×4 / 3002 2×3 / 3003 2×2 ；3010 1×4 / 3622 1×3 / 3004 1×2 / 3005 1×1
    wide2: [['3001', 4], ['3002', 3], ['3003', 2]],
    wide1: [['3010', 4], ['3622', 3], ['3004', 2], ['3005', 1]],
  },
  1: { // 板 h=1：3020 2×4 / 3021 2×3 / 3022 2×2 ；3710 1×4 / 3623 1×3 / 3023 1×2 / 3024 1×1
    wide2: [['3020', 4], ['3021', 3], ['3022', 2]],
    wide1: [['3710', 4], ['3623', 3], ['3023', 2], ['3024', 1]],
  },
};

/**
 * 按目录实测过滤零件梯子：编号必须在 catalog.parts 中，且 def.size / def.h 与梯子假设逐位一致。
 * 目录被裁剪（缺 3005 等）或某个编号尺寸被改坏时，这里就不会把错件塞进铺砖计划。
 */
export function laddersFor(h, catalog) {
  const set = TILE_LADDERS[h];
  if (!set) throw new Error(`错缝铺砖：层厚 h 只能是 3（砖）或 1（板），收到 ${JSON.stringify(h)}`);
  const pick = (list, short) => list.filter(([part, span]) => {
    const def = catalog.parts[part];
    if (!def) return false;
    const sz = def.size;
    return Array.isArray(sz) && sz[0] === span && sz[1] === short && def.h === h;
  });
  const out = { wide2: pick(set.wide2, 2), wide1: pick(set.wide1, 1) };
  if (!out.wide2.length) {
    throw new Error(`错缝铺砖：目录中缺少可用的 2 格宽${h === 3 ? '砖（3001/3002/3003）' : '板（3020/3021/3022）'}，无法按长边优先铺满`);
  }
  if (!out.wide1.length) {
    throw new Error(`错缝铺砖：目录中缺少可用的 1 格宽${h === 3 ? '砖（3010/3622/3004/3005）' : '板（3710/3623/3023/3024）'}，无法保证奇数跨度铺满`);
  }
  return out;
}

/**
 * 精确分解条带长度：用零件梯子里的跨度把 len 恰好拆开，偏好「最长件最多、件数最少」。
 * 返回 [{ part, span }] 或 null（无解）。用 DP 而不是纯贪心——贪心在 len=5、梯子 {4,3,2} 时
 * 会先拿 4 再剩 1 格无解，而正确解是 3+2；len=9 时 4+3+2 优于 3+3+3。
 */
export function decomposeExact(len, ladder) {
  const best = new Array(len + 1).fill(null);
  best[0] = [];
  const score = (list) => list.reduce((acc, s) => acc + s.span * s.span, 0);
  const better = (a, b) => (score(a) > score(b)) || (score(a) === score(b) && a.length < b.length);
  for (let n = 1; n <= len; n++) {
    let win = null;
    for (const [part, span] of ladder) {
      if (span > n || !best[n - span]) continue;
      const cand = best[n - span].concat([{ part, span }]);
      if (!win || better(cand, win)) win = cand;
    }
    best[n] = win;
  }
  return best[len];
}

/** 条带切段：返回 [{ part, span, flip }]。flip=true 表示零件短边沿条带方向（用于 2 格宽条带的 1 格收尾）。 */
function bandSegments(len, width, lad) {
  if (width === 2) {
    if (len === 1) {
      // 2 格宽条带只剩 1 格：用 1×2 件横过来补（短边沿条带方向），否则必然留洞
      const two = lad.wide1.find(([, n]) => n === 2);
      if (!two) throw new Error('错缝铺砖：目录中缺少 1×2 件（3004 / 3023），无法补齐 2 格宽条带的 1 格收尾');
      return [{ part: two[0], span: 1, flip: true }];
    }
    const segs = decomposeExact(len, lad.wide2);
    if (!segs) throw new Error(`错缝铺砖：2 格宽条带长度 ${len} 无法用目录中的 2 格宽件精确铺满`);
    return segs.map((s) => ({ ...s, flip: false }));
  }
  // 1 格宽条带：**优先避免 1×1 收尾**。
  // decomposeExact 是最长优先，长度为奇数时必然留一个 1（如 5 = 4+1），而 1×1 件在层带边缘
  // 只能靠侧面贴合（上方往往没有零件压住），实测会在机腹末端留下一个未连接件。
  // 因此先尝试「所有段长 ≥ 2」的分解（5 = 3+2），只有确实无法避免时才退回允许 1。
  if (len >= 2) {
    const noUnit = lad.wide1.filter(([, n]) => n >= 2);
    if (noUnit.length) {
      const segsNoUnit = decomposeExact(len, noUnit);
      if (segsNoUnit) return segsNoUnit.map((s) => ({ ...s, flip: false }));
    }
  }
  const segs = decomposeExact(len, lad.wide1);
  if (!segs) throw new Error(`错缝铺砖：1 格宽条带长度 ${len} 无法用目录中的 1 格宽件精确铺满`);
  return segs.map((s) => ({ ...s, flip: false }));
}

/**
 * 矩形层铺砖（纯几何，不碰 builder）：返回 [{ part, rot, at: [x, y, z] }]。
 *   x0/z0/w/d  —— 矩形范围 [x0, x0+w) × [z0, z0+d)，整数格
 *   y          —— 层号（片，由调用方给）
 *   h          —— 层厚（3 = 砖，1 = 板）
 *   mainAxis   —— 'x'：零件长边沿 x，2 格宽条带沿 z 排列；'z'：长边沿 z，条带沿 x 排列
 * 算法（保证铺满、不重叠）：
 *   ① 交叉方向按 2 格切条带，奇数跨度时最后一条是 1 格宽（收边列）；
 *   ② 条带内沿长度方向精确分解成「最长件优先」的若干段；
 *   ③ 2 格宽条带只剩 1 格时用 1×2 件横铺收尾，绝不留下 1 格空洞。
 * 于是任意 w×d（1×1 / 3×3 / 5×4 / 6×5 / 9×7 …）都铺得满。
 */
export function tileRect({ x0, z0, w, d, y, h, mainAxis, ladders }) {
  if (!Number.isInteger(w) || !Number.isInteger(d) || w < 1 || d < 1) {
    throw new Error(`错缝铺砖：矩形尺寸必须是正整数格，收到 ${w}×${d}`);
  }
  if (mainAxis !== 'x' && mainAxis !== 'z') throw new Error(`错缝铺砖：mainAxis 只能是 'x' 或 'z'，收到 ${JSON.stringify(mainAxis)}`);
  if (!ladders || !ladders.wide2?.length || !ladders.wide1?.length) {
    throw new Error('错缝铺砖：缺少可用的零件梯子（内部错误：laddersFor 必须先按目录核验并返回 wide2/wide1）');
  }
  const lad = ladders;
  // along = 长边方向（条带延伸）；across = 条带排列方向
  const alongStart = mainAxis === 'x' ? x0 : z0;
  const alongLen = mainAxis === 'x' ? w : d;
  const acrossStart = mainAxis === 'x' ? z0 : x0;
  const acrossLen = mainAxis === 'x' ? d : w;
  const out = [];
  for (let c = 0; c < acrossLen; c += 2) {
    const width = Math.min(2, acrossLen - c);
    let down = 0;
    for (const seg of bandSegments(alongLen, width, lad)) {
      // 长边沿 mainAxis 时 rot=0（长边沿 x）；短边沿条带方向时整体旋转 90°
      const alongIsX = mainAxis === 'x';
      const rot = alongIsX ? (seg.flip ? 90 : 0) : (seg.flip ? 0 : 90);
      const at = alongIsX
        ? [alongStart + down, y, acrossStart + c]
        : [acrossStart + c, y, alongStart + down];
      out.push({ part: seg.part, rot, at });
      down += seg.span;
    }
  }
  return out;
}

/**
 * 任意多边形格集合的精确覆盖（回溯，确定性）：cells 为 "x,z" 键集合。
 * 用于 interlockedCross 的核内「扣除穿芯格位后的异形区域」——矩形铺砖算法处理不了这种形状。
 * 每步取扫描序（先 z 后 x）第一个未覆盖格，按「面积从大到小」尝试所有零件/朝向，失败回溯；
 * 1×1 件保证一定存在解，因此这里只会因目录缺件而抛错。
 */
export function coverCells({ cells, y, h, ladders }) {
  const lad = ladders;
  if (!lad || !lad.wide2?.length || !lad.wide1?.length) {
    throw new Error('错缝铺砖：缺少可用的零件梯子（内部错误：laddersFor 必须先按目录核验并返回 wide2/wide1）');
  }
  const shapes = [
    ...lad.wide2.map(([part, span]) => ({ part, long: span, short: 2 })),
    ...lad.wide1.map(([part, span]) => ({ part, long: span, short: 1 })),
  ].sort((a, b) => (b.long * b.short - a.long * a.short) || (b.long - a.long) || (a.short - b.short));
  const keys = [...cells].sort((k1, k2) => {
    const [x1, z1] = k1.split(',').map(Number), [x2, z2] = k2.split(',').map(Number);
    return (z1 - z2) || (x1 - x2);
  });
  const free = new Set(cells);
  const out = [];
  const dfs = () => {
    let key = null;
    for (const k of keys) if (free.has(k)) { key = k; break; }
    if (key === null) return true;
    const [x, z] = key.split(',').map(Number);
    for (const sh of shapes) {
      const rots = sh.long === sh.short ? [0] : [0, 90];
      for (const rot of rots) {
        const wd = rot === 0 ? sh.long : sh.short;
        const dp = rot === 0 ? sh.short : sh.long;
        const taken = [];
        let ok = true;
        for (let dx = 0; dx < wd && ok; dx++) {
          for (let dz = 0; dz < dp; dz++) {
            const k = `${x + dx},${z + dz}`;
            if (!free.has(k)) { ok = false; break; }
            taken.push(k);
          }
        }
        if (!ok) continue;
        for (const k of taken) free.delete(k);
        out.push({ part: sh.part, rot, at: [x, y, z] });
        if (dfs()) return true;
        out.pop();
        for (const k of taken) free.add(k);
      }
    }
    return false;
  };
  if (!dfs()) throw new Error(`错缝铺砖：核内异形区域（${cells.size} 格）无法用目录中的可用零件精确覆盖，请补齐 catalog/parts.json 中缺失的砖/板编号`);
  return out;
}

/**
 * 交错咬合十字的四条外臂几何（纯几何）：返回 [{ dir, box: { x0, x1, z0, z1 } }]。
 * 坐标约定与 diagonalQuad 完全一致：关于 x−cx = z−cz 与 x+z = cx+cz 两条 45° 对角轴闭合。
 *
 * center=5、coreSize=4（核 [3,7)）、armLength=2、armWidth=1、armOffset=1 时：
 *   +x 臂 x ∈ [6,9) z ∈ [5,6)   （穿入核内 1 格：核右边界 7，臂左端 6）
 *   -x 臂 x ∈ [1,4) z ∈ [4,5)
 *   +z 臂 x ∈ [5,6) z ∈ [6,9)
 *   -z 臂 x ∈ [4,5) z ∈ [1,4)
 */
export function crossArmBoxes({ cx, cz, coreSize, armLength, armWidth, armZ }) {
  const hs = coreSize / 2;
  const x1c = cx + hs;
  const len = armLength + 1;            // 穿芯层：多 1 格插进核内
  const base = { x0: x1c - 1, x1: x1c - 1 + len, z0: armZ, z1: armZ + armWidth };
  // 主轴镜像（x−cx = z−cz）：(x,z) → (cx+(z−cz), cz+(x−cx))
  const reflMain = (b) => ({ x0: cx + (b.z0 - cz), x1: cx + (b.z1 - cz), z0: cz + (b.x0 - cx), z1: cz + (b.x1 - cx) });
  // 副轴镜像（x+z = cx+cz）：(x,z) → (cx−(z−cz), cz−(x−cx))
  const reflAnti = (b) => ({ x0: cx - (b.z1 - cz), x1: cx - (b.z0 - cz), z0: cz - (b.x1 - cx), z1: cz - (b.x0 - cx) });
  const px = base;
  const pz = reflMain(base);
  const nx = reflAnti(pz);
  const nz = reflAnti(base);
  return [
    { dir: '+x', box: px },
    { dir: '+z', box: pz },
    { dir: '-x', box: nx },
    { dir: '-z', box: nz },
  ];
}

/** 全局单调递增的「错缝咬合组」编号（同一构建器内不重复即可；族标记只在本模型内比较） */
let interlockGroupCounter = 0;
export function nextInterlockGroup() {
  interlockGroupCounter += 1;
  return `ic${interlockGroupCounter}`;
}

