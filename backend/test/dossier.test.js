// Unitarias: sin base ni red.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDossiers, statusOf } from '../src/dossier.js';

const at = (n) => new Date(Date.UTC(2026, 0, n)).toISOString();
const note = (id, category, day, extra) => ({ id, category, created_at: at(day), resolved_at: null, ...extra });
const rel = (source, type, day, ended = null) =>
  ({ source_annotation_id: source, target_annotation_id: 'i', relation_type: type, created_at: at(day), ended_at: ended && at(ended) });

test('el estado solo describe la composición', () => {
  assert.deepEqual([statusOf(0, 0), statusOf(2, 0), statusOf(0, 1), statusOf(1, 5)], ['UNTESTED', 'SUPPORTED', 'CHALLENGED', 'TENSION']);
});

test('contadores, fechas y cronología ordenada, con vínculos retirados', () => {
  const [d] = buildDossiers({
    annotations: [note('i', 'IDEA_CONTEXT', 2), note('q', 'OPEN_QUESTION', 1), note('x', 'CONTRADICTS', 3)],
    versions: [{ annotation_id: 'x', previous_category: 'SUPPORTS', current_category: 'CONTRADICTS', previous_note: '', current_note: '', previous_resolved: false, current_resolved: false, created_at: at(5) }],
    relations: [rel('x', 'CONTRADICTS', 5), rel('x', 'SUPPORTS', 3, 5), rel('q', 'RELATED_TO', 4)],
  });
  assert.equal(d.status, 'CHALLENGED');
  assert.deepEqual(d.counts, { supports: 0, contradicts: 1, openQuestions: 1 });
  assert.equal(d.firstCapturedAt, at(1));
  assert.equal(d.lastUpdatedAt, at(5));
  assert.deepEqual(d.timeline.map((e) => e.type),
    ['IDEA_CAPTURED', 'SUPPORT_ADDED', 'QUESTION_ADDED', 'LABEL_CHANGED', 'LINK_ENDED', 'CONTRADICTION_ADDED']);
});

test('lo desvinculado no cuenta, pero queda con su intervalo y la nota de entonces', () => {
  const [d] = buildDossiers({
    annotations: [note('i', 'IDEA_CONTEXT', 1), note('s', 'SUPPORTS', 2, { note: 'nueva' })],
    versions: [{ annotation_id: 's', previous_category: 'SUPPORTS', current_category: 'SUPPORTS', previous_note: 'vieja', current_note: 'nueva', previous_resolved: false, current_resolved: false, created_at: at(6) }],
    relations: [rel('s', 'SUPPORTS', 2, 4)],
  });
  assert.equal(d.status, 'UNTESTED');
  assert.equal(d.counts.supports, 0);
  assert.deepEqual(d.history, [{ annotationId: 's', kind: 'SUPPORTS', linkedAt: at(2), endedAt: at(4), noteAtEnd: 'vieja' }]);
  assert.deepEqual(d.timeline.map((e) => e.type), ['IDEA_CAPTURED', 'SUPPORT_ADDED', 'LINK_ENDED']);
});

test('una relación libre con una idea no es una pregunta', () => {
  const [d] = buildDossiers({
    annotations: [note('i', 'IDEA_CONTEXT', 1), note('j', 'IDEA_CONTEXT', 1)].slice(0, 2),
    versions: [],
    relations: [rel('j', 'RELATED_TO', 2)],
  }).filter((x) => x.idea.id === 'i');
  assert.equal(d.questions.length, 0);
  assert.equal(d.timeline.length, 1);
});
