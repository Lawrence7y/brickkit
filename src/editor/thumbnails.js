// 共享 WebGL 上下文与缩略图（PRD §8：全库网格虚拟化，静态缩略图按需生成/缓存；
// 详情与主场景少量 WebGL 上下文复用；不为每张卡开 canvas）。

import * as THREE from 'three';
import { colorOf } from '../viewer/geom.js';
import { GEOM_TRANSFORM_VERSION } from '../viewer/ldraw-geom.js';
import { WIREFRAME_GRAY } from './contracts.js';
import { partDisplayGeometry, displayGeometryStatus, onGeometryAssetReady, onLdrawPackReady } from './display-geometry.js';

/**
 * 让出一个**宏任务**。
 *
 * 用 MessageChannel 而不是 `setTimeout(0)` 或 `requestAnimationFrame`：
 *   · setTimeout 在嵌套场景下会被浏览器夹到 4ms 起；
 *   · rAF 要等下一次合成，软件渲染下单帧可达数百毫秒——每张缩略图都等一帧
 *     等于把「25 张图」拖成「25 帧」；
 *   · MessageChannel 的 onmessage 是宏任务，排在当前任务之后立刻执行，
 *     既让浏览器有机会跑光栅化，又不额外等显示帧。
 */
function yieldMacrotask() {
  return new Promise((resolve) => {
    if (typeof MessageChannel === 'function') {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
      ch.port2.postMessage(0);
      return;
    }
    setTimeout(resolve, 0);
  });
}

/**
 * 单个离屏渲染器，轮流为任意零件出图。
 * 尺寸固定（默认 160px），靠 CSS 放大到卡片；这样缓存可以跨屏幕尺寸复用。
 */
function createThumbRenderer(size = 160) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  /**
   * `antialias: false`（2026-10-29 第三轮，实测）。
   *
   * MSAA 在 SwiftShader 上按 4 倍填充率算：同一批 25 件零件，开抗锯齿时
   * `toBlob` 的同步回读 p50=125ms / p95=361ms；关掉后 p50=15ms / p95=225ms，
   * 首个长任务从 1434ms 降到 968ms（out/perf-prefetch-after vs .tmpwork/agent-b/perf-ab2）。
   *
   * 代价可控：缩略图只有 160px，卡片显示尺寸 ≈128px，边缘锯齿在 1px 以内；
   * 且道具网格本身带 LDraw 边线（LineSegments），轮廓清晰度不依赖 MSAA。
   */
  const renderer = new THREE.WebGLRenderer({
    canvas, antialias: false, alpha: true, preserveDrawingBuffer: true,
  });
  /**
   * 缩略图渲染器同样关掉着色器错误检查。
   *
   * 它默认对每个首次编译的材质做一次同步回读（`getProgramInfoLog` + `getShaderInfoLog`×2
   * + `getProgramParameter(LINK_STATUS)`）。实测（`tools/qa-libopen-coldwarm.mjs` 的
   * profile，打开零件库窗口内）这段占 34ms；缩略图只有一种材质变体，检查一次就够了，
   * 之后每张图都是同一个程序——但 Three.js 是按 program 检查，这一项只付一次。
   * 关掉仍然省，因为它发生在**打开弹窗的那一帧**里，正好压在用户等待的窗口上。
   *
   * 注意：这是构造后赋值，不是构造参数（见 `src/viewer/main.js` 里同样的说明）。
   */
  renderer.debug.checkShaderErrors = false;
  renderer.setPixelRatio(1);
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = THREE.NeutralToneMapping;

  const scene = new THREE.Scene();
  scene.environmentIntensity = 0.9;
  /**
   * 缩略图光照：**不再生成 PMREM 环境贴图**。
   *
   * 审计 Round 5 的 GL 墙钟实测：`pmrem.fromScene(new RoomEnvironment())` 仅
   * `getProgramParameter` 一项就阻塞 **701.6ms / 196.5ms**（cubeUV 模糊着色器编译链接本身很贵，
   * 与几何多少无关）。这个渲染器是**独立的 WebGL 上下文**，主场景那份环境贴图不能复用，
   * 于是启动/空闲期要付第二遍同样的钱 —— 实测它正好落在"模型已可见之后"，
   * 变成一个 1380ms 的长任务，用户已经开始操作了才卡住。
   * 128px 的卡片上看不出 IBL 与"半球光+主光+补光"的差别（同一套配平见下），
   * 所以这里用纯灯光，换来这一大块阻塞的彻底消失。
   */
  scene.add(new THREE.HemisphereLight(0xffffff, 0xd9d9de, 1.0));
  const key = new THREE.DirectionalLight(0xffffff, 1.4);
  key.position.set(-4, 9, 7);
  scene.add(key);
  // 补光：替代 IBL 对背光面的贡献，避免卡片侧/底面发黑
  const fill = new THREE.DirectionalLight(0xffffff, 0.45);
  fill.position.set(6, 5, -8);
  scene.add(fill);

  // ── 环境贴图延后到空闲再建 ──
  // `PMREMGenerator.fromScene(new RoomEnvironment())` 会做一整套球面预滤波，
  // 软件渲染下实测**单张 2.2 秒**（实测 breakdown：第一张缩略图 2284ms、第二张 51ms，
  // 目录索引本身只 1ms）。它只影响反射的细腻度，不影响零件可辨认度。
  // 所以先用半球光 + 平行光出第一张（零件立刻可见），空闲时再补环境光并把缓存里
  // 已生成的图作废重画 —— 用户先看到内容，再看到更好的材质。
  let pmrem = null;   // 恒为 null（不再生成环境贴图），保留变量只为 dispose 路径兼容
  /** 是否已完成「上下文 + 首个 program」的分任务预热。 */
  let warmed = false;
  let envReady = false;
  let envTimer = 0;
  const onEnvReady = [];
  /**
   * 环境贴图延后建：**必须等首屏缩略图都出完再开始**。
   *
   * 只靠 requestIdleCallback 不够——库刚打开时浏览器恰好「空闲」，
   * 回调立刻执行，于是 2.2 秒的 PMREM 预滤波正好卡在用户看第一批图的那一刻
   * （实测长任务仍是 2302ms，首批缩略图 0 张）。
   * 现在改成：先让出若干帧（首屏卡片出图）再排环境贴图。
   */
  const ENV_DEFER_FRAMES = 24;
  function scheduleEnv() {
    if (envReady || envTimer) return;
    let frames = 0;
    const defer = () => {
      if (envReady) return;
      if (frames++ < ENV_DEFER_FRAMES && typeof requestAnimationFrame === 'function') {
        envTimer = requestAnimationFrame(defer);
        return;
      }
      const run = () => {
        envTimer = 0;
        if (envReady) return;
        try {
          // 不再建环境贴图（见上方注释）；envReady 仍然置位，让等待方按原时序继续。
          envReady = true;
          for (const cb of onEnvReady.splice(0)) cb();
          /**
           * 顺手把「一张缩略图要用的着色器程序」编译掉。
           *
           * 为什么必须现在做：首张缩略图会付一次材质程序链接（Three.js 内部
           * `getProgramParameter(LINK_STATUS)` + 编译），实测在**用户点开零件库那一帧**
           * 占 53ms（`tools/qa-libopen-coldwarm.mjs` profile 的 `getProgramParameter`）。
           * 这里用同一套场景/材质/相机跑一次离屏 render，让程序在空闲时就建好；
           * 之后每张图都命中已编译程序，打开弹窗的那一帧不再付这笔钱。
           *
           * 代价可控：这一步本来就要建 PMREM 环境贴图（同样在空闲），
           * 编译一个 MeshPhysicalMaterial 变体只多几毫秒，而且**只在空闲预算内做**。
           */
          try {
            const probe = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), matFor(WIREFRAME_GRAY));
            probe.position.set(0, 0, 0);
            scene.add(probe);
            const prevTarget = renderer.getRenderTarget();
            renderer.setRenderTarget(null);
            renderer.render(scene, camera);
            renderer.setRenderTarget(prevTarget);
            scene.remove(probe);
            probe.geometry.dispose();
          } catch { /* 预热失败不影响出图：首张图会自己编译 */ }
        } catch { /* 环境贴图失败就继续用简单光照，不阻塞 */ }
      };
      const ric = globalThis.requestIdleCallback;
      if (typeof ric === 'function') envTimer = ric(run, { timeout: 1500 });
      else envTimer = setTimeout(run, 400);
    };
    envTimer = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(defer) : setTimeout(defer, 400);
  }

  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 400);
  const group = new THREE.Group();
  scene.add(group);

  /**
   * 复用的 Mesh / LineSegments。每张图只换 geometry 与 material，不重建对象。
   * 旧实现每张 `new THREE.Mesh(...)` + `new THREE.LineSegments(...)`：
   * 25 张就是 50 个新对象，每个首帧都要走一遍材质程序查找与 matrixWorld 更新。
   */
  const mesh = {
    mesh: new THREE.Mesh(new THREE.BufferGeometry(), null),
    lines: new THREE.LineSegments(new THREE.BufferGeometry(), null),
    main: null,
  };
  mesh.mesh.frustumCulled = false;
  mesh.lines.frustumCulled = false;
  mesh.mesh.material = new THREE.MeshBasicMaterial({ color: 0xffffff });
  mesh.lines.material = new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.18 });

  /** 每帧复用的临时向量（避免每张图 new 3 个 Vector3，25 张 = 75 个垃圾对象）。 */
  const _v3a = new THREE.Vector3();
  const _v3b = new THREE.Vector3();
  const _v3c = new THREE.Vector3();

  const materials = new Map();
  function matFor(code) {
    if (materials.has(code)) return materials.get(code);
    const c = colorOf(code);
    const m = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(c.hex), roughness: 0.42, metalness: 0,
      clearcoat: 0.25, clearcoatRoughness: 0.4,
      transparent: (c.alpha ?? 1) < 1, opacity: c.alpha ?? 1,
      side: THREE.DoubleSide,
    });
    materials.set(code, m);
    return m;
  }
  const edgeMat = mesh.lines.material;

  /**
   * 渲染一件零件并**异步**编码成 data URL。
   *
   * 为什么必须拆成多个任务（2026-10-29 第三轮，实测归因，见 docs/workbench-plan/note-scroll-issue07.md）：
   *
   * 旧实现把 render → drawImage → toBlob 全塞在**同一个任务**里。CDP CPU profile 显示，
   * 打开零件库后的长任务里 `toBlob` 自身（native）占 29.3%、`getProgramParameter` 等
   * 着色器链接/查询占 ~20%、Three.js 几何构造占 21.9%；而 `drawElements`/`drawArrays`
   * 每次 < 2ms。**真正的耗时不在提交绘制，而在 `toBlob` 的像素回读**：SwiftShader 把
   * 光栅化延迟到回读那一刻才做，于是 toBlob 的**同步返回**就要 237/371/243ms
   * （实测 13 张：syncRet 与回调延迟几乎相等，说明编码也是同步完成的）。
   *
   * 拆成两个任务并不能让光栅化变快，但能让它发生在**两次渲染之间**，而不是
   * 卡在用户的一次点击里；更重要的是让出点是**可取消的**——关闭库/换分类时
   * 队列能立刻停下，不再把旧搜索的图写到新卡上。
   *
   * 关键设计：`signal` 是可选的中止信号（AbortSignal 或 `{aborted}` 对象）。
   * 每个阶段之间检查一次；中止时立刻返回 null，不写缓存、不触发回调。
   *
   * `embedded` 必须**由调用方显式传入**（createThumbnails 在构造时读一次
   * `window.__LDRAW_GEOM__` 并随每个 job 透传）。
   *
   * 为什么不能在这里直接读 `window.__LDRAW_GEOM__`：这函数是 `createThumbRenderer`
   * 的内层闭包，而该批内嵌几何的常量声明在**外层** `createThumbnails` 里。
   * 2026-10-31 曾写成裸引用 `embeddedLdraw`，于是每次出图抛
   * `ReferenceError: embeddedLdraw is not defined`；调用方（virtual-grid / tray-bar）
   * 的 `.catch` 把它当"这件没有几何"静默吞掉，结果**全部缩略图退化成占位方块**，
   * 而详情页正常 —— 这个组合让缺陷看起来像几何数据问题，实际是作用域错误。
   * 现在把依赖作为参数显式传递：作用域错误变成编译期可查的缺参，而不是运行期静默。
   */
  function renderAsync(partId, colorCode = WIREFRAME_GRAY, view = { az: 38, el: 26 }, signal = null, embedded = null) {
    // 真正要出图时才排环境贴图：没人看图就不会付那 2 秒
    scheduleEnv();
    const aborted = () => Boolean(signal && (signal.aborted || signal.cancelled));
    if (aborted()) return Promise.resolve(null);
    /**
     * 几何构造是**同步且不可能分片**的（Three.js 的 ExtrudeGeometry/BufferGeometry 在
     * 一次调用里跑完），但它只在**第一次**碰到这个零件时发生。把它放在本任务最前面，
     * 与后面的 render/toBlob 分属不同任务，长任务的高度就只剩几何本身，而不再叠加
     * 着色器链接与像素回读。
     *
     * 实测（dist 48fcca6f，out/perf-prefetch-before）：首张缩略图那条长任务 = 冷建
     * 首件几何（Three.js `Ao`，21.9% self time）+ 首次着色器链接（`getProgramParameter`
     * 等 ~20%）+ toBlob 回读（29.3%）三者叠加；分片后三者落在三个任务里。
     *
     * 2026-10-31：改走统一显示几何入口。旧实现无条件用参数化外形，库卡因此
     * 与舞台显示不同的形状（用户看到的"库里是方块"）。现在精选件用官方 .dat 网格，
     * 未收录的件回退参数化并由库卡标牌如实说明。
     */
    const d = partDisplayGeometry(partId, { color: colorCode, embedded });
    if (!d.main) {
      mesh.mesh.visible = false;
      mesh.lines.visible = false;
      return Promise.resolve(null);
    }
    const geo = d.main;
    mesh.main = geo;
    mesh.mesh.geometry = geo;
    mesh.mesh.material = matFor(colorCode);
    mesh.mesh.visible = true;
    group.clear();
    group.add(mesh.mesh);
    if (d.extras && Array.isArray(d.extras)) {
      for (const ex of d.extras) {
        const extraMesh = new THREE.Mesh(ex.geo, matFor(ex.code));
        group.add(extraMesh);
      }
    }
    if (d.edges) {
      mesh.lines.geometry = d.edges;
      mesh.lines.visible = true;
      group.add(mesh.lines);
    } else {
      mesh.lines.visible = false;
    }
    if (!geo.boundingBox) geo.computeBoundingBox();
    const box = geo.boundingBox;
    const center = box.getCenter(_v3a);
    const radius = Math.max(0.5, box.getSize(_v3b).length() * 0.5);
    const a = (view.az * Math.PI) / 180, e = (view.el * Math.PI) / 180;
    const dir = _v3c.set(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e));
    const dist = radius / Math.tan((camera.fov * Math.PI) / 360) * 1.18;
    camera.position.copy(dir.multiplyScalar(dist).add(center));
    camera.lookAt(center);
    camera.updateMatrixWorld();

    /**
     * 首帧那条 812ms 长任务实测全部是着色器**同步**等待：`getProgramInfoLog` 269 +
     * `getShaderInfoLog` 183 + `getProgramParameter` 358 = 810ms（逐 API 计时，
     * out/perf-prefetch-trace/first-frame.json）。Three.js 在首次 `render()` 里同步调
     * `getProgramParameter(LINK_STATUS)` 直到链接完成，SwiftShader 下就是几百毫秒停顿。
     *
     * 试过 `renderer.compileAsync()`（Three 0.186 提供）：**本机不可用**——
     * SwiftShader 不提供 `KHR_parallel_shader_compile`（实测 `getExtension` 返回 null，
     * Three 打印一句 warning 后直接退化成同步编译，反而多一次往返）。
     * 所以这里不做异步预编译：这笔一次性成本留在第一张图里并如实记录，
     * 是否要在更早的空闲时机主动付掉属于调用方的调度决策（见报告建议）。
     */
    return renderAndEncode(size, radius, aborted)
      .then((r) => (r ? { ...r, real: Boolean(d.real), source: d.source, fidelity: d.real ? 'real' : 'param' } : null));
  }

  /** 同步渲染 + 同任务 drawImage + 跨任务编码（见 renderAsync 注释里的两条硬约束）。 */
  function renderAndEncode(size, radius, aborted) {
    renderer.render(scene, camera);
    /**
     * `drawImage` **必须**紧跟 `render()`，同一任务内完成；`preserveDrawingBuffer` 必须为 true。
     *
     * 两条都是实测硬约束（2026-10-29 第三轮，各 5 轮 A/B）：
     *   · 把 `drawImage` 推到下一个宏任务 → 25 张缩略图**全部空白**；
     *   · `preserveDrawingBuffer: false`（即便 drawImage 与 render 同任务）→ 也**全部空白**。
     *     说明 Three.js 的 render 之后缓冲一旦离开当前 JS 调用就失效。
     * 所以这两个都不是性能可调项，而是「能读到图」的前提。要削减回读成本只能靠
     * 降低填充量（`antialias:false`，实测把 toBlob 同步阻塞中位数减半）或在 GPU 侧
     * 异步编码（OffscreenCanvas + Worker，本机 SwiftShader 不支持可靠验证，见报告）。
     *
     * 真正昂贵的像素回读/编码发生在 `toBlob` 里；那一步跨一个宏任务，
     * 所以取消检查点落在两次回读之间，不必等整批跑完。
     */
    const out = document.createElement('canvas');
    out.width = out.height = size;
    const ctx2 = out.getContext('2d');
    ctx2.drawImage(canvas, 0, 0);
    // 透明背景改白底（卡片本身白底，视觉一致）；JPEG 体积也远小于 PNG
    ctx2.globalCompositeOperation = 'destination-over';
    ctx2.fillStyle = '#ffffff';
    ctx2.fillRect(0, 0, size, size);
    ctx2.globalCompositeOperation = 'source-over';

    /**
     * 编码前让出一个宏任务：`toBlob` 会等到像素真正可读才返回（SwiftShader 下是
     * 百毫秒级的同步回读）。放到下一任务，至少让取消检查点落在两次昂贵回读之间。
     */
    return yieldMacrotask().then(() => (aborted() ? null : encodeCanvas(out, radius, aborted)));
  }

  /** 把 2D 画布编码成 data URL。中止时返回 null（不写缓存、不回调旧卡片）。 */
  function encodeCanvas(out, radius, aborted) {
    return new Promise((resolve) => {
      const finish = (url) => resolve(url ? { canvas: out, url, radius } : null);
      if (aborted()) { finish(null); return; }
      if (typeof out.toBlob !== 'function') {
        // 兜底（极老浏览器）：退回同步编码
        finish(out.toDataURL('image/jpeg', 0.82));
        return;
      }
      /**
       * `toBlob` 的回调里也要再检查一次中止：编码期间用户可能已经关库/换分类。
       * 这时把结果丢掉（resolve null），队列就不会把旧图写进新卡。
       */
      out.toBlob((blob) => {
        if (aborted()) { finish(null); return; }
        if (!blob) { finish(out.toDataURL('image/jpeg', 0.82)); return; }
        const fr = new FileReader();
        fr.onload = () => finish(aborted() ? null : String(fr.result || ''));
        fr.onerror = () => finish(out.toDataURL('image/jpeg', 0.82));
        fr.readAsDataURL(blob);
      }, 'image/jpeg', 0.82);
    });
  }

  function dispose() {
    for (const m of materials.values()) m.dispose();
    edgeMat.dispose();
    if (pmrem) pmrem.dispose();
    renderer.dispose();
  }

  /** 环境贴图就绪时的回调（缓存需要据此重画一遍更精细的图）。 */
  function whenEnvReady(cb) {
    if (envReady) { cb(); return; }
    onEnvReady.push(cb);
    scheduleEnv();
  }

  /**
   * 预热：把**首次使用才付**的两笔成本拆成两个任务。
   *
   * 只读复核（子代理C）在整合构建上抓到：首次打开零件库会出现一条 106ms 长任务，
   * CPU profile 归因是 `getContext 43ms + 首个 program 编译 ~100ms + toBlob 25ms` 叠在同一个任务里——
   * 也就是「惰性外壳把建 DOM 搬走了，但缩略图渲染器的首次初始化没有分批」。
   *
   * 现在拆成：
   *   · 任务 1：建渲染器（拿 WebGL 上下文）；
   *   · 任务 2：`compileAsync` 让首个 program 并行链接（不阻塞主线程），再等它就绪。
   * 之后第一张图只剩「提交绘制 + 回读」，不再和上下文/编译叠在一起。
   */
  async function warmup(yieldToMacro) {
    if (warmed) return true;
    // 上下文已经在构造时建好（本函数属于该渲染器的闭包）；这里负责把
    // 「首个 program 的并行编译」拆到下一个任务里，避免和真正出图叠在一起。
    await yieldToMacro();                                  // 让出：上下文创建单独一个任务
    /**
     * 关键：`renderer.compileAsync(scene, camera)` 只会编译**场景里真实存在的对象**。
     * 预热时缩略图场景还是空的（第一个零件还没来），于是这一步等于空转——
     * 实测首次打开仍有 107ms 长任务、getProgramParameter 123.8ms（复核方归因）。
     * 所以先放一个临时探针网格（同样的 `matFor()` 材质 + 边线材质），编译完即移除。
     */
    const probeMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), matFor(WIREFRAME_GRAY));
    const probeEdges = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)), edgeMat,
    );
    probeMesh.add(probeEdges);
    scene.add(probeMesh);
    try {
      if (typeof renderer.compileAsync === 'function') await renderer.compileAsync(scene, camera);
      else if (typeof renderer.compile === 'function') renderer.compile(scene, camera);
    } catch { /* 预热失败不影响按需编译 */ } finally {
      scene.remove(probeMesh);
      probeMesh.geometry.dispose();
      probeEdges.geometry.dispose();
    }
    warmed = true;
    return true;
  }

  return {
    renderAsync, dispose, size, whenEnvReady, warmup,
    get envReady() { return envReady; },
    get warmed() { return warmed; },
    get scene() { return scene; },
    get camera() { return camera; },
  };
}

/**
 * 缩略图服务：LRU 内存缓存 + 串行渲染队列 + 可选持久化（IndexedDB / localStorage）。
 * 渲染队列串行是为了复用同一个 WebGL 上下文（不为每张卡开 canvas）。
 */
export function createThumbnails({ size = 160, cacheLimit = 240, persist = null, hasGeometry = null, onEnvRefine = null, isRealReady = null, _renderer = null } = {}) {
  /**
   * 模型内嵌的 LDraw 烘焙（`window.__LDRAW_GEOM__`）。缩略图与舞台必须**同源**：
   * 舞台优先用它，缩略图不跟着用就会出现「库里和模型里形状不一样」。
   * 没有内嵌时由 display-geometry 走精选真实几何包。
   */
  const embeddedLdraw = (typeof window !== 'undefined' && window.__LDRAW_GEOM__) || null;
  let renderer = _renderer || null;
  let disposed = false;
  const mem = new Map();            // key → { url, canvas, tier, fidelity, real, partId }
  const pending = new Map();        // key → Promise
  const queue = [];
  const seenColors = new Set([WIREFRAME_GRAY, 0, 1, 4, 14, 15, 71, 72]);
  const partEpochs = new Map();     // partId → number (bumped on invalidateParts)
  const paramEpochs = new Map();    // partId → number (bumped on invalidateParametric)
  let globalParamEpoch = 0;
  const partEpochOf = (pid) => partEpochs.get(String(pid)) || 0;
  const paramEpochOf = (pid) => paramEpochs.get(String(pid)) || 0;
  let running = false;
  /** 管线是否已预热过（drain 的第一张图之前要分任务预热一次）。 */
  let warmedOnce = false;
  /**
   * 让路开关：详情预览正在被拖动/自动旋转时，缩略图队列必须**暂停**。
   *
   * 两者共用同一块主线程（缩略图 renderer 与详情 renderer 是两个上下文，但都在主线程上
   * 提交 draw call）。实测详情拖动期间的长任务（最长 1.85s）与缩略图队列的 MessageChannel
   * 让出节奏完全重合：每让出一次就有一张图在软件渲染里画完，正好插在用户的手指之间。
   * 这里提供一个显式的 yield 控制口，由主会话在「详情可见且用户正在交互」时置位；
   * 队列不丢任务，只是把出图推迟到用户松手之后。
   */
  let paused = false;
  const pause = () => { paused = true; };
  const resume = () => {
    if (!paused) return;
    paused = false;
    if (queue.length) drain();
  };
  const isPaused = () => paused;
  /**
   * 让出主线程用的通道：MessageChannel 的 postMessage 是宏任务，
   * 会排在当前宏任务之后立刻执行，不受 rAF 帧边界（软件渲染 300ms+）拖累。
   *
   * **惰性创建 + 可关闭**：这个通道一旦建立（`port1.onmessage` 挂着），
   * Node 与浏览器都会把它当作活跃句柄。旧实现（以及本分支的第一版）在
   * `createThumbnails()` 里无条件 new 一个并永不关闭——后果是**只创建服务、
   * 不出图的调用方永远无法退出**：`node --test` 跑到创建过缩略图服务的用例就挂住
   * （实测挂 10 分钟不退，`timeout 20` 报 124）。现在改成第一次真正需要让出时才建，
   * 并在 `dispose()` 里关闭两个 port。
   */
  let yieldChannel = null;
  function ensureYieldChannel() {
    if (yieldChannel) return yieldChannel;
    if (typeof MessageChannel !== 'function') return null;
    const ch = new MessageChannel();
    const outs = new Set();
    ch.port1.onmessage = () => { for (const fn of [...outs]) fn(); };
    yieldChannel = {
      port2: ch.port2,
      // 每次让出都要换成当前 step；用集合保证同一时刻只有一个待执行
      bind(fn) { outs.clear(); outs.add(fn); },
      close() {
        try { ch.port1.onmessage = null; ch.port1.close(); ch.port2.close(); } catch { /* 已关 */ }
        outs.clear();
        yieldChannel = null;
      },
    };
    return yieldChannel;
  }

  /**
   * 缩略图缓存键。
   *
   * 必须带**几何变换版本号**：缩略图缓存是**持久化**的（IndexedDB），存的是渲染出来的
   * 位图。上一次基准面口径下画出来的卡片图，在新口径下是"零件整体偏了 0.6 格"的旧图；
   * 不换键就永远不会重画——用户看到的库卡与舞台对不上，而且怎么刷新都不变。
   * 变量表见 src/viewer/ldraw-geom.js 的 GEOM_TRANSFORM_VERSION 注释。
   */
  /**
   * 当前几何模式标记（参与缓存键）。
   *
   * 【r12 修，第九次审查 §1.3 反例 1】键里原来只有「变换版本 + 件号 + 颜色」，**没有几何模式**。
   * 而缩略图缓存是持久化的（IndexedDB）：先在 ldraw 模式生成过 3001 的卡片图（700 面真实网格），
   * 之后用 `--geom param` 打开，卡片会**直接命中旧图**，根本不触发 partDisplayGeometry ——
   * 于是「入口已经受 forceParam 控制」这件事在用户看到画面上完全不生效。
   * 模式进键之后，两种模式各存各的，互不覆盖。
   */
  const geomMode = () => (typeof window !== 'undefined' && window.__GEOM_PARAM__ === true ? 'param' : 'ldraw');
  const realReady = (partId) => {
    if (geomMode() === 'param') return false;
    try {
      if (typeof isRealReady === 'function') return Boolean(isRealReady(partId));
      return Boolean(displayGeometryStatus(partId, embeddedLdraw).real);
    } catch { return false; }
  };
  const tierOf = (partId) => (geomMode() === 'param' ? 'param' : (realReady(partId) ? 'real' : 'param'));
  const keyWithTier = (partId, color, tier) => `v${GEOM_TRANSFORM_VERSION}:${geomMode()}:${tier}:${partId}@${color}`;
  const keyOf = (partId, color) => keyWithTier(partId, color, tierOf(partId));
  const legacyKeyOf = (partId, color) => `v${GEOM_TRANSFORM_VERSION}:${geomMode()}:${partId}@${color}`;
  const known = (partId) => (typeof hasGeometry === 'function' ? hasGeometry(partId) : true);

  function serializePersisted(entry) {
    return JSON.stringify({
      v: 1,
      tier: entry.tier || (entry.real ? 'real' : 'param'),
      fidelity: entry.fidelity || (entry.real ? 'real' : 'param'),
      real: Boolean(entry.real),
      source: entry.source || null,
      url: entry.url,
    });
  }

  function parsePersisted(raw) {
    if (!raw) return null;
    if (typeof raw === 'object' && raw.url) {
      const tier = raw.tier || raw.fidelity || (raw.real === false ? 'param' : 'real');
      return { url: String(raw.url), tier, real: raw.real !== undefined ? Boolean(raw.real) : tier === 'real' };
    }
    if (typeof raw === 'string') {
      if (raw.startsWith('{')) {
        try {
          const obj = JSON.parse(raw);
          if (obj && obj.url) {
            const tier = obj.tier || obj.fidelity || (obj.real === false ? 'param' : 'real');
            return { url: String(obj.url), tier, real: obj.real !== undefined ? Boolean(obj.real) : tier === 'real' };
          }
        } catch { /* 退回字符串处理 */ }
      }
      return { url: raw, tier: 'untagged', real: true };
    }
    return null;
  }

  /** 环境/质量升级后作废「真图」缓存（占位与 SVG 不动），让可见卡片重画。 */
  function refineCache() {
    for (const [k, v] of [...mem]) {
      if (!v || v.placeholder || !/^data:image\/(png|jpeg)/.test(String(v.url || ''))) continue;
      mem.delete(k);
    }
    onEnvRefine?.();
  }

  function ensureRenderer() {
    if (!renderer) {
      renderer = createThumbRenderer(size);
      // 环境贴图晚一步就绪：把已经用「简单光照」画出来的图作废，
      // 让仍在视口里的卡重画一遍。否则首屏会永久停在低质量那一版。
      renderer.whenEnvReady?.(refineCache);
    }
    return renderer;
  }

  /**
   * 预热缩略图管线（**分任务**）：建上下文 → 让出 → 编译首个 program → 让出。
   * 由主会话在「首帧之后、用户开库之前」的空闲窗口调用，也由 drain() 在真正需要时兜底。
   * 这样即使冷打开（?noprewarm=1）也不会把 43ms + 100ms 叠成一个 106ms 长任务。
   */
  async function warmup() {
    const r = ensureRenderer();
    if (!r || typeof r.warmup !== 'function') return false;
    return r.warmup(yieldMacro);
  }

  /** 真让出到宏任务（允许浏览器绘制），用于把预热拆成多个任务。 */
  function yieldMacro() {
    return new Promise((resolve) => {
      const ch = ensureYieldChannel();
      if (ch) { ch.bind(resolve); ch.port2.postMessage(0); return; }
      setTimeout(resolve, 0);
    });
  }

  function drain() {
    if (running || paused || disposed) return;
    running = true;
    /**
     * 串行出图，一次一张，完成后再取下一张。
     *
     * 关键修复：若期间 cancelPending() 推进了 generation，旧步结束时不得把 running=false
     * 后直接甩手离开而把新队列丢在 queue 里饿死（#2b 离线搜 3001 卡在"加载中"的根因之一）。
     */
    const gen = generation;
    const step = () => {
      if (disposed) {
        running = false;
        return;
      }
      if (gen !== generation) {
        running = false;
        if (!paused && queue.length) drain();
        return;
      }
      if (paused) {
        // 暂停：释放 running，恢复时从 resume() 继续 drain。
        running = false;
        return;
      }
      const job = queue.shift();
      if (!job) { running = false; return; }
      if (job.cancelGen !== generation || partEpochOf(job.partId) !== job.partEpoch) {
        job.resolve(null);
        if (!paused && queue.length) {
          const ch = ensureYieldChannel();
          if (ch) { ch.bind(step); ch.port2.postMessage(0); return; }
          setTimeout(step, 0);
        } else {
          running = false;
        }
        return;
      }
      const abortSignal = {
        get aborted() {
          return disposed || job.cancelGen !== generation || partEpochOf(job.partId) !== job.partEpoch;
        },
      };
      const finishRender = (r) => {
        if (!r || abortSignal.aborted) { job.resolve(null); return; }     // 已取消或被中止
        const isReal = Boolean(r.real);
        const tier = isReal ? 'real' : 'param';
        const out = {
          ...r,
          partId: job.partId,
          real: isReal,
          tier,
          fidelity: r.fidelity || tier,
        };
        const paramStale = !isReal && geomMode() === 'ldraw' && (
          paramEpochOf(job.partId) !== job.paramEpoch
          || globalParamEpoch !== job.globalParamEpoch
          || realReady(job.partId)
        );
        // 占位轮廓与（非 param 模式下的）低级参数化结果绝不锁死持久化通道；
        // 若渲染期间真实几何已就绪或 param 已被作废，也不回写过期 param 缓存
        if (!out.placeholder && out.url && !paramStale) {
          const storeKey = keyWithTier(job.partId, job.color, tier);
          mem.set(storeKey, out);
          if (isReal) mem.delete(keyWithTier(job.partId, job.color, 'param'));
          while (mem.size > cacheLimit) {
            const first = mem.keys().next().value;
            mem.delete(first);
          }
          if (persist && (isReal || geomMode() === 'param')) {
            persist.set(storeKey, serializePersisted(out)).catch(() => {});
          }
        }
        job.resolve(out);
      };
      Promise.resolve()
        .then(() => (warmedOnce ? null : warmup().then(() => { warmedOnce = true; })))
        .then(() => {
          if (abortSignal.aborted) return null;
          return ensureRenderer().renderAsync(job.partId, job.color, job.view, abortSignal, embeddedLdraw);
        })
        .then((r) => {
          if (!r || abortSignal.aborted) return r;
          // 渲染/编码让出期间真实几何刚就绪：立刻用真实网格重画一次，绝不交付刚过期的平底参数图
          if (!r.real && geomMode() === 'ldraw' && realReady(job.partId)) {
            return ensureRenderer().renderAsync(job.partId, job.color, job.view, abortSignal, embeddedLdraw);
          }
          return r;
        })
        .then(finishRender)
        .catch((err) => job.reject(err))
        .then(() => {
          if (disposed || paused) { running = false; return; }
          if (gen !== generation) {
            running = false;
            if (queue.length) drain();
            return;
          }
          if (!queue.length) { running = false; return; }
          // 一张之后让出一个宏任务：既不饿死渲染帧，也不像旧版那样按帧等待
          const ch = ensureYieldChannel();
          if (ch) { ch.bind(step); ch.port2.postMessage(0); return; }
          setTimeout(step, 0);
        });
    };
    step();
  }

  let generation = 0;
  function cancelPending() {
    generation += 1;
    pending.clear();
    for (const job of queue.splice(0)) job.resolve(null);
  }

  /**
   * 取缩略图。命中缓存同步返回（仍包成 Promise，调用点统一）。
   * 几何缺失时返回轮廓占位，不画错误替代件（PRD §4.1）。
   */
  async function get(partId, opts = {}) {
    const color = opts.color ?? WIREFRAME_GRAY;
    seenColors.add(color);
    const view = opts.view || { az: 38, el: 26 };
    // 目录里没有这个零件：给占位轮廓，绝不渲染一个「长得像」的替代件
    if (!known(partId)) return placeholder();
    const key = keyOf(partId, color);
    if (mem.has(key)) {
      const hit = mem.get(key);
      if (hit && !hit.placeholder && !(geomMode() === 'ldraw' && hit.tier === 'param' && realReady(partId))) {
        return hit;
      }
      mem.delete(key);
    }
    if (pending.has(key)) return pending.get(key);

    const cancelGen = generation;
    const myPartEpoch = partEpochOf(partId);
    const myParamEpoch = paramEpochOf(partId);
    const myGlobalParamEpoch = globalParamEpoch;

    const p = (async () => {
      if (persist) {
        const cached = await persist.get(key).catch(() => null);
        if (disposed || cancelGen !== generation || partEpochOf(partId) !== myPartEpoch) return null;
        const parsed = parsePersisted(cached);
        if (parsed && parsed.url) {
          const isParamTier = parsed.tier === 'param' || parsed.real === false;
          const staleUntagged = geomMode() === 'ldraw' && parsed.tier === 'untagged' && realReady(partId);
          if (!(geomMode() === 'ldraw' && (isParamTier || staleUntagged) && realReady(partId)) && !(geomMode() === 'ldraw' && isParamTier)) {
            const tier = parsed.tier === 'param' ? 'param' : 'real';
            const out = {
              url: parsed.url,
              canvas: null,
              partId: String(partId),
              tier,
              fidelity: tier,
              real: tier === 'real',
            };
            mem.set(key, out);
            return out;
          }
        }
      }
      return new Promise((resolve, reject) => {
        if (disposed || cancelGen !== generation || partEpochOf(partId) !== myPartEpoch) {
          resolve(null);
          return;
        }
        queue.push({
          key, partId, color, view, resolve, reject, cancelGen,
          partEpoch: myPartEpoch, paramEpoch: myParamEpoch, globalParamEpoch: myGlobalParamEpoch,
        });
        drain();
      });
    })().finally(() => {
      if (pending.get(key) === p) pending.delete(key);
    });
    pending.set(key, p);
    return p;
  }

  function invalidateParts(partIds) {
    if (!partIds || !partIds.length) return;
    const set = new Set(partIds.map(String));
    for (const pid of set) partEpochs.set(pid, partEpochOf(pid) + 1);
    const delFn = persist && (persist.del || persist.delete);
    for (const [k, v] of [...mem]) {
      const pid = v?.partId || k.match(/:([^:]+)@[^@]*$/)?.[1];
      if (pid && set.has(String(pid))) {
        mem.delete(k);
        if (delFn) delFn.call(persist, k)?.catch?.(() => {});
      }
    }
    for (const [k] of [...pending]) {
      const pid = k.match(/:([^:]+)@[^@]*$/)?.[1];
      if (pid && set.has(String(pid))) pending.delete(k);
    }
    if (delFn) {
      for (const pid of set) {
        for (const col of seenColors) {
          delFn.call(persist, keyWithTier(pid, col, 'real'))?.catch?.(() => {});
          delFn.call(persist, keyWithTier(pid, col, 'param'))?.catch?.(() => {});
          delFn.call(persist, legacyKeyOf(pid, col))?.catch?.(() => {});
        }
      }
    }
  }

  /** 作废已被参数化临时图占用的缓存条目（当真实几何包或单件资产就绪后调用）。 */
  function invalidateParametric(partIds = null) {
    const filter = partIds ? new Set(partIds.map(String)) : null;
    if (filter) {
      for (const pid of filter) paramEpochs.set(pid, paramEpochOf(pid) + 1);
    } else {
      globalParamEpoch += 1;
    }
    const delFn = persist && (persist.del || persist.delete);
    const removed = [];
    for (const [k, v] of [...mem]) {
      const pid = String(v?.partId || k.match(/:([^:]+)@[^@]*$/)?.[1] || '');
      if (filter && !filter.has(pid)) continue;
      if (v?.tier === 'param' || v?.fidelity === 'param' || v?.real === false || v?.placeholder) {
        mem.delete(k);
        if (pid) removed.push(pid);
        if (delFn) delFn.call(persist, k)?.catch?.(() => {});
      }
    }
    for (const [k] of [...pending]) {
      if (!k.includes(':param:')) continue;
      const pid = k.match(/:([^:]+)@[^@]*$/)?.[1];
      if (!filter || (pid && filter.has(String(pid)))) pending.delete(k);
    }
    return removed;
  }

  function has(partId, color = WIREFRAME_GRAY) {
    const k = keyOf(partId, color);
    const v = mem.get(k);
    if (!v || v.placeholder) return false;
    if (geomMode() === 'ldraw' && v.tier === 'param' && realReady(partId)) return false;
    return true;
  }
  function getSync(partId, color = WIREFRAME_GRAY) {
    const k = keyOf(partId, color);
    const v = mem.get(k);
    if (!v || v.placeholder) return null;
    if (geomMode() === 'ldraw' && v.tier === 'param' && realReady(partId)) {
      mem.delete(k);
      return null;
    }
    return v;
  }

  const offAssetReady = onGeometryAssetReady((info) => {
    const pid = String(info?.partId || '');
    if (pid) invalidateParametric([pid]);
  });
  const offPackReady = onLdrawPackReady(({ source, upgraded = [] } = {}) => {
    if (source && typeof source.has === 'function') {
      const toDrop = new Set(upgraded.map(String));
      for (const [, v] of mem) {
        const pid = String(v?.partId || '');
        if (pid && (v?.tier === 'param' || v?.real === false) && source.has(pid)) toDrop.add(pid);
      }
      if (toDrop.size) invalidateParametric([...toDrop]);
      return;
    }
    invalidateParametric(upgraded.length ? upgraded : null);
  });

  /** 灰模缺几何时的占位轮廓（HTML 层用，不进 WebGL）。 */
  function placeholder(label = '几何未就绪') {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 136" width="120" height="136">
      <defs><pattern id="h" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="0" y1="0" x2="0" y2="6" stroke="#D7DBE2" stroke-width="1.2"/></pattern></defs>
      <rect x="26" y="34" width="68" height="54" rx="6" fill="#F0F2F5" stroke="#D7DBE2" stroke-width="1.5"/>
      <rect x="26" y="34" width="68" height="54" rx="6" fill="url(#h)" opacity=".65"/>
      <text x="60" y="106" text-anchor="middle" font-size="11" fill="#8A919E" font-family="system-ui,sans-serif">${label}</text></svg>`;
    return { url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, canvas: null, placeholder: true };
  }

  function dispose() {
    disposed = true;
    cancelPending();
    offAssetReady();
    offPackReady();
    // 关闭让出通道：否则只创建服务、不出图的调用方进程无法退出（Node 视其为活跃句柄）
    if (yieldChannel) yieldChannel.close();
    if (renderer) { renderer.dispose?.(); renderer = null; }
    mem.clear();
  }

  return {
    get, getSync, has, placeholder, dispose, keyOf, pause, resume, isPaused, cancelPending, warmup, invalidateParts, invalidateParametric,
    get generation() { return generation; },
    get warmed() { return warmedOnce; },
  };
}

/**
 * IndexedDB 持久化（草稿与缩略图共用一个小封装）。
 * 失败必须静默降级到内存，不能让存储问题阻塞编辑（PRD §8：失败显示保存失败并保留内存状态）。
 */
export function createIdbStore({ dbName = 'brickkit-workbench', storeName = 'kv', version = 1 } = {}) {
  let dbp = null;
  const disabled = typeof indexedDB === 'undefined';

  function open() {
    if (disabled) return Promise.reject(new Error('IndexedDB 不可用'));
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName, version);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }

  async function set(key, value) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }
  async function get(key) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  }
  async function del(key) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }
  return { set, get, del, disabled };
}