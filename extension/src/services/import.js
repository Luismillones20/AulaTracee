// Restaurar una copia JSON (de la extensión o del backend anterior): valida todo y escribe en una sola
// transacción. Nunca sobrescribe: lo que ya existe se conserva tal como está.
import { transaction } from '../db/database.js';
import { addRelation, assertIntegrity } from '../db/repository.js';
import { FORMAT, FORMAT_VERSION } from './export.js';
import * as v from './validate.js';

const MAX_RECORDS = 200_000;

function date(value, name) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  if (Number.isNaN(time)) throw v.httpError(`${name} no es una fecha`);
  return new Date(time).toISOString();
}
const optionalDate = (value, name) => (value === null || value === undefined ? null : date(value, name));

function source(s) {
  const kind = v.oneOf(s.kind ?? 'WEB_PAGE', ['WEB_PAGE', 'PDF_DOCUMENT'], 'kind');
  const base = { id: v.uuid(s.id), kind, title: v.text(s.title, 'title', 1000), created_at: date(s.created_at, 'created_at') };
  if (kind === 'WEB_PAGE') {
    const url = v.webUrl(s.url);
    return { ...base, url: url.href, domain: url.hostname, metadata: {} };
  }
  return {
    ...base,
    sha256: v.sha256(s.sha256),
    file_name: v.text(s.file_name, 'file_name', 500, { required: true }),
    byte_size: v.integer(Number(s.byte_size), 'byte_size', 1, Number.MAX_SAFE_INTEGER),
    page_count: v.integer(s.page_count, 'page_count', 1, 100_000),
    metadata: v.documentMetadata(s.metadata),
  };
}

function annotation(a, sources) {
  const id = v.uuid(a.id);
  const origin = sources.get(v.uuid(a.source_id));
  if (!origin) throw v.httpError(`La anotación ${id} apunta a una fuente que no está en la copia`);
  const category = v.oneOf(a.category, v.CATEGORIES, 'category');
  const resolved = optionalDate(a.resolved_at, 'resolved_at');
  if (resolved && category !== 'OPEN_QUESTION') throw v.httpError('Solo una pregunta abierta puede estar resuelta');
  return {
    id,
    source_id: origin.id,
    selected_text: v.text(a.selected_text, 'selected_text', 20000, { required: true }),
    note: v.text(a.note, 'note', 10000),
    category,
    anchor: origin.kind === 'PDF_DOCUMENT' ? v.anchor(a.anchor, origin.page_count) : null,
    created_at: date(a.created_at, 'created_at'),
    updated_at: date(a.updated_at ?? a.created_at, 'updated_at'),
    resolved_at: resolved,
  };
}

const version = (x) => ({
  annotation_id: v.uuid(x.annotation_id),
  created_at: date(x.created_at, 'created_at'),
  previous_note: v.text(x.previous_note, 'previous_note', 10000),
  current_note: v.text(x.current_note, 'current_note', 10000),
  previous_category: v.oneOf(x.previous_category, v.CATEGORIES, 'previous_category'),
  current_category: v.oneOf(x.current_category, v.CATEGORIES, 'current_category'),
  previous_resolved: x.previous_resolved === true,
  current_resolved: x.current_resolved === true,
});

const relation = (r) => ({
  id: v.uuid(r.id),
  source_annotation_id: v.uuid(r.source_annotation_id),
  target_annotation_id: v.uuid(r.target_annotation_id),
  relation_type: v.oneOf(r.relation_type, v.RELATION_TYPES, 'relation_type'),
  created_at: date(r.created_at, 'created_at'),
  ended_at: optionalDate(r.ended_at, 'ended_at'),
});

// Comprueba el archivo entero antes de tocar la base.
export function parseBackup(content) {
  let data;
  try { data = JSON.parse(content); } catch (_) { throw v.httpError('El archivo no es JSON'); }
  const lists = ['sources', 'annotations', 'versions', 'relations'];
  if (!data || !lists.every((k) => Array.isArray(data[k]))) throw v.httpError('No es una copia de Connected Reading');
  if (data.format !== undefined && (data.format !== FORMAT || data.version > FORMAT_VERSION)) {
    throw v.httpError('La copia es de otro programa o de una versión más nueva');
  }
  if (lists.some((k) => data[k].length > MAX_RECORDS)) throw v.httpError('La copia es demasiado grande');
  const each = (name, fn) => data[name].map((item, i) => {
    try {
      if (!item || typeof item !== 'object') throw v.httpError('registro vacío');
      return fn(item);
    } catch (e) { throw v.httpError(`${name}[${i}]: ${e.message}`); }
  });
  const sources = each('sources', source);
  const byId = new Map(sources.map((s) => [s.id, s]));
  const annotations = each('annotations', (a) => annotation(a, byId));
  for (const list of [sources, annotations]) {
    if (new Set(list.map((x) => x.id)).size !== list.length) throw v.httpError('La copia repite identificadores');
  }
  return { sources, annotations, versions: each('versions', version), relations: each('relations', relation) };
}

const same = (a, b, keys) => keys.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
const versionKey = (x) => JSON.stringify([x.annotation_id, x.created_at, x.previous_note, x.current_note,
  x.previous_category, x.current_category, x.previous_resolved, x.current_resolved]);

export async function importBackup(content) {
  const data = parseBackup(content);
  const report = { added: { sources: 0, annotations: 0, versions: 0, relations: 0 }, duplicates: 0, conflicts: [] };
  await transaction('readwrite', async (t) => {
    // La misma página o el mismo PDF puede existir aquí con otro id.
    const sourceIds = new Map();
    for (const s of data.sources) {
      const local = await t.get('sources', s.id)
        || (await t.by('sources', s.kind === 'WEB_PAGE' ? 'url' : 'sha256', s.url ?? s.sha256))[0];
      if (local) { sourceIds.set(s.id, local.id); report.duplicates++; continue; }
      await t.add('sources', s);
      sourceIds.set(s.id, s.id);
      report.added.sources++;
    }
    const added = [];
    const kept = new Set(); // anotaciones que aquí son distintas: no se les añade historia ajena
    for (const item of data.annotations) {
      const a = { ...item, source_id: sourceIds.get(item.source_id) };
      const local = await t.get('annotations', a.id);
      if (!local) {
        await t.add('annotations', a);
        added.push(a.id);
        report.added.annotations++;
      } else if (same(local, a, ['source_id', 'selected_text', 'note', 'category', 'anchor', 'resolved_at'])) {
        report.duplicates++;
      } else {
        kept.add(a.id);
        report.conflicts.push(`La anotación «${local.selected_text.slice(0, 60)}» es distinta en la copia: se conserva la de aquí.`);
      }
    }
    const known = new Set((await t.all('versions')).map(versionKey));
    for (const x of [...data.versions].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
      if (kept.has(x.annotation_id) || known.has(versionKey(x))) { report.duplicates++; continue; }
      if (!await t.get('annotations', x.annotation_id)) throw v.httpError('La copia tiene historial de una anotación que no existe');
      await t.add('versions', x);
      report.added.versions++;
    }
    const touched = new Set(added);
    for (const r of data.relations) {
      if (kept.has(r.source_annotation_id) || await t.get('relations', r.id)) { report.duplicates++; continue; }
      try {
        await addRelation(t, r);
      } catch (e) {
        // Choca con lo que hay aquí (otro destino, otro label): se conserva lo local.
        if (e.status !== 409 || added.includes(r.source_annotation_id)) throw e;
        report.conflicts.push(`Un vínculo de la copia no se añadió: ${e.message}.`);
        continue;
      }
      touched.add(r.source_annotation_id);
      report.added.relations++;
    }
    for (const id of touched) await assertIntegrity(t, id, { requireDestination: false });
  });
  return report;
}
