import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { spawnSync } from 'node:child_process';

// Ninguna conexión puede salir de este proceso, venga de fetch o de cualquier librería.
let attempts = 0;
net.Socket.prototype.connect = function blocked() { attempts++; throw new Error('conexión no permitida'); };
globalThis.fetch = async () => { attempts++; throw new Error('conexión no permitida'); };

// Claves falsas a propósito: su presencia no debe activar nada.
const fakeKeys = { OPENAI_API_KEY: 'falsa', GEMINI_API_KEY: 'falsa', GOOGLE_API_KEY: 'falsa', GROQ_API_KEY: 'falsa', ANTHROPIC_API_KEY: 'falsa' };
Object.assign(process.env, fakeKeys, { AI_PROVIDER: 'none' });

const ai = await import('../src/aiService.js');
const chunks = [{ start_sec: 0, end_sec: 30, content: 'La derivada es la pendiente de la recta tangente.' }];
const concepts = [
  { id: 'a', name: 'Derivada', lesson_order: 1, timestamp_sec: 1 },
  { id: 'b', name: 'Regla de la derivada compuesta', lesson_order: 2, timestamp_sec: 2 },
];

test('ninguna función de IA abre conexiones', async () => {
  assert.equal(ai.mode(), 'mock');
  await assert.rejects(ai.transcribirAudioConWhisper(Buffer.from('x')), /modelo local/);
  await assert.rejects(ai.extraerConceptos({ transcriptChunks: chunks }), /modelo local/);
  assert.equal((await ai.detectarRelaciones({ concepts })).mode, 'deterministic');
  assert.ok((await ai.generarPregunta({ name: 'Derivada' })).question);
  const turn = await ai.evaluarTurnoAgentico({ concepto: { name: 'Derivada' }, question: '?', studentAnswer: 'pendiente' });
  assert.equal(turn.mode, 'mock');
  await ai.evaluateAnswer({ question: '?', studentAnswer: 'x', conceptName: 'Derivada' });
  assert.equal(attempts, 0);
});

test('cualquier AI_PROVIDER distinto de none impide arrancar', () => {
  const run = (value) => spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./src/llm.js')"], {
    cwd: new URL('..', import.meta.url), env: { ...process.env, AI_PROVIDER: value }, encoding: 'utf-8',
  });
  for (const value of ['openai', 'gemini', 'groq', 'anthropic', 'auto', 'OpenAI ']) {
    const r = run(value);
    assert.notEqual(r.status, 0, value);
    assert.match(r.stderr, /no está permitido/);
  }
  for (const value of ['none', ' NONE ', '']) assert.equal(run(value).status, 0, value);
});

test('el código no contiene proveedores externos, sus librerías ni sus claves', () => {
  const banned = /openai|gemini|groq|anthropic|generativelanguage|generativeai|genai|\bcohere\b|\bmistral\b|openrouter|huggingface|_API_KEY/i;
  const files = ['../src', '../../extension'].flatMap((dir) => {
    const base = new URL(`${dir}/`, import.meta.url);
    return fs.readdirSync(base, { recursive: true }).filter((f) => /\.(js|html|json)$/.test(f)).map((f) => new URL(f, base));
  });
  assert.ok(files.length > 5);
  for (const file of files) assert.doesNotMatch(fs.readFileSync(file, 'utf-8'), banned, file.pathname);
});

test('package.json y el lockfile no incluyen librerías de IA', () => {
  const sdk = /@google\/genai|@google\/generative-ai|"(node_modules\/)?openai"|groq-sdk|@anthropic-ai|cohere-ai|@mistralai/;
  for (const file of ['../package.json', '../package-lock.json']) {
    assert.doesNotMatch(fs.readFileSync(new URL(file, import.meta.url), 'utf-8'), sdk, file);
  }
});
