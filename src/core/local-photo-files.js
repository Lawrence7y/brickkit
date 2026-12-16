/**
 * @fileoverview 局部实拍照片（detail / module / interior）磁盘文件与 SHA-256 字节完整性校验。
 *
 * 只核验原图文件是否在 --dir 内安全存在、是否发生目录/符号链接逃逸，以及声明的 sha256
 * 与磁盘实际字节是否一致；不解码图像，不做视觉匹配、全局打分或三维几何确认。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LOCAL_PHOTO_KINDS = Object.freeze(['detail', 'module', 'interior']);
const LOCAL_KIND_SET = new Set(LOCAL_PHOTO_KINDS);
const HEX64 = /^[0-9a-f]{64}$/i;

export const LOCAL_PHOTO_INTEGRITY_STATES = Object.freeze({
  NO_DIR: 'not-checked-no-dir',
  VERIFIED: 'verified',
  MISSING_DECLARED_HASH: 'missing-declared-hash',
  INVALID_DECLARED_HASH: 'invalid-declared-hash',
  HASH_MISMATCH: 'hash-mismatch',
  MISSING_FILE: 'missing-file',
  MISSING_FILE_FIELD: 'missing-file-field',
  PATH_ESCAPE: 'path-escape',
});

function isWithinDir(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  if (!rel || rel === '') return false;
  if (rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../') || rel.startsWith('..\\')) {
    return false;
  }
  if (path.isAbsolute(rel)) return false;
  return true;
}

function isSameOrWithinDir(rootDir, targetPath) {
  return targetPath === rootDir || isWithinDir(rootDir, targetPath);
}

function normalizeDeclaredSha(raw) {
  if (raw === undefined || raw === null) return { present: false, valid: false, value: null };
  if (typeof raw !== 'string') return { present: true, valid: false, value: String(raw) };
  const trimmed = raw.trim();
  if (!trimmed) return { present: false, valid: false, value: null };
  if (!HEX64.test(trimmed)) return { present: true, valid: false, value: trimmed };
  return { present: true, valid: true, value: trimmed.toLowerCase() };
}

function safeResolveRelativeFile(dirAbs, dirReal, declaredFile, label) {
  if (typeof declaredFile !== 'string' || !declaredFile.trim()) {
    return {
      ok: false,
      status: LOCAL_PHOTO_INTEGRITY_STATES.MISSING_FILE_FIELD,
      code: 'local-photo-missing-file',
      msg: `局部照片 ${label} 缺少有效的 file 相对路径`,
    };
  }
  const raw = declaredFile.trim();
  if (
    raw.includes('\0')
    || raw.startsWith('/')
    || raw.startsWith('\\')
    || /^[a-zA-Z]:/.test(raw)
    || path.isAbsolute(raw)
  ) {
    return {
      ok: false,
      status: LOCAL_PHOTO_INTEGRITY_STATES.PATH_ESCAPE,
      code: 'local-photo-path-escape',
      msg: `局部照片 ${label} 的路径 "${raw}" 必须是 --dir 内的相对路径，禁止绝对路径或逃逸`,
    };
  }

  const candidate = path.resolve(dirAbs, raw);
  if (!isWithinDir(dirAbs, candidate)) {
    return {
      ok: false,
      status: LOCAL_PHOTO_INTEGRITY_STATES.PATH_ESCAPE,
      code: 'local-photo-path-escape',
      msg: `局部照片 ${label} 的路径 "${raw}" 越出了 --dir 根目录`,
    };
  }

  // 逐段检查符号链接（含目录联接/悬空链接），防止经由中间目录符号链接逃出 --dir。
  const relFromRoot = path.relative(dirAbs, candidate);
  const segments = relFromRoot.split(/[\\/]+/).filter(Boolean);
  let cur = dirAbs;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
        return {
          ok: false,
          status: LOCAL_PHOTO_INTEGRITY_STATES.MISSING_FILE,
          code: 'local-photo-missing',
          msg: `局部照片 ${label} 的原图文件不存在：${raw}`,
        };
      }
      return {
        ok: false,
        status: LOCAL_PHOTO_INTEGRITY_STATES.MISSING_FILE,
        code: 'local-photo-missing',
        msg: `局部照片 ${label} 无法访问（${e?.code || e?.message || 'stat failed'}）：${raw}`,
      };
    }

    if (lst.isSymbolicLink()) {
      try {
        const segReal = fs.realpathSync(cur);
        if (!isSameOrWithinDir(dirReal, segReal)) {
          return {
            ok: false,
            status: LOCAL_PHOTO_INTEGRITY_STATES.PATH_ESCAPE,
            code: 'local-photo-path-escape',
            msg: `局部照片 ${label} 经过符号链接逃出了 --dir 根目录：${raw}`,
          };
        }
      } catch {
        try {
          const linkTarget = fs.readlinkSync(cur);
          const resolvedTarget = path.resolve(path.dirname(cur), linkTarget);
          if (!isSameOrWithinDir(dirAbs, resolvedTarget) && !isSameOrWithinDir(dirReal, resolvedTarget)) {
            return {
              ok: false,
              status: LOCAL_PHOTO_INTEGRITY_STATES.PATH_ESCAPE,
              code: 'local-photo-path-escape',
              msg: `局部照片 ${label} 的符号链接指向 --dir 之外：${raw}`,
            };
          }
        } catch {
          // 落入下方 missing-file
        }
        return {
          ok: false,
          status: LOCAL_PHOTO_INTEGRITY_STATES.MISSING_FILE,
          code: 'local-photo-missing',
          msg: `局部照片 ${label} 的符号链接目标不存在或不可读：${raw}`,
        };
      }
    }
  }

  let targetReal;
  try {
    targetReal = fs.realpathSync(candidate);
  } catch {
    return {
      ok: false,
      status: LOCAL_PHOTO_INTEGRITY_STATES.MISSING_FILE,
      code: 'local-photo-missing',
      msg: `局部照片 ${label} 的原图文件不存在：${raw}`,
    };
  }

  if (!isWithinDir(dirReal, targetReal)) {
    return {
      ok: false,
      status: LOCAL_PHOTO_INTEGRITY_STATES.PATH_ESCAPE,
      code: 'local-photo-path-escape',
      msg: `局部照片 ${label} 解析后路径越出了 --dir 根目录：${raw}`,
    };
  }

  let st;
  try {
    st = fs.statSync(targetReal);
  } catch {
    return {
      ok: false,
      status: LOCAL_PHOTO_INTEGRITY_STATES.MISSING_FILE,
      code: 'local-photo-missing',
      msg: `局部照片 ${label} 无法读取文件信息：${raw}`,
    };
  }
  if (!st.isFile()) {
    return {
      ok: false,
      status: LOCAL_PHOTO_INTEGRITY_STATES.MISSING_FILE,
      code: 'local-photo-missing',
      msg: `局部照片 ${label} 不是普通文件：${raw}`,
    };
  }

  return { ok: true, raw, targetReal };
}

/**
 * 校验 photoSet 中 detail / module / interior 照片的原图文件与 SHA-256 完整性。
 *
 * @param {object} photoSet
 * @param {{dir?: string|null}} [opts]
 */
export function verifyLocalPhotoFiles(photoSet, opts = {}) {
  const dirInput = opts?.dir ?? null;
  const dirProvided = typeof dirInput === 'string' && dirInput.trim().length > 0;
  const allPhotos = Array.isArray(photoSet?.photos) ? photoSet.photos : [];
  const localPhotos = allPhotos.filter((p) => p && LOCAL_KIND_SET.has(String(p.kind || '').trim()));

  const errors = [];
  const warnings = [];
  const rows = [];
  const byId = new Map();

  if (!dirProvided) {
    let missingDeclaredHash = 0;
    for (let i = 0; i < localPhotos.length; i += 1) {
      const p = localPhotos[i];
      const id = typeof p.id === 'string' && p.id ? p.id : null;
      const shaInfo = normalizeDeclaredSha(p.sha256);
      if (!shaInfo.present) missingDeclaredHash += 1;
      const row = {
        id,
        kind: String(p.kind || '').trim(),
        file: typeof p.file === 'string' ? p.file : null,
        status: LOCAL_PHOTO_INTEGRITY_STATES.NO_DIR,
        verified: false,
        hasDeclaredSha256: shaInfo.present,
        declaredSha256: shaInfo.value,
        actualSha256: null,
        bytes: null,
      };
      rows.push(row);
      if (id) byId.set(id, row);
    }
    return {
      ok: true,
      mode: 'metadata-only',
      dirProvided: false,
      checked: false,
      allDeclaredHashesVerified: false,
      stats: {
        localPhotos: localPhotos.length,
        verified: 0,
        missingDeclaredHash,
        invalidDeclaredHash: 0,
        missingFiles: 0,
        hashMismatches: 0,
        pathEscapes: 0,
        notCheckedNoDir: localPhotos.length,
      },
      photos: rows,
      byId,
      errors,
      warnings,
      note: '未提供 --dir，仅审计元数据关联，未检查磁盘文件与 SHA-256 字节完整性（关联本身不是视觉匹配）。',
    };
  }

  const dirAbs = path.resolve(dirInput);
  if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) {
    const err = new Error(`照片根目录不存在或不是目录：${dirInput}`);
    err.code = 'invalid-dir';
    throw err;
  }
  const dirReal = fs.realpathSync(dirAbs);

  let verified = 0;
  let missingDeclaredHash = 0;
  let invalidDeclaredHash = 0;
  let missingFiles = 0;
  let hashMismatches = 0;
  let pathEscapes = 0;

  for (let i = 0; i < localPhotos.length; i += 1) {
    const p = localPhotos[i];
    const id = typeof p.id === 'string' && p.id ? p.id : null;
    const kind = String(p.kind || '').trim();
    const label = id || `(未命名局部照片#${i})`;
    const shaInfo = normalizeDeclaredSha(p.sha256);

    const resolved = safeResolveRelativeFile(dirAbs, dirReal, p.file, label);
    if (!resolved.ok) {
      if (resolved.status === LOCAL_PHOTO_INTEGRITY_STATES.PATH_ESCAPE) pathEscapes += 1;
      else missingFiles += 1;
      errors.push({
        code: resolved.code,
        msg: resolved.msg,
        ...(id ? { photoId: id } : {}),
        ...(typeof p.file === 'string' ? { file: p.file } : {}),
      });
      const row = {
        id,
        kind,
        file: typeof p.file === 'string' ? p.file : null,
        status: resolved.status,
        verified: false,
        hasDeclaredSha256: shaInfo.present,
        declaredSha256: shaInfo.value,
        actualSha256: null,
        bytes: null,
      };
      rows.push(row);
      if (id) byId.set(id, row);
      continue;
    }

    let bytesBuf;
    try {
      bytesBuf = fs.readFileSync(resolved.targetReal);
    } catch (e) {
      missingFiles += 1;
      errors.push({
        code: 'local-photo-missing',
        msg: `局部照片 ${label} 读取失败（${e?.code || e?.message || 'read failed'}）：${resolved.raw}`,
        ...(id ? { photoId: id } : {}),
        file: resolved.raw,
      });
      const row = {
        id,
        kind,
        file: resolved.raw,
        status: LOCAL_PHOTO_INTEGRITY_STATES.MISSING_FILE,
        verified: false,
        hasDeclaredSha256: shaInfo.present,
        declaredSha256: shaInfo.value,
        actualSha256: null,
        bytes: null,
      };
      rows.push(row);
      if (id) byId.set(id, row);
      continue;
    }

    const actualSha256 = crypto.createHash('sha256').update(bytesBuf).digest('hex');

    if (!shaInfo.present) {
      missingDeclaredHash += 1;
      warnings.push({
        code: 'local-photo-missing-sha256',
        msg: `局部照片 ${label}（${resolved.raw}）文件存在，但清单未声明 sha256，无法确认字节完整性（actual=${actualSha256.slice(0, 12)}…）`,
        ...(id ? { photoId: id } : {}),
        file: resolved.raw,
        actualSha256,
      });
      const row = {
        id,
        kind,
        file: resolved.raw,
        status: LOCAL_PHOTO_INTEGRITY_STATES.MISSING_DECLARED_HASH,
        verified: false,
        hasDeclaredSha256: false,
        declaredSha256: null,
        actualSha256,
        bytes: bytesBuf.length,
      };
      rows.push(row);
      if (id) byId.set(id, row);
      continue;
    }

    if (!shaInfo.valid) {
      invalidDeclaredHash += 1;
      errors.push({
        code: 'local-photo-invalid-sha256',
        msg: `局部照片 ${label}（${resolved.raw}）声明的 sha256 不是合法 64 位十六进制串`,
        ...(id ? { photoId: id } : {}),
        file: resolved.raw,
        declaredSha256: shaInfo.value,
        actualSha256,
      });
      const row = {
        id,
        kind,
        file: resolved.raw,
        status: LOCAL_PHOTO_INTEGRITY_STATES.INVALID_DECLARED_HASH,
        verified: false,
        hasDeclaredSha256: true,
        declaredSha256: shaInfo.value,
        actualSha256,
        bytes: bytesBuf.length,
      };
      rows.push(row);
      if (id) byId.set(id, row);
      continue;
    }

    if (shaInfo.value !== actualSha256) {
      hashMismatches += 1;
      errors.push({
        code: 'local-photo-hash-mismatch',
        msg: `局部照片 ${label}（${resolved.raw}）磁盘字节 SHA-256 与清单声明不符（期望 ${shaInfo.value.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）`,
        ...(id ? { photoId: id } : {}),
        file: resolved.raw,
        declaredSha256: shaInfo.value,
        actualSha256,
      });
      const row = {
        id,
        kind,
        file: resolved.raw,
        status: LOCAL_PHOTO_INTEGRITY_STATES.HASH_MISMATCH,
        verified: false,
        hasDeclaredSha256: true,
        declaredSha256: shaInfo.value,
        actualSha256,
        bytes: bytesBuf.length,
      };
      rows.push(row);
      if (id) byId.set(id, row);
      continue;
    }

    verified += 1;
    const row = {
      id,
      kind,
      file: resolved.raw,
      status: LOCAL_PHOTO_INTEGRITY_STATES.VERIFIED,
      verified: true,
      hasDeclaredSha256: true,
      declaredSha256: shaInfo.value,
      actualSha256,
      bytes: bytesBuf.length,
    };
    rows.push(row);
    if (id) byId.set(id, row);
  }

  return {
    ok: errors.length === 0,
    mode: 'on-disk-sha256',
    dirProvided: true,
    checked: true,
    allDeclaredHashesVerified: verified === localPhotos.length && errors.length === 0,
    stats: {
      localPhotos: localPhotos.length,
      verified,
      missingDeclaredHash,
      invalidDeclaredHash,
      missingFiles,
      hashMismatches,
      pathEscapes,
      notCheckedNoDir: 0,
    },
    photos: rows,
    byId,
    errors,
    warnings,
    note: '已对 --dir 下 detail/module/interior 原图做路径防逃逸与 SHA-256 字节完整性核验（SHA-256 一致仅证明原图未篡改，不代表视觉匹配）。',
  };
}
