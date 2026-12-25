-- Transición a Connected Reading. DESTRUCTIVA: elimina las tablas del producto anterior.
-- Antes de aplicarla sobre una base con datos, haz un respaldo (ver README).
-- Se puede ejecutar varias veces. Sin CASCADE: una dependencia desconocida la detiene.
BEGIN;

DROP TABLE IF EXISTS
  transcript_pending_overlaps, transcript_segments, transcripts,
  student_mastery, concept_edges, concepts, chunks, lessons, courses;
DROP EXTENSION IF EXISTS vector;

CREATE TABLE IF NOT EXISTS sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  domain TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS annotations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id UUID NOT NULL REFERENCES sources(id) ON DELETE RESTRICT,
  selected_text TEXT NOT NULL CHECK (selected_text <> ''),
  note TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL
    CHECK (category IN ('IMPORTANT', 'STUDY', 'IDEA', 'QUESTION', 'EVIDENCE', 'CONTRADICTION')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS annotation_versions (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  annotation_id UUID NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
  previous_note TEXT NOT NULL,
  current_note TEXT NOT NULL,
  previous_category TEXT NOT NULL,
  current_category TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS annotation_relations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_annotation_id UUID NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
  target_annotation_id UUID NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
  relation_type TEXT NOT NULL
    CHECK (relation_type IN ('EXPANDS', 'CONTRADICTS', 'SUPPORTS', 'EXEMPLIFIES', 'DEPENDS_ON', 'RELATED_TO')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_annotation_id <> target_annotation_id),
  UNIQUE (source_annotation_id, target_annotation_id, relation_type)
);

CREATE INDEX IF NOT EXISTS idx_annotations_source ON annotations(source_id);
CREATE INDEX IF NOT EXISTS idx_versions_annotation ON annotation_versions(annotation_id, id);
CREATE INDEX IF NOT EXISTS idx_relations_target ON annotation_relations(target_annotation_id);

-- El historial lo escribe la base: ningún UPDATE puede sobrescribir en silencio.
CREATE OR REPLACE FUNCTION record_annotation_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO annotation_versions (annotation_id, previous_note, current_note, previous_category, current_category)
  VALUES (NEW.id, OLD.note, NEW.note, OLD.category, NEW.category);
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS annotations_version ON annotations;
CREATE TRIGGER annotations_version BEFORE UPDATE OF note, category ON annotations
  FOR EACH ROW WHEN (OLD.note IS DISTINCT FROM NEW.note OR OLD.category IS DISTINCT FROM NEW.category)
  EXECUTE FUNCTION record_annotation_version();

COMMIT;
