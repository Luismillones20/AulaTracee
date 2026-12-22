import dotenv from 'dotenv';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
// Gemini (dejado opcional; si pones GEMINI_API_KEY y NO pones OPENAI_API_KEY, se usa Gemini)
// import { GoogleGenAI } from '@google/genai';

const dotenvResult = dotenv.config();

// --- Selector de proveedor (cambia por .env) ---
// Prioridad: OPENAI_API_KEY > GEMINI_API_KEY > mock
const openaiKey = process.env.OPENAI_API_KEY;
const openaiModel = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const openaiBaseUrl = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';

const geminiKey = process.env.GEMINI_API_KEY;
const geminiModel = process.env.GEMINI_MODEL || 'gemini-2.0-flash';

if (dotenvResult?.error) {
  console.warn('[aiService] dotenv no pudo cargar .env:', dotenvResult.error.message);
} else {
  console.log('[aiService] dotenv cargado. OPENAI_API_KEY=', openaiKey ? 'sí' : 'no', 'GEMINI_API_KEY=', geminiKey ? 'sí' : 'no');
}

// Gemini client (solo se carga si eliges Gemini y NO hay OPENAI_API_KEY)
let ai = null;
if (geminiKey && !openaiKey) {
  try {
    const mod = await import('@google/genai');
    ai = new mod.GoogleGenAI({ apiKey: geminiKey });
  } catch (e) {
    console.warn('[aiService] No se pudo cargar @google/genai, fallback a mock:', e.message);
  }
}

export function mode() {
  if (openaiKey) return 'openai';
  if (geminiKey && ai) return 'gemini';
  if (geminiKey) return 'gemini-configured';
  return 'mock';
}

// Transcripción de audio con Whisper (OpenAI whisper-1; opcionalmente Groq whisper-large-v3-turbo).
// Sin mock: si no hay proveedor o la API falla, lanza error para no inventar transcripción.
export async function transcribirAudioConWhisper(buffer, filename = 'audio.webm', mimeType = 'audio/webm') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('El archivo de audio está vacío.');
  }

  const groqKey = process.env.GROQ_API_KEY;
  const useGroq = !openaiKey && !!groqKey;
  const apiKey = useGroq ? groqKey : openaiKey;
  if (!apiKey) {
    throw new Error('No hay proveedor de transcripción configurado (OPENAI_API_KEY o GROQ_API_KEY).');
  }

  const endpoint = useGroq
    ? (process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1') + '/audio/transcriptions'
    : `${openaiBaseUrl}/audio/transcriptions`;
  const model = useGroq
    ? (process.env.GROQ_WHISPER_MODEL || 'whisper-large-v3-turbo')
    : (process.env.OPENAI_WHISPER_MODEL || 'whisper-1');

  const form = new FormData();
  const safeName = String(filename || 'audio.webm').split(/[\\/]/).pop() || 'audio.webm';
  form.append('file', new Blob([buffer], { type: mimeType || 'audio/webm' }), safeName);
  form.append('model', model);
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');
  if (!useGroq) form.append('language', process.env.WHISPER_LANGUAGE || 'es');

  console.log(`[whisper] transcribiendo ${buffer.length} bytes (${safeName}, model=${model})`);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });

  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* respuesta no JSON */ }
  if (!res.ok) {
    const detail = json?.error?.message || text?.slice(0, 400) || `HTTP ${res.status}`;
    throw new Error(`Whisper (${model}) falló: ${detail}`);
  }

  const rawSegments = Array.isArray(json?.segments) ? json.segments : [];
  const segments = rawSegments
    .map((s) => {
      const start = Number(s?.start);
      const end = Number(s?.end);
      const content = String(s?.text || '').replace(/\s+/g, ' ').trim();
      if (!Number.isFinite(start) || start < 0 || !content) return null;
      return {
        start_sec: Math.floor(start),
        end_sec: Number.isFinite(end) ? Math.max(Math.floor(start), Math.ceil(end)) : Math.floor(start) + 2,
        content,
      };
    })
    .filter(Boolean);

  return {
    segments,
    language: json?.language || null,
    duration: Number(json?.duration) || null,
    model,
    provider: useGroq ? 'groq' : 'openai',
  };
}

function normalize(text = '') {
  return String(text)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function keywordScore(answer, keywords) {
  const a = normalize(answer);
  let hits = 0;
  for (const kw of keywords) {
    if (a.includes(normalize(kw))) hits++;
  }
  return { hits, total: keywords.length };
}

function normalizeForMatch(text = '') {
  return String(text)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(text = '') {
  return normalizeForMatch(text).split(' ').filter((w) => w.length > 2);
}

function quoteMatchesContent(exactQuote = '', content = '') {
  const q = normalizeForMatch(exactQuote);
  const c = normalizeForMatch(content);
  if (!q || !c) return false;
  if (c.includes(q)) return true;
  // fallback: primeras 5-6 palabras clave
  const words = tokenize(exactQuote).slice(0, 6);
  if (words.length === 0) return false;
  let hits = 0;
  for (const w of words) if (c.includes(w)) hits++;
  return hits >= Math.min(4, words.length);
}

function findChunkByQuote(exactQuote = '', chunks = []) {
  const qWords = tokenize(exactQuote).slice(0, 8);
  let best = null;
  let bestScore = 0;
  for (const chunk of chunks) {
    const c = normalizeForMatch(chunk.content || '');
    if (!c) continue;
    const qNorm = normalizeForMatch(exactQuote);
    if (qNorm && c.includes(qNorm)) return { chunk, score: 999 };
    let score = 0;
    for (const w of qWords) if (c.includes(w)) score++;
    if (score > bestScore) { bestScore = score; best = chunk; }
  }
  // Coincidencia difusa por palabras clave antes de descartar (evita perder nodos válidos)
  const minScore = qWords.length <= 3 ? 2 : 3;
  if (best && bestScore >= minScore) return { chunk: best, score: bestScore };
  return null;
}

function findCueByQuote(exactQuote = '', chunk = {}) {
  const items = Array.isArray(chunk.items) ? chunk.items : [];
  if (items.length === 0) return null;
  const qNorm = normalizeForMatch(exactQuote);
  const qWords = tokenize(exactQuote).slice(0, 10);
  let best = null;
  let bestScore = 0;

  for (const item of items) {
    const text = String(item.text || '').trim();
    const tNorm = normalizeForMatch(text);
    if (!tNorm) continue;
    if (qNorm && tNorm.includes(qNorm)) {
      return { item, score: 1000, mode: 'exact' };
    }
    // también probar si la cita contiene al cue (citas largas)
    if (qNorm && qNorm.includes(tNorm) && tNorm.length >= 12) {
      return { item, score: 900, mode: 'contains-cue' };
    }
    let score = 0;
    for (const w of qWords) if (tNorm.includes(w)) score++;
    // pequeña preferencia por cues más cercanos al centro semántico (no necesario)
    if (score > bestScore) { bestScore = score; best = item; }
  }

  const minScore = qWords.length <= 3 ? 2 : Math.min(4, qWords.length);
  if (best && bestScore >= minScore) return { item: best, score: bestScore, mode: 'fuzzy' };
  return null;
}

function flattenChunkItems(chunks = []) {
  const out = [];
  for (const chunk of chunks) {
    const items = Array.isArray(chunk.items) ? chunk.items : [];
    const cid = String(chunk.id ?? chunk.chunk_id ?? '');
    for (const item of items) {
      const text = String(item.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      out.push({
        start_sec: Math.max(0, parseInt(item.start_sec ?? item.start ?? 0, 10)),
        end_sec: Math.max(0, parseInt(item.end_sec ?? item.end ?? 0, 10)),
        text,
        chunk_id: cid,
      });
    }
  }
  // stable sort by time/chunk
  out.sort((a, b) => a.start_sec - b.start_sec || String(a.chunk_id).localeCompare(String(b.chunk_id)));
  return out;
}

function findFineTimestamp(exactQuote = '', chunks = [], preferredChunk = null) {
  const qNorm = normalizeForMatch(exactQuote);
  const qWords = tokenize(exactQuote).slice(0, 10);
  const fallbackSec = Math.max(0, parseInt(preferredChunk?.start_sec ?? preferredChunk?.startSec ?? 0, 10));
  const items = flattenChunkItems(chunks);
  if (items.length === 0) return { timestamp_sec: fallbackSec, match: 'chunk-start' };

  const ordered = [];
  if (preferredChunk) {
    const prefId = String(preferredChunk.id ?? preferredChunk.chunk_id ?? '');
    const prefItems = items.filter((it) => it.chunk_id === prefId);
    ordered.push(...prefItems, ...items.filter((it) => it.chunk_id !== prefId));
  } else {
    ordered.push(...items);
  }

  // 1) Buscar cita exacta en cues individuales y en ventanas de 2-3 cues (citas que cruzan saltos de línea).
  for (const winSize of [1, 2, 3]) {
    for (let i = 0; i < ordered.length; i++) {
      const window = ordered.slice(i, i + winSize);
      const joined = window.map((x) => x.text).join(' ');
      const jNorm = normalizeForMatch(joined);
      if (!jNorm) continue;
      if ((qNorm && jNorm.includes(qNorm)) || (qNorm && qNorm.includes(jNorm) && jNorm.length >= 12)) {
        const sec = Math.max(0, parseInt(window[0].start_sec ?? 0, 10));
        console.log(`[timestamp] fine exact match window=${winSize} start_sec=${sec}`);
        return { timestamp_sec: sec, match: `cue-exact-window-${winSize}` };
      }
    }
  }

  // 2) Mejor coincidencia por palabras en cues individuales
  let best = null;
  let bestScore = 0;
  for (const item of ordered) {
    const tNorm = normalizeForMatch(item.text);
    let score = 0;
    for (const w of qWords) if (tNorm.includes(w)) score++;
    if (score > bestScore) { bestScore = score; best = item; }
  }
  const minScore = qWords.length <= 3 ? 2 : Math.min(4, qWords.length);
  if (best && bestScore >= minScore) {
    const sec = Math.max(0, parseInt(best.start_sec ?? 0, 10));
    console.log(`[timestamp] fine fuzzy match start_sec=${sec} score=${bestScore}`);
    return { timestamp_sec: sec, match: 'cue-fuzzy' };
  }

  return { timestamp_sec: fallbackSec, match: 'chunk-start' };
}

function resolveTimestampWithinChunk(exactQuote = '', chunk = {}, allChunks = []) {
  const chunkStart = Math.max(0, parseInt(chunk.start_sec ?? chunk.startSec ?? 0, 10));
  const preferred = findFineTimestamp(exactQuote, allChunks.length ? allChunks : [chunk], chunk);
  if (preferred.timestamp_sec !== chunkStart || preferred.match !== 'chunk-start') return preferred;
  // legacy fallback: match dentro del chunk sin items
  const cueMatch = findCueByQuote(exactQuote, chunk);
  if (cueMatch?.item) {
    const sec = Math.max(0, parseInt(cueMatch.item.start_sec ?? cueMatch.item.start ?? chunkStart, 10));
    return { timestamp_sec: sec, match: cueMatch.mode };
  }
  return { timestamp_sec: chunkStart, match: 'chunk-start' };
}

/**
 * Resuelve timestamp determinísticamente usando chunks reales.
 * - Respeta chunk_id del LLM solo si la cita existe en ese chunk.
 * - Si no, busca la cita en todos los chunks y corrige chunk_id/timestamp.
 * - Dentro del chunk, alinea al CUE/subtítulo real de la cita (no al inicio del bloque).
 * - Si no existe en ningún chunk, descarta (retorna null).
 */
export function resolverYValidarTimestamp(conceptoLLM = {}, chunks = []) {
  const name = String(conceptoLLM.name || conceptoLLM.nombre || 'Concepto');
  const exactQuote = String(conceptoLLM.exact_quote || conceptoLLM.cita_audio || '').trim();
  const visualOcr = String(conceptoLLM.visual_ocr || conceptoLLM.contenido_visual || '').trim() || null;
  const requestedChunkId = conceptoLLM.chunk_id != null ? String(conceptoLLM.chunk_id) : null;

  const byId = new Map();
  chunks.forEach((ch, i) => {
    const id = String(ch.id ?? ch.chunk_id ?? `C${i}`);
    byId.set(id, { ...ch, _normId: id, _index: i });
  });

  // 1) Intentar chunk_id propuesto por LLM
  if (requestedChunkId && byId.has(requestedChunkId)) {
    const chunk = byId.get(requestedChunkId);
    if (quoteMatchesContent(exactQuote, chunk.content || '')) {
      const { timestamp_sec, match } = resolveTimestampWithinChunk(exactQuote, chunk, chunks);
      console.log(`[timestamp] "${name}" -> chunk=${requestedChunkId} start_sec=${timestamp_sec} matched=${match}`);
      return {
        name, chunk_id: requestedChunkId, exact_quote: exactQuote, visual_ocr: visualOcr,
        timestamp_sec, evidence_type: conceptoLLM.evidence_type || null,
      };
    }
  }

  // 2) Buscar en todos los chunks
  const found = findChunkByQuote(exactQuote, chunks);
  if (found && found.chunk) {
    const chunk = found.chunk;
    const cid = String(chunk._normId ?? chunk.id ?? chunk.chunk_id ?? 'C?');
    const { timestamp_sec, match } = resolveTimestampWithinChunk(exactQuote, chunk, chunks);
    console.log(`[timestamp] "${name}" -> chunk=${cid} start_sec=${timestamp_sec} matched=search/${match}`);
    return {
      name, chunk_id: cid, exact_quote: exactQuote, visual_ocr: visualOcr,
      timestamp_sec, evidence_type: conceptoLLM.evidence_type || null,
    };
  }

  // 3) No existe evidencia literal en la transcripción: descartar
  console.warn(`[timestamp] "${name}" -> DESCARTADO (cita no encontrada en transcripción). quote="${exactQuote.slice(0, 80)}"`);
  return null;
}

function mockChunksForLesson({ title = '', lessonOrder = 1 }) {
  if (lessonOrder === 1 || /derivad/i.test(title)) {
    return [
      { id: 'C0', start_sec: 0, end_sec: 60, content: 'Hola, bienvenidos a la clase. Hoy vamos a ver derivadas y algunos ejemplos.' },
      { id: 'C1', start_sec: 90, end_sec: 130, content: 'Para calcular la pendiente exacta usamos el límite cuando el incremento h se acerca a cero. Este es el cociente incremental.' },
      { id: 'C2', start_sec: 160, end_sec: 200, content: 'La derivada en un punto es la pendiente de la recta tangente a la curva en ese punto. Geométricamente la vemos en la gráfica.' },
    ];
  }
  if (lessonOrder === 2 || /cadena/i.test(title)) {
    return [
      { id: 'C0', start_sec: 0, end_sec: 40, content: 'Bienvenidos, en esta clase continuamos con derivadas.' },
      { id: 'C1', start_sec: 400, end_sec: 450, content: 'La regla de la cadena dice que la derivada de una función compuesta es la derivada de la función externa por la derivada de la interna.' },
    ];
  }
  const base = Math.max(30, (lessonOrder || 1) * 60);
  return [
    { id: 'C0', start_sec: 0, end_sec: 20, content: `Introducción breve de la lección ${lessonOrder}.` },
    { id: 'C1', start_sec: base, end_sec: base + 40, content: `Idea principal explicada en la lección ${lessonOrder}. Aquí se desarrolla el concepto clave.` },
  ];
}

function mockConceptsForLesson({ title = '', lessonOrder = 1, video_url = '' }) {
  // Mock determinista: devuelve CHUNKS + conceptos referenciando chunk_id (sin timestamp_sec).
  const chunks = mockChunksForLesson({ title, lessonOrder });
  if (lessonOrder === 1 || /derivad/i.test(title)) {
    return {
      resumen: 'Introducción a la derivada como pendiente de la recta tangente y su definición por límite.',
      chunks,
      conceptos: [
        {
          name: 'Derivada como pendiente',
          chunk_id: 'C2',
          exact_quote: 'La derivada en un punto es la pendiente de la recta tangente a la curva en ese punto.',
          visual_ocr: "f'(x) = lim(h->0) [f(x+h)-f(x)]/h  |  pendiente de la tangente",
        },
        {
          name: 'Límite del cociente incremental',
          chunk_id: 'C1',
          exact_quote: 'Para calcular la pendiente exacta usamos el límite cuando el incremento h se acerca a cero.',
          visual_ocr: 'h -> 0  =>  pendiente secante -> pendiente tangente',
        },
      ],
    };
  }
  if (lessonOrder === 2 || /cadena/i.test(title)) {
    return {
      resumen: 'Aplicación de la regla de la cadena para derivar funciones compuestas.',
      chunks,
      conceptos: [
        {
          name: 'Regla de la cadena',
          chunk_id: 'C1',
          exact_quote: 'La regla de la cadena dice que la derivada de una función compuesta es la derivada de la función externa por la derivada de la interna.',
          visual_ocr: "d/dx f(g(x)) = f'(g(x)) * g'(x)",
        },
      ],
    };
  }
  const base = Math.max(30, (lessonOrder || 1) * 60);
  // Generar varios conceptos distribuidos (evita 1 solo nodo genérico)
  const distributed = [0, 1, 2, 3, 4].map((i) => {
    const sec = base + i * 120;
    const id = `C${i + 1}`;
    return {
      chunk: { id, start_sec: sec, end_sec: sec + 45, content: `Concepto ${i + 1} de la lección ${lessonOrder}: desarrollo del tema en el minuto ${Math.floor(sec / 60)}.` },
      concept: {
        name: `Concepto ${i + 1} - Lección ${lessonOrder}`,
        chunk_id: id,
        exact_quote: `Concepto ${i + 1} de la lección ${lessonOrder}: desarrollo del tema en el minuto ${Math.floor(sec / 60)}.`,
        visual_ocr: `Pizarra/diapositiva del concepto ${i + 1} (lección ${lessonOrder})`,
      },
    };
  });
  return {
    resumen: `Resumen mock de la lección ${lessonOrder}: ${title || video_url}`,
    chunks: [
      { id: 'C0', start_sec: 0, end_sec: 20, content: `Introducción breve de la lección ${lessonOrder}.` },
      ...distributed.map((d) => d.chunk),
    ],
    conceptos: distributed.map((d) => d.concept),
  };
}

async function callOpenAIJSON({ system, user }) {
  const res = await fetch(`${openaiBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${openaiKey}`,
    },
    body: JSON.stringify({
      model: openaiModel,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
  });

  const raw = await res.text();
  let data;
  try { data = JSON.parse(raw); } catch { data = { _raw: raw }; }
  if (!res.ok) {
    const msg = data?.error?.message || data?._raw || `HTTP ${res.status}`;
    throw new Error(`OpenAI error ${res.status}: ${msg}`);
  }
  const content = data?.choices?.[0]?.message?.content || '{}';
  try {
    return JSON.parse(content);
  } catch {
    const match = content.match(/\{[\s\S]*\}/);
    return match ? JSON.parse(match[0]) : {};
  }
}

function formatChunksForPrompt(chunks = []) {
  return chunks.map((ch, i) => {
    const id = String(ch.id ?? ch.chunk_id ?? `C${i}`);
    const start = Math.max(0, parseInt(ch.start_sec ?? 0, 10));
    const end = Math.max(start, parseInt(ch.end_sec ?? start, 10));
    const content = String(ch.content || '').replace(/\s+/g, ' ').trim();
    return `[${id}] (${start}-${end}s) ${content}`;
  }).join('\n');
}

export function extractYouTubeVideoId(input = '') {
  const raw = String(input || '').trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.hostname.includes('youtu.be')) return u.pathname.replace('/', '') || null;
    const v = u.searchParams.get('v');
    if (v) return v;
    const m = u.pathname.match(/\/(embed|shorts)\/([^/?]+)/);
    if (m) return m[2];
  } catch {
    // maybe it's already an ID
  }
  if (/^[a-zA-Z0-9_-]{6,}$/.test(raw)) return raw;
  return null;
}

function parseVttToItems(vttText = '') {
  const lines = String(vttText).replace(/\r/g, '').split('\n');
  const items = [];
  let i = 0;
  const toSec = (ts) => {
    const m = ts.trim().match(/(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})/);
    if (!m) return 0;
    const h = parseInt(m[1] || '0', 10);
    const min = parseInt(m[2] || '0', 10);
    const s = parseInt(m[3] || '0', 10);
    return h * 3600 + min * 60 + s;
  };
  while (i < lines.length) {
    const line = lines[i].trim();
    if (line.includes('-->')) {
      const [a, b] = line.split('-->').map((x) => x.trim().split(' ')[0]);
      const start = toSec(a);
      const end = toSec(b);
      i++;
      const textLines = [];
      while (i < lines.length && lines[i].trim() !== '') {
        const t = lines[i].trim();
        if (!/^WEBVTT/.test(t) && !/^Kind:/.test(t) && !/^Language:/.test(t) && !/^\d+$/.test(t)) {
          textLines.push(t.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'"));
        }
        i++;
      }
      const text = textLines.join(' ').replace(/\s+/g, ' ').trim();
      if (text) items.push({ start_sec: start, end_sec: end || start, text });
    } else {
      i++;
    }
  }
  return items;
}

async function fetchTranscriptWithYtDlp(videoUrl) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aulatrace-yt-'));
  const outTpl = path.join(tmpDir, 'sub');
  const args = [
    '--skip-download',
    '--write-auto-sub',
    '--write-sub',
    '--sub-lang', 'es,es-419,es-ES,en,en-US,es.*,en.*',
    '--sub-format', 'vtt',
    '-o', outTpl,
    videoUrl,
  ];
  return await new Promise((resolve, reject) => {
    const p = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => { stdout += d.toString(); });
    p.stderr.on('data', (d) => { stderr += d.toString(); });
    p.on('error', (err) => {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      reject(new Error(`yt-dlp no disponible: ${err.message}`));
    });
    p.on('close', (code) => {
      try {
        const files = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.vtt'));
        if (code !== 0 && files.length === 0) {
          throw new Error(`yt-dlp exit ${code}: ${(stderr || stdout).slice(-400)}`);
        }
        if (files.length === 0) {
          throw new Error(`yt-dlp no generó subtítulos. stderr=${(stderr || stdout).slice(-400)}`);
        }
        // preferir es manual, luego es auto, luego en
        const score = (name) => {
          const n = name.toLowerCase();
          let s = 0;
          if (n.includes('.es')) s += 100;
          if (n.includes('es-419') || n.includes('es-es')) s += 20;
          if (n.includes('.en')) s += 40;
          if (n.includes('auto')) s -= 10;
          return -s;
        };
        files.sort((a, b) => score(a) - score(b));
        const vtt = fs.readFileSync(path.join(tmpDir, files[0]), 'utf-8');
        const items = parseVttToItems(vtt);
        resolve({ items, stderr, stdout, file: files[0] });
      } catch (e) {
        reject(e);
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      }
    });
  });
}

function chunkTranscriptItems(items = [], { targetChunkSec = 25 } = {}) {
  const cleaned = (items || [])
    .map((it) => {
      // youtube-transcript devuelve offset/duration en MILISEGUNDOS.
      // yt-dlp/VTT ya lo normalizamos a segundos antes de llegar aquí.
      let start = Number(it.start_sec ?? it.offset ?? 0);
      let dur = Number(it.duration ?? 0);
      let end = Number(it.end_sec ?? (start + dur));
      const hasExplicitSec = it.start_sec != null || it.end_sec != null;
      const hasYoutubeTranscriptShape = it.offset != null || it.duration != null;
      const looksMs = !hasExplicitSec && hasYoutubeTranscriptShape; // youtube-transcript usa ms (offset/duration)
      if (looksMs) {
        start = start / 1000;
        end = end / 1000;
        dur = dur / 1000;
      }
      const text = String(it.text || '').replace(/\s+/g, ' ').trim();
      const startInt = Math.max(0, Math.floor(start));
      const endInt = Math.max(0, Math.floor(end));
      return {
        start_sec: startInt,
        end_sec: Math.max(startInt, endInt, startInt + Math.ceil(dur) - 1),
        text,
      };
    })
    .filter((it) => it.text);

  if (cleaned.length === 0) return [];

  const chunks = [];
  let buf = [];
  let bufItems = [];
  let chunkStart = cleaned[0].start_sec;
  let chunkEnd = cleaned[0].end_sec || cleaned[0].start_sec;
  const flush = () => {
    if (!buf.length) return;
    const content = buf.join(' ').replace(/\s+/g, ' ').trim();
    if (content) {
      chunks.push({
        id: `C${chunks.length}`,
        start_sec: chunkStart,
        end_sec: Math.max(chunkStart, chunkEnd),
        content,
        items: bufItems.map((x) => ({ ...x })), // cues reales para alinear timestamp fino
      });
    }
    buf = [];
    bufItems = [];
  };

  for (const it of cleaned) {
    if (buf.length === 0) chunkStart = it.start_sec;
    buf.push(it.text);
    bufItems.push({ start_sec: it.start_sec, end_sec: it.end_sec, text: it.text });
    chunkEnd = Math.max(chunkEnd, it.end_sec || it.start_sec);
    const duration = chunkEnd - chunkStart;
    const lastPunct = /[.!?]$/.test(it.text);
    if (duration >= targetChunkSec && (lastPunct || duration >= targetChunkSec + 10)) {
      flush();
    }
  }
  flush();
  return chunks;
}

function detectScriptProfile(text = '') {
  const s = String(text || '');
  const counts = { latin: 0, arabic: 0, cyrillic: 0, devanagari: 0, other: 0, letters: 0 };
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (!cp) continue;
    const isLetter = /\p{L}/u.test(ch);
    if (!isLetter) continue;
    counts.letters++;
    if ((cp >= 0x0041 && cp <= 0x024F) || (cp >= 0x1E00 && cp <= 0x1EFF)) counts.latin++;
    else if ((cp >= 0x0600 && cp <= 0x06FF) || (cp >= 0x0750 && cp <= 0x077F) || (cp >= 0x08A0 && cp <= 0x08FF)) counts.arabic++;
    else if ((cp >= 0x0400 && cp <= 0x04FF)) counts.cyrillic++;
    else if ((cp >= 0x0900 && cp <= 0x097F)) counts.devanagari++;
    else counts.other++;
  }
  const total = Math.max(1, counts.letters);
  const ratios = Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, k === 'letters' ? v : v / total]));
  const dominant = Object.entries(ratios)
    .filter(([k]) => k !== 'letters')
    .sort((a, b) => b[1] - a[1])[0]?.[0] || 'other';
  return { counts, ratios, dominant };
}

function isTranscriptLanguageAcceptable(text = '', { preferredLangs = ['es', 'en'] } = {}) {
  const profile = detectScriptProfile(text);
  const prefersLatin = preferredLangs.some((l) => String(l).toLowerCase().startsWith('es') || String(l).toLowerCase().startsWith('en') || String(l).toLowerCase().startsWith('pt') || String(l).toLowerCase().startsWith('fr'));
  const nonLatinStrong = profile.ratios.arabic >= 0.25 || profile.ratios.cyrillic >= 0.25 || profile.ratios.devanagari >= 0.25;
  if (prefersLatin && profile.ratios.latin < 0.45 && nonLatinStrong) {
    return { ok: false, reason: `script dominante no latino (${profile.dominant}) para preferred=${preferredLangs.join(',')}`, profile };
  }
  return { ok: true, reason: 'ok', profile };
}

export async function obtenerTranscripcionYouTube(videoUrl, { preferredLangs = ['es', 'es-419', 'es-ES', 'en'] } = {}) {
  const videoId = extractYouTubeVideoId(videoUrl);
  if (!videoId) {
    const msg = `URL de YouTube inválida (no se pudo extraer videoId): ${videoUrl}`;
    console.error('[transcript] ' + msg);
    throw new Error(msg);
  }

  const errors = [];
  const attempts = [...preferredLangs.map((lang) => ({ kind: 'lang', lang })), { kind: 'auto' }];

  for (const attempt of attempts) {
    const label = attempt.kind === 'auto' ? 'auto' : `lang=${attempt.lang}`;
    try {
      const mod = await import('youtube-transcript');
      const YoutubeTranscript = mod.YoutubeTranscript || mod.default?.YoutubeTranscript || mod.default;
      if (!YoutubeTranscript?.fetchTranscript) throw new Error('youtube-transcript no expone fetchTranscript()');
      console.log(`[transcript] Intentando youtube-transcript (${label}) videoId=${videoId}`);
      const items = attempt.kind === 'auto'
        ? await YoutubeTranscript.fetchTranscript(videoId)
        : await YoutubeTranscript.fetchTranscript(videoId, { lang: attempt.lang });
      const chunks = chunkTranscriptItems(items);
      if (!chunks.length) throw new Error(`youtube-transcript(${label}) devolvió 0 items/chunks`);
      const fullText = chunks.map((c) => c.content).join(' ');
      const langCheck = isTranscriptLanguageAcceptable(fullText, { preferredLangs });
      if (!langCheck.ok) {
        const msg = `pista rechazada por idioma/script: ${langCheck.reason}. sample="${fullText.slice(0, 120).replace(/\s+/g, ' ')}"`;
        errors.push(`${label}: ${msg}`);
        console.warn(`[transcript] ${label} ${msg}`);
        continue;
      }
      const maxSec = Math.max(...chunks.map((c) => c.end_sec || c.start_sec || 0));
      console.log(`[transcript] OK items=${items.length} max_sec=${maxSec} sample="${fullText.slice(0, 200).replace(/\s+/g, ' ')}"`);
      console.log(`[transcript] source=youtube-transcript(${label}) videoId=${videoId} chunks=${chunks.length} script=${langCheck.profile.dominant}`);
      return { source: `youtube-transcript:${label}`, videoId, chunks, max_sec: maxSec, sample: fullText.slice(0, 200), lang: attempt.lang || 'auto' };
    } catch (err) {
      const msg = err?.message || String(err);
      errors.push(`${label}: ${msg}`);
      console.warn(`[transcript] youtube-transcript ${label} falló:`, msg);
    }
  }

  // 3) fallback yt-dlp (subtítulos auto/manual)
  try {
    console.log(`[transcript] Intentando yt-dlp fallback videoId=${videoId}`);
    const r = await fetchTranscriptWithYtDlp(videoUrl);
    const chunks = chunkTranscriptItems(r.items);
    if (!chunks.length) throw new Error('yt-dlp obtuvo subtítulos pero no se pudieron parsear en chunks');
    const fullText = chunks.map((c) => c.content).join(' ');
    const maxSec = Math.max(...chunks.map((c) => c.end_sec || c.start_sec || 0));
    console.log(`[transcript] OK items=${r.items.length} max_sec=${maxSec} sample="${fullText.slice(0, 200).replace(/\s+/g, ' ')}"`);
    console.log(`[transcript] source=yt-dlp videoId=${videoId} chunks=${chunks.length} file=${r.file}`);
    return { source: `yt-dlp:${r.file}`, videoId, chunks, max_sec: maxSec, sample: fullText.slice(0, 200) };
  } catch (err) {
    const msg = err?.message || String(err);
    errors.push(`yt-dlp: ${msg}`);
    console.error('[transcript] yt-dlp fallback falló:', msg);
  }

  const detail = `No se pudo obtener transcripción para ${videoUrl} (videoId=${videoId}). Intentos: ${errors.join(' | ')}`;
  console.error('[transcript] ERROR FINAL:', detail);
  throw new Error(detail);
}

const EVIDENCE_TYPES = new Set(['definition', 'demonstration', 'example', 'result', 'announcement']);
const ANNOUNCEMENT_EVIDENCE = new Set(['announcement', 'intent', 'introduction', 'intro', 'agenda', 'preview']);

const EXERCISE_NAME_RE = /\b(problema|problemas|ejercicio|ejercicios|ejemplo|ejemplos|sueldos?|pregunta|preguntas|calcule|calcular|hallar|halle|encuentre|determinar valor|resolucion de problemas|aplicacion numerica|diferencia de sueldos|diferencia de edades|diferencia de (las )?(velocidades|edades|alturas|precios))\b/i;

function isExerciseLikeConceptName(name = '') {
  const n = normalizeForMatch(name);
  if (!n) return false;
  // Permitir "ejemplo" solo cuando nombra una técnica explícita? No: regla pide descartar.
  return EXERCISE_NAME_RE.test(n);
}


function normalizeConceptOutput(raw = {}) {
  const evidenceType = String(raw.evidence_type || raw.evidence || '').toLowerCase().trim();
  return {
    name: String(raw.name || raw.nombre || 'Concepto').trim(),
    chunk_id: raw.chunk_id != null ? String(raw.chunk_id) : (raw.chunkId != null ? String(raw.chunkId) : null),
    exact_quote: String(raw.exact_quote || raw.cita_audio || raw.quote || '').trim(),
    visual_ocr: (raw.visual_ocr || raw.contenido_visual || raw.visual || '') ? String(raw.visual_ocr || raw.contenido_visual || raw.visual).trim() : null,
    evidence_type: EVIDENCE_TYPES.has(evidenceType) ? evidenceType : null,
  };
}

function resolveConceptsDeterministically(conceptos = [], chunks = [], { strict = true } = {}) {
  const resolved = [];
  for (const c of conceptos) {
    const r = resolverYValidarTimestamp(c, chunks);
    if (r) {
      resolved.push(r);
    } else if (!strict) {
      // Fallback lenient (solo cuando NO hay transcripción real): conserva timestamp provisto si existe.
      const ts = Math.max(0, parseInt(c.timestamp_sec ?? 0, 10));
      const name = String(c.name || c.nombre || 'Concepto');
      const exactQuote = String(c.exact_quote || c.cita_audio || '').trim();
      if (exactQuote || ts > 0) {
        console.warn(`[timestamp] "${name}" -> fallback lenient start_sec=${ts} (sin match literal en chunks)`);
        resolved.push({
          name,
          chunk_id: c.chunk_id != null ? String(c.chunk_id) : null,
          exact_quote: exactQuote,
          visual_ocr: (c.visual_ocr || c.contenido_visual || null) ? String(c.visual_ocr || c.contenido_visual) : null,
          timestamp_sec: ts,
          evidence_type: c.evidence_type || null,
        });
      }
    }
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Re-anclaje determinista: el LLM a veces elige la frase donde ANUNCIA el tema
// ("vamos a demostrar...") en vez de donde lo desarrolla. Lo detectamos en código
// y buscamos esa explicación en chunks posteriores, sin llamar al LLM otra vez.
// ---------------------------------------------------------------------------
const ANCHOR_STOPWORDS = new Set([
  'de', 'la', 'el', 'los', 'las', 'un', 'una', 'unos', 'unas', 'y', 'o', 'en',
  'del', 'al', 'para', 'por', 'con', 'como', 'que', 'se', 'su', 'sus',
]);

// El texto se normaliza antes de testear (sin acentos), por eso "enseñar" -> "enseniar".
// Incluye formas observadas en transcripción real: "vamos de menos a más",
// "vas a aprender", "les voy a...", "fíjense", "veamos", etc.
const ANNOUNCEMENT_RE = /\b(vamos a|vamos de menos a mas|vamos a estar viendo|vayamos a|voy a|vas a aprender|les voy a|quiero mostrarles|veremos|demostraremos|demostrar|mostrar|enseniar|explicar|pasamos a|pasemos a|ahora veremos|enseguida|mas adelante|lo haremos|lo veremos|lo que haremos|primero veremos|continuemos|comenzamos|empezamos por|veamos|fijense|presten atencion)\b/i;
const DEVELOPMENT_RE = /\b(porque|entonces|por lo tanto|por lo que|sustituimos|sustituyendo|calculamos|resultado|resulta|formula|definimos|definicion|observa|resolvemos|obtenemos|igualdad|es igual|igual a|equivale|se cumple|nos queda|aplicamos|por definicion|se simplifica|cuando|siempre que|depende de|ejemplos?)\b/i;
// Marcadores que de verdad prueban desarrollo dentro de la MISMA frase, aunque
// aparezca un "vamos a" (p. ej. "vamos a demostrar la fórmula" sigue siendo anuncio).
const STRONG_DEVELOPMENT_RE = /\b(porque|entonces|por lo tanto|sustituimos|calculamos|resultado|resulta|resolvemos|obtenemos|definimos|igualdad)\b/i;

function anchorTokens(name = '') {
  return tokenize(name).filter((w) => !ANCHOR_STOPWORDS.has(w));
}

// Coincidencia parcial controlada: "identidades" -> "identidad",
// "trigonometricas" -> "trigonometric", "demostracion" -> "demostracio...".
function anchorVariants(token = '') {
  const t = String(token);
  const out = [t];
  if (t.length > 4 && t.endsWith('s')) {
    const singular = t.slice(0, -1);
    out.push(singular);
    if (singular.endsWith('e')) out.push(singular.slice(0, -1)); // identidades -> identidad
  }
  if (t.length > 5) out.push(t.slice(0, Math.max(5, t.length - 2))); // trigonometricas -> trigonometric
  return [...new Set(out)];
}

function quoteOverlap(norm = '', name = '') {
  return anchorTokens(name).filter((t) => anchorVariants(t).some((v) => norm.includes(v))).length;
}

function esAnuncio(quote = '', evidenceType = null) {
  const q = normalizeForMatch(quote);
  const type = String(evidenceType || '').toLowerCase();
  // La etiqueta del LLM manda: si él dice "announcement", no confiamos en la cita.
  if (ANNOUNCEMENT_EVIDENCE.has(type)) return true;
  if (!q) return false;
  return ANNOUNCEMENT_RE.test(q) && !STRONG_DEVELOPMENT_RE.test(q);
}

function literalQuoteFromCue(text = '', name = '') {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length <= 16) return words.join(' ');
  // Prefijos de frase son más legibles que recortar en medio de una oración.
  // Solo si el nombre aparece muy adelante, saltamos al inicio de frase anterior.
  const nameTokens = anchorTokens(name);
  const nameIdx = words.findIndex((w) => {
    const nw = normalizeForMatch(w);
    return nameTokens.some((t) => anchorVariants(t).some((v) => nw.includes(v) || v.includes(nw)));
  });
  let start = 0;
  if (nameIdx > 6) {
    for (let i = Math.min(nameIdx, words.length - 1); i >= 0; i--) {
      if (/[.;:,]$/.test(words[i])) { start = i + 1; break; }
    }
  }
  if (start + 16 > words.length) start = Math.max(0, words.length - 16);
  return words.slice(start, start + 16).join(' ');
}

export function reAnclarSiEsAnuncio(concepto = {}, chunks = []) {
  const name = String(concepto.name || 'Concepto');
  const quote = String(concepto.exact_quote || '').trim();
  const evidenceType = concepto.evidence_type || null;
  const chunkId = String(concepto.chunk_id ?? '');
  const idx = chunks.findIndex((ch) => String(ch.id ?? ch.chunk_id ?? '') === chunkId);
  if (!quote || idx < 0 || !esAnuncio(quote, evidenceType)) return concepto;

  const announcedSec = Math.max(0, Number(chunks[idx].start_sec || 0));
  if (!anchorTokens(name).length) {
    console.log(`[anchor] "${name}" -> anuncio en ${announcedSec}s sin tokens anclables; se conserva`);
    return { ...concepto, anchor_status: 'announcement_unresolved' };
  }

  // Cues posteriores, hasta 12 min. Se puntúa en ventanas de hasta 3 cues para
  // captar desarrollos repartidos entre subtítulos consecutivos.
  const cues = [];
  for (let i = idx + 1; i < chunks.length; i++) {
    const ch = chunks[i];
    const sec = Number(ch.start_sec || 0);
    const delta = sec - announcedSec;
    if (delta < 0 || delta > 12 * 60) continue;
    const items = Array.isArray(ch.items) && ch.items.length
      ? ch.items
      : [{ start_sec: ch.start_sec, end_sec: ch.end_sec, text: ch.content }];
    for (const item of items) {
      const text = String(item.text || '').replace(/\s+/g, ' ').trim();
      if (text) cues.push({ ch, sec, text, norm: normalizeForMatch(text) });
    }
  }

  let best = null;
  for (let j = 0; j < cues.length; j++) {
    const entry = cues[j];
    const window = cues.slice(j, j + 3);
    const windowNorm = normalizeForMatch(window.map((x) => x.text).join(' '));
    const overlap = quoteOverlap(windowNorm, name);
    if (!overlap) continue;
    const ownDev = DEVELOPMENT_RE.test(entry.norm);
    const dev = ownDev || DEVELOPMENT_RE.test(windowNorm) ? 1 : 0;
    const ann = ANNOUNCEMENT_RE.test(entry.norm) ? 1 : 0;
    if (ann && !ownDev) continue; // este cue es otro anuncio, no desarrollo
    // La cita debe salir de un cue que realmente hable del concepto; no de un
    // vecino con "definición" suelto que casualmente cayó en la misma ventana.
    const quoteEntry = ownDev && quoteOverlap(entry.norm, name) > 0
      ? entry
      : (window.find((x) => DEVELOPMENT_RE.test(x.norm) && quoteOverlap(x.norm, name) > 0)
        || window.find((x) => quoteOverlap(x.norm, name) > 0)
        || entry);
    const quoteOverlapScore = quoteOverlap(quoteEntry.norm, name);
    const score = overlap * 2 + quoteOverlapScore * 2 + dev * 3 - ann * 2 - Math.min(2, (entry.sec - announcedSec) / 300);
    if (!best || score > best.score) best = { entry: quoteEntry, score, overlap: quoteOverlapScore || overlap, dev };
  }

  if (!best || (best.dev === 0 && best.overlap < 2) || best.score < 4) {
    console.log(`[anchor] "${name}" -> anunciado en ${announcedSec}s (${evidenceType || 'regex'}) pero SIN desarrollo posterior claro; se conserva`);
    return { ...concepto, anchor_status: 'announcement_unresolved' };
  }

  const newQuote = literalQuoteFromCue(best.entry.text, name);
  const resolved = resolverYValidarTimestamp({
    ...concepto,
    chunk_id: String(best.entry.ch.id ?? best.entry.ch.chunk_id ?? ''),
    exact_quote: newQuote,
  }, chunks);

  if (!resolved) {
    console.warn(`[anchor] "${name}" -> re-anclaje no pasó validación literal; se conserva el original`);
    return concepto;
  }

  console.log(`[anchor] "${name}" -> anuncio ${announcedSec}s (${evidenceType || 'regex'}) re-anclado a ${resolved.timestamp_sec}s quote="${newQuote.slice(0, 90)}"`);
  return {
    ...resolved,
    evidence_type: 'demonstration',
    anchor_status: 'reanchored',
    anchor_from_sec: announcedSec,
  };
}

/**
 * Extrae conceptos SOLO a partir de chunks reales de transcripción.
 * PROHIBIDO inventar conceptos o usar mock cuando no hay transcripción real.
 */
export async function extraerConceptos({ youtubeUrl, lessonOrder, lessonTitle, transcriptChunks }) {
  const chunks = Array.isArray(transcriptChunks)
    ? transcriptChunks.map((ch, i) => ({
        id: String(ch.id ?? ch.chunk_id ?? `C${i}`),
        start_sec: Math.max(0, parseInt(ch.start_sec ?? ch.start ?? 0, 10)),
        end_sec: Math.max(0, parseInt(ch.end_sec ?? ch.end ?? 0, 10)),
        content: String(ch.content ?? ch.text ?? '').trim(),
        items: Array.isArray(ch.items)
          ? ch.items.map((it) => ({
              start_sec: Math.max(0, parseInt(it.start_sec ?? it.start ?? 0, 10)),
              end_sec: Math.max(0, parseInt(it.end_sec ?? it.end ?? 0, 10)),
              text: String(it.text || '').replace(/\s+/g, ' ').trim(),
            })).filter((it) => it.text)
          : [],
      })).filter((ch) => ch.content)
    : [];

  if (chunks.length === 0) {
    throw new Error('No hay chunks de transcripción reales para extraer conceptos.');
  }

  const chunksBlock = formatChunksForPrompt(chunks);
  const transcriptSeconds = Math.max(...chunks.map((ch) => Number(ch.end_sec || ch.start_sec || 0)), 0);
  const minConcepts = transcriptSeconds > 0 && transcriptSeconds < 15 * 60 ? 5 : 8;
  const maxConcepts = transcriptSeconds > 0 && transcriptSeconds < 15 * 60 ? 8 : 15;
  const extractionRules = `Reglas IMPORTANTES:
- Devuelve entre ${minConcepts} y ${maxConcepts} conceptos clave (mínimo ${minConcepts}).
- Distribuye los conceptos a lo largo de TODO el video (inicio, medio y final), no solo al inicio.
- NO devuelvas timestamp_sec.
- Para cada concepto devuelve chunk_id del bloque donde el profesor REALMENTE explica/desarrolla el concepto.
- Ignora menciones breves en la introducción, agenda o saludo inicial. Elige el bloque donde el concepto se explica de verdad.
- exact_quote debe ser una frase literal COPIADA del bloque elegido (substring real, misma lengua del bloque). NO traduzcas, NO parafrasees.
- Usa una cita corta y anclable (ideal 8-20 palabras) que aparezca en un momento puntual de la explicación.
- NO uses como exact_quote frases de ANUNCIO o intención ("vamos a ver/demostrar/explicar", "vamos de menos a más", "vas a aprender", "ahora veremos", "enseguida", "fíjense"). Busca la frase donde ya aparece la definición, fórmula, ejemplo o resultado.
- evidence_type clasifica la cita: "definition", "demonstration", "example" o "result" SOLO si la frase YA contiene esa evidencia; usa "announcement" si es anuncio/intención. Una frase con "vamos a demostrar" es "announcement", nunca "demonstration".
- PROHIBIDO crear nodos a partir de títulos o enunciados de ejercicios aplicativos, anécdotas o problemas verbales (ej. "Diferencia de sueldos", "Problema de Pedro y Juan", "Ejercicio 5", "Hallar x").
- Cada nodo debe ser una PROPIEDAD, IDENTIDAD, TEOREMA, TÉCNICA o MÉTODO REUTILIZABLE de la materia (ej. en Trigonometría: "Identidades de ángulo doble", "Transformaciones trigonométricas", "Sustitución trigonométrica", "Círculo trigonométrico", "Identidad pitagórica").
- Si un bloque del video es un problema aplicativo, extrae el CONCEPTO/TÉCNICA que el profesor aplica para resolverlo; si no introduce ninguna técnica nueva, ignóralo.
- Descarta nombres de conceptos que contengan palabras de ejercicio: "problema", "ejercicio", "ejemplo", "sueldos", "pregunta", "calcule", "hallar", "resolución de problemas".
- Si no hay evidencia textual literal en los bloques, no inventes el concepto.`;

  const promptUser = `Analiza la transcripción por bloques y extrae conceptos.
Título: ${lessonTitle || ''}
URL: ${youtubeUrl}
Orden de lección: ${lessonOrder}

TRANSCRIPCIÓN (bloques numerados, única fuente de verdad):
${chunksBlock}

Devuelve SOLO JSON con esta estructura exacta:
{
  "resumen": "string",
  "conceptos": [
    {
      "name": "string",
      "chunk_id": "C1",
      "exact_quote": "frase literal copiada del bloque elegido",
      "evidence_type": "definition|demonstration|example|result|announcement",
      "visual_ocr": "texto/descripcion visual si aplica o null"
    }
  ]
}
${extractionRules}`;

  let parsed;
  let usedMode;

  if (openaiKey) {
    try {
      parsed = await callOpenAIJSON({
        system: 'Eres un asistente que extrae conceptos pedagógicos de clases. Usa SOLO la transcripción proporcionada. Responde SOLO JSON válido. No inventes citas.',
        user: promptUser,
      });
      usedMode = 'openai';
    } catch (err) {
      console.error('[aiService] OpenAI extraerConceptos falló:', err?.message || err);
      throw new Error(`OpenAI falló al extraer conceptos: ${err?.message || String(err)}`);
    }
  } else if (geminiKey && ai) {
    try {
      const response = await ai.models.generateContent({
        model: geminiModel,
        contents: [{ role: 'user', parts: [{ text: promptUser }] }],
        config: { responseMimeType: 'application/json' },
      });
      const text = response.text || '{}';
      try { parsed = JSON.parse(text); } catch { const m = text.match(/\{[\s\S]*\}/); parsed = m ? JSON.parse(m[0]) : { resumen: '', conceptos: [] }; }
      usedMode = 'gemini';
    } catch (err) {
      console.error('[aiService] Gemini extraerConceptos falló:', err?.message || err);
      throw new Error(`Gemini falló al extraer conceptos: ${err?.message || String(err)}`);
    }
  } else {
    throw new Error('No hay proveedor de IA configurado (OPENAI_API_KEY/GEMINI_API_KEY). No se permite mock cuando hay transcripción real pendiente de extracción.');
  }

  const rawConceptos = Array.isArray(parsed?.conceptos) ? parsed.conceptos.map(normalizeConceptOutput) : [];
  // Filtro determinista de calidad: solo conceptos/técnicas reutilizables, no ejercicios/anécdotas.
  const filteredRaw = [];
  for (const c of rawConceptos) {
    const name = String(c?.name || '').trim();
    if (!name) continue;
    if (isExerciseLikeConceptName(name)) {
      console.log(`[extract] descartado por nombre tipo ejercicio: "${name}"`);
      continue;
    }
    filteredRaw.push(c);
  }

  // Validación determinista en código: la cita debe existir en la transcripción (chunk indicado o cualquier chunk)
  const conceptosBase = resolveConceptsDeterministically(filteredRaw, chunks, { strict: true });

  // Red de seguridad: si el LLM ancló el concepto a un anuncio, re-ubicamos la cita
  // en el momento en que realmente se desarrolla. Sin llamadas extra al proveedor.
  const conceptos = [];
  const anchorWarnings = [];
  const anchorDescartados = [];
  let anchorReanchored = 0;
  for (const c of conceptosBase) {
    const anchored = reAnclarSiEsAnuncio(c, chunks);
    if (anchored.anchor_status === 'reanchored') {
      anchorReanchored++;
      conceptos.push(anchored);
    } else if (anchored.anchor_status === 'announcement_unresolved') {
      const label = ANNOUNCEMENT_EVIDENCE.has(String(c.evidence_type || '').toLowerCase());
      if (label) {
        // El propio LLM dijo que la cita es un anuncio y no hay desarrollo posterior:
        // no tiene sentido publicar ese nodo como si fuera evidencia del concepto.
        anchorDescartados.push(anchored);
        anchorWarnings.push({ name: anchored.name, reason: 'anuncio sin desarrollo posterior (descartado)' });
      } else {
        anchorWarnings.push({ name: anchored.name, reason: 'anunciado pero sin desarrollo posterior claro' });
        conceptos.push(anchored);
      }
    } else {
      conceptos.push(anchored);
    }
  }
  // Salvaguarda: si todo fueron anuncios, conservamos los descartados para no
  // dejar la lección sin conceptos (mejor avisar que fallar el ingest).
  if (conceptos.length === 0 && anchorDescartados.length) {
    console.warn('[anchor] todos los conceptos eran anuncios; se conservan con aviso para no vaciar la lección');
    conceptos.push(...anchorDescartados);
    anchorWarnings.length = 0;
    for (const c of anchorDescartados) {
      anchorWarnings.push({ name: c.name, reason: 'anunciado pero sin desarrollo posterior claro' });
    }
    anchorDescartados.length = 0;
  }

  console.log(`[extract] mode=${usedMode} chunks=${chunks.length} raw=${rawConceptos.length} validos=${conceptos.length} reanchored=${anchorReanchored} dropped=${anchorDescartados.length} warnings=${anchorWarnings.length}`);
  if (conceptos.length === 0) {
    throw new Error('El LLM no devolvió conceptos con citas verificables en la transcripción real (todos fueron descartados por validación).');
  }

  return {
    mode: usedMode,
    resumen: String(parsed?.resumen || ''),
    conceptos,
    chunks_used: chunks.length,
    anchor_reanchored: anchorReanchored,
    anchor_dropped: anchorDescartados.length,
    anchor_warnings: anchorWarnings,
  };
}

// ---------------------------------------------------------------------------
// Detección de relaciones (prerrequisito -> dependiente) dentro de un curso.
// Usa el mismo proveedor de IA del proyecto; si no hay clave o falla, aplica
// un fallback léxico determinista. No requiere cambios de esquema: escribe en
// concept_edges, que ya existe.
// ---------------------------------------------------------------------------

const RELATION_STOPWORDS = new Set([
  'de', 'la', 'el', 'los', 'las', 'un', 'una', 'unos', 'unas', 'y', 'o', 'en',
  'del', 'al', 'por', 'para', 'con', 'como', 'su', 'sus', 'se', 'lo', 'que',
  'es', 'son', 'mas', 'materia', 'clase', 'tema', 'parte',
  'definicion', 'introduccion', 'concepto', 'conceptos', 'ejemplo', 'ejemplos',
  'importancia', 'revision', 'resumen', 'general', 'particular', 'particulares',
]);

function relationTokens(name = '') {
  return tokenize(name).filter((w) => !RELATION_STOPWORDS.has(w));
}

// El LLM a veces invierte la frase ("A requiere entender B") aunque A se explica antes.
// En ese caso la arista contradice la dirección de la flecha: la descartamos.
function justificationContradictsDirection(justification = '', preName = '', depName = '') {
  const j = normalizeForMatch(justification);
  const pn = normalizeForMatch(preName);
  const dn = normalizeForMatch(depName);
  if (!j || !pn || !dn) return false;
  const preIdx = j.indexOf(pn);
  const depIdx = j.indexOf(dn);
  if (preIdx < 0 || depIdx < 0 || depIdx <= preIdx) return false;
  const between = j.slice(preIdx + pn.length, depIdx);
  if (/requier|depende|se basa|se apoya/.test(between)) return true;
  if (/necesit/.test(between) && !/para (entender|comprender|analizar)/.test(between)) return true;
  return false;
}

function isEarlierConcept(pre = {}, dep = {}) {
  const po = Number(pre.lesson_order ?? 0);
  const dlo = Number(dep.lesson_order ?? 0);
  if (po !== dlo) return po < dlo;
  const ps = Number(pre.timestamp_sec ?? 0);
  const ds = Number(dep.timestamp_sec ?? 0);
  return ps < ds;
}

function lexicalRelationScore(pre = {}, dep = {}) {
  const pn = normalizeForMatch(pre.name);
  const dn = normalizeForMatch(dep.name);
  if (!pn || !dn) return null;
  if (pn === dn) return 1;
  const pt = relationTokens(pre.name);
  const dt = relationTokens(dep.name);
  if (!pt.length || !dt.length) return null;
  const pset = new Set(pt);
  const dset = new Set(dt);
  const shared = [...pset].filter((w) => dset.has(w));
  if (shared.length === 0) return null;
  if (dn.includes(pn) || pn.includes(dn)) return 0.9;
  const containment = shared.length / Math.min(pset.size, dset.size);
  if (containment < 0.6) return null;
  return Math.min(0.85, 0.45 + containment * 0.4);
}

function buildDeterministicRelations(concepts = [], targetIds = null) {
  const targets = targetIds && targetIds.length
    ? concepts.filter((c) => targetIds.map(String).includes(String(c.id)))
    : concepts;
  const relations = [];

  for (const dep of targets) {
    const ranked = [];
    for (const pre of concepts) {
      if (String(pre.id) === String(dep.id)) continue;
      if (!isEarlierConcept(pre, dep)) continue;
      const score = lexicalRelationScore(pre, dep);
      if (score == null) continue;
      ranked.push({ pre, score });
    }
    ranked.sort((a, b) => b.score - a.score);
    for (const { pre, score } of ranked.slice(0, 3)) {
      relations.push({
        prerequisite_id: String(pre.id),
        dependent_id: String(dep.id),
        justification: score >= 0.9
          ? `"${pre.name}" se introduce en la clase ${pre.lesson_order} y se retoma en "${dep.name}" (clase ${dep.lesson_order}).`
          : `"${pre.name}" y "${dep.name}" comparten el tema; el primero se explica antes y sirve de base para el segundo.`,
        confidence: score >= 0.9 ? 0.8 : 0.65,
        source: 'lexical',
      });
    }
  }
  return relations;
}

async function buildAIRelations(concepts = [], targetIds = null) {
  const targetSet = targetIds && targetIds.length ? new Set(targetIds.map(String)) : null;
  const lines = concepts.slice(0, 120).map((c) => {
    const quote = String(c.exact_quote || '').replace(/\s+/g, ' ').slice(0, 100);
    return `- id=${c.id} | clase ${c.lesson_order} | ${Number(c.timestamp_sec || 0)}s | nombre="${c.name}" | cita="${quote}"`;
  }).join('\n');

  const system = `Eres un experto en didáctica y en grafos de conocimiento. Identificas prerrequisitos reales entre conceptos de una misma clase/curso. Responde SOLO JSON válido con la clave "relations". No inventes IDs ni relaciones sin base.`;
  const user = `Conceptos de UN mismo curso (ya ordenados por clase/tiempo):
${lines}

Reglas IMPORTANTES:
- Solo une conceptos con IDS EXACTOS de la lista. Nunca inventes IDs.
- prerequisite_id DEBE ser un concepto explicado ANTES (menor clase, o misma clase con menor segundo). dependent_id es el que se apoya en él.
- No pongas el mismo ID en ambos campos.
- Máximo 3 relaciones por dependent_id y máximo 40 en total. Solo relaciones claras: el concepto posterior realmente necesita o retoma el anterior.
- Si la dependencia real va al revés (el concepto posterior es la base del anterior), OMITE esa relación; la flecha siempre va de quien se explica primero a quien se apoya después. Ejemplo PROHIBIDO: "Isómeros -> Isótopos: requiere entender isótopos" (la flecha estaría al revés).
- justification: una frase corta en español explicando la dependencia didáctica.
- confidence: número entre 0.55 y 0.95.
- ${targetSet ? `Genera relaciones SOLO donde dependent_id esté en: ${[...targetSet].join(', ')}.` : 'Puedes generar relaciones entre cualquier par del curso.'}
- Si no hay relaciones claras, devuelve {"relations":[]}.

Devuelve SOLO JSON:
{"relations":[{"prerequisite_id":"...","dependent_id":"...","justification":"...","confidence":0.85}]}`;

  let parsed;
  let usedMode;
  if (openaiKey) {
    parsed = await callOpenAIJSON({ system, user });
    usedMode = 'openai';
  } else if (geminiKey && ai) {
    const response = await ai.models.generateContent({
      model: geminiModel,
      contents: [{ role: 'user', parts: [{ text: `${system}\n\n${user}` }] }],
      config: { responseMimeType: 'application/json' },
    });
    const text = response.text || '{}';
    try { parsed = JSON.parse(text); } catch { const m = text.match(/\{[\s\S]*\}/); parsed = m ? JSON.parse(m[0]) : {}; }
    usedMode = 'gemini';
  } else {
    return { relations: [], mode: 'deterministic' };
  }

  const raw = Array.isArray(parsed?.relations)
    ? parsed.relations
    : (Array.isArray(parsed?.edges) ? parsed.edges : []);
  const ids = new Set(concepts.map((c) => String(c.id)));
  const byId = new Map(concepts.map((c) => [String(c.id), c]));
  const relations = [];

  for (const r of raw) {
    const preId = String(r?.prerequisite_id || '');
    const depId = String(r?.dependent_id || '');
    if (!ids.has(preId) || !ids.has(depId) || preId === depId) continue;
    if (targetSet && !targetSet.has(depId)) continue;
    if (!isEarlierConcept(byId.get(preId), byId.get(depId))) continue;
    const justification = String(r?.justification || '').trim();
    if (!justification) continue;
    if (justificationContradictsDirection(
      justification,
      byId.get(preId)?.name || '',
      byId.get(depId)?.name || ''
    )) continue;
    const confidence = Math.min(0.95, Math.max(0.55, Number(r?.confidence) || 0.7));
    relations.push({ prerequisite_id: preId, dependent_id: depId, justification, confidence, source: 'ai' });
  }
  return { relations, mode: usedMode };
}

/**
 * Devuelve relaciones candidatas {prerequisite_id,dependent_id,justification,confidence}.
 * targetIds limita los dependientes ( útil al indexar una lección nueva).
 */
export async function detectarRelaciones({ concepts = [], targetIds = null } = {}) {
  const clean = (Array.isArray(concepts) ? concepts : [])
    .map((c) => ({
      id: String(c.id ?? ''),
      name: String(c.name || '').trim(),
      exact_quote: String(c.exact_quote || '').trim(),
      lesson_order: Number(c.lesson_order ?? 0),
      timestamp_sec: Number(c.timestamp_sec ?? 0),
    }))
    .filter((c) => c.id && c.name);

  if (clean.length < 2) {
    return { relations: [], mode: mode(), lexical_count: 0, ai_count: 0 };
  }

  const lexical = buildDeterministicRelations(clean, targetIds);
  let ai = { relations: [], mode: 'deterministic' };
  try {
    ai = await buildAIRelations(clean, targetIds);
  } catch (err) {
    console.warn('[relations] proveedor de IA falló, usando solo fallback léxico:', err?.message || err);
  }

  const byPair = new Map();
  const keyOf = (r) => `${r.prerequisite_id}->${r.dependent_id}`;
  for (const r of lexical) byPair.set(keyOf(r), r);
  for (const r of ai.relations) {
    const k = keyOf(r);
    const prev = byPair.get(k);
    if (!prev) { byPair.set(k, r); continue; }
    // Si ambos coinciden, preferimos la justificación de IA pero no bajamos la confianza léxica.
    byPair.set(k, { ...r, confidence: Math.max(Number(prev.confidence) || 0, Number(r.confidence) || 0) });
  }

  const perDependent = new Map();
  const relations = [];
  for (const r of [...byPair.values()].sort((a, b) => (Number(b.confidence) || 0) - (Number(a.confidence) || 0))) {
    const n = perDependent.get(r.dependent_id) || 0;
    if (n >= 3) continue;
    perDependent.set(r.dependent_id, n + 1);
    relations.push(r);
    if (relations.length >= 80) break;
  }

  console.log(`[relations] mode=${ai.mode} concepts=${clean.length} lexical=${lexical.length} ai=${ai.relations.length} final=${relations.length}`);
  return { relations, mode: ai.mode, lexical_count: lexical.length, ai_count: ai.relations.length };
}

// Compatibilidad (no usar para ingest real sin transcripción)
export async function indexarClaseYouTube({ youtubeUrl, lessonOrder, lessonTitle, transcriptChunks = null }) {
  const hasRealTranscript = Array.isArray(transcriptChunks) && transcriptChunks.length > 0;
  if (hasRealTranscript) {
    return extraerConceptos({ youtubeUrl, lessonOrder, lessonTitle, transcriptChunks });
  }
  // Sin transcripción real: NO inventar/mockear para ingest real.
  throw new Error('indexarClaseYouTube requiere transcriptChunks reales. Usa obtenerTranscripcionYouTube() + extraerConceptos().');
}

const CONCEPT_KEYWORDS = {
  'derivada como pendiente': ['pendiente', 'tangente', 'derivada', 'recta', 'punto', 'curva'],
  'limite del cociente incremental': ['limite', 'h', 'incremental', 'cero', 'secante', 'cociente'],
  'regla de la cadena': ['cadena', 'compuesta', 'externa', 'interna', 'f(g(x))', "g'(x)", "f'(g(x))"],
};

function expectedKeywords(conceptName = '') {
  const key = normalize(conceptName);
  for (const [name, kws] of Object.entries(CONCEPT_KEYWORDS)) {
    if (key.includes(name) || name.includes(key)) return kws;
  }
  // fallback: palabras significativas del nombre
  return normalize(conceptName).split(' ').filter((w) => w.length > 3).slice(0, 4);
}

// =============================
// Evaluador agéntico por perfil
// =============================
export const DOMAIN_RUBRICS = {
  quantitative: {
    label: 'Cuantitativo',
    rules: [
      'Prohíbe aceptar definiciones literales o mnemotecnias como evidencia suficiente.',
      'Evalúa aplicación numérica/simbólica real.',
      'Detecta errores de signo, de paso clave y casos borde.',
      'Pide cálculo o predicción concreta, no repetir la definición.',
    ],
  },
  procedural_code: {
    label: 'Procedural / Código',
    rules: [
      'Evalúa predicción de salida (trace) paso a paso.',
      'Evalúa depuración de un bug sutil.',
      'Evalúa efecto de cambiar una condición o una línea.',
      'No aceptes definiciones vagas; pide comportamiento concreto.',
    ],
  },
  argumentative: {
    label: 'Argumentativo',
    rules: [
      'Evalúa aplicación de una tesis a un caso inédito.',
      'Pide contraejemplo o límite de la tesis.',
      'Detecta fallos lógicos (generalización apresurada, causalidad falsa, etc.).',
      'No aceptes resumen memorístico; exige razonamiento aplicado.',
    ],
  },
  factual_systems: {
    label: 'Factual / Sistemas',
    rules: [
      'Evalúa relaciones causa-efecto ("qué ocurre si falla X").',
      'Evita memorización aislada de términos.',
      'Pide explicación de interdependencias y consecuencias.',
      'Prioriza escenarios de falla y diagnóstico.',
    ],
  },
};

const DEFAULT_EVIDENCE = {
  application_passed: false,
  error_spot_passed: false,
  transfer_passed: false,
  post_jump_only: false,
};

function normalizeEvidence(evidence = {}) {
  return {
    application_passed: !!evidence.application_passed,
    error_spot_passed: !!evidence.error_spot_passed,
    transfer_passed: !!evidence.transfer_passed,
    post_jump_only: !!evidence.post_jump_only,
  };
}

function pickProbeType(evidence = {}, preferred = null) {
  const e = normalizeEvidence(evidence);
  const order = ['application', 'error_spot', 'transfer'];
  if (preferred && order.includes(preferred)) {
    const key = `${preferred}_passed`;
    if (!e[key]) return preferred;
  }
  for (const p of order) {
    if (!e[`${p}_passed`]) return p;
  }
  return 'transfer';
}

function probeLabel(probeType) {
  if (probeType === 'error_spot') return 'detección de error';
  if (probeType === 'transfer') return 'transferencia a caso nuevo';
  return 'aplicación';
}

function extractMainNumber(text = '') {
  const m = String(text ?? '').replace(',', '.').match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

function numbersMatch(a, b, tol = 0.01) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isFinite(na) || !Number.isFinite(nb)) return false;
  return Math.abs(na - nb) <= tol;
}

function coerceNumericTarget(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function buildMockQuestion({ concepto, domainProfile, probeType, lastFlaw }) {
  const name = concepto?.name || 'este concepto';
  const flawLine = lastFlaw ? ` Antes fallaste en: "${lastFlaw}". Demuestra que ya lo corregiste.` : '';
  const byProfile = {
    quantitative: {
      application: `Aplica "${name}" a un caso concreto: si una función cambia y te doy un valor numérico, ¿cómo calcularías el resultado paso a paso (sin recitar la definición)?`,
      error_spot: `En un ejercicio de "${name}" un estudiante obtuvo un signo/paso incorrecto. Explica qué error concreto pudo cometer y cómo lo detectarías.`,
      transfer: `Usa "${name}" en un caso borde o situación nueva (no el ejemplo típico de clase). ¿Cómo resolverías y qué verificarías?`,
    },
    procedural_code: {
      application: `Para "${name}", predice la salida paso a paso de un ejemplo corto (trace) sin definir el concepto en abstracto.`,
      error_spot: `Imagina un bug sutil relacionado con "${name}". ¿Qué línea/condición revisarías y por qué?`,
      transfer: `Si cambias una condición clave en un ejemplo de "${name}", ¿cómo cambia el resultado? Explica el efecto concreto.`,
    },
    argumentative: {
      application: `Aplica la idea de "${name}" a un caso inédito y justifica tu conclusión.`,
      error_spot: `Detecta una falla lógica en un argumento que aparenta usar "${name}" pero lo aplica mal. ¿Cuál es el fallo?`,
      transfer: `Da un contraejemplo o límite donde "${name}" no se cumple igual y explica por qué.`,
    },
    factual_systems: {
      application: `Si falla un componente clave dentro de "${name}", ¿qué ocurre después y por qué (cadena causa-efecto)?`,
      error_spot: `Un estudiante explica "${name}" pero confunde una relación causa-efecto. Da un ejemplo de ese error y corrígelo.`,
      transfer: `En un escenario nuevo relacionado con "${name}", ¿qué variable cambiarías para evitar una falla y qué efecto tendría?`,
    },
  };
  const profile = byProfile[domainProfile] || byProfile.quantitative;
  const question = (profile[probeType] || profile.application) + flawLine;
  return {
    question,
    probe_type: probeType,
    expected_focus: `Evidencia de ${probeLabel(probeType)} en perfil ${domainProfile}`,
    verification_hint: 'La respuesta debe mostrar aplicación concreta y no solo definición.',
    expected_answer: null,
    numeric_target: null,
    solution_steps: null,
  };
}

function evidenceAfterVerdict(evidence, probeType, verdict) {
  const e = normalizeEvidence(evidence);
  if (verdict === 'correct') {
    if (probeType === 'application') e.application_passed = true;
    if (probeType === 'error_spot') e.error_spot_passed = true;
    if (probeType === 'transfer') e.transfer_passed = true;
  }
  return e;
}

function masteryScoreFromEvidence(evidence, uncertainty) {
  const e = normalizeEvidence(evidence);
  const passed = [e.application_passed, e.error_spot_passed, e.transfer_passed].filter(Boolean).length;
  const base = 0.2 + passed * 0.25; // 0.2,0.45,0.7,0.95
  const bonus = Math.max(0, 0.1 * (1 - Math.min(1, Math.max(0, uncertainty))));
  return Math.min(1, Number((base + bonus).toFixed(2)));
}

export function computeNextAction({ verdict, evidence, sessionTurns, hasPostJump }) {
  const e = normalizeEvidence(evidence);
  const passedCount = [e.application_passed, e.error_spot_passed, e.transfer_passed].filter(Boolean).length;

  if (sessionTurns >= 4) return 'cap_reached';
  if (verdict === 'wrong') return 'jump_prerequisite';
  if (verdict === 'partial') return 'probe_deeper';

  // correct
  if (passedCount >= 2) return 'mark_mastered';
  return 'probe_deeper';
}

function boardDependentQuote(quote = '') {
  const q = normalizeForMatch(quote);
  if (!q) return false;
  return /\b(esta expresion|estas expresiones|esta grafica|este grafico|como vemos aqui|como se ve aqui|aqui vemos|en la pizarra|en el dibujo|esta figura|este triangulo|este cuadro|lo de arriba|lo de abajo)\b/.test(q);
}

function difficultyRules(level = 'universitario') {
  if (level === 'preuniversitario_uni' || level === 'universitario') {
    return [
      'PROHIBIDO hacer preguntas elementales de colegio (ej. triángulo rectángulo de 30°/60° con hipotenusa 10, hallar el cateto opuesto básico o definiciones triviales).',
      'Formula preguntas que exijan manipular expresiones, identificar restricciones/dominios, aplicar identidades o detectar errores algebraicos/trigonométricos acordes al nivel de la clase.',
      'Evita datos numéricos "de juguete" desconectados del tema; prioriza manipulación simbólica, condiciones de validez, equivalencias o análisis de un paso errado.',
    ];
  }
  if (level === 'basico') {
    return ['Usa un caso concreto y simple, pero que aún requiera aplicar el concepto (no solo repetir definición).'];
  }
  return ['Ajusta la dificultad al nivel universitario estándar del tema.'];
}

export async function generarPregunta(
  concepto,
  prerrequisito = null,
  domainProfile = 'quantitative',
  evidence = DEFAULT_EVIDENCE,
  lastFlaw = null,
  probeType = null,
  options = {}
) {
  const chosenProbe = pickProbeType(evidence, probeType);
  const rubric = DOMAIN_RUBRICS[domainProfile] || DOMAIN_RUBRICS.quantitative;
  const difficultyLevel = String(options?.difficultyLevel || 'universitario');
  const lessonTitle = String(options?.lessonTitle || '');
  const contextChunks = String(options?.contextChunks || '').replace(/\s+/g, ' ').trim().slice(0, 1800);
  const quote = String(concepto?.exact_quote || '');
  const visualOcr = String(concepto?.visual_ocr || '').trim();
  const boardDependent = !visualOcr && boardDependentQuote(quote);

  // Mock/fallback determinista
  if (!openaiKey && !(geminiKey && ai)) {
    return buildMockQuestion({ concepto, domainProfile, probeType: chosenProbe, lastFlaw });
  }

  const system = 'Eres un tutor agéntico. Generas UNA sola pregunta de verificación de dominio. Responde SOLO JSON válido.';
  const user = `Perfil de dominio: ${domainProfile}
Nivel de dificultad del curso: ${difficultyLevel}
Título de la lección: ${lessonTitle || 'N/A'}
Rúbrica del perfil:
- ${rubric.rules.join('\n- ')}

Concepto objetivo: ${concepto?.name || ''}
Cita literal del concepto (transcripción): ${quote || 'N/A'}
Contexto real de la clase alrededor del concepto (±90s, fuente de verdad): ${contextChunks || 'N/A'}
Prerrequisito (si existe): ${prerrequisito?.name || 'N/A'}
Evidencia actual: ${JSON.stringify(normalizeEvidence(evidence))}
Último error detectado (last_flaw): ${lastFlaw || 'null'}
Tipo de prueba solicitado (debe priorizarse si falta evidencia): ${chosenProbe}

Devuelve SOLO JSON:
{
  "question": "string",
  "probe_type": "application|error_spot|transfer",
  "expected_focus": "string",
  "verification_hint": "string",
  "expected_answer": "respuesta correcta esperada (string o number)",
  "numeric_target": null,
  "solution_steps": "1-2 líneas con pasos de solución (breve)"
}

Reglas:
- La pregunta debe exigir demostración de dominio (no definición literal/mnemotecnia).
- Usa el CONTEXTO REAL de la clase y la cita; no inventes un escenario ajeno al nivel/tema.
- Si hay last_flaw, la pregunta debe comprobar explícitamente si el alumno superó ese error.
- probe_type debe ser uno que aún falte en evidence cuando sea posible.
- Si la pregunta tiene respuesta numérica clara, pon numeric_target como número (no string) y expected_answer con ese valor; si no, numeric_target debe ser null.
- solution_steps debe ser corto (1-2 líneas) y verificable.
${difficultyRules(difficultyLevel).map((r) => `- ${r}`).join('\n')}
${boardDependent ? `- La cita depende de la pizarra/figura ("estas expresiones", "como vemos aquí", etc.) y NO hay visual_ocr. NO inventes un problema verbal desligado: formula una pregunta conceptual/operativa basada en el nombre del concepto y el CONTEXTO REAL de la clase.` : ''}`;

  try {
    let parsed;
    if (openaiKey) {
      parsed = await callOpenAIJSON({ system, user });
    } else {
      const response = await ai.models.generateContent({
        model: geminiModel,
        contents: [{ role: 'user', parts: [{ text: `${system}\n\n${user}` }] }],
        config: { responseMimeType: 'application/json' },
      });
      parsed = JSON.parse(response.text || '{}');
    }

    const probe = ['application', 'error_spot', 'transfer'].includes(parsed.probe_type) ? parsed.probe_type : chosenProbe;
    const numericTarget = coerceNumericTarget(parsed.numeric_target);
    const expectedAnswer = (parsed.expected_answer ?? (numericTarget !== null ? numericTarget : null));
    return {
      question: String(parsed.question || buildMockQuestion({ concepto, domainProfile, probeType: chosenProbe, lastFlaw }).question),
      probe_type: probe,
      expected_focus: String(parsed.expected_focus || `Evidencia de ${probeLabel(probe)}`),
      verification_hint: String(parsed.verification_hint || 'Responde con aplicación concreta.'),
      expected_answer: expectedAnswer,
      numeric_target: numericTarget,
      solution_steps: parsed.solution_steps ? String(parsed.solution_steps) : null,
    };
  } catch (err) {
    console.warn('[aiService] generarPregunta falló, usando mock:', err.message);
    return { ...buildMockQuestion({ concepto, domainProfile, probeType: chosenProbe, lastFlaw }), mode_fallback: 'mock' };
  }
}

export async function evaluarTurnoAgentico({
  concepto,
  prerrequisito = null,
  domainProfile = 'quantitative',
  question,
  probeType = 'application',
  studentAnswer,
  evidence = DEFAULT_EVIDENCE,
  sessionTurns = 0,
  hasPostJump = false,
  expectedAnswer = null,
  numericTarget = null,
  solutionSteps = null,
}) {
  const e = normalizeEvidence(evidence);
  const rubric = DOMAIN_RUBRICS[domainProfile] || DOMAIN_RUBRICS.quantitative;

  const expectedClaim = (numericTarget !== null && numericTarget !== undefined)
    ? String(numericTarget)
    : (expectedAnswer != null && String(expectedAnswer).trim() !== '' ? String(expectedAnswer) : null);
  const studentClaimNum = extractMainNumber(studentAnswer);
  const numericMatch = (numericTarget !== null && numericTarget !== undefined)
    ? numbersMatch(studentClaimNum, numericTarget, 0.01)
    : null;

  // Mock determinista (fallback)
  const mockEval = () => {
    const keywords = expectedKeywords(concepto?.name || '');
    const { hits, total } = keywordScore(studentAnswer, keywords);
    const ratio = total ? hits / total : 0;
    let verdict = 'wrong';
    if (numericMatch === true) verdict = 'correct';
    else if (numericMatch === false) verdict = 'wrong';
    else if (ratio >= 0.6 && normalize(studentAnswer).length > 10) verdict = 'correct';
    else if (ratio >= 0.25) verdict = 'partial';

    const eAfter = evidenceAfterVerdict(e, probeType, verdict);
    const nextAction = computeNextAction({ verdict, evidence: eAfter, sessionTurns: sessionTurns + 1, hasPostJump });
    const nextProbe = pickProbeType(eAfter, probeType === 'application' ? 'error_spot' : (probeType === 'error_spot' ? 'transfer' : 'transfer'));
    const detectedFlaw = verdict === 'correct' ? null : `No demostró ${probeLabel(probeType)} de "${concepto?.name || 'el concepto'}" con suficiente precisión.`;
    const studentClaim = studentClaimNum !== null ? String(studentClaimNum) : String(studentAnswer || '').slice(0, 120);
    const expectedClaimText = expectedClaim ?? 'criterio de dominio aplicado al concepto';
    const feedback = verdict === 'correct'
      ? (numericMatch === true
          ? `Correcto: tu respuesta (${studentClaim}) coincide con el valor esperado (${expectedClaimText}).`
          : `Bien: demostraste ${probeLabel(probeType)} sobre "${concepto?.name}".`)
      : (numericMatch === false
          ? `Incorrecto: tu respuesta (${studentClaim}) no coincide con el valor esperado (${expectedClaimText}).`
          : `Aún falta evidencia de ${probeLabel(probeType)}. ${detectedFlaw}`);

    return {
      student_claim: studentClaim,
      expected_claim: expectedClaimText,
      reasoning: numericMatch !== null
        ? `Comparación numérica determinista (tolerancia 0.01): ${numericMatch ? 'coincide' : 'no coincide'}.`
        : 'Evaluación heurística por evidencia de aplicación (sin objetivo numérico).',
      verdict,
      detected_flaw: detectedFlaw,
      feedback,
      next_action: nextAction,
      next_probe_type: nextProbe,
      followup_question: nextAction === 'probe_deeper'
        ? buildMockQuestion({ concepto, domainProfile, probeType: nextProbe, lastFlaw: detectedFlaw }).question
        : null,
      evidence: eAfter,
      uncertainty: nextAction === 'mark_mastered' ? 0.15 : (verdict === 'correct' ? 0.35 : 0.8),
      mode: 'mock',
    };
  };

  if (!openaiKey && !(geminiKey && ai)) {
    return mockEval();
  }

  const system = 'Eres un evaluador agéntico de dominio. No aceptes mnemotecnias. Devuelve SOLO JSON válido.';
  const user = `Perfil de dominio: ${domainProfile}
Rúbrica:
- ${rubric.rules.join('\n- ')}

Concepto: ${concepto?.name || ''}
Cita/contexto: ${concepto?.exact_quote || ''}
Prerrequisito: ${prerrequisito?.name || 'N/A'}
Pregunta hecha: ${question}
Tipo de prueba (probe_type): ${probeType}
Respuesta del alumno: ${studentAnswer}
Respuesta esperada (referencia interna, NO mostrar al alumno): ${expectedClaim ?? 'null'}
Objetivo numérico (referencia interna, NO mostrar si no es necesario): ${numericTarget ?? 'null'}
Pasos de solución (referencia interna): ${solutionSteps ?? 'null'}
Evidencia previa: ${JSON.stringify(e)}
Turnos de sesión: ${sessionTurns}
hasPostJump: ${hasPostJump}

Decide si la respuesta demuestra dominio REAL según la rúbrica.
Primero extrae la afirmación/respuesta principal del alumno (student_claim) y la respuesta esperada (expected_claim). Si hay objetivo numérico, compáralos.

Devuelve SOLO JSON estricto EN ESTE ORDEN de claves:
{
  "student_claim": "string",
  "expected_claim": "string",
  "reasoning": "string",
  "verdict": "correct|partial|wrong",
  "detected_flaw": "string o null",
  "feedback": "explicación breve y directa",
  "next_action": "probe_deeper|jump_prerequisite|mark_mastered|cap_reached",
  "next_probe_type": "application|error_spot|transfer",
  "followup_question": "string o null"
}

Reglas de decisión:
- "correct" solo si hay evidencia concreta de dominio en la prueba pedida.
- Si verdict=correct y aún faltan evidencias, next_action="probe_deeper" con next_probe_type faltante.
- Si verdict="wrong" (o demuestra laguna base), next_action="jump_prerequisite".
- Si verdict="partial", next_action="probe_deeper" y followup_question debe atacar el detected_flaw.
- Si sessionTurns >= 3 (este turno sería >=4), next_action="cap_reached".
- Marca mark_mastered solo con evidencia suficiente (al menos 2 probes aprobados o dominio claro y consistente).
- NUNCA digas que un valor es incorrecto si "student_claim" coincide con "expected_claim".
- Si numeric_target no es null y student_claim coincide numéricamente con expected_claim (tolerancia 0.01), verdict debe ser "correct" en ese criterio numérico y el feedback debe ser coherente.`;

  try {
    let parsed;
    if (openaiKey) {
      parsed = await callOpenAIJSON({ system, user });
    } else {
      const response = await ai.models.generateContent({
        model: geminiModel,
        contents: [{ role: 'user', parts: [{ text: `${system}\n\n${user}` }] }],
        config: { responseMimeType: 'application/json' },
      });
      parsed = JSON.parse(response.text || '{}');
    }

    let verdict = ['correct', 'partial', 'wrong'].includes(parsed.verdict) ? parsed.verdict : 'wrong';
    const studentClaim = String(parsed.student_claim ?? (studentClaimNum !== null ? String(studentClaimNum) : String(studentAnswer || '').slice(0, 120)));
    let expectedClaimOut = String(parsed.expected_claim ?? (expectedClaim ?? 'criterio de dominio aplicado al concepto'));
    let reasoning = String(parsed.reasoning ?? '');

    // Guardia determinista numérica: si hay objetivo numérico, la coincidencia manda.
    if (numericMatch === true) {
      verdict = 'correct';
      expectedClaimOut = String(numericTarget);
      if (!reasoning) reasoning = 'Coincidencia numérica verificada en código (tolerancia 0.01).';
    } else if (numericMatch === false) {
      // No forzamos "wrong" si el modelo considera parcial por procedimiento, pero evitamos contradicción "incorrecto si coincide"
      // y reforzamos el claim esperado.
      expectedClaimOut = String(numericTarget);
      if (!reasoning) reasoning = 'No coincide con el objetivo numérico verificado en código (tolerancia 0.01).';
    }

    const eAfter = evidenceAfterVerdict(e, probeType, verdict);
    let nextAction = ['probe_deeper', 'jump_prerequisite', 'mark_mastered', 'cap_reached'].includes(parsed.next_action)
      ? parsed.next_action
      : computeNextAction({ verdict, evidence: eAfter, sessionTurns: sessionTurns + 1, hasPostJump });
    // Forzar consistencia de seguridad
    const computed = computeNextAction({ verdict, evidence: eAfter, sessionTurns: sessionTurns + 1, hasPostJump });
    if (sessionTurns + 1 >= 4) nextAction = 'cap_reached';
    if (verdict === 'wrong' && nextAction === 'mark_mastered') nextAction = 'jump_prerequisite';
    if (computed === 'cap_reached') nextAction = 'cap_reached';

    const nextProbe = ['application', 'error_spot', 'transfer'].includes(parsed.next_probe_type)
      ? parsed.next_probe_type
      : pickProbeType(eAfter, probeType === 'application' ? 'error_spot' : 'transfer');

    const detectedFlaw = parsed.detected_flaw ? String(parsed.detected_flaw) : (verdict === 'correct' ? null : `Falta evidencia de ${probeLabel(probeType)}.`);
    let followupQuestion = parsed.followup_question ? String(parsed.followup_question) : null;
    if (nextAction === 'probe_deeper' && !followupQuestion) {
      followupQuestion = buildMockQuestion({ concepto, domainProfile, probeType: nextProbe, lastFlaw: detectedFlaw }).question;
    }
    if (nextAction !== 'probe_deeper') followupQuestion = null;

    const uncertainty = verdict === 'correct' ? (nextAction === 'mark_mastered' ? 0.15 : 0.35) : (verdict === 'partial' ? 0.55 : 0.85);

    let feedback = String(parsed.feedback || (verdict === 'correct' ? 'Respuesta correcta.' : 'Respuesta insuficiente.'));
    // Guardia final anti-contradicción numérica
    if (numericMatch === true) {
      feedback = `Correcto: tu respuesta (${studentClaimNum ?? studentClaim}) coincide con el valor esperado (${numericTarget}).`;
    }

    return {
      student_claim: studentClaim,
      expected_claim: expectedClaimOut,
      reasoning,
      verdict,
      detected_flaw: detectedFlaw,
      feedback,
      next_action: nextAction,
      next_probe_type: nextProbe,
      followup_question: followupQuestion,
      evidence: eAfter,
      uncertainty,
      mode: openaiKey ? 'openai' : 'gemini',
    };
  } catch (err) {
    console.warn('[aiService] evaluarTurnoAgentico falló, usando mock:', err.message);
    const m = mockEval();
    return { ...m, mode: 'mock-fallback', warning: err.message };
  }
}

// Compatibilidad: evaluación simple (legacy)
export async function evaluateAnswer({ question, studentAnswer, conceptName, domainProfile = 'quantitative' }) {
  // Mantiene formato simple para compatibilidad, pero por defecto usa el evaluador agentico en una sola pasada.
  const r = await evaluarTurnoAgentico({
    concepto: { name: conceptName },
    prerrequisito: null,
    domainProfile,
    question,
    probeType: 'application',
    studentAnswer,
    evidence: DEFAULT_EVIDENCE,
    sessionTurns: 0,
    hasPostJump: false,
  });
  return {
    mode: r.mode || mode(),
    is_correct: r.verdict === 'correct',
    verdict: r.verdict,
    feedback: r.feedback,
    detected_flaw: r.detected_flaw,
    next_action: r.next_action,
    next_probe_type: r.next_probe_type,
    followup_question: r.followup_question,
    evidence: r.evidence,
    uncertainty: r.uncertainty,
  };
}
