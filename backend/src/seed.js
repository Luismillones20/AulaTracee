import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { pool } from './db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function seed() {
  const mockPath = path.resolve(__dirname, '../../mock/mock_curso.json');
  const data = JSON.parse(fs.readFileSync(mockPath, 'utf-8'));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Curso 1 (demo principal)
    await client.query(
      `INSERT INTO courses (id, name) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
      [data.course.id, data.course.name]
    );

    for (const lesson of data.lessons) {
      await client.query(
        `INSERT INTO lessons (id, course_id, title, video_url, lesson_order, platform)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (id) DO UPDATE SET
           course_id = EXCLUDED.course_id,
           title = EXCLUDED.title,
           video_url = EXCLUDED.video_url,
           lesson_order = EXCLUDED.lesson_order,
           platform = EXCLUDED.platform`,
        [lesson.id, lesson.course_id, lesson.title, lesson.video_url, lesson.lesson_order, lesson.platform || 'youtube']
      );
    }

    for (const concept of data.concepts) {
      await client.query(
        `INSERT INTO concepts (id, course_id, lesson_id, chunk_id, name, exact_quote, visual_ocr, timestamp_sec, embedding)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO UPDATE SET
           course_id = EXCLUDED.course_id,
           lesson_id = EXCLUDED.lesson_id,
           chunk_id = EXCLUDED.chunk_id,
           name = EXCLUDED.name,
           exact_quote = EXCLUDED.exact_quote,
           visual_ocr = EXCLUDED.visual_ocr,
           timestamp_sec = EXCLUDED.timestamp_sec`,
        [
          concept.id,
          concept.course_id,
          concept.lesson_id,
          concept.chunk_id || null,
          concept.name,
          concept.exact_quote,
          concept.visual_ocr || null,
          concept.timestamp_sec,
          null,
        ]
      );

      await client.query(
        `INSERT INTO student_mastery (concept_id, mastery_score, status, attempts, last_tested_at)
         VALUES ($1, 0.5, 'unknown', 0, NULL)
         ON CONFLICT (concept_id) DO NOTHING`,
        [concept.id]
      );
    }

    for (const edge of data.edges) {
      await client.query(
        `INSERT INTO concept_edges (id, prerequisite_id, dependent_id, justification, confidence)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO UPDATE SET
           prerequisite_id = EXCLUDED.prerequisite_id,
           dependent_id = EXCLUDED.dependent_id,
           justification = EXCLUDED.justification,
           confidence = EXCLUDED.confidence`,
        [edge.id, edge.prerequisite_id, edge.dependent_id, edge.justification, edge.confidence ?? 0.9]
      );
    }

    // Curso 2 (demo vacío) para probar separación multi-curso en UI
    const course2 = {
      id: '55555555-5555-5555-5555-555555555555',
      name: 'Física I - Demo',
    };
    await client.query(
      `INSERT INTO courses (id, name) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
      [course2.id, course2.name]
    );

    // Opcional: 1 clase vacía de ejemplo (sin conceptos) para que se vea en el selector/listado
    const lesson2 = {
      id: '66666666-6666-6666-6666-666666666661',
      course_id: course2.id,
      title: 'Clase 1 - Cinemática (demo)',
      video_url: 'https://www.youtube.com/watch?v=ZM8ECpBuQYE',
      lesson_order: 1,
      platform: 'youtube',
    };
    await client.query(
      `INSERT INTO lessons (id, course_id, title, video_url, lesson_order, platform)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET
         course_id = EXCLUDED.course_id,
         title = EXCLUDED.title,
         video_url = EXCLUDED.video_url,
         lesson_order = EXCLUDED.lesson_order,
         platform = EXCLUDED.platform`,
      [lesson2.id, lesson2.course_id, lesson2.title, lesson2.video_url, lesson2.lesson_order, lesson2.platform]
    );

    await client.query('COMMIT');
    console.log('Seed completado (idempotente).');
    console.log(`Curso 1: ${data.course.name} (${data.course.id})`);
    console.log(`  Lecciones: ${data.lessons.length}, Conceptos: ${data.concepts.length}, Aristas: ${data.edges.length}`);
    console.log(`Curso 2: ${course2.name} (${course2.id})`);
    console.log(`  Lecciones: 1, Conceptos: 0, Aristas: 0 (curso demo para separación)`);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error en seed:', err);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

seed();
