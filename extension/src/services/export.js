import { snapshot } from '../db/repository.js';
import { buildDossiers, onlyDossier, toReferences } from './dossier.js';
import { toMarkdown } from './markdown.js';
import { httpError } from './validate.js';

export const FORMAT = 'connected-reading';
export const FORMAT_VERSION = 1;

// Copia en JSON o documento Markdown, de todo o de un expediente. Nunca incluye los PDF.
export async function exportAll(format, ideaId) {
  let data = await snapshot();
  let dossiers = buildDossiers(data);
  if (ideaId) {
    const found = dossiers.find((d) => d.idea.id === ideaId);
    if (!found) throw httpError('Idea no encontrada', 404);
    data = onlyDossier(data, found);
    dossiers = [found];
  }
  if (format === 'markdown') return toMarkdown(data, dossiers, { single: !!ideaId });
  return { format: FORMAT, version: FORMAT_VERSION, ...data, dossiers: dossiers.map(toReferences) };
}
