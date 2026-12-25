import { pool, query } from './db.js';
import { httpError } from './errors.js';

const ANNOTATION = `
  SELECT a.id, a.selected_text, a.note, a.category, a.created_at, a.updated_at, a.resolved_at,
         a.source_id, a.anchor, s.kind, s.url, s.title, s.domain, s.file_name, s.sha256, s.page_count
  FROM annotations a JOIN sources s ON s.id = a.source_id`;

const rows = async (sql, params) => (await query(sql, params)).rows;

export const listSources = () => rows('SELECT * FROM sources ORDER BY created_at DESC');

// shortcut: sin paginación; añadirla cuando la biblioteca de un usuario llegue a miles.
export const listAnnotations = ({ category = null, q = '' } = {}) => rows(
  `${ANNOTATION}
   WHERE ($1::text IS NULL OR a.category = $1)
     AND ($2 = '' OR strpos(lower(a.selected_text || ' ' || a.note || ' ' || s.title), lower($2)) > 0)
   ORDER BY a.created_at DESC`,
  [category, q]
);

export const getAnnotation = async (id) => (await rows(`${ANNOTATION} WHERE a.id = $1`, [id]))[0];

async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function requireIdea(client, ideaId) {
  const idea = (await client.query('SELECT category FROM annotations WHERE id = $1 FOR SHARE', [ideaId])).rows[0];
  if (!idea) throw httpError('La idea indicada no existe', 404);
  if (idea.category !== 'IDEA_CONTEXT') throw httpError('El destino debe ser una Idea / Contexto');
}

// Respaldos y contradicciones usan su propio tipo; una pregunta se vincula con RELATED_TO.
const linkType = (category) => (category === 'OPEN_QUESTION' ? 'RELATED_TO' : category);
const link = (client, sourceId, ideaId, category) => client.query(
  `INSERT INTO annotation_relations (source_annotation_id, target_annotation_id, relation_type) VALUES ($1, $2, $3)
   ON CONFLICT (source_annotation_id, target_annotation_id, relation_type) WHERE ended_at IS NULL DO NOTHING`,
  [sourceId, ideaId, linkType(category)]
);

// El mismo contenido (SHA-256) es el mismo documento; se conserva el primer nombre.
export const saveDocument = async ({ sha256, fileName, byteSize, pageCount, title, metadata }) => (await rows(
  `INSERT INTO sources (kind, sha256, file_name, byte_size, page_count, title, metadata)
   VALUES ('PDF_DOCUMENT', $1, $2, $3, $4, $5, $6)
   ON CONFLICT (sha256) DO UPDATE SET sha256 = EXCLUDED.sha256
   RETURNING *`,
  [sha256, fileName, byteSize, pageCount, title, metadata]
))[0];

export const listDocuments = () => rows(
  `SELECT s.*, count(a.id)::int AS annotation_count FROM sources s LEFT JOIN annotations a ON a.source_id = s.id
   WHERE s.kind = 'PDF_DOCUMENT' GROUP BY s.id ORDER BY s.created_at DESC`
);

export const getDocument = async (id) => (await rows(`SELECT * FROM sources WHERE id = $1 AND kind = 'PDF_DOCUMENT'`, [id]))[0];

export const listDocumentAnnotations = (id) => rows(
  `${ANNOTATION} WHERE a.source_id = $1 ORDER BY (a.anchor->>'page')::int, (a.anchor->>'start')::int`, [id]
);

export const createPdfAnnotation = ({ sourceId, anchor, selectedText, note, category, ideaId }) => transaction(async (client) => {
  if (ideaId) await requireIdea(client, ideaId);
  const { id } = (await client.query(
    'INSERT INTO annotations (source_id, anchor, selected_text, note, category) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [sourceId, anchor, selectedText, note, category]
  )).rows[0];
  if (ideaId) await link(client, id, ideaId, category);
  return id;
});

export const createAnnotation = ({ url, domain, title, selectedText, note, category, ideaId }) => transaction(async (client) => {
  if (ideaId) await requireIdea(client, ideaId);
  const { id } = (await client.query(
    `WITH source AS (
       INSERT INTO sources (url, title, domain) VALUES ($1, $2, $3)
       ON CONFLICT (url) DO UPDATE SET title = COALESCE(NULLIF(sources.title, ''), EXCLUDED.title)
       RETURNING id
     )
     INSERT INTO annotations (source_id, selected_text, note, category)
     SELECT id, $4, $5, $6 FROM source RETURNING id`,
    [url, title, domain, selectedText, note, category]
  )).rows[0];
  if (ideaId) await link(client, id, ideaId, category);
  return id;
});

// ideaId: undefined conserva el destino, null desvincula y un id lo sustituye.
export const updateAnnotation = (id, { note, category, ideaId, resolved }) => transaction(async (client) => {
  const current = (await client.query('SELECT category FROM annotations WHERE id = $1 FOR UPDATE', [id])).rows[0];
  const next = category ?? current.category;
  if (ideaId && next === 'IDEA_CONTEXT') throw httpError('Una Idea / Contexto no se vincula como evidencia');
  if (ideaId === id) throw httpError('Una anotación no puede relacionarse consigo misma');
  if (resolved !== null && next !== 'OPEN_QUESTION') throw httpError('Solo una pregunta abierta se puede resolver');
  if (ideaId) await requireIdea(client, ideaId);

  const changed = next !== current.category;
  if (changed && current.category === 'IDEA_CONTEXT') await requireNoDossier(client, id);

  // Vínculos actuales con ideas, según el label que tenía.
  const active = (await client.query(
    `SELECT r.id, r.target_annotation_id AS idea_id FROM annotation_relations r
     JOIN annotations t ON t.id = r.target_annotation_id
     WHERE r.source_annotation_id = $1 AND r.ended_at IS NULL
       AND (r.relation_type IN ('SUPPORTS', 'CONTRADICTS')
            OR ($2 = 'OPEN_QUESTION' AND r.relation_type = 'RELATED_TO' AND t.category = 'IDEA_CONTEXT'))`,
    [id, current.category]
  )).rows;

  let targets = ideaId === undefined ? active.map((r) => r.idea_id) : ideaId ? [ideaId] : [];
  if (next === 'IDEA_CONTEXT') targets = [];
  if ((next === 'SUPPORTS' || next === 'CONTRADICTS') && targets.length > 1) {
    throw httpError('Está vinculada a varias ideas: elige una como destino', 409);
  }

  await client.query(
    `UPDATE annotations SET note = COALESCE($2, note), category = $3,
       resolved_at = CASE WHEN $3 <> 'OPEN_QUESTION' THEN NULL
                          WHEN $4::boolean IS NULL THEN resolved_at
                          WHEN $4 THEN COALESCE(resolved_at, now()) END
     WHERE id = $1`,
    [id, note, next, resolved]
  );

  // Lo que deja de ser actual se cierra con fecha; nunca se borra.
  const closing = active.filter((r) => changed || !targets.includes(r.idea_id)).map((r) => r.id);
  await client.query('UPDATE annotation_relations SET ended_at = now() WHERE id = ANY($1::uuid[])', [closing]);
  for (const target of targets) await link(client, id, target, next);
});

// Una idea con expediente, actual o pasado, sigue siendo idea: si no, su historia dejaría de verse.
async function requireNoDossier(client, id) {
  const linked = await client.query(
    `SELECT bool_or(r.ended_at IS NULL) AS active FROM annotation_relations r
     JOIN annotations a ON a.id = r.source_annotation_id
     WHERE r.target_annotation_id = $1
       AND (r.relation_type IN ('SUPPORTS', 'CONTRADICTS') OR (r.relation_type = 'RELATED_TO'
            AND (a.category = 'OPEN_QUESTION' OR EXISTS (SELECT 1 FROM annotation_versions v
                 WHERE v.annotation_id = a.id AND v.previous_category = 'OPEN_QUESTION'))))`,
    [id]
  );
  const { active } = linked.rows[0];
  if (active === null) return;
  throw httpError(active
    ? 'Esta idea tiene evidencias o preguntas en su expediente. Muévelas o desvincúlalas antes de cambiar su label.'
    : 'Esta idea conserva historial de evidencias: sigue siendo Idea / Contexto para que no se pierda de vista.', 409);
}

export const listVersions = (id) => rows('SELECT * FROM annotation_versions WHERE annotation_id = $1 ORDER BY id', [id]);

export const listRelations = () => rows('SELECT * FROM annotation_relations WHERE ended_at IS NULL ORDER BY created_at');

export const createRelation = async (sourceId, targetId, type) => (await rows(
  `INSERT INTO annotation_relations (source_annotation_id, target_annotation_id, relation_type)
   VALUES ($1, $2, $3) RETURNING *`,
  [sourceId, targetId, type]
))[0];

// Una sola consulta para que sea una foto coherente. Incluye las relaciones retiradas.
export const exportData = async () => (await rows(
  `SELECT now() AS exported_at,
     (SELECT COALESCE(json_agg(s ORDER BY s.created_at), '[]') FROM sources s) AS sources,
     (SELECT COALESCE(json_agg(a ORDER BY a.created_at), '[]') FROM (${ANNOTATION}) a) AS annotations,
     (SELECT COALESCE(json_agg(v ORDER BY v.id), '[]') FROM annotation_versions v) AS versions,
     (SELECT COALESCE(json_agg(r ORDER BY r.created_at), '[]') FROM annotation_relations r) AS relations`
))[0];
