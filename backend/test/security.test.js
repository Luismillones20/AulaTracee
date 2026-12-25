import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { security } from '../src/security.js';

const TOKEN = 'a'.repeat(64);

async function withApp(options, fn) {
  const app = express();
  let hits = 0;
  app.use(security(options));
  app.get('/health', (_q, r) => r.json({ ok: true }));
  app.all('/annotations', (_q, r) => { hits++; r.json({ ok: true }); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const call = (path, init) => fetch(`http://127.0.0.1:${server.address().port}${path}`, init);
  try { await fn(call, () => hits); } finally { server.close(); }
}

const auth = { Authorization: `Bearer ${TOKEN}` };

test('sin token configurado no arranca', () => {
  assert.throws(() => security({}), /CONNECTED_READING_TOKEN/);
  assert.throws(() => security({ token: 'corto' }), /CONNECTED_READING_TOKEN/);
});

test('exige token salvo en GET /health', () => withApp({ token: TOKEN }, async (call, hits) => {
  assert.equal((await call('/health')).status, 200);
  assert.equal((await call('/annotations')).status, 401);
  assert.equal((await call('/annotations', { headers: { Authorization: 'Bearer malo' } })).status, 401);
  assert.equal((await call('/annotations', { method: 'DELETE' })).status, 401);
  assert.equal(hits(), 0);
  assert.equal((await call('/annotations', { headers: auth })).status, 200);
}));

test('un sitio web se rechaza aunque tenga el token', () => withApp({ token: TOKEN }, async (call, hits) => {
  for (const origin of ['https://evil.example', 'null', 'http://localhost:3000']) {
    const res = await call('/annotations', { method: 'POST', headers: { ...auth, Origin: origin } });
    assert.equal(res.status, 403, origin);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  }
  assert.equal(hits(), 0);
}));

test('la extensión pasa CORS, incluido el preflight', () => withApp({ token: TOKEN }, async (call) => {
  const origin = 'chrome-extension://abc';
  const pre = await call('/annotations', { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'DELETE' } });
  assert.equal(pre.status, 204);
  assert.equal((await call('/annotations', { headers: { ...auth, Origin: origin } })).status, 200);
}));

test('EXTENSION_ORIGIN limita a una sola extensión', () => withApp({ token: TOKEN, extensionOrigin: 'chrome-extension://mia' }, async (call) => {
  assert.equal((await call('/annotations', { headers: { ...auth, Origin: 'chrome-extension://otra' } })).status, 403);
  assert.equal((await call('/annotations', { headers: { ...auth, Origin: 'chrome-extension://mia' } })).status, 200);
}));
