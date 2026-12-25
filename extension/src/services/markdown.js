// El texto capturado viene de páginas ajenas: se escapa para que no inyecte HTML ni formato.
import { STATUS } from './dossier.js';

const LABEL = { IDEA_CONTEXT: 'Idea / Contexto', SUPPORTS: 'Respalda', CONTRADICTS: 'Contradice', OPEN_QUESTION: 'Pregunta abierta' };
const inline = (s) => String(s).replace(/\s+/g, ' ').replace(/[\\`*_[\]<>#|]/g, '\\$&');
const quote = (s) => String(s).split(/\r?\n/).map((line) => `> ${line.replace(/[\\`*_[\]<>#|]/g, '\\$&')}`).join('\n');
const day = (d) => new Date(d).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const short = (id) => id.slice(0, 8);
const link = (url) => `<${url.replace(/[<>\s]/g, encodeURIComponent)}>`;
const origin = (a) => (a.kind === 'PDF_DOCUMENT' ? `${a.file_name}, pág. ${a.anchor.page}` : a.title || a.domain);
const source = (a) => (a.kind === 'PDF_DOCUMENT'
  ? `${inline(origin(a))} (PDF, SHA-256 ${a.sha256})`
  : `${inline(origin(a))} ${link(a.url)}`);

const fragment = (a) => [
  '', quote(a.selected_text), '',
  `- Id: ${a.id}`,
  `- Fuente: ${source(a)}`,
  `- Capturado: ${day(a.created_at)}`,
  `- Nota: ${a.note ? inline(a.note) : '(sin nota)'}`,
];

const ENDED = { SUPPORTS: 'Respaldo retirado', CONTRADICTS: 'Contradicción retirada', QUESTION: 'Pregunta desvinculada' };
const KIND = { SUPPORTS: 'Respaldo', CONTRADICTS: 'Contradicción', QUESTION: 'Pregunta' };

const EVENT = {
  IDEA_CAPTURED: () => 'Idea capturada',
  SUPPORT_ADDED: () => 'Nuevo respaldo',
  CONTRADICTION_ADDED: () => 'Nueva contradicción',
  QUESTION_ADDED: () => 'Pregunta registrada',
  QUESTION_RESOLVED: () => 'Pregunta resuelta',
  QUESTION_REOPENED: () => 'Pregunta reabierta',
  LINK_ENDED: (e) => `${ENDED[e.kind]} (vinculada desde ${day(e.since)})`,
  NOTE_CHANGED: (e) => `Nota: «${inline(e.from)}» → «${inline(e.to)}»`,
  LABEL_CHANGED: (e) => `Label: ${LABEL[e.from]} → ${LABEL[e.to]}`,
};

const eventLine = (e, byId) => {
  const a = byId.get(e.annotationId);
  return `- ${day(e.at)} · ${EVENT[e.type](e)} · ${short(a.id)} (${inline(origin(a))})`;
};

export function toMarkdown({ exported_at, annotations, versions, relations }, dossiers, { single = false } = {}) {
  const byId = new Map(annotations.map((a) => [a.id, a]));
  const out = [`Connected Reading · exportado ${day(exported_at)}`];
  const section = (title, items, empty) => {
    out.push('', `## ${title}`);
    if (!items.length) out.push('', empty);
    items.forEach((a) => out.push(...fragment(a)));
  };

  for (const d of dossiers) {
    out.push('', '# Idea / Contexto', '',
      `Estado de la evidencia: ${STATUS[d.status]} (describe lo guardado, no si la idea es cierta)`,
      `Respaldos: ${d.counts.supports} · Contradicciones: ${d.counts.contradicts} · Preguntas abiertas: ${d.counts.openQuestions}`,
      `Primera captura: ${day(d.firstCapturedAt)} · Última actualización: ${day(d.lastUpdatedAt)}`);
    section('Idea original', [d.idea], '');
    section('Respaldos', d.supports, 'Sin respaldos.');
    section('Contradicciones', d.contradicts, 'Sin contradicciones.');
    section('Preguntas abiertas', d.questions.filter((q) => !q.resolved_at), 'Sin preguntas pendientes.');
    const resolved = d.questions.filter((q) => q.resolved_at);
    if (resolved.length) section('Preguntas resueltas', resolved, '');
    if (d.history.length) {
      out.push('', '## Vínculos anteriores', '', 'Ya no cuentan en el estado de la evidencia.');
      for (const h of d.history) {
        out.push('', `### ${KIND[h.kind]}: del ${day(h.linkedAt)} al ${day(h.endedAt)}`,
          ...fragment({ ...byId.get(h.annotationId), note: h.noteAtEnd }));
      }
    }
    out.push('', '## Evolución', '', ...d.timeline.map((e) => eventLine(e, byId)));
  }

  // Lo que no pertenece a ningún expediente también se exporta.
  const inDossier = new Set(dossiers.flatMap((d) => [d.idea, ...d.supports, ...d.contradicts, ...d.questions].map((a) => a.id)));
  const loose = single ? [] : annotations.filter((a) => !inDossier.has(a.id));
  if (loose.length) {
    out.push('', '# Anotaciones sin expediente');
    for (const a of loose) {
      out.push('', `## ${LABEL[a.category]}${a.resolved_at ? ' (resuelta)' : ''}`, ...fragment(a));
      for (const v of versions.filter((x) => x.annotation_id === a.id)) {
        out.push(`- Cambio ${day(v.created_at)}: ${LABEL[v.previous_category]} → ${LABEL[v.current_category]}; «${inline(v.previous_note)}» → «${inline(v.current_note)}»`);
      }
    }
  }

  const other = relations.filter((r) => !r.ended_at && !['SUPPORTS', 'CONTRADICTS'].includes(r.relation_type)
    && !(r.relation_type === 'RELATED_TO' && byId.get(r.source_annotation_id)?.category === 'OPEN_QUESTION'
      && byId.get(r.target_annotation_id)?.category === 'IDEA_CONTEXT'));
  if (other.length) {
    out.push('', '# Otras relaciones', '', ...other.map((r) => `- ${short(r.source_annotation_id)} ${r.relation_type} → ${short(r.target_annotation_id)}`));
  }
  return out.join('\n') + '\n';
}
