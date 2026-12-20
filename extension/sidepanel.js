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
};

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const modePill = $('modePill');
const courseLabel = $('courseLabel');
const courseSelect = $('course-select');
const indexStatus = $('indexStatus');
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
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function getVideoInfoFromActiveTab() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) throw new Error('No se encontró la pestaña activa.');
  if (!tab.url || !tab.url.includes('youtube.com/watch')) {
    return { url: tab.url || '', title: tab.title || '', isYouTube: false, tabId: tab.id };
  }
  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'GET_VIDEO_INFO' });
    if (response && response.ok) return { ...response, isYouTube: true, tabId: tab.id };
  } catch (_e) {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      const response2 = await chrome.tabs.sendMessage(tab.id, { type: 'GET_VIDEO_INFO' });
      if (response2 && response2.ok) return { ...response2, isYouTube: true, tabId: tab.id };
    } catch (e2) {
      return { url: tab.url, title: (tab.title || '').replace(' - YouTube', ''), isYouTube: true, tabId: tab.id };
    }
  }
  return { url: tab.url, title: (tab.title || '').replace(' - YouTube', ''), isYouTube: true, tabId: tab.id };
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

async function refreshGraph() {
  try {
    const data = await api(`/courses/${state.activeCourseId}/graph`);
    // Protección: solo pintar si la respuesta corresponde al curso activo
    if (data.course_id && data.course_id !== state.activeCourseId) return;
    state.graph = data;
    renderGraph();
    setConnection(true);
    await refreshLessons();
  } catch (e) {
    setConnection(false);
    miniGraph.innerHTML = `<div class="muted small">No se pudo cargar el grafo: ${escapeHtml(e.message)}</div>`;
    setStatus(indexStatus, `Error conectando al backend: ${e.message}`, 'error');
  }
}

function renderGraph() {
  const nodes = state.graph.nodes || [];
  graphMeta.textContent = `${nodes.length} concepto${nodes.length === 1 ? '' : 's'}`;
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

// ---------- Actions ----------
async function handleIndex() {
  $('btnIndex').disabled = true;
  setStatus(indexStatus, 'Leyendo pestaña actual...', '');
  try {
    const info = await getVideoInfoFromActiveTab();
    if (!info.isYouTube) {
      setStatus(indexStatus, 'Abre una clase en YouTube (youtube.com/watch) para indexarla.', 'error');
      return;
    }
    // IMPORTANTE: NO inferir lesson_order desde el título (ej. "1914" rompería el orden).
    // El backend calcula el orden real en PostgreSQL por course_id.
    setStatus(indexStatus, `Indexando "${info.title}" en "${state.activeCourseName}"...`, '');

    const data = await api(`/courses/${state.activeCourseId}/ingest`, {
      method: 'POST',
      body: JSON.stringify({
        title: info.title || 'Clase sin título',
        video_url: info.url.split('&t=')[0],
        // lesson_order omitido intencionalmente: lo calcula el backend (MAX+1 por curso)
      }),
    });

    state.lastLessonId = data.lesson_id;
    const realOrder = data.lesson_order ?? '?';
    lessonLabel.textContent = `lección #${realOrder}`;
    const warn = data.warning ? `\n⚠️ ${data.warning}` : '';
    setStatus(indexStatus, `Clase indexada. lesson_id=${data.lesson_id}\norden real: ${realOrder} · conceptos: ${data.concepts_created} · aristas: ${data.edges_created} · modo: ${data.mode || '—'}${warn}`, data.warning ? 'error' : 'success');
    await loadCourses(state.activeCourseId); // refresca contadores
    await refreshGraph();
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

// ---------- Wire up ----------
$('btnIndex').addEventListener('click', handleIndex);
$('btnRefresh').addEventListener('click', async () => { await loadHealth(); await loadCourses(state.activeCourseId); await refreshGraph(); });
$('btnOpenMap').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL(`graph.html?courseId=${encodeURIComponent(state.activeCourseId)}`) });
});
$('btnNewCourse').addEventListener('click', handleNewCourse);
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

// Init
(async function init() {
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
