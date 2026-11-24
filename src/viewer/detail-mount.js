/**
 * Reusable single-renderer WebGL detail preview mount for the part library dialog.
 */
import * as THREE from 'three';
import { mats, glassMat } from '../editor/model-scene.js';
import { hasGeomAsset, peekGeomAsset, loadGeomAsset } from './geom-assets.js';
import { WIREFRAME_GRAY } from '../editor/contracts.js';

export function createDetailMountFactory(env) {
  const { scene, V3, modelScene } = env;

  function createDetailMount() {
    // 单例状态：整个零件库同时只可能有一个详情可见
    let ctx = null;

    function ensureContext() {
      if (ctx) return ctx;
      const c2 = document.createElement('canvas');
      c2.style.cssText = 'display:block;width:100%;height:100%;touch-action:none';
      const r2 = new THREE.WebGLRenderer({ canvas: c2, antialias: true, alpha: true });
      r2.setPixelRatio(Math.min(devicePixelRatio, 2));
      r2.toneMapping = THREE.NeutralToneMapping;
      r2.setClearColor(0xffffff, 0);
      const s2 = new THREE.Scene();
      s2.environment = scene.environment;
      s2.add(new THREE.HemisphereLight(0xffffff, 0xd9d9de, 0.8));
      const dl = new THREE.DirectionalLight(0xffffff, 1.3);
      dl.position.set(-4, 9, 7);
      s2.add(dl);
      const g2 = new THREE.Group();
      s2.add(g2);
      const cam2 = new THREE.PerspectiveCamera(30, 1, 0.1, 400);
      ctx = {
        canvas: c2, renderer: r2, scene: s2, group: g2, camera: cam2,
        mesh: null, edges: null, glassMesh: null, extraMeshes: [], center: new V3(), radius: 1,
        az: 38, el: 26, dist: 1, auto: false,
        pendingAz: 0, pendingEl: 0, pendingZoom: 1, userInteracted: false,
        currentPartId: null, currentColor: WIREFRAME_GRAY,
        raf: 0, disposed: false, visible: true, container: null,
        ro: null,
      };
      return ctx;
    }

    function flush(c) {
      c.raf = 0;
      if (c.disposed || !c.visible) return;
      // 把累计角度一次性吃掉（无论这一帧收到多少个 pointermove）
      if (c.pendingAz || c.pendingEl) {
        c.az += c.pendingAz;
        c.el = Math.max(-85, Math.min(85, c.el + c.pendingEl));
        c.pendingAz = 0; c.pendingEl = 0;
      }
      if (c.pendingZoom !== 1) {
        c.dist = Math.max(0.5, Math.min(3, c.dist * c.pendingZoom));
        c.pendingZoom = 1;
      }
      if (c.auto) c.az += 0.5;
      render(c);
      // 自动旋转要连续成帧：flush 结束后若 auto 仍开着就续下一帧。
      // 旧实现漏了这一步，结果「自动旋转」只转半度就停（实测两次截图完全相同）。
      if (c.auto) schedule(c);
    }

    function schedule(c) {
      if (c.raf || c.disposed || !c.visible) return;
      c.raf = requestAnimationFrame(() => flush(c));
    }

    function render(c) {
      const a = (c.az * Math.PI) / 180, e = (c.el * Math.PI) / 180;
      const dir = new V3(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e));
      const dist = (c.radius / Math.tan((c.camera.fov * Math.PI) / 360)) * 1.2 * c.dist;
      c.camera.position.copy(dir.multiplyScalar(dist).add(c.center));
      c.camera.lookAt(c.center);
      c.camera.updateMatrixWorld();
      c.renderer.render(c.scene, c.camera);
    }

    function resize(c) {
      const host = c.container;
      if (!host) return;
      const rect = host.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      c.renderer.setSize(rect.width, rect.height, false);
      c.camera.aspect = rect.width / rect.height;
      c.camera.updateProjectionMatrix();
      render(c);
    }

    function attach(c, container) {
      if (c.container === container && c.canvas.parentNode === container) return;
      c.container = container;
      // 复用实例的 canvas 可能已被调用方从 DOM 摘掉（切件时会 clear surface）：
      // 必须重新挂回去，否则渲染发生在「不在文档里的画布」上——draw call 全都在跑，
      // 屏幕上却一片空白（实测：978 次 drawArrays、detail canvas 非背景像素 0）。
      if (c.canvas.parentNode !== container) container.replaceChildren(c.canvas);
      if (!c.ro && typeof ResizeObserver === 'function') {
        c.ro = new ResizeObserver(() => { if (c.visible) resize(c); });
        c.ro.observe(container);
      }
      resize(c);
    }

    /**
     * 几何是否**真的**能建对象：必须有非空 position 属性。
     *
     * 只看「对象存在」是不够的：`shapeOf()` 里 main / glass / edges / extras
     * **各自独立可空**，存在 ≠ 可用。
     */
    function geoUsable(g) {
      const pos = g && g.attributes && g.attributes.position;
      return Boolean(pos) && Number.isFinite(pos.count) && pos.count > 0;
    }

    /**
     * 换件：只换节点与取景参数，不重建 renderer / scene / canvas。
     *
     * r62 修复（用户实测 `Cannot read properties of null (reading 'morphAttributes')`）：
     * 原实现只判断 `geo` 本身存在，随后**无条件**消费 `geo.main` 与 `geo.edges`：
     *   `new THREE.Mesh(geo.main)` / `new THREE.LineSegments(geo.edges)` / `geo.main.computeBoundingBox()`。
     * 只要 edges 为空而 main 正常，LineSegments 就拿着 null 几何进渲染循环，
     * three 在 render 时读 `geometry.morphAttributes` → 抛的正是用户看到的那一句。
     * 另外原实现**完全没有**消费 glass / extras：多色件在详情里只显示主色组。
     *
     * 契约（返回值必须被调用方检查，不得再丢弃）：
     *   main 有效              → 正常显示主体
     *   edges 为空/无效        → 省略边线，**主体照常显示**（这是 ok:true，不是失败）
     *   main 空/无 position/抛错 → ok:false，携带 partId / source / code / reason，
     *                            **不创建任何 THREE 对象**，不加入 group，不渲染
     *   glass / extras         → 逐项校验，坏的跳过并计数，不连坐主体
     *
     * 清空节点时**只摘不 dispose**：几何来自 ldraw-geom.js 的 part|color 共享缓存，
     * dispose 会让同件的其它实例（舞台、缩略图、另一个详情）变碎。
     */
    function setPart(c, partId, color) {
      c.currentColor = color;
      while (c.group.children.length) c.group.remove(c.group.children[0]);
      c.mesh = null;
      c.edges = null;
      c.glassMesh = null;
      c.extraMeshes = [];

      const failed = (code, reason, meta = {}) => {
        c.center.set(0, 0, 0);
        c.radius = 1;
        return {
          ok: false, code, reason, partId: String(partId),
          source: meta.source ?? null, real: Boolean(meta.real), why: meta.why || '',
          edges: false, glass: false, extras: 0, triCount: meta.triCount ?? 0,
        };
      };

      let geo = null;
      try { geo = modelScene.geometryOf(partId); }
      catch (err) { return failed('geometry-threw', '取几何时抛错：' + String((err && err.message) || err).slice(0, 200)); }
      if (!geo) return failed('no-geometry', '目录里没有这件零件，或几何未能生成');

      const meta = { source: geo.source ?? null, real: Boolean(geo.real), why: geo.why || '', triCount: geo.triCount ?? 0 };
      // 主体是硬前置：没有它就没有可显示的东西，绝不能补假方块冒充成功
      if (!geoUsable(geo.main)) {
        return failed('main-missing',
          '几何主体缺失或为空（source=' + String(meta.source) + '，triCount=' + meta.triCount + (meta.why ? '，' + meta.why : '') + '）', meta);
      }

      const mesh = new THREE.Mesh(geo.main, mats(color).solid);
      c.mesh = mesh;
      c.group.add(mesh);

      // 边线可选：无效就省略，主体继续显示
      if (geoUsable(geo.edges)) {
        c.edges = new THREE.LineSegments(geo.edges, mats(color).edge);
        c.group.add(c.edges);
      }

      // glass / extras 逐项校验（与 model-scene.js 模型视图同源语义）
      if (geoUsable(geo.glass)) {
        c.glassMesh = new THREE.Mesh(geo.glass, glassMat);
        c.group.add(c.glassMesh);
      }
      let extrasAdded = 0;
      for (const ex of (Array.isArray(geo.extras) ? geo.extras : [])) {
        if (!ex || !geoUsable(ex.geo)) continue;
        const em = new THREE.Mesh(ex.geo, mats(ex.code ?? color).solid);
        c.extraMeshes.push(em);
        c.group.add(em);
        extrasAdded += 1;
      }

      geo.main.computeBoundingBox();
      const box = geo.main.boundingBox ? geo.main.boundingBox.clone() : null;
      if (box) {
        if (c.glassMesh && geo.glass) {
          geo.glass.computeBoundingBox();
          if (geo.glass.boundingBox) box.union(geo.glass.boundingBox);
        }
        for (const em of c.extraMeshes) {
          em.geometry.computeBoundingBox();
          if (em.geometry.boundingBox) box.union(em.geometry.boundingBox);
        }
        box.getCenter(c.center);
        // Vector3.length 是**方法**不是属性：漏掉 `()` 会得到 NaN → 相机位置 NaN →
        // 每次 draw call 都执行但画面上什么都没有（实测 978 次 drawArrays、非背景像素 0）。
        c.radius = Math.max(0.5, box.getSize(new V3()).length() * 0.5);
      } else {
        c.center.set(0, 0, 0);
        c.radius = 1;
      }
      return {
        ok: true, code: 'ok', reason: '', partId: String(partId),
        source: meta.source, real: meta.real, why: meta.why,
        edges: Boolean(c.edges), glass: Boolean(c.glassMesh), extras: extrasAdded, triCount: meta.triCount,
      };
    }

    function resetPose(c, view) {
      c.az = view.az; c.el = view.el; c.dist = 1;
      c.pendingAz = 0; c.pendingEl = 0; c.pendingZoom = 1;
      c.userInteracted = false;
    }

    function flushPendingPose(c) {
      if (c.pendingAz || c.pendingEl) {
        c.az += c.pendingAz;
        c.el = Math.max(-85, Math.min(85, c.el + c.pendingEl));
        c.pendingAz = 0; c.pendingEl = 0;
        c.userInteracted = true;
      }
      if (c.pendingZoom !== 1) {
        c.dist = Math.max(0.5, Math.min(3, c.dist * c.pendingZoom));
        c.pendingZoom = 1;
        c.userInteracted = true;
      }
    }

    const detailMount = (container, partId, opts = {}) => {
      /**
       * 打开详情就发起这一件的按件几何加载（不 await）。
       *
       * 常见情况下它已经在缓存里了（库卡出图时由 makeAssetAwareThumbnails 的资产门预取过），
       * 这里覆盖的是「从待选条/属性栏直接进详情、库卡还没出过图」的路径：
       * 先按参数化画出来（同步路径不能等），加载完成后由 onGeometryAssetReady 触发重绘。
       */
      try { if (hasGeomAsset(partId) && !peekGeomAsset(partId)) loadGeomAsset(partId).catch(() => {}); } catch { /* 未就绪 */ }
      const color = opts.color ?? WIREFRAME_GRAY;
      const view = opts.view || { az: 38, el: 26 };
      const hadCtx = Boolean(ctx);
      const wasVisible = Boolean(ctx && ctx.visible);
      const isSamePart = Boolean(ctx && ctx.currentPartId === String(partId));
      const c = ensureContext();
      const preservePose = hadCtx && isSamePart && !opts.resetView && (Boolean(opts.preserveView) || wasVisible);
      c.visible = true;
      c.currentPartId = String(partId);
      // 只有首次挂载 / 换件 / 显式 resetView 才重置视角与累计量；同一零件热升级/重挂保留用户当前观测角度
      if (!preservePose) {
        resetPose(c, view);
      } else {
        flushPendingPose(c);
      }
      attach(c, container);
      const part = setPart(c, partId, color);
      if (!part.ok) {
        // 明确失败：不渲染、不返回适配器。把 partId / 来源 / 原因交给调用方显示，
        // 而不是让调用方只看到一句「未就绪」。
        c.visible = false;
        try { env.getThumbnails().resume(); } catch { /* 未就绪 */ }
        const err = new Error('零件 ' + partId + '：' + part.reason);
        err.code = part.code;
        err.partId = part.partId;
        err.source = part.source;
        err.detail = part;
        throw err;
      }
      render(c);
      const ad = makeAdapter(c, view, color);
      ad.lastPartResult = part;
      // 详情可见期间，让缩略图队列让路（两者共用主线程，软件渲染下叠加会成倍拉长帧时间）。
      // 关闭/换件/销毁时恢复——由 library-detail 的 close()/open() 通过 setVisible 驱动。
      const origSetVisible = ad.setVisible;
      ad.setVisible = (on) => {
        origSetVisible(on);
        try {
          if (on) env.getThumbnails().pause(); else env.getThumbnails().resume();
        } catch { /* 缩略图未就绪 */ }
      };
      try { env.getThumbnails().pause(); } catch { /* 未就绪 */ }
      return ad;
    };

    // QA 钩子：把详情适配器本体暴露出来，供真实浏览器验收直接驱动「用户踩的那条路径」。
    // 与文件里既有的 orbitDiagnostics / projectWorldPoint 等只读 QA 出口同一性质；
    // 不改任何生产行为（不设置时无人读它）。
    if (typeof window !== 'undefined') window.__BK_DETAIL_MOUNT__ = detailMount;
    return detailMount;

    function makeAdapter(c, view, color) {
      return {
        reusable: true,
        setPart(nextPartId, nextColor) {
          const isSamePart = c.currentPartId === String(nextPartId);
          const resolvedColor = nextColor !== undefined ? nextColor : (isSamePart ? (c.currentColor ?? color) : color);
          const res = setPart(c, nextPartId, resolvedColor);
          // 失败时不渲染：宁可留空，也不要画出上一件的残余或半成品
          if (!res.ok) { this.lastPartResult = res; return res; }
          c.currentPartId = String(nextPartId);
          if (!isSamePart) {
            resetPose(c, view);
          } else {
            // 同件替换真实网格期间若存在未落帧的拖拽/缩放累计量，立即合入以保证视角不回跳也不丢失
            flushPendingPose(c);
          }
          render(c);
          this.lastPartResult = res;
          return res;
        },
        setColor(code) {
          c.currentColor = code;
          if (c.mesh) c.mesh.material = mats(code).solid;
          if (c.edges) c.edges.material = mats(code).edge;
          if (c.glassMesh) c.glassMesh.material = glassMat;
          for (const em of (c.extraMeshes || [])) { /* extras 用各自颜色码，换主色不改它们 */ void em; }
          render(c);
        },
        resetView() {
          resetPose(c, view);
          render(c);
        },
        orbitBy(dAz = 0, dEl = 0) {
          if (!c.visible) return;
          c.userInteracted = true;
          c.pendingAz += dAz;
          c.pendingEl += dEl;
          schedule(c);
        },
        zoomBy(factor = 1) {
          if (!c.visible || !Number.isFinite(factor) || factor <= 0) return;
          c.userInteracted = true;
          c.pendingZoom *= factor;
          schedule(c);
        },
        setAutoRotate(on) {
          c.auto = Boolean(on);
          if (c.auto) schedule(c);
        },
        setVisible(on) {
          c.visible = Boolean(on);
          if (!c.visible) {
            c.auto = false;
            if (c.raf) { cancelAnimationFrame(c.raf); c.raf = 0; }
            return;
          }
          requestAnimationFrame(() => { if (c.visible) resize(c); });
        },
        dispose() {
          c.disposed = true;
          if (c.raf) { cancelAnimationFrame(c.raf); c.raf = 0; }
          if (c.ro) { c.ro.disconnect(); c.ro = null; }
          while (c.group.children.length) c.group.remove(c.group.children[0]);
          c.renderer.dispose();
          c.canvas.remove();
          ctx = null;
        },
        /** QA 只读查询：详情预览是否真的挂着一个可绘制的场景（不含写入口）。 */
        debugSummary() {
          return {
            canvasConnected: Boolean(c.canvas.isConnected),
            canvasSize: [c.canvas.width, c.canvas.height],
            groupChildren: c.group.children.length,
            radius: c.radius,
            center: c.center.toArray(),
            camera: c.camera.position.toArray(),
            az: c.az, el: c.el, dist: c.dist,
            visible: c.visible,
            drawCalls: c.renderer.info?.render?.calls ?? null,
            triangles: c.renderer.info?.render?.triangles ?? null,
          };
        },
      };
    }
  }

  return createDetailMount;
}
