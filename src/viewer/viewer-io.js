/**
 * File open / drag-drop / save / export / new-model / demo-model I/O controller.
 */
import model60239 from '../../examples/60239.brick.json';
import model60239Stage1 from '../../examples/60239.stage1.brick.json';
import model60239Stage2 from '../../examples/60239.stage2.brick.json';
import model60239Bumper from '../../examples/60239.sub-front-bumper.brick.json';
import modelLantern from '../../examples/lantern.reconstructed.brick.json';
import modelLanternV9 from '../../examples/lantern.reconstructed.v9.brick.json';
import modelLanternSym from '../../examples/lantern.reconstructed.symmetric.brick.json';
import modelMecha from '../../examples/mecha.brick.json';
import modelMechaReconstructed from '../../examples/mecha.reconstructed.brick.json';
import modelCottage from '../../examples/cottage.brick.json';
import modelTrex from '../../examples/trex.reconstructed.brick.json';
import model31062Bird from '../../examples/31062-bird.brick.json';
import modelDemoExtPart from '../../examples/demo-ext-part.brick.json';

export const SAMPLE_MODELS = {
  '60239': model60239,
  'lantern': modelLantern,
  'mecha': modelMecha,
  'cottage': modelCottage,
  'trex': modelTrex,
  '31062-bird': model31062Bird,
  'bird': model31062Bird,
  // 其余示例（?sample= / ?model= 深链同名可用）。60239.fixed 是负样本夹具，刻意不在任何菜单/深链里暴露。
  '60239-stage1': model60239Stage1,
  '60239-stage2': model60239Stage2,
  '60239-bumper': model60239Bumper,
  'lantern-v9': modelLanternV9,
  'lantern-symmetric': modelLanternSym,
  'mecha-reconstructed': modelMechaReconstructed,
  'demo-ext-part': modelDemoExtPart,
};
import { ldrawExt, toLDraw } from '../core/core.js';
import { cat } from './geom.js';
import { classifyInput, describeKind, looksLikeJsonText, INPUT_KINDS } from './file-input.js';
import { messageOf, ERROR_CODES } from '../editor/contracts.js';
import { maxInstanceSeq, setInstanceSeq } from '../editor/engine-adapter.js';
import { emptyModel } from '../editor/document-store.js';
import { getActiveDraggingCard } from '../editor/library/index.js';
import { cleanImportErrorMessage, createModalController } from './workbench-helpers.js';

export function createViewerIO(ctx) {
  const {
    $, els, documentStore, tray, cameraSnapshot, setSaveState, notify,
    booting, loadPhotos, placement, requestRender, candidateAt,
    afterCommitRefresh, userMoved, setView, VIEW,
    onManualSave, onDocumentReplaced, applyDraftExtras, draftViewSnapshot,
  } = ctx;

  function download(name, text, type = 'application/json') {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  els.name.addEventListener('change', () => documentStore.setName(els.name.value));
  els.name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); els.name.blur(); } });

  function saveDraftDownload() {
    const name = (documentStore.getSnapshot().name || 'model').replace(/[\\/:*?"<>|]/g, '_');
    const view = typeof draftViewSnapshot === 'function' ? draftViewSnapshot() : cameraSnapshot().view;
    download(`${name}.workbench.json`, documentStore.serialize({ as: 'draft', tray: tray.serialize(), view }));
    void onManualSave?.();
    documentStore.markSaved();
    setSaveState('saved');
  }

  $('#btn-save').addEventListener('click', saveDraftDownload);

  function toast(msg, bad) {
    notify(msg, bad);
  }

  async function readFile(f) {
    return openUserFile(f, { how: '打开' });
  }

  $('#btn-open').addEventListener('click', () => $('#file').click());
  $('#open-file')?.addEventListener('click', () => $('#file').click());
  $('#file').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    await openUserFile(f, { how: '打开' });
  });

  /**
   * 用户给了一个文件（点按钮 / 拖进来）：**先分类，再决定要不要解析 JSON**。
   *
   * 旧实现直接 `f.text()` → `importText()`，一张 PNG 会走到 JSON.parse 的报错里，
   * 用户看到的是「Unexpected token '�', "�PNG\r\n..." is not valid JSON」。
   * 现在图片/二进制在解析之前就被拦下，文案明确说明「这是图片，当前入口用于打开模型」，
   * 且对模型、待选区、pose、revision、history、dirty **零副作用**。
   *
   * 未保存改动保护与按钮入口统一：先问，再读，再校验，最后才提交事务。
   */
  async function openUserFile(file, { how = '文件' } = {}) {
    if (booting()) {
      notify('模型正在载入，完成后再打开文件', true);
      return { ok: false, reason: 'booting' };
    }
    const head = await readHead(file, 16);
    // 只有「内容像 JSON 文本」时才值得整份读成字符串；图片/二进制连读都不读。
    const size = Number(file.size) || 0;
    const text = size > 0 && !sniffedNonText(head) ? await file.text() : null;
    if (text != null && !text.trim()) {
      const reason = '文件内容为空';
      notify(describeKind(INPUT_KINDS.empty, reason), true);
      return { ok: false, kind: INPUT_KINDS.empty, reason };
    }
    const verdict = classifyInput({
      name: file.name, type: file.type, size, head,
      // 文本样本只用于「像不像 JSON」；真正的结构校验交给 documentStore.importText
      text: text != null ? peekJsonSignature(text) : null,
    });
    const kind = text != null && looksLikeJsonText(text) ? INPUT_KINDS.model : verdict.kind;

    if (kind !== INPUT_KINDS.model) {
      notify(describeKind(kind, verdict.reason), true);
      return { ok: false, kind, reason: verdict.reason };
    }

    if (documentStore.getSnapshot().dirty) {
      const choice = await askUnsaved();
      if (choice === 'cancel') return { ok: false, kind, reason: 'cancelled' };
      if (choice === 'save') saveDraftDownload();
    }

    const res = await openFileText(text, file.name);
    if (res.ok) notify(how === '打开' ? `已打开：${file.name}` : `${how}打开：${file.name}`);
    return res;
  }

  /** 文件头已经是明确非文本（图片/PDF/ZIP）时不必整份读成字符串。 */
  function sniffedNonText(head) {
    if (!head || !head.length) return false;
    const b = Array.from(head).slice(0, 4);
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true;   // PNG
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;                   // JPEG
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return true;                   // GIF
    if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return true;   // %PDF
    if (b[0] === 0x50 && b[1] === 0x4b) return true;                                    // ZIP
    return false;
  }

  /** 读文件头若干字节；读不到就当没有（不因此拒绝，后面还有 MIME/扩展名/内容三重判据）。 */
  async function readHead(file, n = 16) {
    try {
      const buf = await file.slice(0, n).arrayBuffer();
      return new Uint8Array(buf);
    } catch {
      return null;
    }
  }

  /** 只取开头一段用于「像不像 JSON」判断，避免把大文件整段复制两遍。 */
  function peekJsonSignature(text) {
    return typeof text === 'string' ? text.slice(0, 256) : null;
  }

  const stageDrop = els.stage;
  // 内部零件拖拽（待选卡）与外部文件拖入用**不同的 DataTransfer 类型**分流。
  // 旧实现把所有 drop 都当文件：拖一张待选卡进画布会走进 `f.text()` 分支（空 files → 静默什么都不做），
  // 而拖一张图片进来会被当成 JSON 解析。两条路都必须按类型先判，不允许互相落进对方分支。
  const DND_TRAY_TYPE = 'application/x-brickkit-tray-card';

  function dropKinds(dt) {
    const types = dt ? [...(dt.types || [])] : [];
    return {
      types,
      tray: types.includes(DND_TRAY_TYPE),
      files: Boolean(dt && dt.files && dt.files.length),
    };
  }

  let _trayCardDragging = false;
  let _trayCardDropped = false;
  window.addEventListener('dragstart', () => {
    _trayCardDragging = false;
    _trayCardDropped = false;
  });
  window.addEventListener('dragend', () => {
    stageDrop.classList.remove('drag', 'drag-tray');
    if (_trayCardDragging && !_trayCardDropped && placement.getState() === 'placing-preview') {
      placement.cancel();
      requestRender();
    }
    _trayCardDragging = false;
    _trayCardDropped = false;
  });

  stageDrop.addEventListener('dragover', (e) => {
    const k = dropKinds(e.dataTransfer);
    // 内部拖拽也允许悬停（放置预览跟随指针），但样式不同
    e.preventDefault();
    if (k.tray) {
      stageDrop.classList.add('drag-tray');
      stageDrop.classList.remove('drag');
      const dragging = getActiveDraggingCard();
      if (dragging?.key) {
        _trayCardDragging = true;
        if (placement.getState() === 'idle') {
          placement.take({ key: dragging.key });
        }
      }
      if (placement.getState() === 'placing-preview') {
        const snap = placement.snapshot();
        const idx = candidateAt(snap, e.clientX, e.clientY);
        if (idx !== null && idx !== snap.activeIndex) {
          placement.setActive?.(idx);
          requestRender();
        }
      }
      return;
    }
    if (!k.files) return;
    stageDrop.classList.add('drag');
    stageDrop.classList.remove('drag-tray');
  });
  stageDrop.addEventListener('dragleave', () => {
    stageDrop.classList.remove('drag', 'drag-tray');
  });
  stageDrop.addEventListener('drop', async (e) => {
    const k = dropKinds(e.dataTransfer);
    e.preventDefault();
    stageDrop.classList.remove('drag', 'drag-tray');

    if (k.tray) {
      _trayCardDropped = true;
      _trayCardDragging = false;
      // 内部待选卡：交给放置流程（与点击取件同一状态机），**不进文件导入分支**
      const raw = e.dataTransfer.getData(DND_TRAY_TYPE);
      let payload = null;
      try { payload = raw ? JSON.parse(raw) : null; } catch { payload = null; }
      if (payload?.key) {
        takeTrayCardAt(payload.key, e.clientX, e.clientY);
        return;
      }
      notify('这张待选卡没有可用的实例信息，请点一下卡片取件', true);
      return;
    }

    const files = e.dataTransfer.files || [];
    if (!files.length) {
      // 空 type / 不认识的内部拖拽：不改文档、不报假成功
      notify('没有可打开的文件。拖入 .json / .brick.json 模型文件，或从待选区拖零件到模型上', true);
      return;
    }
    const fileArr = Array.from(files);
    const hasImages = fileArr.some(f => (f.type && f.type.startsWith('image/')) || /\.(jpe?g|png|webp)$/i.test(f.name));
    const isPhotosJson = fileArr.some(f => /\.photos\.json$/i.test(f.name));
    if (hasImages || isPhotosJson) {
      await loadPhotos(fileArr);
      return;
    }
    if (files.length > 1) {
      notify(`一次只能打开一个模型文件（拖入了 ${files.length} 个），已忽略` , true);
      return;
    }
    await openUserFile(files[0], { how: '拖入' });
  });

  /** 拖入待选卡：取件 → 直接把预览移到指针处 → 合法则落位，未命中候选则保留预览供选位。 */
  function takeTrayCardAt(key, clientX, clientY) {
    if (placement.getState() === 'idle') {
      const res = placement.take({ key });
      if (!res.ok) {
        notify(res.detail || '取件失败，请检查待选区数量', true);
        return res;
      }
    }
    const snap = placement.snapshot();
    const idx = candidateAt(snap, clientX, clientY);
    if (idx !== null) {
      placement.setActive?.(idx);
      const out = placement.commit();
      if (out && out.ok === false) notify(out.detail || '这个位置放不下，换个位置或换个扣合点', true);
      requestRender();
      return out;
    }
    // 未命中具体扣合候选：如果没有可扣合候选（无受体或表面无空位），直接暂放到工作台地面
    if (!snap.candidates || snap.candidates.length === 0) {
      if (typeof placement.placeOnGround === 'function') {
        const out = placement.placeOnGround();
        if (out && out.ok) {
          notify(out.part ? '零件已暂放至工作台地面' : '已暂放工作台');
          requestRender();
          return out;
        }
      }
    }
    // 保留在放置预览状态，让用户移动指针选位
    notify('已进入放置预览，移动鼠标选择扣合点，点击或按 Enter 确认落位');
    requestRender();
    return { ok: true, state: placement.getState() };
  }

  async function openFileText(text, name) {
    try {
      const peek = JSON.parse(text);
      if (peek && typeof peek === 'object' && !Array.isArray(peek)
        && peek.kind !== 'brickkit-workbench-draft'
        && Array.isArray(peek.parts) && peek.parts.length === 0) {
        const msg = '模型里没有零件（parts 为空）';
        notify(messageOf(ERROR_CODES.importInvalid, { reason: msg }), true);
        return { ok: false, kind: INPUT_KINDS.model, reason: msg };
      }
    } catch { /* let documentStore.importText produce sanitized JSON syntax error */ }
    const res = documentStore.importText(text);
    if (!res.ok) {
      const cleanReason = cleanImportErrorMessage(res.error);
      notify(messageOf(ERROR_CODES.importInvalid, { reason: cleanReason }), true);
      return { ok: false, kind: INPUT_KINDS.model, reason: cleanReason };
    }
    if (res.draft?.tray) tray.reset(res.draft.tray);
    else tray.reset([]);
    setInstanceSeq(maxInstanceSeq(documentStore.modelSnapshot()));
    els.name.value = documentStore.getSnapshot().name;
    onDocumentReplaced?.(res.draft || null);
    documentStore.markSaved();
    setSaveState?.('saved');
    afterCommitRefresh();
    const viewRestored = Boolean(applyDraftExtras?.(res.draft));
    if (!viewRestored) {
      userMoved.v = false;
      setView(...VIEW, 1, false);
    }
    return { ok: true, draft: res.draft || null };
  }

  function closeMoreMenu({ focusButton = false } = {}) {
    const menu = $('#more-menu');
    if (menu && !menu.hidden) {
      menu.hidden = true;
      $('#btn-more')?.setAttribute('aria-expanded', 'false');
      if (focusButton) $('#btn-more')?.focus?.();
    }
  }

  $('#btn-more').addEventListener('click', () => {
    const menu = $('#more-menu');
    menu.hidden = !menu.hidden;
    $('#btn-more').setAttribute('aria-expanded', String(!menu.hidden));
  });
  document.addEventListener('click', (e) => {
    const menu = $('#more-menu');
    if (!menu.hidden && !e.target.closest('.menu-wrap')) closeMoreMenu();
  });
  document.addEventListener('keydown', (e) => {
    const menu = $('#more-menu');
    if (e.key === 'Escape' && menu && !menu.hidden) {
      e.preventDefault();
      e.stopPropagation();
      closeMoreMenu({ focusButton: true });
    }
  }, true);
  $('#more-menu').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-more]');
    if (!b) return;
    closeMoreMenu();
    const kind = b.dataset.more;
    if (kind === 'new') {
      if (documentStore.getSnapshot().dirty) {
        const choice = await askUnsaved();
        if (choice === 'cancel') return;
        if (choice === 'save') saveDraftDownload();
      }
      documentStore.replaceModel(emptyModel('未命名搭建'), { label: '新建' });
      tray.reset([]);
      els.name.value = '未命名搭建';
      onDocumentReplaced?.(null);
      documentStore.markSaved();
      setSaveState?.('saved');
      afterCommitRefresh();
      notify('已新建搭建');
    } else if (kind.startsWith('sample-')) {
      const sampleMap = {
        'sample-60239': { data: model60239, name: '60239 警用巡逻车 (v3)' },
        'sample-lantern': { data: modelLantern, name: '粉紫灯笼 (v10)' },
        'sample-mecha': { data: modelMecha, name: '双足机甲' },
        'sample-cottage': { data: modelCottage, name: '林间小屋' },
        'sample-trex': { data: modelTrex, name: '霸王龙' },
        'sample-31062-bird': { data: model31062Bird, name: '31062 机器小鸟' },
        // ── 过程稿与历史版本（能画但未通过 validate，标签里写明，避免被当成验收件）──
        'sample-60239-stage1': { data: model60239Stage1, name: '60239 过程稿·阶段1（底盘，15 件）' },
        'sample-60239-stage2': { data: model60239Stage2, name: '60239 过程稿·阶段2（48 件）' },
        'sample-60239-bumper': { data: model60239Bumper, name: '60239 子组件·前保险杠' },
        'sample-lantern-v9': { data: modelLanternV9, name: '粉紫灯笼 (v9)' },
        'sample-lantern-symmetric': { data: modelLanternSym, name: '粉紫灯笼（对称版）' },
        'sample-mecha-reconstructed': { data: modelMechaReconstructed, name: '双足机甲（旧重建版）' },
        'sample-demo-ext-part': { data: modelDemoExtPart, name: '零件示意（扩展件 3 件）' },
      };
      const chosen = sampleMap[kind];
      if (chosen) {
        if (documentStore.getSnapshot().dirty) {
          const choice = await askUnsaved();
          if (choice === 'cancel') return;
          if (choice === 'save') saveDraftDownload();
        }
        const res = documentStore.replaceModel(JSON.parse(JSON.stringify(chosen.data)), { label: '示例' });
        if (!res || res.ok === false) {
          notify(messageOf(ERROR_CODES.importInvalid, { reason: cleanImportErrorMessage(res?.error || '示例模型无法载入') }), true);
          return;
        }
        tray.reset([]);
        setInstanceSeq(maxInstanceSeq(documentStore.modelSnapshot()));
        els.name.value = documentStore.getSnapshot().name;
        onDocumentReplaced?.(null);
        documentStore.markSaved();
        setSaveState?.('saved');
        afterCommitRefresh();
        userMoved.v = false;
        setView(...VIEW, 1, false);
        notify(`已打开示例：${chosen.name}`);
      }
    } else if (kind === 'export-json') {
      const name = (documentStore.getSnapshot().name || 'model').replace(/[\\/:*?"<>|]/g, '_');
      download(`${name}.brick.json`, documentStore.serialize({ as: 'model' }));
    } else if (kind === 'export-ldraw') {
      const m = documentStore.modelSnapshot();
      const name = (documentStore.getSnapshot().name || 'model').replace(/[\\/:*?"<>|]/g, '_');
      download(`${name}${ldrawExt(m)}`, toLDraw(m, cat), 'text/plain');
    } else if (kind === 'help') {
      helpModal.open({ restoreTo: $('#btn-more') });
    }
  });

  const helpDialog = $('#help-dialog');
  const helpModal = createModalController(helpDialog, {
    initialFocusSelector: '[data-help="close"]',
  });
  helpDialog.addEventListener('click', (e) => {
    if (e.target.closest('[data-help="close"]')) helpModal.close('button');
  });
  $('#btn-help').addEventListener('click', (e) => {
    helpModal.open({ restoreTo: e.currentTarget });
  });

  const confirmDialog = $('#confirm-dialog');
  let pendingConfirmResolve = null;
  const confirmModal = createModalController(confirmDialog, {
    initialFocusSelector: '[data-confirm="cancel"]',
    onClose: () => {
      if (pendingConfirmResolve) {
        const resolve = pendingConfirmResolve;
        pendingConfirmResolve = null;
        resolve('cancel');
      }
    },
  });
  confirmDialog.addEventListener('click', (e) => {
    const b = e.target.closest('[data-confirm]');
    if (!b || !pendingConfirmResolve) return;
    const resolve = pendingConfirmResolve;
    pendingConfirmResolve = null;
    const choice = b.dataset.confirm || 'cancel';
    confirmModal.close('choice');
    resolve(choice);
  });

  function askUnsaved() {
    if (pendingConfirmResolve) {
      const prev = pendingConfirmResolve;
      pendingConfirmResolve = null;
      prev('cancel');
    }
    return new Promise((resolve) => {
      pendingConfirmResolve = resolve;
      confirmModal.open();
    });
  }

  return {
    download,
    saveDraftDownload,
    toast,
    readFile,
    openUserFile,
    openFileText,
    askUnsaved,
  };
}
