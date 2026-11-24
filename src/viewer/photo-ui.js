/**
 * Photo alignment workbench overlay, subject box editor, and photo-model diff panel.
 */
import * as THREE from 'three';
import {
  updateMaskStatusBadge, rehydratePhotoMask,
  proposeSubject, extractPhotoMask, comparePhotoAndModel, resampleBinaryMaskNN,
} from './photo-workbench.js';

function safeEscHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseFiniteNum(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function sanitizeAzimuth(val) {
  const n = parseFiniteNum(val);
  if (n === null) return 0;
  const clamped = Math.max(-3600, Math.min(3600, n));
  let wrapped = clamped % 360;
  if (wrapped < 0) wrapped += 360;
  const rounded = Math.round(wrapped * 100) / 100;
  return rounded >= 360 ? 0 : rounded;
}

function sanitizeElevation(val) {
  const n = parseFiniteNum(val);
  if (n === null) return 0;
  return Math.round(Math.max(-90, Math.min(90, n)) * 100) / 100;
}

function sanitizeRoll(val) {
  const n = parseFiniteNum(val);
  if (n === null) return undefined;
  return Math.round(Math.max(-180, Math.min(180, n)) * 100) / 100;
}

function sanitizePositiveDim(val, fallback) {
  const n = parseFiniteNum(val);
  if (n === null || n <= 0) return fallback;
  return Math.min(16384, Math.round(n));
}

function sanitizeSubject(sub) {
  if (!Array.isArray(sub) || sub.length !== 4) return null;
  const nums = sub.map(parseFiniteNum);
  if (nums.some((n) => n === null)) return null;
  const x = Math.max(0, Math.min(0.99, nums[0]));
  const y = Math.max(0, Math.min(0.99, nums[1]));
  const w = Math.max(0.01, Math.min(1 - x, nums[2]));
  const h = Math.max(0.01, Math.min(1 - y, nums[3]));
  return [x, y, w, h];
}

const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|bmp);base64,[A-Za-z0-9+/]+=*$/i;
function sanitizeImageDataUrl(url) {
  if (typeof url !== 'string') return null;
  const compact = url.trim().replace(/\s+/g, '');
  if (!compact || compact.length > 32 * 1024 * 1024) return null;
  return SAFE_IMAGE_DATA_URL_RE.test(compact) ? compact : null;
}

function sanitizeIdText(val, fallback) {
  if (typeof val !== 'string') return fallback;
  const cleaned = val.trim().slice(0, 200);
  return cleaned || fallback;
}

export function createPhotoWorkbench(ctx) {
  const {
    $, modelScene, _corner, canvas, controls, perspCam, SHOT,
    renderer, scene, requestRender,
    esc, paintRange, setView, gotoDisplay3d, notify, download,
  } = ctx;

  // ------------------------------------------------------------------ 照片对账工作台 (PW)
  const PW = {
    photos: [],
    activeIdx: -1,
    overlayMode: 'blend', // 'blend' | 'wipe' | 'diff'
    opacity: 50,
    wipe: 50,
    lastMetrics: null,
    photoDisplayRect: { x: 0, y: 0, w: 0, h: 0 },
    lastFiles: [],
    lastImport: null,
  };

  function getActivePhoto() {
    return PW.photos[PW.activeIdx] || null;
  }

  function syncOrthoCamera() {
    if (!ctx.isOrtho) return;
    const { box } = modelScene.contextFit();
    ctx.camera.updateMatrixWorld();
    let hw = 0, hh = 0;
    for (let i = 0; i < 8; i++) {
      _corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z)
        .applyMatrix4(ctx.camera.matrixWorldInverse);
      hw = Math.max(hw, Math.abs(_corner.x)); hh = Math.max(hh, Math.abs(_corner.y));
    }
    if (hw > 0 && hh > 0) {
      const r = (ctx.els?.stage || canvas).getBoundingClientRect();
      const w = r.width || canvas.width || 1200, h = r.height || canvas.height || 900;
      const ar = w / Math.max(1, h);
      if (ar > hw / hh) hw = hh * ar; else hh = hw / ar;
      hw *= 1.08; hh *= 1.08;
      if (!ctx.orthoCam) {
        ctx.orthoCam = new THREE.OrthographicCamera(-hw, hw, hh, -hh, 0.1, 4000);
      } else {
        ctx.orthoCam.left = -hw; ctx.orthoCam.right = hw;
        ctx.orthoCam.top = hh; ctx.orthoCam.bottom = -hh;
        ctx.orthoCam.updateProjectionMatrix();
      }
      ctx.orthoCam.position.copy(ctx.camera.position);
      ctx.orthoCam.quaternion.copy(ctx.camera.quaternion);
      ctx.orthoCam.updateMatrixWorld();
      ctx.camera = ctx.orthoCam;
      controls.object = ctx.orthoCam;
      modelScene.S.dirty = true;
      requestRender();
    }
  }

  function setOrtho(enabled) {
    ctx.isOrtho = !!enabled;
    const chk = $('#opt-ortho');
    if (chk) chk.checked = ctx.isOrtho;
    if (ctx.isOrtho) {
      syncOrthoCamera();
    } else {
      ctx.camera = perspCam;
      controls.object = perspCam;
      const r = (ctx.els?.stage || canvas).getBoundingClientRect();
      if (r.width && r.height) {
        ctx.camera.aspect = r.width / Math.max(1, r.height);
        ctx.camera.updateProjectionMatrix();
      }
      modelScene.S.dirty = true;
      requestRender();
    }
  }

  function isPhotoOverlayAllowed() {
    if (SHOT) return false;
    if (typeof document !== 'undefined') {
      if (document.body?.classList?.contains('shot')) return false;
      const view = document.body?.dataset?.view;
      if (view && view !== 'display') return false;
      const view3d = $('#view3d');
      if (view3d && view3d.hidden) return false;
    }
    return true;
  }

  function teardownPhotoOverlay() {
    const overlay = $('#photo-overlay');
    if (overlay) {
      overlay.hidden = true;
      overlay.style.pointerEvents = 'none';
    }
    const boxEl = $('#subject-box');
    if (boxEl) boxEl.hidden = true;
    const wipeLine = $('#wipe-line');
    if (wipeLine) wipeLine.hidden = true;
    const pCanvas = $('#photo-canvas');
    if (pCanvas && typeof pCanvas.getContext === 'function') {
      const ctx2d = pCanvas.getContext('2d');
      ctx2d?.clearRect?.(0, 0, pCanvas.width, pCanvas.height);
    }
    if (typeof window !== 'undefined' && window.brickkit?.maskEditor && window.brickkit.maskEditor.mode !== 'off') {
      try { window.brickkit.maskEditor.setMode('off'); } catch { /* ignore */ }
    }
    try { window.brickkit?.renderMaskCanvas?.(); } catch { /* ignore */ }
  }

  function renderPhotoOverlay() {
    if (!isPhotoOverlayAllowed()) {
      teardownPhotoOverlay();
      return;
    }
    const overlay = $('#photo-overlay');
    if (!overlay) return;
    const p = getActivePhoto();
    if (!p || !p.img) {
      teardownPhotoOverlay();
      return;
    }
    overlay.hidden = false;
    const pCanvas = $('#photo-canvas');
    const stage = ctx.els?.stage || $('#stage');
    const r = stage.getBoundingClientRect();
    const W = Math.max(1, Math.round(r.width)), H = Math.max(1, Math.round(r.height));
    if (pCanvas.width !== W || pCanvas.height !== H) {
      pCanvas.width = W; pCanvas.height = H;
    }
    const ctx2d = pCanvas.getContext('2d');
    ctx2d.clearRect(0, 0, W, H);

    const pw = p.img.naturalWidth || p.img.width || 800;
    const ph = p.img.naturalHeight || p.img.height || 600;
    const scale = Math.min(W / pw, H / ph);
    const dw = pw * scale, dh = ph * scale;
    const dx = (W - dw) / 2, dy = (H - dh) / 2;
    PW.photoDisplayRect = { x: dx, y: dy, w: dw, h: dh };

    const wipeLine = $('#wipe-line');
    if (PW.overlayMode === 'blend') {
      if (wipeLine) wipeLine.hidden = true;
      ctx2d.globalAlpha = PW.opacity / 100;
      ctx2d.drawImage(p.img, dx, dy, dw, dh);
      ctx2d.globalAlpha = 1.0;
    } else if (PW.overlayMode === 'wipe') {
      const wipeX = W * (PW.wipe / 100);
      ctx2d.save();
      ctx2d.beginPath();
      ctx2d.rect(0, 0, wipeX, H);
      ctx2d.clip();
      ctx2d.drawImage(p.img, dx, dy, dw, dh);
      ctx2d.restore();
      if (wipeLine) {
        wipeLine.hidden = false;
        wipeLine.style.left = `${wipeX}px`;
      }
    } else if (PW.overlayMode === 'diff') {
      if (wipeLine) wipeLine.hidden = true;
      ctx2d.globalAlpha = 0.25;
      ctx2d.drawImage(p.img, dx, dy, dw, dh);
      ctx2d.globalAlpha = 1.0;

      const diff = PW.lastMetrics?.alignedDiff;
      if (diff && diff.ma && diff.mb) {
        const { ma, mb, W: dW, H: dH } = diff;
        const idata = ctx2d.createImageData(dW, dH);
        const d = idata.data;
        for (let i = 0; i < dW * dH; i++) {
          const hasA = ma[i], hasB = mb[i];
          if (hasA && hasB) {
            d[i * 4] = 52; d[i * 4 + 1] = 199; d[i * 4 + 2] = 89; d[i * 4 + 3] = 190;
          } else if (hasA && !hasB) {
            d[i * 4] = 255; d[i * 4 + 1] = 59; d[i * 4 + 2] = 48; d[i * 4 + 3] = 210;
          } else if (!hasA && hasB) {
            d[i * 4] = 0; d[i * 4 + 1] = 122; d[i * 4 + 2] = 255; d[i * 4 + 3] = 210;
          }
        }
        const off = document.createElement('canvas');
        off.width = dW; off.height = dH;
        off.getContext('2d').putImageData(idata, 0, 0);
        ctx2d.drawImage(off, dx, dy, dw, dh);

        // 叠加 3×3 面内砖缝异常子区框与 Δy 位移标签
        const rf = PW.lastMetrics?.regionalFit;
        if (rf?.ok && Array.isArray(rf.worstRegions) && dW > 0 && dH > 0) {
          ctx2d.save();
          ctx2d.lineWidth = 1.5;
          ctx2d.font = '600 11px system-ui, -apple-system, sans-serif';
          for (const reg of rf.worstRegions) {
            if (!reg?.active || !reg.bbox) continue;
            const hasShift = reg.estimatedShiftY !== null && Math.abs(reg.estimatedShiftY) >= 2;
            const lowHealth = reg.regionHealth !== null && reg.regionHealth < 0.65;
            if (!hasShift && !lowHealth) continue;
            const rx = dx + (reg.bbox.x0 / dW) * dw;
            const ry = dy + (reg.bbox.y0 / dH) * dh;
            const rw = ((reg.bbox.x1 - reg.bbox.x0 + 1) / dW) * dw;
            const rh = ((reg.bbox.y1 - reg.bbox.y0 + 1) / dH) * dh;
            ctx2d.setLineDash([4, 3]);
            ctx2d.strokeStyle = hasShift ? '#ff9500' : '#ff3b30';
            ctx2d.strokeRect(rx, ry, rw, rh);
            ctx2d.setLineDash([]);
            const tag = hasShift
              ? `${reg.name} Δy=${reg.estimatedShiftY > 0 ? '+' : ''}${reg.estimatedShiftY}px`
              : `${reg.name} ${(reg.regionHealth * 100).toFixed(0)}%`;
            const tw = ctx2d.measureText(tag).width + 8;
            ctx2d.fillStyle = 'rgba(24, 24, 27, 0.78)';
            ctx2d.fillRect(rx + 2, ry + 2, tw, 16);
            ctx2d.fillStyle = '#fff';
            ctx2d.fillText(tag, rx + 6, ry + 13);
          }
          ctx2d.restore();
        }
      }
    }

    updateSubjectBoxDOM();
    window.brickkit?.renderMaskCanvas?.();
  }

  function updateSubjectBoxDOM() {
    const boxEl = $('#subject-box');
    if (!boxEl) return;
    const p = getActivePhoto();
    if (!isPhotoOverlayAllowed() || !p || !p.subject || PW.overlayMode === 'diff') {
      boxEl.hidden = true;
      if ($('#subject-info')) $('#subject-info').textContent = p?.subject ? `[${p.subject.map(v => (typeof v === 'number' ? v.toFixed(2) : v)).join(', ')}]` : '未设定主体框（可点击自动提议）';
      return;
    }
    const [rx, ry, rw, rh] = p.subject;
    const { x: dx, y: dy, w: dw, h: dh } = PW.photoDisplayRect;
    boxEl.style.left = `${dx + rx * dw}px`;
    boxEl.style.top = `${dy + ry * dh}px`;
    boxEl.style.width = `${rw * dw}px`;
    boxEl.style.height = `${rh * dw}px`;
    boxEl.hidden = false;
    if ($('#subject-info')) $('#subject-info').textContent = `[${p.subject.map(v => (typeof v === 'number' ? v.toFixed(2) : v)).join(', ')}]`;
  }

  function initSubjectBoxDrag() {
    const boxEl = $('#subject-box');
    if (!boxEl) return;
    let dragging = null;

    boxEl.addEventListener('pointerdown', (e) => {
      const p = getActivePhoto();
      if (!p || !p.subject) return;
      e.preventDefault();
      e.stopPropagation();

      const handle = e.target.dataset.handle || 'body';
      dragging = {
        handle,
        startX: e.clientX,
        startY: e.clientY,
        initSub: [...p.subject],
      };
      boxEl.setPointerCapture(e.pointerId);
    });

    boxEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const p = getActivePhoto();
      if (!p || !p.subject) return;
      const { w: dw, h: dh } = PW.photoDisplayRect;
      if (dw <= 0 || dh <= 0) return;

      const dx = (e.clientX - dragging.startX) / dw;
      const dy = (e.clientY - dragging.startY) / dh;
      let [x, y, w, h] = dragging.initSub;

      if (dragging.handle === 'body') {
        x = Math.max(0, Math.min(1 - w, x + dx));
        y = Math.max(0, Math.min(1 - h, y + dy));
      } else if (dragging.handle === 'nw') {
        const nx = Math.max(0, Math.min(x + w - 0.05, x + dx));
        const ny = Math.max(0, Math.min(y + h - 0.05, y + dy));
        w = w + (x - nx);
        h = h + (y - ny);
        x = nx; y = ny;
      } else if (dragging.handle === 'ne') {
        const ny = Math.max(0, Math.min(y + h - 0.05, y + dy));
        w = Math.max(0.05, Math.min(1 - x, w + dx));
        h = h + (y - ny);
        y = ny;
      } else if (dragging.handle === 'se') {
        w = Math.max(0.05, Math.min(1 - x, w + dx));
        h = Math.max(0.05, Math.min(1 - y, h + dy));
      } else if (dragging.handle === 'sw') {
        const nx = Math.max(0, Math.min(x + w - 0.05, x + dx));
        w = w + (x - nx);
        x = nx;
        h = Math.max(0.05, Math.min(1 - y, h + dy));
      }

      const round2 = (v) => Math.round(v * 100) / 100;
      p.subject = [round2(x), round2(y), round2(w), round2(h)];
      updateSubjectBoxDOM();
    });

    const stopDrag = (e) => {
      if (!dragging) return;
      dragging = null;
      try { boxEl.releasePointerCapture(e.pointerId); } catch {}
      compareActivePhoto();
    };
    boxEl.addEventListener('pointerup', stopDrag);
    boxEl.addEventListener('pointercancel', stopDrag);
  }

  function renderPhotoList() {
    const listEl = $('#photo-list');
    if (!listEl) return;
    const countEl = $('#photo-count');
    if (countEl) countEl.textContent = `${PW.photos.length} 张`;
    if (!PW.photos.length) {
      listEl.innerHTML = '<li class="empty">暂无已导入照片</li>';
      if ($('#active-photo-panel')) $('#active-photo-panel').hidden = true;
      return;
    }
    listEl.textContent = '';
    PW.photos.forEach((p, idx) => {
      const li = document.createElement('li');
      li.className = `photo-item${idx === PW.activeIdx ? ' active' : ''}`;
      li.dataset.pidx = String(idx);

      const safeDataUrl = sanitizeImageDataUrl(p.dataUrl);
      const displayName = String(p.name || p.id || '');
      if (safeDataUrl) {
        const thumb = document.createElement('img');
        thumb.className = 'photo-thumb';
        thumb.src = safeDataUrl;
        thumb.alt = displayName;
        li.appendChild(thumb);
      } else {
        const placeholder = document.createElement('div');
        placeholder.className = 'photo-thumb';
        placeholder.style.cssText = 'display:grid;place-items:center;color:#999;font-size:10px';
        placeholder.textContent = '无图';
        li.appendChild(placeholder);
      }

      const meta = document.createElement('div');
      meta.className = 'photo-meta';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'photo-name';
      nameSpan.textContent = displayName;
      const descSpan = document.createElement('span');
      descSpan.className = 'photo-desc';
      const az = sanitizeAzimuth(p.azimuth);
      const el = sanitizeElevation(p.elevation);
      descSpan.textContent = `机位 (${az}°, ${el}°)${Number.isFinite(p.roll) ? '' : ' · 未标定'}${p.subject ? ' · 设定主体' : ''}`;
      meta.appendChild(nameSpan);
      meta.appendChild(descSpan);
      li.appendChild(meta);

      li.addEventListener('click', () => selectPhoto(idx));
      listEl.appendChild(li);
    });
  }

  function setPhotoSectionOpen(open) {
    if (open && typeof document !== 'undefined') {
      document.body.classList.remove('is-display-panel-collapsed');
    }
    const body = $('#photo-sec-body');
    const toggle = $('#photo-sec-toggle');
    if (body) body.classList.toggle('is-collapsed', !open);
    if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function selectPhoto(indexOrId) {
    setPhotoSectionOpen(true);
    let idx = -1;
    if (typeof indexOrId === 'number') {
      idx = indexOrId;
    } else {
      idx = PW.photos.findIndex(p => p.id === indexOrId);
    }
    if (idx < 0 || idx >= PW.photos.length) {
      PW.activeIdx = -1;
      if ($('#active-photo-panel')) $('#active-photo-panel').hidden = true;
      renderPhotoList();
      renderPhotoOverlay();
      return;
    }
    PW.activeIdx = idx;
    const p = PW.photos[idx];
    if ($('#active-photo-panel')) $('#active-photo-panel').hidden = false;
    renderPhotoList();

    const az = sanitizeAzimuth(p.azimuth);
    const el = sanitizeElevation(p.elevation);
    p.azimuth = az;
    p.elevation = el;

    const azEl = $('#photo-azimuth');
    if (azEl) {
      azEl.value = String(az);
      paintRange(azEl);
      if ($('#val-azimuth')) $('#val-azimuth').textContent = `${az}°`;
    }

    const elEl = $('#photo-elevation');
    if (elEl) {
      elEl.value = String(el);
      paintRange(elEl);
      if ($('#val-elevation')) $('#val-elevation').textContent = `${el}°`;
    }

    setView(az, el, 1, false);
    if (ctx.isOrtho) syncOrthoCamera();

    updateMaskStatusBadge(p.maskReviewed === true, { pendingSync: Boolean(p._maskPendingSync) });
    window.brickkit?.syncMaskHistoryButtons?.();
    renderPhotoOverlay();

    if (!p.maskData && !p._maskDirty && (p.maskFile || p.maskReviewed || p.foregroundMask?.file || p.foregroundMask?.reviewed)) {
      const reqVersion = p._maskVersion || 0;
      rehydratePhotoMask(p).then((res) => {
        if (!res?.ok || res?.stale) return;
        if (PW.photos[PW.activeIdx] !== p) return;
        if ((p._maskVersion || 0) < reqVersion) return;
        updateMaskStatusBadge(p.maskReviewed === true, { pendingSync: Boolean(p._maskPendingSync) });
        renderPhotoList();
        renderPhotoOverlay();
        compareActivePhoto();
      }).catch(() => { /* offline or missing mask file */ });
    }

    compareActivePhoto();
  }

  function setOverlayMode(mode) {
    PW.overlayMode = mode;
    document.querySelectorAll('[data-pmode]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.pmode === mode));
    if ($('#ctrl-blend')) $('#ctrl-blend').hidden = mode !== 'blend';
    if ($('#ctrl-wipe')) $('#ctrl-wipe').hidden = mode !== 'wipe';
    if ($('#ctrl-diff')) $('#ctrl-diff').hidden = mode !== 'diff';
    renderPhotoOverlay();
  }

  function proposeSubjectBox(photoId) {
    const p = photoId ? PW.photos.find(x => x.id === photoId) : getActivePhoto();
    if (!p || !p.img) return null;

    const H0 = 384;
    const pw = p.img.naturalWidth || p.img.width || 800;
    const ph = p.img.naturalHeight || p.img.height || 600;
    const w = Math.max(32, Math.round((pw / ph) * H0));
    const off = document.createElement('canvas');
    off.width = w; off.height = H0;
    const ctx2d = off.getContext('2d');
    ctx2d.drawImage(p.img, 0, 0, w, H0);
    const rgba = ctx2d.getImageData(0, 0, w, H0).data;

    const sub = proposeSubject(rgba, w, H0);
    p.subject = sub;
    updateSubjectBoxDOM();
    compareActivePhoto();
    return sub;
  }

  function compareActivePhoto() {
    const p = getActivePhoto();
    if (!p || !p.img) return null;

    renderer.render(scene, ctx.camera);

    const H0 = 384;
    const pw = p.img.naturalWidth || p.img.width || 800;
    const ph = p.img.naturalHeight || p.img.height || 600;
    const W_photo = Math.max(32, Math.round((pw / ph) * H0));

    const cPhoto = document.createElement('canvas');
    cPhoto.width = W_photo; cPhoto.height = H0;
    const ctxP = cPhoto.getContext('2d');
    ctxP.drawImage(p.img, 0, 0, W_photo, H0);
    const photoRGBA = ctxP.getImageData(0, 0, W_photo, H0).data;

    let photoMask = null;
    if (p.maskData instanceof Uint8Array && p.maskData.length > 0) {
      let srcW = 0;
      let srcH = 0;
      if (p.maskData.length === pw * ph) {
        srcW = pw;
        srcH = ph;
      } else if (Number.isFinite(p.width) && Number.isFinite(p.height) && p.maskData.length === p.width * p.height) {
        srcW = p.width;
        srcH = p.height;
      } else if (p.maskData.length === W_photo * H0) {
        srcW = W_photo;
        srcH = H0;
      }
      if (srcW > 0 && srcH > 0) {
        photoMask = resampleBinaryMaskNN(p.maskData, srcW, srcH, W_photo, H0);
      }
    }
    if (!photoMask) {
      photoMask = extractPhotoMask(photoRGBA, W_photo, H0, p.subject).mask;
    }

    const cModel = document.createElement('canvas');
    cModel.width = W_photo; cModel.height = H0;
    const ctxM = cModel.getContext('2d');
    ctxM.drawImage(canvas, 0, 0, W_photo, H0);
    const modelRGBA = ctxM.getImageData(0, 0, W_photo, H0).data;
    const modelMask = new Uint8Array(W_photo * H0);
    for (let i = 0; i < W_photo * H0; i++) {
      if (modelRGBA[i * 4 + 3] > 8) modelMask[i] = 1;
    }

    const res = comparePhotoAndModel(
      { mask: photoMask, rgba: photoRGBA, w: W_photo, h: H0 },
      { mask: modelMask, rgba: modelRGBA, w: W_photo, h: H0 }
    );

    PW.lastMetrics = res;

    const metricsBox = $('#photo-metrics');
    if (metricsBox) {
      const rf = res.regionalFit;
      const edgeText = rf?.ok && rf.overallInternalEdgeSim != null
        ? `${(rf.overallInternalEdgeSim * 100).toFixed(1)}%`
        : '—';
      const shiftText = rf?.ok && rf.overallEstimatedShiftY != null
        ? `${rf.overallEstimatedShiftY > 0 ? '+' : ''}${rf.overallEstimatedShiftY} px`
        : (rf?.ok ? '0 px' : '—');
      metricsBox.innerHTML = `
        <div class="metric-score-row">
          <span class="sub">综合匹配分（本地趋势）</span>
          <span class="metric-score-val">${(res.score * 100).toFixed(1)} 分</span>
        </div>
        <p class="sub" style="font-size:12.5px;margin:0 0 8px">这是单人单张的浏览器内快速比对，只作趋势参考，不构成验收；验收看会话闭环里的 validate 与 diff 双门槛结论。</p>
        <div class="metric-grid">
          <div class="metric-item"><span>归一轮廓 IoU</span><b>${(res.iou * 100).toFixed(1)}%</b></div>
          <div class="metric-item"><span>长宽比相似度</span><b>${(res.aspectSim * 100).toFixed(1)}%</b></div>
          <div class="metric-item"><span>色块结构</span><b>${(res.structureSim * 100).toFixed(1)}%</b></div>
          <div class="metric-item"><span>颜色余弦</span><b>${(res.colorSim * 100).toFixed(1)}%</b></div>
          <div class="metric-item"><span>实拍宽高比</span><b>${res.photoAspect.toFixed(2)}</b></div>
          <div class="metric-item"><span>模型宽高比</span><b>${res.modelAspect.toFixed(2)}</b></div>
          <div class="metric-item"><span>面内砖缝相似度</span><b>${edgeText}</b></div>
          <div class="metric-item"><span>面内垂直偏移</span><b>${shiftText}</b></div>
        </div>
      `;
    }

    const hintsBox = $('#photo-hints');
    if (hintsBox) {
      const bandHtml = (res.bands || []).map((b) => `
        <div class="hint-band ${b.status === 'ok' ? 'ok' : 'warn'}">
          <b>[${safeEscHtml(b.name)}]</b> ${safeEscHtml(b.text)}
        </div>
      `).join('');
      const rf = res.regionalFit;
      const regionalHtml = rf?.ok && Array.isArray(rf.worstRegions) && rf.worstRegions.length
        ? `<div class="hint-band-group" style="margin-top:8px"><div class="sub" style="font-size:12px;margin-bottom:4px">3×3 面内砖缝诊断（突破外轮廓盲区）</div>${rf.worstRegions.map((r) => {
          const isOk = (r.regionHealth ?? 1) >= 0.65 && (r.estimatedShiftY === null || Math.abs(r.estimatedShiftY) < 2);
          const healthPct = r.regionHealth != null ? `${(r.regionHealth * 100).toFixed(0)}%` : '—';
          return `<div class="hint-region ${isOk ? 'ok' : 'warn'}"><b>[${safeEscHtml(r.name)} · ${healthPct}]</b> ${safeEscHtml(r.diagnosis || '')}</div>`;
        }).join('')}</div>`
        : '';
      hintsBox.innerHTML = bandHtml + regionalHtml;
    }

    renderPhotoOverlay();
    return res;
  }

  function exportPhotosJson() {
    const modelName = modelScene.S.model?.meta?.name || 'model';
    return {
      format: 'brickbuild-photos',
      version: '0.2',
      model: modelName,
      capture: {
        reference: '标准凸点间距 8mm',
        frontMarker: '+z 为模型正面',
      },
      photos: PW.photos.map((p) => {
        const item = {
          id: p.id,
          file: p.file || `${p.id}.jpg`,
          kind: p.kind || 'exterior',
          azimuth: p.azimuth ?? 0,
          elevation: p.elevation ?? 0,
          ...(Number.isFinite(p.roll) ? { roll: p.roll } : {}),
          width: p.width || p.img?.naturalWidth || 800,
          height: p.height || p.img?.naturalHeight || 600,
          state: p.state || 'closed',
        };
        if (p.subject) item.subject = p.subject;
        if (p.foregroundMask) item.foregroundMask = p.foregroundMask;
        if (p.note) item.note = p.note;
        return item;
      }),
    };
  }

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  function loadImageEl(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = src;
    });
  }

  async function loadPhotos(items, extraFiles = []) {
    if (typeof gotoDisplay3d === 'function') gotoDisplay3d();
    else document.body.dataset.view = 'display';
    setPhotoSectionOpen(true);
    const sec = $('#photo-sec');
    if (sec) {
      if (sec.tagName === 'DETAILS') sec.open = true;
      sec.scrollIntoView?.({ behavior: 'auto' });
    }
    const fromItems = Array.isArray(items) ? items : [];
    const incoming = [...fromItems, ...(Array.isArray(extraFiles) ? extraFiles : [])]
      .filter((f) => f && typeof f.name === 'string');
    const isManifest = Boolean(items && items.format === 'brickbuild-photos')
      || incoming.some((f) => /\.json$/i.test(f.name) || (f.type && f.type.includes('json')));
    PW.lastFiles = incoming.filter((f) => (f.type && f.type.startsWith('image/')) || /\.(jpe?g|png|webp)$/i.test(f.name));
    PW.lastImport = {
      source: isManifest ? 'manifest' : 'files',
      files: PW.lastFiles.slice(),
      accepted: 0,
    };
    const notifyEvt = () => dispatchEvent(new CustomEvent('bk:photos', { detail: PW.lastImport }));
    try {
      const result = items && items.format === 'brickbuild-photos'
        ? await loadPhotosJson(items, incoming)
        : await loadPhotosInner(incoming);
      PW.lastImport.accepted = result && Number.isInteger(result.accepted) ? result.accepted : PW.lastFiles.length;
      return result;
    } finally {
      notifyEvt();
    }
  }

  async function loadPhotosInner(items) {
    const files = (Array.isArray(items) ? items : [items]).filter((f) => f && typeof f.name === 'string');
    if (!files.length) return { accepted: 0 };
    const jsonFile = files.find(f => /\.json$/i.test(f.name) || (f.type && f.type.includes('json')));
    if (jsonFile) {
      try {
        const text = await jsonFile.text();
        const parsed = JSON.parse(text);
        if (parsed && parsed.format === 'brickbuild-photos') {
          return loadPhotosJson(parsed, files);
        }
      } catch {}
    }
    return loadPhotosFromFiles(files);
  }

  async function loadPhotosFromFiles(files) {
    const imageFiles = files.filter(f => (f.type && f.type.startsWith('image/')) || /\.(jpe?g|png|webp)$/i.test(f.name));
    if (!imageFiles.length) return { accepted: 0 };
    for (const f of imageFiles) {
      const dataUrl = await fileToDataUrl(f);
      const img = await loadImageEl(dataUrl);
      const id = f.name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '_');
      const existing = PW.photos.find(p => p.id === id || p.file === f.name);
      if (existing) {
        existing.dataUrl = dataUrl;
        existing.img = img;
        existing.width = img.naturalWidth;
        existing.height = img.naturalHeight;
      } else {
        PW.photos.push({
          id,
          file: f.name,
          name: f.name,
          kind: 'exterior',
          azimuth: 0,
          elevation: 0,
          width: img.naturalWidth,
          height: img.naturalHeight,
          subject: null,
          dataUrl,
          img,
          state: 'closed',
          note: '',
        });
      }
    }
    if ($('#photo-workbench-body')) $('#photo-workbench-body').hidden = false;
    renderPhotoList();
    if (PW.activeIdx < 0 || PW.activeIdx >= PW.photos.length) {
      selectPhoto(0);
    } else {
      selectPhoto(PW.activeIdx);
    }
    notify(`已导入 ${imageFiles.length} 张照片`);
    return { accepted: imageFiles.length };
  }

  async function loadPhotosJson(manifest, accompanyingFiles = []) {
    const fileMap = new Map();
    for (const f of accompanyingFiles) {
      fileMap.set(f.name, f);
    }

    let acceptedCount = 0;
    const rawPhotos = Array.isArray(manifest?.photos) ? manifest.photos : [];
    for (let i = 0; i < rawPhotos.length; i++) {
      const item = rawPhotos[i];
      if (!item || typeof item !== 'object') continue;
      const safeFile = typeof item.file === 'string' && !/^\s*(?:javascript|vbscript|data):/i.test(item.file)
        ? item.file.trim()
        : '';
      const rawId = sanitizeIdText(item.id, `photo_${i + 1}`);
      const filename = safeFile ? safeFile.split(/[\\/]/).pop() : '';
      const matchFile = (filename && fileMap.get(filename)) || (safeFile && fileMap.get(safeFile));
      let dataUrl = null, img = null;
      if (matchFile) {
        const candidateUrl = sanitizeImageDataUrl(await fileToDataUrl(matchFile));
        if (candidateUrl) {
          try {
            img = await loadImageEl(candidateUrl);
            dataUrl = candidateUrl;
          } catch { /* ignore unreadable image */ }
        }
      } else if (item.dataUrl) {
        const candidateUrl = sanitizeImageDataUrl(item.dataUrl);
        if (candidateUrl) {
          try {
            img = await loadImageEl(candidateUrl);
            dataUrl = candidateUrl;
          } catch { /* ignore unreadable image */ }
        }
      }

      const rollVal = sanitizeRoll(item.roll);
      const rawMaskFile = typeof item.maskFile === 'string'
        ? item.maskFile.trim()
        : (typeof item.foregroundMask?.file === 'string' ? item.foregroundMask.file.trim() : '');
      const safeMaskFile = rawMaskFile && !/^\s*(?:javascript|vbscript|data):/i.test(rawMaskFile)
        ? rawMaskFile
        : null;

      const existingIdx = PW.photos.findIndex(p => p.id === rawId);
      const photoEntry = {
        id: rawId,
        file: safeFile || `${rawId}.jpg`,
        name: filename || rawId,
        kind: typeof item.kind === 'string' ? item.kind.trim() || 'exterior' : 'exterior',
        azimuth: sanitizeAzimuth(item.azimuth),
        elevation: sanitizeElevation(item.elevation),
        width: sanitizePositiveDim(item.width, img?.naturalWidth || 800),
        height: sanitizePositiveDim(item.height, img?.naturalHeight || 600),
        ...(rollVal !== undefined ? { roll: rollVal } : {}),
        subject: sanitizeSubject(item.subject),
        foregroundMask: item.foregroundMask && typeof item.foregroundMask === 'object'
          ? {
              ...item.foregroundMask,
              ...(safeMaskFile ? { file: safeMaskFile } : {}),
            }
          : null,
        maskFile: safeMaskFile,
        maskReviewed: Boolean(item.maskReviewed ?? item.foregroundMask?.reviewed),
        maskSha256: typeof (item.maskSha256 || item.foregroundMask?.sha256) === 'string'
          ? (item.maskSha256 || item.foregroundMask?.sha256)
          : null,
        state: typeof item.state === 'string' ? item.state.trim() || 'closed' : 'closed',
        note: typeof item.note === 'string' ? item.note : '',
        dataUrl,
        img,
      };
      if (existingIdx >= 0) {
        PW.photos[existingIdx] = photoEntry;
      } else {
        PW.photos.push(photoEntry);
      }
      acceptedCount++;
    }

    if ($('#photo-workbench-body')) $('#photo-workbench-body').hidden = false;
    renderPhotoList();
    selectPhoto(PW.photos.length ? 0 : -1);
    notify(`已导入照片清单（${acceptedCount} 条目）`);
    return { accepted: acceptedCount };
  }

  function wirePhotoWorkbench() {
    $('#photo-sec-toggle')?.addEventListener('click', () => {
      const body = $('#photo-sec-body');
      if (!body) return;
      setPhotoSectionOpen(body.classList.contains('is-collapsed'));
    });
    $('#photo-files')?.addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      if (files.length) await loadPhotos(files);
      e.target.value = '';
    });
    $('#btn-upload-photo')?.addEventListener('click', () => $('#photo-files')?.click());

    document.querySelectorAll('[data-pmode]').forEach((b) => {
      b.addEventListener('click', () => setOverlayMode(b.dataset.pmode));
    });

    $('#photo-opacity')?.addEventListener('input', (e) => {
      PW.opacity = +e.target.value;
      if ($('#val-opacity')) $('#val-opacity').textContent = `${e.target.value}%`;
      renderPhotoOverlay();
    });

    $('#photo-wipe')?.addEventListener('input', (e) => {
      PW.wipe = +e.target.value;
      if ($('#val-wipe')) $('#val-wipe').textContent = `${e.target.value}%`;
      renderPhotoOverlay();
    });

    $('#photo-azimuth')?.addEventListener('input', (e) => {
      const p = getActivePhoto();
      if (!p) return;
      p.azimuth = sanitizeAzimuth(e.target.value);
      if ($('#val-azimuth')) $('#val-azimuth').textContent = `${p.azimuth}°`;
      setView(p.azimuth, p.elevation, 1, false);
      if (ctx.isOrtho) syncOrthoCamera();
      compareActivePhoto();
    });

    $('#photo-elevation')?.addEventListener('input', (e) => {
      const p = getActivePhoto();
      if (!p) return;
      p.elevation = sanitizeElevation(e.target.value);
      if ($('#val-elevation')) $('#val-elevation').textContent = `${p.elevation}°`;
      setView(p.azimuth, p.elevation, 1, false);
      if (ctx.isOrtho) syncOrthoCamera();
      compareActivePhoto();
    });

    document.querySelectorAll('.preset-btn[data-preset]').forEach((b) => {
      b.addEventListener('click', () => {
        const p = getActivePhoto();
        if (!p) return;
        const [az, el] = b.dataset.preset.split(',').map(Number);
        p.azimuth = az;
        p.elevation = el;
        const azInput = $('#photo-azimuth');
        if (azInput) { azInput.value = String(az); paintRange(azInput); }
        if ($('#val-azimuth')) $('#val-azimuth').textContent = `${az}°`;
        const elInput = $('#photo-elevation');
        if (elInput) { elInput.value = String(el); paintRange(elInput); }
        if ($('#val-elevation')) $('#val-elevation').textContent = `${el}°`;
        setView(az, el, 1, false);
        if (ctx.isOrtho) syncOrthoCamera();
        renderPhotoOverlay();
        compareActivePhoto();
      });
    });

    $('#btn-auto-subject')?.addEventListener('click', () => {
      proposeSubjectBox();
    });

    $('#btn-photo-score')?.addEventListener('click', () => {
      compareActivePhoto();
    });

    $('#dl-photos')?.addEventListener('click', () => {
      const data = exportPhotosJson();
      const str = JSON.stringify(data, null, 2);
      download(`${data.model || 'model'}.photos.json`, str);
    });

    $('#copy-cli-cmd')?.addEventListener('click', () => {
      const cmd = `node cli/brickkit.mjs diff examples/model.brick.json --photos examples/model.photos.json --dir <照片目录>`;
      navigator.clipboard?.writeText(cmd).then(() => notify('已复制 CLI 对账命令')).catch(() => {});
    });

    $('#opt-ortho')?.addEventListener('change', (e) => {
      setOrtho(e.target.checked);
    });

    const a11yLabels = [
      ['#photo-azimuth', '方位角'],
      ['#photo-elevation', '俯仰角'],
      ['#photo-opacity', '叠图透明度'],
      ['#photo-wipe', '卷帘线位置'],
      ['#photo-canvas', '照片叠图画布'],
    ];
    for (const [sel, label] of a11yLabels) {
      const el = $(sel);
      if (el && !el.getAttribute('aria-label')) el.setAttribute('aria-label', label);
    }

    const syncOverlayForView = () => {
      if (!isPhotoOverlayAllowed()) {
        teardownPhotoOverlay();
      } else {
        renderPhotoOverlay();
      }
    };

    if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
      const viewObserver = new MutationObserver(() => syncOverlayForView());
      if (document.body) {
        viewObserver.observe(document.body, {
          attributes: true,
          attributeFilter: ['data-view', 'data-mode', 'class'],
        });
      }
      const view3d = $('#view3d');
      if (view3d) {
        viewObserver.observe(view3d, {
          attributes: true,
          attributeFilter: ['hidden'],
        });
      }
    }

    initSubjectBoxDrag();
  }

  return {
    PW,
    getActivePhoto,
    isPhotoOverlayAllowed,
    teardownPhotoOverlay,
    syncOrthoCamera,
    setOrtho,
    renderPhotoOverlay,
    updateSubjectBoxDOM,
    renderPhotoList,
    selectPhoto,
    setOverlayMode,
    proposeSubjectBox,
    compareActivePhoto,
    exportPhotosJson,
    loadPhotos,
    wirePhotoWorkbench,
  };
}
