import 'dotenv/config';
import express from 'express';
import { security } from './security.js';
import { routes } from './routes.js';

const app = express();
const PORT = parseInt(process.env.PORT || '3003', 10);

app.use(security({
  // AULATRACE_TOKEN: nombre anterior, admitido para no obligar a editar .env.
  token: process.env.CONNECTED_READING_TOKEN || process.env.AULATRACE_TOKEN,
  extensionOrigin: process.env.EXTENSION_ORIGIN,
}));
app.use(express.json({ limit: '200kb' }));
app.get('/health', (_req, res) => res.json({ ok: true, service: 'connected-reading-backend' }));
app.use(routes);

app.use((_req, res) => res.status(404).json({ error: 'Ruta no encontrada' }));
app.use((err, _req, res, _next) => {
  // 23514: las reglas de label y relación que valida la base.
  const status = err.status
    || { 23503: 404, 23505: 409, 23514: 409 }[err.code]
    || 500;
  if (status === 500) console.error(err);
  const message = (err.constraint === 'uq_relations_one_destination'
    && 'Ya tiene una idea de destino: cámbiala desde la anotación')
    || { 23503: 'La anotación indicada no existe', 23505: 'Esa relación ya existe' }[err.code]
    || (status === 500 ? 'Error interno' : err.message);
  res.status(status).json({ error: message });
});

export const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`Connected Reading escuchando en http://localhost:${server.address().port}`);
});
