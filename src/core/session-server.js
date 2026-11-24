// 照片会话 HTTP 服务（W2）：createSessionServer() 只做「建对象」，不 listen、不解析 argv、
// 不读 process.exit。CLI 入口在 tools/session-serve.mjs；测试直接 listen(0) 取随机端口。
//
// 边界（详见 docs/photo-session-api.md）：
//   · 只绑定回环地址由调用方负责；本模块额外校验 Host/Origin，挡掉 DNS rebinding 与跨站写。
//   · 不执行任意命令：任务只能命中调用方注入的 executors；没有注册的 kind 入队即被拒绝。
//   · 产物下载绑定创建时的模型/照片版本；不一致返回 409，除非显式 allowStale=1。
//   · /api/info、SSE 的 update/hello、GET /api/snapshot 使用**同一个 snapshot 形态**。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import {
  SessionError,
  MAX_UPLOAD_BYTES,
  assertExpectVersions,
  createSessionStore,
  resolveInside,
  sanitizePhotoName,
  sha256Bytes,
  writeFileAtomic,
} from './session-store.js';
import { createTaskManager, ACTIVE_TASK_STATUSES } from './session-tasks.js';
import { applyCorrectionDowngrade } from './correction-effectiveness.js';
import {
  loadExternalPhotoMask,
  EXTERNAL_MASK_SCHEMA,
  ExternalPhotoMaskError,
} from './external-photo-mask.js';

export const DEFAULT_POLL_MS = 1000;
export const MAX_JSON_BODY = 256 * 1024;
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', '::1', 'localhost', '0:0:0:0:0:0:0:1']);
// 允许覆盖页面文件，但只接受仓库 dist/ 下的 .html 白名单文件名。
const VIEWER_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.html$/;

export function isLoopbackHost(host) {
  if (typeof host !== 'string' || !host) return false;
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return LOOPBACK_HOSTNAMES.has(h);
}

/** CLI 用：拒绝 0.0.0.0 / 局域网地址，只允许回环。 */
export function assertLoopbackHost(host) {
  if (!isLoopbackHost(host)) {
    throw new SessionError('non-loopback-host', `只允许监听回环地址（127.0.0.1 / ::1 / localhost），收到：${host}`);
  }
  return host;
}

/**
 * 页面路径：默认 <root>/dist/viewer.html；自定义只允许 dist/ 下的 .html 文件名。
 * 先做白名单文件名校验，再做「解析后仍在 root/dist 内」的显式边界断言，两道都过才读盘。
 */
function resolveViewerFile(rootDir, viewerFile) {
  const distDir = path.resolve(rootDir, 'dist');
  if (!distDir.startsWith(rootDir + path.sep)) {
    throw new SessionError('invalid-root', 'root 解析异常');
  }
  if (viewerFile === undefined || viewerFile === null) {
    const def = path.resolve(distDir, 'viewer.html');
    if (!def.startsWith(distDir + path.sep)) throw new SessionError('invalid-viewer-file', '页面路径越界');
    return def;
  }
  const raw = String(viewerFile).split('\\').join('/');
  const name = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  if (!VIEWER_FILE_RE.test(name)) {
    throw new SessionError('invalid-viewer-file', 'viewerFile 只允许 dist/ 下的 .html 文件名');
  }
  const abs = path.resolve(distDir, name);
  if (!abs.startsWith(distDir + path.sep)) {
    throw new SessionError('invalid-viewer-file', 'viewerFile 越出 dist/');
  }
  if (!fs.existsSync(abs)) {
    throw new SessionError('invalid-viewer-file', `viewerFile 不存在：${name}`, { status: 404 });
  }
  return abs;
}

function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on('data', (c) => {
      if (done) return;
      n += c.length;
      if (n > limit) {
        fail(new SessionError('payload-too-large', `请求体超过 ${limit} 字节`, { status: 413 }));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('aborted', () => fail(new SessionError('request-aborted', '请求被中断', { status: 400 })));
    req.on('error', (err) => fail(err));
  });
}

/** 请求体必须是 JSON 对象（`null` / 数组 / 原始值都不行）。
 *  审查 B12 实测：`JSON.parse('null')` 原样传给 enqueue/addCorrection 会抛 TypeError → 500。 */
function parseJsonBody(buf, what = '请求体') {
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new SessionError('bad-json', `${what}不是 JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SessionError('bad-json', `${what}必须是 JSON 对象`);
  }
  return parsed;
}

/**
 * 创建会话服务。
 * @param {object} opts
 * @param {string} opts.root 仓库根（绝对路径）
 * @param {string} opts.sessionId
 * @param {Record<string, (ctx:object)=>Promise<object>|object>} [opts.executors] 注入任务执行器
 * @param {string} [opts.viewerFile] 覆盖页面文件名（只允许 dist/*.html）
 * @param {number} [opts.pollIntervalMs] 文件轮询间隔，默认 1000；0 表示不轮询（测试可手动 refresh）
 * @param {boolean} [opts.allowTaskRun] 是否开放 POST /api/tasks/:id/run（默认 true；只执行已注入执行器）
 * @param {() => string} [opts.now]
 * @param {Console} [opts.log]
 */
export function createSessionServer({
  root,
  sessionId,
  executors = {},
  viewerFile,
  pollIntervalMs = DEFAULT_POLL_MS,
  allowTaskRun = true,
  now = () => new Date().toISOString(),
  log = console,
} = {}) {
  const store = createSessionStore({ root, sessionId, now, log });
  const tasks = createTaskManager({ store, executors, now, log });
  let viewer;
  try {
    viewer = resolveViewerFile(store.paths.root, viewerFile);
  } catch (err) {
    // 页面路径非法时立即释放会话写锁：否则同进程再建 server / 下一进程会被 session-locked 挡住。
    try { tasks.close(); } catch { /* ignore */ }
    throw err;
  }

  /** 与 SSE / GET /api/info / GET /api/snapshot 完全同形的快照。 */
  function snapshot(reason = null) {
    // 纠正的 queued/running 由任务决定：必须把任务列表传进 store，否则 info 与 /api/corrections
    // 的 summary 会互相矛盾（审查 B9）。
    const base = store.snapshot({ correctionTasks: tasks.listTasks() });
    const masksDir = path.join(store.paths.sessionDir, 'masks');
    const indexFile = path.join(masksDir, 'index.json');
    let maskMap = {};
    try {
      if (fs.existsSync(indexFile)) {
        const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
        if (parsed?.masks && typeof parsed.masks === 'object') maskMap = parsed.masks;
      }
    } catch { /* ignore */ }

    let photoMetaByFile = new Map();
    for (const mf of [
      path.join(store.paths.sessionDir, 'loop', 'photos.json'),
      path.join(store.paths.sessionDir, 'photos.json'),
    ]) {
      try {
        if (fs.existsSync(mf)) {
          const pset = JSON.parse(fs.readFileSync(mf, 'utf8'));
          if (Array.isArray(pset?.photos)) {
            for (const item of pset.photos) {
              if (item && typeof item.file === 'string' && !photoMetaByFile.has(item.file)) {
                photoMetaByFile.set(item.file, item);
              }
            }
          }
        }
      } catch { /* ignore */ }
    }

    const maskFiles = Object.values(maskMap);
    const photosWithMasks = (base.photos || []).map((p) => {
      const m = maskMap[p.file];
      const meta = photoMetaByFile.get(p.file) || photoMetaByFile.get(p.name) || null;
      return {
        ...p,
        ...(meta ? {
          id: meta.id || p.id,
          kind: meta.kind ?? p.kind,
          azimuth: meta.azimuth ?? p.azimuth,
          elevation: meta.elevation ?? p.elevation,
          roll: meta.roll ?? p.roll,
          subject: meta.subject ?? p.subject,
        } : {}),
        ...(m ? {
          mask: m,
          maskReviewed: m.reviewed === true,
          maskFile: m.maskFile,
          maskSha256: m.sha256,
        } : {}),
      };
    });

    return {
      ...base,
      photos: photosWithMasks,
      maskFiles,
      taskSummary: tasks.summary(),
      tasks: tasks.snapshotForServer().tasks,
      artifacts: store.listArtifacts(),
      reason,
    };
  }

  function taskVersionTuple() {
    const v = store.getVersions();
    return { modelSha: v.model.sha, modelN: v.model.n, photoHash: v.photos.hash, photoVersion: v.photos.version };
  }

  // ---------------------------------------------------------------- SSE
  const clients = new Set();
  const timers = new Set();

  function broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      try { res.write(msg); } catch { clients.delete(res); }
    }
  }

  function broadcastSnapshot(reason) {
    if (!clients.size) return;
    let data;
    try {
      data = snapshot(reason);
    } catch (err) {
      log?.warn?.(`[session-serve] 快照失败：${err.message}`);
      return;
    }
    broadcast('update', data);
  }

  // 进程内写（harness 与 HTTP 同一进程）由 store 主动通知，跨进程写由轮询发现。
  const unsubscribe = store.onChange(({ reason }) => broadcastSnapshot(reason || 'store'));

  // 文件轮询：跨进程写模型/状态/照片/任务都靠它通知页面。timer 必须在 close() 清掉。
  let pollTimer = null;
  if (pollIntervalMs > 0) {
    let lastTaskSig = taskSignature();
    pollTimer = setInterval(() => {
      let changes = { model: false, photos: false, corrections: false };
      try {
        changes = store.refresh();
      } catch (err) {
        log?.warn?.(`[session-serve] 轮询失败：${err.message}`);
      }
      const taskSig = taskSignature();
      const tasksChanged = taskSig !== lastTaskSig;
      if (tasksChanged) lastTaskSig = taskSig;
      if (changes.model || changes.photos || changes.corrections || tasksChanged) {
        const reason = changes.model ? 'model' : changes.photos ? 'photos' : changes.corrections ? 'corrections' : 'tasks';
        broadcastSnapshot(reason);
      }
    }, pollIntervalMs);
    pollTimer.unref?.();
    timers.add(pollTimer);
  }

  function taskSignature() {
    try {
      const st = fs.statSync(tasks.tasksFile);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '0:0';
    }
  }

  // ---------------------------------------------------------------- 响应工具
  function json(res, code, obj, extraHeaders = {}) {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    });
    res.end(body);
  }

  function text(res, code, body, type = 'text/plain; charset=utf-8') {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(body);
  }

  function errorResponse(res, err) {
    const status = err instanceof SessionError && err.status ? err.status : 500;
    const code = err instanceof SessionError ? err.code : 'internal-error';
    if (status >= 500) log?.error?.(err);
    return json(res, status, {
      ok: false,
      error: String(err && err.message ? err.message : err),
      code,
      ...(err && err.details !== undefined ? { details: err.details } : {}),
    });
  }

  function checkHost(req) {
    const hostHeader = req.headers.host || '';
    const hostname = hostHeader.startsWith('[')
      ? hostHeader.slice(0, hostHeader.indexOf(']') + 1)
      : hostHeader.split(':')[0];
    if (hostHeader && !isLoopbackHost(hostname)) {
      throw new SessionError('bad-host', `只接受回环 Host，收到：${hostHeader}`, { status: 403 });
    }
    const origin = req.headers.origin;
    if (origin) {
      // `Origin: null` 来自沙箱 iframe / file:// 页面；只允许只读请求，写请求一律拒绝。
      if (origin === 'null') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          throw new SessionError('bad-origin', 'Origin: null 只允许只读请求', { status: 403 });
        }
      } else {
        let originHost = null;
        try {
          originHost = new URL(origin).hostname;
        } catch {
          // 非法 Origin 走下面的拒绝分支
        }
        if (!isLoopbackHost(originHost)) {
          throw new SessionError('bad-origin', `只接受回环 Origin，收到：${origin}`, { status: 403 });
        }
      }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const ctype = String(req.headers['content-type'] || '').toLowerCase();
      if (ctype && !ctype.startsWith('application/json')
        && !ctype.startsWith('application/octet-stream')
        && !ctype.startsWith('image/')
        && !ctype.startsWith('multipart/')) {
        // 允许无 content-type 的原始图片上传；拒绝 text/plain 等会绕过预检的简单请求。
        throw new SessionError('unsupported-content-type', `不接受的 Content-Type：${ctype}`, { status: 415 });
      }
    }
  }

  function requireMethod(req, ...allowed) {
    if (!allowed.includes(req.method)) {
      throw new SessionError('method-not-allowed', `${req.method} 不允许，期望 ${allowed.join('/')}`, { status: 405 });
    }
  }

  // ---------------------------------------------------------------- 路由
  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      return json(res, 400, { ok: false, error: '非法 URL', code: 'bad-url' });
    }
    const p = url.pathname;
    try {
      checkHost(req);

      if (p === '/' || p === '/index.html') {
        requireMethod(req, 'GET', 'HEAD');
        if (!fs.existsSync(viewer)) return text(res, 500, '缺少 dist/viewer.html，请先运行 node build.mjs');
        const html = fs.readFileSync(viewer);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': html.length });
        return res.end(req.method === 'HEAD' ? undefined : html);
      }

      if (p === '/api/info') {
        requireMethod(req, 'GET');
        return json(res, 200, snapshot(null));
      }

      if (p === '/api/snapshot') {
        requireMethod(req, 'GET');
        return json(res, 200, snapshot(null));
      }

      if (p === '/api/model') {
        requireMethod(req, 'GET');
        const m = store.readModel();
        if (m === null) return json(res, 404, { ok: false, error: '会话里还没有模型文件', code: 'no-model' });
        try {
          JSON.parse(m);
        } catch (err) {
          return json(res, 422, { ok: false, error: `模型文件不是合法 JSON：${err.message}`, code: 'model-unparseable' });
        }
        return text(res, 200, m, 'application/json; charset=utf-8');
      }

      if (p === '/api/status') {
        requireMethod(req, 'GET');
        const st = store.readStatus();
        const info = store.statusInfo();
        // 复核阻断 3：status.json 只在 photo-loop 阶段执行时重算，POST 一条纠正后它仍是
        // completed/formal=true，而 /api/info 的 corrections.openUnresolved 已经是 1。
        // 这里叠加派生的降级（纯函数、不改写文件），保证 API 与页面同义。
        const corrSummary = store.listCorrections({ tasks: tasks.listTasks() }).summary;
        const view = applyCorrectionDowngrade(st.raw, corrSummary);
        return json(res, 200, {
          ok: true,
          ...view,
          _meta: {
            present: st.present, parseOk: st.parseOk, stage: info.stage, modelStale: info.stale,
            correctionsDowngraded: view.derivedFromCorrections === true,
            corrections: { openUnresolved: corrSummary.openUnresolved, staleApplied: corrSummary.staleApplied },
          },
        });
      }

      if (p === '/api/corrections') {
        if (req.method === 'GET') {
          const sinceRaw = url.searchParams.get('since');
          const since = sinceRaw === null ? 0 : Number(sinceRaw);
          if (!Number.isInteger(since) || since < 0) {
            return json(res, 400, { ok: false, error: 'since 必须是非负整数', code: 'bad-since' });
          }
          const merged = store.listCorrections({ since, tasks: tasks.listTasks() });
          return json(res, 200, {
            ok: true,
            file: store.paths.correctionFileRelative,
            resolutionFile: store.paths.resolutionFileRelative,
            corrections: merged.corrections,
            summary: merged.summary,
          });
        }
        if (req.method === 'POST') {
          const body = parseJsonBody(await readRequestBody(req, MAX_JSON_BODY));
          assertExpectVersions(store.getVersions(), body.expect);
          const out = store.addCorrection(body);
          const merged = store.listCorrections({ tasks: tasks.listTasks() }).corrections
            .find((c) => c.correctionKey === out.row.correctionKey) || out.row;
          if (!out.duplicate) {
            broadcast('correction', { ok: true, correction: merged });
            broadcastSnapshot('corrections');
          }
          return json(res, out.duplicate ? 200 : 201, { ok: true, duplicate: out.duplicate, correction: merged });
        }
        requireMethod(req, 'GET', 'POST');
      }

      if (p === '/api/photos') {
        requireMethod(req, 'POST');
        const name = sanitizePhotoName(url.searchParams.get('name'));
        if (!name) {
          throw new SessionError('invalid-name', '需要 ?name=<图片文件名>，扩展名限 jpg/jpeg/png/webp', { status: 400 });
        }
        const body = await readRequestBody(req, MAX_UPLOAD_BYTES);
        const saved = store.savePhoto({ name, bytes: body });
        if (!saved.duplicate) {
          broadcastSnapshot('photos');
          broadcast('photo', { ok: true, file: saved.file, sha256: saved.sha256, duplicate: false });
        }
        return json(res, saved.duplicate ? 200 : 201, {
          ok: true,
          file: saved.file,
          bytes: saved.bytes,
          sha256: saved.sha256,
          duplicate: saved.duplicate,
          version: store.getVersions().photos,
          dir: store.paths.photosDirRelative,
        });
      }

      const maskRouteMatch = p.match(/^\/api\/photos\/([^/]+)\/mask$/);
      if (maskRouteMatch) {
        requireMethod(req, 'POST');
        let rawPhotoId;
        try {
          rawPhotoId = decodeURIComponent(maskRouteMatch[1]);
        } catch {
          return json(res, 400, { ok: false, error: '照片 ID 编码非法', code: 'bad-id' });
        }
        const body = parseJsonBody(await readRequestBody(req, MAX_UPLOAD_BYTES), '掩膜请求体');
        let photoInfo = store.readPhotoFile(rawPhotoId);
        if (!photoInfo && typeof body.photoFile === 'string') {
          photoInfo = store.readPhotoFile(body.photoFile);
        }
        if (!photoInfo) {
          const files = store.listPhotoFiles ? store.listPhotoFiles() : [];
          const hit = files.find((f) => f.file === rawPhotoId || path.parse(f.file).name === rawPhotoId);
          if (hit) photoInfo = store.readPhotoFile(hit.file);
        }
        if (!photoInfo) {
          return json(res, 404, { ok: false, error: '照片不存在', code: 'photo-not-found' });
        }

        let maskBuf;
        if (typeof body.pngDataUrl === 'string' && body.pngDataUrl.trim()) {
          const raw = body.pngDataUrl.trim();
          const base64Index = raw.indexOf('base64,');
          const b64 = base64Index >= 0 ? raw.slice(base64Index + 7) : raw;
          try {
            maskBuf = Buffer.from(b64, 'base64');
          } catch {
            return json(res, 400, { ok: false, error: 'pngDataUrl base64 解码失败', code: 'bad-mask-payload' });
          }
        } else if (typeof body.pngBase64 === 'string' && body.pngBase64.trim()) {
          try {
            maskBuf = Buffer.from(body.pngBase64.trim(), 'base64');
          } catch {
            return json(res, 400, { ok: false, error: 'pngBase64 解码失败', code: 'bad-mask-payload' });
          }
        } else {
          return json(res, 400, { ok: false, error: '缺少掩膜数据 (pngDataUrl 或 pngBase64)', code: 'bad-mask-payload' });
        }

        if (!maskBuf || maskBuf.length === 0) {
          return json(res, 400, { ok: false, error: '掩膜数据为空', code: 'empty-mask-data' });
        }

        const stem = path.parse(photoInfo.name).name;
        const maskFileName = `${stem}.mask.png`;
        const masksDir = path.join(store.paths.sessionDir, 'masks');
        fs.mkdirSync(masksDir, { recursive: true });
        const maskAbs = resolveInside(masksDir, maskFileName);
        const tmpMaskName = `.tmp.${stem}.${process.pid}.${Date.now().toString(36)}.${crypto.randomBytes(4).toString('hex')}.mask.png`;
        const tmpMaskAbs = resolveInside(masksDir, tmpMaskName);

        const photoBytes = fs.readFileSync(photoInfo.file);
        const photoSha256 = sha256Bytes(photoBytes);
        const maskSha256 = sha256Bytes(maskBuf);
        const method = typeof body.method === 'string' && body.method.trim() ? body.method.trim() : 'manual-brush';

        try {
          const fd = fs.openSync(tmpMaskAbs, 'wx');
          try {
            fs.writeFileSync(fd, maskBuf);
          } finally {
            fs.closeSync(fd);
          }
          await loadExternalPhotoMask(
            photoBytes,
            {
              file: tmpMaskName,
              sha256: maskSha256,
              photoSha256,
              method,
              reviewed: true,
            },
            masksDir
          );
        } catch (err) {
          const code = err instanceof ExternalPhotoMaskError ? err.code : 'invalid-mask';
          return json(res, 400, {
            ok: false,
            error: err.message || '掩膜校验未通过',
            code,
            details: err.detail || null,
          });
        } finally {
          try { fs.unlinkSync(tmpMaskAbs); } catch { /* ignore */ }
        }

        // 仅在校验通过后原子替换目标掩膜与索引，避免旧已审核掩膜被无效上传删除
        writeFileAtomic(maskAbs, maskBuf);

        const indexFile = path.join(masksDir, 'index.json');
        let maskIndex = { schemaVersion: EXTERNAL_MASK_SCHEMA, masks: {} };
        try {
          if (fs.existsSync(indexFile)) {
            const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
            if (parsed && typeof parsed.masks === 'object') maskIndex = parsed;
          }
        } catch { /* ignore */ }

        const maskRecord = {
          photoFile: photoInfo.name,
          file: maskFileName,
          maskFile: `masks/${maskFileName}`,
          sha256: maskSha256,
          photoSha256,
          bytes: maskBuf.length,
          method,
          reviewed: true,
          updatedAt: now(),
          subject: Array.isArray(body.subject) && body.subject.length === 4 && body.subject.every((v) => typeof v === 'number' && Number.isFinite(v)) ? body.subject : null,
        };
        maskIndex.masks[photoInfo.name] = maskRecord;
        maskIndex.updatedAt = now();
        writeFileAtomic(indexFile, `${JSON.stringify(maskIndex, null, 2)}\n`);

        // 同步至会话内部 photos.json 清单（如果存在）
        for (const mf of [
          path.join(store.paths.sessionDir, 'loop', 'photos.json'),
          path.join(store.paths.sessionDir, 'photos.json'),
        ]) {
          try {
            if (fs.existsSync(mf)) {
              const pset = JSON.parse(fs.readFileSync(mf, 'utf8'));
              if (Array.isArray(pset?.photos)) {
                let changed = false;
                for (const p of pset.photos) {
                  if (p.file === photoInfo.name || p.id === rawPhotoId) {
                    p.foregroundMask = {
                      file: `masks/${maskFileName}`,
                      sha256: maskSha256,
                      photoSha256,
                      method,
                      reviewed: true,
                    };
                    if (maskRecord.subject) p.subject = maskRecord.subject;
                    changed = true;
                  }
                }
                if (changed) {
                  writeFileAtomic(mf, `${JSON.stringify(pset, null, 2)}\n`);
                }
              }
            }
          } catch { /* ignore */ }
        }

        broadcast('photo-mask', {
          ok: true,
          photoFile: photoInfo.name,
          maskFile: `masks/${maskFileName}`,
          sha256: maskSha256,
          photoSha256,
          reviewed: true,
        });
        broadcastSnapshot('photo-mask');

        return json(res, 201, {
          ok: true,
          file: maskFileName,
          maskFile: `masks/${maskFileName}`,
          sha256: maskSha256,
          photoSha256,
          reviewed: true,
          method,
          mask: maskRecord,
        });
      }

      if (p.startsWith('/photos/')) {
        requireMethod(req, 'GET');
        let rawName;
        try {
          rawName = decodeURIComponent(p.slice('/photos/'.length));
        } catch {
          return json(res, 400, { ok: false, error: '文件名编码非法', code: 'bad-name' });
        }
        const found = store.readPhotoFile(rawName);
        if (!found) return json(res, 404, { ok: false, error: '照片不存在', code: 'photo-not-found' });
        const st = fs.statSync(found.file);
        const ext = path.extname(found.name).toLowerCase();
        const types = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
        res.writeHead(200, {
          'content-type': types[ext] || 'application/octet-stream',
          'cache-control': 'no-store',
          'content-length': st.size,
          'x-content-type-options': 'nosniff',
        });
        return fs.createReadStream(found.file).pipe(res);
      }

      if (p.startsWith('/masks/')) {
        requireMethod(req, 'GET');
        let rawName;
        try {
          rawName = decodeURIComponent(p.slice('/masks/'.length));
        } catch {
          return json(res, 400, { ok: false, error: '文件名编码非法', code: 'bad-name' });
        }
        const masksDir = path.join(store.paths.sessionDir, 'masks');
        let abs;
        try {
          abs = resolveInside(masksDir, rawName);
        } catch {
          return json(res, 400, { ok: false, error: '非法文件名', code: 'bad-name' });
        }
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          return json(res, 404, { ok: false, error: '掩膜不存在', code: 'mask-not-found' });
        }
        const st = fs.statSync(abs);
        res.writeHead(200, {
          'content-type': 'image/png',
          'cache-control': 'no-store',
          'content-length': st.size,
          'x-content-type-options': 'nosniff',
        });
        return fs.createReadStream(abs).pipe(res);
      }

      // 显式确认「该纠正的修改仍在当前模型」：唯一受控的 stale → superseded 入口。
      // 不接受任意 status，也不改写历史 applied（append-only）。
      if (p === '/api/corrections/confirm') {
        requireMethod(req, 'POST');
        const body = parseJsonBody(await readRequestBody(req, MAX_JSON_BODY));
        const key = typeof body.correctionKey === 'string' ? body.correctionKey : null;
        if (!key) throw new SessionError('bad-request', '需要 correctionKey');
        const out = store.confirmCorrectionStillEffective(key, {
          by: typeof body.by === 'string' ? body.by : 'confirm',
          note: typeof body.note === 'string' ? body.note : null,
        });
        broadcastSnapshot('corrections');
        return json(res, 200, { ok: true, duplicate: out.duplicate, resolution: out.row });
      }

      if (p === '/api/artifacts') {
        requireMethod(req, 'GET');
        return json(res, 200, { ok: true, artifacts: store.listArtifacts() });
      }

      if (p.startsWith('/api/artifacts/')) {
        requireMethod(req, 'GET');
        const rest = p.slice('/api/artifacts/'.length);
        const slash = rest.indexOf('/');
        const id = slash < 0 ? rest : rest.slice(0, slash);
        const tail = slash < 0 ? '' : rest.slice(slash + 1);
        let artifact = null;
        try {
          artifact = store.getArtifact(id);
        } catch {
          artifact = null;
        }
        if (!artifact) return json(res, 404, { ok: false, error: '产物不存在', code: 'artifact-not-found' });
        if (tail === 'file') {
          const allowStale = url.searchParams.get('allowStale') === '1';
          if (artifact.stale && !allowStale) {
            return json(res, 409, {
              ok: false,
              error: '产物对应的模型/照片版本已过期，拒绝作为当前结果下载（确需旧产物请加 allowStale=1）',
              code: 'artifact-stale',
              artifact: { id: artifact.id, modelVersion: artifact.modelVersion, photoVersion: artifact.photoVersion },
              current: artifact.current,
            });
          }
          // resolveInside：只接受会话目录内的相对路径，越界即抛 SessionError。
          const abs = resolveInside(store.paths.sessionDir, artifact.file);
          if (!fs.existsSync(abs)) return json(res, 410, { ok: false, error: '产物文件已被删除', code: 'artifact-missing' });
          const st = fs.statSync(abs);
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'cache-control': 'no-store',
            'content-length': st.size,
            'x-artifact-id': artifact.id,
            'x-artifact-sha256': artifact.sha256,
            'x-artifact-stale': artifact.stale ? '1' : '0',
          });
          return fs.createReadStream(abs).pipe(res);
        }
        if (tail) return json(res, 404, { ok: false, error: `未知产物路径 ${p}`, code: 'not-found' });
        return json(res, 200, { ok: true, artifact });
      }

      if (p === '/api/tasks') {
        if (req.method === 'GET') {
          const status = url.searchParams.get('status') || undefined;
          const kind = url.searchParams.get('kind') || undefined;
          return json(res, 200, {
            ok: true,
            summary: tasks.summary(),
            tasks: tasks.listTasks({ status, kind }),
            executors: tasks.executors,
            version: taskVersionTuple(),
          });
        }
        if (req.method === 'POST') {
          const body = parseJsonBody(await readRequestBody(req, MAX_JSON_BODY));
          const out = tasks.enqueue(body);
          if (!out.duplicate) broadcastSnapshot('tasks');
          return json(res, out.duplicate ? 200 : 201, { ok: true, duplicate: out.duplicate, task: out.task });
        }
        requireMethod(req, 'GET', 'POST');
      }

      if (p.startsWith('/api/tasks/')) {
        const rest = p.slice('/api/tasks/'.length);
        const slash = rest.indexOf('/');
        const id = slash < 0 ? rest : rest.slice(0, slash);
        const tail = slash < 0 ? '' : rest.slice(slash + 1);
        if (!tail) {
          requireMethod(req, 'GET');
          const task = tasks.getTask(id);
          if (!task) return json(res, 404, { ok: false, error: '任务不存在', code: 'task-not-found' });
          return json(res, 200, { ok: true, task });
        }
        if (tail === 'cancel') {
          requireMethod(req, 'POST');
          const task = tasks.cancelTask(id);
          broadcastSnapshot('tasks');
          return json(res, 200, { ok: true, task });
        }
        if (tail === 'run') {
          requireMethod(req, 'POST');
          if (!allowTaskRun) return json(res, 403, { ok: false, error: '本服务未开放任务执行', code: 'task-run-disabled' });
          // 只执行已注册执行器；执行器由调用方注入，绝不从请求体取命令。
          const task = await tasks.runTask(id);
          broadcastSnapshot('tasks');
          return json(res, 200, { ok: true, task });
        }
        return json(res, 404, { ok: false, error: `未知任务路径 ${p}`, code: 'not-found' });
      }

      if (p === '/api/events') {
        requireMethod(req, 'GET');
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.write('retry: 1500\n\n');
        let hello;
        try {
          hello = snapshot(null);
        } catch {
          return res.end();
        }
        res.write(`event: hello\ndata: ${JSON.stringify(hello)}\n\n`);
        clients.add(res);
        const ping = setInterval(() => {
          try { res.write(': ping\n\n'); } catch { /* close 时会清理 */ }
        }, 15000);
        ping.unref?.();
        timers.add(ping);
        req.on('close', () => {
          clearInterval(ping);
          timers.delete(ping);
          clients.delete(res);
        });
        return;
      }

      return json(res, 404, { ok: false, error: `未知路径 ${p}`, code: 'not-found' });
    } catch (err) {
      if (res.headersSent) {
        try { res.end(); } catch { /* ignore */ }
        return;
      }
      return errorResponse(res, err);
    }
  });

  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  let closed = false;

  /** 关闭服务：清 timer、断 SSE、关 server、释放会话写锁。返回 Promise，可重复调用。 */
  async function close() {
    if (closed) return;
    closed = true;
    unsubscribe();
    for (const t of timers) {
      clearInterval(t);
      clearTimeout(t);
    }
    timers.clear();
    for (const res of clients) {
      try { res.end(); } catch { /* ignore */ }
    }
    clients.clear();
    if (typeof server.closeAllConnections === 'function') {
      try { server.closeAllConnections(); } catch { /* ignore */ }
    }
    for (const s of sockets) {
      try { s.destroy(); } catch { /* ignore */ }
    }
    sockets.clear();
    // 释放会话写锁：否则同进程再建 server 或 next 进程启动会被 session-locked 挡住。
    try { tasks.close(); } catch { /* ignore */ }
    await new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
  }

  return {
    server,
    store,
    tasks,
    snapshot,
    close,
    /** 测试用：立即刷新磁盘状态并广播。 */
    refresh() {
      const changes = store.refresh();
      broadcastSnapshot('refresh');
      return changes;
    },
    get activeTaskCount() {
      return tasks.listTasks().filter((t) => ACTIVE_TASK_STATUSES.has(t.status)).length;
    },
  };
}
