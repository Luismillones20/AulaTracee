// La extensión sin backend: mismas reglas sobre IndexedDB, en Chrome sin ventana.
// Necesita Playwright: PLAYWRIGHT_PATH=<ruta del paquete playwright> npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scenarios } from '../test-support/scenarios.js';

const PLAYWRIGHT = process.env.PLAYWRIGHT_PATH;
const extension = fileURLToPath(new URL('../../extension', import.meta.url));

test('Connected Reading sin backend (IndexedDB)', { skip: !PLAYWRIGHT && 'define PLAYWRIGHT_PATH', timeout: 180_000 }, async (t) => {
  const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT);
  const profile = mkdtempSync(join(tmpdir(), 'cr-local-'));
  const network = [];
  let ctx;
  let page;
  const start = async () => {
    ctx = await chromium.launchPersistentContext(profile, {
      headless: true, channel: process.env.BROWSER_CHANNEL || 'chrome',
      ignoreDefaultArgs: ['--disable-extensions'], args: ['--enable-unsafe-extension-debugging'],
    });
    ctx.on('request', (r) => { if (/^https?:/.test(r.url())) network.push(r.url()); });
    const cdp = await ctx.browser().newBrowserCDPSession();
    const { id } = await cdp.send('Extensions.loadUnpacked', { path: extension });
    page = await ctx.newPage();
    await page.goto(`chrome-extension://${id}/sidepanel.html`);
  };
  t.after(async () => { await ctx?.close(); rmSync(profile, { recursive: true, force: true }); });
  await start();

  const call = async (path, method = 'GET', body) => {
    const res = await page.evaluate(async ({ path, method, body }) => {
      const { request } = await import('./src/api.js');
      try { return { status: method === 'POST' ? 201 : 200, body: await request(path, { method, body }) }; }
      catch (e) { return { status: e.status || 500, body: { error: e.message } }; }
    }, { path, method, body });
    return { ...res, type: path.includes('format=markdown') ? 'text/markdown' : 'application/json' };
  };
  const restore = (content) => page.evaluate(async (content) => {
    const { importBackup } = await import('./src/services/import.js');
    try { return { report: await importBackup(content) }; } catch (e) { return { error: e.message }; }
  }, content);
  const wipe = () => page.evaluate(async () => {
    const { transaction, STORES, open } = await import('./src/db/database.js');
    const db = await open();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORES, 'readwrite');
      STORES.forEach((name) => tx.objectStore(name).clear());
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    return !!transaction;
  });
  const dump = async () => (await call('/export?format=json')).body;
  const content = ({ exported_at, ...data }) => data;

  await scenarios(t, call);

  await t.test('los datos sobreviven a cerrar el navegador', async () => {
    const before = content(await dump());
    await ctx.close();
    await start();
    assert.deepEqual(content(await dump()), before);
  });

  await t.test('copia y restauración recuperan identificadores, fechas, anclas e historial', async () => {
    const backup = await dump();
    const markdown = (await call('/export?format=markdown')).body;
    const again = await restore(JSON.stringify(backup));
    assert.deepEqual(again.report.added, { sources: 0, annotations: 0, versions: 0, relations: 0 }, 'no duplica');
    assert.deepEqual(again.report.conflicts, []);
    assert.deepEqual(content(await dump()), content(backup));

    await wipe();
    assert.equal((await dump()).annotations.length, 0);
    const { report, error } = await restore(JSON.stringify(backup));
    assert.equal(error, undefined);
    assert.deepEqual(report.added, {
      sources: backup.sources.length, annotations: backup.annotations.length,
      versions: backup.versions.length, relations: backup.relations.length,
    });
    const restored = await dump();
    // El número local de cada cambio de historial se vuelve a asignar.
    const plain = (d) => ({ ...content(d), versions: d.versions.map(({ id, ...v }) => v) });
    assert.deepEqual(plain(restored), plain(backup));
    const body = (md) => md.split('\n').slice(1).join('\n');
    assert.equal(body((await call('/export?format=markdown')).body), body(markdown));
    assert.ok(restored.annotations.some((a) => a.anchor?.rects), 'conserva anclas de PDF');
    assert.doesNotMatch(JSON.stringify(backup), /active_key|destination_key/);
  });

  await t.test('no sobrescribe: lo distinto se conserva y se avisa', async () => {
    const backup = await dump();
    const target = backup.annotations.find((a) => a.category === 'IDEA_CONTEXT');
    await call(`/annotations/${target.id}`, 'PATCH', { note: 'cambiada después de la copia' });
    const { report } = await restore(JSON.stringify(backup));
    assert.equal(report.conflicts.length, 1);
    assert.equal((await call(`/annotations/${target.id}`)).body.note, 'cambiada después de la copia');
  });

  await t.test('una copia inválida o incoherente no escribe nada', async () => {
    const backup = await dump();
    await wipe();
    const broken = (change) => { const copy = structuredClone(backup); change(copy); return JSON.stringify(copy); };
    const cases = [
      'no es json',
      JSON.stringify({ sources: [] }),
      broken((c) => { c.version = 99; }),
      broken((c) => { c.annotations.at(-1).category = 'OTRO'; }),
      broken((c) => { c.sources[0].url = 'javascript:alert(1)'; c.sources[0].kind = 'WEB_PAGE'; }),
      broken((c) => { c.annotations.at(-1).source_id = '00000000-0000-0000-0000-000000000000'; }),
      broken((c) => { c.relations.at(-1).target_annotation_id = '00000000-0000-0000-0000-000000000000'; }),
      // Falla al final, cuando ya se habrían escrito anotaciones: debe deshacerse todo.
      broken((c) => { const r = c.relations.find((x) => !x.ended_at && x.relation_type === 'CONTRADICTS'); r.relation_type = 'SUPPORTS'; }),
    ];
    for (const bad of cases) {
      const result = await restore(bad);
      assert.ok(result.error, bad.slice(0, 80));
      const now = await dump();
      assert.deepEqual([now.sources.length, now.annotations.length, now.relations.length, now.versions.length], [0, 0, 0, 0], result.error);
    }
  });

  await t.test('importa el JSON que exportaba el backend (sin formato ni tipo de fuente)', async () => {
    const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;
    const at = '2026-01-02T03:04:05.123456+00:00';
    const old = {
      exported_at: at,
      sources: [{ id: id(1), url: 'https://antigua.example/a', title: 'Antigua', domain: 'antigua.example', created_at: at }],
      annotations: [{ id: id(2), source_id: id(1), selected_text: 'idea antigua', note: '', category: 'IDEA_CONTEXT', created_at: at, updated_at: at, resolved_at: null }],
      versions: [],
      relations: [],
    };
    assert.equal((await restore(JSON.stringify(old))).report.added.annotations, 1);
    assert.equal((await call(`/annotations/${id(2)}`)).body.created_at, '2026-01-02T03:04:05.123Z');
    // Capturar otra vez la misma página reutiliza la fuente restaurada.
    await call('/annotations', 'POST', { url: 'https://antigua.example/a', selectedText: 'otra', category: 'IDEA_CONTEXT' });
    assert.equal((await dump()).sources.length, 1);
  });

  await t.test('la base de 0.4 y 0.5 se actualiza sin perder los accesos a archivos', async () => {
    const kept = await page.evaluate(async () => {
      const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); r.onblocked = () => {}; });
      const database = await import('./src/db/database.js');
      (await database.open()).close();
      await req(indexedDB.deleteDatabase('connected-reading'));
      const v1 = indexedDB.open('connected-reading', 1);
      v1.onupgradeneeded = () => v1.result.createObjectStore('handles');
      const old = await req(v1);
      await req(old.transaction('handles', 'readwrite').objectStore('handles').put('acceso', 'sha'));
      old.close();
      // Otra copia del módulo, como una vista recién abierta.
      const fresh = await import('./src/db/database.js?2');
      const db = await fresh.open();
      return [db.version, [...db.objectStoreNames].sort(), await req(db.transaction('handles').objectStore('handles').get('sha'))];
    });
    assert.deepEqual(kept, [2, ['annotations', 'handles', 'relations', 'sources', 'versions'], 'acceso']);
  });

  await t.test('no hay ninguna petición de red', () => assert.deepEqual(network, []));
});
