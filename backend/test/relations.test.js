import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import pg from 'pg';

const backend = new URL('..', import.meta.url);
const TOKEN = 't'.repeat(64);
const DB_URL = dotenv.config({ path: new URL('.env', backend), processEnv: {} }).parsed?.DATABASE_URL
  || 'postgres://postgres:postgres@localhost:5433/aulatrace';

async function withServer(databaseUrl, fn) {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  const { port } = probe.address();
  probe.close();
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: backend,
    env: { ...process.env, PORT: String(port), AULATRACE_TOKEN: TOKEN, AI_PROVIDER: 'none', EXTENSION_ORIGIN: '', DATABASE_URL: databaseUrl },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  const rebuild = (id) => fetch(`${base}/courses/${id}/edges/rebuild`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` } });
  try {
    for (let i = 0; i < 100; i++) {
      if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await fn(rebuild);
  } finally {
    child.kill();
  }
}

test('Relaciones responde 503 sin llegar a la base de datos', () =>
  // Puerto 1: si el endpoint intentara conectarse, fallaría con otro error.
  withServer('postgres://x:x@127.0.0.1:1/x', async (rebuild) => {
    const res = await rebuild(randomUUID());
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /cuando integremos el modelo local/);
  }));

test('Relaciones deja intactos curso, conceptos y aristas', async (t) => {
  const db = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2000 });
  try { await db.connect(); } catch { return t.skip('Postgres no está en marcha'); }
  const [course, lesson, a, b] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const snapshot = async () => (await db.query(
    `SELECT c.name AS course, k.id, k.name, k.exact_quote, k.timestamp_sec, e.id AS edge, e.prerequisite_id, e.justification, e.confidence
       FROM courses c JOIN concepts k ON k.course_id = c.id LEFT JOIN concept_edges e ON e.dependent_id = k.id
      WHERE c.id = $1 ORDER BY k.id`, [course])).rows;
  try {
    // Curso temporal propio: la prueba nunca toca los datos del usuario.
    await db.query('INSERT INTO courses (id, name) VALUES ($1, $2)', [course, 'test-relaciones']);
    await db.query('INSERT INTO lessons (id, course_id, title, video_url, lesson_order) VALUES ($1,$2,$3,$4,1)', [lesson, course, 't', 'local://t']);
    for (const [id, name, sec] of [[a, 'Alfa', 1], [b, 'Beta', 2]]) {
      await db.query('INSERT INTO concepts (id, course_id, lesson_id, name, exact_quote, timestamp_sec) VALUES ($1,$2,$3,$4,$5,$6)', [id, course, lesson, name, name, sec]);
    }
    await db.query('INSERT INTO concept_edges (id, prerequisite_id, dependent_id, justification) VALUES ($1,$2,$3,$4)', [randomUUID(), a, b, 'manual']);
    const before = await snapshot();
    await withServer(DB_URL, async (rebuild) => assert.equal((await rebuild(course)).status, 503));
    assert.deepEqual(await snapshot(), before);
    assert.equal(before.filter((r) => r.edge).length, 1);
  } finally {
    await db.query('DELETE FROM courses WHERE id = $1', [course]);
    await db.end();
  }
});
