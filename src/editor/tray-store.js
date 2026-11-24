// 待选区（tray.*）：零件库与装配之间的暂存区。
//
// 规则（PRD §3.2 / §5.1）：
//   · 同类型同颜色合并成一张卡；同类型不同颜色独立成卡；
//   · 改色撞到已有卡 → 合并数量（自由模式保持无限）；
//   · 默认自由搭建（无限供应）；可切到有限库存，按件数扣减；
//   · 库存耗尽 → 卡片禁用取件并显示「已用完」；
//   · 删除待选卡不删除已装零件。
//
// 卡片 key 由「零件编号 + 颜色」决定，稳定且可读；数组顺序不是身份。

import { WORKBENCH_EVENTS } from './contracts.js';

export const trayKey = (partId, color) => `${partId}@${color}`;

export function createTray({ events, initial = [], stockMode = 'unlimited' }) {
  let mode = stockMode === 'limited' ? 'limited' : 'unlimited';
  let items = Array.isArray(initial) ? initial.map(normalize) : [];

  function normalize(it) {
    const qty = clampQty(it.qty ?? 1);
    return {
      key: trayKey(it.partId, it.color),
      partId: String(it.partId),
      color: Number(it.color) || 0,
      qty,
      used: Math.max(0, Math.trunc(it.used) || 0),
      finite: Boolean(it.finite),
    };
  }
  function clampQty(v) {
    const n = Math.trunc(Number(v) || 1);
    return Math.min(999, Math.max(1, n));
  }

  const available = (it) => (mode === 'unlimited' ? Infinity : Math.max(0, it.qty - (it.finite ? it.used : 0)));

  function snapshot() {
    return items.map((it) => ({
      key: it.key, partId: it.partId, color: it.color, qty: it.qty, used: it.used,
      finite: mode === 'limited',
      available: mode === 'unlimited' ? Infinity : Math.max(0, it.qty - it.used),
      stockMode: mode,
    }));
  }
  function emit(reason) {
    events.emit(WORKBENCH_EVENTS.trayChanged, { items: snapshot(), stockMode: mode, reason });
  }

  function list() { return snapshot(); }

  function add({ partId, color = 0, qty = 1 }) {
    const key = trayKey(partId, color);
    const existing = items.find((it) => it.key === key);
    if (existing) {
      existing.qty = clampQty(existing.qty + (mode === 'limited' ? Math.trunc(qty) || 1 : 0));
      emit('merge');
      return { item: snapshot().find((it) => it.key === key), merged: true };
    }
    const it = normalize({ partId, color, qty });
    items.push(it);
    emit('add');
    return { item: snapshot().find((x) => x.key === key), merged: false };
  }

  /** 修改卡片。改色撞到已有卡 → 合并数量并删除原卡（PRD §3.2）。 */
  function update(key, patch = {}) {
    const it = items.find((x) => x.key === key);
    if (!it) return { ok: false, reason: '待选卡不存在' };

    if (patch.color !== undefined && Number(patch.color) !== it.color) {
      const targetKey = trayKey(it.partId, Number(patch.color));
      const target = items.find((x) => x.key === targetKey);
      if (target) {
        target.qty = clampQty(target.qty + (mode === 'limited' ? it.qty : 0));
        items = items.filter((x) => x !== it);
        emit('merge-color');
        return { ok: true, mergedInto: targetKey };
      }
      it.color = Number(patch.color);
      it.key = targetKey;
    }
    if (patch.qty !== undefined) it.qty = clampQty(patch.qty);
    emit('update');
    return { ok: true, key: it.key };
  }

  function setQty(key, qty) {
    const it = items.find((x) => x.key === key);
    if (!it) return { ok: false, reason: '待选卡不存在' };
    it.qty = clampQty(qty);
    emit('qty');
    return { ok: true };
  }

  /**
   * 取件：自由模式永远成功；有限模式扣减 used。
   * 扣减只发生在**取件**这一步；预览与取消必须回滚（由调用方在取消时 return）。
   */
  function take(key, qty = 1) {
    const it = items.find((x) => x.key === key);
    if (!it) return { ok: false, reason: '待选卡不存在' };
    if (mode === 'limited') {
      const avail = Math.max(0, it.qty - it.used);
      if (avail < qty) return { ok: false, reason: 'exhausted', available: avail };
      it.used += qty;
    }
    emit('take');
    return { ok: true, item: snapshot().find((x) => x.key === key) };
  }

  /** 归还：按原类型/当前色合并，没有卡则创建（PRD §5.1）。 */
  function giveBack({ partId, color = 0, qty = 1 }) {
    const key = trayKey(partId, color);
    const it = items.find((x) => x.key === key);
    if (it) {
      if (mode === 'limited') it.used = Math.max(0, it.used - qty);
      emit('return');
      return { ok: true, key };
    }
    const created = normalize({ partId, color, qty });
    if (mode === 'limited') created.used = 0;
    items.push(created);
    emit('return-new');
    return { ok: true, key };
  }

  function remove(key) {
    const before = items.length;
    items = items.filter((x) => x.key !== key);
    if (items.length === before) return { ok: false, reason: '待选卡不存在' };
    emit('remove');
    return { ok: true };
  }

  function setStockMode(next) {
    mode = next === 'limited' ? 'limited' : 'unlimited';
    emit('stock-mode');
    return { ok: true, stockMode: mode };
  }

  function counts() {
    let total = 0;
    for (const it of items) total += mode === 'unlimited' ? 1 : Math.max(0, it.qty - it.used);
    return { kinds: items.length, total, stockMode: mode };
  }

  function find(key) { return snapshot().find((x) => x.key === key) || null; }
  function isEmpty() { return items.length === 0; }
  function serialize() { return items.map((it) => ({ ...it })); }
  function reset(next = []) { items = next.map(normalize); emit('reset'); }

  return { list, find, add, update, setQty, take, giveBack, remove, setStockMode, counts, isEmpty, serialize, reset, available, trayKey };
}
