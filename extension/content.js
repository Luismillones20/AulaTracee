(() => {
  if (window.__aulaTraceContentLoaded) return;
  window.__aulaTraceContentLoaded = true;

  function cleanCueText(text) {
    return String(text || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function getActiveVideo() {
    const videos = Array.from(document.querySelectorAll('video'));
    if (videos.length === 0) return null;
    // Preferir el que está reproduciendo o el más grande/visible
    const playing = videos.find((v) => !v.paused && !v.ended && v.readyState > 1);
    if (playing) return playing;
    const scored = videos
      .map((v) => {
        const r = v.getBoundingClientRect();
        const area = Math.max(0, r.width) * Math.max(0, r.height);
        const visible = r.width > 80 && r.height > 60;
        return { v, score: area + (visible ? 100000 : 0) + ((v.currentTime || 0) > 0 ? 50000 : 0) };
      })
      .sort((a, b) => b.score - a.score);
    return scored[0]?.v || videos[0];
  }

  function detectPlatform(url = window.location.href) {
    const host = (() => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } })();
    if (host.includes('youtube.com') || host === 'youtu.be') return 'youtube';
    if (host.includes('drive.google.com')) return 'google_drive';
    if (host.includes('zoom.us')) return 'zoom';
    if (host.includes('vimeo.com')) return 'vimeo';
    if (host.includes('panopto.')) return 'panopto';
    if (host.includes('instructure.com') || host.includes('canvas.')) return 'canvas';
    if (host.includes('moodle')) return 'moodle';
    return 'web_video';
  }

  function getVideoInfo() {
    const url = window.location.href;
    const platform = detectPlatform(url);
    let title = (document.title || '').trim();
    if (platform === 'youtube') title = title.replace(/\s*-\s*YouTube\s*$/i, '').trim();
    const video = getActiveVideo();
    const currentTime = video && Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : 0;
    return { url, title, platform, currentTime, current_time: currentTime };
  }

  function parseVttCues(vttText) {
    const raw = String(vttText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = raw.split('\n');
    const cues = [];
    let i = 0;
    const toSec = (ts) => {
      const m = String(ts).trim().replace(',', '.').match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/);
      if (!m) return null;
      const parts = String(ts).trim().split(':');
      let h = 0, min = 0, sec = 0;
      if (parts.length === 3) { h = parseInt(parts[0], 10); min = parseInt(parts[1], 10); sec = parseInt((parts[2].split(/[.,]/)[0] || '0'), 10); }
      else { min = parseInt(parts[0], 10); sec = parseInt((parts[1].split(/[.,]/)[0] || '0'), 10); }
      const ms = parseInt((m[4] || '0').padEnd(3, '0'), 10);
      if ([h, min, sec, ms].some((n) => Number.isNaN(n))) return null;
      return h * 3600 + min * 60 + sec + (ms / 1000);
    };
    while (i < lines.length) {
      const line = (lines[i] || '').trim();
      if (line.includes('-->')) {
        const [a, b] = line.split('-->').map((x) => x.trim().split(' ')[0]);
        const start = toSec(a); const end = toSec(b);
        i++;
        const textLines = [];
        while (i < lines.length && (lines[i] || '').trim() !== '') {
          const t = (lines[i] || '').trim();
          if (!/^(NOTE|STYLE|REGION)/.test(t)) textLines.push(t);
          i++;
        }
        const content = cleanCueText(textLines.join(' '));
        if (start != null && end != null && content) {
          cues.push({ start_sec: Math.floor(start), end_sec: Math.floor(Math.max(start, end)), content });
        }
      } else {
        i++;
      }
    }
    return cues;
  }

  function cuesToTranscript(cues) {
    return Array.from(cues || [])
      .map((cue) => ({
        start_sec: Math.floor(Number(cue.startTime ?? cue.start_sec ?? 0)),
        end_sec: Math.floor(Number(cue.endTime ?? cue.end_sec ?? cue.startTime ?? cue.start_sec ?? 0)),
        content: cleanCueText(cue.text ?? cue.content ?? ''),
      }))
      .filter((c) => c.content);
  }

  async function extractFromTextTracks(video) {
    const tracks = Array.from(video?.textTracks || []);
    for (const track of tracks) {
      const kind = String(track.kind || '').toLowerCase();
      if (!['subtitles', 'captions', ''].includes(kind)) continue;
      const prevMode = track.mode;
      if (track.mode === 'disabled') {
        try { track.mode = 'hidden'; } catch (_) {}
      }
      // dar un pequeño margen a que carguen cues
      await new Promise((r) => setTimeout(r, 150));
      const cues = Array.from(track.cues || []);
      try { track.mode = prevMode; } catch (_) {}
      const transcript = cuesToTranscript(cues);
      if (transcript.length > 0) {
        return { transcript, source: 'textTracks', lang: track.language || null, label: track.label || null };
      }
    }
    return null;
  }

  async function extractFromTrackElements(video) {
    const trackEls = Array.from(video?.querySelectorAll('track[kind="subtitles"], track[kind="captions"], track:not([kind])') || []);
    for (const el of trackEls) {
      const src = el.getAttribute('src');
      if (!src) continue;
      try {
        const abs = new URL(src, window.location.href).toString();
        const res = await fetch(abs, { credentials: 'include' });
        if (!res.ok) continue;
        const text = await res.text();
        const transcript = parseVttCues(text);
        if (transcript.length > 0) {
          return { transcript, source: 'track-src', lang: el.getAttribute('srclang') || null, label: el.getAttribute('label') || null };
        }
      } catch (_) {
        // CORS o acceso: seguir probando
      }
    }
    return null;
  }

  function parseTimestampToSec(ts) {
    const raw = String(ts || '').trim();
    const m = raw.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const parts = raw.split(':').map((x) => parseInt(x, 10));
    if (parts.some((n) => Number.isNaN(n))) return null;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return parts[0] * 60 + parts[1];
  }

  function extractFromDomTranscript() {
    // Fallback genérico: busca líneas con timestamp visible (Zoom/Drive/Panopto panels)
    const candidates = [];
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
    const timeRe = /\b(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\b/;
    let node;
    let seen = 0;
    while ((node = walker.nextNode()) && seen < 4000) {
      seen++;
      const el = node;
      if (!(el instanceof HTMLElement)) continue;
      const style = window.getComputedStyle(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;
      const text = cleanCueText(el.innerText || el.textContent || '');
      if (!text || text.length > 280) continue;
      const m = text.match(timeRe);
      if (!m) continue;
      // Evitar capturar contenedores enormes; preferir nodos hoja/cortos
      const childEls = el.children ? el.children.length : 0;
      if (childEls > 4) continue;
      const sec = parseTimestampToSec(m[0]);
      if (sec == null) continue;
      const content = cleanCueText(text.replace(m[0], ' ').replace(/^[\-\–\—\s]+/, ''));
      if (!content || content.length < 2) continue;
      candidates.push({ start_sec: sec, end_sec: sec, content });
    }
    // Dedup y ordenar
    const uniq = [];
    const seenKey = new Set();
    for (const c of candidates.sort((a, b) => a.start_sec - b.start_sec)) {
      const k = `${c.start_sec}|${c.content}`;
      if (seenKey.has(k)) continue;
      seenKey.add(k);
      uniq.push(c);
    }
    // Rellenar end_sec con el siguiente start_sec
    for (let i = 0; i < uniq.length; i++) {
      const next = uniq[i + 1];
      uniq[i].end_sec = next ? Math.max(uniq[i].start_sec, next.start_sec) : uniq[i].start_sec + 4;
    }
    // Solo aceptar si parece transcript real (varios puntos)
    if (uniq.length >= 3) return { transcript: uniq, source: 'dom-timestamps' };
    return null;
  }

  async function extractPageVideo() {
    const info = getVideoInfo();

    if (info.platform === 'youtube') {
      return { ok: true, ...info, transcript: [] };
    }

    const video = getActiveVideo();
    if (!video) {
      // Aún así intentar DOM transcript (algunos players no usan <video> estándar)
      const dom = extractFromDomTranscript();
      if (dom?.transcript?.length) return { ok: true, ...info, ...dom };
      return { ok: false, reason: 'no_subtitles_found', ...info, detail: 'No se encontró un elemento <video> ni transcript en el DOM.' };
    }

    const byTracks = await extractFromTextTracks(video);
    if (byTracks?.transcript?.length) return { ok: true, ...info, ...byTracks };

    const byTrackSrc = await extractFromTrackElements(video);
    if (byTrackSrc?.transcript?.length) return { ok: true, ...info, ...byTrackSrc };

    const dom = extractFromDomTranscript();
    if (dom?.transcript?.length) return { ok: true, ...info, ...dom };

    return {
      ok: false,
      reason: 'no_subtitles_found',
      ...info,
      detail: 'No se detectaron subtítulos/captions (textTracks, <track> o transcript en DOM).',
    };
  }

  async function seekTo(timestampSec) {
    const video = getActiveVideo();
    if (!video) return { ok: false, error: 'No se encontró un elemento de video en esta página.' };
    try {
      video.currentTime = Number(timestampSec);
      await video.play().catch(() => {});
      return { ok: true, currentTime: video.currentTime };
    } catch (err) {
      try {
        video.currentTime = Number(timestampSec);
        return { ok: true, currentTime: video.currentTime, warning: 'Tiempo seteado pero no se pudo reproducir automáticamente: ' + err.message };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }
  }

  // Exponer para executeScript(allFrames) fallback desde sidepanel.
  window.__aulaTraceExtractPageVideo = extractPageVideo;
  window.__aulaTraceSeekTo = seekTo;
  window.__aulaTraceGetVideoInfo = getVideoInfo;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return;

    if (message.type === 'PING') {
      sendResponse({ ok: true, pong: true, ...getVideoInfo() });
      return true;
    }

    if (message.type === 'GET_VIDEO_INFO') {
      sendResponse({ ok: true, ...getVideoInfo() });
      return true;
    }

    if (message.type === 'EXTRACT_PAGE_VIDEO') {
      extractPageVideo().then(sendResponse).catch((err) => {
        sendResponse({ ok: false, reason: 'extraction_error', error: err?.message || String(err), ...getVideoInfo() });
      });
      return true;
    }

    // Compat: nombre anterior
    if (message.type === 'EXTRACT_HTML5_TRACK') {
      extractPageVideo().then((r) => {
        if (!r.ok) return sendResponse(r);
        if (r.platform === 'youtube') return sendResponse({ ok: false, reason: 'YouTube: usa el flujo normal de indexación.' });
        if (!Array.isArray(r.transcript) || r.transcript.length === 0) {
          return sendResponse({ ok: false, reason: r.detail || 'No se encontraron subtítulos.' });
        }
        sendResponse(r);
      }).catch((err) => sendResponse({ ok: false, reason: err?.message || String(err) }));
      return true;
    }

    if (message.type === 'SEEK_TO' || message.type === 'SEEK_TO_TIMESTAMP') {
      seekTo(message.timestamp_sec).then(sendResponse);
      return true;
    }
  });
})();
