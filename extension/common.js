// Compartido por el panel lateral y el lector.
const LABELS = { IDEA_CONTEXT: 'Idea / Contexto', SUPPORTS: 'Respalda', CONTRADICTS: 'Contradice', OPEN_QUESTION: 'Pregunta abierta' };

const $ = (id) => document.getElementById(id);

// Todo el contenido entra como texto: lo capturado viene de documentos ajenos.
function h(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
// Procedencia legible de una anotación web o PDF.
const origin = (a) => (a.kind === 'PDF_DOCUMENT' ? `${a.file_name} · pág. ${a.anchor.page}` : a.domain);

// Los datos viven en la extensión (IndexedDB): no hay servidor.
async function api(path, { method = 'GET', body, raw = false } = {}) {
  const { request } = await import('./src/api.js');
  const result = await request(path, { method, body });
  // Avisa a las demás vistas de que los datos cambiaron.
  if (method !== 'GET') await chrome.storage.local.set({ changedAt: Date.now() });
  return raw && typeof result !== 'string' ? JSON.stringify(result, null, 2) : result;
}
