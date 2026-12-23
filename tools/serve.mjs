// 本地静态服务器：把 dist/viewer.html 挂到 http://127.0.0.1:<port>/
// file:// 双击也能用，但浏览器对 file:// 的 IndexedDB / 多标签行为不一致，
// 用 http 起一个更接近真实使用的环境。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = (process.env.PORT != null && process.env.PORT !== '') ? Number(process.env.PORT) : 8123;
const HOST = '127.0.0.1';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
};

function safeJoin(root, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch (err) {
    if (err instanceof URIError) return { error: 'bad-uri', status: 400 };
    throw err;
  }
  const rel = decoded.replace(/^\/+/, '');
  const full = path.resolve(root, rel);
  // 目录穿越防护：解析后必须仍在 root 内
  if (full === root || full.startsWith(root + path.sep)) return { file: full };
  return { error: 'forbidden', status: 403 };
}

const server = http.createServer((req, res) => {
  try {
    const rawUrl = req.url || '/';
    const qIdx = rawUrl.indexOf('?');
    let urlPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    if (urlPath === '/' || urlPath === '/index.html') urlPath = '/dist/viewer.html';
    // 兜底：旧缓存页面若仍请求 /favicon.ico，回 204；新页面已内联 data: SVG 图标
    if (urlPath === '/favicon.ico') { res.writeHead(204).end(); return; }
    // 纯静态托管没有照片会话服务：回 200 + {ok:false}，让 initSession 干净退出。
    // 若回 404，浏览器控制台会留下消不掉的 "Failed to load resource: 404"。
    if (urlPath === '/api/info' && req.method === 'GET') {
      const body = JSON.stringify({ ok: false, mode: 'static', reason: 'no-photo-session' });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
      }).end(body);
      return;
    }

    const resolved = safeJoin(ROOT, urlPath);
    if (resolved.error) {
      res.writeHead(resolved.status, { 'content-type': 'text/plain; charset=utf-8' }).end(
        resolved.status === 400 ? 'bad request' : 'forbidden',
      );
      return;
    }
    const file = resolved.file;

    fs.stat(file, (err, st) => {
      try {
        if (err || !st.isFile()) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end(`404 ${urlPath}`);
          return;
        }
        res.writeHead(200, {
          'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'content-length': st.size,
          'cache-control': 'no-store',
        });
        const stream = fs.createReadStream(file);
        stream.on('error', () => {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
          if (!res.writableEnded) res.end('internal error');
        });
        stream.pipe(res);
      } catch {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        if (!res.writableEnded) res.end('internal error');
      }
    });
  } catch {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    if (!res.writableEnded) res.end('internal error');
  }
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
  console.log(`BrickKit workbench: http://${HOST}:${actualPort}/`);
  console.log(`serving ${path.join(ROOT, 'dist', 'viewer.html')}`);
});
