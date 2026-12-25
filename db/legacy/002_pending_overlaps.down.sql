-- Revierte 002. BORRA el historial de solapamientos pendientes; las transcripciones no se tocan.
-- Ejecutar ANTES que 001_transcripts.down.sql, porque esta tabla depende de transcripts.
BEGIN;
DROP TABLE IF EXISTS transcript_pending_overlaps;
COMMIT;
