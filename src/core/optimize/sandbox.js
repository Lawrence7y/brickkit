/**
 * @fileoverview 候选隔离工作区（S07 / FR-04）。
 *
 * 试算期间**绝不**碰正式会话：候选模型、清单、照片都落在独立目录，评审用的 diff/validate
 * 也只在这个目录里读写。这样「试算失败/退步」天然零副作用——不需要回滚，因为从没写进去。
 *
 * 三条硬约束（都可以用测试证明）：
 *   1. 正式 `store.writeModel` 不参与试算：本模块根本不接收 store。
 *   2. 候选目录必须在会话目录**之外**（`work/<session>/candidates/<id>/`），
 *      不允许在 `photos/`、`runs/`、`exports/` 里创建任何试算文件。
 *   3. 正式 run 记录（`runs/`）不被试算污染：候选有自己的一套 `runs/` 与 `loop/`。
 *
 * 目录布局（`<candidatesRoot>/<candidateId>/`）：
 *   model.brick.json      候选模型
 *   loop/photos.json      与正式完全同内容的照片清单（保证 manifestDigest 一致）
 *   photos/<file…>        照片副本（同字节；这样 diff 打分输入与正式一致）
 *   runs/                 候选自己的 run 记录
 *   out/                  diff 报告输出
 */

import fs from 'node:fs';
import path from 'node:path';
import { sha256Bytes } from '../session-store.js';

export const CANDIDATE_WORKSPACE_SCHEMA = 'brickkit-candidate-workspace/1';

/** 会话目录内**禁止**被候选写到的位置（相对会话目录）。 */
const FORBIDDEN_PREFIXES = Object.freeze(['photos', 'runs', 'exports', 'loop', 'corrections.ndjson', 'corrections.resolution.ndjson', 'state.json', 'status.json']);

function assertOutsideSession(sessionDir, candidateRoot) {
  const rel = path.relative(path.resolve(sessionDir), path.resolve(candidateRoot));
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    const first = rel.split(path.sep)[0];
    if (FORBIDDEN_PREFIXES.includes(first)) {
      throw new Error(`候选目录不得落在正式会话的 ${first}/ 下（会让试算污染正式证据）：${candidateRoot}`);
    }
  }
}

/**
 * 建一个候选隔离工作区。
 *
 * @param {object} opts
 * @param {string} opts.sessionDir 正式会话目录（只用来做「不许写进去」的校验，本模块不写它）
 * @param {string} opts.candidatesRoot 候选根目录（通常是 `<sessionDir>/candidates`）
 * @param {string} opts.candidateId 候选 id（会做文件名安全校验）
 * @param {object} opts.model 候选模型对象
 * @param {object} opts.manifest 照片清单对象（原样写入，保证 manifestDigest 不变）
 * @param {string} opts.photosDir 正式照片目录（复制源）
 * @returns {{dir:string, modelFile:string, manifestFile:string, photosDir:string, runsDir:string,
 *   outDir:string, candidateId:string, modelSha:string, writeModel:Function, readModel:Function,
 *   cleanup:Function, removeModel:Function, schema:string}}
 */
export function createCandidateWorkspace({ sessionDir, candidatesRoot, candidateId, model, manifest, photosDir }) {
  if (typeof candidateId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(candidateId)) {
    throw new Error(`候选 id 只允许字母数字与 . _ -：${JSON.stringify(candidateId)}`);
  }
  if (!sessionDir || !candidatesRoot) throw new Error('createCandidateWorkspace 需要 sessionDir 与 candidatesRoot');
  assertOutsideSession(sessionDir, candidatesRoot);
  const dir = path.join(path.resolve(candidatesRoot), candidateId);
  const modelFile = path.join(dir, 'model.brick.json');
  const manifestFile = path.join(dir, 'loop', 'photos.json');
  const candPhotosDir = path.join(dir, 'photos');
  const runsDir = path.join(dir, 'runs');
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(candPhotosDir, { recursive: true });

  const writeModel = (m) => {
    const text = `${JSON.stringify(m, null, 2)}\n`;
    fs.writeFileSync(modelFile, text, 'utf8');
    return text;
  };
  writeModel(model);
  if (manifest) fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // 照片按字节复制：diff 的输入必须与正式评分的照片**同一批字节**，
  // 否则「改后更好」可能只是换了输入（PRD FR-02 的内容绑定要求）。
  const wanted = new Set(
    (Array.isArray(manifest?.photos) ? manifest.photos : [])
      .map((p) => p?.file)
      .filter((f) => typeof f === 'string' && f),
  );
  const copied = [];
  for (const file of wanted) {
    const src = path.join(photosDir, file);
    const dst = path.join(candPhotosDir, file);
    try {
      fs.copyFileSync(src, dst);
      copied.push(file);
    } catch {
      // 缺文件不在这里抛：评估阶段会以「证据缺失」拒绝候选（inconclusive > 静默跳过）。
    }
  }

  const modelSha = sha256Bytes(Buffer.from(`${JSON.stringify(model, null, 2)}\n`, 'utf8'));
  return {
    schema: CANDIDATE_WORKSPACE_SCHEMA,
    candidateId,
    dir,
    modelFile,
    manifestFile,
    photosDir: candPhotosDir,
    runsDir,
    outDir,
    copiedPhotos: copied,
    modelSha,
    writeModel,
    readModel: () => JSON.parse(fs.readFileSync(modelFile, 'utf8')),
    removeModel: () => { try { fs.rmSync(modelFile); } catch { /* 不存在即无需删 */ } },
    cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不掩埋主结论 */ } },
  };
}

/** 候选工作区里所有会参与评审的输入摘要（写进回执，便于事后复算）。 */
export function candidateWorkspaceDigest(ws) {
  const rows = [];
  for (const file of ['model.brick.json', 'loop/photos.json']) {
    const abs = path.join(ws.dir, file);
    try { rows.push(`${file}:${sha256Bytes(fs.readFileSync(abs))}`); } catch { rows.push(`${file}:missing`); }
  }
  for (const file of fs.readdirSync(ws.photosDir).sort()) {
    rows.push(`photos/${file}:${sha256Bytes(fs.readFileSync(path.join(ws.photosDir, file)))}`);
  }
  return sha256Bytes(Buffer.from(rows.join('\n'), 'utf8'));
}
