/**
 * @fileoverview Pure Node/Buffer JPEG EXIF focal length parser & vertical FOV converter (M11).
 * Zero external dependencies. Gracefully returns null on non-JPEG or missing EXIF tags.
 */

/**
 * Parses JPEG APP1 EXIF IFD0 / ExifIFD tags for focal length & dimensions.
 *
 * @param {Buffer|Uint8Array} buf
 * @returns {{ focalLengthMm: number|null, focalLength35mm: number|null, width: number|null, height: number|null, orientation: number|null } | null}
 */
export function parseJpegFocalLength(buf) {
  if (!buf || buf.length < 12) return null;
  const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  // Check JPEG SOI marker 0xFF 0xD8
  if (view[0] !== 0xff || view[1] !== 0xd8) return null;

  let pos = 2;
  while (pos + 4 <= view.length) {
    if (view[pos] !== 0xff) break;
    // Skip padding 0xFF bytes
    while (pos < view.length && view[pos] === 0xff) pos++;
    if (pos >= view.length) break;
    const marker = view[pos++];
    // Standalone markers (RST0..7, SOI, TEM)
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    // EOI or SOS: stop scanning metadata
    if (marker === 0xd9 || marker === 0xda) break;

    if (pos + 2 > view.length) break;
    const segLen = (view[pos] << 8) | view[pos + 1];
    if (segLen < 2 || pos + segLen > view.length) break;

    // APP1 (0xE1) with "Exif\0\0"
    if (marker === 0xe1 && segLen >= 16) {
      const p = pos + 2;
      if (
        view[p] === 0x45 && view[p + 1] === 0x78 &&
        view[p + 2] === 0x69 && view[p + 3] === 0x66 &&
        view[p + 4] === 0x00 && view[p + 5] === 0x00
      ) {
        const tiffStart = p + 6;
        const tiffEnd = pos + segLen;
        const parsed = parseTiffExif(view, tiffStart, tiffEnd);
        if (parsed) return parsed;
      }
    }
    pos += segLen;
  }
  return null;
}

function parseTiffExif(view, start, end) {
  if (start + 8 > end) return null;
  const b0 = view[start];
  const b1 = view[start + 1];
  let le;
  if (b0 === 0x49 && b1 === 0x49) le = true;       // 'II' little-endian
  else if (b0 === 0x4d && b1 === 0x4d) le = false; // 'MM' big-endian
  else return null;

  const u16 = (off) => (off + 2 <= end
    ? (le ? (view[off] | (view[off + 1] << 8)) : ((view[off] << 8) | view[off + 1]))
    : null);
  const u32 = (off) => (off + 4 <= end
    ? (le
        ? ((view[off] | (view[off + 1] << 8) | (view[off + 2] << 16) | (view[off + 3] << 24)) >>> 0)
        : (((view[off] << 24) | (view[off + 1] << 16) | (view[off + 2] << 8) | view[off + 3]) >>> 0))
    : null);

  if (u16(start + 2) !== 42) return null;
  const ifd0Offset = u32(start + 4);
  if (ifd0Offset == null || start + ifd0Offset + 2 > end) return null;

  const readIfd = (ifdRelOffset) => {
    const abs = start + ifdRelOffset;
    if (abs + 2 > end) return [];
    const count = u16(abs);
    if (count == null || abs + 2 + count * 12 > end) return [];
    const entries = [];
    for (let i = 0; i < count; i++) {
      const eOff = abs + 2 + i * 12;
      const tag = u16(eOff);
      const type = u16(eOff + 2);
      const num = u32(eOff + 4);
      const valOff = eOff + 8;
      entries.push({ tag, type, num, valOff });
    }
    return entries;
  };

  const readInt = (e) => {
    if (e.type === 3 && e.num >= 1) return u16(e.valOff); // SHORT
    if (e.type === 4 && e.num >= 1) return u32(e.valOff); // LONG
    return null;
  };

  const readRational = (e) => {
    if (e.type !== 5 || e.num < 1) return null; // RATIONAL
    const rel = u32(e.valOff);
    if (rel == null) return null;
    const abs = start + rel;
    if (abs + 8 > end) return null;
    const num = u32(abs);
    const den = u32(abs + 4);
    if (!den) return null;
    return num / den;
  };

  const ifd0 = readIfd(ifd0Offset);
  let exifIfdRel = null;
  let orientation = null;
  let width = null;
  let height = null;

  for (const e of ifd0) {
    if (e.tag === 0x8769) exifIfdRel = readInt(e);
    else if (e.tag === 0x0112) orientation = readInt(e);
    else if (e.tag === 0x0100) width = readInt(e);
    else if (e.tag === 0x0101) height = readInt(e);
  }

  let focalLengthMm = null;
  let focalLength35mm = null;

  if (exifIfdRel != null) {
    const exifEntries = readIfd(exifIfdRel);
    for (const e of exifEntries) {
      if (e.tag === 0x920a) {
        const v = readRational(e);
        if (Number.isFinite(v) && v > 0) focalLengthMm = +v.toFixed(4);
      } else if (e.tag === 0xa405) {
        const v = readInt(e);
        if (Number.isFinite(v) && v > 0) focalLength35mm = v;
      } else if (e.tag === 0xa002 && width == null) {
        width = readInt(e);
      } else if (e.tag === 0xa003 && height == null) {
        height = readInt(e);
      }
    }
  }

  if (focalLengthMm == null && focalLength35mm == null) return null;
  return { focalLengthMm, focalLength35mm, width, height, orientation };
}

/**
 * Converts 35mm-equivalent focal length to vertical FOV in degrees (Three.js PerspectiveCamera convention).
 * Full-frame 35mm sensor height = 24mm (landscape 36mm × 24mm).
 *
 * @param {number} focal35mm
 * @param {number} [sensorHeightMm=24]
 * @returns {number|null}
 */
export function focalLengthToFovDeg(focal35mm, sensorHeightMm = 24) {
  if (!Number.isFinite(focal35mm) || focal35mm <= 0) return null;
  if (!Number.isFinite(sensorHeightMm) || sensorHeightMm <= 0) return null;
  const rad = 2 * Math.atan(sensorHeightMm / (2 * focal35mm));
  return +((rad * 180) / Math.PI).toFixed(4);
}

/**
 * Resolves effective vertical FOV in degrees for perspective diff rendering.
 * Explicit numeric `fov` takes priority; `'exif'` or null attempts EXIF extraction and falls back to `defaultFov` (38 deg).
 *
 * @param {Buffer|Uint8Array|null} photoBuf
 * @param {object} [opts]
 * @returns {{ fov: number, source: 'explicit'|'exif'|'default', exif: object|null }}
 */
export function resolvePhotoFovDeg(photoBuf, { fov = null, defaultFov = 38, sensorHeightMm = 24 } = {}) {
  if (typeof fov === 'number' && Number.isFinite(fov) && fov > 0 && fov < 179) {
    return { fov, source: 'explicit', exif: null };
  }
  const exif = photoBuf ? parseJpegFocalLength(photoBuf) : null;
  if (exif && exif.focalLength35mm > 0) {
    const deg = focalLengthToFovDeg(exif.focalLength35mm, sensorHeightMm);
    if (deg != null && deg > 0 && deg < 179) {
      return { fov: deg, source: 'exif', exif };
    }
  }
  return { fov: defaultFov, source: 'default', exif };
}
