// test/e2e/helpers/cli.mjs
// Robust subprocess runner for BrickKit CLI tests using temp file stdio to prevent Windows pipe limits.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '../../..');
export const CLI_PATH = path.join(REPO_ROOT, 'cli/brickkit.mjs');

/**
 * Execute a brickkit CLI command in a safe subprocess with redirected stdio.
 *
 * @param {string} subcommand - Subcommand (e.g. 'validate', 'catalog', 'scaffold')
 * @param {string[]} [args=[]] - Additional command line arguments
 * @param {object} [options={}] - Additional spawnSync options
 * @returns {{ status: number, signal: string|null, stdout: string, stderr: string, json: any|null }}
 */
export function runBrickkit(subcommand, args = [], options = {}) {
  const fullArgs = [CLI_PATH, ...(subcommand ? [subcommand] : []), ...args];
  return runProcess(process.execPath, fullArgs, {
    cwd: REPO_ROOT,
    timeout: 60000,
    ...options,
  });
}

/**
 * Lower-level process runner redirecting stdout/stderr to temporary files.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {object} options
 */
export function runProcess(cmd, args, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-e2e-proc-'));
  const stdoutFile = path.join(dir, 'stdout.txt');
  const stderrFile = path.join(dir, 'stderr.txt');
  let stdoutFd;
  let stderrFd;

  try {
    stdoutFd = fs.openSync(stdoutFile, 'w');
    stderrFd = fs.openSync(stderrFile, 'w');

    const res = spawnSync(cmd, args, {
      cwd: options.cwd || REPO_ROOT,
      env: { ...process.env, ...(options.env || {}) },
      timeout: options.timeout || 60000,
      stdio: ['ignore', stdoutFd, stderrFd],
    });

    if (stdoutFd !== undefined) { fs.closeSync(stdoutFd); stdoutFd = undefined; }
    if (stderrFd !== undefined) { fs.closeSync(stderrFd); stderrFd = undefined; }

    const stdout = fs.existsSync(stdoutFile) ? fs.readFileSync(stdoutFile, 'utf8') : '';
    const stderr = fs.existsSync(stderrFile) ? fs.readFileSync(stderrFile, 'utf8') : '';

    let json = null;
    const trimmed = stdout.trim();
    if (trimmed) {
      // First try to parse the entire stdout as JSON
      try {
        json = JSON.parse(trimmed);
      } catch {
        // Second try: extract JSON from the last non-empty line
        const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            json = JSON.parse(lines[i]);
            break;
          } catch {}
        }
      }
    }

    return {
      status: res.status,
      signal: res.signal,
      stdout,
      stderr,
      json,
    };
  } finally {
    if (stdoutFd !== undefined) try { fs.closeSync(stdoutFd); } catch {}
    if (stderrFd !== undefined) try { fs.closeSync(stderrFd); } catch {}
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
  }
}

export const execBrickkit = (args = [], options = {}) => {
  const [subcommand, ...rest] = args;
  return runBrickkit(subcommand, rest, options);
};
