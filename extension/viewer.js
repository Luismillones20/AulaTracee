import * as pdfjs from './vendor/pdfjs/pdf.min.mjs';
import { squash } from './anchor.js';
import { open } from './src/db/database.js';
import { annotationCard, chipNodes, fingerprint, hitTest, labelButtons, markNodes, placeMarks, popover, selectionAnchor } from './marks.js';
import { createFlow } from './pdf-access.js';

pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.min.mjs');

const PICKER = { types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }], excludeAcceptAllOption: true };
const tab = await chrome.tabs.getCurrent();

let current = null; // { document, annotations, pdf }
let pageNumber = 1;
let scale = 1.25;

function say(message, kind = '') {
  $('notice').textContent = message;
  $('notice').className = `notice ${kind}`;
}
const action = (fn) => async (event) => {
  try { await fn(event); } catch (e) { say(e.message, 'error'); }
};

// ---------- Accesos a archivos (IndexedDB) ----------
async function handles(mode, fn) {
  const request = fn((await open()).transaction('handles', mode).objectStore('handles'));
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// PDF.js se queda con el búfer: se calcula la huella antes.
const parse = (data) => pdfjs.getDocument({ data }).promise;

// ---------- Importar y abrir ----------
async function importFiles() {
  let chosen;
  try { chosen = await showOpenFilePicker({ ...PICKER, multiple: true }); } catch (e) { if (e.name === 'AbortError') return; throw e; }
  const { documents } = await api('/documents');
  const problems = [];
  let first = null;
  for (const handle of chosen) {
    try {
      say(`Leyendo ${handle.name}…`);
      const file = await handle.getFile();
      const data = await file.arrayBuffer();
      const sha256 = await fingerprint(data);
      const pdf = await parse(data);
      const info = (await pdf.getMetadata().catch(() => null))?.info || {};
      const saved = await api('/documents', { method: 'POST', body: {
        sha256, fileName: file.name, byteSize: file.size, pageCount: pdf.numPages,
        metadata: { title: info.Title, author: info.Author, subject: info.Subject },
      } });
      await handles('readwrite', (s) => s.put(handle, sha256));
      if (documents.some((d) => d.file_name === file.name && d.sha256 !== sha256)) {
        problems.push(`Ya había otro «${file.name}» con distinto contenido: sus anotaciones siguen en el anterior.`);
      }
      first ||= saved.id;
      await pdf.loadingTask.destroy();
    } catch (e) {
      problems.push(`${handle.name}: ${e.message}`);
    }
  }
  await loadDocuments();
  if (first) await openDocument(first);
  // Sin problemas no se escribe nada: borraría el aviso del documento recién abierto.
  if (problems.length) say(problems.join('\n'), 'error');
}

// Documento que se está abriendo. Los permisos se gestionan en pdf-access.js (solo lectura).
let target = null;
let loaded = null;
const access = createFlow({
  pick: async () => (await showOpenFilePicker(PICKER))[0],
  store: {
    get: () => handles('readonly', (s) => s.get(target.sha256)),
    put: (handle) => handles('readwrite', (s) => s.put(handle, target.sha256)),
  },
  // Solo se acepta el archivo con la misma huella que el anotado.
  render: async (data) => {
    if (await fingerprint(data) !== target.sha256) {
      throw new Error('Ese archivo no coincide con el documento anotado (cambió o es otro). Sus anotaciones se conservan.');
    }
    loaded = await parse(data);
    return loaded.numPages;
  },
  log: (line) => console.debug(line),
});

function offerAccess(doc, message, annotationId) {
  const restore = h('button', { className: 'btn primary', id: 'restore', textContent: `Restaurar «${doc.file_name}»` });
  restore.onclick = action(() => openDocument(doc.id, annotationId));
  const choose = h('button', { className: 'btn', id: 'reselect', textContent: 'Seleccionar el archivo' });
  choose.onclick = action(() => openDocument(doc.id, annotationId, 'open'));
  $('access').replaceChildren(h('p', { textContent: message }), restore, ' ', choose);
}

let opening = false;
// operation: 'restore' usa el archivo guardado; 'open' abre el selector.
async function openDocument(id, annotationId, operation = 'restore') {
  if (opening) return;
  opening = true;
  try {
    // El selector necesita el clic todavía vigente: se llama antes de pedir nada al backend.
    let result = operation === 'open' && target?.id === id ? await access.open() : null;
    const { document: doc, annotations } = await api(`/documents/${id}`);
    target = doc;
    await current?.pdf.loadingTask.destroy();
    current = null;
    $('access').replaceChildren();
    $('sheet').hidden = true;
    $('empty').hidden = true;
    $('popover').hidden = true;
    $('title').textContent = doc.file_name;
    $('marks').replaceChildren();
    say('');

    if (!result) {
      const handle = await handles('readonly', (s) => s.get(doc.sha256));
      if (!handle) return offerAccess(doc, 'Este navegador no tiene acceso al archivo.', annotationId);
      // «prompt» es normal con un handle guardado. Pedirlo exige un clic: sin él solo se ofrece el botón.
      if (!navigator.userActivation.isActive && await handle.queryPermission({ mode: 'read' }) !== 'granted') {
        return offerAccess(doc, 'Pulsa «Restaurar» para leer el archivo.', annotationId);
      }
      result = await access.restore();
    }
    if (result.state !== 'LISTO') {
      return offerAccess(doc, result.message || 'No se abrió ningún archivo.', annotationId);
    }
    current = { document: doc, annotations, pdf: loaded };
    const wanted = annotations.find((a) => a.id === annotationId);
    pageNumber = wanted?.anchor.page || 1;
    renderList();
    await render(wanted?.id);
  } finally {
    opening = false;
  }
}

async function loadDocuments() {
  const { documents } = await api('/documents');
  $('documents').replaceChildren(...documents.map((d) => h('button', { className: 'item', onclick: action(() => openDocument(d.id)) },
    d.file_name, h('span', { className: 'muted', textContent: ` · ${d.page_count} pág. · ${d.annotation_count} anotaciones` }))));
}

function renderList() {
  $('marks').replaceChildren(...current.annotations.map((a) => h('button', {
    className: `item ${a.category}`,
    onclick: action(async () => { pageNumber = a.anchor.page; await render(a.id); }),
  }, h('span', { className: 'badge', textContent: `${LABELS[a.category]} · pág. ${a.anchor.page}` }), clip(a.selected_text, 90))));
}

// ---------- Página y resaltados ----------
let queue = Promise.resolve();
// En cola: dos clics de zoom no pintan a la vez sobre el mismo lienzo.
const render = (focusId) => (queue = queue.catch(() => {}).then(() => draw(focusId)));

async function draw(focusId) {
  if (!current) return;
  const { pdf } = current;
  pageNumber = Math.min(Math.max(1, pageNumber), pdf.numPages);
  const page = await pdf.getPage(pageNumber);
  const viewport = page.getViewport({ scale });
  const ratio = window.devicePixelRatio || 1;
  const canvas = $('canvas');
  canvas.width = Math.floor(viewport.width * ratio);
  canvas.height = Math.floor(viewport.height * ratio);
  $('sheet').hidden = false;
  Object.assign($('page').style, { width: `${viewport.width}px`, height: `${viewport.height}px` });
  $('page').style.setProperty('--total-scale-factor', viewport.scale);
  $('page').style.setProperty('--scale-round-x', '1px');
  $('page').style.setProperty('--scale-round-y', '1px');
  await page.render({ canvas, viewport, transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0] }).promise;
  $('text').replaceChildren();
  await new pdfjs.TextLayer({ textContentSource: await page.getTextContent(), container: $('text'), viewport }).render();

  $('pageNumber').value = pageNumber;
  $('pageNumber').max = pdf.numPages;
  $('pageCount').textContent = `de ${pdf.numPages}`;
  $('zoom').textContent = `${Math.round(scale * 100)} %`;
  $('popover').hidden = true;
  say(squash($('text').textContent) ? '' : 'Esta página no tiene texto seleccionable (probablemente es un escaneado). No hay OCR: no se puede subrayar.');
  paint(focusId);
}

let painted = []; // [{ annotation, rects }] de la página visible

function paint(focusId) {
  const placed = placeMarks(current.annotations.filter((x) => x.anchor.page === pageNumber), $('text'));
  painted = placed.painted;
  $('highlights').replaceChildren(...markNodes(painted, focusId));
  $('gutter').replaceChildren(...chipNodes(painted, (a, e) => showAnnotation(a, e.clientX, e.clientY)));
  if (placed.lost.length) say(`No se pudo ubicar con seguridad: ${placed.lost.map((a) => `«${clip(a.selected_text, 60)}»`).join(', ')}. No se resalta otro texto.`, 'error');
  if (focusId) $('highlights').querySelector(`[data-id="${focusId}"]`)?.scrollIntoView({ block: 'center' });
}

// ---------- Capturar y consultar ----------
// El panel lateral hace de formulario: mismas reglas que la captura web.
function toPanel(data) {
  chrome.sidePanel.open({ tabId: tab.id }).catch((e) => say(e.message, 'error')); // antes de cualquier await
  return chrome.storage.session.set(data);
}

function offerHighlight() {
  const selection = getSelection();
  if (!current || selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  const picked = selectionAnchor(range, $('text'), pageNumber);
  if (!picked) return false;
  const { document: doc } = current;
  const box = range.getBoundingClientRect();
  popover($('popover'), box.left, box.bottom, ...labelButtons((category) => action(async () => {
    await toPanel({ draft: { sourceId: doc.id, ...picked, category, title: doc.file_name } });
    $('popover').hidden = true;
    say('Completa la nota y guarda en el panel lateral.');
  })()));
  return true;
}

function showAnnotation(a, x, y) {
  popover($('popover'), x, y, ...annotationCard(a, action(async () => {
    await toPanel({ focus: { id: a.id, at: Date.now() } });
    $('popover').hidden = true;
  })));
}

$('stage').addEventListener('mouseup', action((event) => {
  if (offerHighlight()) return;
  if (event.target.closest('.chip')) return;
  const hit = hitTest(painted, $('text'), event.clientX, event.clientY);
  if (hit) showAnnotation(hit.annotation, event.clientX, event.clientY);
  else $('popover').hidden = true;
}));
// Que pulsar un resaltador no deshaga la selección.
$('popover').addEventListener('mousedown', (e) => e.preventDefault());
addEventListener('keydown', (e) => { if (e.key === 'Escape') $('popover').hidden = true; });
addEventListener('keyup', (e) => { if (e.shiftKey) offerHighlight(); }); // selección con teclado

const go = (number) => { pageNumber = number; return render(); };
const zoom = (factor) => { scale = Math.min(4, Math.max(0.5, scale * factor)); return render(); };
$('open').onclick = action(importFiles);
$('prev').onclick = action(() => go(pageNumber - 1));
$('next').onclick = action(() => go(pageNumber + 1));
$('pageNumber').onchange = action(() => go(Number($('pageNumber').value) || 1));
$('zoomOut').onclick = action(() => zoom(0.8));
$('zoomIn').onclick = action(() => zoom(1.25));

// Cambios hechos en el panel: se vuelven a pedir las anotaciones.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.changedAt) return;
  action(async () => {
    await loadDocuments();
    if (!current) return;
    current.annotations = (await api(`/documents/${current.document.id}`)).annotations;
    renderList();
    await render();
  })();
});

async function openAnnotation(id) {
  const a = await api(`/annotations/${id}`);
  await openDocument(a.source_id, id);
}
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (!message.openAnnotation) return;
  respond(true);
  chrome.tabs.update(tab.id, { active: true });
  action(() => openAnnotation(message.openAnnotation))();
});

action(async () => {
  await loadDocuments();
  const wanted = new URLSearchParams(location.search).get('a');
  if (wanted) await openAnnotation(wanted);
})();
