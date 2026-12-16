// 零件几何（参数化：支持 12 大类 152 种乐高零件 + 顶面凸点/侧面凸点/把柄/夹子/支架）与颜色。3D 展示和拼装图纸共用。
// JSON 导入带 type 属性：esbuild 打包与 node --test 直跑（test/ext-connectors.test.mjs）都能加载。
import * as THREE from 'three';
import { axisForPart, groupAngle } from '../core/group-axes.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import partsJson from '../../catalog/parts.json' with { type: 'json' };
import partsLdrawJson from '../../catalog/parts-ldraw.json' with { type: 'json' };
import colorsJson from '../../catalog/colors.json' with { type: 'json' };
import { localCells, partCenter, PLATE, mergeCatalogParts } from '../core/core.js';

// 精选目录优先决定零件身份，实测连接器继承自 LDraw 自动提取目录（见 mergeCatalogParts 注释）。
// 两处必须用同一个合并函数：查看器与校验器对「这个件怎么扣」的分歧会直接表现为「看图能装、实装不上」。
const _baseParts = mergeCatalogParts(partsLdrawJson.parts, partsJson.parts);
export const cat = {
  parts: (typeof window !== 'undefined' && window.__BRICK_CAT_PATCH__)
    ? { ..._baseParts, ...window.__BRICK_CAT_PATCH__ }
    : _baseParts,
  colors: colorsJson.colors,
};
export const colorOf = (code) => cat.colors[String(code)] || { hex: '#C8C8C8', zh: `颜色 ${code}` };
export const luminance = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

const G = 0.012;   // 零件之间留的缝
const clean = (g) => {
  const n = g.index ? g.toNonIndexed() : g;
  if (n.attributes.uv) n.deleteAttribute('uv');
  n.clearGroups();
  return n;
};
const box = (x0, x1, y0, y1, z0, z1) => {
  const g = new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0);
  g.translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
  return clean(g);
};
const stud = (x, z, y) => {
  const g = new THREE.CylinderGeometry(0.3, 0.3, 0.17, 24);
  g.translate(x, y + 0.085, z);
  return clean(g);
};
const sideStud = (x, y, z, face = '+z') => {
  const g = new THREE.CylinderGeometry(0.3, 0.3, 0.17, 20);
  if (face === '+z') { g.rotateX(Math.PI / 2); g.translate(x, y, z + 0.085); }
  else if (face === '-z') { g.rotateX(-Math.PI / 2); g.translate(x, y, z - 0.085); }
  else if (face === '+x') { g.rotateZ(-Math.PI / 2); g.translate(x + 0.085, y, z); }
  else if (face === '-x') { g.rotateZ(Math.PI / 2); g.translate(x - 0.085, y, z); }
  return clean(g);
};
const prism = (pts, sx) => {
  const g = new THREE.ExtrudeGeometry(new THREE.Shape(pts.map(([z, y]) => new THREE.Vector2(z, y))), { depth: sx - 2 * G, bevelEnabled: false });
  g.rotateY(-Math.PI / 2);
  g.translate((sx - 2 * G) / 2, 0, 0);
  return clean(g);
};
const flatPoly = (pts, h) => {
  const g = new THREE.ExtrudeGeometry(new THREE.Shape(pts.map(([x, z]) => new THREE.Vector2(x, -z))), { depth: h, bevelEnabled: false });
  g.rotateX(-Math.PI / 2);
  return clean(g);
};

/**
 * 带有底部空腔与抗凸点管/销的真实砖体/板体结构。
 * 顶部 ceiling + 4 周壁 + (底面 y=0 完全镂空) + (2x2以上管腔 / 1xN中心销)。
 */
function hollowBrickBody(d, sx, sz, H, hx, hz) {
  const parts = [];
  const t_top = Math.min(0.08, H * 0.25);
  const w = 0.08;
  const yTop = H - 0.004;
  const yCeil = yTop - t_top;

  // 1. 顶面顶板
  parts.push(box(-hx + G, hx - G, yCeil, yTop, -hz + G, hz - G));

  // 2. 四周物理外壁（底面 y=0 开放形成空腔）
  parts.push(box(-hx + G, hx - G, 0, yCeil, hz - G - w, hz - G));
  parts.push(box(-hx + G, hx - G, 0, yCeil, -hz + G, -hz + G + w));
  parts.push(box(-hx + G, -hx + G + w, 0, yCeil, -hz + G + w, hz - G - w));
  parts.push(box(hx - G - w, hx - G, 0, yCeil, -hz + G + w, hz - G - w));

  // 3. 空腔内部抗凸点管或中心插销
  const h_inner = yCeil;
  if (h_inner > 0.05) {
    if (sx >= 2 && sz >= 2) {
      const rOut = 0.3255;
      const rIn = 0.24;
      for (let i = 0; i <= sx - 2; i++) {
        for (let k = 0; k <= sz - 2; k++) {
          const cx = i - hx + 1.0;
          const cz = k - hz + 1.0;
          const outerC = new THREE.CylinderGeometry(rOut, rOut, h_inner, 16, 1, true);
          outerC.translate(cx, h_inner / 2, cz);
          const innerC = new THREE.CylinderGeometry(rIn, rIn, h_inner, 16, 1, true);
          innerC.translate(cx, h_inner / 2, cz);
          const ring = new THREE.RingGeometry(rIn, rOut, 16);
          ring.rotateX(Math.PI / 2);
          ring.translate(cx, 0, cz);
          parts.push(clean(outerC), clean(innerC), clean(ring));
        }
      }
    } else if (sx === 1 && sz >= 2) {
      for (let k = 0; k <= sz - 2; k++) {
        const cz = k - hz + 1.0;
        const pin = new THREE.CylinderGeometry(0.15, 0.15, h_inner, 12);
        pin.translate(0, h_inner / 2, cz);
        parts.push(clean(pin));
      }
    } else if (sz === 1 && sx >= 2) {
      for (let i = 0; i <= sx - 2; i++) {
        const cx = i - hx + 1.0;
        const pin = new THREE.CylinderGeometry(0.15, 0.15, h_inner, 12);
        pin.translate(cx, h_inner / 2, 0);
        parts.push(clean(pin));
      }
    }
  }
  return parts;
}

/**
 * 带有底部空腔与抗凸点管/加强肋的真实斜坡/弧面斜面体结构。
 * 左右侧壁 + 前后侧壁 + 倾斜/弯曲顶盖 + (底面 y=0 完全镂空) + (2x2以上管腔 / 1xN中心肋销)。
 */
function hollowSlopeBody(d, sx, sz, H, hx, hz, pts, lip) {
  const parts = [];
  const w = 0.08;
  const gLeft = new THREE.ExtrudeGeometry(new THREE.Shape(pts.map(([z, y]) => new THREE.Vector2(z, y))), { depth: w, bevelEnabled: false });
  gLeft.rotateY(-Math.PI / 2);
  gLeft.translate(-hx + G + w, 0, 0);
  parts.push(clean(gLeft));

  const gRight = new THREE.ExtrudeGeometry(new THREE.Shape(pts.map(([z, y]) => new THREE.Vector2(z, y))), { depth: w, bevelEnabled: false });
  gRight.rotateY(-Math.PI / 2);
  gRight.translate(hx - G, 0, 0);
  parts.push(clean(gRight));

  const x0 = -hx + G + w, x1 = hx - G - w;
  if (x1 > x0) {
    const depthX = x1 - x0;
    const backLip = d.kind === 'ridge' ? lip : H - 0.004;
    const gBack = box(x0, x1, 0, backLip, -hz + G, -hz + G + w);
    parts.push(gBack);

    const gFront = box(x0, x1, 0, lip, hz - G - w, hz - G);
    parts.push(gFront);

    const upperPts = pts.slice(2);
    const innerPts = upperPts.map(([z, y]) => [z, Math.max(lip - w, y - w)]).reverse();
    const roofPts = [...upperPts, ...innerPts];
    const gRoof = new THREE.ExtrudeGeometry(new THREE.Shape(roofPts.map(([z, y]) => new THREE.Vector2(z, y))), { depth: depthX, bevelEnabled: false });
    gRoof.rotateY(-Math.PI / 2);
    gRoof.translate(x1, 0, 0);
    parts.push(clean(gRoof));
  }

  if (sx >= 2 && sz >= 2) {
    const rOut = 0.3255, rIn = 0.24;
    for (let i = 0; i <= sx - 2; i++) {
      for (let k = 0; k <= sz - 2; k++) {
        const cx = i - hx + 1.0;
        const cz = k - hz + 1.0;
        const frac = Math.max(0.2, 1 - (cz + hz) / (2 * hz));
        const h_inner = Math.max(0.15, (H - 0.004 - w) * frac);
        const outerC = new THREE.CylinderGeometry(rOut, rOut, h_inner, 16, 1, true);
        outerC.translate(cx, h_inner / 2, cz);
        const innerC = new THREE.CylinderGeometry(rIn, rIn, h_inner, 16, 1, true);
        innerC.translate(cx, h_inner / 2, cz);
        const ring = new THREE.RingGeometry(rIn, rOut, 16);
        ring.rotateX(Math.PI / 2);
        ring.translate(cx, 0, cz);
        parts.push(clean(outerC), clean(innerC), clean(ring));
      }
    }
  } else if (sx === 1 && sz >= 2) {
    for (let k = 0; k <= sz - 2; k++) {
      const cz = k - hz + 1.0;
      const frac = Math.max(0.2, 1 - (cz + hz) / (2 * hz));
      const h_inner = Math.max(0.15, (H - 0.004 - w) * frac);
      const pin = new THREE.CylinderGeometry(0.15, 0.15, h_inner, 12);
      pin.translate(0, h_inner / 2, cz);
      parts.push(clean(pin));
    }
  } else if (sz === 1 && sx >= 2) {
    for (let i = 0; i <= sx - 2; i++) {
      const cx = i - hx + 1.0;
      const h_inner = Math.max(0.15, (H - 0.004 - w) * 0.5);
      const pin = new THREE.CylinderGeometry(0.15, 0.15, h_inner, 12);
      pin.translate(cx, h_inner / 2, 0);
      parts.push(clean(pin));
    }
  }
  return parts;
}

/**
 * 科技插销孔通孔套管与两端倒角环。
 */
function technicHolePieces(d, sx, sz, H, hx, hz) {
  const parts = [];
  const holePositions = [];
  if (Array.isArray(d.holes)) {
    for (const h of d.holes) {
      if (Array.isArray(h) && h.length >= 3) {
        // h[1] 由 toLocal 计算，单位已是格（与 sx/sz/H 同为格坐标系，1 格 = 20 LDU = 2.5 片）
        holePositions.push({ x: h[0], y: h[1], z: h[2], axis: h[3] || 'z' });
      }
    }
  } else if (typeof d.holes === 'number' && d.holes > 0) {
    const n = d.holes;
    const y = Math.min(H * 0.5, 1.45 * PLATE);
    if (sz === 1) {
      if (sx === 1) holePositions.push({ x: 0, y, z: 0, axis: 'z' });
      else if (sx === 2 && n === 1) holePositions.push({ x: 0, y, z: 0, axis: 'z' });
      else if (sx === 2 && n === 2) { holePositions.push({ x: -0.5, y, z: 0, axis: 'z' }, { x: 0.5, y, z: 0, axis: 'z' }); }
      else {
        const span = sx - 1;
        const step = span / (n - 1 || 1);
        for (let i = 0; i < n; i++) holePositions.push({ x: -span / 2 + i * step, y, z: 0, axis: 'z' });
      }
    }
  }
  for (const hp of holePositions) {
    const rIn = 0.24, rOut = 0.32;
    const len = (hp.axis === 'x' ? sx : sz) - 2 * G + 0.002;
    const sleeve = new THREE.CylinderGeometry(rIn, rIn, len, 16, 1, true);
    if (hp.axis === 'z') sleeve.rotateX(Math.PI / 2);
    else if (hp.axis === 'x') sleeve.rotateZ(Math.PI / 2);
    sleeve.translate(hp.x, hp.y, hp.z);
    parts.push(clean(sleeve));
    for (const sgn of [1, -1]) {
      const ring = new THREE.RingGeometry(rIn, rOut, 16);
      if (hp.axis === 'z') {
        ring.translate(hp.x, hp.y, hp.z + sgn * (sz / 2 - G));
      } else if (hp.axis === 'x') {
        ring.rotateY(Math.PI / 2);
        ring.translate(hp.x + sgn * (sx / 2 - G), hp.y, hp.z);
      } else {
        ring.rotateX(Math.PI / 2);
        ring.translate(hp.x, hp.y + sgn * (H / 2 - G), hp.z);
      }
      parts.push(clean(ring));
    }
  }
  return parts;
}

/**
 * 任意子盒 [x0, x1, y0, y1, z0, z1]（格坐标，y 已乘 PLATE）的底部镂空壳体。
 * 用于多盒分解件（d.boxes）、拱门支腿、车灯砖主体等局部带下腔的块体。
 */
function hollowBoxPiece(x0, x1, y0, y1, z0, z1) {
  const sx = x1 - x0, sz = z1 - z0, bH = y1 - y0;
  const yTop = y1 - 0.004;
  // y0=0 贴地子盒即便厚度只有 0.25 片（bH=0.10）也保留底部凹腔，避免车底盘/树桩等底座退化为实心平板
  const minHollowH = y0 <= 0.01 ? 0.06 : 0.1;
  if (bH <= minHollowH || sx <= 0.22 || sz <= 0.22) {
    return [box(x0 + G, x1 - G, y0, Math.max(y0 + 0.02, yTop), z0 + G, z1 - G)];
  }
  const parts = [];
  const t_top = Math.min(0.08, bH * (bH <= 0.16 ? 0.35 : 0.25));
  const w = 0.08;
  const yCeil = yTop - t_top;
  parts.push(box(x0 + G, x1 - G, yCeil, yTop, z0 + G, z1 - G));
  parts.push(box(x0 + G, x1 - G, y0, yCeil, z1 - G - w, z1 - G));
  parts.push(box(x0 + G, x1 - G, y0, yCeil, z0 + G, z0 + G + w));
  parts.push(box(x0 + G, x0 + G + w, y0, yCeil, z0 + G + w, z1 - G - w));
  parts.push(box(x1 - G - w, x1 - G, y0, yCeil, z0 + G + w, z1 - G - w));
  const h_inner = yCeil - y0;
  if (y0 <= 0.01 && h_inner > 0.05) {
    const isx = Math.round(sx), isz = Math.round(sz);
    if (isx >= 2 && isz >= 2) {
      const rOut = 0.3255, rIn = 0.24;
      for (let i = 0; i <= isx - 2; i++) {
        for (let k = 0; k <= isz - 2; k++) {
          const cx = x0 + i + 1.0, cz = z0 + k + 1.0;
          const outerC = new THREE.CylinderGeometry(rOut, rOut, h_inner, 16, 1, true);
          outerC.translate(cx, y0 + h_inner / 2, cz);
          const innerC = new THREE.CylinderGeometry(rIn, rIn, h_inner, 16, 1, true);
          innerC.translate(cx, y0 + h_inner / 2, cz);
          const ring = new THREE.RingGeometry(rIn, rOut, 16);
          ring.rotateX(Math.PI / 2);
          ring.translate(cx, y0, cz);
          parts.push(clean(outerC), clean(innerC), clean(ring));
        }
      }
    } else if (isx === 1 && isz >= 2) {
      const cx = (x0 + x1) / 2;
      for (let k = 0; k <= isz - 2; k++) {
        const cz = z0 + k + 1.0;
        const pin = new THREE.CylinderGeometry(0.15, 0.15, h_inner, 12);
        pin.translate(cx, y0 + h_inner / 2, cz);
        parts.push(clean(pin));
      }
    } else if (isz === 1 && isx >= 2) {
      const cz = (z0 + z1) / 2;
      for (let i = 0; i <= isx - 2; i++) {
        const cx = x0 + i + 1.0;
        const pin = new THREE.CylinderGeometry(0.15, 0.15, h_inner, 12);
        pin.translate(cx, y0 + h_inner / 2, cz);
        parts.push(clean(pin));
      }
    }
  }
  return parts;
}

function hollowMultiBoxes(d, sx, sz, H, hx, hz) {
  const posBoxes = Array.isArray(d.boxes) ? d.boxes.filter((b) => Array.isArray(b) && b.length === 6 && b[3] > 0 && b[2] >= 0) : [];
  if (posBoxes.length > 0 && (posBoxes.length > 1 || posBoxes.some((b) => b[2] > 0 || b[3] < d.h))) {
    const out = [];
    for (const [bx0, bx1, by0, by1, bz0, bz1] of posBoxes) {
      out.push(...hollowBoxPiece(bx0, bx1, by0 * PLATE, by1 * PLATE, bz0, bz1));
    }
    return out;
  }
  return hollowBrickBody(d, sx, sz, H, hx, hz);
}

/**
 * 拱形跨中与镂空双端支腿（用于拱门与无 d.boxes 轮拱挡泥板，避免退化为整块实心方砖）。
 */
function archedBody(sx, sz, H, hx, hz, axis = 'x') {
  const parts = [];
  const yTop = H - 0.004, w = 0.08;
  const yCrown = Math.max(PLATE, H - PLATE);
  const ySpring = Math.min(PLATE, yCrown * 0.45);
  const segs = 12;
  const buildCurve = (halfSpan) => {
    const pts = [];
    for (let s = 0; s <= segs; s++) {
      const t = (s / segs) * Math.PI;
      pts.push([-halfSpan * Math.cos(t), ySpring + (yCrown - ySpring) * Math.sin(t)]);
    }
    return pts;
  };
  if (axis === 'z') {
    parts.push(
      ...hollowBoxPiece(-hx, hx, 0, H, -hz, -hz + 1),
      ...hollowBoxPiece(-hx, hx, 0, H, hz - 1, hz)
    );
    const halfSpan = hz - 1;
    if (halfSpan > 0.05) {
      const archPts = buildCurve(halfSpan);
      const spandrelPts = [...archPts, [halfSpan, yTop], [-halfSpan, yTop]];
      const shape = new THREE.Shape(spandrelPts.map(([z, y]) => new THREE.Vector2(z, y)));
      const gLeft = new THREE.ExtrudeGeometry(shape, { depth: w, bevelEnabled: false });
      gLeft.rotateY(-Math.PI / 2);
      gLeft.translate(-hx + G + w, 0, 0);
      const gRight = new THREE.ExtrudeGeometry(shape, { depth: w, bevelEnabled: false });
      gRight.rotateY(-Math.PI / 2);
      gRight.translate(hx - G, 0, 0);
      parts.push(clean(gLeft), clean(gRight));
      parts.push(box(-hx + G + w, hx - G - w, yTop - w, yTop, -halfSpan, halfSpan));
      const innerDepth = Math.max(0.02, 2 * (hx - G - w));
      const ribPts = [
        ...archPts,
        ...archPts.slice().reverse().map(([az, ay]) => [az, Math.min(yTop, ay + w)]),
      ];
      const gVault = new THREE.ExtrudeGeometry(new THREE.Shape(ribPts.map(([z, y]) => new THREE.Vector2(z, y))), { depth: innerDepth, bevelEnabled: false });
      gVault.rotateY(-Math.PI / 2);
      gVault.translate(hx - G - w, 0, 0);
      parts.push(clean(gVault));
    }
    return parts;
  }
  parts.push(
    ...hollowBoxPiece(-hx, -hx + 1, 0, H, -hz, hz),
    ...hollowBoxPiece(hx - 1, hx, 0, H, -hz, hz)
  );
  const halfSpan = hx - 1;
  if (halfSpan > 0.05) {
    const archPts = buildCurve(halfSpan);
    const spandrelPts = [...archPts, [halfSpan, yTop], [-halfSpan, yTop]];
    const shape = new THREE.Shape(spandrelPts.map(([x, y]) => new THREE.Vector2(x, y)));
    const gFront = new THREE.ExtrudeGeometry(shape, { depth: w, bevelEnabled: false });
    gFront.translate(0, 0, hz - G - w);
    const gBack = new THREE.ExtrudeGeometry(shape, { depth: w, bevelEnabled: false });
    gBack.translate(0, 0, -hz + G);
    parts.push(clean(gFront), clean(gBack));
    // 拱顶顶板与弧形下表面内拱壁
    parts.push(box(-halfSpan, halfSpan, yTop - w, yTop, -hz + G + w, hz - G - w));
    const innerDepth = Math.max(0.02, 2 * (hz - G - w));
    const ribPts = [
      ...archPts,
      ...archPts.slice().reverse().map(([ax, ay]) => [ax, Math.min(yTop, ay + w)]),
    ];
    const gVault = new THREE.ExtrudeGeometry(new THREE.Shape(ribPts.map(([x, y]) => new THREE.Vector2(x, y))), { depth: innerDepth, bevelEnabled: false });
    gVault.translate(0, 0, -hz + G + w);
    parts.push(clean(gVault));
  }
  return parts;
}

const cache = new Map();
/** { main, glass, edges }，本地坐标：占地中心在原点，底面 y=0 */
export function partGeometry(id) {
  if (cache.has(id)) return cache.get(id);
  const d = cat.parts[id], [sx, sz] = d.size, H = d.h * PLATE, hx = sx / 2, hz = sz / 2, list = [], glass = [];
  const studsOnTop = (y) => {
    if (d.tile || d.noTopStuds || d.studs === 0) return;
    if (d.centerStuds) {
      for (const [cx, cz] of d.centerStuds) list.push(stud(cx, cz, y));
      return;
    }
    for (const c of localCells(d)) if (c.stud) list.push(stud(c.lx, c.lz, y));
  };

  if (id === '4274') {
    // 科技蓝销 1/2 销轴 + 中央圆环凸台 + 侧凸点（真实销体造型，禁止生成空心方块方砖体）
    const collar = new THREE.CylinderGeometry(0.2, 0.2, 0.08, 24);
    collar.rotateZ(Math.PI / 2);
    collar.translate(0, 0.2, 0);
    list.push(clean(collar));
  } else if (d.kind === 'wheel' || d.wheel || d.category === 'wheel' || ((d.kind === 'technic' || d.kind === 'other') && (d.name && (/\b(wheel|tyre|tire|rim)\b/i.test(d.name))))) {
    // 轮胎与轮毂参数化造型（告别实心长方体方块）
    const isTyre = d.wheel?.role === 'tyre' || (d.name && /\b(tyre|tire)\b/i.test(d.name));
    const axis = d.wheel?.axis || (sz < sx ? 'z' : (sx < sz ? 'x' : 'z'));
    const cy = (d.wheel?.cy !== undefined ? d.wheel.cy : (d.h / 2)) * PLATE;
    const maxR = Math.max(0.4, (axis === 'z' ? hx : hz));
    const rOut = Math.max(0.4, Number(d.wheel?.outer) || maxR);
    const rIn = Math.max(0.15, Number(d.wheel?.bore) || (isTyre ? rOut * 0.65 : 0.24));
    const depth = Math.max(0.2, (axis === 'z' ? (sz - 2 * G) : (sx - 2 * G)));

    if (isTyre) {
      const outerC = new THREE.CylinderGeometry(rOut, rOut, depth, 28, 1, true);
      const innerC = new THREE.CylinderGeometry(rIn, rIn, depth, 24, 1, true);
      const frontRing = new THREE.RingGeometry(rIn, rOut, 28);
      const backRing = new THREE.RingGeometry(rIn, rOut, 28);
      frontRing.translate(0, 0, depth / 2);
      backRing.rotateX(Math.PI);
      backRing.translate(0, 0, -depth / 2);

      const tyreGroup = [outerC, innerC, frontRing, backRing];
      for (const g of tyreGroup) {
        if (axis === 'z') {
          g.rotateX(Math.PI / 2);
          g.translate(0, cy, 0);
        } else {
          g.rotateZ(Math.PI / 2);
          g.translate(0, cy, 0);
        }
        list.push(clean(g));
      }
    } else {
      const outerC = new THREE.CylinderGeometry(rOut, rOut, depth, 28, 1, true);
      const hubR = Math.max(0.2, rIn);
      const hubIn = 0.12;
      const hubC = new THREE.CylinderGeometry(hubR, hubR, depth, 16, 1, true);
      const hubHole = new THREE.CylinderGeometry(hubIn, hubIn, depth, 12, 1, true);
      const frontFace = new THREE.RingGeometry(hubIn, rOut, 28);
      frontFace.translate(0, 0, depth / 2);
      const backRing = new THREE.RingGeometry(rIn, rOut, 28);
      backRing.rotateX(Math.PI);
      backRing.translate(0, 0, -depth / 2);

      const rimGroup = [outerC, hubC, hubHole, frontFace, backRing];
      for (const g of rimGroup) {
        if (axis === 'z') {
          g.rotateX(Math.PI / 2);
          g.translate(0, cy, 0);
        } else {
          g.rotateZ(Math.PI / 2);
          g.translate(0, cy, 0);
        }
        list.push(clean(g));
      }
    }
  } else if (d.kind === 'brick' || d.kind === 'plate' || d.kind === 'tile' || d.kind === 'jumper' || d.kind === 'technic') {
    list.push(...hollowMultiBoxes(d, sx, sz, H, hx, hz));
    if (d.grille) {
      for (let i = -3; i <= 3; i++) list.push(box(i * (sx / 8) - 0.04, i * (sx / 8) + 0.04, H - 0.04, H + 0.01, -hz + 0.06, hz - 0.06));
    }
    studsOnTop(H - 0.004);
    if (d.kind === 'technic' || d.holes) {
      list.push(...technicHolePieces(d, sx, sz, H, hx, hz));
    }
  } else if (d.kind === 'pinplate') {
    list.push(...hollowBrickBody(d, sx, sz, H, hx, hz));
    studsOnTop(H - 0.004);
    for (const sgn of [1, -1]) {
      const ear = new THREE.CylinderGeometry(0.48, 0.48, H - 0.004, 24);
      ear.translate(0, (H - 0.004) / 2, sgn * (hz + 0.35));
      list.push(clean(ear));
      const rim = new THREE.CylinderGeometry(0.26, 0.26, H + 0.02, 20);
      rim.translate(0, H / 2, sgn * (hz + 0.35));
      list.push(clean(rim));
    }
  } else if (d.kind === 'corner') {
    const t_top = Math.min(0.08, H * 0.25), w = 0.08, yTop = H - 0.004, yCeil = yTop - t_top;
    // L 型顶盖
    list.push(
      box(-hx + G, hx - G, yCeil, yTop, -hz + G, 0),
      box(-hx + G, -G, yCeil, yTop, 0, hz - G)
    );
    // L 型 6 段外沿周壁（底面 y=0 开放形成 L 型底腔）
    list.push(
      box(-hx + G, hx - G, 0, yCeil, -hz + G, -hz + G + w),
      box(-hx + G, -hx + G + w, 0, yCeil, -hz + G + w, hz - G - w),
      box(hx - G - w, hx - G, 0, yCeil, -hz + G + w, -G - w),
      box(-hx + G + w, -G - w, 0, yCeil, hz - G - w, hz - G),
      box(-G - w, hx - G, 0, yCeil, -G - w, -G),
      box(-G - w, -G, 0, yCeil, -G, hz - G)
    );
    if (yCeil > 0.05) {
      for (const [px, pz] of [[-hx + 1, -hz + 0.5], [-hx + 0.5, -hz + 1]]) {
        const pin = new THREE.CylinderGeometry(0.15, 0.15, yCeil, 12);
        pin.translate(px, yCeil / 2, pz);
        list.push(clean(pin));
      }
    }
    studsOnTop(H - 0.004);
  } else if (d.kind === 'round') {
    const r = hx - G;
    const yTop = H - 0.004;
    const t_top = Math.min(0.08, H * 0.25);
    const yCeil = yTop - t_top;
    const hasUnderside = Boolean(d.antistudCenter)
      || Boolean(d.receptors?.some((r) => r.kind === 'antistud'))
      || !(Array.isArray(d.antistudCells) && d.antistudCells.length === 0);
    if (Array.isArray(d.boxes) && d.boxes.length > 1 && (!hasUnderside || sx !== sz || yCeil <= 0.05)) {
      list.push(...hollowMultiBoxes(d, sx, sz, H, hx, hz));
    } else if (hasUnderside && yCeil > 0.05) {
      if (sx >= 2 && sz >= 2) {
        // 2x2及以上圆件：外壁中空 + 中心抗凸点管（四边容纳凸点）
        const rWallIn = r - 0.08;
        const outerC = new THREE.CylinderGeometry(r, r, yTop, 28, 1, true);
        outerC.translate(0, yTop / 2, 0);
        const innerWallC = new THREE.CylinderGeometry(rWallIn, rWallIn, yCeil, 28, 1, true);
        innerWallC.translate(0, yCeil / 2, 0);
        const topCap = new THREE.CircleGeometry(r, 28);
        topCap.rotateX(-Math.PI / 2);
        topCap.translate(0, yTop, 0);
        const botRing = new THREE.RingGeometry(rWallIn, r, 28);
        botRing.rotateX(Math.PI / 2);
        botRing.translate(0, 0, 0);
        // 中心抗凸点内管
        const rOut = 0.3255, rIn = 0.24;
        const tubeOut = new THREE.CylinderGeometry(rOut, rOut, yCeil, 16, 1, true);
        tubeOut.translate(0, yCeil / 2, 0);
        const tubeIn = new THREE.CylinderGeometry(rIn, rIn, yCeil, 16, 1, true);
        tubeIn.translate(0, yCeil / 2, 0);
        const tubeRing = new THREE.RingGeometry(rIn, rOut, 16);
        tubeRing.rotateX(Math.PI / 2);
        tubeRing.translate(0, 0, 0);
        const innerCeil = new THREE.CircleGeometry(rWallIn, 28);
        innerCeil.rotateX(Math.PI / 2);
        innerCeil.translate(0, yCeil, 0);
        list.push(clean(outerC), clean(innerWallC), clean(topCap), clean(botRing), clean(tubeOut), clean(tubeIn), clean(tubeRing), clean(innerCeil));
      } else {
        // 1x1 圆件：壁厚 0.08，内腔半径 r - 0.08（约 0.408），可扣合半径 0.3 的标准凸点
        const rIn = Math.max(0.31, r - 0.08);
        const outerC = new THREE.CylinderGeometry(r, r, yTop, 28, 1, true);
        outerC.translate(0, yTop / 2, 0);
        const innerC = new THREE.CylinderGeometry(rIn, rIn, yCeil, 20, 1, true);
        innerC.translate(0, yCeil / 2, 0);
        const topCap = new THREE.CircleGeometry(r, 28);
        topCap.rotateX(-Math.PI / 2);
        topCap.translate(0, yTop, 0);
        const botRing = new THREE.RingGeometry(rIn, r, 28);
        botRing.rotateX(Math.PI / 2);
        botRing.translate(0, 0, 0);
        const innerCeil = new THREE.CircleGeometry(rIn, 20);
        innerCeil.rotateX(Math.PI / 2);
        innerCeil.translate(0, yCeil, 0);
        list.push(clean(outerC), clean(innerC), clean(topCap), clean(botRing), clean(innerCeil));
      }
    } else {
      const cyl = new THREE.CylinderGeometry(r, r, yTop, 28);
      cyl.translate(0, yTop / 2, 0);
      list.push(clean(cyl));
    }
    if (d.fluted) {
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4, rib = new THREE.BoxGeometry(0.05, H - 0.08, 0.05);
        rib.rotateY(a);
        rib.translate(Math.cos(a) * (r - 0.01), (H - 0.004) / 2, Math.sin(a) * (r - 0.01));
        list.push(clean(rib));
      }
    }
    studsOnTop(H - 0.004);
  } else if (d.kind === 'cone') {
    const rBot = hx - G, yTop = H - 0.004;
    const isBig = sx >= 2 && sz >= 2;
    const rTop = isBig ? 0.5 - G : 0.34;
    const outerC = new THREE.CylinderGeometry(rTop, rBot, yTop, 28, 1, true);
    outerC.translate(0, yTop / 2, 0);
    const topCap = new THREE.CircleGeometry(rTop, 28);
    topCap.rotateX(-Math.PI / 2);
    topCap.translate(0, yTop, 0);
    list.push(clean(outerC), clean(topCap));

    if (isBig) {
      // 2x2及以上圆锥（如 3942c）：中空底腔，壁厚 0.08，中心抗凸点管可容纳 4 凸点
      const rWallIn = rBot - 0.08;
      const yCeil = Math.min(yTop - 0.08, 1.2);
      const innerC = new THREE.CylinderGeometry(rWallIn, rWallIn, yCeil, 28, 1, true);
      innerC.translate(0, yCeil / 2, 0);
      const innerCeil = new THREE.CircleGeometry(rWallIn, 28);
      innerCeil.rotateX(Math.PI / 2);
      innerCeil.translate(0, yCeil, 0);
      const botRing = new THREE.RingGeometry(rWallIn, rBot, 28);
      botRing.rotateX(Math.PI / 2);
      botRing.translate(0, 0, 0);
      const rOut = 0.3255, rIn = 0.24;
      const tubeOut = new THREE.CylinderGeometry(rOut, rOut, yCeil, 16, 1, true);
      tubeOut.translate(0, yCeil / 2, 0);
      const tubeIn = new THREE.CylinderGeometry(rIn, rIn, yCeil, 16, 1, true);
      tubeIn.translate(0, yCeil / 2, 0);
      const tubeRing = new THREE.RingGeometry(rIn, rOut, 16);
      tubeRing.rotateX(Math.PI / 2);
      tubeRing.translate(0, 0, 0);
      list.push(clean(innerC), clean(innerCeil), clean(botRing), clean(tubeOut), clean(tubeIn), clean(tubeRing));
    } else {
      // 1x1 圆锥（如 4589b）：内腔半径 0.31，容纳单凸点
      const rIn = 0.31;
      const yCeil = Math.min(yTop - 0.08, 0.7);
      const innerC = new THREE.CylinderGeometry(rIn, rIn, yCeil, 20, 1, true);
      innerC.translate(0, yCeil / 2, 0);
      const innerCeil = new THREE.CircleGeometry(rIn, 20);
      innerCeil.rotateX(Math.PI / 2);
      innerCeil.translate(0, yCeil, 0);
      const botRing = new THREE.RingGeometry(rIn, rBot, 28);
      botRing.rotateX(Math.PI / 2);
      botRing.translate(0, 0, 0);
      list.push(clean(innerC), clean(innerCeil), clean(botRing));
    }
    if (!d.tile && !d.noTopStuds && d.studs !== 0) {
      if (Array.isArray(d.studCells)) studsOnTop(yTop);
      else list.push(stud(0, 0, yTop));
    }
  } else if (d.kind === 'dome') {
    const r = hx - G, yTop = H - 0.004, yCyl = H * 0.4;
    const rWallIn = r - 0.08, yCeil = Math.min(yTop - 0.08, yCyl + 0.2);
    const outerC = new THREE.CylinderGeometry(r, r, yCyl, 28, 1, true);
    outerC.translate(0, yCyl / 2, 0);
    const sph = new THREE.SphereGeometry(r, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2);
    sph.scale(1, (H * 0.6) / r, 1);
    sph.translate(0, yCyl, 0);
    const innerC = new THREE.CylinderGeometry(rWallIn, rWallIn, yCeil, 28, 1, true);
    innerC.translate(0, yCeil / 2, 0);
    const innerCeil = new THREE.CircleGeometry(rWallIn, 28);
    innerCeil.rotateX(Math.PI / 2);
    innerCeil.translate(0, yCeil, 0);
    const botRing = new THREE.RingGeometry(rWallIn, r, 28);
    botRing.rotateX(Math.PI / 2);
    botRing.translate(0, 0, 0);
    list.push(clean(outerC), clean(sph), clean(innerC), clean(innerCeil), clean(botRing));
    if (sx >= 2 && sz >= 2) {
      const rOut = 0.3255, rIn = 0.24;
      const tubeOut = new THREE.CylinderGeometry(rOut, rOut, yCeil, 16, 1, true);
      tubeOut.translate(0, yCeil / 2, 0);
      const tubeIn = new THREE.CylinderGeometry(rIn, rIn, yCeil, 16, 1, true);
      tubeIn.translate(0, yCeil / 2, 0);
      const tubeRing = new THREE.RingGeometry(rIn, rOut, 16);
      tubeRing.rotateX(Math.PI / 2);
      tubeRing.translate(0, 0, 0);
      list.push(clean(tubeOut), clean(tubeIn), clean(tubeRing));
    }
  } else if (d.kind === 'dish') {
    const r = hx - G, rTop = 0.4, yTop = H - 0.004, w = 0.08;
    const rInnerBot = Math.max(rTop + 0.04, r - w);
    const rInnerTop = Math.max(0.33, rTop - w * 0.5);
    const yCeil = Math.max(0.08, yTop - w);
    const outerC = new THREE.CylinderGeometry(rTop, r, yTop, 28, 1, true);
    outerC.translate(0, yTop / 2, 0);
    const topCap = new THREE.CircleGeometry(rTop, 28);
    topCap.rotateX(-Math.PI / 2);
    topCap.translate(0, yTop, 0);
    const botRing = new THREE.RingGeometry(rInnerBot, r, 28);
    botRing.rotateX(Math.PI / 2);
    botRing.translate(0, 0, 0);
    const innerC = new THREE.CylinderGeometry(rInnerTop, rInnerBot, yCeil, 28, 1, true);
    innerC.translate(0, yCeil / 2, 0);
    const innerCeil = new THREE.CircleGeometry(rInnerTop, 28);
    innerCeil.rotateX(Math.PI / 2);
    innerCeil.translate(0, yCeil, 0);
    const rOut = 0.3255, rIn = 0.24;
    const tubeOut = new THREE.CylinderGeometry(rOut, rOut, yCeil, 16, 1, true);
    tubeOut.translate(0, yCeil / 2, 0);
    const tubeIn = new THREE.CylinderGeometry(rIn, rIn, yCeil, 16, 1, true);
    tubeIn.translate(0, yCeil / 2, 0);
    const tubeRing = new THREE.RingGeometry(rIn, rOut, 16);
    tubeRing.rotateX(Math.PI / 2);
    tubeRing.translate(0, 0, 0);
    list.push(clean(outerC), clean(topCap), clean(botRing), clean(innerC), clean(innerCeil), clean(tubeOut), clean(tubeIn), clean(tubeRing));
    if (!d.tile && !d.noTopStuds && d.studs !== 0) {
      if (Array.isArray(d.studCells)) studsOnTop(H - 0.004);
      else list.push(stud(0, 0, H - 0.004));
    }
  } else if (d.kind === 'cslope' || (d.category === 'slope' && d.name && /curved/i.test(d.name))) {
    const hasTopStuds = Boolean(d.backStuds || (Array.isArray(d.studCells) && d.studCells.length));
    const lip = 0.18, pts = [[-hz + G, 0], [hz - G, 0], [hz - G, lip]];
    for (let i = 1; i <= 8; i++) {
      const t = i / 8, z = (hz - G) - (2 * hz - (hasTopStuds ? 1.0 : 0.45)) * t, y = lip + (H - 0.004 - lip) * Math.sin((t * Math.PI) / 2);
      pts.push([z, y]);
    }
    pts.push([-hz + G, H - 0.004]);
    list.push(...hollowSlopeBody(d, sx, sz, H, hx, hz, pts, lip));
    if (hasTopStuds) studsOnTop(H - 0.004);
  } else if (d.kind === 'arch' || d.arch) {
    if (Array.isArray(d.boxes) && d.boxes.length > 0 && (sx < 3 || /inverted/i.test(d.name || ''))) {
      // Z 向半拱（sx<3 如 2339/5843）与倒拱（如 18653/6806/78666）按多盒分级镂空底座生成，避免 X 向双腿重合成实心方块
      list.push(...hollowMultiBoxes(d, sx, sz, H, hx, hz));
      studsOnTop(H - 0.004);
    } else {
      // 两端支腿采用 hollowBoxPiece 镂空底孔腔；跨中采用弧形拱顶下表面凹陷结构
      list.push(...archedBody(sx, sz, H, hx, hz, 'x'));
      studsOnTop(H - 0.004);
    }
  } else if (d.kind === 'snot') {
    if (d.recessed) {
      const zMax = hz - 0.2;
      list.push(...hollowBoxPiece(-hx, hx, 0, H, -hz, zMax + G));
      list.push(box(-hx + G, hx - G, 0, PLATE, zMax, hz - G));
    } else {
      list.push(...hollowBrickBody(d, sx, sz, H, hx, hz));
    }
    studsOnTop(H - 0.004);
    const rows = (d.sideRows || (d.h >= 5 ? [1.25, 3.75] : [1.75])).map((r) => r * PLATE);
    const faces = d.sideFaces || ['+z'];
    for (const face of faces) {
      if (face === '+z' || face === '-z') {
        const fz = face === '+z' ? (d.recessed ? hz - 0.2 : hz - G) : -hz + G;
        for (let i = 0; i < sx; i++) for (const sy of rows) list.push(sideStud(i - hx + 0.5, sy, fz, face));
      } else {
        const fx = face === '+x' ? hx - G : -hx + G;
        for (let k = 0; k < sz; k++) for (const sy of rows) list.push(sideStud(fx, sy, k - hz + 0.5, face));
      }
    }
  } else if (d.kind === 'bracket') {
    // 水平基板 + +z 外侧薄竖板 (厚 0.5 片 = 0.2 格)
    // P0-b 守卫：ext 支架缺 vH/dir 时显式报错（undefined*0.4-0.004=NaN 会污染整个场景包围盒 → 整帧全白）
    if (typeof d.vH !== 'number' || !Number.isFinite(d.vH) || (d.dir !== 'up' && d.dir !== 'down')) {
      throw new Error(`零件 ${id}（bracket）目录条目缺 vH/dir：渲染需要支架臂高与朝向（ext 支架由生成器从官方 .dat 实测补齐；缺字段条目已标 needsManual），拒绝渲染`);
    }
    const t = 0.2;
    list.push(...hollowBrickBody(d, sx, sz, H, hx, hz));
    studsOnTop(H - 0.004);
    const y0 = d.dir === 'down' ? (1.5 - d.vH) * PLATE : 0;
    const y1 = d.dir === 'down' ? PLATE - 0.004 : d.vH * PLATE - 0.004;
    list.push(box(-hx + G, hx - G, y0, y1, hz, hz + t - G));
    if (!Array.isArray(d.sideStuds)) {
      for (let i = 0; i < sx; i++) {
        for (const r of d.sideRows || [1.75]) {
          list.push(sideStud(i - hx + 0.5, r * PLATE, hz + t - G, '+z'));
        }
      }
    }
  } else if (d.kind === 'barplate') {
    list.push(...hollowBrickBody(d, sx, sz, H, hx, hz));
    studsOnTop(H - 0.004);
    const addHandle = (sgn) => {
      const z0 = sgn > 0 ? hz - G : -hz - 0.24;
      const z1 = sgn > 0 ? hz + 0.24 : -hz + G;
      list.push(
        box(-hx + 0.08, -hx + 0.24, 0.06, H - 0.06, z0, z1),
        box(hx - 0.24, hx - 0.08, 0.06, H - 0.06, z0, z1)
      );
      const bar = new THREE.CylinderGeometry(0.09, 0.09, sx - 0.16, 16);
      bar.rotateZ(Math.PI / 2);
      bar.translate(0, H / 2, sgn * (hz + 0.22));
      list.push(clean(bar));
    };
    addHandle(1);
    if (d.bothEnds) addHandle(-1);
  } else if (d.kind === 'clip') {
    list.push(...hollowBrickBody(d, sx, sz, H, hx, hz));
    studsOnTop(H - 0.004);
    if (d.clips?.[0]?.[3] === '+y') {
      const cy = H - 0.004;
      list.push(
        box(-0.18, 0.18, cy, cy + 0.14, -0.22, 0.22),
        box(-0.18, 0.18, cy + 0.14, cy + 0.34, 0.11, 0.22),
        box(-0.18, 0.18, cy + 0.14, cy + 0.34, -0.22, -0.11)
      );
    } else {
      for (const cx of !d.singleClip && sx >= 2 ? [-0.5, 0.5] : [0]) {
        list.push(
          box(cx - 0.18, cx + 0.18, 0.02, H - 0.02, hz - G, hz + 0.14),
          box(cx - 0.18, cx + 0.18, H - 0.11, H - 0.01, hz + 0.14, hz + 0.34),
          box(cx - 0.18, cx + 0.18, 0.01, 0.11, hz + 0.14, hz + 0.34)
        );
      }
    }
  } else if (d.kind === 'bar') {
    const cyl = new THREE.CylinderGeometry(0.16, 0.16, H - 0.004, 18);
    cyl.translate(0, (H - 0.004) / 2, 0);
    list.push(clean(cyl));
  } else if (d.kind === 'wedge') {
    const pts = d.side === 'L'
      ? [[-hx + G, -hz + G], [hx - G, -hz + G], [hx - G, -hz + 1], [0, hz - G], [-hx + G, hz - G]]
      : [[-hx + G, -hz + G], [hx - G, -hz + G], [hx - G, hz - G], [0, hz - G], [-hx + G, -hz + 1]];
    const w = 0.08, t_top = Math.min(0.08, H * 0.25), yTop = H - 0.004, yCeil = yTop - t_top;
    // 楔形顶面薄板
    const topPlate = flatPoly(pts, t_top);
    topPlate.translate(0, yCeil, 0);
    list.push(clean(topPlate));
    // 沿多边形外沿生成底部镂空周壁（0..yCeil）
    for (let m = 0; m < pts.length; m++) {
      const [xA, zA] = pts[m], [xB, zB] = pts[(m + 1) % pts.length];
      const dx = xB - xA, dz = zB - zA, len = Math.hypot(dx, dz);
      if (len < 1e-4) continue;
      let nx = -dz / len, nz = dx / len;
      const mx = (xA + xB) / 2, mz = (zA + zB) / 2;
      if (nx * (-mx) + nz * (-mz) < 0) { nx = -nx; nz = -nz; }
      const wall = new THREE.BoxGeometry(len, yCeil, w);
      wall.rotateY(-Math.atan2(dz, dx));
      wall.translate(mx + nx * (w / 2), yCeil / 2, mz + nz * (w / 2));
      list.push(clean(wall));
    }
    // 空腔内抗凸点环/销（仅在有效底孔格生成）
    if (yCeil > 0.05) {
      const validAnti = Array.isArray(d.antistudCells)
        ? new Set(d.antistudCells.map(([i, k]) => `${i},${k}`))
        : null;
      const rOut = 0.24, rIn = 0.16;
      for (const c of localCells(d)) {
        if (validAnti && !validAnti.has(`${c.i},${c.k}`)) continue;
        const outerC = new THREE.CylinderGeometry(rOut, rOut, yCeil, 14, 1, true);
        outerC.translate(c.lx, yCeil / 2, c.lz);
        const innerC = new THREE.CylinderGeometry(rIn, rIn, yCeil, 14, 1, true);
        innerC.translate(c.lx, yCeil / 2, c.lz);
        const ring = new THREE.RingGeometry(rIn, rOut, 14);
        ring.rotateX(Math.PI / 2);
        ring.translate(c.lx, 0, c.lz);
        list.push(clean(outerC), clean(innerC), clean(ring));
      }
    }
    studsOnTop(H - 0.004);
  } else if (d.kind === 'cheese') {
    const lip = 0.14, pts = [[-hz + G, 0], [hz - G, 0], [hz - G, lip], [-hz + G, H - 0.004]];
    list.push(...hollowSlopeBody(d, sx, sz, H, hx, hz, pts, lip));
  } else if (d.kind === 'slope') {
    const lip = 0.2, pts = [[-hz + G, 0], [hz - G, 0], [hz - G, lip], [-hz + 1, H - 0.004], [-hz + G, H - 0.004]];
    list.push(...hollowSlopeBody(d, sx, sz, H, hx, hz, pts, lip));
    studsOnTop(H - 0.004);
  } else if (d.kind === 'islope') {
    if (Array.isArray(d.boxes) && d.boxes.length > 2) {
      list.push(...hollowMultiBoxes(d, sx, sz, H, hx, hz));
      studsOnTop(H - 0.004);
    } else {
      const lip = 0.2, w = 0.08;
      const pts = [[-hz + G, 0], [0, 0], [hz - G, H - lip], [hz - G, H - 0.004], [-hz + G, H - 0.004]];
      const gLeft = new THREE.ExtrudeGeometry(new THREE.Shape(pts.map(([z, y]) => new THREE.Vector2(z, y))), { depth: w, bevelEnabled: false });
      gLeft.rotateY(-Math.PI / 2);
      gLeft.translate(-hx + G + w, 0, 0);
      const gRight = new THREE.ExtrudeGeometry(new THREE.Shape(pts.map(([z, y]) => new THREE.Vector2(z, y))), { depth: w, bevelEnabled: false });
      gRight.rotateY(-Math.PI / 2);
      gRight.translate(hx - G, 0, 0);
      list.push(clean(gLeft), clean(gRight));
      const x0 = -hx + G + w, x1 = hx - G - w;
      if (x1 > x0) {
        const depthX = x1 - x0;
        list.push(box(x0, x1, 0, H - 0.004, -hz + G, -hz + G + w));
        list.push(box(x0, x1, H - 0.004 - w, H - 0.004, -hz + G + w, hz - G));
        list.push(box(x0, x1, H - lip, H - 0.004 - w, hz - G - w, hz - G));
        const slopePts = [[0, 0], [hz - G, H - lip], [hz - G - w, H - lip], [-w * 0.7, 0]];
        const gSlope = new THREE.ExtrudeGeometry(new THREE.Shape(slopePts.map(([z, y]) => new THREE.Vector2(z, y))), { depth: depthX, bevelEnabled: false });
        gSlope.rotateY(-Math.PI / 2);
        gSlope.translate(x1, 0, 0);
        list.push(clean(gSlope));
        if (sx >= 2) {
          const pin = new THREE.CylinderGeometry(0.15, 0.15, H - w - 0.05, 12);
          pin.translate(0, (H - w - 0.05) / 2, -hz + 0.5);
          list.push(clean(pin));
        }
      }
      studsOnTop(H - 0.004);
    }
  } else if (d.kind === 'ridge') {
    const lip = 0.2, pts = [[-hz + G, 0], [hz - G, 0], [hz - G, lip], [0.06, H - 0.004], [-0.06, H - 0.004], [-hz + G, lip]];
    list.push(...hollowSlopeBody(d, sx, sz, H, hx, hz, pts, lip));
  } else if (d.kind === 'panel') {
    if (Array.isArray(d.boxes) && d.boxes.length > 1) {
      list.push(...hollowMultiBoxes(d, sx, sz, H, hx, hz));
    } else {
      list.push(
        ...hollowBrickBody(d, sx, sz, PLATE, hx, hz),
        box(-hx + G, hx - G, PLATE, H - 0.004, -hz + G, -hz + 0.22),
        box(-hx + G, -hx + 0.22, PLATE, H - 0.004, -hz + 0.22, hz - G),
        box(hx - 0.22, hx - G, PLATE, H - 0.004, -hz + 0.22, hz - G)
      );
    }
    studsOnTop(H - 0.004);
  } else if (d.kind === 'doorframe') {
    if (Array.isArray(d.boxes) && d.boxes.length > 1) {
      list.push(...hollowMultiBoxes(d, sx, sz, H, hx, hz));
      studsOnTop(H - 0.004);
    } else {
      list.push(
        ...hollowBoxPiece(-hx, -hx + 0.25, 0, H, -hz, hz),
        ...hollowBoxPiece(hx - 0.25, hx, 0, H, -hz, hz),
        box(-hx + 0.25, hx - 0.25, H - 0.15, H - 0.004, -hz + G, hz - G),
        box(-hx + 0.25, hx - 0.25, H - 0.5, H - 0.15, 0, hz - G),
        ...hollowBoxPiece(-hx + 0.25, hx - 0.25, 0, 0.3, 0, hz)
      );
      studsOnTop(H - 0.004);
    }
  } else if (d.kind === 'door') {
    if (id !== '60623' && Array.isArray(d.boxes) && d.boxes.length > 1) {
      list.push(...hollowMultiBoxes(d, sx, sz, H, hx, hz));
      studsOnTop(H - 0.004);
    } else {
      list.push(box(-1.75, 1.73, 0.35, 7.05, -0.4, -0.1));
      const h = new THREE.CylinderGeometry(0.12, 0.12, 0.56, 16);
      h.rotateX(Math.PI / 2);
      h.translate(1.3, 3.3, -0.25);
      list.push(clean(h));
      for (const [x0, x1] of [[-1.45, -0.08], [0.08, 1.45]]) for (const [y0, y1] of [[4.0, 5.3], [5.5, 6.8]]) glass.push(box(x0, x1, y0, y1, -0.43, -0.07));
    }
  } else if ((!Array.isArray(d.boxes) || d.boxes.length === 0) && /\bmudguard\b/i.test(d.name || '') && (sx >= 3 || sz >= 3)) {
    list.push(...archedBody(sx, sz, H, hx, hz, sx >= sz ? 'x' : 'z'));
    studsOnTop(H - 0.004);
  } else {
    list.push(...hollowMultiBoxes(d, sx, sz, H, hx, hz));
    studsOnTop(H - 0.004);
  }

  // 零件底面外挑凸台（例如 18677 / 2444 底面的销孔凸台，y0 < 0；bracket 竖臂已由专用分支绘制）
  if (d.kind !== 'bracket' && Array.isArray(d.boxes)) {
    for (const b of d.boxes) {
      if (b[2] < 0) {
        const bx0 = b[0], bx1 = b[1], by0 = b[2] * PLATE, by1 = b[3] * PLATE, bz0 = b[4], bz1 = b[5];
        list.push(box(bx0 + G, bx1 - G, by0, by1, bz0 + G, bz1 - G));
      }
    }
  }

  // ext/auto 条目：官方 .dat 实测连接器的参数化示意（P1）——侧凸点 / 把手杆 / 外凸销
  // （销孔/轴孔/夹口为受体语义，参数化渲染不表达，详见 catalog/parts-ldraw.json note）
  if (Array.isArray(d.sideStuds)) {
    for (const [lx, ly, lz, face] of d.sideStuds) list.push(sideStud(lx, ly, lz, face));
  }
  if (Array.isArray(d.bars)) {
    for (const [lx, ly, lz, ax] of d.bars) {
      const bar = new THREE.CylinderGeometry(0.09, 0.09, 1, 12);
      if (ax === 'x') bar.rotateZ(Math.PI / 2);
      else if (ax === 'z') bar.rotateX(Math.PI / 2);
      bar.translate(lx, ly, lz);
      list.push(clean(bar));
    }
  }
  if (Array.isArray(d.pins)) {
    for (const [lx, ly, lz, ax] of d.pins) {
      const pin = new THREE.CylinderGeometry(0.15, 0.15, 1, 12);
      if (ax === 'x') pin.rotateZ(Math.PI / 2);
      else if (ax === 'z') pin.rotateX(Math.PI / 2);
      pin.translate(lx, ly, lz);
      list.push(clean(pin));
    }
  }

  const main = mergeGeometries(list);
  main.computeBoundingBox();
  const out = { main, glass: glass.length ? mergeGeometries(glass) : null, edges: new THREE.EdgesGeometry(main, 28) };
  cache.set(id, out);
  return out;
}

const Y = new THREE.Vector3(0, 1, 0), X = new THREE.Vector3(1, 0, 0), Z = new THREE.Vector3(0, 0, 1);
const UP_QUAT = {
  '+y': new THREE.Quaternion(),
  '-y': new THREE.Quaternion().setFromAxisAngle(X, Math.PI),
  '+z': new THREE.Quaternion().setFromAxisAngle(X, Math.PI / 2),
  '-z': new THREE.Quaternion().setFromAxisAngle(X, -Math.PI / 2),
  '+x': new THREE.Quaternion().setFromAxisAngle(Z, -Math.PI / 2),
  '-x': new THREE.Quaternion().setFromAxisAngle(Z, Math.PI / 2),
};

/** 零件在模型中的基础矩阵（未开合、未爆炸；支持 6 向 SNOT 朝向 up） */
export function baseMatrix(p, def) {
  const c = partCenter(p, def);
  const q = new THREE.Quaternion().setFromAxisAngle(Y, ((p.rot || 0) * Math.PI) / 180);
  if (p.up && UP_QUAT[p.up]) q.premultiply(UP_QUAT[p.up]);
  return new THREE.Matrix4().compose(new THREE.Vector3(c[0], c[1] * PLATE, c[2]), q, new THREE.Vector3(1, 1, 1));
}

const _t = new THREE.Matrix4(), _r = new THREE.Matrix4();
/** 可开合设计在取值 v 时的变换（世界坐标，作用在零件基础矩阵之前） */
export function mechMatrix(m, v, out = new THREE.Matrix4(), partId) {
  if (m.type === 'hinge' || m.type === 'subassembly') {
    const { pivot, axis, travel } = axisForPart(m, partId);
    const angle = groupAngle(m.range, travel, v);
    const pv = new THREE.Vector3(pivot[0], pivot[1] * PLATE, pivot[2]);
    const ax = new THREE.Vector3(axis[0], axis[1] * PLATE, axis[2]).normalize();
    out.makeTranslation(pv.x, pv.y, pv.z).multiply(_r.makeRotationAxis(ax, (angle * Math.PI) / 180)).multiply(_t.makeTranslation(-pv.x, -pv.y, -pv.z));
  } else if (m.type === 'slide') out.makeTranslation(m.axis[0] * v, m.axis[1] * PLATE * v, m.axis[2] * v);
  else out.makeTranslation(m.offset[0] * v, m.offset[1] * PLATE * v, m.offset[2] * v);
  return out;
}

const _composeMech = new THREE.Matrix4(), _composeTranslation = new THREE.Matrix4(), _composeOffset = new THREE.Vector3();
/** Compose the displayed pose without changing the assembly base or model coordinates.
 * Offsets are metric (stud) units; staging and drop are display-only translations.
 * Mechanisms act in model space, then explosion/staging translates the result.
 */
export function composePartMatrix(o, out, target = false, staged = o.staged) {
  out.copy(o.base);
  for (const mm of o.mechs) out.premultiply(mechMatrix(mm.m, target ? mm.target : mm.cur, _composeMech, o.p?.id));
  _composeOffset.copy(target ? o.offTarget : o.off);
  if (staged) _composeOffset.add(o.stageOff);
  if (!target) {
    const easedDrop = 1 - Math.pow(1 - o.drop, 3);
    const distance=(1-easedDrop)*o.dropH;
    if(o.dropDir)_composeOffset.addScaledVector(o.dropDir,distance);else _composeOffset.y+=distance;
  }
  return out.premultiply(_composeTranslation.makeTranslation(_composeOffset.x, _composeOffset.y, _composeOffset.z));
}
export const mechRange = (m) => (m.type === 'removable' ? [0, 1] : [m.range?.[0] ?? 0, m.range?.[1] ?? 1]);
export const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// 模型 JSON 是不可信输入：数值字段直接拼进 HTML 属性前先归一，杜绝 `1" onpointerover="…` 之类的逃逸
export const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

/**
 * 打开文件时的**可加载性**检查：只判「这份 JSON 能不能安全地作为模型载入」，
 * 不判物理是否正确（重叠/悬空/未连接的零件允许带错打开，错误由 validate 面板展示）。
 *
 * 为什么要单独一层：`readFile` 旧实现只捕获 JSON.parse 异常，于是
 * `{"parts":[{"part":"NOT_A_PART"}]}` 这类结构合法但内容非法的文件会**整个替换**
 * 当前模型，场景直接变成 1 件坏模型。物理错误与数据不可加载是两件事：
 *   - 数据不可加载 → 拒绝替换，保留当前模型；
 *   - 数据可加载但物理有问题 → 正常打开，交给校验面板。
 *
 * 判据（任一不满足即拒绝）：
 *   ① 顶层是对象，format 为 brickbuild，parts 是非空数组；
 *   ② 每个实例有唯一的字符串 id、字符串 part、整数颜色；
 *   ③ at 是 3 个有限数字；rot 为 90° 整数倍（缺省 0）；up 为六向之一（缺省 +y）；
 *      snot / step / confidence 若给出必须是有限数字。
 * 未知零件编号**不**视为不可加载（加载时跳过该件并计数，与旧行为一致）。
 * @returns {{ok: true} | {ok: false, code: string, message: string, partIds?: string[]}}
 */
export function modelLoadProblem(model) {
  const bad = (code, message, partIds) => ({ ok: false, code, message, ...(partIds ? { partIds } : {}) });
  if (!model || typeof model !== 'object' || Array.isArray(model)) return bad('model-shape', '文件内容不是一个模型对象');
  if (model.format !== 'brickbuild') return bad('model-format', `format 必须是 "brickbuild"，实际是 ${JSON.stringify(model.format)}`);
  if (!Array.isArray(model.parts)) return bad('model-parts', 'parts 必须是数组');
  if (!model.parts.length) return bad('model-parts-empty', 'parts 是空的，没有可以显示的内容');

  const seen = new Set(), dup = [], badId = [], badPart = [], badColor = [], badAt = [], badRot = [], badUp = [], badNum = [];
  const UPs = new Set(['+y', '-y', '+z', '-z', '+x', '-x']);
  const finite = (v) => typeof v === 'number' && Number.isFinite(v);
  for (const [i, p] of model.parts.entries()) {
    const where = `parts[${i}]`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) { badAt.push(where); continue; }
    const id = typeof p.id === 'string' && p.id ? p.id : null;
    if (!id) badId.push(where); else if (seen.has(id)) dup.push(id); else seen.add(id);
    if (typeof p.part !== 'string' || !p.part) badPart.push(id || where);
    if (!Number.isInteger(p.color) || p.color < 0) badColor.push(id || where);
    if (!Array.isArray(p.at) || p.at.length !== 3 || !p.at.every(finite)) badAt.push(id || where);
    if (p.rot !== undefined && (!Number.isInteger(p.rot) || p.rot % 90 !== 0)) badRot.push(id || where);
    if (p.up !== undefined && !UPs.has(p.up)) badUp.push(id || where);
    for (const k of ['snot', 'step', 'confidence']) if (p[k] !== undefined && !finite(p[k])) badNum.push(`${id || where}.${k}`);
  }
  if (badId.length) return bad('part-id', `${badId.length} 个零件缺少字符串 id（${badId.slice(0, 4).join(', ')}）`, badId);
  if (dup.length) return bad('part-id-duplicate', `零件 id 重复：${[...new Set(dup)].slice(0, 6).join(', ')}`, [...new Set(dup)]);
  if (badPart.length) return bad('part-missing', `${badPart.length} 个零件缺少 part 编号（${badPart.slice(0, 4).join(', ')}）`, badPart);
  if (badColor.length) return bad('part-color', `${badColor.length} 个零件的 color 不是非负整数（${badColor.slice(0, 4).join(', ')}）`, badColor);
  if (badAt.length) return bad('part-at', `${badAt.length} 个零件的 at 不是 3 个有限数字（${badAt.slice(0, 4).join(', ')}）`, badAt);
  if (badRot.length) return bad('part-rot', `${badRot.length} 个零件的 rot 不是 90° 的整数倍（${badRot.slice(0, 4).join(', ')}）`, badRot);
  if (badUp.length) return bad('part-up', `${badUp.length} 个零件的 up 不是六向之一（${badUp.slice(0, 4).join(', ')}）`, badUp);
  if (badNum.length) return bad('part-number', `${badNum.length} 处数值字段不是有限数字（${badNum.slice(0, 4).join(', ')}）`, badNum);
  return { ok: true };
}
