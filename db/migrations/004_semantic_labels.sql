-- Iteración 2: labels semánticos, preguntas resolubles y relaciones con historia.
-- No borra ni convierte datos: si hay labels antiguos, se detiene sin cambiar nada.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM annotations WHERE category NOT IN ('IDEA_CONTEXT', 'SUPPORTS', 'CONTRADICTS', 'OPEN_QUESTION')) THEN
    RAISE EXCEPTION 'Hay anotaciones con labels antiguos. Decide su label nuevo antes de aplicar 004.';
  END IF;
END $$;

ALTER TABLE annotations DROP CONSTRAINT IF EXISTS annotations_category_check;
ALTER TABLE annotations ADD CONSTRAINT annotations_category_check
  CHECK (category IN ('IDEA_CONTEXT', 'SUPPORTS', 'CONTRADICTS', 'OPEN_QUESTION'));

ALTER TABLE annotations ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE annotations DROP CONSTRAINT IF EXISTS annotations_resolved_check;
ALTER TABLE annotations ADD CONSTRAINT annotations_resolved_check
  CHECK (resolved_at IS NULL OR category = 'OPEN_QUESTION');

ALTER TABLE annotation_versions ADD COLUMN IF NOT EXISTS previous_resolved BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE annotation_versions ADD COLUMN IF NOT EXISTS current_resolved BOOLEAN NOT NULL DEFAULT false;

-- Una relación retirada se cierra, no se borra.
ALTER TABLE annotation_relations ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ;
ALTER TABLE annotation_relations
  DROP CONSTRAINT IF EXISTS annotation_relations_source_annotation_id_target_annotation_key;
ALTER TABLE annotation_relations
  DROP CONSTRAINT IF EXISTS annotation_relations_source_annotation_id_target_annotation_id_;
CREATE UNIQUE INDEX IF NOT EXISTS uq_relations_active
  ON annotation_relations(source_annotation_id, target_annotation_id, relation_type) WHERE ended_at IS NULL;

CREATE OR REPLACE FUNCTION record_annotation_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO annotation_versions (annotation_id, previous_note, current_note, previous_category, current_category, previous_resolved, current_resolved)
  VALUES (NEW.id, OLD.note, NEW.note, OLD.category, NEW.category, OLD.resolved_at IS NOT NULL, NEW.resolved_at IS NOT NULL);
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS annotations_version ON annotations;
CREATE TRIGGER annotations_version BEFORE UPDATE OF note, category, resolved_at ON annotations
  FOR EACH ROW WHEN (OLD.note IS DISTINCT FROM NEW.note OR OLD.category IS DISTINCT FROM NEW.category
    OR (OLD.resolved_at IS NULL) <> (NEW.resolved_at IS NULL))
  EXECUTE FUNCTION record_annotation_version();

-- Una relación SUPPORTS/CONTRADICTS solo sale de una anotación con ese label hacia una Idea / Contexto.
CREATE OR REPLACE FUNCTION check_relation_labels() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source_label TEXT; target_label TEXT;
BEGIN
  SELECT category INTO source_label FROM annotations WHERE id = NEW.source_annotation_id FOR SHARE;
  SELECT category INTO target_label FROM annotations WHERE id = NEW.target_annotation_id FOR SHARE;
  IF NEW.ended_at IS NULL AND NEW.relation_type IN ('SUPPORTS', 'CONTRADICTS')
     AND (source_label <> NEW.relation_type OR target_label <> 'IDEA_CONTEXT') THEN
    RAISE EXCEPTION 'La relación no coincide con los labels: respaldos y contradicciones apuntan a una Idea / Contexto'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS relations_labels ON annotation_relations;
CREATE TRIGGER relations_labels BEFORE INSERT OR UPDATE ON annotation_relations
  FOR EACH ROW EXECUTE FUNCTION check_relation_labels();

-- Se comprueba al confirmar la transacción, cuando label y relaciones ya están completos.
CREATE OR REPLACE FUNCTION check_annotation_links(annotation UUID) RETURNS void LANGUAGE plpgsql AS $$
DECLARE label TEXT;
BEGIN
  SELECT category INTO label FROM annotations WHERE id = annotation;
  IF NOT FOUND THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM annotation_relations WHERE source_annotation_id = annotation AND ended_at IS NULL
             AND relation_type IN ('SUPPORTS', 'CONTRADICTS') AND relation_type <> label) THEN
    RAISE EXCEPTION 'El label no coincide con sus relaciones' USING ERRCODE = 'check_violation';
  END IF;
  IF label IN ('SUPPORTS', 'CONTRADICTS') AND NOT EXISTS (
       SELECT 1 FROM annotation_relations WHERE source_annotation_id = annotation AND ended_at IS NULL AND relation_type = label) THEN
    RAISE EXCEPTION 'Un respaldo o contradicción necesita una Idea / Contexto' USING ERRCODE = 'check_violation';
  END IF;
  IF label <> 'IDEA_CONTEXT' AND EXISTS (SELECT 1 FROM annotation_relations WHERE target_annotation_id = annotation
             AND ended_at IS NULL AND relation_type IN ('SUPPORTS', 'CONTRADICTS')) THEN
    RAISE EXCEPTION 'Esta idea tiene respaldos o contradicciones: no puede cambiar de label' USING ERRCODE = 'check_violation';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION check_links_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'annotations' THEN
    PERFORM check_annotation_links(NEW.id);
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM check_annotation_links(OLD.source_annotation_id);
  ELSE
    PERFORM check_annotation_links(NEW.source_annotation_id);
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS annotations_links ON annotations;
CREATE CONSTRAINT TRIGGER annotations_links AFTER INSERT OR UPDATE OF category ON annotations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_links_trigger();
DROP TRIGGER IF EXISTS relations_links ON annotation_relations;
CREATE CONSTRAINT TRIGGER relations_links AFTER UPDATE OR DELETE ON annotation_relations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_links_trigger();

COMMIT;
