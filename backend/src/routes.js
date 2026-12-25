// Rutas y validación de entrada. El SQL vive en service.js.
import { Router } from 'express';
import * as service from './service.js';
import { httpError as bad } from './errors.js';
import { buildDossiers, onlyDossier, summary, toReferences } from './dossier.js';
import { toMarkdown } from './markdown.js';

export const CATEGORIES = ['IDEA_CONTEXT', 'SUPPORTS', 'CONTRADICTS', 'OPEN_QUESTION'];
export const RELATION_TYPES = ['EXPANDS', 'CONTRADICTS', 'SUPPORTS', 'EXEMPLIFIES', 'DEPENDS_ON', 'RELATED_TO'];

function text(value, name, max, { required = false } = {}) {
  if (value === undefined || value === null) value = '';
  // Postgres rechaza el byte nulo.
  if (typeof value !== 'string') throw bad(`${name} debe ser texto`);
  const clean = value.replaceAll('\u0000', '').trim();
  if (required && !clean) throw bad(`${name} es obligatorio`);
  if (clean.length > max) throw bad(`${name} supera ${max} caracteres`);
  return clean;
}

function oneOf(value, list, name) {
  if (!list.includes(value)) throw bad(`${name} debe ser uno de: ${list.join(', ')}`);
  return value;
}

function uuid(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw bad('Identificador inválido');
  }
  return value;
}

function webUrl(value) {
  let url;
  try { url = new URL(text(value, 'url', 4000, { required: true })); } catch (e) { throw e.status ? e : bad('url inválida'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw bad('Solo se admiten páginas http o https');
  url.hash = url.hash.split(':~:')[0].replace(/^#$/, ''); // quita el resaltado "#:~:text=" de Chrome
  return url;
}

async function existing(id) {
  const annotation = await service.getAnnotation(uuid(id));
  if (!annotation) throw bad('Anotación no encontrada', 404);
  return annotation;
}

const handle = (fn) => (req, res, next) => fn(req, res).catch(next);

export const routes = Router();

routes.get('/sources', handle(async (_req, res) => res.json({ sources: await service.listSources() })));

routes.get('/annotations', handle(async (req, res) => {
  const category = req.query.category ? oneOf(req.query.category, CATEGORIES, 'category') : null;
  const q = text(req.query.q, 'q', 200);
  res.json({ annotations: await service.listAnnotations({ category, q }) });
}));

const integer = (value, name, min, max) => {
  if (!Number.isInteger(value) || value < min || value > max) throw bad(`${name} debe ser un entero entre ${min} y ${max}`);
  return value;
};

function anchor(value, pageCount) {
  if (!value || typeof value !== 'object') throw bad('anchor es obligatorio en un PDF');
  const rect = (r) => Array.isArray(r) && r.length === 4 && r.every((n) => Number.isFinite(n) && n >= 0 && n <= 1);
  if (!Array.isArray(value.rects) || !value.rects.length || value.rects.length > 500 || !value.rects.every(rect)) {
    throw bad('anchor.rects debe ser una lista de rectángulos entre 0 y 1');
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

async function document(id) {
  const found = await service.getDocument(uuid(id));
  if (!found) throw bad('Documento no encontrado', 404);
  return found;
}

// Solo se registran los datos del archivo: el PDF no sale del equipo del usuario.
routes.post('/documents', handle(async (req, res) => {
  const body = req.body || {};
  if (!/^[0-9a-f]{64}$/.test(body.sha256)) throw bad('sha256 inválido');
  const fileName = text(body.fileName, 'fileName', 500, { required: true });
  const metadata = Object.fromEntries(['title', 'author', 'subject']
    .map((k) => [k, text(body.metadata?.[k], `metadata.${k}`, 1000)]).filter(([, v]) => v));
  res.status(201).json(await service.saveDocument({
    sha256: body.sha256,
    fileName,
    byteSize: integer(body.byteSize, 'byteSize', 1, Number.MAX_SAFE_INTEGER),
    pageCount: integer(body.pageCount, 'pageCount', 1, 100_000),
    title: metadata.title || fileName,
    metadata,
  }));
}));

routes.get('/documents', handle(async (_req, res) => res.json({ documents: await service.listDocuments() })));

routes.get('/documents/:id', handle(async (req, res) => {
  const found = await document(req.params.id);
  res.json({ document: found, annotations: await service.listDocumentAnnotations(found.id) });
}));

routes.post('/annotations', handle(async (req, res) => {
  const body = req.body || {};
  const source = body.sourceId ? await document(body.sourceId) : null;
  const url = source ? null : webUrl(body.url);
  const category = oneOf(body.category, CATEGORIES, 'category');
  const ideaId = body.ideaId ? uuid(body.ideaId) : null;
  if (!ideaId && (category === 'SUPPORTS' || category === 'CONTRADICTS')) throw bad('Selecciona la idea a la que se refiere');
  if (ideaId && category === 'IDEA_CONTEXT') throw bad('Una Idea / Contexto no se vincula como evidencia');
  const fields = {
    selectedText: text(body.selectedText, 'selectedText', 20000, { required: true }),
    note: text(body.note, 'note', 10000),
    category,
    ideaId,
  };
  const id = source
    ? await service.createPdfAnnotation({ ...fields, sourceId: source.id, anchor: anchor(body.anchor, source.page_count) })
    : await service.createAnnotation({ ...fields, url: url.href, domain: url.hostname, title: text(body.title, 'title', 1000) });
  res.status(201).json(await service.getAnnotation(id));
}));

routes.get('/annotations/:id', handle(async (req, res) => res.json(await existing(req.params.id))));

routes.patch('/annotations/:id', handle(async (req, res) => {
  const { note, category, ideaId, resolved } = req.body || {};
  if ([note, category, ideaId, resolved].every((v) => v === undefined)) throw bad('Envía note, category, ideaId o resolved');
  if (resolved !== undefined && typeof resolved !== 'boolean') throw bad('resolved debe ser true o false');
  await existing(req.params.id);
  await service.updateAnnotation(req.params.id.toLowerCase(), {
    note: note === undefined ? null : text(note, 'note', 10000),
    category: category === undefined ? null : oneOf(category, CATEGORIES, 'category'),
    ideaId: ideaId === undefined || ideaId === null ? ideaId : uuid(ideaId).toLowerCase(),
    resolved: resolved ?? null,
  });
  res.json(await service.getAnnotation(req.params.id));
}));

routes.get('/annotations/:id/versions', handle(async (req, res) => {
  await existing(req.params.id);
  res.json({ versions: await service.listVersions(req.params.id) });
}));

routes.get('/relations', handle(async (_req, res) => res.json({ relations: await service.listRelations() })));

routes.post('/relations', handle(async (req, res) => {
  const { sourceId, targetId, type } = req.body || {};
  if (uuid(sourceId).toLowerCase() === uuid(targetId).toLowerCase()) throw bad('Una anotación no puede relacionarse consigo misma');
  res.status(201).json(await service.createRelation(sourceId, targetId, oneOf(type, RELATION_TYPES, 'type')));
}));

routes.get('/graph', handle(async (_req, res) => {
  const [nodes, edges] = await Promise.all([service.listAnnotations(), service.listRelations()]);
  res.json({ nodes, edges });
}));

routes.get('/ideas', handle(async (_req, res) => {
  res.json({ ideas: buildDossiers(await service.exportData()).map(summary) });
}));

async function dossier(id) {
  const data = await service.exportData();
  const found = buildDossiers(data).find((d) => d.idea.id === uuid(id).toLowerCase());
  if (!found) throw bad('Idea no encontrada', 404);
  return { data, found };
}

routes.get('/ideas/:id', handle(async (req, res) => {
  const { data, found } = await dossier(req.params.id);
  // Incluye las anotaciones retiradas que la cronología aún menciona.
  res.json({ ...found, annotations: onlyDossier(data, found).annotations });
}));

routes.get('/export', handle(async (req, res) => {
  const format = oneOf(req.query.format || 'json', ['json', 'markdown'], 'format');
  let data;
  let dossiers;
  if (req.query.idea) {
    const one = await dossier(req.query.idea);
    data = onlyDossier(one.data, one.found);
    dossiers = [one.found];
  } else {
    data = await service.exportData();
    dossiers = buildDossiers(data);
  }
  if (format === 'markdown') return res.type('text/markdown').send(toMarkdown(data, dossiers, { single: !!req.query.idea }));
  res.json({ ...data, dossiers: dossiers.map(toReferences) });
}));
