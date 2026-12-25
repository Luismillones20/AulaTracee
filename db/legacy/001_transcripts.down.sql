-- Revierte 001. BORRA las transcripciones guardadas: haz antes un respaldo con pg_dump.
-- No toca cursos, lecciones, conceptos ni progreso.
BEGIN;
DROP TABLE IF EXISTS transcript_segments;
DROP TABLE IF EXISTS transcripts;
COMMIT;
