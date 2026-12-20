import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { randomUUID } from 'crypto';
import { query, pool } from './db.js';
import { indexarClaseYouTube, evaluateAnswer, mode } from './aiService.js';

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

// 1) POST /courses/:id/ingest
app.post('/courses/:id/ingest', async (req, res) => {
  const courseId = req.params.id;
  const { title, video_url, lesson_order } = req.body || {};
  if (!isUuid(courseId)) return res.status(400).json({ error: 'course_id inválido (UUID requerido)' });
  if (!title || !video_url || lesson_order === undefined || lesson_order === null) {
    return res.status(400).json({ error: 'title, video_url y lesson_order son requeridos' });
  }
  const orderNum = parseInt(lesson_order, 10);
  if (Number.isNaN(orderNum) || orderNum < 1) return res.status(400).json({ error: 'lesson_order debe ser entero >= 1' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO courses (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
      [courseId, courseId === DEMO_COURSE_ID ? 'Cálculo I - Demo' : `Curso ${courseId.slice(0, 8)}`]
    );

    let lesson = (await client.query(
      `SELECT * FROM lessons WHERE course_id = $1 AND video_url = $2 AND lesson_order = $3 LIMIT 1`,
      [courseId, video_url, orderNum]
    )).rows[0];

    let lessonId;
    if (lesson) {
      lessonId = lesson.id;
      await client.query(`UPDATE lessons SET title = $1 WHERE id = $2`, [title, lessonId]);
    } else {
      lessonId = randomUUID();
      await client.query(
        `INSERT INTO lessons (id, course_id, title, video_url, lesson_order, platform)
         VALUES ($1,$2,$3,$4,$5,'youtube')`,
        [lessonId, courseId, title, video_url, orderNum]
      );
    }

    const aiResult = await indexarClaseYouTube({ youtubeUrl: video_url, lessonOrder: orderNum, lessonTitle: title });
    let conceptsCreated = 0;
    let edgesCreated = 0;
    const createdConceptIds = [];

    for (const c of aiResult.conceptos || []) {
      // Idempotencia: si ya existe un concepto con mismo nombre y lesson, lo actualizamos
      const existing = (await client.query(
        `SELECT id FROM concepts WHERE lesson_id = $1 AND lower(name) = lower($2) LIMIT 1`,
        [lessonId, c.nombre]
      )).rows[0];

      let conceptId;
      if (existing) {
        conceptId = existing.id;
        await client.query(
          `UPDATE concepts SET exact_quote=$1, visual_ocr=$2, timestamp_sec=$3 WHERE id=$4`,
          [c.cita_audio || '', c.contenido_visual || null, c.timestamp_sec || 0, conceptId]
        );
      } else {
        conceptId = randomUUID();
        await client.query(
          `INSERT INTO concepts (id, course_id, lesson_id, chunk_id, name, exact_quote, visual_ocr, timestamp_sec, embedding)
           VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,NULL)`,
          [conceptId, courseId, lessonId, c.nombre, c.cita_audio || '', c.contenido_visual || null, c.timestamp_sec || 0]
        );
        conceptsCreated++;
      }
      createdConceptIds.push(conceptId);

      await client.query(
        `INSERT INTO student_mastery (concept_id, mastery_score, status, attempts, last_tested_at)
         VALUES ($1, 0.5, 'unknown', 0, NULL)
         ON CONFLICT (concept_id) DO NOTHING`,
        [conceptId]
      );
    }

    // Heurística de arista (demo determinista): si esta es la lección 2 y existe "Derivada como pendiente" en curso, enlazar.
    if (orderNum >= 2 && createdConceptIds.length > 0) {
      const prereq = (await client.query(
        `SELECT c.id FROM concepts c
         JOIN lessons l ON l.id = c.lesson_id
         WHERE c.course_id = $1 AND lower(c.name) = lower($2)
         ORDER BY l.lesson_order ASC LIMIT 1`,
        [courseId, 'Derivada como pendiente']
      )).rows[0];
      const dependent = (await client.query(
        `SELECT id, name FROM concepts WHERE id = $1`,
        [createdConceptIds[createdConceptIds.length - 1]]
      )).rows[0];
      if (prereq && dependent && prereq.id !== dependent.id) {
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

    await client.query('COMMIT');
    res.json({ lesson_id: lessonId, concepts_created: conceptsCreated, edges_created: edgesCreated, mode: aiResult.mode || mode() });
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
    const conceptsRes = await query(
      `SELECT c.id, c.name, c.lesson_id, c.timestamp_sec
       FROM concepts c WHERE c.lesson_id = $1 ORDER BY c.timestamp_sec DESC`,
      [lessonId]
    );
    if (conceptsRes.rows.length === 0) return res.status(404).json({ error: 'No hay conceptos para esta lección' });

    // Preferimos el concepto que sea dependiente (tiene prerrequisito) para evaluar brecha; si no, el principal (último por timestamp).
    let chosen = conceptsRes.rows[0];
    let prereq = null;
    for (const c of conceptsRes.rows) {
      const edgeRes = await query(
        `SELECT e.prerequisite_id, pc.name AS prerequisite_name
         FROM concept_edges e
         JOIN concepts pc ON pc.id = e.prerequisite_id
         WHERE e.dependent_id = $1 LIMIT 1`,
        [c.id]
      );
      if (edgeRes.rows[0]) {
        chosen = c;
        prereq = edgeRes.rows[0];
        break;
      }
    }
    // si no hubo dependiente con edge, igual buscamos edge del elegido (por consistencia)
    if (!prereq) {
      const edgeRes = await query(
        `SELECT e.prerequisite_id, pc.name AS prerequisite_name
         FROM concept_edges e JOIN concepts pc ON pc.id = e.prerequisite_id
         WHERE e.dependent_id = $1 LIMIT 1`,
        [chosen.id]
      );
      prereq = edgeRes.rows[0] || null;
    }

    res.json({
      lesson_id: lessonId,
      concept_id: chosen.id,
      concept_name: chosen.name,
      prerequisite_id: prereq?.prerequisite_id || null,
      prerequisite_name: prereq?.prerequisite_name || null,
      question: buildConceptQuestion(chosen.name),
    });
  } catch (err) {
    console.error('GET /lessons/:id/question error', err);
    res.status(500).json({ error: 'Error al generar pregunta', detail: err.message });
  }
});

// 4) POST /evaluate
app.post('/evaluate', async (req, res) => {
  const { concept_id, question, student_answer } = req.body || {};
  if (!concept_id || !question || student_answer === undefined) {
    return res.status(400).json({ error: 'concept_id, question y student_answer son requeridos' });
  }
  try {
    const conceptRes = await query(
      `SELECT c.*, l.video_url, l.title AS lesson_title, l.lesson_order
       FROM concepts c JOIN lessons l ON l.id = c.lesson_id WHERE c.id = $1`,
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

    const evalResult = await evaluateAnswer({ question, studentAnswer: String(student_answer), conceptName: concept.name });

    if (evalResult.is_correct) {
      await query(
        `INSERT INTO student_mastery (concept_id, mastery_score, status, attempts, last_tested_at)
         VALUES ($1, 1.0, 'mastered', 1, NOW())
         ON CONFLICT (concept_id) DO UPDATE SET
           mastery_score = 1.0,
           status = 'mastered',
           attempts = student_mastery.attempts + 1,
           last_tested_at = NOW()`,
        [concept_id]
      );
      return res.json({ is_correct: true, feedback: evalResult.feedback, mode: evalResult.mode || mode() });
    }

    // Respuesta incorrecta: marcar intento del concepto actual
    await query(
      `INSERT INTO student_mastery (concept_id, mastery_score, status, attempts, last_tested_at)
       VALUES ($1, 0.2, 'weak', 1, NOW())
       ON CONFLICT (concept_id) DO UPDATE SET
         mastery_score = LEAST(student_mastery.mastery_score, 0.3),
         status = 'weak',
         attempts = student_mastery.attempts + 1,
         last_tested_at = NOW()`,
      [concept_id]
    );

    if (prereq) {
      await query(
        `INSERT INTO student_mastery (concept_id, mastery_score, status, attempts, last_tested_at)
         VALUES ($1, 0.2, 'weak', 0, NOW())
         ON CONFLICT (concept_id) DO UPDATE SET
           mastery_score = 0.2,
           status = 'weak',
           last_tested_at = NOW()`,
        [prereq.prerequisite_id]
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
      });
    }

    return res.json({
      is_correct: false,
      feedback: evalResult.feedback,
      gap: null,
      followup_question: `Intenta de nuevo: ¿qué punto clave define "${concept.name}"?`,
      mode: evalResult.mode || mode(),
    });
  } catch (err) {
    console.error('POST /evaluate error', err);
    res.status(500).json({ error: 'Error al evaluar respuesta', detail: err.message });
  }
});

// 5) POST /reevaluate
app.post('/reevaluate', async (req, res) => {
  const { concept_id, question, student_answer } = req.body || {};
  if (!concept_id || !question || student_answer === undefined) {
    return res.status(400).json({ error: 'concept_id, question y student_answer son requeridos' });
  }
  try {
    const conceptRes = await query(`SELECT id, name FROM concepts WHERE id = $1`, [concept_id]);
    const concept = conceptRes.rows[0];
    if (!concept) return res.status(404).json({ error: 'Concepto no encontrado' });

    const evalResult = await evaluateAnswer({ question, studentAnswer: String(student_answer), conceptName: concept.name });
    const passed = !!evalResult.is_correct;
    const status = passed ? 'mastered' : 'weak';
    const masteryScore = passed ? 0.9 : 0.3;

    await query(
      `INSERT INTO student_mastery (concept_id, mastery_score, status, attempts, last_tested_at)
       VALUES ($1, $2, $3, 1, NOW())
       ON CONFLICT (concept_id) DO UPDATE SET
         mastery_score = $2,
         status = $3,
         attempts = student_mastery.attempts + 1,
         last_tested_at = NOW()`,
      [concept_id, masteryScore, status]
    );

    res.json({ passed, status, mastery_score: masteryScore, feedback: evalResult.feedback, mode: evalResult.mode || mode() });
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
