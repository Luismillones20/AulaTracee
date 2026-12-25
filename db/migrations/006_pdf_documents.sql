-- PDF como fuente. Solo añade columnas y relaja url/domain para documentos: no toca filas existentes.
BEGIN;

ALTER TABLE sources ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'WEB_PAGE';
ALTER TABLE sources ADD COLUMN IF NOT EXISTS sha256 TEXT UNIQUE;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS file_name TEXT;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS byte_size BIGINT;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS page_count INT;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE sources ALTER COLUMN url DROP NOT NULL;
ALTER TABLE sources ALTER COLUMN domain DROP NOT NULL;

ALTER TABLE sources DROP CONSTRAINT IF EXISTS sources_kind_check;
ALTER TABLE sources ADD CONSTRAINT sources_kind_check CHECK (
  (kind = 'WEB_PAGE' AND url IS NOT NULL AND domain IS NOT NULL AND sha256 IS NULL)
  OR (kind = 'PDF_DOCUMENT' AND url IS NULL AND domain IS NULL AND sha256 ~ '^[0-9a-f]{64}$'
      AND file_name IS NOT NULL AND byte_size > 0 AND page_count > 0)
);

-- Posición dentro del documento: página, rectángulos relativos a ella y texto de contexto.
ALTER TABLE annotations ADD COLUMN IF NOT EXISTS anchor JSONB;
ALTER TABLE annotations DROP CONSTRAINT IF EXISTS annotations_anchor_check;
ALTER TABLE annotations ADD CONSTRAINT annotations_anchor_check CHECK (anchor IS NULL OR jsonb_typeof(anchor) = 'object');

COMMIT;
