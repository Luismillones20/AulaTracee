import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const file = (name) => new URL(`../../extension/${name}`, import.meta.url);
const read = (name) => fs.readFileSync(file(name), 'utf-8');

test('manifest MV3 con archivos existentes y permisos mínimos', () => {
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.manifest_version, 3);
  for (const name of [manifest.background.service_worker, manifest.side_panel.default_path]) assert.ok(fs.existsSync(file(name)), name);
  assert.equal(manifest.host_permissions, undefined, 'no habla con ningún servidor');
  assert.equal(manifest.content_scripts, undefined);
});

test('el código de la extensión no depende de un servidor', () => {
  const scripts = fs.readdirSync(file('.'), { recursive: true })
    .filter((n) => /\.(js|html|json)$/.test(n) && !n.startsWith('vendor'));
  for (const name of scripts) assert.doesNotMatch(read(name), /localhost|Authorization|Bearer|\bfetch\(['"`]http/, name);
});

test('el visor PDF solo toma documentos abiertos directamente, no los incrustados', () => {
  const { mime_types_handler: handlers } = JSON.parse(read('manifest.json'));
  assert.deepEqual(handlers, { 'application/pdf': { handler_url: 'reader.html' } });
  assert.ok(fs.existsSync(file('reader.html')));
});

test('la preferencia del visor PDF está activa por defecto y se reaplica tal como se guardó', async () => {
  const stored = {};
  const applied = [];
  const context = vm.createContext({
    chrome: { storage: { local: { get: async () => stored, set: async (v) => Object.assign(stored, v) } } },
    browser: { mimeHandler: { setMimeHandlerOptions: async (type, options) => applied.push([type, options.enabled]) } },
  });
  vm.runInContext(read('mime.js'), context);
  await context.pdfReader.apply();
  await context.pdfReader.set(false);
  await context.pdfReader.apply();
  assert.deepEqual(applied, [['application/pdf', true], ['application/pdf', false], ['application/pdf', false]]);
});

async function capture({ injected, info = {} }) {
  let click;
  const saved = [];
  const event = { addListener() {} };
  vm.runInNewContext(read('background.js'), {
    console,
    importScripts() {},
    chrome: {
      runtime: { onInstalled: event, onStartup: event },
      contextMenus: { onClicked: { addListener: (f) => { click = f; } } },
      sidePanel: { setPanelBehavior() {}, open: async () => {} },
      scripting: { executeScript: async () => { if (injected === null) throw new Error('bloqueada'); return [{ result: injected }]; } },
      storage: { session: { set: async (v) => saved.push(v) } },
    },
  });
  await click({ menuItemId: 'connected-reading-save', selectionText: 'una sola línea', pageUrl: 'https://example.org/', ...info }, { id: 1, title: 'Página' });
  return saved.map((s) => ({ ...s.draft }));
}

test('la selección queda como borrador con título y URL', async () => {
  assert.deepEqual(await capture({ injected: 'dos\nlíneas' }), [{ selectedText: 'dos\nlíneas', url: 'https://example.org/', title: 'Página' }]);
});

test('en páginas protegidas usa selectionText', async () => {
  assert.equal((await capture({ injected: null }))[0].selectedText, 'una sola línea');
});

test('ignora otros menús', async () => {
  assert.deepEqual(await capture({ injected: 'x', info: { menuItemId: 'otro' } }), []);
});
