/**
 * AulaTraceGraph - renderer SVG puro (sin dependencias) para el grafo de conocimiento.
 * Uso:
 *   window.AulaTraceGraph.render(container, { nodes, edges }, { compact, selectedId, onSelectNode })
 */
(function () {
  const COLORS = {
    mastered: '#22c55e',
    weak: '#ef4444',
    reviewing: '#f59e0b',
    unknown: '#64748b',
  };

  function statusColor(status) {
    return COLORS[status] || COLORS.unknown;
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
    // backend guarda 0..1; si viniera 0..100 lo toleramos
    const normalized = v > 1 ? v / 100 : v;
    return `${Math.round(normalized * 100)}%`;
  }

  function esc(str = '') {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function truncate(str = '', max = 28) {
    const s = String(str || '');
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  function nodeTitle(n) {
    // Título corto para mostrar dentro del nodo
    return n.name || n.concept_name || 'Concepto';
  }

  function groupByLesson(nodes) {
    const map = new Map();
    for (const n of nodes) {
      const k = Number(n.lesson_order ?? 0);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(n);
    }
    // ordenar columnas por lesson_order y nodos por timestamp/nombre
    const keys = Array.from(map.keys()).sort((a, b) => a - b);
    return keys.map((k) => ({
      lessonOrder: k,
      nodes: map.get(k).slice().sort((a, b) => (a.timestamp_sec || 0) - (b.timestamp_sec || 0) || String(a.name).localeCompare(String(b.name))),
    }));
  }

  function ensureMarker(defs, id, color) {
    const marker = document.createElementNS('http://www.w3.org/2000/svg', 'marker');
    marker.setAttribute('id', id);
    marker.setAttribute('viewBox', '0 0 10 10');
    marker.setAttribute('refX', '9');
    marker.setAttribute('refY', '5');
    marker.setAttribute('markerWidth', '7');
    marker.setAttribute('markerHeight', '7');
    marker.setAttribute('orient', 'auto-start-reverse');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M 0 1 L 9 5 L 0 9 z');
    path.setAttribute('fill', color);
    marker.appendChild(path);
    defs.appendChild(marker);
  }

  function render(container, graphData, options = {}) {
    const nodes = Array.isArray(graphData?.nodes) ? graphData.nodes : [];
    const edges = Array.isArray(graphData?.edges) ? graphData.edges : [];
    const compact = !!options.compact;
    const selectedId = options.selectedId || null;
    const onSelectNode = typeof options.onSelectNode === 'function' ? options.onSelectNode : () => {};

    container.innerHTML = '';
    container.style.position = container.style.position || 'relative';

    if (nodes.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'graph-empty';
      empty.style.cssText = 'padding:16px;color:#9aa3b2;font-size:12px;text-align:center;';
      empty.textContent = 'Sin conceptos aún. Indexa una clase para ver el grafo.';
      container.appendChild(empty);
      return { selectedId: null, positions: {} };
    }

    const columns = groupByLesson(nodes);
    const colW = compact ? 170 : 240;
    const nodeW = compact ? 148 : 200;
    const nodeH = compact ? 58 : 74;
    const rowGap = compact ? 18 : 28;
    const colGap = compact ? 24 : 50;
    const padX = compact ? 14 : 28;
    const padTop = compact ? 34 : 44;
    const padBottom = compact ? 18 : 28;
    const headerH = compact ? 22 : 28;

    // Precompute positions
    const positions = {};
    let maxRows = 0;
    columns.forEach((col, colIndex) => {
      maxRows = Math.max(maxRows, col.nodes.length);
      col.nodes.forEach((n, rowIndex) => {
        const x = padX + colIndex * (colW + colGap) + (colW - nodeW) / 2;
        const y = padTop + headerH + rowIndex * (nodeH + rowGap);
        positions[n.id] = {
          x, y, w: nodeW, h: nodeH,
          cx: x + nodeW / 2,
          cy: y + nodeH / 2,
          node: n,
          colIndex,
          rowIndex,
        };
      });
    });

    const width = padX * 2 + columns.length * colW + Math.max(0, columns.length - 1) * colGap;
    const height = padTop + headerH + Math.max(1, maxRows) * (nodeH + rowGap) - rowGap + padBottom;

    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.setAttribute('class', 'aulatrace-graph-svg');
    svg.style.display = 'block';
    svg.style.maxWidth = '100%';
    svg.style.height = 'auto';

    // defs (arrow markers)
    const defs = document.createElementNS(svgNS, 'defs');
    ensureMarker(defs, 'arrow-default', '#7b8495');
    ensureMarker(defs, 'arrow-weak', '#ef4444');
    ensureMarker(defs, 'arrow-mastered', '#22c55e');
    svg.appendChild(defs);

    // background
    const bg = document.createElementNS(svgNS, 'rect');
    bg.setAttribute('x', '0'); bg.setAttribute('y', '0');
    bg.setAttribute('width', String(width)); bg.setAttribute('height', String(height));
    bg.setAttribute('fill', 'transparent');
    svg.appendChild(bg);

    // column labels and separators
    columns.forEach((col, colIndex) => {
      const x = padX + colIndex * (colW + colGap);
      const label = document.createElementNS(svgNS, 'text');
      label.setAttribute('x', String(x + colW / 2));
      label.setAttribute('y', String(padTop));
      label.setAttribute('text-anchor', 'middle');
      label.setAttribute('fill', '#a9c7ff');
      label.setAttribute('font-size', compact ? '11' : '13');
      label.setAttribute('font-weight', '700');
      label.textContent = `Clase ${col.lessonOrder}`;
      svg.appendChild(label);

      // subtle column divider (except last)
      if (colIndex < columns.length - 1) {
        const line = document.createElementNS(svgNS, 'line');
        const lx = x + colW + colGap / 2;
        line.setAttribute('x1', String(lx));
        line.setAttribute('y1', String(padTop - 6));
        line.setAttribute('x2', String(lx));
        line.setAttribute('y2', String(height - padBottom + 4));
        line.setAttribute('stroke', '#2a3142');
        line.setAttribute('stroke-dasharray', '4 4');
        svg.appendChild(line);
      }
    });

    // edges (draw before nodes)
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    edges.forEach((edge) => {
      const from = positions[edge.prerequisite_id];
      const to = positions[edge.dependent_id];
      if (!from || !to) return;
      const fromNode = nodeById.get(edge.prerequisite_id);
      const toNode = nodeById.get(edge.dependent_id);
      const isWeakLink = (fromNode?.status === 'weak') || (toNode?.status === 'weak');
      const isMasteredLink = (fromNode?.status === 'mastered') && (toNode?.status === 'mastered');

      // Connect right side of prereq to left side of dependent.
      let x1 = from.x + from.w;
      let y1 = from.cy;
      let x2 = to.x;
      let y2 = to.cy;

      // If same column or target is left of source, use bottom->top connection
      if (to.colIndex <= from.colIndex) {
        x1 = from.cx;
        y1 = from.y + from.h;
        x2 = to.cx;
        y2 = to.y;
      }

      const dx = Math.max(30, Math.abs(x2 - x1) * 0.45);
      const path = document.createElementNS(svgNS, 'path');
      const d = (to.colIndex <= from.colIndex)
        ? `M ${x1} ${y1} C ${x1} ${y1 + dx}, ${x2} ${y2 - dx}, ${x2} ${y2}`
        : `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      path.setAttribute('d', d);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', isWeakLink ? '#ef4444' : (isMasteredLink ? '#3f8f6b' : '#6b7285'));
      path.setAttribute('stroke-width', isWeakLink ? '2.2' : '1.8');
      if (isWeakLink) path.setAttribute('stroke-dasharray', '6 4');
      path.setAttribute('marker-end', isWeakLink ? 'url(#arrow-weak)' : (isMasteredLink ? 'url(#arrow-mastered)' : 'url(#arrow-default)'));
      path.setAttribute('opacity', isWeakLink ? '1' : '0.9');

      const title = document.createElementNS(svgNS, 'title');
      title.textContent = edge.justification || 'Prerrequisito';
      path.appendChild(title);

      // Wider invisible hit area for hover tooltip
      const hit = document.createElementNS(svgNS, 'path');
      hit.setAttribute('d', d);
      hit.setAttribute('fill', 'none');
      hit.setAttribute('stroke', 'transparent');
      hit.setAttribute('stroke-width', '12');
      const hitTitle = document.createElementNS(svgNS, 'title');
      hitTitle.textContent = edge.justification || 'Prerrequisito';
      hit.appendChild(hitTitle);

      svg.appendChild(path);
      svg.appendChild(hit);
    });

    // nodes
    nodes.forEach((n) => {
      const p = positions[n.id];
      if (!p) return;
      const g = document.createElementNS(svgNS, 'g');
      g.setAttribute('class', 'graph-node');
      g.setAttribute('data-id', n.id);
      g.style.cursor = 'pointer';

      const isSelected = selectedId && n.id === selectedId;
      const color = statusColor(n.status);

      const rect = document.createElementNS(svgNS, 'rect');
      rect.setAttribute('x', String(p.x));
      rect.setAttribute('y', String(p.y));
      rect.setAttribute('rx', '10');
      rect.setAttribute('ry', '10');
      rect.setAttribute('width', String(p.w));
      rect.setAttribute('height', String(p.h));
      rect.setAttribute('fill', '#1a2030');
      rect.setAttribute('stroke', isSelected ? '#ffffff' : color);
      rect.setAttribute('stroke-width', isSelected ? '2.5' : '2');
      g.appendChild(rect);

      // status bar on left
      const bar = document.createElementNS(svgNS, 'rect');
      bar.setAttribute('x', String(p.x));
      bar.setAttribute('y', String(p.y + 8));
      bar.setAttribute('width', '4');
      bar.setAttribute('height', String(p.h - 16));
      bar.setAttribute('rx', '2');
      bar.setAttribute('fill', color);
      g.appendChild(bar);

      // name
      const name = document.createElementNS(svgNS, 'text');
      name.setAttribute('x', String(p.x + 12));
      name.setAttribute('y', String(p.y + (compact ? 20 : 24)));
      name.setAttribute('fill', '#e7eaf0');
      name.setAttribute('font-size', compact ? '11' : '12');
      name.setAttribute('font-weight', '700');
      name.textContent = truncate(nodeTitle(n), compact ? 20 : 26);
      g.appendChild(name);

      // meta line: score + time
      const meta = document.createElementNS(svgNS, 'text');
      meta.setAttribute('x', String(p.x + 12));
      meta.setAttribute('y', String(p.y + (compact ? 38 : 46)));
      meta.setAttribute('fill', '#c7cfdb');
      meta.setAttribute('font-size', compact ? '10' : '11');
      meta.textContent = `${pct(n.mastery_score)} · ${fmtTime(n.timestamp_sec)}`;
      g.appendChild(meta);

      // status label (small)
      const st = document.createElementNS(svgNS, 'text');
      st.setAttribute('x', String(p.x + p.w - 10));
      st.setAttribute('y', String(p.y + (compact ? 38 : 46)));
      st.setAttribute('text-anchor', 'end');
      st.setAttribute('fill', color);
      st.setAttribute('font-size', compact ? '9' : '10');
      st.setAttribute('font-weight', '700');
      st.textContent = n.status || 'unknown';
      g.appendChild(st);

      const title = document.createElementNS(svgNS, 'title');
      title.textContent = `${nodeTitle(n)}\nEstado: ${n.status || 'unknown'}\nDominio: ${pct(n.mastery_score)}\nTiempo: ${fmtTime(n.timestamp_sec)}${n.exact_quote ? '\nCita: ' + n.exact_quote : ''}`;
      g.appendChild(title);

      g.addEventListener('click', () => {
        const incoming = edges.filter((e) => e.dependent_id === n.id);
        const outgoing = edges.filter((e) => e.prerequisite_id === n.id);
        onSelectNode(n, incoming, outgoing);
      });

      svg.appendChild(g);
    });

    container.appendChild(svg);
    return { selectedId, positions, width, height };
  }

  window.AulaTraceGraph = { render, COLORS, fmtTime, pct, statusColor };
})();
