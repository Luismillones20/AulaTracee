// Las operaciones del producto, resueltas en la propia extensión sobre IndexedDB.
// Conserva las rutas que usaba la interfaz, así todas las vistas comparten validación y reglas.
import * as repo from './db/repository.js';
import { buildDossiers, onlyDossier, summary } from './services/dossier.js';
import { exportAll } from './services/export.js';
import * as v from './services/validate.js';

async function existing(id) {
  const found = await repo.getAnnotation(v.uuid(id));
  if (!found) throw v.httpError('Anotación no encontrada', 404);
  return found;
}

async function document(id) {
  const found = await repo.getDocument(v.uuid(id));
  if (!found) throw v.httpError('Documento no encontrado', 404);
  return found;
}

function createDocument(body) {
  const sha256 = v.sha256(body.sha256);
  const fileName = v.text(body.fileName, 'fileName', 500, { required: true });
  const metadata = v.documentMetadata(body.metadata);
  return repo.saveDocument({
    sha256,
    fileName,
    byteSize: v.integer(body.byteSize, 'byteSize', 1, Number.MAX_SAFE_INTEGER),
    pageCount: v.integer(body.pageCount, 'pageCount', 1, 100_000),
    title: metadata.title || fileName,
    metadata,
  });
}

async function createAnnotation(body) {
  const source = body.sourceId ? await document(body.sourceId) : null;
  const url = source ? null : v.webUrl(body.url);
  const category = v.oneOf(body.category, v.CATEGORIES, 'category');
  const ideaId = body.ideaId ? v.uuid(body.ideaId) : null;
  if (!ideaId && (category === 'SUPPORTS' || category === 'CONTRADICTS')) throw v.httpError('Selecciona la idea a la que se refiere');
  if (ideaId && category === 'IDEA_CONTEXT') throw v.httpError('Una Idea / Contexto no se vincula como evidencia');
  const fields = {
    selectedText: v.text(body.selectedText, 'selectedText', 20000, { required: true }),
    note: v.text(body.note, 'note', 10000),
    category,
    ideaId,
  };
  return source
    ? repo.createPdfAnnotation({ ...fields, sourceId: source.id, anchor: v.anchor(body.anchor, source.page_count) })
    : repo.createAnnotation({ ...fields, url: url.href, domain: url.hostname, title: v.text(body.title, 'title', 1000) });
}

async function updateAnnotation(id, { note, category, ideaId, resolved }) {
  if ([note, category, ideaId, resolved].every((x) => x === undefined)) throw v.httpError('Envía note, category, ideaId o resolved');
  if (resolved !== undefined && typeof resolved !== 'boolean') throw v.httpError('resolved debe ser true o false');
  await existing(id);
  return repo.updateAnnotation(id.toLowerCase(), {
    note: note === undefined ? null : v.text(note, 'note', 10000),
    category: category === undefined ? null : v.oneOf(category, v.CATEGORIES, 'category'),
    ideaId: ideaId === undefined || ideaId === null ? ideaId : v.uuid(ideaId),
    resolved: resolved ?? null,
  });
}

async function route(method, pathname, query, body) {
  const [, resource, id, sub] = pathname.split('/');
  switch (`${method} ${resource}${id ? '/:id' : ''}${sub ? `/${sub}` : ''}`) {
    case 'GET sources': return { sources: await repo.listSources() };
    case 'GET annotations': {
      const category = query.get('category') ? v.oneOf(query.get('category'), v.CATEGORIES, 'category') : null;
      return { annotations: await repo.listAnnotations({ category, q: v.text(query.get('q'), 'q', 200) }) };
    }
    case 'POST annotations': return createAnnotation(body);
    case 'GET annotations/:id': return existing(id);
    case 'PATCH annotations/:id': return updateAnnotation(id, body);
    case 'GET annotations/:id/versions': await existing(id); return { versions: await repo.listVersions(id.toLowerCase()) };
    case 'GET documents': return { documents: await repo.listDocuments() };
    case 'POST documents': return createDocument(body);
    case 'GET documents/:id': {
      const found = await document(id);
      return { document: found, annotations: await repo.listDocumentAnnotations(found.id) };
    }
    case 'GET relations': return { relations: await repo.listRelations() };
    case 'POST relations': {
      const sourceId = v.uuid(body.sourceId);
      const targetId = v.uuid(body.targetId);
      if (sourceId === targetId) throw v.httpError('Una anotación no puede relacionarse consigo misma');
      return repo.createRelation(sourceId, targetId, v.oneOf(body.type, v.RELATION_TYPES, 'type'));
    }
    case 'GET graph': return { nodes: await repo.listAnnotations(), edges: await repo.listRelations() };
    case 'GET ideas': return { ideas: buildDossiers(await repo.snapshot()).map(summary) };
    case 'GET ideas/:id': {
      const data = await repo.snapshot();
      const found = buildDossiers(data).find((d) => d.idea.id === v.uuid(id));
      if (!found) throw v.httpError('Idea no encontrada', 404);
      // Incluye las anotaciones retiradas que la cronología aún menciona.
      return { ...found, annotations: onlyDossier(data, found).annotations };
    }
    case 'GET export': {
      const format = v.oneOf(query.get('format') || 'json', ['json', 'markdown'], 'format');
      return exportAll(format, query.get('idea') ? v.uuid(query.get('idea')) : null);
    }
    default: throw v.httpError('Ruta no encontrada', 404);
  }
}

export async function request(path, { method = 'GET', body } = {}) {
  const { pathname, searchParams } = new URL(path, 'http://local');
  if (method !== 'GET' && (!body || typeof body !== 'object')) throw v.httpError('Faltan datos');
  try {
    return await route(method, pathname, searchParams, body);
  } catch (e) {
    if (e.status) throw e;
    if (e.name === 'ConstraintError') throw v.httpError('Ya existe un registro igual', 409);
    if (e.name === 'QuotaExceededError') throw v.httpError('No queda espacio en el navegador. Exporta una copia y libera disco.', 507);
    throw e;
  }
}
