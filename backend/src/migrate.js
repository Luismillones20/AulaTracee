// Aplica en orden las migraciones que aún no constan como aplicadas.
import { readFileSync, readdirSync } from 'node:fs';
import { pool } from './db.js';

const dir = new URL('../../db/migrations/', import.meta.url);
try {
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  // 003 se aplicó antes de que existiera este registro; no se debe repetir.
  await pool.query(`INSERT INTO schema_migrations (name)
    SELECT '003_connected_reading.sql' WHERE to_regclass('annotations') IS NOT NULL ON CONFLICT DO NOTHING`);
  const applied = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql') && !applied.has(f)).sort()) {
    await pool.query(readFileSync(new URL(file, dir), 'utf-8'));
    await pool.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    console.log(`aplicada ${file}`);
  }
} finally {
  await pool.end();
}
