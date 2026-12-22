import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../extension/sidepanel.js', import.meta.url), 'utf-8');
const IDLE = 'Listo para indexar.';
const wait = () => new Promise((r) => setTimeout(r, 30));

// Ejecuta el panel real con DOM, chrome y backend simulados: sin red ni token real.
async function openPanel() {
  const els = {};
  const el = (id) => els[id] ||= {
    textContent: id === 'indexStatus' ? IDLE : '', innerHTML: '', value: '', open: false, on: {},
    classList: { add() {}, remove() {} }, addEventListener(t, f) { this.on[t] = f; },
  };
  const store = {};
  const backend = { down: false, graphFails: false };
  const fetch = async (url, opt = {}) => {
    if (backend.down) throw new Error('Failed to fetch');
    const path = new URL(url).pathname;
    let status = path === '/health' || opt.headers?.Authorization === 'Bearer ficticio' ? 200 : 401;
    if (status === 200 && backend.graphFails && path.endsWith('/graph')) status = 500;
    const body = status === 200
      ? { mode: 'mock', courses: [{ id: 'c1', name: 'demo' }], nodes: [], edges: [], lessons: [] }
      : { error: status === 401 ? 'Token ausente o incorrecto.' : 'Error al obtener grafo' };
    return { ok: status === 200, status, json: async () => body };
  };
  vm.runInNewContext(source, {
    fetch, console, URL, setTimeout, setInterval, clearInterval,
    localStorage: { getItem: () => null },
    document: { getElementById: el },
    window: { AulaTraceGraph: { render() {} } },
    chrome: {
      runtime: { sendMessage: async () => ({ recording: false }) },
      storage: { local: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) } },
    },
  });
  await wait();
  const save = async (token = 'ficticio') => {
    el('apiToken').value = token;
    await els.btnSaveToken.on.click();
    await wait();
  };
  return { el, els, backend, save };
}

test('abrir sin token → guardar token → cargar grafo → desaparece el aviso', async () => {
  const p = await openPanel();
  assert.equal(p.els.indexStatus.textContent, 'Pega tu token para conectar');
  assert.equal(p.els.tokenCard.open, true);
  await p.save();
  assert.equal(p.els.indexStatus.textContent, IDLE);
  assert.equal(p.els.tokenStatus.textContent, 'Token guardado y aceptado.');
  assert.equal(p.els.graphMeta.textContent.startsWith('0 concepto'), true);
  assert.equal(p.els.tokenCard.open, false);
});

test('no anuncia éxito si el grafo falla', async () => {
  const p = await openPanel();
  p.backend.graphFails = true;
  await p.save();
  assert.doesNotMatch(p.els.tokenStatus.textContent, /aceptado/);
  assert.match(p.els.indexStatus.textContent, /Error conectando al backend/);
  assert.equal(p.els.tokenCard.open, true);
});

test('un token incorrecto muestra error, no éxito', async () => {
  const p = await openPanel();
  await p.save('otro');
  assert.match(p.els.tokenStatus.textContent, /Token ausente o incorrecto/);
  assert.match(p.els.indexStatus.textContent, /Error conectando al backend: Token ausente o incorrecto/);
});

test('cargar el grafo no borra otros mensajes', async () => {
  const p = await openPanel();
  await p.save();
  p.els.indexStatus.textContent = 'Indexado correctamente.';
  await p.save();
  assert.equal(p.els.indexStatus.textContent, 'Indexado correctamente.');
});

test('con el backend caído se informa la conexión, no se pide el token', async () => {
  const p = await openPanel();
  p.backend.down = true;
  await p.save();
  assert.doesNotMatch(p.els.tokenStatus.textContent, /aceptado/);
  assert.equal(p.els.indexStatus.textContent, 'Error conectando al backend: Failed to fetch');
});
