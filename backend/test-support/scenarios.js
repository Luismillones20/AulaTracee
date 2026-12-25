// Reglas del producto. Se ejecutan contra PostgreSQL (api.test.js) y contra IndexedDB (local.test.js).
import assert from 'node:assert/strict';

export async function scenarios(t, call, { pool } = {}) {
  const NONE = '00000000-0000-0000-0000-000000000000';
  const save = (category, selectedText, extra = {}) => call('/annotations', 'POST',
    { url: `https://example.org/${category}#:~:text=x`, title: category, selectedText, category, ...extra });
  const counts = async (id) => (await call(`/ideas/${id}`)).body;

  let idea;
  let other;
  let support;
  let contra;
  let question;

  await t.test('guarda una Idea / Contexto: sin contrastar', async () => {
    const res = await save('IDEA_CONTEXT', 'La memoria <b>se reconstruye</b>\nal recordar');
    assert.equal(res.status, 201);
    idea = res.body;
    assert.equal(idea.url, 'https://example.org/IDEA_CONTEXT');
    other = (await save('IDEA_CONTEXT', 'Otra idea')).body;
    const d = await counts(idea.id);
    assert.equal(d.status, 'UNTESTED');
    assert.deepEqual(d.counts, { supports: 0, contradicts: 0, openQuestions: 0 });
  });

  await t.test('respaldo y contradicción exigen una idea válida y no dejan restos', async () => {
    for (const category of ['SUPPORTS', 'CONTRADICTS']) {
      assert.equal((await save(category, 'sin idea')).status, 400);
      assert.equal((await save(category, 'idea inexistente', { ideaId: NONE })).status, 404);
    }
    assert.equal((await save('IDEA_CONTEXT', 'x', { ideaId: idea.id })).status, 400);
    assert.equal((await save('STUDY', 'x')).status, 400);
    assert.equal((await call('/annotations')).body.annotations.length, 2);
  });

  await t.test('el expediente reúne los cuatro tipos y actualiza contadores y estado', async () => {
    support = (await save('SUPPORTS', 'Experimento a favor', { ideaId: idea.id, note: 'replica el efecto' })).body;
    assert.equal((await counts(idea.id)).status, 'SUPPORTED');
    contra = (await save('CONTRADICTS', 'Caso en contra', { ideaId: idea.id })).body;
    assert.equal((await counts(idea.id)).status, 'TENSION');
    question = (await save('OPEN_QUESTION', '¿Pasa con recuerdos recientes?')).body;
    assert.equal((await counts(idea.id)).counts.openQuestions, 0);
    await call(`/annotations/${question.id}`, 'PATCH', { ideaId: idea.id });
    const d = await counts(idea.id);
    assert.deepEqual(d.counts, { supports: 1, contradicts: 1, openQuestions: 1 });
    assert.deepEqual([d.idea.id, d.supports[0].id, d.contradicts[0].id, d.questions[0].id], [idea.id, support.id, contra.id, question.id]);
    assert.equal(d.supports[0].note, 'replica el efecto');
    assert.equal((await call('/ideas')).body.ideas.length, 2);
    assert.equal((await call(`/ideas/${support.id}`)).status, 404);
  });

  await t.test('label y relación no pueden divergir', async () => {
    const relate = (sourceId, targetId, type) => call('/relations', 'POST', { sourceId, targetId, type });
    assert.equal((await relate(support.id, idea.id, 'CONTRADICTS')).status, 409);
    assert.equal((await relate(question.id, idea.id, 'SUPPORTS')).status, 409);
    assert.equal((await relate(support.id, contra.id, 'SUPPORTS')).status, 409);
    assert.equal((await relate(support.id, idea.id, 'SUPPORTS')).status, 409); // ya existe
    assert.equal((await call(`/annotations/${idea.id}`, 'PATCH', { category: 'OPEN_QUESTION' })).status, 409);
    assert.equal((await call(`/annotations/${question.id}`, 'PATCH', { category: 'SUPPORTS', ideaId: NONE })).status, 404);
    // La base lo impide aunque se salte la API.
    if (pool) await assert.rejects(pool.query(`UPDATE annotations SET category = 'CONTRADICTS' WHERE id = $1`, [support.id]), /no coincide/);
    assert.match((await relate(support.id, other.id, 'SUPPORTS')).body.error, /cámbiala desde la anotación/);
    const free = (await save('OPEN_QUESTION', 'suelta')).body;
    assert.equal((await call(`/annotations/${free.id}`, 'PATCH', { category: 'SUPPORTS' })).status, 409);
    assert.equal((await call(`/annotations/${free.id}`)).body.category, 'OPEN_QUESTION');
    assert.equal((await relate(idea.id, other.id, 'EXPANDS')).status, 201);
  });

  await t.test('cambiar de label traslada el vínculo y conserva la historia', async () => {
    await call(`/annotations/${support.id}`, 'PATCH', { category: 'CONTRADICTS', note: 'en realidad la limita' });
    const d = await counts(idea.id);
    assert.equal(d.status, 'CHALLENGED');
    assert.deepEqual(d.counts, { supports: 0, contradicts: 2, openQuestions: 1 });
    const types = d.timeline.map((e) => e.type);
    for (const type of ['SUPPORT_ADDED', 'LABEL_CHANGED', 'LINK_ENDED', 'NOTE_CHANGED']) assert.ok(types.includes(type), type);
    assert.equal(d.timeline.find((e) => e.type === 'NOTE_CHANGED').from, 'replica el efecto');
  });

  await t.test('resolver y reabrir una pregunta queda en la cronología', async () => {
    await call(`/annotations/${question.id}`, 'PATCH', { resolved: true });
    assert.equal((await counts(idea.id)).counts.openQuestions, 0);
    await call(`/annotations/${question.id}`, 'PATCH', { resolved: false });
    await call(`/annotations/${question.id}`, 'PATCH', { resolved: true });
    const d = await counts(idea.id);
    assert.deepEqual(d.timeline.filter((e) => e.type.startsWith('QUESTION')).map((e) => e.type),
      ['QUESTION_ADDED', 'QUESTION_RESOLVED', 'QUESTION_REOPENED', 'QUESTION_RESOLVED']);
    const times = d.timeline.map((e) => Date.parse(e.at));
    assert.deepEqual(times, [...times].sort((a, b) => a - b));
    assert.equal((await call(`/annotations/${idea.id}`, 'PATCH', { resolved: true })).status, 400);
  });

  await t.test('el historial no pierde modificaciones', async () => {
    await call(`/annotations/${idea.id}`, 'PATCH', { note: 'v1' });
    await call(`/annotations/${idea.id}`, 'PATCH', { note: 'v2' });
    await call(`/annotations/${idea.id}`, 'PATCH', { note: 'v2' });
    const { versions } = (await call(`/annotations/${idea.id}/versions`)).body;
    assert.deepEqual(versions.map((v) => [v.previous_note, v.current_note]), [['', 'v1'], ['v1', 'v2']]);
  });

  await t.test('exporta expedientes completos en JSON y Markdown', async () => {
    const json = (await call('/export?format=json')).body;
    assert.equal(json.dossiers.length, 2);
    assert.equal(json.annotations.length, 6);
    assert.ok(json.relations.some((r) => r.ended_at), 'conserva vínculos retirados');
    assert.ok(json.annotations.every((a) => a.id && a.url && a.category && a.created_at));

    const one = (await call(`/export?format=json&idea=${idea.id}`)).body;
    assert.equal(one.dossiers.length, 1);
    assert.deepEqual(one.annotations.map((a) => a.id).sort(), [idea, support, contra, question].map((a) => a.id).sort());
    assert.equal(one.sources.length, 4);
    assert.ok(one.versions.length >= 4);

    const md = await call(`/export?format=markdown&idea=${idea.id}`);
    assert.match(md.type, /text\/markdown/);
    for (const heading of ['# Idea / Contexto', '## Idea original', '## Respaldos', '## Contradicciones', '## Preguntas abiertas', '## Preguntas resueltas', '## Evolución']) {
      assert.ok(md.body.includes(`\n${heading}\n`), heading);
    }
    assert.match(md.body, /\\<b\\>se reconstruye/);
    assert.match(md.body, /<https:\/\/example\.org\/CONTRADICTS>/);
    assert.match(md.body, /«replica el efecto» → «en realidad la limita»/);

    const all = (await call('/export?format=markdown')).body;
    assert.match(all, /# Anotaciones sin expediente[\s\S]*suelta/);
    assert.match(all, /# Otras relaciones[\s\S]*EXPANDS/);
    assert.equal((await call(`/export?idea=${NONE}`)).status, 404);
  });

  await t.test('mover, desvincular y volver a vincular conserva la historia', async () => {
    const from = (await save('IDEA_CONTEXT', 'idea de origen')).body;
    const to = (await save('IDEA_CONTEXT', 'idea de destino')).body;
    const item = (await save('SUPPORTS', 'evidencia móvil', { ideaId: from.id, note: 'nota en origen' })).body;
    const patch = (body) => call(`/annotations/${item.id}`, 'PATCH', body);
    const links = async () => (await call('/export?format=json')).body.relations
      .filter((r) => r.source_annotation_id === item.id)
      .map((r) => ({ idea: r.target_annotation_id, active: !r.ended_at }));
    assert.equal((await patch({ ideaId: to.id })).status, 200);
    assert.deepEqual(await links(), [{ idea: from.id, active: false }, { idea: to.id, active: true }]);
    await patch({ ideaId: to.id }); // repetir no duplica
    assert.equal((await links()).length, 2);
    let old = await counts(from.id);
    assert.deepEqual([old.status, old.counts.supports, old.supports.length], ['UNTESTED', 0, 0]);
    assert.deepEqual(old.timeline.map((e) => e.type), ['IDEA_CAPTURED', 'SUPPORT_ADDED', 'LINK_ENDED']);
    assert.equal(old.history[0].noteAtEnd, 'nota en origen');
    assert.ok(old.history[0].linkedAt <= old.history[0].endedAt);
    assert.equal((await counts(to.id)).supports[0].id, item.id);

    assert.equal((await patch({ ideaId: null })).status, 200);
    assert.ok((await links()).every((l) => !l.active));
    assert.equal((await counts(to.id)).status, 'UNTESTED');
    const kept = (await call(`/annotations/${item.id}`)).body;
    assert.deepEqual([kept.category, kept.url, kept.selected_text], ['SUPPORTS', item.url, 'evidencia móvil']);
    assert.equal((await patch({ note: 'editada sin vínculo' })).status, 200);
    assert.equal((await counts(from.id)).history[0].noteAtEnd, 'nota en origen');
    assert.equal((await patch({ category: 'CONTRADICTS' })).status, 409); // cambiar de label sí exige idea

    assert.equal((await patch({ ideaId: from.id })).status, 200);
    old = await counts(from.id);
    assert.deepEqual([old.counts.supports, old.history.length], [1, 1]);
    assert.equal((await counts(to.id)).history.length, 1);

    // Cambiar label y destino a la vez.
    assert.equal((await patch({ category: 'CONTRADICTS', ideaId: to.id })).status, 200);
    assert.equal((await counts(to.id)).status, 'CHALLENGED');
    assert.equal((await counts(from.id)).history.length, 2);
    assert.equal((await links()).filter((l) => l.active).length, 1);

    // Una idea con historial no se convierte en otra cosa, aunque ya no tenga evidencia activa.
    const locked = await call(`/annotations/${from.id}`, 'PATCH', { category: 'OPEN_QUESTION' });
    assert.equal(locked.status, 409);
    assert.match(locked.body.error, /historial/);
    assert.match((await call(`/annotations/${to.id}`, 'PATCH', { category: 'OPEN_QUESTION' })).body.error, /Muévelas/);

    const md = (await call(`/export?format=markdown&idea=${from.id}`)).body;
    assert.match(md, /## Vínculos anteriores[\s\S]*Respaldo: del [\s\S]*evidencia móvil[\s\S]*nota en origen/);
    assert.doesNotMatch(md, /# Anotaciones sin expediente/);
    assert.equal((await call(`/export?format=json&idea=${from.id}`)).body.dossiers[0].history.length, 2);
  });

  await t.test('PDF: misma anotación, con página y ancla, y sin URL inventada', async () => {
    const file = { sha256: 'a'.repeat(64), fileName: 'estudio.pdf', byteSize: 900, pageCount: 3, metadata: { title: 'Un estudio', author: 'X', otra: 'no' } };
    const doc = (await call('/documents', 'POST', file)).body;
    assert.deepEqual([doc.kind, doc.url, doc.domain, doc.title, doc.metadata.otra], ['PDF_DOCUMENT', null, null, 'Un estudio', undefined]);
    const again = (await call('/documents', 'POST', { ...file, fileName: 'copia.pdf' })).body;
    assert.deepEqual([again.id, again.file_name], [doc.id, 'estudio.pdf']);
    for (const bad of [{ sha256: 'x' }, { pageCount: 0 }, { byteSize: -1 }, { fileName: '' }]) {
      assert.equal((await call('/documents', 'POST', { ...file, ...bad })).status, 400, JSON.stringify(bad));
    }

    const origin = (await save('IDEA_CONTEXT', 'idea para el PDF')).body;
    const anchor = { page: 2, start: 10, rects: [[0.1, 0.2, 0.3, 0.02]], prefix: 'antes', suffix: 'después' };
    const body = { sourceId: doc.id, anchor, selectedText: 'frase del PDF', category: 'SUPPORTS', ideaId: origin.id, note: 'nota pdf' };
    assert.equal((await call('/annotations', 'POST', { ...body, ideaId: undefined })).status, 400);
    assert.equal((await call('/annotations', 'POST', { ...body, sourceId: NONE })).status, 404);
    for (const bad of [null, { ...anchor, page: 4 }, { ...anchor, rects: [] }, { ...anchor, rects: [[0, 0, 2, 0]] }]) {
      assert.equal((await call('/annotations', 'POST', { ...body, anchor: bad })).status, 400, JSON.stringify(bad));
    }
    const saved = (await call('/annotations', 'POST', body)).body;
    assert.deepEqual([saved.kind, saved.file_name, saved.sha256, saved.url], ['PDF_DOCUMENT', 'estudio.pdf', file.sha256, null]);
    assert.deepEqual(saved.anchor, anchor);

    const d = await counts(origin.id);
    assert.deepEqual([d.status, d.supports[0].anchor.page, d.supports[0].file_name], ['SUPPORTED', 2, 'estudio.pdf']);
    const listed = (await call('/documents')).body.documents;
    assert.deepEqual(listed.map((x) => x.annotation_count), [1]);
    assert.equal((await call(`/documents/${doc.id}`)).body.annotations[0].id, saved.id);

    assert.equal((await call(`/annotations/${saved.id}`, 'PATCH', { ideaId: null })).status, 200);
    assert.equal((await counts(origin.id)).history[0].kind, 'SUPPORTS');
    const md = (await call(`/export?format=markdown&idea=${origin.id}`)).body;
    assert.ok(md.includes(`estudio.pdf, pág. 2 (PDF, SHA-256 ${file.sha256})`), 'procedencia del PDF');
    assert.doesNotMatch(md, /<null>/);
    assert.equal((await call(`/export?format=json&idea=${origin.id}`)).body.annotations.find((a) => a.id === saved.id).anchor.page, 2);
  });

  await t.test('grafo, filtros y validación básica', async () => {
    const { nodes, edges } = (await call('/graph')).body;
    assert.equal(nodes.length, 11);
    assert.ok(edges.every((e) => !e.ended_at));
    assert.equal((await call('/annotations?category=CONTRADICTS')).body.annotations.length, 3);
    assert.equal((await call('/annotations?q=%25')).body.annotations.length, 0);
    assert.equal((await call('/annotations', 'POST', '{roto')).status, 400);
    assert.equal((await save('IDEA_CONTEXT', ' ')).status, 400);
    assert.equal((await call('/annotations', 'POST', { url: 'javascript:alert(1)', selectedText: 'x', category: 'IDEA_CONTEXT' })).status, 400);
  });
}
