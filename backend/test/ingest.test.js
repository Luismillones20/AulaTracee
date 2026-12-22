import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const TOKEN = 't'.repeat(64);
Object.assign(process.env, { PORT: '0', AULATRACE_TOKEN: TOKEN, AI_PROVIDER: 'none', EXTENSION_ORIGIN: '' });
const { server } = await import('../src/server.js');
const { pool } = await import('../src/db.js');
const { llm } = await import('../src/llm.js');

// Modelo simulado dentro de la prueba: no hay motor de IA ni red externa.
let conceptos = [];
llm.completeJSON = async () => ({ conceptos });

const text = 'La derivada de una función constante es cero en todo punto.';
const good = (name) => ({ name, chunk_ids: ['C0'], exact_quote: 'derivada de una función constante es cero' });

test.after(async () => { server.close(); await pool.end(); });

test('una importación fallida o vacía no deja datos a medias', async (t) => {
  try { await pool.query('SELECT 1'); } catch { return t.skip('Postgres no está en marcha'); }
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const course = randomUUID(); // curso temporal: nunca se tocan los datos del usuario
  const ingest = (extra = {}) => fetch(`http://127.0.0.1:${server.address().port}/courses/${course}/ingest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'prueba', video_url: 'local://prueba', transcript: [{ start_sec: 7, end_sec: 12, content: text }], ...extra }),
  });
  const counts = async () => (await pool.query(
    `SELECT (SELECT count(*) FROM courses WHERE id=$1)::int AS courses,
            (SELECT count(*) FROM lessons WHERE course_id=$1)::int AS lessons,
            (SELECT count(*) FROM chunks ch JOIN lessons l ON l.id=ch.lesson_id WHERE l.course_id=$1)::int AS chunks,
            (SELECT count(*) FROM concepts WHERE course_id=$1)::int AS concepts`, [course])).rows[0];
  try {
    // El segundo concepto lleva un byte NUL: Postgres falla después de guardar lección, chunks y el primero.
    conceptos = [good('Primero'), good('Segundo\u0000')];
    assert.equal((await ingest()).status, 500);
    assert.deepEqual(await counts(), { courses: 0, lessons: 0, chunks: 0, concepts: 0 });

    conceptos = [good('Primero')];
    const ok = await (await ingest()).json();
    assert.equal(ok.concepts_count, 1);
    assert.equal(ok.concepts[0].timestamp_sec, 7);
    assert.equal(ok.concepts[0].visual_ocr, null);
    const saved = await counts();

    conceptos = [];
    const empty = await ingest({ forceReindex: true });
    assert.equal(empty.status, 422);
    assert.deepEqual(await counts(), saved, 'un reindexado vacío no borra nada');

    conceptos = [good('Nuevo\u0000')];
    assert.equal((await ingest({ forceReindex: true })).status, 500);
    assert.deepEqual(await counts(), saved, 'un reindexado fallido no borra nada');

    conceptos = [];
    const none = await (await ingest({ video_url: 'local://sin-conceptos' })).json();
    assert.equal(none.concepts_count, 0);
    assert.match(none.warning, /No se encontraron/);
  } finally {
    await pool.query('DELETE FROM courses WHERE id = $1', [course]);
  }
});
