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

/**
 * Resuelve timestamp determinísticamente usando chunks reales.
 * - Respeta chunk_id del LLM solo si la cita existe en ese chunk.
 * - Si no, busca la cita en todos los chunks y corrige chunk_id/timestamp.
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
      const startSec = Math.max(0, parseInt(chunk.start_sec ?? chunk.startSec ?? 0, 10));
      console.log(`[timestamp] "${name}" -> chunk=${requestedChunkId} start_sec=${startSec} matched=exact`);
      return { name, chunk_id: requestedChunkId, exact_quote: exactQuote, visual_ocr: visualOcr, timestamp_sec: startSec };
    }
  }

  // 2) Buscar en todos los chunks
  const found = findChunkByQuote(exactQuote, chunks);
  if (found && found.chunk) {
    const chunk = found.chunk;
    const cid = String(chunk._normId ?? chunk.id ?? chunk.chunk_id ?? 'C?');
    const startSec = Math.max(0, parseInt(chunk.start_sec ?? chunk.startSec ?? 0, 10));
    console.log(`[timestamp] "${name}" -> chunk=${cid} start_sec=${startSec} matched=search`);
    return { name, chunk_id: cid, exact_quote: exactQuote, visual_ocr: visualOcr, timestamp_sec: startSec };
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
    '--sub-lang', 'es,en,es.* ,en.*',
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
        // preferir es
        files.sort((a, b) => (a.includes('.es') ? -1 : 1) - (b.includes('.es') ? -1 : 1));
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

function chunkTranscriptItems(items = [], { targetChunkSec = 45 } = {}) {
  const cleaned = (items || [])
    .map((it) => {
      // youtube-transcript devuelve offset/duration en MILISEGUNDOS.
      // yt-dlp/VTT ya lo normalizamos a segundos antes de llegar aquí.
      let start = Number(it.start_sec ?? it.offset ?? 0);
      let dur = Number(it.duration ?? 0);
      let end = Number(it.end_sec ?? (start + dur));
      const looksMs = (start > 10000 || dur > 10000 || end > 10000); // > ~2.7h en segundos es raro; en ms es normal
      if (looksMs) {
        start = start / 1000;
        end = end / 1000;
      }
      return {
        start_sec: Math.max(0, Math.floor(start)),
        end_sec: Math.max(0, Math.floor(end)),
        text: String(it.text || '').replace(/\s+/g, ' ').trim(),
      };
    })
    .filter((it) => it.text);

  if (cleaned.length === 0) return [];

  const chunks = [];
  let buf = [];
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
      });
    }
    buf = [];
  };

  for (const it of cleaned) {
    if (buf.length === 0) chunkStart = it.start_sec;
    buf.push(it.text);
    chunkEnd = Math.max(chunkEnd, it.end_sec || it.start_sec);
    const duration = chunkEnd - chunkStart;
    const lastPunct = /[.!?]$/.test(it.text);
    if (duration >= targetChunkSec && (lastPunct || duration >= targetChunkSec + 15)) {
      flush();
    }
  }
  flush();
  return chunks;
}

export async function obtenerTranscripcionYouTube(videoUrl) {
  const videoId = extractYouTubeVideoId(videoUrl);
  if (!videoId) {
    const msg = `URL de YouTube inválida (no se pudo extraer videoId): ${videoUrl}`;
    console.error('[transcript] ' + msg);
    throw new Error(msg);
  }

  const errors = [];

  // 1) youtube-transcript (sin forzar idioma)
  try {
    const mod = await import('youtube-transcript');
    const YoutubeTranscript = mod.YoutubeTranscript || mod.default?.YoutubeTranscript || mod.default;
    if (!YoutubeTranscript?.fetchTranscript) throw new Error('youtube-transcript no expone fetchTranscript()');
    console.log(`[transcript] Intentando youtube-transcript (auto) videoId=${videoId}`);
    const items = await YoutubeTranscript.fetchTranscript(videoId);
    const chunks = chunkTranscriptItems(items);
    if (!chunks.length) throw new Error('youtube-transcript devolvió 0 items/chunks');
    const fullText = chunks.map((c) => c.content).join(' ');
    const maxSec = Math.max(...chunks.map((c) => c.end_sec || c.start_sec || 0));
    console.log(`[transcript] OK items=${items.length} max_sec=${maxSec} sample="${fullText.slice(0, 200).replace(/\s+/g, ' ')}"`);
    console.log(`[transcript] source=youtube-transcript(auto) videoId=${videoId} chunks=${chunks.length}`);
    return { source: 'youtube-transcript:auto', videoId, chunks, max_sec: maxSec, sample: fullText.slice(0, 200) };
  } catch (err) {
    const msg = err?.message || String(err);
    errors.push(`auto: ${msg}`);
    console.warn('[transcript] youtube-transcript auto falló:', msg);
  }

  // 2) reintentos con idioma forzado
  for (const lang of ['es', 'en']) {
    try {
      const mod = await import('youtube-transcript');
      const YoutubeTranscript = mod.YoutubeTranscript || mod.default?.YoutubeTranscript || mod.default;
      console.log(`[transcript] Intentando youtube-transcript lang=${lang} videoId=${videoId}`);
      const items = await YoutubeTranscript.fetchTranscript(videoId, { lang });
      const chunks = chunkTranscriptItems(items);
      if (!chunks.length) throw new Error(`youtube-transcript(${lang}) devolvió 0 items/chunks`);
      const fullText = chunks.map((c) => c.content).join(' ');
      const maxSec = Math.max(...chunks.map((c) => c.end_sec || c.start_sec || 0));
      console.log(`[transcript] OK items=${items.length} max_sec=${maxSec} sample="${fullText.slice(0, 200).replace(/\s+/g, ' ')}"`);
      console.log(`[transcript] source=youtube-transcript(${lang}) videoId=${videoId} chunks=${chunks.length}`);
      return { source: `youtube-transcript:${lang}`, videoId, chunks, max_sec: maxSec, sample: fullText.slice(0, 200) };
    } catch (err) {
      const msg = err?.message || String(err);
      errors.push(`${lang}: ${msg}`);
      console.warn(`[transcript] youtube-transcript lang=${lang} falló:`, msg);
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

function normalizeConceptOutput(raw = {}) {
  return {
    name: String(raw.name || raw.nombre || 'Concepto').trim(),
    chunk_id: raw.chunk_id != null ? String(raw.chunk_id) : (raw.chunkId != null ? String(raw.chunkId) : null),
    exact_quote: String(raw.exact_quote || raw.cita_audio || raw.quote || '').trim(),
    visual_ocr: (raw.visual_ocr || raw.contenido_visual || raw.visual || '') ? String(raw.visual_ocr || raw.contenido_visual || raw.visual).trim() : null,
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
        });
      }
    }
  }
  return resolved;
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
- exact_quote debe ser una frase literal copiada textualmente del bloque elegido (substring real del bloque).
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
  // Validación determinista en código: la cita debe existir en la transcripción (chunk indicado o cualquier chunk)
  const conceptos = resolveConceptsDeterministically(rawConceptos, chunks, { strict: true });

  console.log(`[extract] mode=${usedMode} chunks=${chunks.length} raw=${rawConceptos.length} validos=${conceptos.length}`);
  if (conceptos.length === 0) {
    throw new Error('El LLM no devolvió conceptos con citas verificables en la transcripción real (todos fueron descartados por validación).');
  }

  return {
    mode: usedMode,
    resumen: String(parsed?.resumen || ''),
    conceptos,
    chunks_used: chunks.length,
  };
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

export async function generarPregunta(concepto, prerrequisito = null, domainProfile = 'quantitative', evidence = DEFAULT_EVIDENCE, lastFlaw = null, probeType = null) {
  const chosenProbe = pickProbeType(evidence, probeType);
  const rubric = DOMAIN_RUBRICS[domainProfile] || DOMAIN_RUBRICS.quantitative;

  // Mock/fallback determinista
  if (!openaiKey && !(geminiKey && ai)) {
    return buildMockQuestion({ concepto, domainProfile, probeType: chosenProbe, lastFlaw });
  }

  const system = 'Eres un tutor agéntico. Generas UNA sola pregunta de verificación de dominio. Responde SOLO JSON válido.';
  const user = `Perfil de dominio: ${domainProfile}
Rúbrica del perfil:
- ${rubric.rules.join('\n- ')}

Concepto objetivo: ${concepto?.name || ''}
Cita/contexto: ${concepto?.exact_quote || ''}
Prerrequisito (si existe): ${prerrequisito?.name || 'N/A'}
Evidencia actual: ${JSON.stringify(normalizeEvidence(evidence))}
Último error detectado (last_flaw): ${lastFlaw || 'null'}
Tipo de prueba solicitado (debe priorizarse si falta evidencia): ${chosenProbe}

Devuelve SOLO JSON:
{
  "question": "string",
  "probe_type": "application|error_spot|transfer",
  "expected_focus": "string",
  "verification_hint": "string"
}

Reglas:
- La pregunta debe exigir demostración de dominio (no definición literal/mnemotecnia).
- Si hay last_flaw, la pregunta debe comprobar explícitamente si el alumno superó ese error.
- probe_type debe ser uno que aún falte en evidence cuando sea posible.`;

  try {
    if (openaiKey) {
      const parsed = await callOpenAIJSON({ system, user });
      const probe = ['application', 'error_spot', 'transfer'].includes(parsed.probe_type) ? parsed.probe_type : chosenProbe;
      return {
        question: String(parsed.question || buildMockQuestion({ concepto, domainProfile, probeType: chosenProbe, lastFlaw }).question),
        probe_type: probe,
        expected_focus: String(parsed.expected_focus || `Evidencia de ${probeLabel(probe)}`),
        verification_hint: String(parsed.verification_hint || 'Responde con aplicación concreta.'),
      };
    }

    // Gemini (standby)
    const response = await ai.models.generateContent({
      model: geminiModel,
      contents: [{ role: 'user', parts: [{ text: `${system}\n\n${user}` }] }],
      config: { responseMimeType: 'application/json' },
    });
    const parsed = JSON.parse(response.text || '{}');
    const probe = ['application', 'error_spot', 'transfer'].includes(parsed.probe_type) ? parsed.probe_type : chosenProbe;
    return {
      question: String(parsed.question || buildMockQuestion({ concepto, domainProfile, probeType: chosenProbe, lastFlaw }).question),
      probe_type: probe,
      expected_focus: String(parsed.expected_focus || `Evidencia de ${probeLabel(probe)}`),
      verification_hint: String(parsed.verification_hint || 'Responde con aplicación concreta.'),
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
}) {
  const e = normalizeEvidence(evidence);
  const rubric = DOMAIN_RUBRICS[domainProfile] || DOMAIN_RUBRICS.quantitative;

  // Mock determinista (fallback)
  const mockEval = () => {
    const keywords = expectedKeywords(concepto?.name || '');
    const { hits, total } = keywordScore(studentAnswer, keywords);
    const ratio = total ? hits / total : 0;
    let verdict = 'wrong';
    if (ratio >= 0.6 && normalize(studentAnswer).length > 10) verdict = 'correct';
    else if (ratio >= 0.25) verdict = 'partial';
    const eAfter = evidenceAfterVerdict(e, probeType, verdict);
    const nextAction = computeNextAction({ verdict, evidence: eAfter, sessionTurns: sessionTurns + 1, hasPostJump });
    const nextProbe = pickProbeType(eAfter, probeType === 'application' ? 'error_spot' : (probeType === 'error_spot' ? 'transfer' : 'transfer'));
    const detectedFlaw = verdict === 'correct' ? null : `No demostró ${probeLabel(probeType)} de "${concepto?.name || 'el concepto'}" con suficiente precisión.`;
    return {
      verdict,
      detected_flaw: detectedFlaw,
      feedback: verdict === 'correct'
        ? `Bien: demostraste ${probeLabel(probeType)} sobre "${concepto?.name}".`
        : `Aún falta evidencia de ${probeLabel(probeType)}. ${detectedFlaw}`,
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
Evidencia previa: ${JSON.stringify(e)}
Turnos de sesión: ${sessionTurns}
hasPostJump: ${hasPostJump}

Decide si la respuesta demuestra dominio REAL según la rúbrica.
Devuelve SOLO JSON estricto:
{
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
- Marca mark_mastered solo con evidencia suficiente (al menos 2 probes aprobados o dominio claro y consistente).`;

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

    const verdict = ['correct', 'partial', 'wrong'].includes(parsed.verdict) ? parsed.verdict : 'wrong';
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

    return {
      verdict,
      detected_flaw: detectedFlaw,
      feedback: String(parsed.feedback || (verdict === 'correct' ? 'Respuesta correcta.' : 'Respuesta insuficiente.')),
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
