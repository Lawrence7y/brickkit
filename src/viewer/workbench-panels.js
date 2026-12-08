/**
 * 工作台三块联动面板：左侧模块树、右侧属性栏、底部状态条。
 *
 * 从 `src/viewer/main.js` 抽出的高内聚功能域（F22 行数预算收口）。行为与抽离前逐字一致。
 *
 * 设计要点（沿用原注释，勿删）：
 *   三处必须**同步**反映同一个选择：场景轮廓、模块树高亮、属性栏内容、状态条文字。
 *   它们全部由 setSelectionIds 一个入口驱动，避免「树里高亮 A、属性栏写 B」。
 *   模块树的数据来源只认模型里真实存在的 modules，**不虚构**模块结构。
 *
 * 依赖分两类：纯函数/常量直接 import；运行时单例与可变状态经显式 ctx 注入
 * （仿 shadow.js / xray-ui.js / geom-refresh.js 的工厂模式）。
 * 本模块不含任何套装名/套装号条件分支。
 */
import { cat, colorOf, esc } from './geom.js';
import { partDisplayName, shapeStatus, shapeBadgeHtml } from '../editor/identity.js';
import { HORIZONTAL_BREAK_DIRS, attemptHorizontalDisconnect } from './workbench-helpers.js';

export function createWorkbenchPanels(ctx) {
  const {
    $, documentStore, modelScene, notify, requestRender, selectInScene, setSelectionIds,
    geometryStatus, mouseDrag, getAssemblyUI, commitMove, previewRotation,
    duplicateSelectedPart, returnPartToTray, syncInPlaceBar,
    placement, PLACEMENT_STATES, MODES, jointDrag,
    selection, disconnect, delConfirm,
  } = ctx;

  // ══════════════════════════════════════ 左侧模块树 / 右侧属性栏 / 底部状态条
  //
  // 三处必须**同步**反映同一个选择（补充规范 §三）：场景轮廓、模块树高亮、属性栏内容、
  // 状态条文字。它们全部由 setSelection 一个入口驱动，避免「树里高亮 A、属性栏写 B」。
  //
  // 模块树的数据来源只认模型里真实存在的 modules：没有 modules 时明确显示
  // 「未分组」，**不虚构**模块结构（旧实现按 layer 猜模块会让用户以为模型有模块）。

  const treeState = { open: new Set(), moduleId: null };

  /** 由当前模型算出树的行：整个模型 → 模块（含父子缩进）→ 未分组。 */
  function treeRows() {
    const model = documentStore.modelSnapshot();
    const parts = model.parts || [];
    const mods = modelScene.S.plan?.mods || new Map();
    const hasModules = modelScene.S.hasModules;
    const rows = [{ kind: 'all', id: '__all', label: '整个模型', n: parts.length, d: 0 }];
    if (hasModules) {
      for (const { id, d, m, n } of modelScene.moduleTree()) {
        rows.push({ kind: 'module', id, label: m.label || id, n, d: d + 1 });
      }
      const grouped = new Set();
      for (const o of modelScene.S.objs) if (o.module) grouped.add(o.p.id);
      const loose = parts.filter((p) => !grouped.has(p.id));
      if (loose.length) rows.push({ kind: 'ungrouped', id: '__loose', label: '未分组', n: loose.length, d: 1 });
    }
    // 选中单个零件时，把它也作为一行显示在末尾（让"当前选中"在树里可见并可点击）
    if (selection.ids().length === 1) {
      const p = parts.find((x) => x.id === selection.ids()[0]);
      if (p) rows.push({ kind: 'part', id: p.id, label: `${p.id} · ${modelScene.partLabel(p)}`, n: null, d: 2 });
    }
    return { rows, hasModules, mods };
  }

  const EYE_OPEN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="2.5"/></svg>';
  const EYE_OFF_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 6.2A10.7 10.7 0 0 1 12 6c6.5 0 10 6 10 6a17.7 17.7 0 0 1-3.4 4.1M6.6 6.6A17.7 17.7 0 0 0 2 12s3.5 6 10 6c1.5 0 2.9-.3 4.2-.9"/></svg>';

  function getTreeMemberIds(id, kind) {
    const model = documentStore.modelSnapshot();
    if (kind === 'all') return (model.parts || []).map((p) => p.id);
    if (kind === 'ungrouped') {
      const grouped = new Set(modelScene.S.objs.filter((o) => o.module).map((o) => o.p.id));
      return (model.parts || []).filter((p) => !grouped.has(p.id)).map((p) => p.id);
    }
    if (kind === 'module') {
      return modelScene.S.objs.filter((o) => o.module && moduleChainOf(o.module).includes(id)).map((o) => o.p.id);
    }
    return kind === 'part' && id ? [id] : [];
  }

  function syncTreeShowAllBtn() {
    const btn = $('#btn-tree-show-all');
    if (btn) btn.hidden = modelScene.S.hidden.size === 0;
  }

  $('#btn-tree-show-all')?.addEventListener('click', () => {
    modelScene.showAll();
    renderTree();
    syncTreeShowAllBtn();
    requestRender();
    notify('已显示全部隐藏零件');
  });

  function renderTree() {
    const host = $('#tree-list');
    const emptyNote = $('#tree-empty');
    if (!host) return;
    const { rows, hasModules } = treeRows();
    emptyNote.hidden = hasModules;
    const selSet = new Set(selection.ids());
    const hiddenSet = modelScene.S.hidden;
    host.innerHTML = rows.map((r) => {
      const pressed = r.kind === 'all'
        ? selection.ids().length === (documentStore.modelSnapshot().parts || []).length && selection.ids().length > 0
        : r.kind === 'part' ? selSet.has(r.id) : treeState.moduleId === r.id;
      const canToggleEye = r.kind === 'module' || r.kind === 'ungrouped';
      let allHidden = false;
      if (canToggleEye && hiddenSet.size > 0) {
        const members = getTreeMemberIds(r.id, r.kind);
        allHidden = members.length > 0 && members.every((pid) => hiddenSet.has(pid));
      }
      const eyeBtn = canToggleEye
        ? `<button type="button" class="tree-eye${allHidden ? ' is-hidden' : ''}" data-eye="${esc(r.id)}" data-kind="${r.kind}" aria-pressed="${allHidden ? 'true' : 'false'}" aria-label="${allHidden ? '显示' : '隐藏'} ${esc(r.label)}" title="${allHidden ? '显示该模块' : '隐藏该模块'}">${allHidden ? EYE_OFF_SVG : EYE_OPEN_SVG}</button>`
        : '';
      return `<li class="tree-row${allHidden ? ' is-hidden' : ''}"><button class="tree-item${r.kind === 'part' ? ' is-part' : ''}" data-tree="${esc(r.id)}" data-kind="${r.kind}"
        aria-pressed="${pressed ? 'true' : 'false'}" style="--d:${r.d}">
        <span class="tree-name">${esc(r.label)}</span>${r.n == null ? '' : `<span class="tree-count">${r.n}</span>`}
      </button>${eyeBtn}</li>`;
    }).join('');
    host.querySelectorAll('[data-tree]').forEach((b) => {
      b.addEventListener('click', () => onTreeClick(b.dataset.tree, b.dataset.kind));
      if (b.dataset.kind === 'module') {
        b.addEventListener('mouseenter', () => {
          if (modelScene.S.explode.target > 1e-4) return;
          modelScene.S.hiModule = b.dataset.tree;
          modelScene.refreshLook();
          requestRender();
        });
        b.addEventListener('mouseleave', () => {
          if (modelScene.S.explode.target > 1e-4) return;
          if (modelScene.S.hiModule === b.dataset.tree) {
            modelScene.S.hiModule = null;
            modelScene.refreshLook();
            requestRender();
          }
        });
      }
    });
    host.querySelectorAll('[data-eye]').forEach((eye) => {
      eye.addEventListener('click', (e) => {
        e.stopPropagation();
        const members = getTreeMemberIds(eye.dataset.eye, eye.dataset.kind);
        if (!members.length) return;
        const shouldShow = members.every((pid) => modelScene.S.hidden.has(pid));
        for (const pid of members) {
          if (shouldShow) modelScene.S.hidden.delete(pid);
          else modelScene.S.hidden.add(pid);
        }
        modelScene.refreshLook();
        renderTree();
        syncTreeShowAllBtn();
        requestRender();
      });
    });
    syncTreeShowAllBtn();
  }

  /** 点树：整个模型 / 模块 / 未分组 / 单个零件 —— 场景与属性栏同步。 */
  function onTreeClick(id, kind) {
    if (kind === 'all') {
      treeState.moduleId = null;
      const all = getTreeMemberIds(id, kind);
      setSelectionIds(all);
      notify(`已选中整个模型（${all.length} 件）`);
      return;
    }
    if (kind === 'part') { selectInScene(id); return; }
    // 模块 / 未分组：高亮成员
    const members = getTreeMemberIds(id, kind);
    treeState.moduleId = treeState.moduleId === id ? null : id;
    setSelectionIds(treeState.moduleId ? members : []);
    if (treeState.moduleId) notify(`模块：${labelOfModule(id, kind)} · ${members.length} 件`);
  }

  function moduleChainOf(moduleId) {
    const mods = modelScene.S.plan?.mods || new Map();
    const chain = [moduleId];
    let cur = mods.get(moduleId);
    const seen = new Set([moduleId]);
    while (cur?.parent && !seen.has(cur.parent)) { chain.push(cur.parent); seen.add(cur.parent); cur = mods.get(cur.parent); }
    return chain;
  }

  function labelOfModule(id, kind) {
    if (kind === 'ungrouped') return '未分组';
    const mods = modelScene.S.plan?.mods || new Map();
    return mods.get(id)?.label || id;
  }

  /**
   * 属性浮层的显隐同步：`.has-props` 让右侧滚动区让位（style-v3.css 里有对应规则）。
   *
   * 为什么需要它：属性浮层与滚动区都占右侧竖条，实测 1440×900 选中零件后，
   * `elementFromPoint` 在滚动区中心命中的是 `.props-body` —— 滚动区看得见、滑不动。
   * 浮层必须在上层（要能读），所以只能让它**让位**而不是加 z-index。
   */

  function announceA11y(msg) {
    const a11y = document.getElementById('canvas-a11y-live');
    if (a11y && msg) {
      a11y.textContent = '';
      setTimeout(() => { a11y.textContent = msg; }, 16);
    }
  }

  function syncPropsHost() {
    const el = $('#props');
    const inSidebar = Boolean(el?.closest?.('#wb-panel'));
    const shown = Boolean(el) && !el.hidden && (!inSidebar || selection.ids().length > 0);
    document.body.classList.toggle('has-props', shown);
    /**
     * 手机上 `.has-props` 会把左下工具胶囊与就地条 `display:none`（见 style-v3.css）。
     * 焦点迁移：若焦点在将被隐藏的容器内，或手机端抽屉打开时，主动把焦点移入抽屉首个控件。
     */
    if (shown && !inSidebar) {
      const active = document.activeElement;
      const willHide = active && (
        active.closest?.('#mount-toolbar') || active.closest?.('#mount-inplace')
      );
      const isMobile = matchMedia('(max-width: 767px)').matches;
      if (willHide || isMobile) {
        if (typeof el.querySelector === 'function') {
          const close = el.querySelector('#btn-props-toggle') || el.querySelector('[data-props-close], .props-close, button');
          if (close && typeof close.focus === 'function') close.focus({ preventScroll: true });
        }
      }
    }
  }

  /** 右侧属性栏：名称 / 颜色 / 所属模块 / 连接摘要 / 操作；XYZ 与接口号收进「高级」。 */
  function renderProps() {
    const host = $('#props-body');
    if (!host) return;
    const model = documentStore.modelSnapshot();

    const propsEl = $('#props');
    const propsChip = $('#btn-props-m');
    const inSidebar = Boolean(propsEl?.closest?.('#wb-panel'));
    if (!selection.ids().length) {
      host.innerHTML = `<p class="props-empty">还没有选中零件。<br>在模型里点一下零件，或点上方结构查看属性。</p>`;
      if (propsEl) propsEl.hidden = !inSidebar;
      if (propsChip) propsChip.hidden = true;
      syncPropsHost();
      return;
    }
    // 有选中：侧栏/浮层与入口都可用；用户手动收起（data-props=collapsed）时保持收起
    if (propsChip) propsChip.hidden = inSidebar;
    if (propsEl && (inSidebar || document.body.dataset.props !== 'collapsed')) propsEl.hidden = false;
    syncPropsHost();

    if (selection.ids().length > 1) {
      const isModule = Boolean(treeState.moduleId);
      const title = isModule ? `模块：${esc(labelOfModule(treeState.moduleId, 'module'))}` : `已选中 ${selection.ids().length} 件`;
      const isConfirming = delConfirm.get() && delConfirm.get().ids.join('|') === selection.ids().join('|');
      host.innerHTML = `
        <div class="prop-row"><span class="prop-k">${isModule ? '模块' : '多选'}</span><span class="prop-v">${title}</span></div>
        <div class="prop-row"><span class="prop-k">成员</span><span class="prop-v">${selection.ids().slice(0, 12).map(esc).join('、')}${selection.ids().length > 12 ? ` … 等 ${selection.ids().length} 件` : ''}</span></div>
        ${isConfirming ? `
        <div class="props-confirm-box" role="alert">
          <p class="props-confirm-msg">⚠️ 删除将断开 ${delConfirm.get().detached.length} 件连接</p>
          <div class="props-actions">
            <button data-prop="confirm-delete" class="btn danger">确认删除</button>
            <button data-prop="cancel-delete" class="btn">取消</button>
          </div>
        </div>` : `
        <div class="props-actions">
          <button data-prop="paint">换色</button>
          <button data-prop="return-to-tray">拆回待选区</button>
          <button data-prop="delete">删除</button>
          <button data-prop="clear">取消选择</button>
        </div>`}`;
      bindPropActions();
      return;
    }

    const id = selection.ids()[0];
    const part = (model.parts || []).find((p) => p.id === id);
    if (!part) {
      host.innerHTML = `<p class="props-empty">选中的零件已不在模型里。</p>`;
      return;
    }
    const def = cat.parts[part.part] || null;
    // 名称与简化外形标牌的唯一来源（审计 ISSUE-R3-02：属性栏此前完全没有简化标牌，
    // 且无中文名的件会被拼成裸编号）。与库卡/详情/BOM 调同一组纯函数。
    const nm = partDisplayName(def, part.part);
    const shape = shapeBadgeHtml(shapeStatus(part.part, { geometryStatus }));
    const shapeInfo = shapeStatus(part.part, { geometryStatus });
    const ci = colorOf(part.color);
    const deps = mouseDrag.dependencyOf(id);
    const moduleOf = modelScene.S.byId?.get?.(id)?.module || null;
    const mech = (model.mechanisms || []).find((m) => (m.parts || []).includes(id));
    const connText = deps.connections.length
      ? `已连接到 ${deps.connections.length} 处（组件共 ${deps.compIds.length} 件）`
      : '未连接';

    host.innerHTML = `
      <div class="prop-row"><span class="prop-k">名称</span><span class="prop-v">${esc(nm.primary)}${shape}</span></div>
      <div class="prop-row"><span class="prop-k">编号</span><span class="prop-v">${esc(part.part)}</span></div>
      ${nm.secondary ? `<div class="prop-row"><span class="prop-k">英文名</span><span class="prop-v">${esc(nm.secondary)}</span></div>` : ''}
      <div class="prop-row"><span class="prop-k">外形</span><span class="prop-v">${shapeInfo.simplified
        ? `${esc(shapeInfo.text || '简化外形')}${esc('（不代表实际形状）')}`
        : esc('按渲染层实际输出')}</span></div>
      <div class="prop-row"><span class="prop-k">颜色</span><span class="prop-v"><span class="sw" style="--c:${ci.hex};display:inline-block;vertical-align:-4px;margin-right:6px"></span>${esc(ci.zh)}</span></div>
      <div class="prop-row"><span class="prop-k">所属模块</span><span class="prop-v">${moduleOf ? esc(labelOfModule(moduleOf, 'module')) : '未分组'}</span></div>
      <div class="prop-row"><span class="prop-k">连接</span><span class="prop-v">${esc(connText)}</span></div>
      ${mech ? `<div class="prop-row"><span class="prop-k">可转动</span><span class="prop-v">${esc(mech.label || mech.id)}（${esc(mech.type || '')}）</span></div>` : ''}
      ${(delConfirm.get() && delConfirm.get().ids.join('|') === selection.ids().join('|')) ? `
      <div class="props-confirm-box" role="alert">
        <p class="props-confirm-msg">⚠️ 删除将断开 ${delConfirm.get().detached.length} 件连接</p>
        <div class="props-actions">
          <button data-prop="confirm-delete" class="btn danger">确认删除</button>
          <button data-prop="cancel-delete" class="btn">取消</button>
        </div>
      </div>` : `
      <div class="props-actions">
        <button data-prop="up">上移</button>
        <button data-prop="down">下移</button>
        <button data-prop="rotate">旋转90°</button>
        <button data-prop="duplicate" title="复制当前零件并放置 (Ctrl+D)">复制</button>
        <button data-prop="paint">换色</button>
        <button data-prop="return-to-tray">拆回待选区</button>
        <button data-prop="delete">删除</button>
      </div>`}
      <!-- 连接到别的零件时，单独的移动会被「不许留下悬空」判据拒绝。
           这里常驻一个显式断开入口：用户不必先撞一次失败提示才知道有这条路。
           仍走同一条 commitMove（breakConnections），穿模/悬空判据一条不少。 -->
      ${(deps.connections.length || disconnect.get()) ? `<div class="props-actions props-disconnect-actions">
        <button data-prop="disconnect" aria-pressed="${disconnect.get() ? 'true' : 'false'}" class="${disconnect.get() ? 'active' : ''}">${disconnect.get() ? '已独立断开' : '断开连接'}</button>
        <button data-prop="up-break">断开并上移</button>
        <button data-prop="down-break">断开并下移</button>
        <button data-prop="horiz-break" title="水平方向断开与周围零件的连接并独立移动 1 格">断开并水平移</button>
        <button data-prop="x-neg-break" title="断开连接并向 X-1 格独立移动">← X-1</button>
        <button data-prop="x-pos-break" title="断开连接并向 X+1 格独立移动">X+1 →</button>
        <button data-prop="z-neg-break" title="断开连接并向 Z-1 格独立移动">↑ Z-1</button>
        <button data-prop="z-pos-break" title="断开连接并向 Z+1 格独立移动">↓ Z+1</button>
      </div>` : ''}
      <details class="props-adv">
        <summary>高级（坐标与接口号）</summary>
        <dl>
          <dt>实例</dt><dd>${esc(id)}</dd>
          <dt>位置</dt><dd>x=${part.at[0]} y=${part.at[1]} z=${part.at[2]}</dd>
          <dt>朝向</dt><dd>${esc(part.up || '+y')} · ${Number(part.rot) || 0}°</dd>
          <dt>snot</dt><dd>${Number(part.snot) || 0}</dd>
          <dt>步骤</dt><dd>${Number(part.step) || 1}</dd>
        </dl>
      </details>`;
    bindPropActions();
  }

  function bindPropActions() {
    const host = $('#props-body');
    host.querySelectorAll('[data-prop]').forEach((b) => b.addEventListener('click', () => {
      const act = b.dataset.prop;
      const ids = selection.ids().slice();
      if (act === 'clear') { setSelectionIds([]); return; }
      if (act === 'return-to-tray') {
        returnPartToTray(ids);
        return;
      }
      if (act === 'horiz-break' || HORIZONTAL_BREAK_DIRS[act]) {
        attemptHorizontalDisconnect({
          ids: [ids[0]],
          offset: HORIZONTAL_BREAK_DIRS[act] || null,
          commitMove,
          notify,
        });
        renderProps();
        syncInPlaceBar();
        return;
      }
      if (act === 'disconnect') {
        disconnect.set(!disconnect.get());
        if (disconnect.get()) {
          getAssemblyUI()?.setTool?.('move');
        }
        notify(disconnect.get()
          ? '已开启「独立断开」：可在画布上拖动平移此零件，或用操作条调整高度'
          : '已关闭独立断开模式');
        syncInPlaceBar();
        renderProps();
        return;
      }
      if (act === 'up' || act === 'down' || act === 'up-break' || act === 'down-break') {
        const dy = /up/.test(act) ? 1 : -1;
        const breakConnections = /-break$/.test(act) || Boolean(disconnect.get());
        const dep = mouseDrag.dependencyOf(ids[0]);
        const moveIds = (dep.compIds.length > 1 && !breakConnections) ? dep.compIds : [ids[0]];
        const res = commitMove(moveIds, [0, dy, 0], { breakConnections });
        if (res.ok) {
          const verb = dy > 0 ? '上移' : '下移';
          notify(breakConnections ? `已断开并${verb} 1 片（${moveIds.length} 件）` : `已${verb} 1 片（${moveIds.length} 件）`);
        } else if (!breakConnections && res.canBreak) {
          // 与就地控件条同一处理：把「下一步」做成可点按钮，而不是只念一遍原因
          notify(res.reason, true, {
            label: '断开连接后移动',
            onClick: () => {
              const retry = commitMove(moveIds, [0, dy, 0], { breakConnections: true });
              if (retry.ok) notify(dy > 0 ? `已断开并上移 1 片（${moveIds.length} 件）` : `已断开并下移 1 片（${moveIds.length} 件）`);
              else notify(retry.reason || '断开后仍然放不下，已保持原样', true);
              renderProps();
            },
          });
        } else {
          notify(res.reason || '这个高度放不下，已保持原样', true);
        }
        renderProps();
        syncInPlaceBar();
        return;
      }
      if (act === 'rotate') {
        const p = (documentStore.modelSnapshot().parts || []).find((x) => x.id === ids[0]);
        if (!p) return;
        const next = ((Number(p.rot) || 0) + 90) % 360;
        const chk = previewRotation(ids[0], { rot: next });
        if (!chk.ok) { notify(chk.reason, true); return; }
        const res = documentStore.commitTransaction({ label: '旋转零件', ops: [{ op: 'set-pose', id: ids[0], rot: next }] });
        if (!res.ok) notify(res.errors?.[0]?.msg || '旋转没有通过校验', true);
        else notify(`已原地旋转到 ${next}°`);
        return;
      }
      if (act === 'duplicate') { duplicateSelectedPart(); return; }
      if (act === 'paint') { getAssemblyUI()?.setTool?.('paint', { instantApply: true }); return; }
      if (act === 'delete') {
        const res = getAssemblyUI()?.deleteSelection?.();
        if (res && res.reason === 'needs-confirmation') {
          delConfirm.set({ ids: ids.slice(), detached: res.detached || [] });
          renderProps();
          announceA11y(`警告：删除将导致 ${delConfirm.get().detached.length} 个零件失去连接，请确认删除`);
        }
        return;
      }
      if (act === 'confirm-delete') {
        if (delConfirm.get()) {
          const delIds = delConfirm.get().ids.slice();
          delConfirm.set(null);
          const res = documentStore.commitTransaction({ label: '删除零件（确认断开）', ops: [{ op: 'remove-parts', ids: delIds }] });
          if (res.ok) {
            notify('已确认删除零件');
            announceA11y('零件已删除');
            setSelectionIds([]);
          } else {
            notify(res.errors?.[0]?.msg || '删除失败', true);
          }
        }
        return;
      }
      if (act === 'cancel-delete') {
        delConfirm.set(null);
        renderProps();
        announceA11y('已取消删除操作');
        return;
      }
    }));
  }

  /**
   * 未选中任何零件时状态条上的一句话提示（补充规范 §一 / UX §二）。
   *
   * 分两种情形，因为**空模型**与**有模型但没点中零件**的下一步动作完全不同：
   *   · 空模型（0 件）：唯一有意义的第一步是去零件库挑一件，再从待选区取出——
   *     旧文案「点一下零件选中，按住拖动可移动」对空模型是纯噪音，用户照着做点不到任何东西。
   *   · 有模型：先点选已有零件；同时提示还能从零件库继续挑。
   * 规格要求的措辞是「从零件库挑选零件，再从待选区取出搭建」，两种情形都保留这句。
   */
  function emptyHint() {
    const n = (documentStore.modelSnapshot().parts || []).length;
    if (!n) return '还没有零件：从零件库挑选零件，再从待选区取出搭建';
    return '左键拖拽旋转视角 · 滚轮缩放 · 单击零件打开「断开连接 / 移动 / 旋转 / 拆回待选区」操作条';
  }

  /** 状态条：模式 / 当前选择 / 一条当下可执行的提示。 */
  function syncStatusBar() {
    const mode = $('#sb-mode');
    const sel = $('#sb-selection');
    const hint = $('#sb-hint');
    if (!mode) return;
    const isPlay = document.body.dataset.mode === MODES.play;
    mode.textContent = isPlay ? '试玩' : '搭建';
    if (!selection.ids().length) {
      sel.textContent = '未选择';
      hint.textContent = placement.getState() === PLACEMENT_STATES.placingPreview
        ? '移到目标位置后单击落位 · Esc 取消'
        : isPlay ? '直接拖动活动件演示开合' : emptyHint();
      return;
    }
    if (selection.ids().length > 1) {
      const isModule = Boolean(treeState.moduleId);
      sel.textContent = isModule ? `模块：${labelOfModule(treeState.moduleId, 'module')} · ${selection.ids().length} 件` : `已选中 ${selection.ids().length} 件`;
      hint.textContent = isModule ? '点模块行清除选择' : 'Shift 点选增减 · 拖空白旋转';
      return;
    }
    const id = selection.ids()[0];
    const p = (documentStore.modelSnapshot().parts || []).find((x) => x.id === id);
    sel.textContent = p ? `${id} · ${modelScene.partLabel(p)}` : id;
    hint.textContent = isPlay
      ? (jointDrag.jointForPart(id) ? '按住拖动可转动 · 松手提交' : '此零件为固定件')
      : '拖动平移（Shift 独立断开）· 操作条可旋转或拆回';
  }


  return {
    renderTree,
    renderProps,
    syncPropsHost,
    syncStatusBar,
    announceA11y,
    labelOfModule,
    moduleChainOf,
    getTreeMemberIds,
    onTreeClick,
    // main.js 换模型时要把旧的模块高亮清掉（见 afterCommitRefresh 注释）
    getTreeState: () => treeState,
  };
}
