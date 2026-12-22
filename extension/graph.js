(() => {
  const API_BASE = localStorage.getItem('aulatrace_api_base') || 'http://localhost:3003';
  const DEFAULT_COURSE_ID = '11111111-1111-1111-1111-111111111111';
  const DEFAULT_COURSE_NAME = 'Cálculo I - Demo';

  const state = {
    courses: [],
    activeCourseId: DEFAULT_COURSE_ID,
    activeCourseName: DEFAULT_COURSE_NAME,
    graph: { nodes: [], edges: [] },
    selectedNodeId: null,
  };

  const $ = (id) => document.getElementById(id);
  const graphCanvas = $('graphCanvas');
  const graphMeta = $('graphMeta');
  const detailPanel = $('detailPanel');
  const detailStatus = $('detailStatus');
  const modePill = $('modePill');
  const connectionStatus = $('connectionStatus');
  const apiBaseLabel = $('apiBaseLabel');
  const courseTitle = $('courseTitle');
  const courseSelect = $('course-select');
  const actionStatus = $('actionStatus');

  apiBaseLabel.textContent = API_BASE;

  async function storageGet(key) {
    try { const r = await chrome.storage.local.get(key); return r[key]; } catch (_) { return undefined; }
  }
  async function storageSet(obj) {
    try { await chrome.storage.local.set(obj); } catch (_) {}
  }

  function setConnection(ok) {
    connectionStatus.textContent = ok ? '● conectado' : '● sin conexión';
    connectionStatus.className = ok ? 'ok small' : 'bad small';
  }

  function fmtTime(sec) {
    const s = Math.max(0, parseInt(sec || 0, 10));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function pct(score) {
    const n = Number(score);
    const v = Number.isFinite(n) ? n : 0;
    const normalized = v > 1 ? v / 100 : v;
    return Math.round(normalized * 100);
  }

  function escapeHtml(str = '') {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  async function api(path, options = {}) {
    const token = await storageGet('aulatrace_token');
    const res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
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

  function getCourseIdFromUrl() {
    try {
      const u = new URL(window.location.href);
      return u.searchParams.get('courseId');
    } catch (_) {
      return null;
    }
  }

  function setCourseInUrl(courseId) {
    try {
      const u = new URL(window.location.href);
      u.searchParams.set('courseId', courseId);
      window.history.replaceState({}, '', u.toString());
    } catch (_) {}
  }

  function updateCourseTitle() {
    const c = state.courses.find((x) => x.id === state.activeCourseId);
    state.activeCourseName = c?.name || state.activeCourseName || DEFAULT_COURSE_NAME;
    courseTitle.textContent = state.activeCourseName;
  }

  function renderCourseSelect() {
    courseSelect.innerHTML = state.courses.map((c) => {
      const meta = ` (${c.concepts_count ?? 0} conceptos)`;
      return `<option value="${escapeHtml(c.id)}"${c.id === state.activeCourseId ? ' selected' : ''}>${escapeHtml(c.name)}${meta}</option>`;
    }).join('');
  }

  async function loadCourses() {
    const data = await api('/courses');
    state.courses = Array.isArray(data.courses) ? data.courses : [];
    if (state.courses.length === 0) {
      state.courses = [{ id: DEFAULT_COURSE_ID, name: DEFAULT_COURSE_NAME, concepts_count: 0 }];
    }

    const fromUrl = getCourseIdFromUrl();
    const fromStorage = await storageGet('activeCourseId');
    const preferred = fromUrl || fromStorage || DEFAULT_COURSE_ID;
    const found = state.courses.find((c) => c.id === preferred) || state.courses[0];
    state.activeCourseId = found.id;
    await storageSet({ activeCourseId: state.activeCourseId });
    setCourseInUrl(state.activeCourseId);
    renderCourseSelect();
    updateCourseTitle();
  }

  function clearDetail() {
    state.selectedNodeId = null;
    detailStatus.textContent = 'Sin selección';
    detailPanel.innerHTML = '<div class="empty-detail"><p class="muted">Haz clic en un nodo del grafo para ver su detalle.</p></div>';
  }

  function renderStats(nodes) {
    const counts = { mastered: 0, weak: 0, reviewing: 0, unknown: 0 };
    for (const n of nodes) {
      const s = n.status || 'unknown';
      if (counts[s] === undefined) counts.unknown += 1;
      else counts[s] += 1;
    }
    $('countMastered').textContent = String(counts.mastered);
    $('countWeak').textContent = String(counts.weak);
    $('countReviewing').textContent = String(counts.reviewing);
    $('countUnknown').textContent = String(counts.unknown);

    const total = nodes.length || 0;
    const progress = total ? Math.round((counts.mastered / total) * 100) : 0;
    $('progressText').textContent = `${progress}% (${counts.mastered}/${total})`;
    $('progressBar').style.width = `${progress}%`;
  }

  function getNodeById(id) {
    return (state.graph.nodes || []).find((n) => n.id === id) || null;
  }

  function badgeClass(status) {
    if (status === 'mastered') return 'green';
    if (status === 'weak') return 'red';
    if (status === 'reviewing') return 'amber';
    return 'gray';
  }

  function statusDotColor(status) {
    if (status === 'mastered') return '#22c55e';
    if (status === 'weak') return '#ef4444';
    if (status === 'reviewing') return '#f59e0b';
    return '#64748b';
  }

  function renderDetail(node, incomingEdges, outgoingEdges) {
    if (!node) { clearDetail(); return; }

    detailStatus.textContent = `Clase ${node.lesson_order ?? '-'} · ${fmtTime(node.timestamp_sec)}`;

    const prereqs = incomingEdges.map((e) => getNodeById(e.prerequisite_id)).filter(Boolean);
    const dependents = outgoingEdges.map((e) => getNodeById(e.dependent_id)).filter(Boolean);

    const prereqHtml = prereqs.length
      ? `<ul class="prereq-list">${prereqs.map((p) => `
          <li class="prereq-item">
            <div><span class="status-dot" style="background:${statusDotColor(p.status)}"></span><strong>${escapeHtml(p.name)}</strong></div>
            <div class="meta">Clase ${p.lesson_order} · ${fmtTime(p.timestamp_sec)} · ${escapeHtml(p.status || 'unknown')} · ${pct(p.mastery_score)}%</div>
          </li>`).join('')}</ul>`
      : '<p class="muted-box">No tiene prerrequisitos registrados.</p>';

    const dependentsHtml = dependents.length
      ? `<ul class="prereq-list">${dependents.map((d) => `
          <li class="prereq-item">
            <div><span class="status-dot" style="background:${statusDotColor(d.status)}"></span><strong>${escapeHtml(d.name)}</strong></div>
            <div class="meta">Clase ${d.lesson_order} · ${fmtTime(d.timestamp_sec)} · ${escapeHtml(d.status || 'unknown')} · ${pct(d.mastery_score)}%</div>
          </li>`).join('')}</ul>`
      : '<p class="muted-box">No desbloquea otros conceptos (aún).</p>';

    detailPanel.innerHTML = `
      <h3 class="detail-name">${escapeHtml(node.name)}</h3>
      <div class="detail-badges">
        <span class="badge ${badgeClass(node.status)}">${escapeHtml(node.status || 'unknown')}</span>
        <span class="badge">Dominio: ${pct(node.mastery_score)}%</span>
        <span class="badge">Clase ${node.lesson_order ?? '-'} · ${fmtTime(node.timestamp_sec)}</span>
      </div>

      <div class="detail-section">
        <div class="label">Cita textual</div>
        <p class="quote">${escapeHtml(node.exact_quote || '(sin cita disponible)')}</p>
      </div>

      <div class="detail-section">
        <div class="label">Visual (OCR)</div>
        <p class="ocr">${escapeHtml(node.visual_ocr || '(sin visual/OCR disponible)')}</p>
      </div>

      <div class="detail-section">
        <div class="label">Prerrequisitos</div>
        ${prereqHtml}
      </div>

      <div class="detail-section">
        <div class="label">Desbloquea</div>
        ${dependentsHtml}
      </div>

      <button id="btnJumpToNode" class="btn warning">Ir al minuto ${fmtTime(node.timestamp_sec)} (Clase ${node.lesson_order ?? '-'})</button>
      <p id="jumpStatus" class="muted small" style="margin-top:8px; min-height:1.2em;"></p>
    `;

    const btn = $('btnJumpToNode');
    btn.addEventListener('click', () => jumpToNode(node));
  }

  async function jumpToNode(node) {
    const statusEl = $('jumpStatus');
    const btn = $('btnJumpToNode');
    if (btn) btn.disabled = true;
    if (statusEl) statusEl.textContent = 'Buscando pestaña de YouTube...';
    try {
      const targetUrl = node.video_url;
      const targetTime = Number(node.timestamp_sec || 0);
      if (!targetUrl) throw new Error('Este concepto no tiene video_url.');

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
            if (statusEl) statusEl.textContent = `Listo: salté al minuto ${fmtTime(targetTime)} en la pestaña existente.`;
          } else {
            await chrome.tabs.update(existing.id, { url: `${targetUrl}${targetUrl.includes('?') ? '&' : '?'}t=${targetTime}s` });
            if (statusEl) statusEl.textContent = `Abrí el minuto ${fmtTime(targetTime)} en la pestaña (recarga con t=).`;
          }
        } catch (e) {
          await chrome.tabs.update(existing.id, { url: `${targetUrl}${targetUrl.includes('?') ? '&' : '?'}t=${targetTime}s` });
          if (statusEl) statusEl.textContent = `Abrí el minuto ${fmtTime(targetTime)} en la pestaña.`;
        }
      } else {
        const newUrl = `${targetUrl}${targetUrl.includes('?') ? '&' : '?'}t=${targetTime}s`;
        await chrome.tabs.create({ url: newUrl, active: true });
        if (statusEl) statusEl.textContent = `Abrí una nueva pestaña en ${fmtTime(targetTime)}.`;
      }
    } catch (e) {
      if (statusEl) statusEl.textContent = `Error al saltar al minuto: ${e.message}`;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function renderGraph() {
    const nodes = state.graph.nodes || [];
    const edges = state.graph.edges || [];
    graphMeta.textContent = `${nodes.length} concepto${nodes.length === 1 ? '' : 's'} · ${edges.length} conexión${edges.length === 1 ? '' : 'es'}`;
    renderStats(nodes);

    window.AulaTraceGraph.render(graphCanvas, state.graph, {
      compact: false,
      selectedId: state.selectedNodeId,
      onSelectNode: (node, incomingEdges, outgoingEdges) => {
        state.selectedNodeId = node.id;
        renderGraph(); // re-render para marcar selección
        renderDetail(node, incomingEdges, outgoingEdges);
      },
    });

    if (state.selectedNodeId) {
      const selected = getNodeById(state.selectedNodeId);
      if (selected) {
        const incoming = edges.filter((e) => e.dependent_id === selected.id);
        const outgoing = edges.filter((e) => e.prerequisite_id === selected.id);
        renderDetail(selected, incoming, outgoing);
      } else {
        clearDetail();
      }
    } else {
      clearDetail();
    }
  }

  async function refresh() {
    const btn = $('btnRefresh');
    btn.disabled = true;
    try {
      await loadHealth();
      const data = await api(`/courses/${state.activeCourseId}/graph`);
      if (data.course_id && data.course_id !== state.activeCourseId) return;
      state.graph = data;
      renderGraph();
      setConnection(true);
      // refrescar contadores del selector (por si cambiaron)
      await loadCourses();
    } catch (e) {
      setConnection(false);
      graphCanvas.innerHTML = `<div class="muted small" style="padding:16px;">No se pudo cargar el grafo: ${escapeHtml(e.message)}</div>`;
      renderStats([]);
    } finally {
      btn.disabled = false;
    }
  }

  async function handleCourseChange() {
    const newId = courseSelect.value;
    if (!newId || newId === state.activeCourseId) return;
    state.activeCourseId = newId;
    await storageSet({ activeCourseId: state.activeCourseId });
    setCourseInUrl(state.activeCourseId);
    updateCourseTitle();
    clearDetail();
    state.graph = { nodes: [], edges: [] };
    renderGraph();
    await refresh();
  }

  async function handleEditCourse() {
    const course = state.courses.find((c) => c.id === state.activeCourseId);
    if (!course) return;
    const input = window.prompt('Nuevo nombre del curso:', course.name || '');
    if (input === null) return;
    const name = String(input).trim();
    if (!name) { actionStatus.textContent = 'El nombre del curso no puede estar vacío.'; return; }
    $('btnEditCourse').disabled = true;
    actionStatus.textContent = 'Renombrando curso...';
    try {
      const updated = await api(`/courses/${course.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      });
      await loadCourses();
      updateCourseTitle();
      actionStatus.textContent = `Curso renombrado a "${updated.name}".`;
    } catch (e) {
      actionStatus.textContent = `Error al renombrar curso: ${e.message}`;
    } finally {
      $('btnEditCourse').disabled = false;
    }
  }

  async function handleRebuildEdges() {
    const btn = $('btnRebuildEdges');
    btn.disabled = true;
    actionStatus.textContent = 'Recalculando relaciones...';
    try {
      const result = await api(`/courses/${state.activeCourseId}/edges/rebuild`, { method: 'POST' });
      await refresh();
      actionStatus.textContent = `Relaciones recalculadas: ${result.edges_created ?? 0} conexiones (${result.candidates ?? 0} candidatos · modo ${result.mode || '—'}).`;
    } catch (e) {
      actionStatus.textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  }

  $('btnRefresh').addEventListener('click', refresh);
  $('btnEditCourse').addEventListener('click', handleEditCourse);
  $('btnRebuildEdges').addEventListener('click', handleRebuildEdges);
  courseSelect.addEventListener('change', handleCourseChange);

  (async function init() {
    await loadHealth();
    try {
      await loadCourses();
    } catch (e) {
      state.courses = [{ id: DEFAULT_COURSE_ID, name: DEFAULT_COURSE_NAME, concepts_count: 0 }];
      state.activeCourseId = getCourseIdFromUrl() || DEFAULT_COURSE_ID;
      renderCourseSelect();
      updateCourseTitle();
    }
    await refresh();
  })();
})();
