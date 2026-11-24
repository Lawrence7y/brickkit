// test/e2e/helpers/fixtures.mjs
// Fixture generation and temporary directory management for E2E tests.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './cli.mjs';

const activeTempDirs = new Set();

/**
 * Create an isolated temporary directory tracked for cleanup.
 *
 * @param {string} [prefix='bk-e2e-']
 * @returns {string} Absolute path to temp directory
 */
export function makeTempDir(prefix = 'bk-e2e-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  activeTempDirs.add(dir);
  return dir;
}

/**
 * Remove a single tracked temp directory.
 *
 * @param {string} dir
 */
export function cleanupTempDir(dir) {
  if (!dir) return;
  activeTempDirs.delete(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {}
}

/**
 * Clean up all tracked temp directories.
 */
export function cleanupAllTempDirs() {
  for (const dir of activeTempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
  }
  activeTempDirs.clear();
}

/**
 * Create a minimal valid Lego model structure (.brick.json).
 *
 * @param {object} [opts={}]
 * @returns {object}
 */
export function createMinimalModel(opts = {}) {
  const name = opts.name || 'e2e-minimal-model';
  const parts = opts.parts || [
    { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
    { id: 'p2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
  ];
  return {
    meta: {
      name,
      author: 'e2e-harness',
      front: '+z',
      ...(opts.meta || {}),
    },
    parts,
    ...(opts.submodels ? { submodels: opts.submodels } : {}),
    ...(opts.steps ? { steps: opts.steps } : {}),
  };
}

/**
 * Write a model to a directory as JSON.
 *
 * @param {string} dir
 * @param {string} filename
 * @param {object} model
 * @returns {string} Absolute file path
 */
export function writeModel(dir, filename, model) {
  const filePath = path.join(dir, filename.endsWith('.json') ? filename : `${filename}.brick.json`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(model, null, 2) + '\n', 'utf8');
  return filePath;
}

/**
 * Create a minimal photos manifest object.
 *
 * @param {object} [opts={}]
 * @returns {object}
 */
export function createMinimalPhotos(opts = {}) {
  const photos = opts.photos || [
    { id: 'front', file: 'front.jpg', azimuth: 0, elevation: 0, kind: 'primary' },
    { id: 'right', file: 'right.jpg', azimuth: 90, elevation: 0, kind: 'primary' },
    { id: 'back', file: 'back.jpg', azimuth: 180, elevation: 0, kind: 'primary' },
    { id: 'left', file: 'left.jpg', azimuth: 270, elevation: 0, kind: 'primary' },
  ];
  return {
    meta: {
      model: opts.model || 'e2e-model',
      ...(opts.meta || {}),
    },
    photos,
  };
}

/**
 * Create a minimal BOM manifest object.
 *
 * @param {object} [opts={}]
 * @returns {object}
 */
export function createMinimalBom(opts = {}) {
  const parts = opts.parts || [
    { part: '3001', color: 4, qty: 2, name: 'Brick 2 x 4' },
  ];
  return {
    setId: opts.setId || 'e2e-set',
    totalParts: opts.totalParts || parts.reduce((sum, p) => sum + (p.qty || 1), 0),
    parts,
  };
}

/**
 * Copy a file from the repository into a target directory.
 *
 * @param {string} relSourcePath - Relative path from repository root
 * @param {string} targetDir - Destination directory
 * @param {string} [targetFilename] - Optional override filename
 * @returns {string} Absolute path to copied file
 */
export function copyFixture(relSourcePath, targetDir, targetFilename) {
  const src = path.resolve(REPO_ROOT, relSourcePath);
  if (!fs.existsSync(src)) {
    throw new Error(`Source fixture not found: ${src}`);
  }
  const destName = targetFilename || path.basename(relSourcePath);
  const dest = path.join(targetDir, destName);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return dest;
}
