-- Transcripciones independientes de los conceptos. Solo añade; se puede ejecutar varias veces.
-- Revertir: db/migrations/001_transcripts.down.sql
BEGIN;

CREATE TABLE IF NOT EXISTS transcripts (
  id UUID PRIMARY KEY,
  course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  source_key TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('subtitle_file', 'local_audio', 'tab_audio')),
  video_url TEXT NOT NULL,
  title TEXT NOT NULL,
  model TEXT,
  language TEXT,
  duration_sec NUMERIC CHECK (duration_sec > 0),
  covered JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'partial' CHECK (status IN ('partial', 'complete')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (course_id, source_key, source)
);

CREATE TABLE IF NOT EXISTS transcript_segments (
  transcript_id UUID NOT NULL REFERENCES transcripts(id) ON DELETE CASCADE,
  block_seq INT NOT NULL,
  idx INT NOT NULL,
  start_sec NUMERIC NOT NULL CHECK (start_sec >= 0),
  end_sec NUMERIC NOT NULL CHECK (end_sec >= start_sec),
  content TEXT NOT NULL,
  PRIMARY KEY (transcript_id, block_seq, idx)
);

COMMIT;
