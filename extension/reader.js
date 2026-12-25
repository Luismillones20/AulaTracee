// Lector que Chrome abre al navegar a un PDF (mime_types_handler). Componentes oficiales de PDF.js.
import * as pdfjs from './vendor/pdfjs/pdf.min.mjs';
import { EventBus, LinkTarget, PDFFindController, PDFLinkService, PDFViewer } from './vendor/pdfjs/pdf_viewer.mjs';
import { annotationCard, chipNodes, fingerprint, hitTest, labelButtons, markNodes, placeMarks, popover, selectionAnchor } from './marks.js';

pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.min.mjs');

const mimeHandler = globalThis.browser?.mimeHandler ?? chrome.mimeHandler;
const container = $('viewerContainer');

let info = null;      // datos del flujo que entrega Chrome
let pdf = null;
let sha256 = '';
let fileName = 'documento.pdf';
let source = null;    // documento registrado en el backend; null hasta que se anota
let annotations = [];
let focus = null;     // anotación a la que hay que saltar
const painted = new Map(); // página → [{ annotation, rects }]

function say(message, kind = '') {
  $('notice').textContent = message;
  $('notice').className = `notice ${kind}`;
}
const action = (fn) => async (event) => {
  try { await fn(event); } catch (e) { say(e.message, 'error'); }
};
// La dirección original solo se muestra y se guarda aparte: nunca va a los datos, a las copias ni a un log.
const toNative = () => mimeHandler.abortAndFallbackToNativeHandler();

const eventBus = new EventBus();
const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK });
const findController = new PDFFindController({ eventBus, linkService });
const viewer = new PDFViewer({
  container, eventBus, linkService, findController,
  imageResourcesPath: './vendor/pdfjs/images/',
  // Sin su editor: guardaría subrayados dentro del PDF, fuera de Connected Reading.
  annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
});
linkService.setViewer(viewer);

// ---------- Resaltados ----------
const textLayerOf = (number) => viewer.getPageView(number - 1)?.textLayer?.div;

function paintPage(number) {
  const view = viewer.getPageView(number - 1);
  const text = textLayerOf(number);
  if (!text?.isConnected || !text.childElementCount) return;
  view.div.querySelector('.highlights')?.remove();
  const placed = placeMarks(annotations.filter((a) => a.anchor.page === number), text);
  painted.set(number, placed.painted);
  const layer = h('div', { className: 'highlights' },
    ...markNodes(placed.painted, focus),
    ...chipNodes(placed.painted, (a, e) => showAnnotation(a, e.clientX, e.clientY)));
  view.div.append(layer);
  if (placed.lost.length) say(`No se pudo ubicar con seguridad: ${placed.lost.map((a) => `«${clip(a.selected_text, 60)}»`).join(', ')}. No se resalta otro texto.`, 'error');
  const mark = focus && layer.querySelector(`[data-id="${focus}"]`);
  if (mark) mark.scrollIntoView({ block: 'center' });
}
const repaint = () => { for (let n = 1; n <= (pdf?.numPages || 0); n++) paintPage(n); };

function jumpTo(id) {
  const a = annotations.find((x) => x.id === id);
  if (!a) return;
  focus = id;
  viewer.currentPageNumber = a.anchor.page;
  paintPage(a.anchor.page);
}

async function loadAnnotations() {
  const found = (await api('/documents')).documents.find((d) => d.sha256 === sha256);
  source = found || null;
  annotations = found ? (await api(`/documents/${found.id}`)).annotations : [];
  if (found) await remember();
  repaint();
}

// Para volver a abrirlo desde un expediente. Solo de documentos anotados: no es un historial.
const remember = () => chrome.storage.local.set({ [`url:${sha256}`]: info.originalUrl.split('#')[0] });

async function register() {
  if (source) return source;
  const meta = (await pdf.getMetadata().catch(() => null))?.info || {};
  source = await api('/documents', { method: 'POST', body: {
    sha256, fileName, byteSize: (await pdf.getDownloadInfo()).length, pageCount: pdf.numPages,
    metadata: { title: meta.Title, author: meta.Author, subject: meta.Subject },
  } });
  await remember();
  return source;
}

// ---------- Capturar y consultar ----------
const openPanel = () => chrome.sidePanel.open({ tabId: info.tabId }).catch((e) => say(e.message, 'error'));

function offerHighlight() {
  const selection = getSelection();
  if (!pdf || selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  const page = range.startContainer.parentElement?.closest('.page');
  const number = Number(page?.dataset.pageNumber);
  if (!number) return false;
  const picked = selectionAnchor(range, textLayerOf(number), number);
  if (!picked) {
    if (selection.toString().trim()) say('Selecciona texto dentro de una sola página.', 'error');
    return false;
  }
  const box = range.getBoundingClientRect();
  popover($('popover'), box.left, box.bottom, ...labelButtons((category) => {
    openPanel(); // antes de cualquier await: exige el clic
    action(async () => {
      const doc = await register();
      await chrome.storage.session.set({ draft: { sourceId: doc.id, ...picked, category, title: doc.file_name } });
      $('popover').hidden = true;
      say('Completa la nota y guarda en el panel lateral.');
    })();
  }));
  return true;
}

function showAnnotation(a, x, y) {
  popover($('popover'), x, y, ...annotationCard(a, action(async () => {
    openPanel();
    await chrome.storage.session.set({ focus: { id: a.id, at: Date.now() } });
    $('popover').hidden = true;
  })));
}

container.addEventListener('mouseup', action((event) => {
  if (offerHighlight() || event.target.closest('.chip')) return;
  const number = Number(event.target.closest('.page')?.dataset.pageNumber);
  const hit = number && hitTest(painted.get(number) || [], textLayerOf(number), event.clientX, event.clientY);
  if (hit) showAnnotation(hit.annotation, event.clientX, event.clientY);
  else $('popover').hidden = true;
}));
$('popover').addEventListener('mousedown', (e) => e.preventDefault());
addEventListener('keyup', (e) => { if (e.shiftKey) offerHighlight(); });
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $('popover').hidden = true;
  // Ctrl+F del navegador solo vería las páginas ya pintadas.
  if (e.key === 'f' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('find').select(); }
});

// ---------- Barra ----------
const clampZoom = (value) => { viewer.currentScale = Math.min(4, Math.max(0.5, value)); };
// Ajustado al ancho hasta que el usuario elige un zoom: así se adapta al abrir el panel lateral.
let fitted = true;
function fit() {
  viewer.currentScaleValue = 'page-width';
  // Deja margen a los lados para los nombres de los labels.
  clampZoom(Math.min(1.4, viewer.currentScale * Math.max(0.5, (container.clientWidth - 190) / container.clientWidth)));
}
const zoomTo = (value) => { fitted = false; clampZoom(value); };
addEventListener('resize', () => { if (pdf && fitted) fit(); });
$('prev').onclick = () => viewer.previousPage();
$('next').onclick = () => viewer.nextPage();
$('pageNumber').onchange = () => { viewer.currentPageNumber = Math.min(Math.max(1, Number($('pageNumber').value) || 1), pdf.numPages); };
$('zoomOut').onclick = () => zoomTo(viewer.currentScale / 1.25);
$('zoomIn').onclick = () => zoomTo(viewer.currentScale * 1.25);
$('openPanel').onclick = openPanel;
$('openPanel').onmousedown = (e) => e.preventDefault(); // no deshace la selección
$('native').onclick = action(toNative);
$('download').onclick = action(async () => {
  const url = URL.createObjectURL(new Blob([await pdf.getData()], { type: 'application/pdf' }));
  h('a', { href: url, download: fileName }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
});

const find = (type, findPrevious = false) => eventBus.dispatch('find', {
  source: window, type, query: $('find').value, caseSensitive: false, entireWord: false,
  highlightAll: true, findPrevious, matchDiacritics: false,
});
$('find').oninput = () => find('');
$('find').onkeydown = (e) => { if (e.key === 'Enter') find('again', e.shiftKey); };
const showCount = ({ matchesCount, state }) => {
  $('findCount').textContent = !$('find').value ? '' : state === 1 ? 'Sin resultados' : `${matchesCount.current}/${matchesCount.total}`;
};
eventBus.on('updatefindmatchescount', showCount);
eventBus.on('updatefindcontrolstate', showCount);

eventBus.on('pagesinit', () => {
  fit();
  if (focus) jumpTo(focus);
});
eventBus.on('pagechanging', (e) => { $('pageNumber').value = e.pageNumber; });
eventBus.on('scalechanging', (e) => { $('zoom').textContent = `${Math.round(e.scale * 100)} %`; });
eventBus.on('textlayerrendered', async (e) => {
  paintPage(e.pageNumber);
  if (e.pageNumber !== viewer.currentPageNumber) return;
  if (!textLayerOf(e.pageNumber)?.textContent.trim()) {
    say('Esta página no tiene texto seleccionable (probablemente es un escaneado). No hay OCR: no se puede subrayar.');
  }
});

// ---------- Cambios y peticiones desde el panel ----------
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.changedAt && pdf) action(loadAnnotations)();
});
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (!pdf || message.openInReader?.sha256 !== sha256) return;
  respond(true);
  chrome.tabs.update(info.tabId, { active: true });
  jumpTo(message.openInReader.annotationId);
});

// ---------- Abrir ----------
function nameFrom(url, headers) {
  const header = Object.entries(headers || {}).find(([k]) => k.toLowerCase() === 'content-disposition')?.[1] || '';
  const raw = header.match(/filename\*=UTF-8''([^;]+)/i)?.[1] || header.match(/filename="?([^";]+)/i)?.[1]
    || new URL(url).pathname.split('/').pop();
  let name = raw || 'documento.pdf';
  try { name = decodeURIComponent(name); } catch (_) { /* se deja como viene */ }
  return name.slice(0, 200);
}

async function start() {
  info = await mimeHandler?.getStreamInfo().catch(() => null);
  if (!info) throw new Error('Esta página solo funciona cuando Chrome abre un PDF.');
  if (info.embedded || !await globalThis.pdfReader.enabled()) {
    await globalThis.pdfReader.apply();
    return toNative();
  }
  fileName = nameFrom(info.originalUrl, info.responseHeaders);
  document.title = fileName;
  $('title').textContent = fileName;
  // El flujo solo se puede leer una vez.
  const data = await (await fetch(info.streamUrl)).arrayBuffer();
  sha256 = await fingerprint(data);
  try {
    pdf = await pdfjs.getDocument({ data }).promise;
  } catch (_) {
    return toNative(); // dañado o con contraseña: que lo gestione Chrome
  }
  say('');

  const { pending } = await chrome.storage.session.get('pending');
  if (pending && pending.url === info.originalUrl.split('#')[0] && Date.now() - pending.at < 60_000) {
    await chrome.storage.session.remove('pending');
    if (pending.sha256 === sha256) focus = pending.annotationId;
    else say('El documento de esta dirección cambió desde que lo anotaste: no se resalta nada. Sus anotaciones se conservan; usa «Elegir el archivo» en el expediente.', 'error');
  }
  // El PDF se muestra aunque los datos fallen.
  const loading = loadAnnotations().catch((e) => say(`Sin anotaciones: ${e.message}`, 'error'));
  if (focus) await loading;
  viewer.setDocument(pdf);
  linkService.setDocument(pdf);
  $('pageCount').textContent = `de ${pdf.numPages}`;
  $('pageNumber').value = 1;
  $('pageNumber').max = pdf.numPages;
}

action(async () => {
  try { await start(); } catch (e) {
    say(e.message, 'error');
    if (info) $('notice').append(' ', h('button', { className: 'btn', textContent: 'Usar el visor de Chrome', onclick: toNative }));
  }
})();
