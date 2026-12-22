import test from 'node:test';
import assert from 'node:assert/strict';
import { resolverYValidarTimestamp as resolve, extraerConceptos } from '../src/aiService.js';
import { llm } from '../src/llm.js';

const chunks = [
  { id: 'C0', start_sec: 10, end_sec: 14, content: 'La derivada de una función constante es cero,' },
  { id: 'C1', start_sec: 14, end_sec: 19, content: 'porque la función no cambia en ningún punto.' },
  { id: 'C2', start_sec: 40, end_sec: 45, content: 'Si f(x) > 0 entonces la función es positiva.' },
  { id: 'C3', start_sec: 60, end_sec: 65, content: 'La función no es continua en el origen.' },
];
const cite = (exact_quote, chunk_ids = ['C0'], extra = {}) => resolve({ name: 'X', chunk_ids, exact_quote, ...extra }, chunks);

test('cita válida: texto y segundo salen de la transcripción, no del modelo', () => {
  const r = cite('LA DERIVADA   de una funcion constante es cero.', ['C0'], { timestamp_sec: 999, visual_ocr: 'inventado' });
  assert.equal(r.exact_quote, 'La derivada de una función constante es cero,');
  assert.equal(r.timestamp_sec, 10);
  assert.equal(r.visual_ocr, null);
});

test('cita que cruza fragmentos consecutivos citados', () => {
  const r = cite('constante es cero, porque la función', ['C1', 'C0']);
  assert.equal(r.timestamp_sec, 10);
  assert.equal(r.chunk_id, 'C0');
  assert.equal(cite('porque la función no cambia', ['C0', 'C1']).timestamp_sec, 14);
});

test('se rechazan citas inventadas', () => {
  assert.equal(cite('los isótopos tienen distinto número de neutrones'), null);
});

test('se rechazan citas alteradas', () => {
  assert.equal(cite('la derivada de una función constante es siempre uno'), null);
  assert.equal(cite('la derivada de una función constante es uno'), null);
  assert.equal(cite('derivada la de una función constante es cero'), null, 'orden cambiado');
  assert.equal(cite('Si f(x) < 0 entonces la función es positiva', ['C2']), null, 'símbolo cambiado');
  assert.equal(cite('La función es continua en el origen', ['C3']), null, 'negación eliminada');
});

test('se rechazan citas parciales, recortadas o cortas', () => {
  assert.equal(cite('La derivada de una función constante es cero y vale para todo'), null, 'solo el principio es real');
  assert.equal(cite('derivad de una función constant'), null, 'trozos de palabra');
  assert.equal(cite('es cero'), null, 'demasiado corta');
});

test('solo cuentan los fragmentos citados', () => {
  const quote = 'porque la función no cambia';
  assert.equal(cite(quote, ['C0']), null, 'está en otro fragmento');
  assert.equal(cite(quote, ['C9']), null);
  assert.equal(cite(quote, []), null);
  assert.equal(cite(quote, ['C1', 'C3']), null, 'no consecutivos');
  assert.ok(resolve({ name: 'X', chunk_id: 'C1', exact_quote: quote }, chunks));
});

test('subtítulos finos que no coinciden con el fragmento se ignoran', () => {
  const tampered = [{ id: 'C0', start_sec: 5, content: chunks[0].content, items: [{ start_sec: 500, text: 'texto distinto del fragmento' }] }];
  const q = 'derivada de una función constante';
  assert.equal(resolve({ chunk_id: 'C0', exact_quote: q }, tampered).timestamp_sec, 5);
  assert.equal(resolve({ chunk_id: 'C0', exact_quote: 'texto distinto del fragmento' }, tampered), null);
});

test('la extracción admite cero o un concepto y no pide contenido visual', async (t) => {
  const original = { ...llm };
  t.after(() => Object.assign(llm, original));
  let prompt = '';
  let conceptos = [];
  llm.completeJSON = async ({ user }) => { prompt = user; return { conceptos }; };

  const empty = await extraerConceptos({ transcriptChunks: chunks });
  assert.deepEqual(empty.conceptos, []);
  assert.match(empty.warning, /No se encontraron/);
  assert.doesNotMatch(prompt, /visual_ocr|mínimo \d|entre \d+ y \d+/);

  conceptos = [
    { name: 'Derivada de una constante', chunk_ids: ['C0'], exact_quote: 'derivada de una función constante es cero' },
    { name: 'Inventado', chunk_ids: ['C0'], exact_quote: 'esto no se dijo nunca en clase' },
    { name: 'Solo anuncio', chunk_ids: ['C3'], exact_quote: 'La función no es continua en el origen', evidence_type: 'announcement' },
  ];
  const one = await extraerConceptos({ transcriptChunks: chunks });
  assert.deepEqual(one.conceptos.map((c) => c.name), ['Derivada de una constante']);
  assert.equal(one.warning, null);
});

test('si la cita es un anuncio, se re-ancla a una frase literal posterior', async (t) => {
  const original = { ...llm };
  t.after(() => Object.assign(llm, original));
  llm.completeJSON = async () => ({ conceptos: [
    { name: 'Regla de la cadena', chunk_ids: ['C0'], exact_quote: 'vamos a ver la regla de la cadena', evidence_type: 'announcement' },
  ] });
  const r = await extraerConceptos({ transcriptChunks: [
    { start_sec: 5, end_sec: 9, content: 'Hoy vamos a ver la regla de la cadena.' },
    { start_sec: 90, end_sec: 99, content: 'La regla de la cadena se cumple porque derivamos la externa por la interna.' },
  ] });
  assert.equal(r.conceptos.length, 1);
  assert.equal(r.conceptos[0].timestamp_sec, 90);
  assert.ok('La regla de la cadena se cumple porque derivamos la externa por la interna.'.includes(r.conceptos[0].exact_quote));
});
