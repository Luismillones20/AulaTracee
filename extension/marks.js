// Selección, anclas y resaltados sobre una página. Compartido por el lector MIME y el manual.
// Usa los globales de common.js (h, clip, LABELS).
import { expand, locate, squash } from './anchor.js';

export async function fingerprint(data) {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function textNodes(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  return nodes;
}

// Rectángulos del rango, relativos a la capa de texto (0 a 1): valen con cualquier zoom.
function rectsOf(range, textLayer) {
  const box = textLayer.getBoundingClientRect();
  const clamp = (n) => Math.min(1, Math.max(0, n));
  return textNodes(textLayer).filter((node) => range.intersectsNode(node)).flatMap((node) => {
    const part = document.createRange();
    part.setStart(node, node === range.startContainer ? range.startOffset : 0);
    part.setEnd(node, node === range.endContainer ? range.endOffset : node.length);
    return Array.from(part.getClientRects()).filter((r) => r.width > 0.5 && r.height > 0.5).map((r) => {
      const x = clamp((r.left - box.left) / box.width);
      const y = clamp((r.top - box.top) / box.height);
      return [x, y, clamp(r.width / box.width), clamp(r.height / box.height)].map((n) => Number(n.toFixed(5)));
    });
  });
}

// Rango del DOM a partir de posiciones contadas sin espacios.
function rangeAt(textLayer, start, length) {
  const range = document.createRange();
  let seen = 0;
  let started = false;
  for (const node of textNodes(textLayer)) {
    for (let i = 0; i < node.length; i++) {
      const size = squash(node.data[i]).length;
      if (!size) continue;
      if (!started && start < seen + size) { range.setStart(node, i); started = true; }
      seen += size;
      if (started && seen >= start + length) { range.setEnd(node, i + 1); return range; }
    }
  }
  return null;
}

// Fragmento seleccionado dentro de una sola página, o null.
export function selectionAnchor(range, textLayer, page) {
  if (!textLayer.contains(range.startContainer) || !textLayer.contains(range.endContainer)) return null;
  // La selección, no el rango: solo ella conserva los saltos de línea.
  const selectedText = expand(String(getSelection())).trim();
  const wanted = squash(selectedText);
  if (!wanted) return null;
  const before = document.createRange();
  before.setStart(textLayer, 0);
  before.setEnd(range.startContainer, range.startOffset);
  const start = squash(before.toString()).length;
  const text = squash(textLayer.textContent);
  const anchor = {
    page,
    start,
    rects: rectsOf(range, textLayer),
    prefix: text.slice(Math.max(0, start - 40), start),
    suffix: text.slice(start + wanted.length, start + wanted.length + 40),
  };
  return anchor.rects.length ? { selectedText, anchor } : null;
}

// Coloca las anotaciones de una página. `lost`: las que no se pueden ubicar con seguridad.
export function placeMarks(annotations, textLayer) {
  const painted = [];
  const lost = [];
  for (const a of annotations) {
    const at = locate(textLayer.textContent, a.anchor, a.selected_text);
    if (at === null) { lost.push(a); continue; }
    // Donde se guardó, sus rectángulos; si el texto se desplazó, se recalculan.
    const rects = at === a.anchor.start ? a.anchor.rects : rectsOf(rangeAt(textLayer, at, squash(a.selected_text).length), textLayer);
    painted.push({ annotation: a, rects });
  }
  return { painted, lost };
}

const percent = (n) => `${n * 100}%`;

export const markNodes = (painted, focusId) => painted.flatMap(({ annotation, rects }) => rects.map(([x, y, w, height]) => {
  const mark = h('div', { className: `mark ${annotation.category}${annotation.id === focusId ? ' flash' : ''}` });
  Object.assign(mark.style, { left: percent(x), top: percent(y), width: percent(w), height: percent(height) });
  mark.dataset.id = annotation.id;
  return mark;
}));

// El nombre del label va en el margen, para no depender solo del color.
export const chipNodes = (painted, onPick) => painted.map(({ annotation, rects }) => {
  const chip = h('button', { className: `chip ${annotation.category}`, textContent: LABELS[annotation.category].split(' ')[0], title: clip(annotation.selected_text, 200) });
  chip.style.top = percent(rects[0][1]);
  chip.onclick = (event) => onPick(annotation, event);
  return chip;
});

export function hitTest(painted, textLayer, clientX, clientY) {
  const box = textLayer.getBoundingClientRect();
  const x = (clientX - box.left) / box.width;
  const y = (clientY - box.top) / box.height;
  return painted.find((p) => p.rects.some(([rx, ry, w, height]) => x >= rx && x <= rx + w && y >= ry && y <= ry + height));
}

export function popover(box, x, y, ...children) {
  box.replaceChildren(...children);
  box.hidden = false;
  box.style.left = `${Math.max(8, Math.min(x, innerWidth - box.offsetWidth - 8))}px`;
  box.style.top = `${Math.max(8, Math.min(y + 8, innerHeight - box.offsetHeight - 8))}px`;
}

export const labelButtons = (onPick) => Object.entries(LABELS).map(([category, label]) => h('button', {
  className: `btn ${category}`, textContent: label, onclick: () => onPick(category),
}));

export const annotationCard = (a, onOpen) => [
  h('span', { className: `badge ${a.category}`, textContent: LABELS[a.category] + (a.resolved_at ? ' · resuelta' : '') }),
  h('div', { textContent: a.note ? `Nota: ${a.note}` : 'Sin nota.' }),
  h('button', { className: 'btn', id: 'openInPanel', textContent: 'Editar y ver expediente en el panel', onclick: onOpen }),
];
