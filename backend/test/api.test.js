// Integración contra PostgreSQL real, en una base temporal que se crea y se borra aquí.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { scenarios } from '../test-support/scenarios.js';

const ADMIN = process.env.TEST_ADMIN_URL || 'postgres://postgres:postgres@127.0.0.1:5433/postgres';
const DB = `connected_reading_test_${process.pid}`;
const admin = new pg.Client({ connectionString: ADMIN });
const reachable = await admin.connect().then(() => true, () => false);
const sql = (name) => readFileSync(new URL(`../../db/migrations/${name}`, import.meta.url), 'utf-8');

test('API de Connected Reading', { skip: !reachable && 'PostgreSQL no disponible' }, async (t) => {
  await admin.query(`CREATE DATABASE ${DB}`);
  const url = new URL(ADMIN);
  url.pathname = `/${DB}`;
  const TOKEN = 'b'.repeat(64);
  Object.assign(process.env, { DATABASE_URL: url.href, PORT: '0', CONNECTED_READING_TOKEN: TOKEN, EXTENSION_ORIGIN: '' });
  const { pool } = await import('../src/db.js');
  let server;
  t.after(async () => {
    server?.close();
    await pool.end();
    await admin.query(`DROP DATABASE ${DB} WITH (FORCE)`);
    await admin.end();
  });

  await t.test('004 no convierte ni pierde labels antiguos', async () => {
    await pool.query(sql('003_connected_reading.sql'));
    await pool.query(`INSERT INTO sources (url, domain) VALUES ('https://viejo.example/', 'viejo.example')`);
    await pool.query(`INSERT INTO annotations (source_id, selected_text, category) SELECT id, 'antiguo', 'STUDY' FROM sources`);
    await assert.rejects(pool.query(sql('004_semantic_labels.sql')), /labels antiguos/);
    await pool.query('ROLLBACK');
    assert.deepEqual((await pool.query('SELECT category FROM annotations')).rows, [{ category: 'STUDY' }]);
    await pool.query('DELETE FROM annotations; DELETE FROM sources');
  });

  await t.test('migrate aplica solo lo pendiente, sin repetir 003 ni tocar datos', async () => {
    await pool.query(`INSERT INTO sources (url, domain) VALUES ('https://previa.example/', 'previa.example')`);
    const run = () => execFileSync(process.execPath, ['src/migrate.js'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf-8' });
    const first = run();
    assert.match(first, /004_semantic_labels/);
    assert.doesNotMatch(first, /003_/);
    assert.match(first, /006_pdf_documents/);
    assert.doesNotMatch(run(), /aplicada/);
    assert.deepEqual((await pool.query('SELECT url, kind FROM sources')).rows, [{ url: 'https://previa.example/', kind: 'WEB_PAGE' }]);
    await pool.query('DELETE FROM sources');
  });

  ({ server } = await import('../src/server.js'));
  if (!server.listening) await new Promise((r) => server.once('listening', r));

  const call = async (path, method = 'GET', body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : body && JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, type: res.headers.get('content-type'), body: text.startsWith('{') ? JSON.parse(text) : text };
  };
  await scenarios(t, call, { pool });
});
