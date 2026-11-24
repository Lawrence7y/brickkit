// 回归测试：覆盖编辑器/查看器五大修复
// 1) Top Issue #1: "该接口尚未适配" 误报分离、0-receptor 反向扣合、工作台暂放兜底与 HUD 状态
// 2) Top Issue #3: 就地浮动条 "断开连接" / "拆回待选区"、无幽灵提示、属性栏水平断开与拆回待选区
// 3) Connections P2: 双向邻接去重（不翻倍计数/occupancy）与高级信息区连接详情展示
// 4) Viewer P1 V08: Ctrl/Cmd+Z 仅在活跃拼装工作区拦截并阻止冒泡至照片蒙版撤销
// 5) Viewer P2 V10: Three 预览/关节把手材质彻底 dispose，同时保留共享缓存几何体

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import { validate } from '../src/core/core.js';
import { cat } from '../src/viewer/geom.js';
import { ERROR_CODES, WORKBENCH_EVENTS, messageOf } from '../src/editor/contracts.js';
import { createEvents } from '../src/editor/events.js';
import { createDocument } from '../src/editor/document-store.js';
import { createTray } from '../src/editor/tray-store.js';
import { createCatalogIndex } from '../src/editor/catalog-index.js';
import { createEngine } from '../src/editor/engine-adapter.js';
import { createPlacementMachine } from '../src/editor/placement-state.js';
import { createMouseDrag, createInPlaceBar } from '../src/editor/mouse-drag.js';
import { createSceneAdapter } from '../src/editor/scene-adapter.js';
import { createInspector } from '../src/editor/assembly/inspector.js';
import {
  VALIDITY,
  candidateValidityOf,
  createPlacementHud,
  renderHudModel,
} from '../src/editor/assembly/placement-hud.js';
import { ICON_PATHS } from '../src/editor/assembly/icons.js';
import { createAssemblyUI } from '../src/editor/assembly/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const model60239 = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/60239.brick.json'), 'utf8'));

// ─────────────────────────────────────────────────────────────────────────────
// 极简内存 DOM（覆盖 dom.js / mouse-drag.js / assembly/* 所需的全部标准 DOM API）
// ─────────────────────────────────────────────────────────────────────────────
function createMockDOM() {
  const camelToKebab = (s) => String(s).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);

  function createClassList(node) {
    return {
      add(...cls) {
        const set = new Set(String(node._className || '').split(/\s+/).filter(Boolean));
        for (const c of cls) if (c) set.add(c);
        node._className = [...set].join(' ');
      },
      remove(...cls) {
        const drop = new Set(cls);
        node._className = String(node._className || '').split(/\s+/).filter((c) => c && !drop.has(c)).join(' ');
      },
      toggle(c, force) {
        const set = new Set(String(node._className || '').split(/\s+/).filter(Boolean));
        const has = set.has(c);
        const next = force === undefined ? !has : Boolean(force);
        if (next) set.add(c); else set.delete(c);
        node._className = [...set].join(' ');
        return next;
      },
      contains(c) {
        return String(node._className || '').split(/\s+/).filter(Boolean).includes(c);
      },
    };
  }

  function matchSingleSelector(el, sel) {
    if (!el || el.nodeType !== 1) return false;
    let rest = sel.trim();
    if (!rest) return false;
    // 剥离 tagName
    const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    // 解析 #id、.class、[attr] / [attr="val"]
    while (rest.length) {
      if (rest[0] === '#') {
        const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
        if (!m) return false;
        if (el.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '.') {
        const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
        if (!m) return false;
        if (!el.classList.contains(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '[') {
        const m = rest.match(/^\[([^\]]+)\]/);
        if (!m) return false;
        const inner = m[1];
        const eqIdx = inner.indexOf('=');
        if (eqIdx === -1) {
          if (!el.hasAttribute(inner.trim())) return false;
        } else {
          const k = inner.slice(0, eqIdx).trim();
          let v = inner.slice(eqIdx + 1).trim();
          if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
            v = v.slice(1, -1);
          }
          if (el.getAttribute(k) !== v) return false;
        }
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  function matchSelector(el, selectorList) {
    const parts = String(selectorList).split(',').map((s) => s.trim()).filter(Boolean);
    for (const chain of parts) {
      const tokens = chain.split(/\s+/).filter(Boolean);
      if (!tokens.length) continue;
      if (!matchSingleSelector(el, tokens[tokens.length - 1])) continue;
      if (tokens.length === 1) return true;
      let cur = el.parentNode;
      let ti = tokens.length - 2;
      while (cur && ti >= 0) {
        if (matchSingleSelector(cur, tokens[ti])) ti -= 1;
        cur = cur.parentNode;
      }
      if (ti < 0) return true;
    }
    return false;
  }

  function collect(root, selector, out = []) {
    for (const c of root.children || []) {
      if (c.nodeType === 1) {
        if (matchSelector(c, selector)) out.push(c);
        collect(c, selector, out);
      }
    }
    return out;
  }

  class MockNode {
    constructor(doc, tagName, ns = null) {
      this.nodeType = 1;
      this.ownerDocument = doc;
      this.tagName = String(tagName || 'div').toUpperCase();
      this.namespaceURI = ns;
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this._attrs = new Map();
      this._listeners = new Map();
      this._className = '';
      this.classList = createClassList(this);
      this.style = {};
      this.dataset = new Proxy({}, {
        set: (t, prop, val) => {
          t[prop] = String(val);
          this._attrs.set(`data-${camelToKebab(prop)}`, String(val));
          return true;
        },
        get: (t, prop) => t[prop],
      });
      this._value = '';
      this._checked = false;
      this._disabled = false;
      this._text = null;
    }
    get firstChild() { return this.children[0] || null; }
    get id() { return this._attrs.get('id') || ''; }
    set id(v) { this.setAttribute('id', v); }
    get className() { return this._className; }
    set className(v) { this._className = String(v || ''); this._attrs.set('class', this._className); }
    get hidden() { return this._attrs.has('hidden'); }
    set hidden(v) {
      if (v) this._attrs.set('hidden', '');
      else this._attrs.delete('hidden');
    }
    get disabled() { return this._disabled || this._attrs.has('disabled'); }
    set disabled(v) {
      this._disabled = Boolean(v);
      if (v) this._attrs.set('disabled', '');
      else this._attrs.delete('disabled');
    }
    get checked() { return this._checked; }
    set checked(v) { this._checked = Boolean(v); }
    get value() { return this._value; }
    set value(v) { this._value = String(v ?? ''); }
    get textContent() {
      if (this.children.length) return this.children.map((c) => c.textContent || '').join('');
      return this._text ?? '';
    }
    set textContent(v) {
      this.children.length = 0;
      this._text = v == null ? '' : String(v);
    }
    setAttribute(k, v) {
      const val = String(v ?? '');
      this._attrs.set(k, val);
      if (k === 'class') this._className = val;
      if (k === 'value') this._value = val;
      if (k === 'disabled') this._disabled = true;
    }
    getAttribute(k) {
      if (k === 'class') return this._className;
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    hasAttribute(k) {
      if (k === 'class') return Boolean(this._className);
      return this._attrs.has(k);
    }
    removeAttribute(k) {
      this._attrs.delete(k);
      if (k === 'disabled') this._disabled = false;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        if (typeof n === 'string' || typeof n === 'number') {
          this.children.push({ nodeType: 3, textContent: String(n), parentNode: this });
        } else {
          if (n.parentNode) n.parentNode.removeChild(n);
          n.parentNode = this;
          this.children.push(n);
        }
      }
    }
    removeChild(n) {
      const i = this.children.indexOf(n);
      if (i !== -1) { this.children.splice(i, 1); n.parentNode = null; }
      return n;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) { return collect(this, selector, []); }
    querySelector(selector) { return collect(this, selector, [])[0] || null; }
    focus() { this.ownerDocument.activeElement = this; }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev) {
      if (!ev.target) ev.target = this;
      const chain = [];
      let cur = this;
      while (cur) { chain.push(cur); cur = cur.parentNode; }
      chain.push(this.ownerDocument);
      if (this.ownerDocument?.defaultView) chain.push(this.ownerDocument.defaultView);
      for (const node of chain) {
        if (ev._stopped) break;
        ev.currentTarget = node;
        const listeners = [...(node._listeners?.get(ev.type) || [])];
        for (const fn of listeners) {
          fn.call(node, ev);
          if (ev._immediateStopped) break;
        }
      }
      return !ev.defaultPrevented;
    }
    click() {
      this.dispatchEvent(createMockEvent('click', { target: this }));
    }
  }

  function createMockEvent(type, props = {}) {
    return {
      type,
      target: props.target || null,
      currentTarget: null,
      key: props.key || '',
      ctrlKey: Boolean(props.ctrlKey),
      metaKey: Boolean(props.metaKey),
      shiftKey: Boolean(props.shiftKey),
      defaultPrevented: Boolean(props.defaultPrevented),
      _stopped: false,
      _immediateStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this._stopped = true; },
      stopImmediatePropagation() { this._stopped = true; this._immediateStopped = true; },
    };
  }

  const win = {
    _listeners: new Map(),
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); },
  };

  const doc = {
    nodeType: 9,
    defaultView: win,
    _listeners: new Map(),
    activeElement: null,
    createElement(tag) { return new MockNode(doc, tag); },
    createElementNS(ns, tag) { return new MockNode(doc, tag, ns); },
    getElementById(id) { return collect(doc.documentElement, `#${id}`, [])[0] || null; },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); },
  };

  doc.documentElement = new MockNode(doc, 'html');
  doc.body = new MockNode(doc, 'body');
  doc.documentElement.append(doc.body);
  doc.activeElement = doc.body;
  return { doc, win, createMockEvent };
}

function makeModel(parts) {
  return {
    brickkit: '1.0',
    meta: { name: 'test-model' },
    steps: [{ n: 1, name: 'step-1', parts: parts.map((p) => p.id) }],
    parts,
    mechanisms: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1) Top Issue #1: "该接口尚未适配" 误报分离、0-receptor 反向扣合、暂放工作台
// ─────────────────────────────────────────────────────────────────────────────
describe('Issue #1: 诊断准确分离 + 0-receptor 反向扣合 + 暂放工作台兜底', () => {
  it('碰撞 / 占用 / 网格过滤 / 空间去重绝不污染 unsupported，且不会触发 unsupported-connector', () => {
    // 1a. 被四周堵满的 3001 只能 collision，不能报 unsupported-connector
    const blocked = makeModel([
      { id: 'c0', part: '3001', color: 4, at: [0, 0, 0], up: '+y', rot: 0, step: 1 },
      // 用另一块 3001 覆盖 c0 顶面全部凸点，并在下方由地面(y<0)阻挡
      { id: 'top1', part: '3001', color: 14, at: [0, 3, 0], up: '+y', rot: 0, step: 1 },
      // 在 top1 上再盖一个 3070 区域? 直接在四周和顶部放满光面板 3068b (2x2 tile, 0 top studs)
      { id: 'tileL', part: '3068b', color: 15, at: [0, 6, 0], up: '+y', rot: 0, step: 1 },
      { id: 'tileR', part: '3068b', color: 15, at: [2, 6, 0], up: '+y', rot: 0, step: 1 },
    ]);
    const engBlocked = createEngine({ cat, getModel: () => blocked });
    const resBrick = engBlocked.enumeratePlacements({ partId: '3001' });
    assert.equal(resBrick.items.length, 0);
    assert.notEqual(resBrick.noSolutionReason, 'unsupported-connector', '占满/被遮挡时不得误报 unsupported-connector');
    assert.equal(resBrick.unsupported.length, 0, 'gridFiltered / collision / occupied 不应混入 unsupported 列表');
    assert.ok(
      ['collision', 'occupied'].includes(resBrick.noSolutionReason),
      `真实阻塞原因应为 collision 或 occupied，实际为: ${resBrick.noSolutionReason}`
    );

    // 1b. 显式模拟全部凸点均已被占用的 state.occupancy → noSolutionReason 应为 occupied 且 unsupported 为空
    const base = makeModel([{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], up: '+y', rot: 0, step: 1 }]);
    const tiledForOcc = makeModel([
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], up: '+y', rot: 0, step: 1 },
      { id: 't1', part: '3068b', color: 15, at: [0, 3, 0], up: '+y', rot: 0, step: 1 },
      { id: 't2', part: '3068b', color: 15, at: [2, 3, 0], up: '+y', rot: 0, step: 1 },
    ]);
    const engTiled = createEngine({ cat, getModel: () => tiledForOcc });
    const realStudOcc = engTiled.inspect().occupancy.filter((o) => o.nodeId === 'p1');
    const engBase = createEngine({ cat, getModel: () => base });
    const insp = engBase.inspect();
    const fakeState = {
      ...insp,
      occupancy: realStudOcc.map((o) => ({ ...o, occupiedBy: 'mock-blocker' })),
    };
    const resOcc = engBase.enumeratePlacements({ partId: '3001', state: fakeState });
    assert.equal(resOcc.items.length, 0);
    assert.equal(resOcc.noSolutionReason, 'occupied');
    assert.equal(resOcc.unsupported.length, 0);

    // 1c. 在已搭满的 60239 上尝试放置多种常见砖，candidateValidityOf 在 HUD 端也不得显示 unsupported
    const events = createEvents();
    const doc = createDocument({ cat, events, model: structuredClone(model60239) });
    const eng60239 = createEngine({ cat, getModel: () => doc.modelSnapshot() });
    const tray = createTray({ events, initial: [{ partId: '3001', color: 4, count: 1 }] });
    const placement = createPlacementMachine({ events, engine: eng60239, tray, document: doc });
    placement.takePart({ partId: '3001', color: 4 });
    return placement.whenScanSettled().then(() => {
      const snap = placement.snapshot();
      assert.equal(snap.candidates.length, 0);
      assert.equal(snap.noSolutionReason, 'collision');
      assert.equal(candidateValidityOf(snap), VALIDITY.collision);
      assert.equal(snap.errors.some((e) => e.code === ERROR_CODES.unsupportedConnector), false);

      // 1d. 若已有合法候选，即便附带个别无关错误，candidateValidityOf 也不得把有效预览判定为无效或 null
      assert.equal(
        candidateValidityOf({
          state: 'placing-preview',
          candidates: [{ candidateId: 'c1', childPartId: '3001' }],
          errors: [{ code: 'unknown-warning', msg: 'ignored' }],
        }),
        VALIDITY.ok
      );
    });
  });

  it('0-receptor 零件 (2780/3705/4274/30374/2654) 通过反向扣合找到合法候选并通过 core.validate', async () => {
    const scenarios = [
      {
        label: '2780 双头科技销 → 3700 孔砖',
        base: [{ id: 'p1', part: '3700', color: 71, at: [0, 0, 0], up: '+y', rot: 0, step: 1 }],
        child: '2780',
      },
      {
        label: '3705 科技十字轴 → 3700 孔砖',
        base: [{ id: 'p1', part: '3700', color: 71, at: [0, 0, 0], up: '+y', rot: 0, step: 1 }],
        child: '3705',
      },
      {
        label: '4274 半销带凸点 → 3700 孔砖',
        base: [{ id: 'p1', part: '3700', color: 71, at: [0, 0, 0], up: '+y', rot: 0, step: 1 }],
        child: '4274',
      },
      {
        label: '30374 4L 圆棒 → 63868 端头夹板',
        base: [{ id: 'p1', part: '63868', color: 0, at: [0, 0, 0], up: '+y', rot: 0, step: 1 }],
        child: '30374',
      },
      {
        label: '2654 底滑圆板 → 悬挑 3001 底孔',
        base: [
          { id: 'pillar', part: '3001', color: 1, at: [0, 0, 0], up: '+y', rot: 0, step: 1 },
          { id: 'overhang', part: '3001', color: 4, at: [2, 3, 0], up: '+y', rot: 0, step: 1 },
        ],
        child: '2654',
      },
    ];

    for (const sc of scenarios) {
      const m = makeModel(sc.base);
      const events = createEvents();
      const doc = createDocument({ cat, events, model: m });
      const engine = createEngine({ cat, getModel: () => doc.modelSnapshot() });
      const enumRes = engine.enumeratePlacements({ partId: sc.child, limit: 24 });
      assert.ok(enumRes.items.length > 0, `${sc.label}: 应反向枚举到至少 1 个候选`);

      // 验证全部枚举出的候选：validatePlacement + core.validate 双通过
      let checked = 0;
      for (const cand of enumRes.items.slice(0, 6)) {
        const vp = engine.validatePlacement(cand, doc.modelSnapshot());
        assert.equal(vp.ok, true, `${sc.label} validatePlacement 失败: ${JSON.stringify(vp.errors)}`);
        const nextPart = engine.partFromCandidate(cand, { color: 0, step: 2 });
        const nextModel = structuredClone(doc.modelSnapshot());
        nextModel.parts.push(nextPart);
        const coreRep = validate(nextModel, cat);
        assert.equal(coreRep.ok, true, `${sc.label} core.validate 失败: ${JSON.stringify(coreRep.errors)}`);
        checked += 1;
      }
      assert.ok(checked > 0);

      // 端到端通过 placement-state 放置提交
      const tray = createTray({ events, initial: [{ partId: sc.child, color: 0, count: 1 }] });
      const placement = createPlacementMachine({ events, engine, tray, document: doc });
      placement.takePart({ partId: sc.child, color: 0 });
      await placement.whenScanSettled();
      assert.ok(placement.snapshot().candidates.length > 0, `${sc.label} placement 应找到候选`);
      const commitRes = placement.commit();
      assert.equal(commitRes.ok, true, `${sc.label} commit 失败: ${JSON.stringify(commitRes)}`);
    }
  });

  it('无扣合候选时 HUD 不显示 unsupported 进度图标，暂放工作台 / commitLoose 自动挑空地并圆整坐标', async () => {
    // 只有光面板 3070b 的模型再放 2780（无任何 hole 可插）→ no-receptor
    const tileOnly = makeModel([
      { id: 't1', part: '3070b', color: 15, at: [0, 0, 0], up: '+y', rot: 0, step: 1 },
    ]);
    const events = createEvents();
    const doc = createDocument({ cat, events, model: tileOnly });
    const engine = createEngine({ cat, getModel: () => doc.modelSnapshot() });
    const tray = createTray({ events, initial: [{ partId: '2780', color: 0, count: 2 }] });
    const placement = createPlacementMachine({ events, engine, tray, document: doc });
    const catalogIndex = createCatalogIndex({ cat });
    const { doc: dom } = createMockDOM();
    const mount = dom.createElement('div');
    dom.body.append(mount);

    // 验证扫描中 HUD 模型绝对不使用 unsupported 文案/状态，DOM 里也不出现 unsupported 图标 path
    const scanningVm = renderHudModel({
      state: 'placing-preview',
      partId: '2780',
      candidates: [],
      errors: [],
      progress: { scanned: 2, total: 10 },
    });
    assert.equal(scanningVm.scanning, true);
    assert.equal(scanningVm.validity, null);

    let lastPointerAt = [0.37, 0, 0.41]; // 故意落在占用原点上的浮点坐标
    const hud = createPlacementHud({
      mount,
      events,
      placement,
      catalogIndex,
      getLooseAt: () => lastPointerAt,
    });

    placement.takePart({ partId: '2780', color: 0 });
    await placement.whenScanSettled();

    const snap = placement.snapshot();
    assert.equal(snap.candidates.length, 0);
    assert.equal(snap.noSolutionReason, 'no-receptor');
    assert.equal(candidateValidityOf(snap), null);

    // 验证扫描/无候选时状态栏不误用 unsupported 问号图标；同时验证扫描中渲染的是 connector 图标
    const statusEl = hud.element.querySelector('.wb-asm-hud-status');
    const statusPaths = (statusEl ? statusEl.querySelectorAll('path') : []).map((p) => p.getAttribute('d'));
    assert.equal(statusPaths.includes(ICON_PATHS.unsupported[1]), false, '无接口兜底状态不得误用 unsupported 问号图标');

    // 验证显式扫描态事件下渲染 connector 进度图标而非 unsupported
    events.emit(WORKBENCH_EVENTS.placementChanged, {
      state: 'placing-preview',
      partId: '2780',
      candidates: [],
      errors: [],
      scanning: true,
      progress: { scanned: 2, found: 0, done: false },
    });
    const scanPaths = (statusEl ? statusEl.querySelectorAll('path') : []).map((p) => p.getAttribute('d'));
    assert.ok(scanPaths.includes(ICON_PATHS.connector[0]), '扫描中应显示 connector 进度图标');
    assert.equal(scanPaths.includes(ICON_PATHS.unsupported[1]), false, '扫描中严禁显示 unsupported 问号图标');

    // 恢复真实快照再点击「暂放工作台」按钮
    events.emit(WORKBENCH_EVENTS.placementChanged, snap);

    // 1) 通过 HUD 点击「暂放工作台」按钮（即使指针停在已占用的浮点 [0.37, 0, 0.41]，也要挑空地且整数对齐 y=0）
    const looseBtn = hud.element.querySelectorAll('button').find((b) => (b.textContent || '').includes('暂放工作台'));
    assert.ok(looseBtn, 'HUD 必须包含「暂放工作台」按钮');
    assert.equal(looseBtn.classList.contains('wb-asm-btn--primary'), true, '无解时「暂放工作台」应高亮为主按钮');
    looseBtn.click();

    const mAfterHud = doc.modelSnapshot();
    assert.equal(mAfterHud.parts.length, 2, '点击「暂放工作台」应成功落地');
    const added1 = mAfterHud.parts[1];
    assert.equal(added1.at[1], 0, '暂放件必须落在工作台地面 y=0');
    assert.ok(Number.isInteger(added1.at[0]) && Number.isInteger(added1.at[2]), `暂放坐标必须是整数格，实际: ${added1.at}`);
    assert.equal(validate(mAfterHud, cat).ok, true, '暂放后模型必须通过 core.validate 零穿模/整数规则');

    // 2) 通过 commitLoose + 浮点指针再次验证自动转 placeOnGround 落地
    placement.takePart({ partId: '2780', color: 0 });
    placement.setPointer({ at: [0.49, 0, 0.49] });
    await placement.whenScanSettled();
    const looseRes = placement.commitLoose();
    assert.equal(looseRes.ok, true, `无候选时 commitLoose 应自动走 placeOnGround 成功，实际: ${JSON.stringify(looseRes)}`);
    assert.equal(doc.modelSnapshot().parts.length, 3);
    hud.dispose();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2) Top Issue #3: 就地浮动条 "断开连接"、无幽灵提示、属性栏水平断开与拆回待选区
// ─────────────────────────────────────────────────────────────────────────────
describe('Issue #3: 断开连接按钮 + 无幽灵提示 + 属性栏水平断开/拆回待选区', () => {
  it('createInPlaceBar 含断开连接与拆回待选区按钮，show() 更新文案时保留子 span，且无幽灵提示', () => {
    const { doc } = createMockDOM();
    const mount = doc.createElement('div');
    doc.body.append(mount);
    let discClicks = 0;
    let trayClicks = 0;
    const bar = createInPlaceBar({
      mount,
      onDisconnect: () => { discClicks += 1; },
      onReturnToTray: () => { trayClicks += 1; },
    });

    const btnDisc = bar.el.querySelector('[data-act="disconnect"]');
    const btnTray = bar.el.querySelector('[data-act="return-to-tray"]');
    assert.ok(btnDisc, '浮动工具条必须包含 [data-act="disconnect"]');
    assert.ok(btnTray, '浮动工具条必须包含 [data-act="return-to-tray"]');
    assert.ok(btnDisc.textContent.includes('断开连接'));

    bar.show({ partId: 'p2', y: 3, hasConnections: true, disconnected: false });
    assert.equal(btnDisc.disabled, false);
    assert.equal(btnDisc.getAttribute('aria-pressed'), 'false');
    btnDisc.click();
    assert.equal(discClicks, 1);

    // 切换到已断开态后再切换回来：span 不被销毁
    bar.show({ partId: 'p2', y: 3, hasConnections: true, disconnected: true });
    assert.equal(btnDisc.getAttribute('aria-pressed'), 'true');
    assert.equal(btnDisc.querySelector('span')?.textContent, '已独立断开');
    bar.show({ partId: 'p2', y: 3, hasConnections: true, disconnected: false });
    assert.equal(btnDisc.querySelector('span')?.textContent, '断开连接');

    btnTray.click();
    assert.equal(trayClicks, 1);

    // 检查 mouse-drag 对 detached 的提示不含幽灵文案「只移动这件」
    // 借用带关节隔离刚体的两件栈，移动 p2 6 格使其离座悬空触发 detached 拦截
    const hingedStack = makeModel([
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], up: '+y', rot: 0, step: 1 },
      { id: 'p2', part: '3001', color: 14, at: [0, 3, 0], up: '+y', rot: 0, step: 2 },
    ]);
    hingedStack.mechanisms = [{ id: 'j1', type: 'hinge', parts: ['p1', 'p2'] }];
    const engine = createEngine({ cat, getModel: () => hingedStack });
    const flashes = [];
    const drag = createMouseDrag({
      scene: {},
      engine,
      getModel: () => hingedStack,
      validateModel: (m) => validate(m, cat),
      rayAt: (x, y) => ({ origin: { x: x / 10, y: 10, z: y / 10 }, direction: { x: 0, y: -1, z: 0 } }),
      project: () => ({ x: 0, y: 0 }),
      worldOfAt: (at) => ({ x: at[0], y: at[1], z: at[2] }),
      onCommit: () => ({ ok: true }),
      flash: (msg, bad) => flashes.push({ msg, bad }),
      requestRender: () => {},
    });
    drag.begin({ partId: 'p2', clientX: 0, clientY: 0, breakConnections: false });
    drag.move({ clientX: 60, clientY: 0 });
    const endRes = drag.end();
    assert.equal(endRes.committed, false);
    assert.equal(endRes.reason, 'detached');
    const lastFlash = flashes.at(-1)?.msg || '';
    assert.equal(lastFlash.includes('只移动这件'), false, `严禁出现不存在的幽灵按钮提示，实际为: ${lastFlash}`);
    assert.ok(lastFlash.includes('断开连接') && lastFlash.includes('拆回待选区'), `提示应引导真实按钮，实际: ${lastFlash}`);
    bar.dispose();
  });

  it('inspector (#props) 支持 Y 向断开、水平断开独立移动与拆回待选区', () => {
    const stack = makeModel([
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], up: '+y', rot: 0, step: 1 },
      { id: 'p2', part: '3001', color: 14, at: [0, 3, 0], up: '+y', rot: 0, step: 2 },
    ]);
    const events = createEvents();
    const doc = createDocument({ cat, events, model: stack });
    const engine = createEngine({ cat, getModel: () => doc.modelSnapshot() });
    const catalogIndex = createCatalogIndex({ cat });
    const tray = createTray({ events, initial: [] });
    const { doc: dom } = createMockDOM();
    const mount = dom.createElement('div');
    dom.body.append(mount);

    let selection = ['p2'];
    const flashes = [];
    const ins = createInspector({
      mount,
      events,
      engine,
      document: doc,
      scene: {},
      catalogIndex,
      colors: { 4: { name: 'Red', hex: '#C91A09' }, 14: { name: 'Yellow', hex: '#F2CD37' } },
      getSelection: () => selection,
      setSelection: (ids) => { selection = [...ids]; },
      tray,
      flash: (msg, bad) => flashes.push({ msg, bad }),
    });

    // 验证所有断开/拆回按钮存在
    for (const act of [
      'disconnect-up', 'disconnect-down', 'disconnect-horizontal',
      'disconnect-x-neg', 'disconnect-x-pos', 'disconnect-z-neg', 'disconnect-z-pos', 'return-to-tray',
    ]) {
      assert.ok(mount.querySelector(`[data-wb-act="${act}"]`), `属性面板应包含 [data-wb-act="${act}"]`);
    }

    // 1) 水平断开独立移动（p1 不动，仅 p2 沿水平方向独立移动 1 格）
    mount.querySelector('[data-wb-act="disconnect-horizontal"]').click();
    let m = doc.modelSnapshot();
    const p1AfterHoriz = m.parts.find((p) => p.id === 'p1');
    const p2AfterHoriz = m.parts.find((p) => p.id === 'p2');
    assert.deepEqual(p1AfterHoriz.at, [0, 0, 0], '水平断开独立移动不得带动父件 p1');
    assert.notDeepEqual(p2AfterHoriz.at, [0, 3, 0], 'p2 应发生水平位移');
    assert.equal(p2AfterHoriz.at[1], 3, '水平断开保持原高度 y=3');

    // 2) Z+1 水平方向独立移动与 断开并上移 (Y+1)
    mount.querySelector('[data-wb-act="disconnect-z-pos"]').click();
    m = doc.modelSnapshot();
    assert.equal(m.parts.find((p) => p.id === 'p2').at[2], p2AfterHoriz.at[2] + 1);

    mount.querySelector('[data-wb-act="disconnect-up"]').click();
    m = doc.modelSnapshot();
    assert.equal(m.parts.find((p) => p.id === 'p2').at[1], 4);

    // 3) 拆回待选区：p2 从模型移除、进入 tray、选区清空
    mount.querySelector('[data-wb-act="return-to-tray"]').click();
    m = doc.modelSnapshot();
    assert.equal(m.parts.some((p) => p.id === 'p2'), false, '拆回待选区后模型不应再含 p2');
    assert.equal(selection.length, 0, '拆回待选区后应清空选择');
    const trayItems = tray.list();
    assert.equal(trayItems.length, 1);
    assert.equal(trayItems[0].partId, '3001');
    assert.equal(trayItems[0].color, 14);
    assert.equal(trayItems[0].qty, 1);
    ins.dispose();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3) Connections P2: 连接不翻倍计数、occupancy 去重与 inspector 展示格式
// ─────────────────────────────────────────────────────────────────────────────
describe('Connections P2: 连接/占用无向去重与 inspector 展示', () => {
  it('双砖叠放 (8 凸点) 与 60239 (238 处扣合) 均按无向对唯一计数，occupancy 无重复行', () => {
    const stack = makeModel([
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], up: '+y', rot: 0, step: 1 },
      { id: 'p2', part: '3001', color: 14, at: [0, 3, 0], up: '+y', rot: 0, step: 2 },
    ]);
    const engStack = createEngine({ cat, getModel: () => stack });
    const inspStack = engStack.inspect();
    assert.equal(inspStack.connections.length, 8, '2x4 对齐叠放只有 8 个真实连接（非 16）');
    assert.equal(inspStack.occupancy.length, 16, '8 对连接在两端各记 1 条占用，共 16 条（非 32）');

    const eng60239 = createEngine({ cat, getModel: () => model60239 });
    const insp60239 = eng60239.inspect();
    assert.equal(insp60239.connections.length, 238, '60239 真实连接数应为 238（非双向翻倍的 476）');
    assert.equal(insp60239.occupancy.length, 476, '60239 占用记录应为 476 条（无重复）');

    const connPairSet = new Set();
    for (const c of insp60239.connections) {
      const a = `${c.aNodeId}|${c.aConnectorId}`;
      const b = `${c.bNodeId}|${c.bConnectorId}`;
      const canon = a <= b ? `${a}|${b}` : `${b}|${a}`;
      assert.equal(connPairSet.has(canon), false, `发现重复无向连接: ${canon}`);
      connPairSet.add(canon);
    }

    const occKeySet = new Set();
    for (const o of insp60239.occupancy) {
      const k = `${o.nodeId}|${o.connectorId}|${o.occupiedBy}`;
      assert.equal(occKeySet.has(k), false, `发现重复 occupancy: ${k}`);
      occKeySet.add(k);
    }
  });

  it('inspector 主连接列表与高级信息区准确展示本件/对方接口 ID、对方零件与连接类型，不出现 undefined', () => {
    const stack = makeModel([
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], up: '+y', rot: 0, step: 1 },
      { id: 'p2', part: '3001', color: 14, at: [0, 3, 0], up: '+y', rot: 0, step: 2 },
    ]);
    const events = createEvents();
    const doc = createDocument({ cat, events, model: stack });
    const engine = createEngine({ cat, getModel: () => doc.modelSnapshot() });
    const catalogIndex = createCatalogIndex({ cat });
    const { doc: dom } = createMockDOM();
    const mount = dom.createElement('div');
    dom.body.append(mount);

    const ins = createInspector({
      mount,
      events,
      engine,
      document: doc,
      scene: {},
      catalogIndex,
      getSelection: () => ['p1'],
      setSelection: () => {},
    });

    const connTitleText = mount.querySelector('.wb-asm-conn-title')?.textContent || '';
    const connSubText = mount.querySelector('.wb-asm-conn .wb-asm-ins-sub')?.textContent || '';
    const connRows = mount.querySelectorAll('.wb-asm-conn');
    assert.equal(connRows.length, 8, '选中 p1 只展示 8 条唯一连接');
    assert.ok(connTitleText.includes('3001') && connTitleText.includes('p2'), `连接标题应含对方零件号与 ID: ${connTitleText}`);
    assert.ok(connSubText.includes('↔') && connSubText.includes('stud'), `连接副标题应含双端接口 ID 与类型: ${connSubText}`);

    const advText = mount.querySelector('.wb-asm-ins-advanced')?.textContent || '';
    assert.ok(advText.includes('接口编号'), '高级区应包含接口编号列表');
    assert.ok(advText.includes('3001') && advText.includes('p2') && advText.includes('↔'), `高级区连接详情缺失: ${advText}`);
    assert.equal(advText.includes('undefined'), false, `高级区严禁出现 undefined，实际为: ${advText}`);
    ins.dispose();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4) Viewer P1 V08: Ctrl/Cmd+Z 仅在拼装模式拦截，且不与照片蒙版撤销冲突
// ─────────────────────────────────────────────────────────────────────────────
describe('Viewer P1 V08: Ctrl/Cmd+Z 作用域隔离与 stopPropagation', () => {
  it('拼装活跃时触发 undo/redo 并阻断冒泡到照片工作台；展示模式/蒙版开启/默认已阻止时不拦截', () => {
    const { doc: dom, win, createMockEvent } = createMockDOM();
    dom.body.dataset.view = 'workbench';
    dom.body.dataset.mode = 'build';

    const photoOverlay = dom.createElement('div');
    photoOverlay.id = 'photo-overlay';
    photoOverlay.hidden = true;
    const photoBody = dom.createElement('div');
    photoBody.id = 'photo-workbench-body';
    const maskCanvas = dom.createElement('div');
    photoBody.append(maskCanvas);
    photoOverlay.append(photoBody);

    const stage = dom.createElement('div');
    const toolbar = dom.createElement('div');
    const hud = dom.createElement('div');
    const inspector = dom.createElement('div');
    const paint = dom.createElement('div');
    const jointPanel = dom.createElement('div');
    stage.append(toolbar, hud, inspector, paint, jointPanel);
    dom.body.append(stage, photoOverlay);

    const events = createEvents();
    const m = makeModel([{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], up: '+y', rot: 0, step: 1 }]);
    const store = createDocument({ cat, events, model: m });
    const engine = createEngine({ cat, getModel: () => store.modelSnapshot() });
    const tray = createTray({ events, initial: [] });
    const placement = createPlacementMachine({ events, engine, tray, document: store });
    const catalogIndex = createCatalogIndex({ cat });

    let canUndoFlag = true;
    let canRedoFlag = true;
    let undoCalls = 0;
    let redoCalls = 0;
    const origUndo = store.undo;
    const origRedo = store.redo;
    store.undo = (...a) => { undoCalls += 1; return origUndo ? origUndo(...a) : { ok: true }; };
    store.redo = (...a) => { redoCalls += 1; return origRedo ? origRedo(...a) : { ok: true }; };

    let maskWindowCalls = 0;
    const maskHandler = (e) => {
      if (!e.defaultPrevented) maskWindowCalls += 1;
    };
    win.addEventListener('keydown', maskHandler);

    const ui = createAssemblyUI({
      mounts: { toolbar, hud, inspector, paint, jointPanel },
      events,
      engine,
      document: store,
      placement,
      scene: {},
      catalogIndex,
      canUndo: () => canUndoFlag,
      canRedo: () => canRedoFlag,
    });

    // 1. 拼装活跃时按 Ctrl+Z：调用 undo 且阻止冒泡至 window 蒙版
    const ev1 = createMockEvent('keydown', { key: 'z', ctrlKey: true, target: stage });
    stage.dispatchEvent(ev1);
    assert.equal(undoCalls, 1);
    assert.equal(ev1.defaultPrevented, true);
    assert.equal(ev1._stopped, true);
    assert.equal(maskWindowCalls, 0, '拼装 Ctrl+Z 必须调用 stopPropagation 防止触发照片蒙版撤销');

    // 2. Cmd+Shift+Z 触发 redo 且阻止冒泡
    const ev2 = createMockEvent('keydown', { key: 'Z', metaKey: true, shiftKey: true, target: stage });
    stage.dispatchEvent(ev2);
    assert.equal(redoCalls, 1);
    assert.equal(ev2._stopped, true);
    assert.equal(maskWindowCalls, 0);

    // 3. e.defaultPrevented 为 true 时直接放行
    const ev3 = createMockEvent('keydown', { key: 'z', ctrlKey: true, defaultPrevented: true, target: stage });
    stage.dispatchEvent(ev3);
    assert.equal(undoCalls, 1);

    // 4. 展示视图 (body.dataset.view === 'display') 不触发拼装 undo
    dom.body.dataset.view = 'display';
    const ev4 = createMockEvent('keydown', { key: 'z', ctrlKey: true, target: stage });
    stage.dispatchEvent(ev4);
    assert.equal(undoCalls, 1);
    assert.equal(maskWindowCalls, 1);
    dom.body.dataset.view = 'workbench';

    // 5. #photo-overlay 展开 (hidden=false) 或焦点位于 #photo-workbench-body 内时不抢占 Ctrl+Z
    photoOverlay.hidden = false;
    const ev5 = createMockEvent('keydown', { key: 'z', ctrlKey: true, target: maskCanvas });
    maskCanvas.dispatchEvent(ev5);
    assert.equal(undoCalls, 1);
    assert.equal(maskWindowCalls, 2);
    photoOverlay.hidden = true;

    // 6. 演示模式 (play) 不触发拼装 undo
    ui.setMode('play');
    const ev6 = createMockEvent('keydown', { key: 'z', ctrlKey: true, target: stage });
    stage.dispatchEvent(ev6);
    assert.equal(undoCalls, 1);
    assert.equal(maskWindowCalls, 3);

    ui.dispose();
    win.removeEventListener('keydown', maskHandler);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5) Viewer P2 V10: Three 预览/关节把手材质彻底 dispose，保留共享几何体
// ─────────────────────────────────────────────────────────────────────────────
describe('Viewer P2 V10: 释放嵌套预览材质且不销毁共享几何体', () => {
  it('重复刷新/清除预览与 dispose() 释放全部 MeshBasicMaterial/LineBasicMaterial 并保留共享 geometry', () => {
    const threeScene = new THREE.Scene();
    const sharedMain = new THREE.BoxGeometry(1, 1, 1);
    const sharedEdges = new THREE.EdgesGeometry(sharedMain);
    let mainDisposes = 0;
    let edgesDisposes = 0;
    sharedMain.dispose = () => { mainDisposes += 1; };
    sharedEdges.dispose = () => { edgesDisposes += 1; };

    const adapter = createSceneAdapter({
      scene: threeScene,
      root: new THREE.Group(),
      camera: new THREE.PerspectiveCamera(),
      controls: { target: new THREE.Vector3(), update() {} },
      getModel: () => ({ parts: [] }),
      getPartObject: () => null,
      geometryFor: () => ({ main: sharedMain, edges: sharedEdges }),
      materialFor: () => new THREE.MeshBasicMaterial(),
      colorOf: () => 0xffffff,
      requestRender: () => {},
    });

    const disposedMats = [];
    const trackedMats = new Set();
    function spyGroupMaterials(groupName) {
      const grp = threeScene.getObjectByName(groupName);
      if (!grp) return;
      grp.traverse((obj) => {
        if (!obj.material) return;
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (trackedMats.has(m)) continue;
          trackedMats.add(m);
          const orig = m.dispose.bind(m);
          m.dispose = () => {
            disposedMats.push(m);
            orig();
          };
        }
      });
    }

    // 第 1 次候选预览（2 个候选 → 每个含嵌套 Group(Mesh + LineSegments) = 4 个材质）
    adapter.setPlacementPreview([
      { childPartId: '3001', at: [0, 0, 0], rot: 0, up: '+y' },
      { childPartId: '3001', at: [2, 0, 0], rot: 0, up: '+y' },
    ], 0, 'ok');
    spyGroupMaterials('wb-preview');
    const batch1Count = trackedMats.size;
    assert.equal(batch1Count, 4, '2 个预览件（面片+边线）应创建 4 个独立材质');

    // 第 2 次刷新候选预览 → 第 1 批 4 个材质必须全部 dispose
    adapter.setPlacementPreview([
      { childPartId: '3001', at: [4, 0, 0], rot: 0, up: '+y' },
    ], 0, 'collision');
    assert.equal(disposedMats.length, batch1Count, '切换候选预览必须销毁上一批嵌套 Group 里的所有材质');
    spyGroupMaterials('wb-preview');
    const batch2Total = trackedMats.size;
    assert.equal(batch2Total, 6);

    // clearPlacementPreview → 第 2 批材质销毁
    adapter.clearPlacementPreview();
    assert.equal(disposedMats.length, batch2Total);

    // 暂放预览 + 关节把手（弧线/箭头） → 再次刷新/销毁也要彻底 dispose 材质
    adapter.setLoosePartId('3001');
    adapter.setLoosePreview([6, 0, 0], 0, '+y');
    spyGroupMaterials('wb-preview');
    adapter.setJointHandles('j1', {
      arc: { center: [0, 1, 0], axis: [0, 1, 0], radius: 1, minRad: -1, maxRad: 1, currentRad: 0 },
      arrow: { origin: [0, 0, 0], axis: [1, 0, 0], length: 2 },
    });
    spyGroupMaterials('wb-joints');
    const beforeFinalDispose = trackedMats.size;
    assert.ok(beforeFinalDispose > batch2Total, '暂放预览和关节把手应继续登记待销毁材质');

    adapter.dispose();
    assert.equal(
      disposedMats.length,
      trackedMats.size,
      `dispose 后所有创建的预览/关节材质 (${trackedMats.size}) 必须全部释放，实际释放 ${disposedMats.length}`
    );
    assert.equal(mainDisposes, 0, '严禁 dispose 共享缓存的 geo.main');
    assert.equal(edgesDisposes, 0, '严禁 dispose 共享缓存的 geo.edges');
  });
});
