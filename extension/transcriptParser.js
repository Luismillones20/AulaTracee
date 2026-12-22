// Parser VTT/SRT puro (sin dependencias) - compatible con MV3 CSP.
// Expone window.AulaTraceTranscript.parseSubtitleFile(text)
(() => {
  function toSeconds(ts) {
    const raw = String(ts || '').trim().replace(',', '.');
    // HH:MM:SS.mmm | MM:SS.mmm | H:MM:SS.mmm
    const m = raw.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/);
    if (!m) return null;
    const hasHours = m[1] !== undefined && raw.split(':').length === 3;
    let h = 0, min = 0, s = 0;
    if (hasHours) {
      h = parseInt(m[1], 10);
      min = parseInt(m[2], 10);
      s = parseInt(m[3], 10);
    } else {
      // MM:SS.mmm
      min = parseInt(m[2], 10);
      s = parseInt(m[3], 10);
      // Si venía H:MM:SS? no, ya cubierto. Pero por seguridad:
      if (raw.split(':').length === 3) {
        h = parseInt(m[1], 10);
      }
    }
    const ms = parseInt((m[4] || '0').padEnd(3, '0'), 10);
    if ([h, min, s, ms].some((n) => Number.isNaN(n))) return null;
    return h * 3600 + min * 60 + s + (ms / 1000);
  }

  function cleanText(text) {
    return String(text || '')
      .replace(/<[^>]+>/g, ' ')      // etiquetas HTML internas (<i>, <c>, <v>, etc.)
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parseTimestampLine(line) {
    // Soporta: 00:00:01.000 --> 00:00:02.000 settings...
    //          00:00:01,000 --> 00:00:02,000
    //          00:01.000 --> 00:02.000
    const m = String(line).trim().match(/^(.+?)\s+-->\s+(.+?)(?:\s+.*)?$/);
    if (!m) return null;
    const start = toSeconds(m[1].trim());
    const end = toSeconds(m[2].trim().split(/\s+/)[0]);
    if (start == null || end == null) return null;
    return { start_sec: start, end_sec: end };
  }

  function detectFormat(text) {
    const t = String(text || '').trim();
    if (/^WEBVTT/i.test(t)) return 'vtt';
    // SRT suele tener "00:00:00,000 -->"
    if (/\d{2}:\d{2}:\d{2},\d{3}\s+-->\s+\d{2}:\d{2}:\d{2},\d{3}/.test(t)) return 'srt';
    if (/\d{2}:\d{2}:\d{2}\.\d{3}\s+-->\s+/.test(t)) return 'vtt';
    return 'srt';
  }

  function parseSubtitleFile(text) {
    const raw = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const format = detectFormat(raw);
    const lines = raw.split('\n');
    const cues = [];
    let i = 0;

    // Saltar cabecera WEBVTT y metadatos iniciales
    if (format === 'vtt') {
      while (i < lines.length) {
        const line = lines[i].trim();
        if (line === '' ) { i++; break; }
        if (/^WEBVTT/i.test(line)) { i++; continue; }
        // metadatos tipo X-TIMESTAMP-MAP
        if (/^[A-Za-z-]+:/.test(line)) { i++; continue; }
        i++;
      }
    }

    while (i < lines.length) {
      let line = lines[i] ?? '';
      let trimmed = line.trim();

      // Saltar líneas vacías
      if (!trimmed) { i++; continue; }

      // Ignorar bloques NOTE/STYLE/REGION en VTT
      if (/^(NOTE|STYLE|REGION)/i.test(trimmed)) {
        i++;
        while (i < lines.length && lines[i].trim() !== '') i++;
        continue;
      }

      // Ignorar índice numérico SRT (línea con solo dígitos)
      if (/^\d+$/.test(trimmed) && i + 1 < lines.length && lines[i + 1].includes('-->')) {
        i++;
        trimmed = (lines[i] || '').trim();
      }

      // Línea de tiempos
      if (trimmed.includes('-->')) {
        const times = parseTimestampLine(trimmed);
        i++;
        const textLines = [];
        while (i < lines.length && lines[i].trim() !== '') {
          const l = lines[i];
          // No incluir índices numéricos sueltos
          if (!/^\d+$/.test(l.trim())) textLines.push(l);
          i++;
        }
        const content = cleanText(textLines.join(' '));
        if (times && content) {
          cues.push({
            start_sec: Math.floor(times.start_sec),
            end_sec: Math.floor(times.end_sec >= times.start_sec ? times.end_sec : times.start_sec),
            content,
          });
        }
        continue;
      }

      // Si no era timestamp, avanzar (evita loops)
      i++;
    }

    // Dedup básico por start/content
    const seen = new Set();
    return cues.filter((c) => {
      const k = `${c.start_sec}|${c.end_sec}|${c.content}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  window.AulaTraceTranscript = { parseSubtitleFile, _detectFormat: detectFormat };
})();
