// AulaTrace Side Panel (MV3) - sin build
const API_BASE = localStorage.getItem('aulatrace_api_base') || 'http://localhost:3003';
const DEFAULT_COURSE_ID = '11111111-1111-1111-1111-111111111111';
const DEFAULT_COURSE_NAME = 'Cálculo I - Demo';

const state = {
  courses: [],
  activeCourseId: DEFAULT_COURSE_ID,
  activeCourseName: DEFAULT_COURSE_NAME,
  lessons: [],
  graph: { nodes: [], edges: [] },
  currentQuestion: null, // { lesson_id, concept_id, concept_name, prerequisite_id, prerequisite_name, question }
  currentGap: null,      // { concept_id, concept_name, lesson_title, lesson_order, video_url, timestamp_sec, exact_quote, visual_ocr }
  lastLessonId: null,
  selectedNodeId: null,
  lastQuestionConceptId: null,
  skippedConceptIds: [],
  pendingSnapshotDataUrl: null,
  pendingSnapshotMeta: null,
  audioRecording: false,
  audioRecordStartMs: 0,
  audioTimerId: null,
  audioStartOffsetSec: 0,
  audioTabContext: null,
};

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const modePill = $('modePill');
const courseLabel = $('courseLabel');
const courseSelect = $('course-select');
const indexStatus = $('indexStatus');
const captureStatus = $('captureStatus');
const miniGraph = $('miniGraph');
const graphMeta = $('graphMeta');
const lessonLabel = $('lessonLabel');
const questionBox = $('questionBox');
const questionConcept = $('questionConcept');
const questionText = $('questionText');
const answerInput = $('answerInput');
const evalResult = $('evalResult');
const gapCard = $('gapCard');
const gapConceptName = $('gapConceptName');
const gapQuote = $('gapQuote');
const gapOcr = $('gapOcr');
const gapWhere = $('gapWhere');
const gapTime = $('gapTime');
const gapLessonOrder = $('gapLessonOrder');
const jumpStatus = $('jumpStatus');
const followupQuestion = $('followupQuestion');
const reevalInput = $('reevalInput');
const reevalResult = $('reevalResult');
const connectionStatus = $('connectionStatus');
const apiBaseLabel = $('apiBaseLabel');

apiBaseLabel.textContent = API_BASE;

// ---------- Storage ----------
async function storageGet(key) {
  try {
    const r = await chrome.storage.local.get(key);
    return r[key];
  } catch (_) {
    return undefined;
  }
}
async function storageSet(obj) {
  try {
    await chrome.storage.local.set(obj);
  } catch (_) {
    // no-op
  }
}

async function authHeaders() {
  const token = await storageGet('aulatrace_token');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// ---------- Helpers ----------
function setStatus(el, msg, type = '') {
  el.textContent = msg || '';
  el.className = 'status' + (type ? ' ' + type : '');
}

function fmtTime(sec) {
  const s = Math.max(0, parseInt(sec || 0, 10));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

async function api(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = [data.error || `HTTP ${res.status}`, data.detail].filter(Boolean).join(': ');
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return data;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function ensureContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] });
  } catch (_) {
    // Puede fallar en páginas restringidas (chrome://); se maneja luego.
  }
}

async function sendToTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (e) {
    await ensureContentScript(tabId);
    try {
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (_) {
      // Fallback: ejecutar extracción/seek directamente en la página (top frame)
      if (message?.type === 'EXTRACT_PAGE_VIDEO') {
        const exec = await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          func: async () => {
            if (typeof window.__aulaTraceExtractPageVideo === 'function') return await window.__aulaTraceExtractPageVideo();
            return { ok: false, reason: 'no_content_script' };
          },
        });
        const results = (exec || []).map((r) => r.result).filter(Boolean);
        const ok = results.find((r) => r.ok && Array.isArray(r.transcript) && r.transcript.length > 0)
          || results.find((r) => r.ok)
          || results.find((r) => r.reason && r.reason !== 'no_content_script');
        return ok || { ok: false, reason: 'no_subtitles_found', detail: 'No se pudo ejecutar extracción en la pestaña.' };
      }
      if (message?.type === 'SEEK_TO' || message?.type === 'SEEK_TO_TIMESTAMP') {
        const exec = await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          func: async (ts) => {
            if (typeof window.__aulaTraceSeekTo === 'function') return await window.__aulaTraceSeekTo(ts);
            const v = document.querySelector('video');
            if (!v) return { ok: false, error: 'no video' };
            v.currentTime = Number(ts); try { await v.play(); } catch {}
            return { ok: true, currentTime: v.currentTime };
          },
          args: [message.timestamp_sec],
        });
        const results = (exec || []).map((r) => r.result).filter(Boolean);
        return results.find((r) => r && r.ok) || results[0] || { ok: false, error: 'No se pudo hacer seek.' };
      }
      throw e;
    }
  }
}

async function getPageVideoInfoFromActiveTab() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) throw new Error('No se encontró la pestaña activa.');
  const fallback = {
    url: tab.url || '',
    title: (tab.title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim(),
    platform: (tab.url || '').includes('youtube.com/watch') ? 'youtube' : 'web_video',
    tabId: tab.id,
  };
  try {
    const response = await sendToTab(tab.id, { type: 'EXTRACT_PAGE_VIDEO' });
    if (response && typeof response === 'object') {
      return { ...fallback, ...response, tabId: tab.id };
    }
  } catch (_) {
    // fallback mínimo
  }
  return fallback;
}

// Compat: nombre usado por código existente
async function getVideoInfoFromActiveTab() {
  const info = await getPageVideoInfoFromActiveTab();
  return { ...info, isYouTube: info.platform === 'youtube' || !!(info.url || '').includes('youtube.com/watch') };
}

async function captureVisibleTabSnapshot() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'CAPTURE_VISIBLE_TAB' });
    if (resp && resp.ok && resp.dataUrl) return { ok: true, dataUrl: resp.dataUrl };
    return { ok: false, error: resp?.error || 'No se pudo capturar la pestaña.' };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

function pickLessonForUrl(url) {
  if (!url) return null;
  const normalize = (u) => {
    try {
      const x = new URL(u);
      const v = x.searchParams.get('v');
      if (v) return `youtube:v=${v}`;
      return x.origin + x.pathname;
    } catch {
      return u;
    }
  };
  const target = normalize(url);
  return state.lessons.find((l) => normalize(l.video_url) === target) || null;
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function setConnection(ok) {
  connectionStatus.textContent = ok ? '● conectado' : '● sin conexión';
  connectionStatus.className = ok ? 'ok small' : 'bad small';
}

function clearQuestionAndGap({ keepLessonLabel = false } = {}) {
  state.currentQuestion = null;
  state.currentGap = null;
  questionBox.classList.add('hidden');
  gapCard.classList.add('hidden');
  questionConcept.textContent = 'Concepto';
  questionText.textContent = '';
  answerInput.value = '';
  reevalInput.value = '';
  setStatus(evalResult, '', '');
  setStatus(reevalResult, '', '');
  setStatus(jumpStatus, '', '');
  if (!keepLessonLabel) lessonLabel.textContent = 'lección actual';
}

function getActiveCourse() {
  return state.courses.find((c) => c.id === state.activeCourseId) || null;
}

function updateCourseLabel() {
  const c = getActiveCourse();
  state.activeCourseName = c?.name || state.activeCourseName || DEFAULT_COURSE_NAME;
  courseLabel.textContent = state.activeCourseName;
}

// ---------- Courses ----------
async function loadCourses(preferredId = null) {
  const data = await api('/courses');
  state.courses = Array.isArray(data.courses) ? data.courses : [];

  // Si no hay cursos, crear fallback visual (no debería pasar por seed)
  if (state.courses.length === 0) {
    state.courses = [{ id: DEFAULT_COURSE_ID, name: DEFAULT_COURSE_NAME, lessons_count: 0, concepts_count: 0, weak_count: 0, mastered_count: 0 }];
  }

  const stored = preferredId || await storageGet('activeCourseId');
  const found = state.courses.find((c) => c.id === stored);
  state.activeCourseId = found ? found.id : state.courses[0].id;
  await storageSet({ activeCourseId: state.activeCourseId });

  renderCourseSelect();
  updateCourseLabel();
}

function renderCourseSelect() {
  courseSelect.innerHTML = state.courses.map((c) => {
    const meta = ` (${c.concepts_count ?? 0} conceptos)`;
    return `<option value="${escapeHtml(c.id)}"${c.id === state.activeCourseId ? ' selected' : ''}>${escapeHtml(c.name)}${meta}</option>`;
  }).join('');
}

async function handleCourseChange() {
  const newId = courseSelect.value;
  if (!newId || newId === state.activeCourseId) return;
  state.activeCourseId = newId;
  state.lastLessonId = null;
  state.selectedNodeId = null;
  state.lastQuestionConceptId = null;
  state.skippedConceptIds = [];
  await storageSet({ activeCourseId: state.activeCourseId });
  updateCourseLabel();
  clearQuestionAndGap();
  setStatus(indexStatus, `Curso cambiado a "${state.activeCourseName}".`, '');
  await refreshLessons();
  await refreshGraph();
}

async function handleNewCourse() {
  const name = window.prompt('Nombre del nuevo curso:');
  if (!name || !name.trim()) return;
  $('btnNewCourse').disabled = true;
  try {
    const created = await api('/courses', {
      method: 'POST',
      body: JSON.stringify({ name: name.trim() }),
    });
    await loadCourses(created.id);
    state.lastLessonId = null;
    state.selectedNodeId = null;
    clearQuestionAndGap();
    setStatus(indexStatus, `Curso creado: ${created.name}`, 'success');
    await refreshLessons();
    await refreshGraph();
  } catch (e) {
    setStatus(indexStatus, `Error al crear curso: ${e.message}`, 'error');
  } finally {
    $('btnNewCourse').disabled = false;
  }
}

async function handleEditCourse() {
  const course = getActiveCourse();
  if (!course) return;
  const input = window.prompt('Nuevo nombre del curso:', course.name || '');
  if (input === null) return;
  const name = String(input).trim();
  if (!name) {
    setStatus(indexStatus, 'El nombre del curso no puede estar vacío.', 'error');
    return;
  }
  $('btnEditCourse').disabled = true;
  try {
    const updated = await api(`/courses/${course.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    });
    await loadCourses(course.id); // mantiene el curso activo aunque cambie su nombre
    updateCourseLabel();
    setStatus(indexStatus, `Curso renombrado a "${updated.name}".`, 'success');
    await refreshGraph();
  } catch (e) {
    setStatus(indexStatus, `Error al renombrar curso: ${e.message}`, 'error');
  } finally {
    $('btnEditCourse').disabled = false;
  }
}

async function handleRebuildEdges() {
  const course = getActiveCourse();
  if (!course) return;
  const btn = $('btnRebuildEdges');
  btn.disabled = true;
  setStatus(indexStatus, `Recalculando relaciones de "${course.name}"...`, '');
  try {
    const result = await api(`/courses/${course.id}/edges/rebuild`, { method: 'POST' });
    await refreshGraph();
    setStatus(
      indexStatus,
      `Relaciones recalculadas: ${result.edges_created ?? 0} conexiones ` +
      `(${result.candidates ?? 0} candidatos · modo ${result.mode || '—'}).`,
      'success'
    );
  } catch (e) {
    setStatus(indexStatus, e.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function handleDeleteCourse() {
  const course = getActiveCourse();
  if (!course) return;
  const ok = window.confirm(`¿Eliminar el curso "${course.name}" y todo su contenido (lecciones, conceptos, grafo)? Esta acción no se puede deshacer.`);
  if (!ok) return;
  $('btnDeleteCourse').disabled = true;
  try {
    await api(`/courses/${course.id}`, { method: 'DELETE' });
    // limpiar estado local
    state.lastLessonId = null;
    state.selectedNodeId = null;
    state.lastQuestionConceptId = null;
    state.skippedConceptIds = [];
    clearQuestionAndGap();

    // recargar lista y seleccionar otro curso
    await loadCourses();
    if (!state.courses.find(c => c.id === state.activeCourseId)) {
      state.activeCourseId = state.courses[0]?.id || DEFAULT_COURSE_ID;
      await storageSet({ activeCourseId: state.activeCourseId });
      renderCourseSelect();
    }
    updateCourseLabel();
    await refreshLessons();
    await refreshGraph();
    setStatus(indexStatus, `Curso eliminado: ${course.name}`, 'success');
  } catch (e) {
    setStatus(indexStatus, `Error al eliminar curso: ${e.message}`, 'error');
  } finally {
    $('btnDeleteCourse').disabled = false;
  }
}

// ---------- Graph / lessons ----------
async function refreshLessons() {
  try {
    const data = await api(`/courses/${state.activeCourseId}/lessons`);
    state.lessons = data.lessons || [];
    return state.lessons;
  } catch (e) {
    console.warn('No se pudieron cargar lecciones', e);
    state.lessons = [];
    return [];
  }
}

// Aviso de conexión que hay que retirar cuando el grafo vuelva a cargar (sin pisar otros mensajes).
const idleStatus = indexStatus.textContent;
let connectionNotice = null;

async function refreshGraph() {
  try {
    const data = await api(`/courses/${state.activeCourseId}/graph`);
    // Protección: solo pintar si la respuesta corresponde al curso activo
    if (data.course_id && data.course_id !== state.activeCourseId) return true;
    state.graph = data;
    renderGraph();
    setConnection(true);
    if (connectionNotice && indexStatus.textContent === connectionNotice) setStatus(indexStatus, idleStatus, 'muted');
    connectionNotice = null;
    await refreshLessons();
    return true;
  } catch (e) {
    setConnection(false);
    const needsToken = e.status === 401 && !(await storageGet('aulatrace_token'));
    connectionNotice = needsToken ? 'Pega tu token para conectar' : `Error conectando al backend: ${e.message}`;
    miniGraph.innerHTML = `<div class="muted small">${escapeHtml(needsToken ? connectionNotice : `No se pudo cargar el grafo: ${e.message}`)}</div>`;
    setStatus(indexStatus, connectionNotice, needsToken ? 'muted' : 'error');
    return false;
  }
}

function renderGraph() {
  const nodes = state.graph.nodes || [];
  const edgeCount = (state.graph.edges || []).length;
  graphMeta.textContent = `${nodes.length} concepto${nodes.length === 1 ? '' : 's'} · ${edgeCount} conexione${edgeCount === 1 ? '' : 's'}`;
  if (nodes.length === 0) {
    miniGraph.innerHTML = '<div class="muted small">Sin conceptos aún. Indexa una clase para comenzar.</div>';
    return;
  }

  window.AulaTraceGraph.render(miniGraph, state.graph, {
    compact: true,
    selectedId: state.selectedNodeId,
    onSelectNode: (node, incomingEdges) => {
      state.selectedNodeId = node.id;
      renderGraph();
      const prereqs = incomingEdges
        .map((e) => (state.graph.nodes || []).find((n) => n.id === e.prerequisite_id))
        .filter(Boolean)
        .map((n) => n.name);
      const prereqText = prereqs.length ? `Prereqs: ${prereqs.join(', ')}` : 'Sin prerrequisitos';
      setStatus(indexStatus, `Nodo: ${node.name} (${node.status || 'unknown'}, ${Math.round((Number(node.mastery_score) || 0) * 100)}%) · Clase ${node.lesson_order} ${fmtTime(node.timestamp_sec)}. ${prereqText}`, '');
    },
  });
}

async function loadHealth() {
  try {
    const h = await api('/health');
    modePill.textContent = `modo: ${h.mode || '—'}`;
    setConnection(true);
  } catch (e) {
    modePill.textContent = 'modo: sin conexión';
    setConnection(false);
  }
}

async function ingestTranscriptPayload({ title, videoUrl, transcript, platform, sourceLabel = 'subtítulos', snapshotDataUrl = null }) {
  const safeTranscript = Array.isArray(transcript) ? transcript : [];
  if (!safeTranscript.length) throw new Error('No se detectaron bloques de subtítulos.');
  setStatus($('importStatus'), `Enviando ${safeTranscript.length} bloques (${sourceLabel})...`, '');
  const data = await ingestPayloadToActiveCourse({
    title: title || 'Clase importada',
    video_url: (videoUrl || `local://subtitle/${Date.now()}`).split('&t=')[0],
    platform: platform || 'vtt_srt',
    transcript: safeTranscript,
    ...(snapshotDataUrl ? { snapshot_data_url: snapshotDataUrl } : {}),
  }, sourceLabel);
  setStatus($('importStatus'), `Importado (${sourceLabel}) · conceptos: ${data.concepts_created} · aristas: ${data.edges_created ?? 0} · chunks: ${data.chunks_count ?? safeTranscript.length} · modo: ${data.mode || '—'}`, 'success');
  return data;
}

async function handleDetectTracks() {
  const btn = $('btnDetectTracks');
  btn.disabled = true;
  setStatus($('importStatus'), 'Buscando subtítulos en la pestaña activa...', '');
  try {
    const tab = await getActiveTab();
    if (!tab?.id) throw new Error('No se encontró pestaña activa.');

    let resp = null;
    try {
      resp = await chrome.tabs.sendMessage(tab.id, { type: 'EXTRACT_HTML5_TRACK' });
    } catch (_e) {
      // Inyectar content.js si no está cargado (páginas no-YouTube o sin content script)
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      resp = await chrome.tabs.sendMessage(tab.id, { type: 'EXTRACT_HTML5_TRACK' });
    }

    if (!resp || !resp.ok) {
      throw new Error(resp?.reason || 'No se pudieron detectar subtítulos en esta pestaña.');
    }

    const transcript = Array.isArray(resp.transcript) ? resp.transcript : [];
    setStatus($('importStatus'), `Detectados ${transcript.length} bloques (${resp.source || 'html5'}). Indexando...`, '');
    await ingestTranscriptPayload({
      title: resp.title || tab.title || 'Clase HTML5',
      videoUrl: resp.url || tab.url || '',
      transcript,
      platform: resp.platform || 'html5',
      sourceLabel: `HTML5/${resp.source || 'track'}`,
    });
  } catch (e) {
    setStatus($('importStatus'), `Error: ${e.message}`, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function handleSubtitleFileChange(event) {
  const input = event.target;
  const file = input.files && input.files[0];
  if (!file) return;
  const btn = $('btnDetectTracks');
  btn.disabled = true;
  setStatus($('importStatus'), `Leyendo archivo ${file.name}...`, '');
  try {
    const text = await file.text();
    const parser = window.AulaTraceTranscript;
    if (!parser?.parseSubtitleFile) throw new Error('Parser de subtítulos no disponible.');
    const transcript = parser.parseSubtitleFile(text);
    if (!transcript.length) {
      throw new Error('No se detectaron bloques válidos en el archivo .vtt/.srt.');
    }

    // URL válida: usar pestaña activa si existe; si no, local://<nombre-archivo>
    let videoUrl = `local://${encodeURIComponent(file.name)}`;
    let pageTitle = '';
    try {
      const tab = await getActiveTab();
      if (tab?.url) videoUrl = tab.url.split('#')[0];
      pageTitle = (tab?.title || '').replace(' - YouTube', '').trim();
    } catch (_) {}

    const title = ($('manualTitle').value || '').trim() || pageTitle || file.name.replace(/\.(vtt|srt)$/i, '');
    setStatus($('importStatus'), `Detectados ${transcript.length} bloques en ${file.name}. Indexando...`, '');

    await ingestTranscriptPayload({
      title,
      videoUrl,
      transcript,
      platform: 'vtt_srt',
      sourceLabel: file.name,
    });
  } catch (e) {
    setStatus($('importStatus'), `Error al importar archivo: ${e.message}`, 'error');
  } finally {
    btn.disabled = false;
    // permitir re-seleccionar el mismo archivo
    input.value = '';
  }
}

async function ingestPayloadToActiveCourse(payload, sourceLabel = 'pestaña') {
  const data = await api(`/courses/${state.activeCourseId}/ingest`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });

  state.lastLessonId = data.lesson_id;
  state.lastQuestionConceptId = null;
  state.skippedConceptIds = [];
  const realOrder = data.lesson_order ?? '—';
  await refreshLessons();
  await refreshGraph();
  lessonLabel.textContent = `lección ${realOrder}`;
  clearQuestionAndGap({ keepLessonLabel: true });

  const warn = data.warning ? `\n⚠️ ${data.warning}` : '';
  const anchorNote = ` · re-ancladas: ${data.anchor_reanchored ?? 0}` +
    (data.anchor_dropped ? ` · descartadas: ${data.anchor_dropped}` : '') +
    (data.anchor_warnings?.length ? ` · sin desarrollo: ${data.anchor_warnings.length}` : '');
  const msg = `Indexado (${sourceLabel}). lesson_id=${data.lesson_id}\norden real: ${realOrder} · conceptos: ${data.concepts_created} · aristas: ${data.edges_created ?? 0}${anchorNote} · chunks: ${data.chunks_count ?? '—'} · modo: ${data.mode || '—'}${warn}`;
  setStatus(indexStatus, msg, data.warning ? 'error' : 'success');
  await loadCourses(state.activeCourseId); // refresca contadores
  $('btnAsk').disabled = false;
  return data;
}

// ---------- Actions ----------
async function handleIndex() {
  $('btnIndex').disabled = true;
  setStatus(indexStatus, 'Detectando video/subtítulos en la pestaña activa...', '');
  try {
    const info = await getPageVideoInfoFromActiveTab();
    if (!info.url || /^chrome:|^chrome-extension:|^edge:|^about:/.test(info.url)) {
      setStatus(indexStatus, 'Abre una pestaña con una clase en video (YouTube, Drive, Zoom, Canvas, Vimeo, etc.) para indexar.', 'error');
      return;
    }

    // Captura opcional (no bloquea). Si el usuario ya capturó manualmente, la reutilizamos.
    let snapshotDataUrl = state.pendingSnapshotDataUrl || null;
    if (!snapshotDataUrl) {
      const snap = await captureVisibleTabSnapshot();
      if (snap.ok) snapshotDataUrl = snap.dataUrl;
    }

    const title = info.title || 'Clase web';
    const platform = info.platform || 'web_video';

    // YouTube: flujo existente (backend extrae transcript) salvo que ya tengamos transcript.
    if (platform === 'youtube' && (!Array.isArray(info.transcript) || info.transcript.length === 0)) {
      if (!String(info.url).includes('youtube.com/watch') && !String(info.url).includes('youtu.be/')) {
        setStatus(indexStatus, 'Abre un video de YouTube (youtube.com/watch) para indexar por URL.', 'error');
        return;
      }
      setStatus(indexStatus, `Indexando YouTube: ${title}...`, '');
      await ingestPayloadToActiveCourse({
        title,
        video_url: info.url.split('&t=')[0],
        platform: 'youtube',
        ...(snapshotDataUrl ? { snapshot_data_url: snapshotDataUrl } : {}),
      }, 'YouTube');
      if (snapshotDataUrl && state.pendingSnapshotDataUrl === snapshotDataUrl) {
        state.pendingSnapshotDataUrl = null;
        state.pendingSnapshotMeta = null;
        setStatus(captureStatus, 'Captura usada en la indexación.', '');
      }
      return;
    }

    // Plataformas web: requiere transcript detectado
    if (Array.isArray(info.transcript) && info.transcript.length > 0) {
      setStatus(indexStatus, `Indexando ${platform}: ${title} (${info.transcript.length} cues)...`, '');
      await ingestPayloadToActiveCourse({
        title,
        video_url: info.url,
        platform,
        transcript: info.transcript,
        ...(snapshotDataUrl ? { snapshot_data_url: snapshotDataUrl } : {}),
      }, platform);
      if (snapshotDataUrl && state.pendingSnapshotDataUrl === snapshotDataUrl) {
        state.pendingSnapshotDataUrl = null;
        state.pendingSnapshotMeta = null;
        setStatus(captureStatus, 'Captura usada en la indexación.', '');
      }
      return;
    }

    // Sin subtítulos
    const reason = info.reason === 'no_subtitles_found'
      ? 'No detecté subtítulos/transcripción en esta página. Activa CC/subtítulos en el reproductor o sube un archivo .vtt/.srt (mismo video).'
      : (info.error || info.detail || 'No se pudo extraer transcripción de esta pestaña. Activa CC o sube un .vtt/.srt.');
    setStatus(indexStatus, reason, 'error');
  } catch (e) {
    setStatus(indexStatus, `Error al indexar: ${e.message}`, 'error');
    setConnection(false);
  } finally {
    $('btnIndex').disabled = false;
  }
}

async function resolveCurrentLessonId() {
  if (state.lastLessonId) return state.lastLessonId;
  try {
    const info = await getVideoInfoFromActiveTab();
    const match = pickLessonForUrl(info.url);
    if (match) return match.id;
  } catch (_e) { /* ignore */ }
  if (state.lessons.length > 0) return state.lessons[0].id;
  await refreshLessons();
  if (state.lessons.length > 0) return state.lessons[0].id;
  return null;
}

async function handleCapturePizarra() {
  const btn = $('btnCapture');
  btn.disabled = true;
  setStatus(captureStatus, 'Capturando pestaña visible...', '');
  try {
    const snap = await captureVisibleTabSnapshot();
    if (!snap.ok) {
      setStatus(captureStatus, `No se pudo capturar: ${snap.error}`, 'error');
      return;
    }
    state.pendingSnapshotDataUrl = snap.dataUrl;
    state.pendingSnapshotMeta = { capturedAt: Date.now() };
    setStatus(captureStatus, 'Pizarra/diapositiva capturada. Se adjuntará en la próxima indexación.', 'success');
  } finally {
    btn.disabled = false;
  }
}

function rememberSkippedConcept(conceptId) {
  if (!conceptId) return;
  state.skippedConceptIds = Array.from(new Set([...(state.skippedConceptIds || []), conceptId]));
}

async function loadNextQuestion({ excludeCurrent = false, reason = '' } = {}) {
  $('btnAsk').disabled = true;
  const skipBtn = $('btnSkipQuestion');
  const skipBtn2 = $('btnSkipQuestionReeval');
  if (skipBtn) skipBtn.disabled = true;
  if (skipBtn2) skipBtn2.disabled = true;
  setStatus(evalResult, '', '');
  try {
    await refreshLessons();
    const lessonId = await resolveCurrentLessonId();
    if (!lessonId) {
      setStatus(evalResult, 'No encontré una lección en este curso. Primero indexa una clase.', 'error');
      return;
    }

    const exclude = new Set(state.skippedConceptIds || []);
    if (excludeCurrent && state.currentQuestion?.concept_id) exclude.add(state.currentQuestion.concept_id);
    if (state.lastQuestionConceptId) exclude.add(state.lastQuestionConceptId);
    const excludeList = Array.from(exclude).filter(Boolean);
    const qs = excludeList.length ? `?excludeConceptIds=${encodeURIComponent(excludeList.join(','))}` : '';
    const q = await api(`/lessons/${lessonId}/question${qs}`);

    // Seguridad: la pregunta debe pertenecer al flujo actual (lesson del curso activo)
    const belongs = state.lessons.some((l) => l.id === q.lesson_id);
    if (!belongs) {
      setStatus(evalResult, 'La lección obtenida no pertenece al curso activo. Refresca e inténtalo de nuevo.', 'error');
      return;
    }

    state.currentQuestion = q;
    state.lastLessonId = lessonId;
    state.lastQuestionConceptId = q.concept_id;
    // Permite que el concepto vuelva a aparecer más adelante, pero evita repetición inmediata
    // (lo mantenemos en skipped por esta sesión; si se recorre todo, backend igual rota por menor mastery)
    questionConcept.textContent = q.concept_name;
    questionText.textContent = q.question;
    answerInput.value = '';
    questionBox.classList.remove('hidden');
    gapCard.classList.add('hidden');
    state.currentGap = null;
    setStatus(reevalResult, '', '');
    setStatus(jumpStatus, '', '');
    setStatus(evalResult, reason || 'Responde con tus propias palabras.', '');
    lessonLabel.textContent = `lección ${lessonId.slice(0, 8)}…`;
  } catch (e) {
    setStatus(evalResult, `Error al obtener pregunta: ${e.message}`, 'error');
  } finally {
    $('btnAsk').disabled = false;
    if (skipBtn) skipBtn.disabled = false;
    if (skipBtn2) skipBtn2.disabled = false;
  }
}

async function handleAsk() {
  return loadNextQuestion({ excludeCurrent: false, reason: '' });
}

async function handleSubmitAnswer() {
  if (!state.currentQuestion) return;
  const answer = answerInput.value.trim();
  if (!answer) {
    setStatus(evalResult, 'Escribe una respuesta antes de enviar.', 'error');
    return;
  }
  $('btnSubmitAnswer').disabled = true;
  setStatus(evalResult, 'Evaluando...', '');
  try {
    const data = await api('/evaluate', {
      method: 'POST',
      body: JSON.stringify({
        concept_id: state.currentQuestion.concept_id,
        question: state.currentQuestion.question,
        student_answer: answer,
        probe_type: state.currentQuestion.probe_type || null,
      }),
    });

    if (data.is_correct) {
      setStatus(evalResult, `✅ ${data.feedback}`, 'success');
      gapCard.classList.add('hidden');
      state.currentGap = null;
      await refreshGraph();
      await loadCourses(state.activeCourseId);
      return;
    }

    // Incorrecto / necesita más evidencia
    const extra = data.next_action === 'probe_deeper' && data.followup_question
      ? ` Puedes seguir: responde la siguiente prueba.`
      : '';
    setStatus(evalResult, `❌ ${data.feedback}${extra}`, 'error');

    // Si el backend pide salto a prerrequisito, mostramos brecha (pero NO bloqueamos navegación)
    if (data.gap) {
      showGap(data.gap, data.followup_question);
      // Marcar como visto para no repetir inmediatamente el mismo concepto objetivo
      rememberSkippedConcept(state.currentQuestion.concept_id);
    } else {
      gapCard.classList.add('hidden');
      state.currentGap = null;
      // probe_deeper: actualizar pregunta en sitio (misma tarjeta) si viene followup
      if (data.next_action === 'probe_deeper' && data.followup_question) {
        state.currentQuestion = {
          ...state.currentQuestion,
          question: data.followup_question,
          probe_type: data.next_probe_type || state.currentQuestion.probe_type || null,
        };
        questionText.textContent = state.currentQuestion.question;
        answerInput.value = '';
        setStatus(evalResult, `❌ ${data.feedback} (siguiente intento)`, 'error');
      } else {
        // cap_reached u otro caso: permitir avanzar manualmente
        rememberSkippedConcept(state.currentQuestion.concept_id);
      }
    }

    await refreshGraph();
    await loadCourses(state.activeCourseId);
  } catch (e) {
    setStatus(evalResult, `Error al evaluar: ${e.message}`, 'error');
  } finally {
    $('btnSubmitAnswer').disabled = false;
  }
}

function showGap(gap, followup) {
  state.currentGap = gap;
  gapConceptName.textContent = gap.concept_name;
  gapQuote.textContent = gap.exact_quote || '(sin cita disponible)';
  gapOcr.textContent = gap.visual_ocr || '(sin visual/OCR disponible)';
  gapWhere.textContent = `${gap.lesson_title || 'Clase'} · ${gap.video_url}`;
  gapTime.textContent = fmtTime(gap.timestamp_sec);
  gapLessonOrder.textContent = gap.lesson_order ?? '-';
  followupQuestion.textContent = followup || `¿Cómo explicarías "${gap.concept_name}" con tus propias palabras?`;
  reevalInput.value = '';
  setStatus(reevalResult, '', '');
  setStatus(jumpStatus, '', '');
  gapCard.classList.remove('hidden');
}

async function handleJump() {
  if (!state.currentGap) return;
  const gap = state.currentGap;
  $('btnJump').disabled = true;
  setStatus(jumpStatus, 'Buscando pestaña de YouTube...', '');
  try {
    const targetUrl = gap.video_url;
    const targetTime = Number(gap.timestamp_sec || 0);
    const tabs = await chrome.tabs.query({});
    const normalize = (u) => {
      try { const x = new URL(u); const v = x.searchParams.get('v'); return v ? `youtube:v=${v}` : x.origin + x.pathname; } catch { return u; }
    };
    const targetKey = normalize(targetUrl);
    const existing = tabs.find((t) => t.url && normalize(t.url) === targetKey);

    if (existing) {
      await chrome.tabs.update(existing.id, { active: true });
      await chrome.windows.update(existing.windowId, { focused: true });
      try {
        await chrome.scripting.executeScript({ target: { tabId: existing.id }, files: ['content.js'] });
        const resp = await chrome.tabs.sendMessage(existing.id, { type: 'SEEK_TO', timestamp_sec: targetTime });
        if (resp && resp.ok) {
          setStatus(jumpStatus, `Listo: salté al minuto ${fmtTime(targetTime)} en la pestaña existente.`, 'success');
        } else {
          await chrome.tabs.update(existing.id, { url: `${targetUrl}${targetUrl.includes('?') ? '&' : '?'}t=${targetTime}s` });
          setStatus(jumpStatus, `Abrí el minuto ${fmtTime(targetTime)} en la pestaña (recarga con t=).`, 'success');
        }
      } catch (e) {
        await chrome.tabs.update(existing.id, { url: `${targetUrl}${targetUrl.includes('?') ? '&' : '?'}t=${targetTime}s` });
        setStatus(jumpStatus, `Abrí el minuto ${fmtTime(targetTime)} en la pestaña.`, 'success');
      }
    } else {
      const newUrl = `${targetUrl}${targetUrl.includes('?') ? '&' : '?'}t=${targetTime}s`;
      await chrome.tabs.create({ url: newUrl, active: true });
      setStatus(jumpStatus, `Abrí una nueva pestaña en ${fmtTime(targetTime)}.`, 'success');
    }
  } catch (e) {
    setStatus(jumpStatus, `Error al saltar al minuto: ${e.message}`, 'error');
  } finally {
    $('btnJump').disabled = false;
  }
}

async function handleReevaluate() {
  if (!state.currentGap) return;
  const answer = reevalInput.value.trim();
  if (!answer) {
    setStatus(reevalResult, 'Escribe una respuesta corta antes de reevaluar.', 'error');
    return;
  }
  $('btnReeval').disabled = true;
  setStatus(reevalResult, 'Re-evaluando...', '');
  try {
    const data = await api('/reevaluate', {
      method: 'POST',
      body: JSON.stringify({
        concept_id: state.currentGap.concept_id,
        question: followupQuestion.textContent,
        student_answer: answer,
      }),
    });

    if (data.passed) {
      setStatus(reevalResult, `✅ ${data.feedback} (status: ${data.status}, score: ${data.mastery_score})`, 'success');
      await refreshGraph();
      await loadCourses(state.activeCourseId);
      pulseNodeInGraph(state.currentGap.concept_id);
    } else {
      // NO bloquear: permitir reintentar o continuar
      setStatus(reevalResult, `❌ ${data.feedback} (status: ${data.status}, score: ${data.mastery_score}). Puedes reintentar o continuar con otro concepto.`, 'error');
      await refreshGraph();
      await loadCourses(state.activeCourseId);
    }
  } catch (e) {
    setStatus(reevalResult, `Error al reevaluar: ${e.message}`, 'error');
  } finally {
    $('btnReeval').disabled = false;
  }
}

async function handleContinueAfterGap() {
  if (state.currentGap?.concept_id) rememberSkippedConcept(state.currentGap.concept_id);
  if (state.currentQuestion?.concept_id) rememberSkippedConcept(state.currentQuestion.concept_id);
  gapCard.classList.add('hidden');
  state.currentGap = null;
  setStatus(jumpStatus, '', '');
  setStatus(reevalResult, '', '');
  await loadNextQuestion({ excludeCurrent: true, reason: 'Brecha guardada en rojo. Continuemos con otro concepto.' });
}

async function handleContinueAfterReeval() {
  if (state.currentGap?.concept_id) rememberSkippedConcept(state.currentGap.concept_id);
  if (state.currentQuestion?.concept_id) rememberSkippedConcept(state.currentQuestion.concept_id);
  gapCard.classList.add('hidden');
  state.currentGap = null;
  await loadNextQuestion({ excludeCurrent: true, reason: 'Seguimos con otro concepto (puedes repasar este después).' });
}

function handleRetryReeval() {
  reevalInput.focus();
  setStatus(reevalResult, 'Puedes reintentar la respuesta del prerrequisito.', '');
}

async function handleSkipQuestion() {
  if (state.currentQuestion?.concept_id) rememberSkippedConcept(state.currentQuestion.concept_id);
  await loadNextQuestion({ excludeCurrent: true, reason: 'Pregunta omitida. Cargando otra...' });
}

function pulseNodeInGraph(conceptId) {
  if (conceptId) state.selectedNodeId = conceptId;
  renderGraph();
}

// ---------- Audio capture (tabCapture + Whisper) ----------
function base64ToBlob(base64, mimeType = 'audio/webm') {
  const binary = atob(String(base64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

async function getTabAudioContext() {
  const tab = await getActiveTab();
  if (!tab?.id || !tab.url || /^chrome:|^chrome-extension:|^edge:|^about:/.test(tab.url)) {
    throw new Error('Abre una pestaña con la clase (Zoom, Teams, Canvas, video web) antes de grabar audio.');
  }

  let startOffsetSec = 0;
  try {
    const reply = await sendToTab(tab.id, { type: 'GET_VIDEO_INFO' });
    const currentTime = Number(reply?.currentTime);
    if (Number.isFinite(currentTime) && currentTime > 0) startOffsetSec = Math.floor(currentTime);
  } catch (_) {
    // Sin <video> o sin content script: offset 0
  }

  return {
    tabId: tab.id,
    url: tab.url,
    title: (tab.title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim(),
    startOffsetSec,
  };
}

function updateAudioButton() {
  const btn = $('btnRecordAudio');
  if (!btn) return;
  btn.textContent = state.audioRecording ? 'Detener e indexar audio' : 'Transcribir audio de esta pestaña';
  $('recordTimer').textContent = fmtTime(state.audioRecording ? (Date.now() - state.audioRecordStartMs) / 1000 : 0);
}

async function stopAudioTimer() {
  if (state.audioTimerId) {
    clearInterval(state.audioTimerId);
    state.audioTimerId = null;
  }
}

async function handleRecordAudio() {
  if (!state.audioRecording) {
    const btn = $('btnRecordAudio');
    btn.disabled = true;
    setStatus($('importStatus'), 'Preparando captura de audio de esta pestaña...', '');
    try {
      // Avisar antes de grabar, no después de una clase entera.
      if ((await api('/health')).mode === 'mock') {
        throw new Error('La transcripción de audio todavía no está disponible: el modelo local aún no está integrado.');
      }
      const ctx = await getTabAudioContext();
      const res = await chrome.runtime.sendMessage({
        type: 'START_TAB_AUDIO_CAPTURE',
        tabId: ctx.tabId,
        url: ctx.url,
        title: ctx.title,
        startOffsetSec: ctx.startOffsetSec,
      });
      if (!res?.ok) throw new Error(res?.error || 'No se pudo iniciar la captura de audio.');
      const session = res.session || ctx;

      state.audioRecording = true;
      state.audioRecordStartMs = session.startedAt || Date.now();
      state.audioStartOffsetSec = Number(session.startOffsetSec ?? ctx.startOffsetSec) || 0;
      state.audioTabContext = {
        tabId: session.tabId ?? ctx.tabId,
        url: session.url ?? ctx.url,
        title: session.title ?? ctx.title,
        startOffsetSec: state.audioStartOffsetSec,
      };
      updateAudioButton();
      state.audioTimerId = setInterval(updateAudioButton, 1000);
      const offsetNote = ctx.startOffsetSec > 0
        ? ` (offset inicial ${fmtTime(ctx.startOffsetSec)})`
        : '';
      setStatus($('importStatus'), `Grabando audio de esta pestaña${offsetNote}. La clase seguirá sonando.`, 'success');
    } catch (e) {
      state.audioRecording = false;
      updateAudioButton();
      setStatus($('importStatus'), `Error al iniciar grabación: ${e.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
    return;
  }

  const btn = $('btnRecordAudio');
  btn.disabled = true;
  setStatus($('importStatus'), 'Deteniendo grabación y transcribiendo con Whisper...', '');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'STOP_TAB_AUDIO_CAPTURE' });
    await stopAudioTimer();
    state.audioRecording = false;
    updateAudioButton();

    if (!res?.ok || !res.base64) {
      throw new Error(res?.error || 'No se obtuvo audio de la grabación.');
    }

    const blob = base64ToBlob(res.base64, res.mimeType || 'audio/webm');
    if (blob.size === 0) throw new Error('El audio grabado está vacío.');

    const ctx = res.session || state.audioTabContext || await getTabAudioContext().catch(() => ({
      url: '', title: '', startOffsetSec: state.audioStartOffsetSec || 0,
    }));
    const offsetSec = Number(ctx.startOffsetSec ?? state.audioStartOffsetSec) || 0;
    const title = ($('manualTitle').value || '').trim() || ctx.title || 'Clase (audio)';
    const videoUrl = ctx.url || `local://audio/${Date.now()}`;
    const platform = (videoUrl.includes('youtube.com/watch') || videoUrl.includes('youtu.be/'))
      ? 'youtube'
      : 'tab_audio';

    const form = new FormData();
    const ext = String(res.mimeType || '').includes('ogg') ? 'ogg' : 'webm';
    form.append('audio', blob, `aulatrace-${Date.now()}.${ext}`);
    form.append('video_url', videoUrl.split('&t=')[0]);
    form.append('title', title);
    form.append('platform', platform);
    form.append('start_offset_sec', String(offsetSec));

    const data = await fetch(`${API_BASE}/courses/${state.activeCourseId}/ingest-audio`, {
      method: 'POST',
      headers: await authHeaders(),
      body: form,
    }).then(async (r) => {
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error([body.error || `HTTP ${r.status}`, body.detail].filter(Boolean).join(': '));
      return body;
    });

    state.lastLessonId = data.lesson_id;
    state.lastQuestionConceptId = null;
    state.skippedConceptIds = [];
    await refreshLessons();
    await refreshGraph();
    lessonLabel.textContent = `lección ${data.lesson_order ?? '—'}`;
    clearQuestionAndGap({ keepLessonLabel: true });
    await loadCourses(state.activeCourseId);
    $('btnAsk').disabled = false;

    const warn = data.warning ? `\n⚠️ ${data.warning}` : '';
    setStatus(
      $('importStatus'),
      `Audio transcrito (${data.segments_count ?? 0} segmentos, ${res.durationSec ?? '—'}s, ${data.mode || 'whisper'}) · conceptos: ${data.concepts_created} · aristas: ${data.edges_created ?? 0}${warn}`,
      data.warning ? 'error' : 'success'
    );
    const anchorNote = ` · re-ancladas: ${data.anchor_reanchored ?? 0}` +
      (data.anchor_dropped ? ` · descartadas: ${data.anchor_dropped}` : '');
    setStatus(
      indexStatus,
      `Indexado (audio · Whisper). lesson_id=${data.lesson_id}\norden real: ${data.lesson_order ?? '—'} · conceptos: ${data.concepts_created} · aristas: ${data.edges_created ?? 0}${anchorNote} · mode: ${data.mode || 'whisper'}${warn}`,
      data.warning ? 'error' : 'success'
    );
  } catch (e) {
    await stopAudioTimer();
    state.audioRecording = false;
    updateAudioButton();
    setStatus($('importStatus'), `Error al transcribir audio: ${e.message}`, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function handleSaveToken() {
  const token = $('apiToken').value.trim();
  if (!token) return;
  await storageSet({ aulatrace_token: token });
  $('apiToken').value = '';
  try {
    await loadCourses(state.activeCourseId);
    if (!(await refreshGraph())) throw new Error('el token se guardó, pero el grafo no cargó.');
    setStatus($('tokenStatus'), 'Token guardado y aceptado.', 'success');
    $('tokenCard').open = false;
  } catch (e) {
    await refreshGraph(); // el aviso del curso debe reflejar el fallo actual, no el de antes
    setStatus($('tokenStatus'), `Error: ${e.message}`, 'error');
  }
}

// ---------- Wire up ----------
$('btnSaveToken').addEventListener('click', handleSaveToken);
$('btnIndex').addEventListener('click', handleIndex);
$('btnRefresh').addEventListener('click', async () => { await loadHealth(); await loadCourses(state.activeCourseId); await refreshGraph(); });
$('btnOpenMap').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL(`graph.html?courseId=${encodeURIComponent(state.activeCourseId)}`) });
});
$('btnEditCourse').addEventListener('click', handleEditCourse);
$('btnNewCourse').addEventListener('click', handleNewCourse);
$('btnRebuildEdges').addEventListener('click', handleRebuildEdges);
$('btnDeleteCourse').addEventListener('click', handleDeleteCourse);
courseSelect.addEventListener('change', handleCourseChange);
$('btnAsk').addEventListener('click', handleAsk);
$('btnSubmitAnswer').addEventListener('click', handleSubmitAnswer);
$('btnJump').addEventListener('click', handleJump);
$('btnReeval').addEventListener('click', handleReevaluate);
$('btnSkipQuestion').addEventListener('click', handleSkipQuestion);
$('btnSkipQuestionReeval').addEventListener('click', handleSkipQuestion);
$('btnContinueAfterGap').addEventListener('click', handleContinueAfterGap);
$('btnContinueAfterReeval').addEventListener('click', handleContinueAfterReeval);
$('btnRetryReeval').addEventListener('click', handleRetryReeval);
$('btnDetectTracks').addEventListener('click', handleDetectTracks);
$('btnRecordAudio').addEventListener('click', handleRecordAudio);
$('subtitleFile').addEventListener('change', handleSubtitleFileChange);

// Init
(async function init() {
  // Si la grabación sigue activa tras reabrir el side panel, restaurar el botón de detención.
  try {
    const audioStatus = await chrome.runtime.sendMessage({ type: 'GET_TAB_AUDIO_STATUS' });
    if (audioStatus?.recording) {
      const session = audioStatus.session || {};
      state.audioRecording = true;
      state.audioRecordStartMs = Date.now() - Number(audioStatus.elapsedMs || 0);
      state.audioStartOffsetSec = Number(session.startOffsetSec) || 0;
      state.audioTabContext = {
        tabId: session.tabId,
        url: session.url,
        title: session.title,
        startOffsetSec: state.audioStartOffsetSec,
      };
      state.audioTimerId = setInterval(updateAudioButton, 1000);
      updateAudioButton();
      setStatus($('importStatus'), 'Hay una grabación de audio activa. Pulsa "Detener e indexar audio" para transcribirla.', 'success');
    }
  } catch (_) {}

  $('tokenCard').open = !(await storageGet('aulatrace_token'));
  await loadHealth();
  try {
    await loadCourses();
  } catch (e) {
    // fallback local si backend no responde aún
    state.courses = [{ id: DEFAULT_COURSE_ID, name: DEFAULT_COURSE_NAME }];
    state.activeCourseId = DEFAULT_COURSE_ID;
    renderCourseSelect();
    updateCourseLabel();
  }
  await refreshGraph();
})();
