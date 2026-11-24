/**
 * Structural X-Ray diagnostics overlay & live audit debounce controller.
 */
import * as THREE from 'three';
import { validate } from '../core/core.js';
import { cat, composePartMatrix } from './geom.js';

export function createXrayUI(ctx) {
  const {
    $, xrayGroup, modelScene, XRAY_LEVEL_COLOR, xrayLevelOf,
    _xrayM, _xrayTmp, xrayGradeReport, SHOT, requestRender, notify,
  } = ctx;
  let xrayBoxes = [];

  // ------------------------------------------------------------------ X-Ray 力学透视与警示框
  function clearXrayBoxes() {
    // 必须走 group.remove()：直接 `children.pop()` 只改数组、不更新 child.parent，
    // 也不派发 'removed' 事件，被摘下的 helper 会带着失效的父级矩阵继续参与计算。
    // 另外 THREE.Box3Helper 在构造函数里**自建 LineBasicMaterial**，
    // 只 dispose geometry 会让材质（与其 GPU program）随每次审计重建持续泄漏。
    for (const c of [...xrayGroup.children]) {
      xrayGroup.remove(c);
      if (c.geometry) c.geometry.dispose();
      if (c.material) c.material.dispose();
    }
    xrayBoxes = [];
    xrayGroup.visible = false;
  }

  function buildXrayBoxes() {
    clearXrayBoxes();
    const S = modelScene.S;
    if (!S.xray || !S.auditReport) return;
    const warnings = S.auditReport.warnings || [];
    const seamIssues = warnings.filter((w) => ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud'].includes(w.code));
    for (const issue of seamIssues) {
      const ids = Array.isArray(issue.parts) ? issue.parts : [];
      if (!ids.length) continue;
      const box = new THREE.Box3();
      const color = XRAY_LEVEL_COLOR[xrayLevelOf(issue.code)] || 0xff9500;
      const helper = new THREE.Box3Helper(box, color);
      helper.material.transparent = true; helper.material.opacity = 0.9; helper.material.depthWrite = false;
      helper.visible = false; helper.userData.xrayParts = ids;
      xrayGroup.add(helper);
      xrayBoxes.push({ helper, ids, box });
    }
  }

  function updateXrayBoxes() {
    const S = modelScene.S;
    if (!S.xray || !xrayBoxes.length) return;
    for (const b of xrayBoxes) {
      b.box.makeEmpty();
      for (const id of b.ids) {
        const o = S.byId.get(id);
        if (!o || !o.group.visible) continue;
        composePartMatrix(o, _xrayM, false, o.staged);
        b.box.union(_xrayTmp.copy(o.localBox).applyMatrix4(_xrayM));
      }
      b.helper.visible = !b.box.isEmpty();
    }
  }

  function paintXrayBadge() {
    const badge = $('#xray-badge');
    if (!badge) return;
    const S = modelScene.S;
    if (!S.auditReport) {
      if (!S.xray) { badge.hidden = true; return; }
      badge.hidden = false;
      badge.dataset.level = 'info';
      badge.textContent = '?';
      badge.title = '力学透视审计未能完成';
      return;
    }
    const { total, counts, maxLevel } = S.xrayStat, n = (l) => counts?.[l] ?? 0;
    badge.hidden = false;
    badge.dataset.level = !total ? 'ok' : maxLevel >= 2 ? 'bad' : maxLevel === 1 ? 'warn' : 'info';
    badge.textContent = !total ? '✓' : String(total);
    badge.title = !total
      ? '力学透视：未发现接缝断连 / 竖直通缝 / 单点悬臂 / 碰撞问题'
      : `力学透视 ${total} 条：L3 ${n(3)} · L2 ${n(2)} · L1 ${n(1)} · L0 ${n(0)}`;
  }

  function setAudit(report, ms = null) {
    const S = modelScene.S;
    S.auditReport = report || null;
    S.auditModel = report ? S.model : null;
    const g = xrayGradeReport(report);
    S.xrayByPart = g.byPart; S.xrayEntries = g.entries;
    S.xrayStat = { total: g.total, counts: g.counts, maxLevel: g.maxLevel, ms };
    buildXrayBoxes();
    paintXrayBadge();
    if (S.xray) { xrayGroup.visible = true; updateXrayBoxes(); }
  }

  function ensureAudit() {
    const S = modelScene.S;
    if (S.auditReport && S.auditModel === S.model) return true;
    if (!S.model) return false;
    const t0 = performance.now();
    try { setAudit(validate(S.model, cat, { seamAudit: true, motionAudit: true }), null); }
    catch (err) { console.warn('[xray] 结构审计失败，X-Ray 分级不可用', err); setAudit(null, null); return false; }
    S.xrayStat.ms = performance.now() - t0;
    paintXrayBadge();
    return true;
  }

  let auditTimer = 0;
  let auditIdle = 0;
  function scheduleAudit({ immediate = false } = {}) {
    if (SHOT) return;
    if (auditTimer) { clearTimeout(auditTimer); auditTimer = 0; }
    if (auditIdle) {
      if (typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(auditIdle);
      auditIdle = 0;
    }
    const S = modelScene.S;
    if (S.auditReport && S.auditModel === S.model) return;
    if (immediate) {
      ensureAudit();
      return;
    }
    const run = () => {
      auditIdle = 0;
      if (!S.auditReport || S.auditModel !== S.model) ensureAudit();
    };
    auditTimer = setTimeout(() => {
      auditTimer = 0;
      if (typeof window.requestIdleCallback === 'function') {
        auditIdle = window.requestIdleCallback(run, { timeout: 1000 });
      } else {
        run();
      }
    }, 300);
  }

  function setXray(on, { silent = false } = {}) {
    const S = modelScene.S;
    S.xray = !!on;
    const chk = $('#opt-xray');
    if (chk) chk.checked = S.xray;
    if (S.xray) ensureAudit();
    paintXrayBadge();
    if (S.model && S.steps.length) modelScene.refreshLook();
    if (S.xray) {
      if (!xrayBoxes.length) buildXrayBoxes();
      xrayGroup.visible = true;
      updateXrayBoxes();
    } else {
      clearXrayBoxes();
    }
    requestRender();
    if (!silent) notify(S.xray ? `力学透视已开启：${S.xrayStat.total} 条结构问题` : '力学透视已关闭');
  }

  return {
    clearXrayBoxes,
    buildXrayBoxes,
    updateXrayBoxes,
    paintXrayBadge,
    setAudit,
    ensureAudit,
    scheduleAudit,
    setXray,
    getXrayBoxes: () => xrayBoxes,
  };
}
