const STATUS = { UNTESTED: 'Sin contrastar', SUPPORTED: 'Con respaldo', CHALLENGED: 'Cuestionada', TENSION: 'En tensión' };
const needsIdea = (label) => label === 'SUPPORTS' || label === 'CONTRADICTS';
const canLink = (label) => needsIdea(label) || label === 'OPEN_QUESTION';
// Respaldos y contradicciones solo se crean con el label y su idea, nunca como relación libre.
const FREE_RELATIONS = ['EXPANDS', 'EXEMPLIFIES', 'DEPENDS_ON', 'RELATED_TO'];
const RELATIONS = { EXPANDS: 'amplía', CONTRADICTS: 'contradice', SUPPORTS: 'apoya', EXEMPLIFIES: 'ejemplifica', DEPENDS_ON: 'depende de', RELATED_TO: 'se relaciona con' };

const options = (map) => Object.entries(map).map(([value, label]) => h('option', { value, textContent: label }));
const when = (d) => new Date(d).toLocaleString();

function say(message, kind = '') {
  $('status').textContent = message;
  $('status').className = `status ${kind}`;
}

// Envuelve una acción de la interfaz: muestra el error y evita el doble envío.
const action = (fn, button) => async (event) => {
  event?.preventDefault();
  if (button) button.disabled = true;
  try { say(''); await fn(); } catch (e) {
    say(e.message, 'error');
  } finally { if (button) button.disabled = false; }
};

// ---------- Captura ----------
let draft = null;
const chosenLabel = () => document.querySelector('input[name="label"]:checked')?.value;

const ideaOption = (idea) => h('option', { value: idea.id, textContent: clip(idea.selected_text, 70) });

function syncCapture() {
  const label = chosenLabel();
  $('ideaField').hidden = !canLink(label);
  $('ideaLabel').textContent = label === 'OPEN_QUESTION' ? 'Idea relacionada (opcional)' : 'Idea a la que se refiere (obligatoria)';
  $('ideaSelect').required = needsIdea(label);
  $('peekIdea').disabled = !$('ideaSelect').value;
  $('ideaPeek').hidden = true;
  $('peekIdea').ariaExpanded = 'false';
  $('save').disabled = !label || (needsIdea(label) && !$('ideaSelect').value);
}

async function loadIdeaOptions() {
  const chosen = $('ideaSelect').value;
  const { ideas } = await api('/ideas');
  $('ideaSelect').replaceChildren(
    h('option', { value: '', textContent: ideas.length ? 'Elige una idea…' : 'Primero guarda una Idea / Contexto' }),
    ...ideas.map((d) => ideaOption(d.idea)));
  $('ideaSelect').value = ideas.some((d) => d.idea.id === chosen) ? chosen : '';
  syncCapture();
}

async function peekIdea() {
  if (!$('ideaPeek').hidden) return syncCapture();
  const d = await api(`/ideas/${$('ideaSelect').value}`);
  $('ideaPeek').replaceChildren(badge(d.status), evidenceCount(d.counts), fragment(d.idea));
  $('ideaPeek').hidden = false;
  $('peekIdea').ariaExpanded = 'true';
}

function showDraft(next) {
  draft = next || null;
  $('captureForm').hidden = !draft;
  $('captureHint').hidden = !!draft;
  $('draftText').textContent = draft?.selectedText || '';
  $('draftSource').textContent = draft ? `${draft.title} — ${draft.url || `pág. ${draft.anchor.page}`}` : '';
  $('draftText').className = `quote ${draft?.category || ''}`;
  // El lector PDF ya trae el resaltador elegido.
  if (draft?.category) document.querySelector(`input[name="label"][value="${draft.category}"]`).checked = true;
  syncCapture();
}

function resetCapture() {
  $('captureForm').reset();
  syncCapture();
}

async function saveDraft() {
  const saving = draft;
  const category = chosenLabel();
  const ideaId = canLink(category) ? $('ideaSelect').value || undefined : undefined;
  if (!category) throw new Error('Elige un label.');
  if (needsIdea(category) && !ideaId) throw new Error('Selecciona la idea a la que se refiere.');
  const saved = await api('/annotations', { method: 'POST', body: { ...saving, category, ideaId, note: $('note').value } });
  // Si mientras tanto llegó otra selección, no se descarta.
  const { draft: current } = await chrome.storage.session.get('draft');
  if (current && JSON.stringify(current) !== JSON.stringify(saving)) return say('Fragmento guardado.', 'success');
  await chrome.storage.session.remove('draft');
  resetCapture();
  const dossierId = category === 'IDEA_CONTEXT' ? saved.id : ideaId;
  if (dossierId) await openDossier(dossierId);
  say('Fragmento guardado.', 'success');
}

// ---------- Biblioteca ----------
const card = (a) => h('button', { className: 'item', onclick: action(() => openDetail(a.id)) },
  h('span', { className: `badge ${a.category}`, textContent: LABELS[a.category] + (a.resolved_at ? ' · resuelta' : '') }),
  clip(a.selected_text, 160),
  h('div', { className: 'muted small', textContent: `${a.kind === 'PDF_DOCUMENT' ? origin(a) : a.title || a.domain} · ${when(a.created_at)}` }));

async function loadList() {
  const params = new URLSearchParams({ q: $('search').value, category: $('filter').value });
  const { annotations } = await api(`/annotations?${params}`);
  $('list').replaceChildren(...(annotations.length
    ? annotations.map(card)
    : [h('p', { className: 'muted', textContent: 'No hay fragmentos.' })]));
}

// ---------- Expedientes ----------
let openIdea = null; // expediente abierto, o null para ver la lista

const badge = (status) => h('span', { className: `badge ${status}`, textContent: STATUS[status] });
const evidenceCount = (c) => h('div', { className: 'muted small', textContent: `Respaldos ${c.supports} · Contradicciones ${c.contradicts} · Preguntas abiertas ${c.openQuestions}` });

async function openInManualViewer(annotationId) {
  // Si ya hay un lector manual abierto responde y se activa; si no, se abre uno.
  const answered = await chrome.runtime.sendMessage({ openAnnotation: annotationId }).catch(() => false);
  if (!answered) await chrome.tabs.create({ url: `viewer.html?a=${annotationId}` });
}

async function openReader(a) {
  const { sha256, id: annotationId } = a;
  if (await chrome.runtime.sendMessage({ openInReader: { sha256, annotationId } }).catch(() => false)) return;
  const key = `url:${sha256}`;
  const url = (await chrome.storage.local.get(key))[key];
  if (url && globalThis.pdfReader.supported() && await globalThis.pdfReader.enabled()) {
    await chrome.storage.session.set({ pending: { url, sha256, annotationId, at: Date.now() } });
    // Si Chrome no deja abrir la dirección (p. ej. un archivo local), queda el lector manual.
    if (await chrome.tabs.create({ url }).catch(() => null)) return;
  }
  await openInManualViewer(annotationId);
}

// Enlace que además resalta el fragmento en la página original.
function sourceLink(a) {
  if (a.kind === 'PDF_DOCUMENT') {
    return h('span', {},
      h('button', { className: 'btn openPdf', textContent: `Abrir en el lector: ${origin(a)}`, onclick: action(() => openReader(a)) }), ' ',
      h('button', { className: 'btn manualPdf', textContent: 'Elegir el archivo', onclick: action(() => openInManualViewer(a.id)) }));
  }
  const start = a.selected_text.split('\n')[0].slice(0, 80).trim();
  const mark = !a.url.includes('#') && start ? `#:~:text=${encodeURIComponent(start).replaceAll('-', '%2D')}` : '';
  return h('a', { href: a.url + mark, target: '_blank', rel: 'noreferrer', textContent: a.title || a.url });
}

const fragment = (a, ...extra) => h('article', { className: 'fragment' },
  h('span', { className: `badge ${a.category}`, textContent: LABELS[a.category] }),
  h('blockquote', { className: `quote ${a.category}`, textContent: a.selected_text }),
  h('div', { className: 'note', textContent: a.note ? `Nota: ${a.note}` : 'Sin nota.' }),
  h('div', { className: 'small' }, sourceLink(a)),
  h('div', { className: 'muted small', textContent: `${origin(a)} · ${when(a.created_at)}` }),
  ...extra);

const openButton = (a) => h('button', {
  className: 'btn open', textContent: 'Abrir anotación',
  onclick: action(async () => { await showView('all'); await openDetail(a.id); }),
});

async function loadIdeas() {
  const { ideas } = await api('/ideas');
  $('ideaList').replaceChildren(...(ideas.length
    ? ideas.map((d) => h('button', { className: 'item', onclick: action(() => openDossier(d.idea.id)) },
      badge(d.status), clip(d.idea.selected_text, 160), evidenceCount(d.counts),
      h('div', { className: 'muted small', textContent: `Actualizado ${when(d.lastUpdatedAt)}` })))
    : [h('p', { className: 'muted', textContent: 'Aún no hay expedientes. Guarda un fragmento como Idea / Contexto.' })]));
}

const ENDED = { SUPPORTS: 'Respaldo retirado', CONTRADICTS: 'Contradicción retirada', QUESTION: 'Pregunta desvinculada' };
const KIND = { SUPPORTS: 'Respaldo', CONTRADICTS: 'Contradicción', QUESTION: 'Pregunta' };

// Confirmación en el propio panel: retirar cierra el vínculo, no borra nada.
function unlinkControl(a, done) {
  const box = h('div', {});
  const ask = h('button', { className: 'btn unlink', textContent: 'Retirar del expediente', onclick: () => {
    const confirm = h('button', { className: 'btn primary confirm', textContent: 'Sí, retirar' });
    confirm.onclick = action(async () => {
      await api(`/annotations/${a.id}`, { method: 'PATCH', body: { ideaId: null } });
      await done();
      say('Vínculo retirado. La anotación se conserva en «Anotaciones».', 'success');
    }, confirm);
    box.replaceChildren(
      h('div', { className: 'small', textContent: '¿Retirar este vínculo? La anotación, su fuente y el historial se conservan.' }),
      confirm, h('button', { className: 'btn', textContent: 'Cancelar', onclick: () => box.replaceChildren(ask) }));
  } });
  box.append(ask);
  return box;
}

const EVENTS = {
  IDEA_CAPTURED: () => 'Idea capturada',
  SUPPORT_ADDED: () => 'Nuevo respaldo',
  CONTRADICTION_ADDED: () => 'Nueva contradicción',
  QUESTION_ADDED: () => 'Pregunta registrada',
  QUESTION_RESOLVED: () => 'Pregunta resuelta',
  QUESTION_REOPENED: () => 'Pregunta reabierta',
  LINK_ENDED: (e) => `${ENDED[e.kind]} (vinculada desde ${when(e.since)})`,
  NOTE_CHANGED: (e) => `Nota modificada\nAntes: ${e.from || '(sin nota)'}\nDespués: ${e.to || '(sin nota)'}`,
  LABEL_CHANGED: (e) => `Label: ${LABELS[e.from]} → ${LABELS[e.to]}`,
};

function section(title, items, empty, extra = () => []) {
  return h('details', { open: items.length > 0 },
    h('summary', { textContent: `${title} (${items.length})` }),
    ...(items.length ? items.map((a) => fragment(a, ...extra(a), openButton(a))) : [h('p', { className: 'muted', textContent: empty })]));
}

// La vista cambia al instante; cargar solo pinta, así una respuesta tardía no mueve al usuario.
function openDossier(id) {
  openIdea = id;
  return showView('ideas');
}

async function renderDossier(id) {
  const d = await api(`/ideas/${id}`);
  if (openIdea !== id) return;
  const byId = new Map(d.annotations.map((a) => [a.id, a]));
  const resolve = (q) => {
    const button = h('button', { className: 'btn resolve', textContent: q.resolved_at ? 'Reabrir' : 'Marcar como resuelta' });
    button.onclick = action(async () => {
      await api(`/annotations/${q.id}`, { method: 'PATCH', body: { resolved: !q.resolved_at } });
      await renderDossier(id);
    }, button);
    return [h('div', { className: 'muted small', textContent: q.resolved_at ? `Resuelta el ${when(q.resolved_at)}` : 'Pendiente' }), button];
  };
  const unlink = (a) => [unlinkControl(a, () => renderDossier(id))];
  const past = d.history.map((entry) => {
    const a = byId.get(entry.annotationId);
    return h('article', { className: 'fragment' },
      h('div', { className: 'small', textContent: `${KIND[entry.kind]} · del ${when(entry.linkedAt)} al ${when(entry.endedAt)}` }),
      h('blockquote', { className: 'quote', textContent: a.selected_text }),
      h('div', { className: 'note', textContent: entry.noteAtEnd ? `Nota entonces: ${entry.noteAtEnd}` : 'Sin nota.' }),
      h('div', { className: 'small' }, sourceLink(a)),
      h('div', { className: 'muted small', textContent: `${origin(a)} · capturado ${when(a.created_at)}` }),
      openButton(a));
  });
  $('dossier').replaceChildren(
    h('button', { className: 'btn', textContent: '← Expedientes', onclick: action(() => { openIdea = null; return showView('ideas'); }) }),
    h('div', { className: 'card' },
      badge(d.status), evidenceCount(d.counts),
      h('div', { className: 'muted small', textContent: `Primera captura ${when(d.firstCapturedAt)}\nÚltima actualización ${when(d.lastUpdatedAt)}` }),
      h('div', { className: 'muted small', textContent: 'El estado describe la evidencia guardada, no si la idea es cierta.' })),
    h('h2', { textContent: 'Idea original' }), fragment(d.idea, openButton(d.idea)),
    section('Respaldos', d.supports, 'Sin respaldos todavía.', unlink),
    section('Contradicciones', d.contradicts, 'Sin contradicciones todavía.', unlink),
    section('Preguntas abiertas', d.questions, 'Sin preguntas.', resolve),
    ...(past.length ? [h('details', { id: 'past' }, h('summary', { textContent: `Vínculos anteriores (${past.length})` }), ...past)] : []),
    h('details', {},
      h('summary', { textContent: `Evolución (${d.timeline.length})` }),
      h('ol', { className: 'history' }, ...d.timeline.map((e) => {
        const a = byId.get(e.annotationId);
        return h('li', {},
          h('div', { textContent: `${when(e.at)} · ${EVENTS[e.type](e)}` }),
          h('button', { className: 'link', textContent: `«${clip(a.selected_text, 60)}» — ${origin(a)}`, onclick: action(async () => { await showView('all'); await openDetail(a.id); }) }));
      }))),
    h('div', { className: 'row' },
      h('button', { className: 'btn', id: 'dossierMarkdown', textContent: 'Exportar Markdown', onclick: action(() => download('markdown', 'md', id)) }),
      h('button', { className: 'btn', id: 'dossierJson', textContent: 'Exportar JSON', onclick: action(() => download('json', 'json', id)) })),
  );
}

// ---------- Detalle ----------
async function openDetail(id) {
  const [a, { versions }, { nodes, edges }] = await Promise.all([
    api(`/annotations/${id}`), api(`/annotations/${id}/versions`), api('/graph'),
  ]);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const reload = async (message) => {
    await openDetail(id);
    await loadView();
    say(message, 'success');
  };

  const label = h('select', { id: 'editCategory', ariaLabel: 'Label' }, ...options(LABELS));
  label.value = a.category;
  const linked = edges.filter((e) => e.source_annotation_id === id && byId.get(e.target_annotation_id)?.category === 'IDEA_CONTEXT'
    && (e.relation_type === a.category || (a.category === 'OPEN_QUESTION' && e.relation_type === 'RELATED_TO')));
  // El selector muestra el destino actual; «keep» solo existe si una pregunta tiene varios.
  const KEEP = 'keep';
  const currentIdea = linked.length > 1 ? KEEP : linked[0]?.target_annotation_id || '';
  const idea = h('select', { id: 'editIdea', ariaLabel: 'Idea de destino' },
    ...(linked.length > 1 ? [h('option', { value: KEEP, textContent: `Vinculada a ${linked.length} ideas` })] : []),
    h('option', { value: '', textContent: 'Sin idea vinculada' }),
    ...nodes.filter((n) => n.category === 'IDEA_CONTEXT' && n.id !== id).map(ideaOption));
  idea.value = currentIdea;
  const why = h('p', { className: 'muted small', id: 'labelLock', hidden: true });
  if (a.category === 'IDEA_CONTEXT') {
    const d = await api(`/ideas/${id}`);
    const current = d.supports.length + d.contradicts.length + d.questions.length;
    if (current || d.history.length) {
      label.disabled = true;
      why.hidden = false;
      why.textContent = current
        ? `No se puede cambiar el label: su expediente tiene ${current} evidencias o preguntas. Muévelas o desvincúlalas primero; aun así, el historial la mantendrá como idea.`
        : 'No se puede cambiar el label: conserva historial de evidencias que dejaría de verse.';
    }
  }
  const syncIdea = () => { idea.hidden = !canLink(label.value); };
  syncIdea();
  const note = h('textarea', { id: 'editNote', rows: 3, maxLength: 10000, value: a.note, ariaLabel: 'Nota' });
  const save = h('button', { id: 'saveEdit', className: 'btn primary', textContent: 'Guardar cambios' });
  let confirmed = false;
  idea.onchange = () => { confirmed = false; save.textContent = 'Guardar cambios'; };
  label.onchange = () => { idea.onchange(); syncIdea(); };
  save.onclick = action(async () => {
    const chosen = canLink(label.value) && idea.value !== KEEP ? idea.value || null : undefined;
    const moved = chosen !== undefined && idea.value !== currentIdea;
    const relabeled = label.value !== a.category;
    if (needsIdea(label.value) && relabeled && !idea.value) throw new Error('Selecciona la idea a la que se refiere.');
    const closes = linked.length && (label.value === 'IDEA_CONTEXT' || (moved && !chosen));
    if (closes && !confirmed) {
      confirmed = true;
      save.textContent = 'Confirmar: se retirará el vínculo';
      return;
    }
    await api(`/annotations/${id}`, {
      method: 'PATCH',
      body: { note: note.value, category: label.value, ...(moved && { ideaId: chosen }) },
    });
    await reload('Cambios guardados.');
  }, save);

  const links = edges
    .filter((e) => e.source_annotation_id === id || e.target_annotation_id === id)
    .map((e) => {
      const outgoing = e.source_annotation_id === id;
      const other = byId.get(outgoing ? e.target_annotation_id : e.source_annotation_id);
      const text = outgoing ? `Esta ${RELATIONS[e.relation_type]}: ` : `Otra ${RELATIONS[e.relation_type]} esta: `;
      return h('button', { className: 'item', onclick: action(() => openDetail(other.id)) }, text, clip(other.selected_text, 100));
    });

  const type = h('select', { id: 'relationType', ariaLabel: 'Tipo de relación' },
    ...options(Object.fromEntries(FREE_RELATIONS.map((t) => [t, RELATIONS[t]]))));
  const target = h('select', { id: 'relationTarget', ariaLabel: 'Anotación relacionada' },
    ...nodes.filter((n) => n.id !== id).map(ideaOption));
  const add = h('button', { id: 'addRelation', className: 'btn', textContent: 'Relacionar', disabled: nodes.length < 2 });
  add.onclick = action(async () => {
    await api('/relations', { method: 'POST', body: { sourceId: id, targetId: target.value, type: type.value } });
    await reload('Relación creada.');
  }, add);

  $('detail').replaceChildren(
    h('button', { className: 'btn', textContent: 'Cerrar', onclick: () => { $('detail').hidden = true; } }),
    fragment(a),
    ...linked.map((e) => h('button', { className: 'btn toDossier', textContent: `Abrir expediente: ${clip(byId.get(e.target_annotation_id).selected_text, 40)}`, onclick: action(() => openDossier(e.target_annotation_id)) })),
    h('div', { className: 'row' }, label), why, h('div', { className: 'row' }, idea), note, h('div', { className: 'row' }, save),
    h('h2', { textContent: 'Relaciones' }), ...links,
    h('div', { className: 'row' }, type, target), h('div', { className: 'row' }, add),
    h('h2', { textContent: 'Evolución' }),
    versions.length
      ? h('ol', { className: 'history' }, ...versions.map((v) => h('li', {
        textContent: `${when(v.created_at)} · ${LABELS[v.previous_category]} → ${LABELS[v.current_category]}${v.previous_resolved === v.current_resolved ? '' : v.current_resolved ? ' · resuelta' : ' · reabierta'}\nAntes: ${v.previous_note || '(sin nota)'}\nDespués: ${v.current_note || '(sin nota)'}`,
      })))
      : h('p', { className: 'muted', textContent: 'Sin cambios desde la captura.' }),
  );
  $('detail').hidden = false;
  $('detail').scrollIntoView({ block: 'nearest' });
}

// ---------- Grafo ----------
function svg(tag, attrs, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}

// shortcut: disposición circular; con más de ~40 nodos se solapa y hará falta un layout de fuerzas.
async function loadGraph() {
  const { nodes, edges } = await api('/graph');
  if (!nodes.length) return $('graph').replaceChildren(h('p', { className: 'muted', textContent: 'Aún no hay fragmentos.' }));
  const pos = new Map(nodes.map((n, i) => {
    const angle = (2 * Math.PI * i) / nodes.length - Math.PI / 2;
    return [n.id, { x: 200 + 130 * Math.cos(angle), y: 180 + 130 * Math.sin(angle) }];
  }));
  const arrow = svg('marker', { id: 'arrow', viewBox: '0 0 10 10', refX: 17, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto' },
    svg('path', { d: 'M0 0L10 5L0 10z', fill: '#9aa3b2' }));
  const lines = edges.flatMap((e) => {
    const a = pos.get(e.source_annotation_id);
    const b = pos.get(e.target_annotation_id);
    if (!a || !b) return [];
    return [
      svg('line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y, 'marker-end': 'url(#arrow)' }),
      // Etiqueta a un tercio del origen para que dos sentidos no se pisen.
      svg('text', { x: a.x + (b.x - a.x) / 3, y: a.y + (b.y - a.y) / 3, 'text-anchor': 'middle' }, RELATIONS[e.relation_type]),
    ];
  });
  const dots = nodes.map((n) => {
    const { x, y } = pos.get(n.id);
    const g = svg('g', { tabindex: 0, role: 'button', class: n.category, 'aria-label': `${LABELS[n.category]}: ${clip(n.selected_text, 80)}` },
      svg('title', {}, n.selected_text),
      svg('circle', { cx: x, cy: y, r: 9 }),
      svg('text', { x, y: y + 22, 'text-anchor': 'middle' }, clip(n.selected_text, 18)));
    const open = action(() => openDetail(n.id));
    g.addEventListener('click', open);
    g.addEventListener('keydown', (e) => e.key === 'Enter' && open());
    return g;
  });
  const legend = h('div', { className: 'row' }, ...Object.entries(LABELS).map(([k, v]) => h('span', { className: `badge ${k}`, textContent: v })));
  $('graph').replaceChildren(svg('svg', { viewBox: '0 0 400 360' }, svg('defs', {}, arrow), ...lines, ...dots), legend);
}

const VIEWS = { capture: ['captureView', 'tabCapture'], ideas: ['ideasView', 'tabIdeas'], all: ['allView', 'tabAll'], graph: ['graphView', 'tabGraph'] };
let view = 'ideas';

async function loadView() {
  if (view === 'capture') return loadIdeaOptions();
  if (view === 'all') return loadList();
  if (view === 'graph') return loadGraph();
  return openIdea ? renderDossier(openIdea) : loadIdeas();
}

async function showView(name) {
  if (name !== view) $('detail').hidden = true;
  view = name;
  for (const [key, [section, tab]] of Object.entries(VIEWS)) {
    $(section).hidden = key !== name;
    $(tab).ariaPressed = String(key === name);
  }
  $('ideaList').hidden = !!openIdea;
  $('dossier').hidden = !openIdea;
  await loadView();
}

// ---------- Exportación y arranque ----------
async function download(format, extension, idea) {
  const content = await api(`/export?${new URLSearchParams({ format, ...(idea && { idea }) })}`, { raw: true });
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  h('a', { href: url, download: `${idea ? `expediente-${idea.slice(0, 8)}` : 'connected-reading'}.${extension}` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function restore(file) {
  const { importBackup } = await import('./src/services/import.js');
  const { added, duplicates, conflicts } = await importBackup(await file.text());
  await chrome.storage.local.set({ changedAt: Date.now() });
  $('importResult').textContent = [
    `Añadido: ${added.annotations} anotaciones, ${added.sources} fuentes, ${added.relations} relaciones y ${added.versions} cambios de historial.`,
    `Ya estaban: ${duplicates}.`,
    ...conflicts.slice(0, 10),
    ...(conflicts.length > 10 ? [`…y ${conflicts.length - 10} avisos más.`] : []),
  ].join('\n');
  openIdea = null;
  await loadView();
}

$('labels').append(...Object.entries(LABELS).map(([value, text]) =>
  h('label', { className: `choice ${value}` }, h('input', { type: 'radio', name: 'label', value, onchange: syncCapture }), text)));
$('filter').append(...options(LABELS));
$('ideaSelect').onchange = syncCapture;
$('peekIdea').onclick = action(peekIdea);
$('captureForm').onsubmit = action(saveDraft);
$('discard').onclick = action(async () => { await chrome.storage.session.remove('draft'); resetCapture(); });
$('exportMarkdown').onclick = action(() => download('markdown', 'md'));
$('exportJson').onclick = action(() => download('json', 'json'));
$('importJson').onclick = () => $('importFile').click();
$('importFile').onchange = action(async () => {
  const [file] = $('importFile').files;
  $('importFile').value = ''; // permite elegir otra vez el mismo archivo
  $('importResult').textContent = '';
  if (file) await restore(file).catch((e) => { $('importResult').textContent = `No se recuperó nada: ${e.message}`; });
});
$('search').oninput = action(loadList);
$('filter').onchange = action(loadList);
$('tabCapture').onclick = action(() => showView('capture'));
// Pulsar «Expedientes» estando en un expediente vuelve a la lista.
$('tabIdeas').onclick = action(() => { if (view === 'ideas') openIdea = null; return showView('ideas'); });
$('tabAll').onclick = action(() => showView('all'));
$('tabGraph').onclick = action(() => showView('graph'));

// El lector pide ver una anotación concreta.
const focus = action(async () => {
  const { focus: wanted } = await chrome.storage.session.get('focus');
  if (!wanted) return;
  await chrome.storage.session.remove('focus');
  await showView('all');
  await openDetail(wanted.id);
});
$('pdfReaderField').hidden = !globalThis.pdfReader.supported();
globalThis.pdfReader.enabled().then((on) => { $('pdfReader').checked = on; });
$('pdfReader').onchange = action(async () => {
  const on = $('pdfReader').checked;
  await globalThis.pdfReader.set(on);
  say(on ? 'Los PDF que abras usarán Connected Reading.' : 'Los PDF vuelven al visor de Chrome. Recarga los que ya estén abiertos.', 'ok');
});
$('openViewer').onclick = action(() => chrome.tabs.create({ url: 'viewer.html' }));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.focus?.newValue) focus();
  if (area !== 'session' || !changes.draft) return;
  showDraft(changes.draft.newValue);
  if (changes.draft.newValue) action(() => showView('capture'))();
});
syncCapture();
chrome.storage.session.get('draft').then(({ draft: saved }) => {
  showDraft(saved);
  if (saved) action(() => showView('capture'))();
});
loadView().then(focus).catch((e) => say(e.message, 'error'));
