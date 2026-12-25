// Lecturas y escrituras, con las reglas que antes imponían PostgreSQL y sus triggers (migraciones 003 a 006).
import { transaction } from './database.js';
import { httpError } from '../services/validate.js';

const read = (fn) => transaction('readonly', fn);
const write = (fn) => transaction('readwrite', fn);
const evidence = (label) => label === 'SUPPORTS' || label === 'CONTRADICTS';

// Creciente dentro de la vista: el orden de dos cambios seguidos no depende del milisegundo.
let last = 0;
const now = () => new Date(last = Math.max(Date.now(), last + 1)).toISOString();
const byDate = (a, b) => a.created_at.localeCompare(b.created_at);

const publicRelation = ({ active_key, destination_key, ...relation }) => relation;

export function joined(annotation, source) {
  const { kind, url = null, title, domain = null, file_name = null, sha256 = null, page_count = null } = source;
  return { ...annotation, kind, url, title, domain, file_name, sha256, page_count };
}

// La forma guardada de una fuente omite lo que no tiene, para que no entre en los índices únicos.
export const fullSource = (s) => ({ url: null, domain: null, sha256: null, file_name: null, byte_size: null, page_count: null, ...s });

async function allJoined(t, annotations) {
  const sources = new Map((await t.all('sources')).map((s) => [s.id, s]));
  return (annotations || await t.all('annotations')).map((a) => joined(a, sources.get(a.source_id)));
}

export const listSources = () => read(async (t) => (await t.all('sources')).map(fullSource).sort(byDate).reverse());

// shortcut: filtra en memoria y sin paginar; usar índices y cursores cuando la biblioteca llegue a miles.
export const listAnnotations = ({ category = null, q = '' } = {}) => read(async (t) => {
  const wanted = q.toLowerCase();
  return (await allJoined(t))
    .filter((a) => (!category || a.category === category)
      && (!wanted || `${a.selected_text} ${a.note} ${a.title}`.toLowerCase().includes(wanted)))
    .sort(byDate).reverse();
});

const one = async (t, id) => {
  const found = await t.get('annotations', id);
  return found && joined(found, await t.get('sources', found.source_id));
};
export const getAnnotation = (id) => read((t) => one(t, id));

export const listVersions = (id) => read(async (t) => (await t.by('versions', 'annotation_id', id)).sort((a, b) => byDate(a, b) || a.id - b.id));

export const listRelations = () => read(async (t) => (await t.all('relations')).filter((r) => !r.ended_at).sort(byDate).map(publicRelation));

// Foto coherente de todo, incluidas las relaciones retiradas.
export const snapshot = () => read(async (t) => ({
  exported_at: now(),
  sources: (await t.all('sources')).map(fullSource).sort(byDate),
  annotations: (await allJoined(t)).sort(byDate),
  versions: (await t.all('versions')).sort((a, b) => byDate(a, b) || a.id - b.id),
  relations: (await t.all('relations')).sort(byDate).map(publicRelation),
}));

export const listDocuments = () => read(async (t) => {
  const annotations = await t.all('annotations');
  return (await t.all('sources')).filter((s) => s.kind === 'PDF_DOCUMENT')
    .map((s) => ({ ...fullSource(s), annotation_count: annotations.filter((a) => a.source_id === s.id).length }))
    .sort(byDate).reverse();
});

export const getDocument = (id) => read(async (t) => {
  const found = await t.get('sources', id);
  return found?.kind === 'PDF_DOCUMENT' ? fullSource(found) : null;
});

export const listDocumentAnnotations = (id) => read(async (t) => (await allJoined(t, await t.by('annotations', 'source_id', id)))
  .sort((a, b) => a.anchor.page - b.anchor.page || a.anchor.start - b.anchor.start));

// El mismo contenido (SHA-256) es el mismo documento; se conserva el primer nombre.
export const saveDocument = ({ sha256, fileName, byteSize, pageCount, title, metadata }) => write(async (t) => {
  const [existing] = await t.by('sources', 'sha256', sha256);
  if (existing) return fullSource(existing);
  const source = {
    id: crypto.randomUUID(), kind: 'PDF_DOCUMENT', sha256, file_name: fileName, byte_size: byteSize,
    page_count: pageCount, title, metadata, created_at: now(),
  };
  await t.add('sources', source);
  return fullSource(source);
});

// Añade una relación ya formada (nueva o importada), respetando labels y unicidad.
export async function addRelation(t, relation) {
  const { source_annotation_id: from, target_annotation_id: to, relation_type: type, ended_at } = relation;
  if (from === to) throw httpError('Una anotación no puede relacionarse consigo misma');
  const source = await t.get('annotations', from);
  const target = await t.get('annotations', to);
  if (!source || !target) throw httpError('La anotación indicada no existe', 404);
  const record = { ...relation };
  if (!ended_at) {
    if (evidence(type) && (source.category !== type || target.category !== 'IDEA_CONTEXT')) {
      throw httpError('La relación no coincide con los labels: respaldos y contradicciones apuntan a una Idea / Contexto', 409);
    }
    record.active_key = `${from}|${to}|${type}`;
    if (evidence(type)) record.destination_key = from;
    if (record.destination_key && (await t.by('relations', 'destination_key', record.destination_key)).length) {
      throw httpError('Ya tiene una idea de destino: cámbiala desde la anotación', 409);
    }
    if ((await t.by('relations', 'active_key', record.active_key)).length) throw httpError('Esa relación ya existe', 409);
  }
  await t.add('relations', record);
  return publicRelation(record);
}

const newRelation = (from, to, type, at) => ({
  id: crypto.randomUUID(), source_annotation_id: from, target_annotation_id: to, relation_type: type, created_at: at, ended_at: null,
});

export const createRelation = (sourceId, targetId, type) => write((t) => addRelation(t, newRelation(sourceId, targetId, type, now())));

async function requireIdea(t, ideaId) {
  const idea = await t.get('annotations', ideaId);
  if (!idea) throw httpError('La idea indicada no existe', 404);
  if (idea.category !== 'IDEA_CONTEXT') throw httpError('El destino debe ser una Idea / Contexto');
}

// Respaldos y contradicciones usan su propio tipo; una pregunta se vincula con RELATED_TO.
async function link(t, sourceId, ideaId, category, at) {
  const type = category === 'OPEN_QUESTION' ? 'RELATED_TO' : category;
  if ((await t.by('relations', 'active_key', `${sourceId}|${ideaId}|${type}`)).length) return;
  await addRelation(t, newRelation(sourceId, ideaId, type, at));
}

// Se comprueba al final de la transacción, cuando label y relaciones ya están completos.
export async function assertIntegrity(t, id, { requireDestination }) {
  const { category } = await t.get('annotations', id);
  const active = async (index) => (await t.by('relations', index, id)).filter((r) => !r.ended_at && evidence(r.relation_type));
  const outgoing = await active('source_annotation_id');
  if (outgoing.some((r) => r.relation_type !== category)) throw httpError('El label no coincide con sus relaciones', 409);
  if (requireDestination && evidence(category) && !outgoing.length) throw httpError('Un respaldo o contradicción necesita una Idea / Contexto', 409);
  if (category !== 'IDEA_CONTEXT' && (await active('target_annotation_id')).length) {
    throw httpError('Esta idea tiene respaldos o contradicciones: no puede cambiar de label', 409);
  }
}

async function insertAnnotation(t, sourceId, { selectedText, note, category, ideaId }, anchor, at) {
  if (ideaId) await requireIdea(t, ideaId);
  const id = crypto.randomUUID();
  await t.add('annotations', {
    id, source_id: sourceId, selected_text: selectedText, note, category, anchor, created_at: at, updated_at: at, resolved_at: null,
  });
  if (ideaId) await link(t, id, ideaId, category, at);
  await assertIntegrity(t, id, { requireDestination: true });
  return one(t, id);
}

export const createPdfAnnotation = (fields) => write((t) => insertAnnotation(t, fields.sourceId, fields, fields.anchor, now()));

export const createAnnotation = (fields) => write(async (t) => {
  const { url, domain, title } = fields;
  const at = now();
  let [source] = await t.by('sources', 'url', url);
  if (!source) {
    source = { id: crypto.randomUUID(), kind: 'WEB_PAGE', url, domain, title, metadata: {}, created_at: at };
    await t.add('sources', source);
  } else if (!source.title && title) {
    await t.put('sources', { ...source, title });
  }
  return insertAnnotation(t, source.id, fields, null, at);
});

// Una idea con expediente, actual o pasado, sigue siendo idea: si no, su historia dejaría de verse.
async function requireNoDossier(t, id) {
  let active = null;
  for (const r of await t.by('relations', 'target_annotation_id', id)) {
    let belongs = evidence(r.relation_type);
    if (!belongs && r.relation_type === 'RELATED_TO') {
      const source = await t.get('annotations', r.source_annotation_id);
      belongs = source.category === 'OPEN_QUESTION'
        || (await t.by('versions', 'annotation_id', source.id)).some((v) => v.previous_category === 'OPEN_QUESTION');
    }
    if (belongs) active = active || !r.ended_at;
  }
  if (active === null) return;
  throw httpError(active
    ? 'Esta idea tiene evidencias o preguntas en su expediente. Muévelas o desvincúlalas antes de cambiar su label.'
    : 'Esta idea conserva historial de evidencias: sigue siendo Idea / Contexto para que no se pierda de vista.', 409);
}

// ideaId: undefined conserva el destino, null desvincula y un id lo sustituye.
export const updateAnnotation = (id, { note, category, ideaId, resolved }) => write(async (t) => {
  const current = await t.get('annotations', id);
  if (!current) throw httpError('Anotación no encontrada', 404);
  const next = category ?? current.category;
  if (ideaId && next === 'IDEA_CONTEXT') throw httpError('Una Idea / Contexto no se vincula como evidencia');
  if (ideaId === id) throw httpError('Una anotación no puede relacionarse consigo misma');
  if (resolved !== null && next !== 'OPEN_QUESTION') throw httpError('Solo una pregunta abierta se puede resolver');
  if (ideaId) await requireIdea(t, ideaId);

  const changed = next !== current.category;
  if (changed && current.category === 'IDEA_CONTEXT') await requireNoDossier(t, id);

  // Vínculos actuales con ideas, según el label que tenía.
  const active = [];
  for (const r of await t.by('relations', 'source_annotation_id', id)) {
    if (r.ended_at) continue;
    if (evidence(r.relation_type)) active.push(r);
    else if (current.category === 'OPEN_QUESTION' && r.relation_type === 'RELATED_TO'
      && (await t.get('annotations', r.target_annotation_id)).category === 'IDEA_CONTEXT') active.push(r);
  }

  let targets = ideaId === undefined ? active.map((r) => r.target_annotation_id) : ideaId ? [ideaId] : [];
  if (next === 'IDEA_CONTEXT') targets = [];
  if (evidence(next) && targets.length > 1) throw httpError('Está vinculada a varias ideas: elige una como destino', 409);

  const at = now();
  let resolvedAt = null;
  if (next === 'OPEN_QUESTION') resolvedAt = resolved === null ? current.resolved_at : resolved ? current.resolved_at || at : null;
  const updated = { ...current, note: note ?? current.note, category: next, resolved_at: resolvedAt };
  // El historial se escribe en la misma transacción: ningún cambio sobrescribe en silencio.
  if (updated.note !== current.note || changed || !!resolvedAt !== !!current.resolved_at) {
    updated.updated_at = at;
    await t.add('versions', {
      annotation_id: id, created_at: at,
      previous_note: current.note, current_note: updated.note,
      previous_category: current.category, current_category: next,
      previous_resolved: !!current.resolved_at, current_resolved: !!resolvedAt,
    });
  }
  await t.put('annotations', updated);

  // Lo que deja de ser actual se cierra con fecha; nunca se borra.
  for (const r of active) {
    if (changed || !targets.includes(r.target_annotation_id)) await t.put('relations', { ...publicRelation(r), ended_at: at });
  }
  for (const target of targets) await link(t, id, target, next, at);
  await assertIntegrity(t, id, { requireDestination: changed });
  return one(t, id);
});
