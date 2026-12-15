/**
 * BrickKit Beta · 六面照片整理
 *
 * 这个脚本只做三件事：
 *   1. 让用户在本机为六个机位选择 JPG / PNG 原图（点击或拖入）；
 *   2. 逐张验真：先看真实文件头（改后缀的 WebP/GIF/HEIC 在这里被拦）、再解码读像素尺寸、
 *      算 SHA-256，并拦住重名（含处理中的并发重名）、同图复用、损坏文件；
 *   3. 六张都通过后，生成与 `cli/brickkit.mjs check-photos` 兼容的 brickbuild-photos 清单。
 *
 * 硬性约束（Beta 静态包）：
 *   - 不发任何网络请求，不读写本地路径，不写 localStorage / IndexedDB / cookie；
 *   - 只在用户选文件后读取该文件字节，算完指纹立即丢弃；
 *   - 预览用的 objectURL 在替换、删除、离开页面时全部释放；
 *   - 文件名等用户数据只经 textContent / setAttribute 写入 DOM，绝不拼进 innerHTML。
 */
(function () {
  'use strict';

  var FORMAT = 'brickbuild-photos';
  var MANIFEST_VERSION = '0.2';

  /** check-photos 建议的长边下限（低于它会报 resolution 警告）。 */
  var LONG_EDGE_RECOMMENDED = 3000;
  /** 低于这个长边基本不可能是原图（更像缩略图/截图），直接拒绝。 */
  var LONG_EDGE_MINIMUM = 320;
  /** 低于这个长边基本撑不住零件级比对，但仍然放行并大声提醒。 */
  var LONG_EDGE_WEAK = 1000;

  /** 文件头识别出的格式 → 给人看的名字。 */
  var FORMAT_LABELS = {
    jpeg: 'JPEG',
    png: 'PNG',
    gif: 'GIF',
    webp: 'WebP',
    bmp: 'BMP',
    heic: 'HEIC/HEIF',
    avif: 'AVIF',
    'iso-bmff': 'HEIF/MP4 容器',
    tiff: 'TIFF',
    truncated: '截断/空文件',
    unknown: '无法识别'
  };

  /**
   * 六个机位。az/el 与 docs/拍摄规范.md 的方位约定一致：
   * 0° = 正面，90° = 站在正面时的右手边，180° = 背面，270° = 左侧；elevation 90° = 正上方，−90° = 正下方。
   * 顶视的 kind 用 exterior（photoset schema 的 kind 枚举里没有 top），
   * check-photos 靠 elevation ≥ 70 或 kind === 'top' 认出顶视，这里 elevation 已经足够。
   */
  var SLOTS = [
    { key: 'front', id: 'ext_a000_e00', label: '正面', az: 0, el: 0, kind: 'exterior' },
    { key: 'right', id: 'ext_a090_e00', label: '右侧', az: 90, el: 0, kind: 'exterior' },
    { key: 'back', id: 'ext_a180_e00', label: '背面', az: 180, el: 0, kind: 'exterior' },
    { key: 'left', id: 'ext_a270_e00', label: '左侧', az: 270, el: 0, kind: 'exterior' },
    { key: 'top', id: 'ext_top_e90', label: '顶面', az: 0, el: 90, kind: 'exterior' },
    { key: 'bottom', id: 'ext_bottom', label: '底面', az: 0, el: -90, kind: 'bottom' }
  ];

  var CHIP_TEXT = {
    empty: '未选',
    checking: '检查中',
    ok: '已就绪',
    warn: '需留意',
    kept: '沿用原图',
    error: '未通过'
  };

  // ── 纯函数（不碰 DOM，便于用 Node 自查） ────────────────────────────────

  function trimText(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  /** 只保留最后一段文件名，去掉用户系统上的任何目录信息。 */
  function baseName(name) {
    var text = typeof name === 'string' ? name : '';
    var cut = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
    if (cut >= 0) text = text.slice(cut + 1);
    return text.trim();
  }

  function extensionOf(name) {
    var base = baseName(name);
    var dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1) return '';
    return base.slice(dot + 1).toLowerCase();
  }

  /** 扩展名优先，MIME 兜底：有些系统从相册取图时 type 是空的。 */
  function isAcceptedImageName(name, type) {
    var ext = extensionOf(name);
    if (ext === 'jpg' || ext === 'jpeg' || ext === 'png') return true;
    if (ext) return false;
    var mime = String(type || '').toLowerCase();
    return mime === 'image/jpeg' || mime === 'image/png';
  }

  function asciiAt(bytes, offset, length) {
    var text = '';
    for (var i = 0; i < length; i++) text += String.fromCharCode(bytes[offset + i]);
    return text;
  }

  /**
   * 按真实文件头判定格式：改后缀的 WebP/GIF/HEIC 在这里曝光。
   * 返回 'jpeg' | 'png' | 'gif' | 'webp' | 'bmp' | 'heic' | 'avif' | 'iso-bmff' | 'tiff' | 'truncated' | 'unknown'
   */
  function sniffImage(buffer) {
    if (!buffer || typeof buffer.byteLength !== 'number' || buffer.byteLength < 12) return 'truncated';
    var head = new Uint8Array(buffer, 0, Math.min(32, buffer.byteLength));
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
    if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
      && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a) return 'png';
    var magic6 = asciiAt(head, 0, 6);
    if (magic6 === 'GIF87a' || magic6 === 'GIF89a') return 'gif';
    if (asciiAt(head, 0, 4) === 'RIFF' && asciiAt(head, 8, 4) === 'WEBP') return 'webp';
    if (head[0] === 0x42 && head[1] === 0x4d) return 'bmp';
    if (asciiAt(head, 4, 4) === 'ftyp') {
      var brand = asciiAt(head, 8, 4).toLowerCase();
      if (brand === 'avif' || brand === 'avis') return 'avif';
      if (brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'hevx'
        || brand === 'heim' || brand === 'heis' || brand === 'mif1' || brand === 'msf1') return 'heic';
      return 'iso-bmff';
    }
    var first4 = asciiAt(head, 0, 4);
    if (first4 === 'II*\u0000' || first4 === 'MM\u0000*') return 'tiff';
    return 'unknown';
  }

  function formatRejectMessage(name, detected) {
    if (detected === 'truncated') {
      return '这个文件太小或已截断，读不到图片文件头。请重新导出原图。';
    }
    var ext = extensionOf(name);
    var label = FORMAT_LABELS[detected] || '无法识别的格式';
    return '文件「' + name + '」' + (ext ? '后缀写着 .' + ext : '没有可用扩展名')
      + '，但真实文件头是 ' + label + '，不是 JPG/PNG。改后缀骗不过校验：请导出真正的原图再选。';
  }

  /** 内容与后缀对不上时的提醒（不拦，但要说清楚）。 */
  function formatMismatchNote(name, detected) {
    var ext = extensionOf(name);
    if (!ext) return '';
    var declared = ext === 'png' ? 'png' : ((ext === 'jpg' || ext === 'jpeg') ? 'jpeg' : '');
    if (!declared || declared === detected) return '';
    return '文件内容其实是 ' + (FORMAT_LABELS[detected] || detected) + '，但后缀写成了 .' + ext
      + '；建议改成 .' + (detected === 'png' ? 'png' : 'jpg') + '，免得别的工具按后缀误判。';
  }

  function rejectTypeMessage(name) {
    var ext = extensionOf(name);
    return '这是 ' + (ext ? ext.toUpperCase() : '未知格式') + ' 文件，本页只收 JPG 和 PNG。'
      + '请在相册里导出或另存为 JPG 原图后再选。';
  }

  /** 尺寸判定：error 拦下，warn 放行但提示，ok 正常。 */
  function judgeSize(width, height) {
    var w = Number(width) || 0;
    var h = Number(height) || 0;
    var longEdge = Math.max(w, h);
    var shortEdge = Math.min(w, h);
    if (!(longEdge > 0) || !(shortEdge > 0)) {
      return { level: 'error', message: '读不到这张图的像素尺寸，文件可能已经损坏，请换一张。' };
    }
    if (longEdge < LONG_EDGE_MINIMUM) {
      return {
        level: 'error',
        message: '长边只有 ' + longEdge + ' px（' + w + '×' + h + '），这不像是照片原图（更像缩略图或截图）。'
          + '请从相册重新导出原图，长边至少 ' + LONG_EDGE_MINIMUM + ' px 才有意义。'
      };
    }
    if (longEdge < LONG_EDGE_WEAK) {
      return {
        level: 'warn',
        message: '长边只有 ' + longEdge + ' px（' + w + '×' + h + '），这个尺寸基本撑不住零件级比对，'
          + '后面很容易认错零件。请换原图（建议长边 ≥ ' + LONG_EDGE_RECOMMENDED + ' px）。'
      };
    }
    if (longEdge < LONG_EDGE_RECOMMENDED) {
      return {
        level: 'warn',
        message: '长边 ' + longEdge + ' px，低于建议的 ' + LONG_EDGE_RECOMMENDED + ' px：'
          + '细节会不够，后面的零件与颜色比对容易出错。能导出原图就不要用压缩图。'
      };
    }
    return { level: 'ok', message: '' };
  }

  /** 六个机位之间不允许重名，也不允许同一张图占两个角度。
   *  `pending` 是本页正在处理中的机位文件名（异步尚未落位）：同名也算冲突，
   *  否则快速连续选两张同名图时两边都还没 commit，重名检查会双双放行。 */
  function findDuplicate(slots, slotKey, name, digest, pending) {
    var wanted = String(name || '').toLowerCase();
    for (var i = 0; i < SLOTS.length; i++) {
      var slot = SLOTS[i];
      if (slot.key === slotKey) continue;
      var entry = slots && slots[slot.key];
      if (wanted && entry && String(entry.file || '').toLowerCase() === wanted) {
        return {
          code: 'same-name',
          message: '文件名「' + name + '」已经用在「' + slot.label + '」了。'
            + '清单里只写文件名，重名会指向同一张图，请改名或换一张。'
        };
      }
      if (wanted && pending && pending[slot.key] && String(pending[slot.key]).toLowerCase() === wanted) {
        return {
          code: 'same-name-pending',
          message: '「' + slot.label + '」正在处理同名文件「' + name + '」，两个机位不能共用同一个文件名。'
            + '请改名或换一张。'
        };
      }
      if (digest && entry && entry.sha256 && entry.sha256 === digest) {
        return {
          code: 'same-digest',
          message: '这张照片和「' + slot.label + '」是同一个文件（SHA-256 完全一致）。'
            + '六个机位必须是分别拍摄的不同角度，请不要再上传同一张。'
        };
      }
    }
    return null;
  }

  function readyCount(slots) {
    var count = 0;
    for (var i = 0; i < SLOTS.length; i++) {
      var entry = slots && slots[SLOTS[i].key];
      if (entry && (entry.level === 'ok' || entry.level === 'warn')) count += 1;
    }
    return count;
  }

  function warnCount(slots) {
    var count = 0;
    for (var i = 0; i < SLOTS.length; i++) {
      var entry = slots && slots[SLOTS[i].key];
      if (entry && entry.level === 'warn') count += 1;
    }
    return count;
  }

  /** 缺什么、哪里还拦着，用一句人话列出来。 */
  function blockingIssues(slots, capture) {
    var issues = [];
    var missing = [];
    for (var i = 0; i < SLOTS.length; i++) {
      if (!slots || !slots[SLOTS[i].key]) missing.push(SLOTS[i].label);
    }
    if (missing.length) issues.push('还缺 ' + missing.length + ' 个机位：' + missing.join('、'));
    if (!trimText(capture && capture.reference)) issues.push('「尺寸参照」不能为空');
    return issues;
  }

  /** 生成 brickbuild-photos 清单；字段口径与 cli photo-init 一致。 */
  function buildManifest(slots, capture, modelFile) {
    var photos = [];
    for (var i = 0; i < SLOTS.length; i++) {
      var slot = SLOTS[i];
      var entry = slots && slots[slot.key];
      if (!entry) continue;
      var photo = {
        id: slot.id,
        file: entry.file,
        kind: slot.kind,
        azimuth: slot.az,
        elevation: slot.el,
        width: entry.width,
        height: entry.height
      };
      if (entry.sha256) photo.sha256 = entry.sha256;
      photos.push(photo);
    }
    var cap = {
      device: trimText(capture && capture.device) || 'Unknown',
      background: trimText(capture && capture.background) || 'Unknown',
      reference: trimText(capture && capture.reference) || '8mm grid / LEGO baseplate'
    };
    var lighting = trimText(capture && capture.lighting);
    if (lighting) cap.lighting = lighting;
    var frontMarker = trimText(capture && capture.frontMarker);
    if (frontMarker) cap.frontMarker = frontMarker;
    cap.turntable = capture && typeof capture.turntable === 'boolean' ? capture.turntable : true;
    return {
      format: FORMAT,
      version: MANIFEST_VERSION,
      model: trimText(modelFile) || 'model.brick.json',
      capture: cap,
      photos: photos
    };
  }

  /** cottage.brick.json → cottage.photos.json；留空就用 model.photos.json。 */
  function manifestFileName(modelFile) {
    var base = baseName(trimText(modelFile)) || 'model.brick.json';
    var stem = base.replace(/\.brick\.json$/i, '').replace(/\.json$/i, '');
    if (!stem) stem = 'model';
    return stem + '.photos.json';
  }

  function slotByKey(key) {
    for (var i = 0; i < SLOTS.length; i++) if (SLOTS[i].key === key) return SLOTS[i];
    return null;
  }

  function formatBytes(bytes) {
    var n = Number(bytes);
    if (!(n >= 0)) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  // 供 Node 自查使用：`window.BKPhotos` 只暴露纯函数，不参与页面渲染。
  var api = {
    SLOTS: SLOTS,
    baseName: baseName,
    extensionOf: extensionOf,
    isAcceptedImageName: isAcceptedImageName,
    sniffImage: sniffImage,
    formatRejectMessage: formatRejectMessage,
    formatMismatchNote: formatMismatchNote,
    judgeSize: judgeSize,
    findDuplicate: findDuplicate,
    readyCount: readyCount,
    warnCount: warnCount,
    blockingIssues: blockingIssues,
    buildManifest: buildManifest,
    manifestFileName: manifestFileName
  };
  if (typeof window !== 'undefined') window.BKPhotos = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  // ── 页面接线 ────────────────────────────────────────────────────────────

  if (typeof document === 'undefined') return;

  var state = { slots: {}, pending: {} };
  var els = { slots: {} };
  var slotTokens = {};
  var busyCount = 0;
  var announceTimer = 0;
  var hashNoticeShown = false;

  SLOTS.forEach(function (slot) {
    state.slots[slot.key] = null;
    slotTokens[slot.key] = 0;
  });

  function byId(id) {
    return document.getElementById(id);
  }

  function nextToken(slotKey) {
    slotTokens[slotKey] = (slotTokens[slotKey] || 0) + 1;
    return slotTokens[slotKey];
  }

  function init() {
    var app = byId('bk-main');
    if (!app || app.getAttribute('data-page') !== 'photos') return;

    els.model = byId('capture-model');
    els.reference = byId('capture-reference');
    els.frontMarker = byId('capture-front-marker');
    els.device = byId('capture-device');
    els.background = byId('capture-background');
    els.lighting = byId('capture-lighting');
    els.turntable = byId('capture-turntable');
    els.download = byId('bk-download');
    els.copy = byId('bk-copy');
    els.reset = byId('bk-reset');
    els.progress = byId('bk-progress');
    els.progressFill = byId('bk-progress-fill');
    els.progressText = byId('bk-progress-text');
    els.progressNote = byId('bk-progress-note');
    els.announce = byId('bk-announce');
    els.manifestPre = byId('bk-manifest-pre');
    els.heroCount = byId('bk-hero-count');
    els.float = byId('bk-float');
    els.floatCount = byId('bk-float-count');
    els.floatFill = byId('bk-float-fill');

    SLOTS.forEach(function (slot) {
      var card = app.querySelector('[data-slot="' + slot.key + '"]');
      if (!card) return;
      els.slots[slot.key] = {
        card: card,
        chip: card.querySelector('[data-role="chip"]'),
        drop: card.querySelector('[data-role="drop"]'),
        pick: card.querySelector('[data-role="pick"]'),
        input: card.querySelector('[data-role="input"]'),
        fileBox: card.querySelector('[data-role="file"]'),
        thumb: card.querySelector('[data-role="thumb"]'),
        name: card.querySelector('[data-role="name"]'),
        dims: card.querySelector('[data-role="dims"]'),
        sha: card.querySelector('[data-role="sha"]'),
        replace: card.querySelector('[data-role="replace"]'),
        remove: card.querySelector('[data-role="remove"]'),
        status: card.querySelector('[data-role="status"]'),
        error: card.querySelector('[data-role="error"]')
      };
      wireSlot(slot, els.slots[slot.key]);
      renderSlot(slot.key);
    });

    ['model', 'reference', 'frontMarker', 'device', 'background', 'lighting'].forEach(function (key) {
      var input = els[key];
      if (!input) return;
      input.addEventListener('input', update);
      input.addEventListener('change', update);
    });
    if (els.turntable) els.turntable.addEventListener('change', update);

    if (els.download) els.download.addEventListener('click', onDownload);
    if (els.copy) els.copy.addEventListener('click', onCopy);
    if (els.reset) els.reset.addEventListener('click', onReset);

    var copyButtons = document.querySelectorAll('[data-copy]');
    for (var i = 0; i < copyButtons.length; i++) {
      (function (button) {
        button.addEventListener('click', function () {
          copyText(button.getAttribute('data-copy') || '', '命令');
        });
      })(copyButtons[i]);
    }

    document.addEventListener('dragover', function (event) {
      if (hasFilePayload(event)) event.preventDefault();
    });
    document.addEventListener('drop', function (event) {
      if (!hasFilePayload(event)) return;
      var target = event.target;
      if (target && typeof target.closest === 'function' && target.closest('[data-role="drop"]')) return;
      event.preventDefault();
      announce('请把图片拖到某个机位卡片里，才会写进对应的角度。');
    });

    window.addEventListener('pagehide', revokeAll);
    window.addEventListener('beforeunload', revokeAll);
    wireFloatProgress();

    update();
  }

  /** 滚进机位区后浮出「回到进度」胶囊，/进度区/回到顶部时收起。 */
  function wireFloatProgress() {
    var float = els.float;
    var slots = byId('bk-slots');
    var summary = byId('bk-summary');
    if (!float || !slots || !summary) return;
    var scheduled = false;

    function apply() {
      scheduled = false;
      var slotsRect = slots.getBoundingClientRect();
      var summaryRect = summary.getBoundingClientRect();
      // 只在「机位区还占屏幕、且进度区还没出现」时露出：机位区头部已滚出视口顶部，
      // 而整段机位还在屏幕里（手机上一屏只放得下一两张卡片时就靠它回到进度）。
      // 进度区一旦进屏就收起，避免盖住下载按钮，也不去打扰下面的说明与命令。
      var insideSlots = slotsRect.top < 0 && slotsRect.bottom > 0;
      var summaryVisible = summaryRect.top < window.innerHeight - 60 && summaryRect.bottom > 0;
      var show = insideSlots && !summaryVisible;
      float.setAttribute('data-show', show ? '1' : '0');
      float.setAttribute('aria-hidden', show ? 'false' : 'true');
      float.setAttribute('tabindex', show ? '0' : '-1');
    }

    function schedule() {
      if (scheduled) return;
      scheduled = true;
      if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(apply);
      else window.setTimeout(apply, 60);
    }

    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    apply();
  }

  function wireSlot(slot, dom) {
    if (dom.input) dom.input.setAttribute('aria-label', slot.label + '的原图文件');
    if (dom.pick && dom.input) {
      dom.pick.addEventListener('click', function () { dom.input.click(); });
    }
    if (dom.replace && dom.input) {
      dom.replace.addEventListener('click', function () { dom.input.click(); });
    }
    if (dom.input) {
      dom.input.addEventListener('change', function () {
        var files = dom.input.files;
        var file = files && files[0];
        // 清掉 value，才能再次选中同一个文件；已取的 File 引用仍然有效。
        dom.input.value = '';
        if (file) assignFile(slot.key, file);
      });
    }
    if (dom.remove) {
      dom.remove.addEventListener('click', function () { removeSlot(slot.key); });
    }
    if (!dom.drop) return;
    dom.drop.addEventListener('dragenter', function (event) {
      if (!hasFilePayload(event)) return;
      event.preventDefault();
      dom.drop.classList.add('is-over');
    });
    dom.drop.addEventListener('dragover', function (event) {
      if (!hasFilePayload(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      dom.drop.classList.add('is-over');
    });
    dom.drop.addEventListener('dragleave', function (event) {
      var next = event.relatedTarget;
      if (next && dom.drop.contains(next)) return;
      dom.drop.classList.remove('is-over');
    });
    dom.drop.addEventListener('drop', function (event) {
      event.preventDefault();
      event.stopPropagation();
      dom.drop.classList.remove('is-over');
      var files = event.dataTransfer && event.dataTransfer.files;
      if (!files || !files.length) {
        announce('没有读到拖入的文件，请改用「选择照片」。');
        return;
      }
      if (files.length > 1) announce('每个机位只收一张，这里用了第一张。');
      assignFile(slot.key, files[0]);
    });
  }

  function hasFilePayload(event) {
    var dt = event && event.dataTransfer;
    if (!dt) return false;
    var types = dt.types;
    if (!types) return true;
    for (var i = 0; i < types.length; i++) if (types[i] === 'Files') return true;
    return false;
  }

  // ── 单个机位的检查流程 ─────────────────────────────────────────────────

  function assignFile(slotKey, file) {
    var slot = slotByKey(slotKey);
    var dom = els.slots[slotKey];
    if (!slot || !dom) return Promise.resolve();

    var token = nextToken(slotKey);
    var stale = function () { return slotTokens[slotKey] !== token; };
    var previewUrl = '';

    clearError(slotKey);

    if (!file || typeof file.name !== 'string' || !baseName(file.name)) {
      failSlot(slotKey, '这个文件没有可用的文件名，无法写进清单。请换一个文件。');
      return Promise.resolve();
    }
    var name = baseName(file.name);
    if (file.size === 0) {
      failSlot(slotKey, '这个文件是空的（0 字节），多半是导出失败，请重新导出原图。');
      return Promise.resolve();
    }
    if (!isAcceptedImageName(name, file.type)) {
      failSlot(slotKey, rejectTypeMessage(name));
      return Promise.resolve();
    }

    // 同步占名：不等 decode/hash 就先占住文件名，快速连选同名图时第二个会立即被拦，
    // 不会因为两边都还在 await 里、都看到「对方还没 commit」而双双通过。
    var reservation = reserveName(slotKey, name);
    if (reservation) {
      failSlot(slotKey, reservation.message);
      return Promise.resolve();
    }

    setStage(slotKey, 'checking', '正在读取文件…');
    setBusy(1);

    return Promise.resolve()
      .then(function () { return readBytes(file); })
      .then(function (buffer) {
        if (stale()) return null;
        // 先看真实文件头：把 WebP/GIF/HEIC 改名成 .jpg 的在这里就被拦下，不进入解码
        var detected = sniffImage(buffer);
        if (detected !== 'jpeg' && detected !== 'png') {
          failSlot(slotKey, formatRejectMessage(name, detected));
          return null;
        }
        setStage(slotKey, 'checking', '正在解码图片…');
        previewUrl = URL.createObjectURL(file);
        return decodeImage(previewUrl).then(function (image) {
          return { buffer: buffer, image: image, detected: detected };
        }, function () {
          return { buffer: buffer, image: null, detected: detected };
        });
      })
      .then(function (result) {
        if (!result) return;
        if (stale()) return;
        var image = result.image;
        if (!image) {
          failSlot(slotKey, '这张图打不开：文件可能已经损坏，或者内容不是真正的图片。请换原图重选。');
          return;
        }

        var width = image.naturalWidth || image.width || 0;
        var height = image.naturalHeight || image.height || 0;
        var verdict = judgeSize(width, height);
        if (verdict.level === 'error') {
          failSlot(slotKey, verdict.message);
          return;
        }
        var mismatch = formatMismatchNote(name, result.detected);
        var level = verdict.level === 'ok' && mismatch ? 'warn' : verdict.level;
        var message = [verdict.message, mismatch].filter(Boolean).join(' ');

        var duplicate = findDuplicate(state.slots, slotKey, name, '', state.pending);
        if (duplicate) {
          failSlot(slotKey, duplicate.message);
          return;
        }

        return hashIfPossible(result.buffer, slotKey, stale).then(function (digest) {
          if (stale()) return;
          // 落位前再查一次：此时 state 是同步的，能拦住「同时在跑的另一格刚 commit」的情况
          var clash = findDuplicate(state.slots, slotKey, name, digest, state.pending);
          if (clash) {
            failSlot(slotKey, clash.message);
            return;
          }
          if (!digest) noteHashUnavailable();
          commit(slotKey, {
            file: name,
            width: width,
            height: height,
            bytes: file.size,
            sha256: digest,
            url: previewUrl,
            level: level,
            message: message
          });
          previewUrl = '';
        });
      })
      .catch(function (error) {
        if (stale()) return;
        failSlot(slotKey, '读不到这个文件：' + describeError(error) + '。请重新选择，或换一张图。');
      })
      .then(function () {
        releaseName(slotKey, name);
        if (previewUrl) {
          URL.revokeObjectURL(previewUrl);
          previewUrl = '';
        }
        setBusy(-1);
        update();
      });
  }

  /** 占住本机位本次要用的文件名；与其他机位的已选名/处理中名冲突时返回冲突。 */
  function reserveName(slotKey, name) {
    var conflict = findDuplicate(state.slots, slotKey, name, '', state.pending);
    if (conflict) return conflict;
    state.pending[slotKey] = name;
    return null;
  }

  function releaseName(slotKey, name) {
    if (state.pending[slotKey] && state.pending[slotKey] === name) delete state.pending[slotKey];
  }

  function commit(slotKey, entry) {
    var slot = slotByKey(slotKey);
    var previous = state.slots[slotKey];
    if (previous && previous.url) URL.revokeObjectURL(previous.url);
    state.slots[slotKey] = entry;
    clearError(slotKey);
    renderSlot(slotKey);
    announce('「' + slot.label + '」已就绪：' + entry.file + '。');
    focusRole(slotKey, 'replace');
  }

  function hashIfPossible(buffer, slotKey, stale) {
    if (!canHash()) return Promise.resolve('');
    setStage(slotKey, 'checking', '正在计算 SHA-256…');
    return sha256Hex(buffer).then(function (hex) {
      return stale() ? '' : hex;
    }, function () {
      return '';
    });
  }

  function canHash() {
    var cryptoBox = typeof window !== 'undefined' ? window.crypto : null;
    return !!(cryptoBox && cryptoBox.subtle && typeof cryptoBox.subtle.digest === 'function');
  }

  function sha256Hex(buffer) {
    return window.crypto.subtle.digest('SHA-256', buffer).then(function (digest) {
      var bytes = new Uint8Array(digest);
      var hex = '';
      for (var i = 0; i < bytes.length; i++) hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
      return hex;
    });
  }

  function noteHashUnavailable() {
    if (hashNoticeShown) return;
    hashNoticeShown = true;
    announce('当前环境不允许计算 SHA-256，清单会省略这一项（不影响后续检查）。');
  }

  function readBytes(file) {
    if (typeof file.arrayBuffer === 'function') return file.arrayBuffer();
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { reject(reader.error || new Error('读取失败')); };
      reader.readAsArrayBuffer(file);
    });
  }

  function decodeImage(url) {
    return new Promise(function (resolve, reject) {
      var image = new Image();
      image.decoding = 'async';
      image.onload = function () { resolve(image); };
      image.onerror = function () { reject(new Error('图片解码失败')); };
      image.src = url;
    });
  }

  function describeError(error) {
    if (error && typeof error.message === 'string' && error.message) return error.message;
    if (error && error.name) return String(error.name);
    return '未知错误';
  }

  // ── 渲染与状态 ─────────────────────────────────────────────────────────

  function setStage(slotKey, stage, note) {
    var dom = els.slots[slotKey];
    if (!dom) return;
    if (dom.card) dom.card.setAttribute('data-state', stage);
    if (dom.chip) {
      dom.chip.setAttribute('data-state', stage);
      dom.chip.textContent = CHIP_TEXT[stage] || '';
    }
    if (dom.status) dom.status.textContent = note || '';
  }

  function renderSlot(slotKey) {
    var dom = els.slots[slotKey];
    var slot = slotByKey(slotKey);
    if (!dom || !slot) return;
    var entry = state.slots[slotKey];
    if (!entry) {
      if (dom.fileBox) dom.fileBox.hidden = true;
      if (dom.drop) dom.drop.hidden = false;
      if (dom.thumb) {
        dom.thumb.removeAttribute('src');
        dom.thumb.alt = '';
      }
      if (dom.name) dom.name.textContent = '';
      if (dom.dims) dom.dims.textContent = '';
      if (dom.sha) dom.sha.textContent = '';
      setStage(slotKey, 'empty', '');
      return;
    }
    if (dom.fileBox) dom.fileBox.hidden = false;
    if (dom.drop) dom.drop.hidden = true;
    if (dom.thumb) {
      dom.thumb.src = entry.url;
      dom.thumb.alt = slot.label + '照片预览：' + entry.file;
    }
    if (dom.name) dom.name.textContent = entry.file;
    if (dom.dims) dom.dims.textContent = entry.width + ' × ' + entry.height + ' px · ' + formatBytes(entry.bytes);
    if (dom.sha) {
      dom.sha.textContent = entry.sha256
        ? 'SHA-256 ' + entry.sha256.slice(0, 16) + '…'
        : 'SHA-256 未计算（本机环境不支持）';
    }
    if (entry.level === 'warn') setStage(slotKey, 'warn', entry.message);
    else setStage(slotKey, 'ok', '已通过：长边 ' + Math.max(entry.width, entry.height) + ' px。');
  }

  function showError(slotKey, message) {
    var dom = els.slots[slotKey];
    if (!dom || !dom.error) return;
    // 先显形再写文案：role="alert" 对「可见时的文本变化」才会可靠播报
    dom.error.hidden = false;
    dom.error.textContent = message;
  }

  function clearError(slotKey) {
    var dom = els.slots[slotKey];
    if (!dom || !dom.error) return;
    dom.error.textContent = '';
    dom.error.hidden = true;
  }

  /** 没通过：已经有图就保留旧图并说明，没有图就标成未通过。 */
  function failSlot(slotKey, message) {
    var hasEntry = !!state.slots[slotKey];
    setStage(slotKey, hasEntry ? 'kept' : 'error', hasEntry
      ? '这次的选择没有通过检查，原来的照片保留。'
      : '这张没有通过检查。');
    showError(slotKey, message);
    // 失败后把焦点放回可重试的按钮：有旧图就让用户直接重新「替换」，没图就回到「选择照片」
    focusRole(slotKey, hasEntry ? 'replace' : 'pick');
  }

  function focusRole(slotKey, role) {
    var dom = els.slots[slotKey];
    if (!dom) return;
    var target = dom[role];
    if (!target || typeof target.focus !== 'function') return;
    try {
      target.focus({ preventScroll: true });
    } catch (error) {
      target.focus();
    }
  }

  function removeSlot(slotKey) {
    var slot = slotByKey(slotKey);
    if (!slot) return;
    nextToken(slotKey);
    delete state.pending[slotKey];
    var entry = state.slots[slotKey];
    if (entry && entry.url) URL.revokeObjectURL(entry.url);
    state.slots[slotKey] = null;
    clearError(slotKey);
    renderSlot(slotKey);
    update();
    announce('已删除「' + slot.label + '」的照片。');
    focusRole(slotKey, 'pick');
  }

  function setBusy(delta) {
    busyCount = Math.max(0, busyCount + delta);
    if (els.progress) els.progress.setAttribute('aria-busy', busyCount > 0 ? 'true' : 'false');
  }

  function readCapture() {
    return {
      device: valueOf(els.device),
      background: valueOf(els.background),
      reference: valueOf(els.reference),
      lighting: valueOf(els.lighting),
      frontMarker: valueOf(els.frontMarker),
      turntable: !!(els.turntable && els.turntable.checked)
    };
  }

  function valueOf(input) {
    return input && typeof input.value === 'string' ? input.value : '';
  }

  function update() {
    var capture = readCapture();
    var done = readyCount(state.slots);
    var total = SLOTS.length;

    if (els.progress) {
      els.progress.setAttribute('aria-valuenow', String(done));
      els.progress.setAttribute('aria-valuetext', '已完成 ' + done + ' / ' + total + ' 个机位');
    }
    if (els.progressFill) els.progressFill.style.width = Math.round((done / total) * 100) + '%';
    if (els.progressText) els.progressText.textContent = '已完成 ' + done + ' / ' + total;
    if (els.heroCount) els.heroCount.textContent = done + ' / ' + total;
    if (els.floatCount) els.floatCount.textContent = done + ' / ' + total;
    if (els.floatFill) els.floatFill.style.width = Math.round((done / total) * 100) + '%';

    var issues = blockingIssues(state.slots, capture);
    var warns = warnCount(state.slots);
    var note;
    if (busyCount > 0) note = '正在检查，请稍等…';
    else if (issues.length) note = issues.join(' · ');
    else note = '六面齐全，可以生成并下载清单';
    if (busyCount === 0 && !issues.length && warns) {
      note += '（其中 ' + warns + ' 张低于建议分辨率，仍可生成）';
    }
    if (els.progressNote) els.progressNote.textContent = note;
    // 按钮的可用性只管「六张备齐 + 没有正在检查的任务」；
    // 尺寸参照之类的软条件由点击时解释并直接展开对应表单（禁用的按钮点不了，等于死路）。
    if (els.download) els.download.disabled = busyCount > 0 || done < total;

    if (els.manifestPre) {
      var manifest = buildManifest(state.slots, capture, els.model ? els.model.value : '');
      els.manifestPre.textContent = JSON.stringify(manifest, null, 2) + '\n';
    }
  }

  function announce(message) {
    if (!els.announce || !message) return;
    var box = els.announce;
    if (box.textContent === message) {
      box.textContent = '';
      window.setTimeout(function () { box.textContent = message; }, 30);
    } else {
      box.textContent = message;
    }
    box.setAttribute('data-show', '1');
    window.clearTimeout(announceTimer);
    announceTimer = window.setTimeout(function () { box.setAttribute('data-show', '0'); }, 4200);
  }

  // ── 导出与复制 ─────────────────────────────────────────────────────────

  function onDownload() {
    var capture = readCapture();
    var issues = blockingIssues(state.slots, capture);
    if (issues.length) {
      // 尺寸参照被清空（表单已折叠）时，直接把用户送回可填的地方
      var needsCapture = issues.some(function (message) { return message.indexOf('尺寸参照') >= 0; });
      if (needsCapture) openCaptureFold();
      announce('还不能下载：' + issues.join('；'));
      return;
    }
    var manifest = buildManifest(state.slots, capture, els.model ? els.model.value : '');
    var fileName = manifestFileName(els.model ? els.model.value : '');
    downloadText(fileName, JSON.stringify(manifest, null, 2) + '\n');
    announce('已生成 ' + fileName + '（' + manifest.photos.length
      + ' 张）。请把它和原图放在同一个文件夹里。');
  }

  /** 展开「拍摄条件」折叠区并定位到尺寸参照。 */
  function openCaptureFold() {
    var fold = byId('bk-capture');
    if (fold && !fold.open) fold.open = true;
    var input = els.reference;
    if (!input || typeof input.focus !== 'function') return;
    try {
      input.focus();
    } catch (error) {
      /* 聚焦失败不影响主流程，用户仍可手动展开 */
    }
  }

  function downloadText(fileName, body) {
    var blob = new Blob([body], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    if (link.parentNode) link.parentNode.removeChild(link);
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
  }

  function onCopy() {
    var manifest = buildManifest(state.slots, readCapture(), els.model ? els.model.value : '');
    copyText(JSON.stringify(manifest, null, 2) + '\n', '清单');
  }

  function onReset() {
    var done = readyCount(state.slots);
    if (done && typeof window.confirm === 'function'
      && !window.confirm('清空已经选好的 ' + done + ' 张照片？')) return;
    SLOTS.forEach(function (slot) {
      nextToken(slot.key);
      delete state.pending[slot.key];
      var entry = state.slots[slot.key];
      if (entry && entry.url) URL.revokeObjectURL(entry.url);
      state.slots[slot.key] = null;
      clearError(slot.key);
      renderSlot(slot.key);
    });
    update();
    announce(done ? '已清空全部选择。' : '现在还没有选择任何照片。');
    focusRole('front', 'pick');
  }

  function copyText(text, label) {
    if (!text) return;
    var nav = window.navigator;
    if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
      nav.clipboard.writeText(text).then(function () {
        announce(label + '已复制到剪贴板。');
      }, fallbackCopy);
      return;
    }
    fallbackCopy();

    function fallbackCopy() {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', 'readonly');
      area.style.position = 'fixed';
      area.style.left = '-9999px';
      document.body.appendChild(area);
      var copied = false;
      try {
        area.select();
        copied = document.execCommand('copy');
      } catch (error) {
        copied = false;
      }
      if (area.parentNode) area.parentNode.removeChild(area);
      announce(copied ? label + '已复制到剪贴板。' : '浏览器不允许自动复制，请展开只读预览手动选中。');
    }
  }

  function revokeAll() {
    SLOTS.forEach(function (slot) {
      nextToken(slot.key);
      var entry = state.slots[slot.key];
      if (entry && entry.url) {
        URL.revokeObjectURL(entry.url);
        entry.url = '';
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
