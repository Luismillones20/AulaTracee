-- Un respaldo o contradicción tiene una sola idea de destino activa, y puede quedar desvinculado.
-- Solo cambia reglas: no modifica ni borra filas. Se detiene si ya hubiera destinos duplicados.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM annotation_relations WHERE ended_at IS NULL AND relation_type IN ('SUPPORTS', 'CONTRADICTS')
             GROUP BY source_annotation_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Hay anotaciones con varias ideas de destino. Decide cuál conservar antes de aplicar 005.';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_relations_one_destination ON annotation_relations(source_annotation_id)
  WHERE ended_at IS NULL AND relation_type IN ('SUPPORTS', 'CONTRADICTS');

-- La idea es obligatoria al crear o al cambiar de label; retirar el vínculo después está permitido.
CREATE OR REPLACE FUNCTION check_links_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE annotation UUID; label TEXT;
BEGIN
  IF TG_TABLE_NAME = 'annotations' THEN
    annotation := NEW.id;
  ELSIF TG_OP = 'DELETE' THEN
    annotation := OLD.source_annotation_id;
  ELSE
    annotation := NEW.source_annotation_id;
  END IF;
  SELECT category INTO label FROM annotations WHERE id = annotation;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM annotation_relations WHERE source_annotation_id = annotation AND ended_at IS NULL
             AND relation_type IN ('SUPPORTS', 'CONTRADICTS') AND relation_type <> label) THEN
    RAISE EXCEPTION 'El label no coincide con sus relaciones' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_TABLE_NAME = 'annotations' AND label IN ('SUPPORTS', 'CONTRADICTS') AND NOT EXISTS (
       SELECT 1 FROM annotation_relations WHERE source_annotation_id = annotation AND ended_at IS NULL AND relation_type = label) THEN
    RAISE EXCEPTION 'Un respaldo o contradicción necesita una Idea / Contexto' USING ERRCODE = 'check_violation';
  END IF;
  IF label <> 'IDEA_CONTEXT' AND EXISTS (SELECT 1 FROM annotation_relations WHERE target_annotation_id = annotation
             AND ended_at IS NULL AND relation_type IN ('SUPPORTS', 'CONTRADICTS')) THEN
    RAISE EXCEPTION 'Esta idea tiene respaldos o contradicciones: no puede cambiar de label' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;

-- El servicio escribe category en cada UPDATE: solo importa si de verdad cambia.
DROP TRIGGER IF EXISTS annotations_links ON annotations;
CREATE CONSTRAINT TRIGGER annotations_links AFTER INSERT ON annotations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_links_trigger();
DROP TRIGGER IF EXISTS annotations_label_links ON annotations;
CREATE CONSTRAINT TRIGGER annotations_label_links AFTER UPDATE ON annotations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.category IS DISTINCT FROM NEW.category)
  EXECUTE FUNCTION check_links_trigger();

DROP FUNCTION IF EXISTS check_annotation_links(UUID);

COMMIT;
