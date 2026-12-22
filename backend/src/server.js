import express from 'express';
import dotenv from 'dotenv';
import multer from 'multer';
import { randomUUID } from 'crypto';
import { query, pool } from './db.js';
import { security } from './security.js';
import { llm } from './llm.js';
import { transcribirAudioConWhisper, extraerConceptos, detectarRelaciones, evaluateAnswer, generarPregunta, evaluarTurnoAgentico, mode } from './aiService.js';

dotenv.config();

const app = express();
const PORT = parseInt(process.env.PORT || '3003', 10);
const DEMO_COURSE_ID = '11111111-1111-1111-1111-111111111111';
const ALLOWED_PLATFORMS = new Set(['youtube', 'google_drive', 'zoom', 'canvas', 'moodle', 'vimeo', 'panopto', 'html5', 'vtt_srt', 'web_video', 'tab_audio']);
const uploadAudio = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
}).single('audio');

function audioUploadMiddleware(req, res, next) {
  uploadAudio(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return res.status(status).json({ error: 'Error al subir el archivo de audio', detail: err.message });
    }
    return res.status(400).json({ error: 'Error al subir el archivo de audio', detail: err?.message || String(err) });
  });
}

class IngestHttpError extends Error {
  constructor(status, body) {
    super(body.error || `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

// Estado efímero en memoria para evaluación numérica (sin cambios de esquema).
// key: concept_id -> { question, probe_type, expected_answer, numeric_target, solution_steps, ts }
const questionState = new Map();

function rememberQuestionState(conceptId, payload = {}) {
  if (!conceptId) return;
  questionState.set(String(conceptId), {
    question: String(payload.question || ''),
    probe_type: payload.probe_type || null,
    expected_answer: payload.expected_answer ?? null,
    numeric_target: (payload.numeric_target === null || payload.numeric_target === undefined || payload.numeric_target === '')
      ? null
      : Number(payload.numeric_target),
    solution_steps: payload.solution_steps ?? null,
    ts: Date.now(),
  });
}

function getQuestionState(conceptId, question) {
  const st = questionState.get(String(conceptId || ''));
  if (!st) return null;
  // Si la pregunta cambió mucho, igual devolvemos último estado del concepto (mejor que nada).
  return st;
}

app.use(security({ token: process.env.AULATRACE_TOKEN, extensionOrigin: process.env.EXTENSION_ORIGIN }));
app.use(express.json({ limit: '2mb' }));

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'aulatrace-backend', mode: mode(), port: PORT });
});

function isUuid(v = '') {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

async function ensureCourse(courseId) {
  const existing = await query('SELECT id, name FROM courses WHERE id = $1', [courseId]);
  if (existing.rows[0]) return existing.rows[0];
  const name = courseId === DEMO_COURSE_ID ? 'Cálculo I - Demo' : `Curso ${courseId.slice(0, 8)}`;
  await query('INSERT INTO courses (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [courseId, name]);
  return { id: courseId, name };
}

async function getLessonByUrl(courseId, videoUrl, lessonOrder) {
  const r = await query(
    `SELECT * FROM lessons WHERE course_id = $1 AND video_url = $2 AND lesson_order = $3 LIMIT 1`,
    [courseId, videoUrl, lessonOrder]
  );
  return r.rows[0] || null;
}

function buildFollowupQuestion(prereqName) {
  return `Repasemos la base: ¿Cómo explicarías "${prereqName}" con tus propias palabras?`;
}

function buildConceptQuestion(conceptName) {
  return `Explica con tus propias palabras: ¿qué significa "${conceptName}" y cómo lo identificarías en un problema?`;
}

// 0) GET /courses (lista con contadores por curso)
app.get('/courses', async (_req, res) => {
  try {
    const r = await query(
      `SELECT c.id, c.name, c.domain_profile, c.difficulty_level,
              COUNT(DISTINCT l.id)::int AS lessons_count,
              COUNT(DISTINCT co.id)::int AS concepts_count,
              COUNT(DISTINCT CASE WHEN sm.status = 'weak' THEN co.id END)::int AS weak_count,
              COUNT(DISTINCT CASE WHEN sm.status = 'mastered' THEN co.id END)::int AS mastered_count
       FROM courses c
       LEFT JOIN lessons l ON l.course_id = c.id
       LEFT JOIN concepts co ON co.course_id = c.id
       LEFT JOIN student_mastery sm ON sm.concept_id = co.id
       GROUP BY c.id, c.name, c.domain_profile, c.difficulty_level
       ORDER BY c.name ASC`
    );
    res.json({ courses: r.rows });
  } catch (err) {
    console.error('GET /courses error', err);
    res.status(500).json({ error: 'Error al listar cursos', detail: err.message });
  }
});

const DOMAIN_PROFILES = new Set(['quantitative', 'procedural_code', 'argumentative', 'factual_systems']);
const DIFFICULTY_LEVELS = new Set(['basico', 'universitario', 'preuniversitario_uni']);

function normalizeDomainProfile(v) {
  const p = String(v || 'quantitative').trim();
  return DOMAIN_PROFILES.has(p) ? p : 'quantitative';
}

function normalizeDifficultyLevel(v, fallback = 'universitario') {
  const s = String(v || '').trim().toLowerCase();
  return DIFFICULTY_LEVELS.has(s) ? s : fallback;
}

function inferDifficultyLevel({ name = '', title = '', text = '' } = {}, fallback = 'universitario') {
  const n = String([name, title, text].filter(Boolean).join(' '))
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (/\b(colegio|secundaria|primaria|eso|basico|basica)\b/.test(n)) return 'basico';
  if (/\b(uni|preuniversitario|pre uni|admision|ciclo|cepre|cepusm|san marcos|unmsm|pucp|uni\b|unt|unsa)\b/.test(n)) return 'preuniversitario_uni';
  if (/\b(universitario|calculo|algebra lineal|fisica i|quimica general|estadistica)\b/.test(n)) return 'universitario';
  return fallback;
}

function defaultEvidence() {
  return { application_passed: false, error_spot_passed: false, transfer_passed: false, post_jump_only: false };
}

/**
 * Crea aristas de prerrequisito dentro de UN curso usando el detector de aiService.
 * - targetIds: si se indica, solo se generan aristas hacia esos conceptos (lección recién indexada).
 * - replace: borra antes TODAS las aristas del curso (para recalcular el grafo completo).
 * Devuelve cuántas aristas se insertaron realmente.
 */
async function applyRelationEdges(client, courseId, { targetIds = null, replace = false } = {}) {
  const rows = (await client.query(
    `SELECT c.id, c.name, c.exact_quote, c.timestamp_sec, l.lesson_order
     FROM concepts c
     JOIN lessons l ON l.id = c.lesson_id
     WHERE c.course_id = $1
     ORDER BY l.lesson_order ASC, c.timestamp_sec ASC`,
    [courseId]
  )).rows;

  if (replace) {
    await client.query(
      `DELETE FROM concept_edges e
       USING concepts pc, concepts dc
       WHERE e.prerequisite_id = pc.id
         AND e.dependent_id = dc.id
         AND pc.course_id = $1
         AND dc.course_id = $1`,
      [courseId]
    );
  }

  if (rows.length < 2) {
    return { edges_created: 0, candidates: 0, mode: 'deterministic' };
  }

  const detection = await detectarRelaciones({
    concepts: rows.map((r) => ({
      id: r.id,
      name: r.name,
      exact_quote: r.exact_quote,
      lesson_order: r.lesson_order,
      timestamp_sec: r.timestamp_sec,
    })),
    targetIds,
  });

  const orderIndex = new Map(rows.map((r, i) => [String(r.id), i]));
  let edgesCreated = 0;

  for (const rel of detection.relations || []) {
    const preId = String(rel.prerequisite_id || '');
    const depId = String(rel.dependent_id || '');
    if (!orderIndex.has(preId) || !orderIndex.has(depId) || preId === depId) continue;
    if (orderIndex.get(preId) >= orderIndex.get(depId)) continue; // siempre anterior -> posterior

    const exists = (await client.query(
      `SELECT 1 FROM concept_edges WHERE prerequisite_id = $1 AND dependent_id = $2 LIMIT 1`,
      [preId, depId]
    )).rows[0];
    if (exists) continue;

    await client.query(
      `INSERT INTO concept_edges (id, prerequisite_id, dependent_id, justification, confidence)
       VALUES ($1,$2,$3,$4,$5)`,
      [
        randomUUID(),
        preId,
        depId,
        String(rel.justification || 'Relación detectada entre conceptos del curso.').slice(0, 500),
        Math.min(0.95, Math.max(0.5, Number(rel.confidence) || 0.7)),
      ]
    );
    edgesCreated++;
  }

  return { edges_created: edgesCreated, candidates: (detection.relations || []).length, mode: detection.mode };
}

function normalizeEvidence(evidence) {
  const e = evidence && typeof evidence === 'object' ? evidence : {};
  return {
    application_passed: !!e.application_passed,
    error_spot_passed: !!e.error_spot_passed,
    transfer_passed: !!e.transfer_passed,
    post_jump_only: !!e.post_jump_only,
  };
}

function passedCount(evidence) {
  const e = normalizeEvidence(evidence);
  return [e.application_passed, e.error_spot_passed, e.transfer_passed].filter(Boolean).length;
}

function canMarkMastered(evidence, { hasPostJump = false, verdict = 'correct' } = {}) {
  const e = normalizeEvidence(evidence);
  const count = passedCount(e);
  // Regla: >=2 probes aprobados (con al menos 1 que no sea post_jump_only cuando aplique)
  if (count >= 2) {
    if (hasPostJump || e.post_jump_only) {
      // exige evidencia adicional no derivada solo del salto: al menos 2 probes reales aprobados
      return count >= 2;
    }
    return true;
  }
  // Excepción: 1 correcta en post_jump_only tras corregir base y luego confirmar
  if ((hasPostJump || e.post_jump_only) && verdict === 'correct' && count >= 1) {
    // se considera dominio suficiente si el turno actual fue correcto y venimos de post-jump
    // (la confirmación se modela como probe correcto post-jump)
    return e.application_passed || e.error_spot_passed || e.transfer_passed;
  }
  return false;
}

// 0b) POST /courses (crear curso)
app.post('/courses', async (req, res) => {
  const { name, domain_profile, difficulty_level } = req.body || {};
  const cleanName = String(name || '').trim();
  if (!cleanName) return res.status(400).json({ error: 'name es requerido' });
  const domainProfile = normalizeDomainProfile(domain_profile);
  const difficultyLevel = difficulty_level
    ? normalizeDifficultyLevel(difficulty_level)
    : inferDifficultyLevel({ name: cleanName });
  try {
    const id = randomUUID();
    await query(
      `INSERT INTO courses (id, name, domain_profile, difficulty_level) VALUES ($1, $2, $3, $4)`,
      [id, cleanName, domainProfile, difficultyLevel]
    );
    res.status(201).json({ id, name: cleanName, domain_profile: domainProfile, difficulty_level: difficultyLevel });
  } catch (err) {
    console.error('POST /courses error', err);
    res.status(500).json({ error: 'Error al crear curso', detail: err.message });
  }
});

// 0c) DELETE /courses/:id (eliminar curso y su contenido por cascade)
app.delete('/courses/:id', async (req, res) => {
  const courseId = req.params.id;
  if (!isUuid(courseId)) return res.status(400).json({ error: 'course_id inválido (UUID requerido)' });
  try {
    const r = await query('DELETE FROM courses WHERE id = $1 RETURNING id, name', [courseId]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Curso no encontrado' });
    res.json({ ok: true, deleted: r.rows[0] });
  } catch (err) {
    console.error('DELETE /courses/:id error', err);
    res.status(500).json({ error: 'Error al eliminar curso', detail: err.message });
  }
});

// 0d) PATCH /courses/:id (renombrar curso; opcionalmente cambiar perfil de dominio)
app.patch('/courses/:id', async (req, res) => {
  const courseId = req.params.id;
  if (!isUuid(courseId)) return res.status(400).json({ error: 'course_id inválido (UUID requerido)' });
  const { name, domain_profile, difficulty_level } = req.body || {};
  const cleanName = String(name || '').trim();
  if (!cleanName) return res.status(400).json({ error: 'name es requerido' });
  if (cleanName.length > 200) return res.status(400).json({ error: 'name demasiado largo (máx. 200 caracteres)' });

  const sets = ['name = $1'];
  const params = [cleanName];
  if (domain_profile !== undefined) {
    sets.push(`domain_profile = $${params.length + 1}`);
    params.push(normalizeDomainProfile(domain_profile));
  }
  if (difficulty_level !== undefined) {
    sets.push(`difficulty_level = $${params.length + 1}`);
    params.push(normalizeDifficultyLevel(difficulty_level));
  }
  params.push(courseId);

  try {
    const r = await query(
      `UPDATE courses SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id, name, domain_profile, difficulty_level`,
      params
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'Curso no encontrado' });
    res.json(r.rows[0]);
  } catch (err) {
    console.error('PATCH /courses/:id error', err);
    res.status(500).json({ error: 'Error al renombrar curso', detail: err.message });
  }
});

// 0e) POST /courses/:id/edges/rebuild (recalcular TODAS las relaciones del curso)
app.post('/courses/:id/edges/rebuild', async (req, res) => {
  const courseId = req.params.id;
  if (!isUuid(courseId)) return res.status(400).json({ error: 'course_id inválido (UUID requerido)' });
  // Recalcular borra las aristas: sin modelo local no se toca la base de datos.
  if (!llm.available) {
    return res.status(503).json({ error: 'La función «Relaciones» estará disponible cuando integremos el modelo local. Tus relaciones no se han modificado.' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await applyRelationEdges(client, courseId, { replace: true });
    await client.query('COMMIT');
    console.log(`[edges] rebuild course=${courseId} nuevas=${result.edges_created} candidatos=${result.candidates} mode=${result.mode}`);
    res.json({ ok: true, course_id: courseId, ...result });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /courses/:id/edges/rebuild error', err);
    res.status(500).json({ error: 'Error al recalcular relaciones', detail: err.message });
  } finally {
    client.release();
  }
});

function normalizeTranscriptChunks(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const start = Number(item.start_sec);
    const end = Number(item.end_sec);
    const content = String(item.content ?? item.text ?? '').replace(/\s+/g, ' ').trim();
    if (!Number.isFinite(start) || start < 0) continue;
    if (!Number.isFinite(end) || end < start) continue;
    if (!content) continue;
    const fineItems = Array.isArray(item.items) && item.items.length
      ? item.items.map((it) => ({
          start_sec: Math.floor(Number(it.start_sec ?? it.start ?? start)),
          end_sec: Math.floor(Number(it.end_sec ?? it.end ?? end)),
          text: String(it.text ?? it.content ?? '').replace(/\s+/g, ' ').trim(),
        })).filter((it) => it.text)
      : [{ start_sec: Math.floor(start), end_sec: Math.floor(end), text: content }];

    out.push({
      id: `C${out.length}`,
      start_sec: Math.floor(start),
      end_sec: Math.floor(end),
      content,
      // Conservamos cues/subtítulos individuales para alinear el timestamp exacto de la cita.
      items: fineItems,
    });
  }
  return out;
}

// Pipeline compartido por /ingest (subtítulos/YouTube) y /ingest-audio (Whisper).
// `resolveTranscript` se llama tras la cache y debe devolver { chunks, source } o lanzar IngestHttpError.
async function runIngestPipeline(client, {
  courseId, title, videoUrl, platformValue, explicitOrder = null, forceReindex = false,
  snapshotDataUrl = null, skipCache = false, resolveTranscript,
  responseModeOverride = null, extraResponse = {}, logLabel = 'ingest',
}) {
  await client.query('BEGIN');
  try {
    const inferredDifficulty = inferDifficultyLevel({ name: title || '' });
    await client.query(
      `INSERT INTO courses (id, name, domain_profile, difficulty_level)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [courseId, courseId === DEMO_COURSE_ID ? 'Cálculo I - Demo' : `Curso ${courseId.slice(0, 8)}`, 'quantitative', inferredDifficulty]
    );
    // si el curso ya existía con default pero el título da señal clara (UNI/admisión), actualizar
    await client.query(
      `UPDATE courses
          SET difficulty_level = $2
        WHERE id = $1
          AND difficulty_level = 'universitario'
          AND $2 <> 'universitario'`,
      [courseId, inferredDifficulty]
    );

    // Reusar lección si ya existe misma URL en ESTE curso (evita duplicados / mezclas por orden)
    let lesson = (await client.query(
      `SELECT * FROM lessons WHERE course_id = $1 AND video_url = $2 ORDER BY lesson_order ASC LIMIT 1`,
      [courseId, videoUrl]
    )).rows[0];

    let lessonId;
    let orderNum;
    if (lesson) {
      lessonId = lesson.id;
      orderNum = lesson.lesson_order;
      await client.query(`UPDATE lessons SET title = $1, platform = $2 WHERE id = $3`, [title, platformValue, lessonId]);

      // Caché por video_url + course_id: si ya está indexada y no se fuerza reindex, devolver lo guardado.
      if (!skipCache && !forceReindex) {
        const existingConcepts = (await client.query(
          `SELECT id, name, exact_quote, visual_ocr, timestamp_sec
           FROM concepts
           WHERE lesson_id = $1 AND course_id = $2
           ORDER BY timestamp_sec ASC`,
          [lessonId, courseId]
        )).rows;
        if (existingConcepts.length > 0) {
          await client.query('COMMIT');
          return {
            lesson_id: lessonId,
            lesson_order: orderNum,
            concepts_created: 0,
            edges_created: 0,
            mode: 'cache',
            warning: null,
            cached: true,
            concepts: existingConcepts,
            concepts_count: existingConcepts.length,
            anchor_reanchored: 0,
            anchor_dropped: 0,
            anchor_warnings: [],
            ...extraResponse,
          };
        }
      }
    } else {
      if (explicitOrder !== null) {
        // Manual (1..50) solo si no colisiona; si colisiona, calcular siguiente.
        const exists = (await client.query(
          `SELECT 1 FROM lessons WHERE course_id = $1 AND lesson_order = $2 LIMIT 1`,
          [courseId, explicitOrder]
        )).rows[0];
        if (!exists) {
          orderNum = explicitOrder;
        } else {
          const nextRes = await client.query(
            `SELECT COALESCE(MAX(lesson_order), 0) + 1 AS next_order FROM lessons WHERE course_id = $1`,
            [courseId]
          );
          orderNum = parseInt(nextRes.rows[0]?.next_order || 1, 10);
        }
      } else {
        const nextRes = await client.query(
          `SELECT COALESCE(MAX(lesson_order), 0) + 1 AS next_order FROM lessons WHERE course_id = $1`,
          [courseId]
        );
        orderNum = parseInt(nextRes.rows[0]?.next_order || 1, 10);
      }

      lessonId = randomUUID();
      await client.query(
        `INSERT INTO lessons (id, course_id, title, video_url, lesson_order, platform)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [lessonId, courseId, title, videoUrl, orderNum, platformValue]
      );
    }

    // 1) Obtener transcripción vía callback (subtítulos provistos / YouTube / Whisper)
    const resolved = await resolveTranscript({ lessonId, orderNum, courseId, videoUrl });
    const transcriptChunks = normalizeTranscriptChunks(resolved?.chunks);
    const transcriptSource = resolved?.source || 'provided';

    if (!Array.isArray(transcriptChunks) || transcriptChunks.length === 0) {
      throw new IngestHttpError(422, {
        error: 'La transcripción está vacía',
        detail: 'La transcripción quedó vacía tras validación; no se guarda mock.',
      });
    }

    // 2) Extraer conceptos SOLO con chunks reales (valida citas en código). Prohibido mock.
    // snapshot_data_url: aceptado para flujo universal; se usará para visual_ocr cuando
    // haya proveedor con visión configurado. Por ahora no bloquea ni activa mock.
    if (snapshotDataUrl) {
      console.log(`[${logLabel}] snapshot_data_url recibido (${Math.round(snapshotDataUrl.length/1024)}KB) · se omite enriquecimiento visual (sin proveedor de visión activo)`);
    }
    let aiResult;
    try {
      aiResult = await extraerConceptos({
        youtubeUrl: videoUrl,
        lessonOrder: orderNum,
        lessonTitle: title,
        transcriptChunks,
      });
    } catch (extractErr) {
      const detail = extractErr?.message || String(extractErr);
      console.error(`[${logLabel}] Extracción falló (sin mock).`, { courseId, videoUrl, detail });
      throw new IngestHttpError(422, {
        error: 'No se pudieron extraer conceptos verificables desde la transcripción',
        detail,
      });
    }

    // Un reindexado que no encuentra nada no puede borrar lo que ya había.
    if (forceReindex && !(aiResult.conceptos || []).length) {
      throw new IngestHttpError(422, {
        error: 'El reindexado no encontró conceptos con evidencia',
        detail: 'Se conservan los conceptos y relaciones anteriores.',
      });
    }

    // forceReindex debe reemplazar, no acumular: los conceptos/chunks de la pasada anterior
    // seguían en el grafo aunque la nueva extracción ya estuviera corregida.
    if (forceReindex) {
      const removed = await client.query(
        `DELETE FROM concepts WHERE lesson_id = $1 AND course_id = $2`,
        [lessonId, courseId]
      );
      await client.query(`DELETE FROM chunks WHERE lesson_id = $1`, [lessonId]);
      console.log(`[${logLabel}] forceReindex: eliminados ${removed.rowCount} conceptos anteriores de la lección ${orderNum}`);
    }

    // Persistir chunks reales para contexto de preguntas (±90s). Sin embeddings.
    const existingChunks = (await client.query(`SELECT 1 FROM chunks WHERE lesson_id = $1 LIMIT 1`, [lessonId])).rows[0];
    if (!existingChunks) {
      for (const ch of transcriptChunks) {
        const content = String(ch.content || '').trim();
        if (!content) continue;
        await client.query(
          `INSERT INTO chunks (id, lesson_id, start_sec, end_sec, content, embedding)
           VALUES ($1,$2,$3,$4,$5,NULL)`,
          [randomUUID(), lessonId, Math.max(0, parseInt(ch.start_sec || 0, 10)), Math.max(0, parseInt(ch.end_sec || 0, 10)), content]
        );
      }
    }

    let conceptsCreated = 0;
    let edgesCreated = 0;
    const createdConceptIds = [];

    for (const c of aiResult.conceptos || []) {
      const conceptName = String(c.name || c.nombre || 'Concepto');
      const exactQuote = String(c.exact_quote || c.cita_audio || '');
      const visualOcr = c.visual_ocr || c.contenido_visual || null;
      const timestampSec = Math.max(0, parseInt(c.timestamp_sec || 0, 10));

      // Idempotencia: si ya existe un concepto con mismo nombre y lesson, lo actualizamos
      const existing = (await client.query(
        `SELECT id FROM concepts WHERE lesson_id = $1 AND lower(name) = lower($2) LIMIT 1`,
        [lessonId, conceptName]
      )).rows[0];

      let conceptId;
      if (existing) {
        conceptId = existing.id;
        await client.query(
          `UPDATE concepts SET exact_quote=$1, visual_ocr=$2, timestamp_sec=$3 WHERE id=$4`,
          [exactQuote, visualOcr, timestampSec, conceptId]
        );
      } else {
        conceptId = randomUUID();
        await client.query(
          `INSERT INTO concepts (id, course_id, lesson_id, chunk_id, name, exact_quote, visual_ocr, timestamp_sec, embedding)
           VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,NULL)`,
          [conceptId, courseId, lessonId, conceptName, exactQuote, visualOcr, timestampSec]
        );
        conceptsCreated++;
      }
      createdConceptIds.push(conceptId);

      await client.query(
        `INSERT INTO student_mastery (concept_id, mastery_score, status, attempts, last_tested_at, evidence, uncertainty, session_turns, last_flaw)
         VALUES ($1, 0.5, 'unknown', 0, NULL, $2::jsonb, 1.0, 0, NULL)
         ON CONFLICT (concept_id) DO NOTHING`,
        [conceptId, JSON.stringify(defaultEvidence())]
      );
    }

    // Relaciones reales: la lección nueva se conecta con conceptos anteriores del MISMO curso.
    // Reemplaza la antigua heurística hardcodeada a "Derivada como pendiente".
    if (createdConceptIds.length > 0) {
      const relResult = forceReindex
        ? await applyRelationEdges(client, courseId, { replace: true })
        : await applyRelationEdges(client, courseId, { targetIds: createdConceptIds });
      edgesCreated = relResult.edges_created;
      console.log(`[edges] course=${courseId} lesson=${orderNum} nuevas=${edgesCreated} candidatos=${relResult.candidates} mode=${relResult.mode}`);
    }

    await client.query('COMMIT');
    const responseMode = responseModeOverride
      || ((aiResult.mode === 'mock-fallback') ? 'mock_fallback' : (aiResult.mode || mode()));
    const warning = aiResult.warning || null;
    if (warning) console.warn(`[${logLabel}] course=${courseId} lesson=${lessonId} mode=${responseMode} warning=${warning}`);
    console.log(`[${logLabel}] course=${courseId} lesson=${lessonId} order=${orderNum} concepts=${conceptsCreated} mode=${responseMode} source=${transcriptSource}`);

    // devolver conceptos guardados para verificación/debug (timestamps alineados)
    const savedConcepts = (await client.query(
      `SELECT id, name, exact_quote, visual_ocr, timestamp_sec
       FROM concepts WHERE lesson_id = $1 AND course_id = $2
       ORDER BY timestamp_sec ASC`,
      [lessonId, courseId]
    )).rows;

    return {
      lesson_id: lessonId,
      lesson_order: orderNum,
      concepts_created: conceptsCreated,
      edges_created: edgesCreated,
      mode: responseMode,
      warning,
      concepts: savedConcepts,
      concepts_count: savedConcepts.length,
      anchor_reanchored: aiResult?.anchor_reanchored || 0,
      anchor_dropped: aiResult?.anchor_dropped || 0,
      anchor_warnings: aiResult?.anchor_warnings || [],
      transcript_source: transcriptSource,
      chunks_count: transcriptChunks.length,
      ...extraResponse,
    };
  } catch (err) {
    if (err instanceof IngestHttpError) {
      await client.query('ROLLBACK');
      throw err;
    }
    await client.query('ROLLBACK');
    throw err;
  }
}

// 1) POST /courses/:id/ingest
app.post('/courses/:id/ingest', async (req, res) => {
  const courseId = req.params.id;
  const { title, video_url, lesson_order, transcript, platform, forceReindex } = req.body || {};
  if (!isUuid(courseId)) return res.status(400).json({ error: 'course_id inválido (UUID requerido)' });
  if (!title || !video_url) {
    return res.status(400).json({ error: 'title y video_url son requeridos' });
  }
  // lesson_order: solo aceptar valor explícito pequeño/válido (input manual). Si no, se calcula en DB.
  const explicitOrder = (lesson_order !== undefined && lesson_order !== null && String(lesson_order).trim() !== '')
    ? parseInt(lesson_order, 10)
    : null;
  if (explicitOrder !== null && (Number.isNaN(explicitOrder) || explicitOrder < 1 || explicitOrder > 50)) {
    return res.status(400).json({ error: 'lesson_order manual inválido (usa 1..50) o omítelo para autocalcular' });
  }

  const { snapshot_data_url } = req.body || {};
  const transcriptProvided = Object.prototype.hasOwnProperty.call(req.body || {}, 'transcript');
  const hasTranscriptInput = Array.isArray(transcript) && transcript.length > 0;
  const providedChunks = hasTranscriptInput ? normalizeTranscriptChunks(transcript) : null;
  if (transcriptProvided && (!Array.isArray(providedChunks) || providedChunks.length === 0)) {
    return res.status(422).json({
      error: 'La transcripción proporcionada está vacía o no es válida',
      detail: 'Cada bloque debe tener start_sec numérico >= 0, end_sec >= start_sec y content no vacío.',
    });
  }
  let platformValue = String(platform || (hasTranscriptInput ? 'web_video' : 'youtube')).trim().toLowerCase() || 'youtube';
  if (!ALLOWED_PLATFORMS.has(platformValue)) platformValue = hasTranscriptInput ? 'web_video' : 'youtube';
  const snapshotDataUrl = (typeof snapshot_data_url === 'string' && snapshot_data_url.startsWith('data:image/'))
    ? snapshot_data_url.slice(0, 2_500_000) // límite defensivo
    : null;

  const client = await pool.connect();
  try {
    const payload = await runIngestPipeline(client, {
      courseId,
      title,
      videoUrl: video_url,
      platformValue,
      explicitOrder,
      forceReindex: !!forceReindex,
      snapshotDataUrl,
      resolveTranscript: async () => {
        if (hasTranscriptInput) {
          const transcriptMaxSec = providedChunks.reduce((m, c) => Math.max(m, Number(c.end_sec || 0)), 0);
          console.log(`[ingest] transcript PROVIDED source=provided:${platformValue} chunks=${providedChunks.length} max_sec=${transcriptMaxSec}`);
          return { chunks: providedChunks, source: `provided:${platformValue}` };
        }
        throw new IngestHttpError(422, {
          error: 'Falta la transcripción de la clase',
          detail: 'AulaTrace no descarga subtítulos de YouTube ni de otras plataformas. Sube el archivo .vtt o .srt de la clase.',
        });
      },
    });
    res.json(payload);
  } catch (err) {
    if (err instanceof IngestHttpError) return res.status(err.status).json(err.body);
    console.error('POST /courses/:id/ingest error', err);
    res.status(500).json({ error: 'Error al ingestar la clase', detail: err.message });
  } finally {
    client.release();
  }
});

// 1b) POST /courses/:id/ingest-audio - audio de pestaña -> Whisper -> mismo pipeline de conceptos/grafo
app.post('/courses/:id/ingest-audio', audioUploadMiddleware, async (req, res) => {
  const courseId = req.params.id;
  if (!isUuid(courseId)) return res.status(400).json({ error: 'course_id inválido (UUID requerido)' });
  if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
    return res.status(400).json({ error: 'Se requiere un archivo de audio no vacío en el campo "audio".' });
  }

  const { video_url, title, platform, start_offset_sec, forceReindex } = req.body || {};
  const videoUrl = String(video_url || `local://audio/${Date.now()}`).split('&t=')[0];
  const safeTitle = String(title || '').trim() || 'Clase (audio)';
  let platformValue = String(platform || 'tab_audio').trim().toLowerCase() || 'tab_audio';
  if (!ALLOWED_PLATFORMS.has(platformValue)) platformValue = 'tab_audio';
  const rawOffset = Number(start_offset_sec);
  const offsetSec = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;

  let transcription;
  try {
    transcription = await transcribirAudioConWhisper(req.file.buffer, req.file.originalname, req.file.mimetype);
  } catch (err) {
    console.error('[ingest-audio] Transcripción Whisper falló (sin mock).', err?.message || err);
    return res.status(422).json({ error: 'No se pudo transcribir el audio', detail: err?.message || String(err) });
  }

  const segments = (transcription.segments || [])
    .map((s) => {
      const start = Math.max(0, Math.floor(Number(s.start_sec) + offsetSec));
      const end = Math.max(start, Math.floor(Number(s.end_sec) + offsetSec));
      return { start_sec: start, end_sec: end, content: String(s.content || '').trim() };
    })
    .filter((s) => s.content);
  if (segments.length === 0) {
    return res.status(422).json({
      error: 'La transcripción de audio quedó vacía',
      detail: 'Whisper no devolvió segmentos utilizables. No se guarda mock.',
    });
  }
  console.log(`[ingest-audio] whisper segments=${segments.length} offset=${offsetSec} provider=${transcription.provider} model=${transcription.model}`);

  const client = await pool.connect();
  try {
    const payload = await runIngestPipeline(client, {
      courseId,
      title: safeTitle,
      videoUrl,
      platformValue,
      explicitOrder: null,
      forceReindex: forceReindex === true || forceReindex === 'true',
      snapshotDataUrl: null,
      skipCache: true,
      logLabel: 'ingest-audio',
      responseModeOverride: 'whisper',
      extraResponse: {
        segments_count: segments.length,
        start_offset_sec: offsetSec,
        audio_duration_sec: transcription.duration,
        whisper_provider: transcription.provider,
      },
      resolveTranscript: async () => ({ chunks: segments, source: 'whisper' }),
    });
    res.json(payload);
  } catch (err) {
    if (err instanceof IngestHttpError) return res.status(err.status).json(err.body);
    console.error('POST /courses/:id/ingest-audio error', err);
    res.status(500).json({ error: 'Error al ingestar el audio', detail: err.message });
  } finally {
    client.release();
  }
});

// 2) GET /courses/:id/graph
app.get('/courses/:id/graph', async (req, res) => {
  const courseId = req.params.id;
  if (!isUuid(courseId)) return res.status(400).json({ error: 'course_id inválido' });
  try {
    const nodesRes = await query(
      `SELECT c.id, c.course_id, c.lesson_id, c.name, c.exact_quote, c.visual_ocr, c.timestamp_sec,
              l.title AS lesson_title, l.video_url, l.lesson_order,
              COALESCE(sm.status, 'unknown') AS status,
              COALESCE(sm.mastery_score, 0.5) AS mastery_score,
              COALESCE(sm.attempts, 0) AS attempts
       FROM concepts c
       JOIN lessons l ON l.id = c.lesson_id
       LEFT JOIN student_mastery sm ON sm.concept_id = c.id
       WHERE c.course_id = $1
       ORDER BY l.lesson_order ASC, c.timestamp_sec ASC`,
      [courseId]
    );
    const edgesRes = await query(
      `SELECT e.id, e.prerequisite_id, e.dependent_id, e.justification, e.confidence
       FROM concept_edges e
       JOIN concepts pc ON pc.id = e.prerequisite_id
       JOIN concepts c ON c.id = e.dependent_id
       WHERE c.course_id = $1 AND pc.course_id = $1`,
      [courseId]
    );
    res.json({ course_id: courseId, nodes: nodesRes.rows, edges: edgesRes.rows });
  } catch (err) {
    console.error('GET /courses/:id/graph error', err);
    res.status(500).json({ error: 'Error al obtener grafo', detail: err.message });
  }
});

// 3) GET /lessons/:id/question
app.get('/lessons/:id/question', async (req, res) => {
  const lessonId = req.params.id;
  if (!isUuid(lessonId)) return res.status(400).json({ error: 'lesson_id inválido' });
  try {
    const excludeRaw = String(req.query.excludeConceptIds || req.query.exclude || '').trim();
    const excludeConceptIds = excludeRaw
      ? excludeRaw.split(',').map((s) => s.trim()).filter((s) => isUuid(s))
      : [];

    const lessonRes = await query(`SELECT id, course_id FROM lessons WHERE id = $1`, [lessonId]);
    const lesson = lessonRes.rows[0];
    if (!lesson) return res.status(404).json({ error: 'Lección no encontrada' });

    const lessonInfo = (await query(
      `SELECT l.id, l.title, l.course_id, co.domain_profile, co.difficulty_level, co.name AS course_name
       FROM lessons l JOIN courses co ON co.id = l.course_id WHERE l.id = $1`,
      [lessonId]
    )).rows[0];
    const difficultyLevel = normalizeDifficultyLevel(lessonInfo?.difficulty_level || inferDifficultyLevel({ name: lessonInfo?.course_name || '', title: lessonInfo?.title || '' }));

    // Traer conceptos de la lección + del curso (fallback) para poder "seguir avanzando"
    const conceptsRes = await query(
      `SELECT c.id, c.name, c.lesson_id, c.timestamp_sec, c.exact_quote, c.visual_ocr,
              co.domain_profile,
              sm.evidence, sm.uncertainty, sm.session_turns, sm.last_flaw,
              COALESCE(sm.status, 'unknown') AS mastery_status,
              COALESCE(sm.mastery_score, 0.5) AS mastery_score,
              CASE WHEN c.lesson_id = $1 THEN 0 ELSE 1 END AS lesson_priority
       FROM concepts c
       JOIN courses co ON co.id = c.course_id
       LEFT JOIN student_mastery sm ON sm.concept_id = c.id
       WHERE c.course_id = $2
       ORDER BY lesson_priority ASC, c.timestamp_sec DESC`,
      [lessonId, lesson.course_id]
    );
    if (conceptsRes.rows.length === 0) return res.status(404).json({ error: 'No hay conceptos para esta lección/curso' });

    const excludedSet = new Set(excludeConceptIds);
    const poolCandidates = conceptsRes.rows.filter((c) => !excludedSet.has(c.id));
    const allExcluded = poolCandidates.length === 0;
    const candidates = allExcluded ? conceptsRes.rows : poolCandidates;

    // Helper: buscar prerrequisito del concepto
    const getPrereq = async (conceptId) => {
      const edgeRes = await query(
        `SELECT e.prerequisite_id, pc.name AS prerequisite_name, pc.exact_quote, pc.visual_ocr
         FROM concept_edges e
         JOIN concepts pc ON pc.id = e.prerequisite_id
         WHERE e.dependent_id = $1 LIMIT 1`,
        [conceptId]
      );
      return edgeRes.rows[0] || null;
    };

    // Prioridad:
    // 1) (si NO se excluyeron todos) concepto de la lección actual con prerrequisito
    // 2) concepto de la lección actual / pool priorizado con menor mastery_score
    // 3) si ya se recorrieron todos (allExcluded): menor mastery_score del curso/lección (permite practicar sin bloquear)
    let chosen = candidates[0];
    let prereq = null;

    const lessonCandidates = candidates.filter((c) => c.lesson_id === lessonId);
    const searchOrder = lessonCandidates.length > 0 ? lessonCandidates : candidates;

    if (!allExcluded) {
      // 1) preferir dependiente con prereq
      for (const c of searchOrder) {
        const p = await getPrereq(c.id);
        if (p) { chosen = c; prereq = p; break; }
      }
    }

    // 2/3) elegir por menor mastery_score dentro del pool priorizado (o global si allExcluded)
    if (!prereq) {
      const sorted = [...searchOrder].sort((a, b) => {
        const ma = Number(a.mastery_score ?? 0.5);
        const mb = Number(b.mastery_score ?? 0.5);
        if (ma !== mb) return ma - mb; // menor dominio primero
        if (a.lesson_priority !== b.lesson_priority) return a.lesson_priority - b.lesson_priority;
        return Number(b.timestamp_sec || 0) - Number(a.timestamp_sec || 0);
      });
      chosen = sorted[0] || chosen;
      prereq = await getPrereq(chosen.id);
    }

    const domainProfile = normalizeDomainProfile(chosen.domain_profile);
    const evidence = normalizeEvidence(chosen.evidence || defaultEvidence());
    const probeType = ['application', 'error_spot', 'transfer'].find((p) => !evidence[`${p}_passed`]) || 'application';

    // Contexto real del tramo de la clase (±90s) para que la pregunta salga de lo enseñado.
    const contextWindowSec = 90;
    const contextRows = (await query(
      `SELECT content
       FROM chunks
       WHERE lesson_id = $1
         AND start_sec <= $2
         AND end_sec >= $3
       ORDER BY start_sec ASC
       LIMIT 8`,
      [chosen.lesson_id || lessonId, Number(chosen.timestamp_sec || 0) + contextWindowSec, Math.max(0, Number(chosen.timestamp_sec || 0) - contextWindowSec)]
    )).rows;
    const conceptContext = contextRows.map((r) => String(r.content || '')).join(' ').replace(/\s+/g, ' ').trim().slice(0, 1800);

    let q;
    try {
      q = await generarPregunta(
        { name: chosen.name, exact_quote: chosen.exact_quote, visual_ocr: chosen.visual_ocr, timestamp_sec: chosen.timestamp_sec },
        prereq ? { name: prereq.prerequisite_name, exact_quote: prereq.exact_quote } : null,
        domainProfile,
        evidence,
        chosen.last_flaw || null,
        probeType,
        { difficultyLevel, lessonTitle: lessonInfo?.title || '', contextChunks: conceptContext }
      );
    } catch (_e) {
      q = {
        question: buildConceptQuestion(chosen.name),
        probe_type: probeType,
        expected_focus: 'Aplicación básica',
        verification_hint: 'Explica con un ejemplo concreto.',
        expected_answer: null,
        numeric_target: null,
        solution_steps: null,
      };
    }

    rememberQuestionState(chosen.id, q);

    res.json({
      lesson_id: lessonId,
      concept_id: chosen.id,
      concept_name: chosen.name,
      prerequisite_id: prereq?.prerequisite_id || null,
      prerequisite_name: prereq?.prerequisite_name || null,
      question: q.question,
      probe_type: q.probe_type || probeType,
      expected_focus: q.expected_focus || null,
      verification_hint: q.verification_hint || null,
      domain_profile: domainProfile,
      // Se guardan en estado servidor para evaluar; no se muestran al alumno en la UI.
    });
  } catch (err) {
    console.error('GET /lessons/:id/question error', err);
    res.status(500).json({ error: 'Error al generar pregunta', detail: err.message });
  }
});

// 4) POST /evaluate (evaluador agéntico, compatible con formato legacy)
app.post('/evaluate', async (req, res) => {
  const { concept_id, question, student_answer, probe_type } = req.body || {};
  if (!concept_id || !question || student_answer === undefined) {
    return res.status(400).json({ error: 'concept_id, question y student_answer son requeridos' });
  }
  try {
    const conceptRes = await query(
      `SELECT c.*, l.video_url, l.title AS lesson_title, l.lesson_order,
              co.domain_profile,
              sm.evidence, sm.uncertainty, sm.session_turns, sm.last_flaw, sm.status AS mastery_status
       FROM concepts c
       JOIN lessons l ON l.id = c.lesson_id
       JOIN courses co ON co.id = c.course_id
       LEFT JOIN student_mastery sm ON sm.concept_id = c.id
       WHERE c.id = $1`,
      [concept_id]
    );
    const concept = conceptRes.rows[0];
    if (!concept) return res.status(404).json({ error: 'Concepto no encontrado' });

    const edgeRes = await query(
      `SELECT e.prerequisite_id, pc.name AS prerequisite_name, pc.exact_quote, pc.visual_ocr, pc.timestamp_sec,
              pl.video_url AS prereq_video_url, pl.title AS prereq_lesson_title, pl.lesson_order AS prereq_lesson_order
       FROM concept_edges e
       JOIN concepts pc ON pc.id = e.prerequisite_id
       JOIN lessons pl ON pl.id = pc.lesson_id
       WHERE e.dependent_id = $1 LIMIT 1`,
      [concept_id]
    );
    const prereq = edgeRes.rows[0] || null;

    const prevEvidence = normalizeEvidence(concept.evidence || defaultEvidence());
    const prevTurns = Number(concept.session_turns || 0);
    const hasPostJump = !!prevEvidence.post_jump_only || concept.mastery_status === 'weak';
    const domainProfile = normalizeDomainProfile(concept.domain_profile);
    const requestedProbe = ['application', 'error_spot', 'transfer'].includes(probe_type)
      ? probe_type
      : (['application', 'error_spot', 'transfer'].find((p) => !prevEvidence[`${p}_passed`]) || 'application');

    const qState = getQuestionState(concept_id, question);

    const evalResult = await evaluarTurnoAgentico({
      concepto: { name: concept.name, exact_quote: concept.exact_quote, visual_ocr: concept.visual_ocr },
      prerrequisito: prereq ? { name: prereq.prerequisite_name, exact_quote: prereq.exact_quote } : null,
      domainProfile,
      question,
      probeType: requestedProbe,
      studentAnswer: String(student_answer),
      evidence: prevEvidence,
      sessionTurns: prevTurns,
      hasPostJump,
      expectedAnswer: qState?.expected_answer ?? null,
      numericTarget: qState?.numeric_target ?? null,
      solutionSteps: qState?.solution_steps ?? null,
    });

    const nextTurns = prevTurns + 1;
    const newEvidence = normalizeEvidence(evalResult.evidence || prevEvidence);
    const nextAction = evalResult.next_action || 'probe_deeper';
    const isCorrect = evalResult.verdict === 'correct';
    const detectedFlaw = evalResult.detected_flaw || null;

    // Persistir estado del concepto evaluado según acción
    if (nextAction === 'mark_mastered' || (isCorrect && canMarkMastered(newEvidence, { hasPostJump, verdict: evalResult.verdict }))) {
      await query(
        `INSERT INTO student_mastery (concept_id, mastery_score, status, attempts, last_tested_at, evidence, uncertainty, session_turns, last_flaw)
         VALUES ($1, $2, 'mastered', 1, NOW(), $3::jsonb, $4, $5, $6)
         ON CONFLICT (concept_id) DO UPDATE SET
           mastery_score = GREATEST(student_mastery.mastery_score, $2),
           status = 'mastered',
           attempts = student_mastery.attempts + 1,
           last_tested_at = NOW(),
           evidence = $3::jsonb,
           uncertainty = $4,
           session_turns = $5,
           last_flaw = $6`,
        [concept_id, 0.9, JSON.stringify(newEvidence), Number(evalResult.uncertainty ?? 0.2), nextTurns, detectedFlaw]
      );

      // Compatibilidad: si la extensión espera el formato simple, igual respondemos is_correct true
      return res.json({
        is_correct: true,
        feedback: evalResult.feedback,
        mode: evalResult.mode || mode(),
        // Campos agénticos extra (no rompen a la extensión actual)
        verdict: evalResult.verdict,
        next_action: 'mark_mastered',
        next_probe_type: evalResult.next_probe_type || null,
        followup_question: null,
        evidence: newEvidence,
        uncertainty: Number(evalResult.uncertainty ?? 0.2),
        session_turns: nextTurns,
      });
    }

    if (nextAction === 'jump_prerequisite') {
      // Marcar concepto actual como weak y bajar evidencia
      await query(
        `INSERT INTO student_mastery (concept_id, mastery_score, status, attempts, last_tested_at, evidence, uncertainty, session_turns, last_flaw)
         VALUES ($1, 0.2, 'weak', 1, NOW(), $2::jsonb, $3, $4, $5)
         ON CONFLICT (concept_id) DO UPDATE SET
           mastery_score = LEAST(student_mastery.mastery_score, 0.3),
           status = 'weak',
           attempts = student_mastery.attempts + 1,
           last_tested_at = NOW(),
           evidence = $2::jsonb,
           uncertainty = $3,
           session_turns = $4,
           last_flaw = $5`,
        [concept_id, JSON.stringify(newEvidence), Number(evalResult.uncertainty ?? 0.85), nextTurns, detectedFlaw]
      );

      if (prereq) {
        await query(
          `INSERT INTO student_mastery (concept_id, mastery_score, status, attempts, last_tested_at, evidence, uncertainty, session_turns, last_flaw)
           VALUES ($1, 0.2, 'weak', 0, NOW(), $2::jsonb, 1.0, 0, $3)
           ON CONFLICT (concept_id) DO UPDATE SET
             mastery_score = LEAST(student_mastery.mastery_score, 0.2),
             status = 'weak',
             last_tested_at = NOW(),
             evidence = COALESCE(student_mastery.evidence, $2::jsonb),
             uncertainty = GREATEST(student_mastery.uncertainty, 0.8),
             last_flaw = COALESCE($3, student_mastery.last_flaw)`,
          [prereq.prerequisite_id, JSON.stringify({ ...defaultEvidence(), post_jump_only: false }), detectedFlaw]
        );

        return res.json({
          is_correct: false,
          feedback: evalResult.feedback,
          gap: {
            concept_id: prereq.prerequisite_id,
            concept_name: prereq.prerequisite_name,
            lesson_title: prereq.prereq_lesson_title,
            lesson_order: prereq.prereq_lesson_order,
            video_url: prereq.prereq_video_url,
            timestamp_sec: prereq.timestamp_sec,
            exact_quote: prereq.exact_quote,
            visual_ocr: prereq.visual_ocr,
          },
          followup_question: buildFollowupQuestion(prereq.prerequisite_name),
          mode: evalResult.mode || mode(),
          verdict: evalResult.verdict,
          next_action: 'jump_prerequisite',
          next_probe_type: evalResult.next_probe_type || null,
          detected_flaw: detectedFlaw,
          evidence: newEvidence,
          uncertainty: Number(evalResult.uncertainty ?? 0.85),
          session_turns: nextTurns,
        });
      }

      return res.json({
        is_correct: false,
        feedback: evalResult.feedback,
        gap: null,
        followup_question: `Intenta de nuevo: aplica "${concept.name}" en un caso concreto.`,
        mode: evalResult.mode || mode(),
        verdict: evalResult.verdict,
        next_action: 'jump_prerequisite',
        next_probe_type: evalResult.next_probe_type || null,
        detected_flaw: detectedFlaw,
        evidence: newEvidence,
        uncertainty: Number(evalResult.uncertainty ?? 0.85),
        session_turns: nextTurns,
      });
    }

    // probe_deeper / cap_reached: mantener en revisión (unknown/weak según evidencia) y devolver followup
    const status = nextAction === 'cap_reached' ? (isCorrect ? 'mastered' : 'weak') : 'unknown';
    const masteryScore = isCorrect ? 0.7 : 0.35;
    await query(
      `INSERT INTO student_mastery (concept_id, mastery_score, status, attempts, last_tested_at, evidence, uncertainty, session_turns, last_flaw)
       VALUES ($1, $2, $3, 1, NOW(), $4::jsonb, $5, $6, $7)
       ON CONFLICT (concept_id) DO UPDATE SET
         mastery_score = $2,
         status = $3,
         attempts = student_mastery.attempts + 1,
         last_tested_at = NOW(),
         evidence = $4::jsonb,
         uncertainty = $5,
         session_turns = $6,
         last_flaw = $7`,
      [concept_id, masteryScore, status, JSON.stringify(newEvidence), Number(evalResult.uncertainty ?? 0.5), nextTurns, detectedFlaw]
    );

    return res.json({
      is_correct: false, // compat: la extensión solo marca verde en true; usamos false para seguir preguntando
      feedback: evalResult.feedback,
      gap: null,
      followup_question: evalResult.followup_question || `Dame un ejemplo concreto donde apliques "${concept.name}".`,
      mode: evalResult.mode || mode(),
      verdict: evalResult.verdict,
      next_action: nextAction,
      next_probe_type: evalResult.next_probe_type || null,
      detected_flaw: detectedFlaw,
      evidence: newEvidence,
      uncertainty: Number(evalResult.uncertainty ?? 0.5),
      session_turns: nextTurns,
    });
  } catch (err) {
    console.error('POST /evaluate error', err);
    res.status(500).json({ error: 'Error al evaluar respuesta', detail: err.message });
  }
});

// 5) POST /reevaluate (post-jump: confirma base y permite volver al concepto original)
app.post('/reevaluate', async (req, res) => {
  const { concept_id, question, student_answer } = req.body || {};
  if (!concept_id || !question || student_answer === undefined) {
    return res.status(400).json({ error: 'concept_id, question y student_answer son requeridos' });
  }
  try {
    const conceptRes = await query(
      `SELECT c.id, c.name, c.exact_quote, c.visual_ocr, co.domain_profile,
              sm.evidence, sm.uncertainty, sm.session_turns, sm.last_flaw
       FROM concepts c
       JOIN courses co ON co.id = c.course_id
       LEFT JOIN student_mastery sm ON sm.concept_id = c.id
       WHERE c.id = $1`,
      [concept_id]
    );
    const concept = conceptRes.rows[0];
    if (!concept) return res.status(404).json({ error: 'Concepto no encontrado' });

    const domainProfile = normalizeDomainProfile(concept.domain_profile);
    const prevEvidence = normalizeEvidence(concept.evidence || defaultEvidence());
    // en post-jump evaluamos principalmente aplicación/corrección de la base
    const evalResult = await evaluarTurnoAgentico({
      concepto: { name: concept.name, exact_quote: concept.exact_quote, visual_ocr: concept.visual_ocr },
      prerrequisito: null,
      domainProfile,
      question,
      probeType: 'application',
      studentAnswer: String(student_answer),
      evidence: { ...prevEvidence, post_jump_only: true },
      sessionTurns: Number(concept.session_turns || 0),
      hasPostJump: true,
    });

    const passed = evalResult.verdict === 'correct';
    const nextEvidence = normalizeEvidence(evalResult.evidence || prevEvidence);
    if (passed) nextEvidence.application_passed = true;
    nextEvidence.post_jump_only = true;

    const status = passed ? 'mastered' : 'weak';
    const masteryScore = passed ? 0.9 : 0.3;
    const uncertainty = passed ? 0.25 : Number(evalResult.uncertainty ?? 0.7);

    await query(
      `INSERT INTO student_mastery (concept_id, mastery_score, status, attempts, last_tested_at, evidence, uncertainty, session_turns, last_flaw)
       VALUES ($1, $2, $3, 1, NOW(), $4::jsonb, $5, $6, $7)
       ON CONFLICT (concept_id) DO UPDATE SET
         mastery_score = $2,
         status = $3,
         attempts = student_mastery.attempts + 1,
         last_tested_at = NOW(),
         evidence = $4::jsonb,
         uncertainty = $5,
         session_turns = student_mastery.session_turns,
         last_flaw = $7`,
      [concept_id, masteryScore, status, JSON.stringify(nextEvidence), uncertainty, Number(concept.session_turns || 0), passed ? null : (evalResult.detected_flaw || concept.last_flaw || null)]
    );

    res.json({
      passed,
      status,
      mastery_score: masteryScore,
      feedback: evalResult.feedback,
      mode: evalResult.mode || mode(),
      verdict: evalResult.verdict,
      next_action: passed ? 'return_to_target' : 'probe_deeper',
      detected_flaw: evalResult.detected_flaw || null,
      evidence: nextEvidence,
      uncertainty,
    });
  } catch (err) {
    console.error('POST /reevaluate error', err);
    res.status(500).json({ error: 'Error al reevaluar', detail: err.message });
  }
});

// Endpoint auxiliar: listar lecciones de un curso (útil para la extensión)
app.get('/courses/:id/lessons', async (req, res) => {
  const courseId = req.params.id;
  if (!isUuid(courseId)) return res.status(400).json({ error: 'course_id inválido' });
  try {
    const r = await query(
      `SELECT id, course_id, title, video_url, lesson_order, platform
       FROM lessons WHERE course_id = $1 ORDER BY lesson_order ASC`,
      [courseId]
    );
    res.json({ course_id: courseId, lessons: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'Error al listar lecciones', detail: err.message });
  }
});

export const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`AulaTrace backend escuchando en http://localhost:${PORT} (mode=${mode()})`);
});
