// AulaTrace Side Panel (MV3) - sin build
const API_BASE = 'http://localhost:3003';
const COURSE_ID = '11111111-1111-1111-1111-111111111111';
const COURSE_NAME = 'Cálculo I - Demo';

const state = {
  lessons: [],
  graph: { nodes: [], edges: [] },
  currentQuestion: null, // { lesson_id, concept_id, concept_name, prerequisite_id, prerequisite_name, question }
  currentGap: null,      // { concept_id, concept_name, lesson_title, lesson_order, video_url, timestamp_sec, exact_quote, visual_ocr }
  lastLessonId: null,
};

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const modePill = $('modePill');
const courseLabel = $('courseLabel');
const indexStatus = $('indexStatus');
const graphList = $('graphList');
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
courseLabel.textContent = COURSE_NAME;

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

function statusDotClass(status) {
  if (status === 'mastered') return 'dot-green';
  if (status === 'weak') return 'dot-red';
  return 'dot-gray';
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
    // devolvemos lo que haya para mostrar un error claro
    return { url: tab.url || '', title: tab.title || '', isYouTube: false, tabId: tab.id };
  }

  // Intentar messaging al content script; si falla, inyectarlo
  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'GET_VIDEO_INFO' });
    if (response && response.ok) return { ...response, isYouTube: true, tabId: tab.id };
  } catch (_e) {
    // fallback: inyectar content script y reintentar
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      const response2 = await chrome.tabs.sendMessage(tab.id, { type: 'GET_VIDEO_INFO' });
      if (response2 && response2.ok) return { ...response2, isYouTube: true, tabId: tab.id };
    } catch (e2) {
      // último fallback: usar URL del tab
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
      // Para youtube, comparamos video id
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

async function refreshLessons() {
  try {
    const data = await api(`/courses/${COURSE_ID}/lessons`);
    state.lessons = data.lessons || [];
    return state.lessons;
  } catch (e) {
    // no bloquear UI
    console.warn('No se pudieron cargar lecciones', e);
    return [];
  }
}

async function refreshGraph() {
  try {
    const data = await api(`/courses/${COURSE_ID}/graph`);
    state.graph = data;
    renderGraph();
    setConnection(true);
    // también refrescar lecciones para mapeo URL -> lesson
    await refreshLessons();
  } catch (e) {
    setConnection(false);
    graphList.innerHTML = `<div class="muted small">No se pudo cargar el grafo: ${escapeHtml(e.message)}</div>`;
    setStatus(indexStatus, `Error conectando al backend: ${e.message}`, 'error');
  }
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function renderGraph() {
  const nodes = state.graph.nodes || [];
  graphMeta.textContent = `${nodes.length} concepto${nodes.length === 1 ? '' : 's'}`;
  if (nodes.length === 0) {
    graphList.innerHTML = '<div class="muted small">Sin conceptos aún. Indexa una clase para comenzar.</div>';
    return;
  }
  graphList.innerHTML = nodes.map((n) => {
    const dot = statusDotClass(n.status);
    const score = Number(n.mastery_score ?? 0).toFixed(2);
    const time = fmtTime(n.timestamp_sec);
    return `
      <div class="graph-item" title="${escapeHtml(n.exact_quote || '')}">
        <span class="dot ${dot}"></span>
        <div>
          <div class="name">${escapeHtml(n.name)}</div>
          <div class="meta">Clase ${n.lesson_order} · ${time} · ${escapeHtml(n.status)} · score ${score}</div>
        </div>
      </div>
    `;
  }).join('');
}

function setConnection(ok) {
  connectionStatus.textContent = ok ? '● conectado' : '● sin conexión';
  connectionStatus.className = ok ? 'ok small' : 'bad small';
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
    const lessonOrder = inferLessonOrder(info.url, info.title);
    setStatus(indexStatus, `Indexando "${info.title}" (orden ${lessonOrder})...`, '');

    const data = await api(`/courses/${COURSE_ID}/ingest`, {
      method: 'POST',
      body: JSON.stringify({
        title: info.title || `Clase ${lessonOrder}`,
        video_url: info.url.split('&t=')[0],
        lesson_order: lessonOrder,
      }),
    });

    state.lastLessonId = data.lesson_id;
    lessonLabel.textContent = `lección #${lessonOrder}`;
    setStatus(indexStatus, `Clase indexada correctamente. lesson_id=${data.lesson_id}\nconceptos creados: ${data.concepts_created} · aristas: ${data.edges_created} · modo: ${data.mode}`, 'success');
    await refreshGraph();
  } catch (e) {
    setStatus(indexStatus, `Error al indexar: ${e.message}`, 'error');
    setConnection(false);
  } finally {
    $('btnIndex').disabled = false;
  }
}

function inferLessonOrder(url, title = '') {
  // Si la URL coincide con una lección conocida, usa su orden
  const known = pickLessonForUrl(url);
  if (known) return known.lesson_order;
  // Heurística por título
  const m = title.match(/clase\s*(\d+)/i) || title.match(/lesson\s*(\d+)/i) || title.match(/(\d+)/);
  if (m) return Math.max(1, parseInt(m[1], 10));
  // fallback: siguiente orden
  const maxOrder = state.lessons.reduce((acc, l) => Math.max(acc, l.lesson_order || 0), 0);
  return maxOrder + 1 || 1;
}

async function resolveCurrentLessonId() {
  if (state.lastLessonId) return state.lastLessonId;
  // Intentar por URL activa
  try {
    const info = await getVideoInfoFromActiveTab();
    const match = pickLessonForUrl(info.url);
    if (match) return match.id;
  } catch (_e) { /* ignore */ }
  // Fallback: primera lección del curso
  if (state.lessons.length > 0) return state.lessons[0].id;
  await refreshLessons();
  if (state.lessons.length > 0) return state.lessons[0].id;
  return null;
}

async function handleAsk() {
  $('btnAsk').disabled = true;
  setStatus(evalResult, '', '');
  try {
    await refreshLessons();
    const lessonId = await resolveCurrentLessonId();
    if (!lessonId) {
      setStatus(evalResult, 'No encontré una lección. Primero indexa la clase actual.', 'error');
      return;
    }
    const q = await api(`/lessons/${lessonId}/question`);
    state.currentQuestion = q;
    state.lastLessonId = lessonId;
    questionConcept.textContent = q.concept_name;
    questionText.textContent = q.question;
    answerInput.value = '';
    questionBox.classList.remove('hidden');
    setStatus(evalResult, 'Responde con tus propias palabras.', '');
    lessonLabel.textContent = `lección ${lessonId.slice(0, 8)}…`;
  } catch (e) {
    setStatus(evalResult, `Error al obtener pregunta: ${e.message}`, 'error');
  } finally {
    $('btnAsk').disabled = false;
  }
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
      }),
    });

    if (data.is_correct) {
      setStatus(evalResult, `✅ ${data.feedback}`, 'success');
      gapCard.classList.add('hidden');
      state.currentGap = null;
      await refreshGraph();
    } else {
      setStatus(evalResult, `❌ ${data.feedback}`, 'error');
      if (data.gap) {
        showGap(data.gap, data.followup_question);
      } else {
        gapCard.classList.add('hidden');
        state.currentGap = null;
      }
      await refreshGraph();
    }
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
      // Intentar hacer seek via content script
      try {
        await chrome.scripting.executeScript({ target: { tabId: existing.id }, files: ['content.js'] });
        const resp = await chrome.tabs.sendMessage(existing.id, { type: 'SEEK_TO', timestamp_sec: targetTime });
        if (resp && resp.ok) {
          setStatus(jumpStatus, `Listo: salté al minuto ${fmtTime(targetTime)} en la pestaña existente.`, 'success');
        } else {
          // fallback: recargar con t=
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
      // Resaltar visualmente: el grafo ya se recarga y mostrará el nodo en verde
      pulseNodeInGraph(state.currentGap.concept_id);
    } else {
      setStatus(reevalResult, `❌ ${data.feedback} (status: ${data.status}, score: ${data.mastery_score})`, 'error');
      await refreshGraph();
    }
  } catch (e) {
    setStatus(reevalResult, `Error al reevaluar: ${e.message}`, 'error');
  } finally {
    $('btnReeval').disabled = false;
  }
}

function pulseNodeInGraph(conceptId) {
  // Re-render ya hecho; hacemos un pequeño highlight buscando por nombre en el DOM
  const items = graphList.querySelectorAll('.graph-item');
  items.forEach((item) => {
    if (item.textContent && state.currentGap && item.textContent.includes(state.currentGap.concept_name)) {
      item.style.outline = '1px solid #3ddc97';
      item.style.background = '#16241d';
      setTimeout(() => { item.style.outline = ''; item.style.background = ''; }, 1800);
    }
  });
}

// ---------- Wire up ----------
$('btnIndex').addEventListener('click', handleIndex);
$('btnRefresh').addEventListener('click', async () => { await loadHealth(); await refreshGraph(); });
$('btnAsk').addEventListener('click', handleAsk);
$('btnSubmitAnswer').addEventListener('click', handleSubmitAnswer);
$('btnJump').addEventListener('click', handleJump);
$('btnReeval').addEventListener('click', handleReevaluate);

// Init
(async function init() {
  await loadHealth();
  await refreshGraph();
})();
