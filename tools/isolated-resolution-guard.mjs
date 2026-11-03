// Use only in isolated verification: NODE_OPTIONS=--import=./tools/isolated-resolution-guard.mjs
// A snapshot below another checkout must never silently resolve that checkout's node_modules.
import * as modules from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { threadId } from 'node:worker_threads';
if (typeof modules.registerHooks !== 'function') throw new Error('隔离模块验证需要支持 module.registerHooks 的 Node.js；本轮使用 22.22.2');
const root = fs.realpathSync(process.env.BRICKKIT_ISOLATED_ROOT || process.cwd());
const prefix = (root + path.sep).toLowerCase();
const rejected = []; let checked = 0;
modules.registerHooks({ resolve(specifier, context, nextResolve) {
  const result = nextResolve(specifier, context);
  if (result.url.startsWith('file:')) {
    const file = fs.realpathSync(fileURLToPath(result.url)); checked++;
    if (file.toLowerCase() !== root.toLowerCase() && !file.toLowerCase().startsWith(prefix)) {
      rejected.push({ specifier, file });
      const error = new Error(`隔离验证拒绝从快照外加载模块：${file}`);
      error.code = 'ERR_ISOLATED_RESOLUTION'; throw error;
    }
  }
  return result;
} });
if (process.env.BRICKKIT_RESOLUTION_LOG_DIR) process.on('exit', () => {
  const dir = process.env.BRICKKIT_RESOLUTION_LOG_DIR;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${process.pid}-${threadId}.json`), JSON.stringify({ root, checked, rejected }, null, 2));
});
