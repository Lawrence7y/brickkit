// 场景适配器：把装配 UI 的「意图」翻译成 THREE 场景操作。
//
// 边界（PRD §8：场景渲染与装配模型分离）：
//   · 本模块只**读**模型快照，绝不写模型；所有写入由 document.commitTransaction 完成。
//   · 不持有自己的模型副本；每次渲染时从 getModel() 取快照。
//   · 预览（候选/暂放/涂色悬停）用独立对象渲染，不进入模型 BOM、不触发保存。
//   · 单个渲染器与单个 scene：主场景、详情预览、缩略图各自复用，不为每张卡开 context。

import * as THREE from 'three';

const G = 0.012;
const PLATE = 0.4;

/** 候选预览配色：与 PRD §5.2 一致（当前绿、占用灰、冲突红、不支持不标绿） */
const PREVIEW_COLORS = {
  ok: 0x1b9367,
  occupied: 0x8a919e,
  collision: 0xd34444,
  unsupported: 0xb77915,
  loose: 0xb77915,
};

export function createSceneAdapter({
  scene, root, camera, controls, PLATE_ = PLATE,
  getModel, getPartObject, geometryFor, materialFor, colorOf,
  selectionBoxes, requestRender, canReduceMotion = () => false,
}) {
  void PLATE_;
  const previewGroup = new THREE.Group();
  previewGroup.name = 'wb-preview';
  scene.add(previewGroup);

  const jointGroup = new THREE.Group();
  jointGroup.name = 'wb-joints';
  scene.add(jointGroup);

  let selEdges = [];
  let hoverHelpers = [];
  let marqueeEl = null;
  let paintHoverId = null;
  let paintHoverMat = null;
  let jointHandles = null;
  let movePreviewImpl = null;
  const hidden = new Set();

  function disposeMaterial(mat) {
    if (!mat) return;
    if (Array.isArray(mat)) {
      for (const m of mat) m?.dispose?.();
    } else {
      mat.dispose?.();
    }
  }

  function disposeNodeTree(node, { disposeMaterials = true, disposeGeometries = false } = {}) {
    if (!node) return;
    const children = Array.isArray(node.children) ? [...node.children] : [];
    for (const c of children) {
      disposeNodeTree(c, { disposeMaterials, disposeGeometries });
      node.remove?.(c);
    }
    if (disposeGeometries) node.geometry?.dispose?.();
    if (disposeMaterials) disposeMaterial(node.material);
  }

  function clearGroup(g, opts = { disposeMaterials: true, disposeGeometries: false }) {
    if (!g) return;
    for (const child of [...(g.children || [])]) {
      g.remove(child);
      disposeNodeTree(child, opts);
    }
  }

  // ─────────────────────────────── 选择
  /**
   * 选择轮廓（补充规范 §三）：强调色外轮廓 + 轻微半透明强调罩，**不改零件真实颜色**。
   *
   * 悬停与选择必须明显区分（同一个 Box3Helper 只能有一段线宽，所以这里用「双线」表达强度）：
   *   · 悬停：单层淡轮廓，opacity 0.42，颜色偏灰蓝，不填充；
   *   · 选择：双层轮廓（外扩一圈）+ 半透明强调面，opacity 0.95；
   *   · 模块多选：单层强调轮廓（避免 N 个半透明罩叠在一起把模型糊掉）。
   * 这些 helper 只进 scene、不进 modelScene.S.objs，所以 BOM/碰撞/连接完全不受影响。
   */
  function clearHelpers(list) {
    for (const h of list) {
      scene.remove(h);
      h.geometry?.dispose?.();
      h.material?.dispose?.();
    }
    list.length = 0;
  }

  function boxOf(id) {
    const obj = getPartObject(id);
    if (!obj || !obj.group.visible) return null;
    obj.group.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(obj.mesh);
    return box.isEmpty() ? null : box;
  }

  function outline(box, color, { opacity = 0.9, grow = 0 } = {}) {
    const b = box.clone();
    if (grow) b.expandByScalar(grow);
    const helper = new THREE.Box3Helper(b, color);
    helper.material.depthTest = false;
    helper.material.transparent = true;
    helper.material.opacity = opacity;
    helper.renderOrder = 3;
    scene.add(helper);
    return helper;
  }

  function tint(box, color, opacity) {
    const size = box.getSize(new THREE.Vector3());
    const geo = new THREE.BoxGeometry(Math.max(0.01, size.x), Math.max(0.01, size.y), Math.max(0.01, size.z));
    const mat = new THREE.MeshBasicMaterial({
      color, transparent: true, opacity, depthWrite: false, side: THREE.BackSide, toneMapped: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    box.getCenter(mesh.position);
    mesh.renderOrder = 2;
    scene.add(mesh);
    return mesh;
  }

  function setSelectionVisual(ids, { jointEdges = [] } = {}) {
    clearHelpers(selEdges);
    const list = ids || [];
    const single = list.length === 1;
    for (const id of list) {
      const box = boxOf(id);
      if (!box) continue;
      // 外层轮廓（所有情况都有，保证"选中"本身可见）
      selEdges.push(outline(box, 0x3769e8, { opacity: 0.95, grow: single ? 0.06 : 0.02 }));
      // 单选再加一层内轮廓 + 半透明罩：让"我选中的就是这一件"在远处也能分辨
      if (single) {
        selEdges.push(outline(box, 0x1a3fb0, { opacity: 0.55, grow: 0 }));
        selEdges.push(tint(box, 0x3769e8, 0.14));
      }
    }
    // 关节边：只标出「选中件参与的关节」，不臆造连接
    for (const je of jointEdges) {
      for (const pid of je.partIds || []) {
        const box = boxOf(pid);
        if (!box) continue;
        selEdges.push(outline(box, 0xb77915, { opacity: 0.55 }));
      }
    }
    requestRender();
  }

  /**
   * 悬停高亮：单层淡轮廓（与选择明显不同强度）。
   * 已经选中的那一件不再叠加悬停轮廓——两层线会互相打闪，反而看不清哪个是"选中"。
   */
  function setHoverVisual(id, selectedIds = []) {
    clearHelpers(hoverHelpers);
    if (id && !(selectedIds || []).includes(id)) {
      const box = boxOf(id);
      if (box) hoverHelpers.push(outline(box, 0x8d9bb5, { opacity: 0.42, grow: 0.03 }));
    }
    requestRender();
  }

  // ─────────────────────────────── 放置预览
  /**
   * 候选预览。activeIndex 对应的候选用绿/灰/红；其余用淡蓝提示「还有其他位置」。
   * validity 表示当前候选的判定：ok / occupied / collision / unsupported / null。
   */
  function setPlacementPreview(candidates, activeIndex = 0, validity = null) {
    clearGroup(previewGroup);
    const list = Array.isArray(candidates) ? candidates : [];
    list.forEach((c, i) => {
      if (!c || !c.childPartId) return;
      const active = i === activeIndex;
      const color = active ? (PREVIEW_COLORS[validity] ?? PREVIEW_COLORS.ok) : 0x3769e8;
      const mesh = buildPreviewMesh(c.childPartId, c, color, active ? 0.85 : 0.32);
      if (mesh) previewGroup.add(mesh);
    });
    requestRender();
  }

  function setLoosePreview(at, rot = 0, up = '+y') {
    clearGroup(previewGroup);
    const mesh = buildPreviewMesh(loosePartId, { at, rot, up, snot: 0 }, PREVIEW_COLORS.loose, 0.7);
    if (mesh) previewGroup.add(mesh);
    requestRender();
  }
  let loosePartId = null;
  function setLoosePartId(pid) { loosePartId = pid; }

  function clearPlacementPreview() {
    clearGroup(previewGroup);
    requestRender();
  }

  function buildPreviewMesh(partId, cand, color, opacity) {
    let geo;
    try { geo = geometryFor(partId); } catch { return null; }
    if (!geo) return null;
    const mat = new THREE.MeshBasicMaterial({
      color, transparent: true, opacity, depthWrite: false,
      side: THREE.DoubleSide, toneMapped: false,
    });
    const mesh = new THREE.Mesh(geo.main, mat);
    const g = new THREE.Group();
    g.add(mesh);
    // 大件按规模省略了边线几何（见 geom.partGeometry 的 EDGE_TRI_LIMIT），跳过而不是传 null
    if (geo.edges) {
      g.add(new THREE.LineSegments(geo.edges, new THREE.LineBasicMaterial({ color, transparent: true, opacity: Math.min(1, opacity + 0.2) })));
    }
    applyPartTransform(g, cand);
    return g;
  }

  /** 与查看器 compose() 同口径：底面中心 at、y 乘 PLATE、up/rot 定向。 */
  function applyPartTransform(group, p) {
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), ((p.rot || 0) * Math.PI) / 180);
    if (p.up && p.up !== '+y') {
      const axis = p.up[1] === 'y' ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, 1);
      const sign = p.up[0] === '-' ? -1 : 1;
      q.premultiply(new THREE.Quaternion().setFromAxisAngle(axis, (sign * Math.PI) / 2));
    }
    group.quaternion.copy(q);
    group.position.set(p.at[0], p.at[1] * PLATE, p.at[2]);
  }

  // ─────────────────────────────── 涂色
  function clearPaintHover() {
    if (paintHoverId) {
      const prev = getPartObject(paintHoverId);
      if (prev) prev.mesh.material = materialFor(prev.p.color).solid;
    }
    disposeMaterial(paintHoverMat);
    paintHoverMat = null;
    paintHoverId = null;
  }

  function setPaintHover(id) {
    if (id && id === paintHoverId && paintHoverMat) return;
    clearPaintHover();
    paintHoverId = id || null;
    if (!id) { requestRender(); return; }
    const obj = getPartObject(id);
    if (obj && obj.mesh?.material?.clone) {
      // 悬停只做边缘高亮，不改颜色（点击才提交）；独立克隆材质由 paintHoverMat 追踪并释放
      const mat = obj.mesh.material.clone();
      if (mat.emissive) mat.emissive = new THREE.Color(0x3769e8);
      mat.opacity = 1;
      paintHoverMat = mat;
      obj.mesh.material = mat;
    }
    requestRender();
  }

  function applyColorPreview(ids, color) {
    for (const id of ids || []) {
      const obj = getPartObject(id);
      if (!obj) continue;
      obj.mesh.material = color == null ? materialFor(obj.p.color).solid : materialFor(color).solid;
    }
    requestRender();
  }

  /** 真实提交后的材质同步（颜色已写进模型，这里只更新渲染） */
  function persistColor(ids, color) {
    for (const id of ids || []) {
      const obj = getPartObject(id);
      if (!obj) continue;
      obj.p.color = color;
      const m = materialFor(color);
      obj.mesh.material = m.solid;
      if (obj.extras) for (const ex of obj.extras) ex.mesh.material = materialFor(ex.code).solid;
    }
    requestRender();
  }

  // ─────────────────────────────── 隐藏
  function setHidden(ids, isHidden) {
    for (const id of ids || []) {
      if (isHidden) hidden.add(id); else hidden.delete(id);
      const obj = getPartObject(id);
      if (obj) obj.group.visible = !hidden.has(id) && obj.group.userData.wbVisible !== false;
    }
    requestRender();
  }
  function hiddenSet() { return new Set(hidden); }
  function showAll() { for (const id of [...hidden]) setHidden([id], false); }

  // ─────────────────────────────── 关节
  function setJointValue(jointId, value) {
    // 关节姿态由主场景的 mech 列表驱动；这里只请求重绘，具体变换由 applyJointValues 做
    jointGroup.userData.values = { ...(jointGroup.userData.values || {}), [jointId]: value };
    requestRender();
  }
  function setJointHighlight(jointId) {
    jointGroup.userData.highlight = jointId || null;
    requestRender();
  }
  function setJointHandles(jointId, { arc = false, arrow = false } = {}) {
    clearGroup(jointGroup, { disposeMaterials: true, disposeGeometries: true });
    jointHandles = null;
    if (!jointId) { requestRender(); return; }
    const model = getModel();
    const mech = (model.mechanisms || []).find((m) => m.id === jointId);
    if (!mech) { requestRender(); return; }
    const g = new THREE.Group();
    if (arc && Array.isArray(mech.pivot) && Array.isArray(mech.axis)) {
      // 旋转弧：以 pivot 为圆心、axis 为法向的一段弧，半径取动件包围盒最大半径
      const pv = new THREE.Vector3(mech.pivot[0], mech.pivot[1] * PLATE, mech.pivot[2]);
      const ax = new THREE.Vector3(mech.axis[0], mech.axis[1] * PLATE, mech.axis[2]).normalize();
      let r = 1.5;
      for (const pid of mech.parts || []) {
        const obj = getPartObject(pid);
        if (!obj) continue;
        const box = new THREE.Box3().setFromObject(obj.mesh);
        if (box.isEmpty()) continue;
        const c = box.getCenter(new THREE.Vector3());
        r = Math.max(r, c.distanceTo(pv));
      }
      const [lo, hi] = mech.range || [0, 90];
      const arcCurve = new THREE.EllipseCurve(0, 0, r, r, (lo * Math.PI) / 180, (hi * Math.PI) / 180, false, 0);
      const pts = arcCurve.getPoints(48).map((p2) => new THREE.Vector3(p2.x, p2.y, 0));
      const circle = new THREE.BufferGeometry().setFromPoints(pts);
      const line = new THREE.Line(circle, new THREE.LineBasicMaterial({ color: 0xb77915, transparent: true, opacity: 0.85 }));
      // 把平面弧转到轴所在平面
      const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), ax);
      line.quaternion.copy(q);
      line.position.copy(pv);
      g.add(line);
    }
    if (arrow && Array.isArray(mech.axis)) {
      const pv = new THREE.Vector3(...(mech.pivot || [0, 0, 0]));
      pv.y *= PLATE;
      const ax = new THREE.Vector3(mech.axis[0], mech.axis[1] * PLATE, mech.axis[2]).normalize();
      const len = Math.max(1.2, Math.abs((mech.range?.[1] ?? 1) - (mech.range?.[0] ?? 0)) / 40);
      const arrowHelper = new THREE.ArrowHelper(ax, pv, len, 0xb77915, len * 0.3, len * 0.18);
      g.add(arrowHelper);
    }
    jointHandles = g;
    jointGroup.add(g);
    requestRender();
  }

  // ─────────────────────────────── 相机
  function focusOn(ids) {
    const list = (ids && ids.length ? ids : null);
    const box = new THREE.Box3();
    if (list) {
      for (const id of list) {
        const obj = getPartObject(id);
        if (!obj) continue;
        box.union(new THREE.Box3().setFromObject(obj.mesh));
      }
    } else {
      for (const id of getModel().parts?.map((p) => p.id) || []) {
        const obj = getPartObject(id);
        if (obj && obj.group.visible) box.union(new THREE.Box3().setFromObject(obj.mesh));
      }
    }
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3()).length();
    const dir = camera.position.clone().sub(controls.target).normalize();
    const dist = Math.max(size * 1.9, 3);
    if (canReduceMotion()) {
      camera.position.copy(dir.multiplyScalar(dist).add(center));
      controls.target.copy(center);
      controls.update();
    } else {
      controls.target.copy(center);
      camera.position.copy(dir.multiplyScalar(dist).add(center));
      controls.update();
    }
    requestRender();
  }

  // ─────────────────────────────── 框选矩形（DOM 覆盖层）
  function setMarquee(rect) {
    if (!marqueeEl || !marqueeEl.parentNode) return;
    if (!rect) { marqueeEl.hidden = true; return; }
    marqueeEl.hidden = false;
    marqueeEl.style.left = `${rect.x0}px`;
    marqueeEl.style.top = `${rect.y0}px`;
    marqueeEl.style.width = `${Math.max(0, rect.x1 - rect.x0)}px`;
    marqueeEl.style.height = `${Math.max(0, rect.y1 - rect.y0)}px`;
  }
  function attachMarqueeEl(node) { marqueeEl = node; }

  function setToolHighlight(toolId) {
    scene.userData.tool = toolId || null;
    requestRender();
  }

  /** 移动预览：按 [x格, y片, z格] 平移**显示**，不写模型。场景未接实现时明确失败。 */
  function setMovePreview(ids, offset = [0, 0, 0]) {
    if (!movePreviewImpl) return { ok: false, reason: '场景未接入移动预览（缺 setMovePreview 绑定）' };
    const res = movePreviewImpl(ids, offset);
    requestRender();
    return res || { ok: true };
  }
  function bindMovePreview(fn) { movePreviewImpl = fn; }

  function dispose() {
    clearPaintHover();
    clearGroup(previewGroup, { disposeMaterials: true, disposeGeometries: false });
    clearGroup(jointGroup, { disposeMaterials: true, disposeGeometries: true });
    jointHandles = null;
    scene.remove(previewGroup);
    scene.remove(jointGroup);
    clearHelpers(selEdges);
    clearHelpers(hoverHelpers);
  }

  return {
    setSelectionVisual, setHoverVisual, setPlacementPreview, setLoosePreview, setLoosePartId, clearPlacementPreview,
    setMovePreview, bindMovePreview,
    setPaintHover, applyColorPreview, persistColor,
    setHidden, hiddenSet, showAll,
    setJointValue, setJointHighlight, setJointHandles,
    /** 关节把手（旋转弧/滑动箭头）当前是否显示。供 QA 与面板状态查询。 */
    jointHandlesVisible: () => Boolean(jointHandles && jointHandles.parent),
    focusOn, setMarquee, attachMarqueeEl, setToolHighlight, dispose,
  };
}

export { PREVIEW_COLORS };
