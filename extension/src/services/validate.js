// Validación de entradas. La comparten la captura, los lectores y la importación de copias.
export const CATEGORIES = ['IDEA_CONTEXT', 'SUPPORTS', 'CONTRADICTS', 'OPEN_QUESTION'];
export const RELATION_TYPES = ['EXPANDS', 'CONTRADICTS', 'SUPPORTS', 'EXEMPLIFIES', 'DEPENDS_ON', 'RELATED_TO'];

export const httpError = (message, status = 400) => Object.assign(new Error(message), { status });

export function text(value, name, max, { required = false } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw httpError(`${name} debe ser texto`);
  const clean = value.replaceAll('\u0000', '').trim();
  if (required && !clean) throw httpError(`${name} es obligatorio`);
  if (clean.length > max) throw httpError(`${name} supera ${max} caracteres`);
  return clean;
}

export function oneOf(value, list, name) {
  if (!list.includes(value)) throw httpError(`${name} debe ser uno de: ${list.join(', ')}`);
  return value;
}

export function uuid(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw httpError('Identificador inválido');
  }
  return value.toLowerCase();
}

export const integer = (value, name, min, max) => {
  if (!Number.isInteger(value) || value < min || value > max) throw httpError(`${name} debe ser un entero entre ${min} y ${max}`);
  return value;
};

export function webUrl(value) {
  let url;
  try { url = new URL(text(value, 'url', 4000, { required: true })); } catch (e) { throw e.status ? e : httpError('url inválida'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw httpError('Solo se admiten páginas http o https');
  url.hash = url.hash.split(':~:')[0].replace(/^#$/, ''); // quita el resaltado "#:~:text=" de Chrome
  return url;
}

export function sha256(value) {
  if (!/^[0-9a-f]{64}$/.test(value)) throw httpError('sha256 inválido');
  return value;
}

export function anchor(value, pageCount) {
  if (!value || typeof value !== 'object') throw httpError('anchor es obligatorio en un PDF');
  const rect = (r) => Array.isArray(r) && r.length === 4 && r.every((n) => Number.isFinite(n) && n >= 0 && n <= 1);
  if (!Array.isArray(value.rects) || !value.rects.length || value.rects.length > 500 || !value.rects.every(rect)) {
    throw httpError('anchor.rects debe ser una lista de rectángulos entre 0 y 1');
  }
  const context = (s) => (typeof s === 'string' ? s.replaceAll('\u0000', '').slice(0, 200) : '');
  return {
    page: integer(value.page, 'anchor.page', 1, pageCount),
    start: integer(value.start, 'anchor.start', 0, 10_000_000),
    rects: value.rects,
    prefix: context(value.prefix),
    suffix: context(value.suffix),
  };
}

export const documentMetadata = (value) => Object.fromEntries(['title', 'author', 'subject']
  .map((k) => [k, text(value?.[k], `metadata.${k}`, 1000)]).filter(([, v]) => v));
