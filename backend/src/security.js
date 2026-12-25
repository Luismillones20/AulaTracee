import cors from 'cors';
import { createHash, timingSafeEqual } from 'crypto';

const sha = (v) => createHash('sha256').update(v).digest();

// CORS solo para la extensión + token obligatorio en todo salvo /health.
export function security({ token, extensionOrigin = '' } = {}) {
  if (!token || token.length < 32) {
    throw new Error('Falta CONNECTED_READING_TOKEN (mínimo 32 caracteres) en backend/.env. Genera uno con: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  }
  const expected = sha(`Bearer ${token}`);
  // Sin EXTENSION_ORIGIN se admite cualquier extensión; el token sigue siendo obligatorio.
  const allowed = (origin) => (extensionOrigin
    ? origin === extensionOrigin
    : origin.startsWith('chrome-extension://'));

  return [
    // Un origen web se rechaza, no solo se queda sin cabeceras: así el handler nunca se ejecuta.
    (req, res, next) => {
      const { origin } = req.headers;
      if (origin && !allowed(origin)) return res.status(403).json({ error: 'Origen no permitido' });
      next();
    },
    cors(),
    (req, res, next) => {
      if (req.method === 'GET' && req.path === '/health') return next();
      if (timingSafeEqual(sha(req.headers.authorization || ''), expected)) return next();
      res.status(401).json({ error: 'Token ausente o incorrecto. Pégalo en el panel de Connected Reading.' });
    },
  ];
}
