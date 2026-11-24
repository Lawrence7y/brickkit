// 装配 UI 的内联 SVG 图标（PRD §9：所有图标有中文 aria-label，状态同时有图标和文字）。
// 每项是若干条 path 的 `d`；统一 24×24 描边、不填充，颜色随 currentColor。

const NS = 'http://www.w3.org/2000/svg';

export const ICON_PATHS = Object.freeze({
  select: ['M5 3l6.6 16 2.2-6.2L20 10.6z'],
  move: ['M12 3v18', 'M3 12h18', 'M9 6l3-3 3 3', 'M9 18l3 3 3-3', 'M6 9l-3 3 3 3', 'M18 9l3 3-3 3'],
  rotate: ['M20.5 12a8.5 8.5 0 1 1-2.5-6', 'M21 4v5h-5'],
  paint: [
    'M12 3a9 9 0 0 0 0 18c1.6 0 2.1-1 1.5-2-.7-1.2 0-2.2 1.4-2.2H18a3 3 0 0 0 3-3A9 9 0 0 0 12 3z',
    'M7.6 10.6h.01', 'M10.6 7.6h.01', 'M14.6 7.8h.01',
  ],
  connector: ['M9 3v5', 'M15 3v5', 'M7 8h10v3a5 5 0 0 1-10 0z', 'M12 16v5'],
  check: ['M9 5h6v3H9z', 'M7 6H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V7a1 1 0 0 0-1-1h-2', 'M8 13l2.5 2.5L16 10'],
  zoomIn: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M20 20l-4.2-4.2', 'M11 8v6', 'M8 11h6'],
  zoomOut: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M20 20l-4.2-4.2', 'M8 11h6'],
  fit: ['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5'],
  reset: ['M3.5 12a8.5 8.5 0 1 0 2.6-6.1', 'M3 4v5h5'],
  undo: ['M9 14L4 9l5-5', 'M4 9h9a7 7 0 0 1 0 14h-3'],
  redo: ['M15 14l5-5-5-5', 'M20 9h-9a7 7 0 0 0 0 14h3'],
  ok: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M8 12l3 3 5-6'],
  occupied: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M7 7l10 10'],
  collision: ['M12 3l9 17H3z', 'M12 9v5', 'M12 17h.01'],
  unsupported: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M9.6 9.6a2.5 2.5 0 1 1 3.8 2.2c-.8.5-1.4 1-1.4 2', 'M12 17h.01'],
  loose: ['M4 8h10v8H4z', 'M14 12h6', 'M17 9l3 3-3 3'],
  joint: ['M6 6a3 3 0 1 0 0 6 3 3 0 0 0 0-6z', 'M18 12a3 3 0 1 0 0 6 3 3 0 0 0 0-6z', 'M9 9l6 6'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
  chevron: ['M9 6l6 6-6 6'],
  camera: ['M4 8h3l2-2h6l2 2h3v11H4z', 'M12 17a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z'],
});

/**
 * @param {Document} doc
 * @param {string} name ICON_PATHS 的键
 * @param {number} size 像素
 */
export function icon(doc, name, size = 20) {
  const svg = doc.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('class', 'wb-asm-icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of ICON_PATHS[name] || []) {
    const path = doc.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

export function hasIcon(name) {
  return Object.prototype.hasOwnProperty.call(ICON_PATHS, name);
}
