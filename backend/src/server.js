import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { randomUUID } from 'crypto';
import { query, pool } from './db.js';
import { obtenerTranscripcionYouTube, extraerConceptos, evaluateAnswer, generarPregunta, evaluarTurnoAgentico, mode } from './aiService.js';

dotenv.config();

const app = express();
const PORT = parseInt(process.env.PORT || '3003', 10);
const DEMO_COURSE_ID = '11111111-1111-1111-1111-111111111111';

app.use(cors());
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
      `SELECT c.id, c.name,
              COUNT(DISTINCT l.id)::int AS lessons_count,
              COUNT(DISTINCT co.id)::int AS concepts_count,
              COUNT(DISTINCT CASE WHEN sm.status = 'weak' THEN co.id END)::int AS weak_count,
              COUNT(DISTINCT CASE WHEN sm.status = 'mastered' THEN co.id END)::int AS mastered_count
       FROM courses c
       LEFT JOIN lessons l ON l.course_id = c.id
       LEFT JOIN concepts co ON co.course_id = c.id
       LEFT JOIN student_mastery sm ON sm.concept_id = co.id
       GROUP BY c.id, c.name
       ORDER BY c.name ASC`
    );
    res.json({ courses: r.rows });
  } catch (err) {
    console.error('GET /courses error', err);
    res.status(500).json({ error: 'Error al listar cursos', detail: err.message });
  }
});

const DOMAIN_PROFILES = new Set(['quantitative', 'procedural_code', 'argumentative', 'factual_systems']);

function normalizeDomainProfile(v) {
  const p = String(v || 'quantitative').trim();
  return DOMAIN_PROFILES.has(p) ? p : 'quantitative';
}

function defaultEvidence() {
  return { application_passed: false, error_spot_passed: false, transfer_passed: false, post_jump_only: false };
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
  const { name, domain_profile } = req.body || {};
  const cleanName = String(name || '').trim();
  if (!cleanName) return res.status(400).json({ error: 'name es requerido' });
  const domainProfile = normalizeDomainProfile(domain_profile);
  try {
    const id = randomUUID();
    await query(
      `INSERT INTO courses (id, name, domain_profile) VALUES ($1, $2, $3)`,
      [id, cleanName, domainProfile]
    );
    res.status(201).json({ id, name: cleanName, domain_profile: domainProfile });
  } catch (err) {
    console.error('POST /courses error', err);
    res.status(500).json({ error: 'Error al crear curso', detail: err.message });
  }
});

// 1) POST /courses/:id/ingest
app.post('/courses/:id/ingest', async (req, res) => {
  const courseId = req.params.id;
  const { title, video_url, lesson_order } = req.body || {};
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

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO courses (id, name, domain_profile) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
      [courseId, courseId === DEMO_COURSE_ID ? 'Cálculo I - Demo' : `Curso ${courseId.slice(0, 8)}`, 'quantitative']
    );

    // Reusar lección si ya existe misma URL en ESTE curso (evita duplicados / mezclas por orden)
    let lesson = (await client.query(
      `SELECT * FROM lessons WHERE course_id = $1 AND video_url = $2 ORDER BY lesson_order ASC LIMIT 1`,
      [courseId, video_url]
    )).rows[0];

    let lessonId;
    let orderNum;
    if (lesson) {
      lessonId = lesson.id;
      orderNum = lesson.lesson_order;
      await client.query(`UPDATE lessons SET title = $1 WHERE id = $2`, [title, lessonId]);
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
         VALUES ($1,$2,$3,$4,$5,'youtube')`,
        [lessonId, courseId, title, video_url, orderNum]
      );
    }

    // 1) Obtener transcripción REAL (obligatoria). Prohibido mock/fallback inventado.
    let transcript;
    try {
      transcript = await obtenerTranscripcionYouTube(video_url);
    } catch (transcriptErr) {
      await client.query('ROLLBACK');
      const detail = transcriptErr?.message || String(transcriptErr);
      console.error('[ingest] Transcripción falló. NO se llamará al LLM ni se guardará mock.', { courseId, video_url, detail });
      return res.status(422).json({
        error: 'No se pudo obtener la transcripción del video',
        detail,
      });
    }

    const transcriptChunks = Array.isArray(transcript?.chunks) ? transcript.chunks : [];
    if (transcriptChunks.length === 0) {
      await client.query('ROLLBACK');
      const detail = 'La transcripción se obtuvo pero no produjo chunks utilizables.';
      console.error('[ingest] ' + detail, { courseId, video_url });
      return res.status(422).json({
        error: 'No se pudo obtener la transcripción del video',
        detail,
      });
    }

    console.log(`[ingest] transcript OK source=${transcript.source} chunks=${transcriptChunks.length} max_sec=${transcript.max_sec}`);

    // 2) Extraer conceptos SOLO con chunks reales (valida citas en código)
    let aiResult;
    try {
      aiResult = await extraerConceptos({
        youtubeUrl: video_url,
        lessonOrder: orderNum,
        lessonTitle: title,
        transcriptChunks,
      });
    } catch (extractErr) {
      await client.query('ROLLBACK');
      const detail = extractErr?.message || String(extractErr);
      console.error('[ingest] Extracción falló (sin mock).', { courseId, video_url, detail });
      return res.status(422).json({
        error: 'No se pudieron extraer conceptos verificables desde la transcripción',
        detail,
      });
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

    // Heurística de arista (demo determinista): solo dentro del MISMO curso.
    // Si esta es la lección 2+ y existe "Derivada como pendiente" en ESTE curso, enlazar.
    if (orderNum >= 2 && createdConceptIds.length > 0) {
      const prereq = (await client.query(
        `SELECT c.id FROM concepts c
         JOIN lessons l ON l.id = c.lesson_id
         WHERE c.course_id = $1 AND lower(c.name) = lower($2)
         ORDER BY l.lesson_order ASC LIMIT 1`,
        [courseId, 'Derivada como pendiente']
      )).rows[0];
      const dependent = (await client.query(
        `SELECT id, name FROM concepts WHERE id = $1 AND course_id = $2`,
        [createdConceptIds[createdConceptIds.length - 1], courseId]
      )).rows[0];
      if (prereq && dependent && prereq.id !== dependent.id) {
        // Verificar que ambos conceptos pertenezcan al mismo curso antes de crear la arista
        const sameCourse = (await client.query(
          `SELECT COUNT(*)::int AS n FROM concepts WHERE id = ANY($1::uuid[]) AND course_id = $2`,
          [[prereq.id, dependent.id], courseId]
        )).rows[0]?.n;
        if (sameCourse === 2) {
          const existingEdge = (await client.query(
            `SELECT id FROM concept_edges WHERE prerequisite_id=$1 AND dependent_id=$2 LIMIT 1`,
            [prereq.id, dependent.id]
          )).rows[0];
          if (!existingEdge) {
            await client.query(
              `INSERT INTO concept_edges (id, prerequisite_id, dependent_id, justification, confidence)
               VALUES ($1,$2,$3,$4,$5)`,
              [randomUUID(), prereq.id, dependent.id, `La lección ${orderNum} requiere comprender "Derivada como pendiente" antes de "${dependent.name}".`, 0.9]
            );
            edgesCreated++;
          }
        }
      }
    }

    await client.query('COMMIT');
    const responseMode = (aiResult.mode === 'mock-fallback') ? 'mock_fallback' : (aiResult.mode || mode());
    const warning = aiResult.warning || (responseMode === 'mock' ? 'Modo mock activo (sin OPENAI_API_KEY/GEMINI_API_KEY). No se usó IA real.' : null);
    if (warning) console.warn(`[ingest] course=${courseId} lesson=${lessonId} mode=${responseMode} warning=${warning}`);
    console.log(`[ingest] course=${courseId} lesson=${lessonId} order=${orderNum} concepts=${conceptsCreated} mode=${responseMode}`);
    res.json({
      lesson_id: lessonId,
      lesson_order: orderNum,
      concepts_created: conceptsCreated,
      edges_created: edgesCreated,
      mode: responseMode,
      warning,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /courses/:id/ingest error', err);
    res.status(500).json({ error: 'Error al ingestar la clase', detail: err.message });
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
       JOIN concepts c ON c.id = e.dependent_id
       WHERE c.course_id = $1`,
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

    let q;
    try {
      q = await generarPregunta(
        { name: chosen.name, exact_quote: chosen.exact_quote, visual_ocr: chosen.visual_ocr },
        prereq ? { name: prereq.prerequisite_name, exact_quote: prereq.exact_quote } : null,
        domainProfile,
        evidence,
        chosen.last_flaw || null,
        probeType
      );
    } catch (_e) {
      q = {
        question: buildConceptQuestion(chosen.name),
        probe_type: probeType,
        expected_focus: 'Aplicación básica',
        verification_hint: 'Explica con un ejemplo concreto.',
      };
    }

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

app.listen(PORT, () => {
  console.log(`AulaTrace backend escuchando en http://localhost:${PORT} (mode=${mode()})`);
});
