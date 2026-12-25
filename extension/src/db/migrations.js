// Esquema de IndexedDB. Cada entrada sube una versión: no se editan las publicadas, se añaden.
export const MIGRATIONS = [
  // 1: accesos a archivos PDF del lector manual (ya existía antes de 0.6.0).
  (db) => db.createObjectStore('handles'),
  // 2: datos del producto. Los índices únicos ignoran los registros sin esa propiedad.
  (db) => {
    const sources = db.createObjectStore('sources', { keyPath: 'id' });
    sources.createIndex('url', 'url', { unique: true });
    sources.createIndex('sha256', 'sha256', { unique: true });
    db.createObjectStore('annotations', { keyPath: 'id' }).createIndex('source_id', 'source_id');
    db.createObjectStore('versions', { keyPath: 'id', autoIncrement: true }).createIndex('annotation_id', 'annotation_id');
    const relations = db.createObjectStore('relations', { keyPath: 'id' });
    relations.createIndex('source_annotation_id', 'source_annotation_id');
    relations.createIndex('target_annotation_id', 'target_annotation_id');
    // Solo las relaciones activas llevan estas claves: así la base impide duplicados y dobles destinos.
    relations.createIndex('active_key', 'active_key', { unique: true });
    relations.createIndex('destination_key', 'destination_key', { unique: true });
  },
];
