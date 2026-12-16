// 打开模型入口的输入分类：把「用户给的一个文件」判成 模型 / 草稿 / 图片 / 不支持 / 空。
//
// 为什么要先分类再解析（2026-10-29 用户反馈）：
//   旧实现把 drag&drop 的任意文件直接 `file.text()` → `JSON.parse()`，
//   于是把一张 PNG 拖进模型区，界面上弹出的是
//   「文件不是合法 JSON：Unexpected token '�', "�PNG\r\n..."  is not valid JSON」——
//   既没有说清「这是图片」，也把二进制内容当文本抖给用户看。
//   实测证据：out/r2-baseline/report.json 的 findings.imageDrop（toast 里出现乱码与 JSON 报错）。
//
// 判据顺序（三者联合，任一强证据即可定性，但**图片优先于 JSON**）：
//   1. 内容头（魔数）：PNG/JPEG/GIF/WebP/BMP/AVIF/HEIC/SVG → 图片；ZIP(PK)/PDF/%PDF → 二进制文档；
//   2. MIME：image/* → 图片；application/pdf、application/zip 等 → 二进制文档；
//   3. 扩展名：.png/.jpg/... → 图片；.json → 模型（仍需内容校验）；
//   4. 内容：去空白后以 { 或 [ 开头才算 JSON 文本。
// 「空 type」的 File（很多系统拖拽会这样）只能靠 1 和 3，所以两者都必须做。
//
// 本模块不碰 DOM，输入是 { name, type, size, headBytes } 与文本样本，便于单测。

/** 文件种类。只有 `model` 是「打开模型」入口接受的东西。 */
export const INPUT_KINDS = Object.freeze({
  model: 'model',        // JSON 文本（模型或工作台草稿），还要过结构校验
  image: 'image',        // 位图/矢量图片
  binary: 'binary',      // PDF / ZIP / 其它非文本二进制
  empty: 'empty',        // 0 字节
  text: 'text',          // 文本但不是 JSON（例如 .txt / .md）
});

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'jfif', 'webp', 'gif', 'bmp', 'avif', 'heic', 'heif', 'tif', 'tiff', 'svg', 'ico']);
const BINARY_EXT = new Set(['pdf', 'zip', 'gz', '7z', 'rar', 'mp4', 'mov', 'webm', 'mp3', 'wav', 'ldr', 'mpd', 'dat']);

/** 扩展名（小写，不含点）。没有扩展名返回 ''。 */
export function extOf(name) {
  const s = String(name ?? '');
  const i = s.lastIndexOf('.');
  if (i <= 0 || i === s.length - 1) return '';
  return s.slice(i + 1).toLowerCase();
}

/**
 * 按内容头判图片/二进制。`head` 是前若干字节（Uint8Array / number[] / Buffer）。
 * @returns {'image'|'binary'|'svg'|null}
 */
export function sniffHead(head) {
  const b = head ? Array.from(head).slice(0, 32) : [];
  if (!b.length) return null;
  const at = (i) => b[i] ?? -1;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'image';
  // JPEG: FF D8 FF
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image';
  // GIF87a / GIF89a
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46) return 'image';
  // BMP: 42 4D
  if (at(0) === 0x42 && at(1) === 0x4d && b.length > 2) return 'image';
  // WebP: RIFF....WEBP
  if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46
    && at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50) return 'image';
  // AVIF/HEIC: ....ftyp + avif/heic/mif1
  if (at(4) === 0x66 && at(5) === 0x74 && at(6) === 0x79 && at(7) === 0x70) {
    const brand = String.fromCharCode(at(8), at(9), at(10), at(11)).toLowerCase();
    if (['avif', 'avis', 'heic', 'heix', 'mif1', 'msf1'].includes(brand)) return 'image';
    return 'binary';
  }
  // PDF: %PDF
  if (at(0) === 0x25 && at(1) === 0x50 && at(2) === 0x44 && at(3) === 0x46) return 'binary';
  // ZIP: PK\x03\x04（.zip / .docx / .glb 等容器）
  if (at(0) === 0x50 && at(1) === 0x4b && (at(2) === 0x03 || at(2) === 0x05 || at(2) === 0x07)) return 'binary';
  // SVG 是文本：以 <svg 或 <?xml 开头且含 <svg
  const text = b.map((c) => (c >= 32 && c < 127 ? String.fromCharCode(c) : ' ')).join('').toLowerCase();
  if (text.startsWith('<?xml') || text.startsWith('<svg')) {
    if (text.includes('<svg')) return 'svg';
  }
  return null;
}

/** 文本在去掉 BOM/空白后是否像 JSON（以 { 或 [ 开头）。 */
export function looksLikeJsonText(text) {
  let s = String(text ?? '');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  s = s.replace(/^\s+/, '');
  return s.startsWith('{') || s.startsWith('[');
}

/**
 * 分类一个输入。
 * @param {{name?:string, type?:string, size?:number, head?:ArrayLike<number>|null, text?:string|null}} input
 * @returns {{kind:string, ext:string, reason:string}}
 */
export function classifyInput(input = {}) {
  const name = input.name ?? '';
  const type = String(input.type ?? '').toLowerCase();
  const size = Number(input.size ?? (input.text != null ? String(input.text).length : NaN));
  const ext = extOf(name);
  const head = sniffHead(input.head);
  const text = input.text == null ? null : String(input.text);

  if (Number.isFinite(size) && size === 0 && (text == null || !text.length)) {
    return { kind: INPUT_KINDS.empty, ext, reason: '文件是空的（0 字节）' };
  }
  // 内容头是强证据：先于扩展名与 MIME
  if (head === 'image' || head === 'svg') {
    return { kind: INPUT_KINDS.image, ext, reason: '这一份的内容是图片数据（文件头为图片格式）' };
  }
  if (head === 'binary') {
    return { kind: INPUT_KINDS.binary, ext, reason: '这一份的内容是二进制文档（PDF / 压缩包等），不是模型 JSON' };
  }
  if (type.startsWith('image/')) {
    return { kind: INPUT_KINDS.image, ext, reason: `这一份的文件类型是图片（${type}）` };
  }
  if (IMAGE_EXT.has(ext)) {
    return { kind: INPUT_KINDS.image, ext, reason: `扩展名 .${ext} 是图片格式` };
  }
  if (BINARY_EXT.has(ext) && type !== 'application/json' && !ext.startsWith('json')) {
    return { kind: INPUT_KINDS.binary, ext, reason: `扩展名 .${ext} 不是模型 JSON` };
  }
  if (text != null && looksLikeJsonText(text)) {
    return { kind: INPUT_KINDS.model, ext, reason: '内容以 { 或 [ 开头，按 JSON 解析' };
  }
  if (text != null) {
    return { kind: INPUT_KINDS.text, ext, reason: '内容不是 JSON 文本' };
  }
  // 没有文本、没有内容头，只有名字/MIME：无法确认，按「不是模型」处理，不猜成功
  return { kind: INPUT_KINDS.text, ext, reason: '无法确认这是模型文件' };
}

/** 「打开模型」入口的用户可见说明（不伪造导入成功）。 */
export function describeKind(kind, detail = '') {
  switch (kind) {
    case INPUT_KINDS.image:
      return `这是图片，当前入口用于打开模型（JSON）。${detail ? `${detail}。` : ''}要拿照片和模型对比，请点顶部「照片」，再选「导入照片 / 清单」。这不会自动生成模型。`;
    case INPUT_KINDS.binary:
      return `不是模型文件：${detail ? `${detail}。` : ''}当前入口只接受 .json / .brick.json / 工作台草稿。`;
    case INPUT_KINDS.empty:
      return '空文件：这个文件是空的（0 字节），没有可打开的模型。';
    case INPUT_KINDS.text:
      return `不是模型文件：${detail ? `${detail}。` : ''}当前入口只接受 .json / .brick.json / 工作台草稿。`;
    default:
      return '';
  }
}

/** 「打开模型」入口接受的扩展名（用于 file input 与拖放提示）。 */
export const ACCEPTED_EXTENSIONS = Object.freeze(['.json', '.brick.json']);
