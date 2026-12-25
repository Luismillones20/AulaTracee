// Expedientes de evidencia. Se derivan de las tablas; no se guarda nada duplicado.
// Las señales describen qué evidencia hay guardada, no si la idea es verdadera.
export const STATUS = {
  UNTESTED: 'Sin contrastar',
  SUPPORTED: 'Con respaldo',
  CHALLENGED: 'Cuestionada',
  TENSION: 'En tensión',
};

export function statusOf(supports, contradicts) {
  if (supports && contradicts) return 'TENSION';
  if (supports) return 'SUPPORTED';
  return contradicts ? 'CHALLENGED' : 'UNTESTED';
}

const ADDED = { SUPPORTS: 'SUPPORT_ADDED', CONTRADICTS: 'CONTRADICTION_ADDED', QUESTION: 'QUESTION_ADDED' };
// Desempate de sucesos con la misma fecha (una transacción comparte now()).
const RANK = ['IDEA_CAPTURED', 'QUESTION_RESOLVED', 'QUESTION_REOPENED', 'LABEL_CHANGED', 'NOTE_CHANGED', 'LINK_ENDED', 'SUPPORT_ADDED', 'CONTRADICTION_ADDED', 'QUESTION_ADDED'];
const time = (d) => new Date(d).getTime();

export function buildDossiers({ annotations, versions, relations }) {
  const byId = new Map(annotations.map((a) => [a.id, a]));
  return annotations.filter((a) => a.category === 'IDEA_CONTEXT').map((idea) => {
    // Vínculos con esta idea, activos o retirados. kind: SUPPORTS, CONTRADICTS o QUESTION.
    const links = relations.flatMap((r) => {
      if (r.target_annotation_id !== idea.id) return [];
      const item = byId.get(r.source_annotation_id);
      if (!item) return [];
      if (r.relation_type === 'SUPPORTS' || r.relation_type === 'CONTRADICTS') return [{ ...r, kind: r.relation_type, item }];
      // RELATED_TO es un vínculo de pregunta si la anotación lo era cuando se creó.
      if (r.relation_type !== 'RELATED_TO') return [];
      const later = versions.filter((v) => v.annotation_id === item.id && time(v.created_at) > time(r.created_at));
      const labelThen = later.length ? later[0].previous_category : item.category;
      return labelThen === 'OPEN_QUESTION' ? [{ ...r, kind: 'QUESTION', item }] : [];
    });
    const active = (kind) => [...new Map(links.filter((l) => l.kind === kind && !l.ended_at).map((l) => [l.item.id, l.item])).values()];
    const supports = active('SUPPORTS');
    const contradicts = active('CONTRADICTS');
    const questions = active('QUESTION');

    const timeline = [{ type: 'IDEA_CAPTURED', at: idea.created_at, annotationId: idea.id }];
    for (const link of links) {
      timeline.push({ type: ADDED[link.kind], at: link.created_at, annotationId: link.item.id });
      if (link.ended_at) timeline.push({ type: 'LINK_ENDED', at: link.ended_at, annotationId: link.item.id, kind: link.kind, since: link.created_at });
    }
    for (const v of versions) {
      const during = v.annotation_id === idea.id || links.some((l) => l.item.id === v.annotation_id
        && time(v.created_at) >= time(l.created_at) && (!l.ended_at || time(v.created_at) <= time(l.ended_at)));
      if (!during) continue;
      const event = (type, extra) => timeline.push({ type, at: v.created_at, annotationId: v.annotation_id, ...extra });
      if (v.previous_note !== v.current_note) event('NOTE_CHANGED', { from: v.previous_note, to: v.current_note });
      if (v.previous_category !== v.current_category) event('LABEL_CHANGED', { from: v.previous_category, to: v.current_category });
      if (v.previous_resolved !== v.current_resolved) event(v.current_resolved ? 'QUESTION_RESOLVED' : 'QUESTION_REOPENED');
    }
    timeline.sort((a, b) => time(a.at) - time(b.at) || RANK.indexOf(a.type) - RANK.indexOf(b.type));

    // Vínculos cerrados: no cuentan en el estado, pero se conservan con su intervalo.
    const history = links.filter((l) => l.ended_at).map((l) => {
      const after = versions.find((v) => v.annotation_id === l.item.id && time(v.created_at) >= time(l.ended_at));
      return {
        annotationId: l.item.id,
        kind: l.kind,
        linkedAt: l.created_at,
        endedAt: l.ended_at,
        noteAtEnd: after ? after.previous_note : l.item.note,
      };
    }).sort((a, b) => time(a.endedAt) - time(b.endedAt));

    const captured = [idea, ...supports, ...contradicts, ...questions].map((a) => a.created_at);
    return {
      idea,
      status: statusOf(supports.length, contradicts.length),
      counts: {
        supports: supports.length,
        contradicts: contradicts.length,
        openQuestions: questions.filter((q) => !q.resolved_at).length,
      },
      firstCapturedAt: captured.reduce((a, b) => (time(b) < time(a) ? b : a)),
      lastUpdatedAt: timeline.at(-1).at,
      supports,
      contradicts,
      questions,
      history,
      timeline,
    };
  }).sort((a, b) => time(b.lastUpdatedAt) - time(a.lastUpdatedAt));
}

export const summary = ({ idea, status, counts, firstCapturedAt, lastUpdatedAt }) =>
  ({ idea, status, counts, firstCapturedAt, lastUpdatedAt });

// Expedientes para JSON: referencian por id lo que ya va en annotations.
export const toReferences = (d) => ({
  ideaId: d.idea.id,
  status: d.status,
  counts: d.counts,
  firstCapturedAt: d.firstCapturedAt,
  lastUpdatedAt: d.lastUpdatedAt,
  supports: d.supports.map((a) => a.id),
  contradicts: d.contradicts.map((a) => a.id),
  questions: d.questions.map((a) => a.id),
  history: d.history,
  timeline: d.timeline,
});

// Recorta la exportación a un expediente, con todo lo que aparece en su cronología.
export function onlyDossier(data, dossier) {
  const ids = new Set(dossier.timeline.map((e) => e.annotationId));
  const annotations = data.annotations.filter((a) => ids.has(a.id));
  const sources = new Set(annotations.map((a) => a.source_id));
  return {
    exported_at: data.exported_at,
    sources: data.sources.filter((s) => sources.has(s.id)),
    annotations,
    versions: data.versions.filter((v) => ids.has(v.annotation_id)),
    relations: data.relations.filter((r) => ids.has(r.source_annotation_id) && ids.has(r.target_annotation_id)),
  };
}
