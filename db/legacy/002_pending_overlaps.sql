-- Solapamientos que no se pudieron reconstruir: se conservó la línea antigua.
-- Solo añade una tabla; se puede ejecutar varias veces. Requiere 001.
-- El video se identifica por transcripts.source_key (p. ej. youtube:ID).
-- Revertir: db/migrations/002_pending_overlaps.down.sql
BEGIN;

CREATE TABLE IF NOT EXISTS transcript_pending_overlaps (
  transcript_id UUID NOT NULL REFERENCES transcripts(id) ON DELETE CASCADE,
  edge TEXT NOT NULL CHECK (edge IN ('start', 'end')),
  line_start_sec NUMERIC NOT NULL CHECK (line_start_sec >= 0),
  line_end_sec NUMERIC NOT NULL CHECK (line_end_sec >= line_start_sec),
  kept_content TEXT NOT NULL,
  start_sec NUMERIC NOT NULL CHECK (start_sec >= 0),
  end_sec NUMERIC NOT NULL CHECK (end_sec >= start_sec),
  reason TEXT NOT NULL CHECK (reason IN ('insufficient_audio')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  -- Reprocesar el mismo fragmento actualiza la fila en vez de repetirla.
  PRIMARY KEY (transcript_id, edge, line_start_sec, line_end_sec)
);

COMMIT;
