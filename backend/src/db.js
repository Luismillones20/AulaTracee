import 'dotenv/config';
import pg from 'pg';

// El nombre "aulatrace" de la base es heredado: cambiarlo obligaría a recrear el volumen.
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5433/aulatrace',
});

export const query = (text, params) => pool.query(text, params);
