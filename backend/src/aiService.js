import { llm } from './llm.js';

export const mode = () => llm.mode;

// Sin modelo local no se transcribe: nunca se inventa texto.
export async function transcribirAudioConWhisper(buffer, filename, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('El archivo de audio está vacío.');
  }
  return llm.transcribe(buffer, filename, mimeType);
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

// ---------------------------------------------------------------------------
// Validación literal de evidencias: la cita debe estar, palabra por palabra, en
// los fragmentos citados. Solo se ignoran mayúsculas, tildes, espacios y la
// puntuación de la frase. Los símbolos se conservan: "x > 0" no es "x < 0".
// ---------------------------------------------------------------------------
const MIN_QUOTE_WORDS = 4;

const wordKey = (word) => word
  .toLowerCase()
  .normalize('NFD')
  .replace(/(\p{L})[\u0300-\u0302\u0308]/gu, '$1') // tildes y diéresis; la ñ y "≠" se conservan
  .normalize('NFC')
  .replace(/^[¿¡"“”«»'‘’]+|[.,;:?…"“”«»’]+$/g, '');

const toWords = (text) => String(text || '')
  .split(/\s+/)
  .map((raw) => ({ raw, key: wordKey(raw) }))
  .filter((w) => w.key);

// Palabras originales de un fragmento, cada una con el segundo de su subtítulo.
function chunkWords(chunk, chunkId) {
  const tag = (text, sec) => toWords(text).map((w) => ({ ...w, sec: Math.max(0, Math.floor(Number(sec) || 0)), chunkId }));
  const whole = tag(chunk.content ?? chunk.text, chunk.start_sec);
  const fine = (Array.isArray(chunk.items) ? chunk.items : []).flatMap((it) => tag(it.text, it.start_sec));
  // Los subtítulos finos solo valen si son exactamente el texto del fragmento.
  return fine.map((w) => w.key).join(' ') === whole.map((w) => w.key).join(' ') ? fine : whole;
}

/**
 * Valida la cita contra los fragmentos citados (chunk_id o chunk_ids consecutivos).
 * La cita y el timestamp devueltos salen de la transcripción, nunca del modelo.
 * Devuelve null si la cita no se puede localizar ahí.
 */
export function resolverYValidarTimestamp(conceptoLLM = {}, chunks = []) {
  const name = String(conceptoLLM.name || conceptoLLM.nombre || 'Concepto');
  const quote = String(conceptoLLM.exact_quote || conceptoLLM.cita_audio || '');
  const reject = (reason) => {
    console.warn(`[evidencia] "${name}" -> DESCARTADO (${reason}). quote="${quote.slice(0, 80)}"`);
    return null;
  };

  const ids = chunks.map((ch, i) => String(ch.id ?? ch.chunk_id ?? `C${i}`));
  const cited = [...new Set([].concat(conceptoLLM.chunk_ids ?? conceptoLLM.chunk_id ?? []).map(String))];
  const positions = cited.map((id) => ids.indexOf(id)).sort((a, b) => a - b);
  if (!positions.length || positions[0] < 0) return reject('no cita fragmentos existentes');
  if (positions.at(-1) - positions[0] !== positions.length - 1) return reject('los fragmentos citados no son consecutivos');

  const needle = toWords(quote).map((w) => w.key);
  if (needle.length < MIN_QUOTE_WORDS) return reject(`cita de menos de ${MIN_QUOTE_WORDS} palabras`);

  const source = positions.flatMap((p) => chunkWords(chunks[p], ids[p]));
  const at = source.findIndex((_, i) => needle.every((key, j) => source[i + j]?.key === key));
  if (at < 0) return reject('la cita no aparece literal en los fragmentos citados');

  return {
    name,
    chunk_id: source[at].chunkId,
    exact_quote: source.slice(at, at + needle.length).map((w) => w.raw).join(' '),
    visual_ocr: null, // no se analiza imagen: no hay nada que describir
    timestamp_sec: source[at].sec,
    evidence_type: conceptoLLM.evidence_type || null,
  };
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
    chunk_ids: Array.isArray(raw.chunk_ids) && raw.chunk_ids.length ? raw.chunk_ids.map(String) : undefined,
    exact_quote: String(raw.exact_quote || raw.cita_audio || raw.quote || '').trim(),
    evidence_type: EVIDENCE_TYPES.has(evidenceType) ? evidenceType : null,
  };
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
    chunk_ids: undefined,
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
  const extractionRules = `Reglas IMPORTANTES:
- Devuelve solo los conceptos que la transcripción respalde: pueden ser cero, uno o muchos. No rellenes.
- Revisa toda la transcripción, no solo el inicio.
- NO devuelvas timestamp_sec.
- Para cada concepto devuelve chunk_ids: el bloque, o los bloques consecutivos, donde el profesor REALMENTE lo explica.
- Ignora menciones breves en la introducción, agenda o saludo inicial. Elige el bloque donde el concepto se explica de verdad.
- exact_quote debe ser una frase literal COPIADA de esos bloques (al menos 4 palabras, misma lengua). NO traduzcas, NO parafrasees, NO corrijas.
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
      "chunk_ids": ["C1", "C2"],
      "exact_quote": "frase literal copiada de esos bloques",
      "evidence_type": "definition|demonstration|example|result|announcement"
    }
  ]
}
${extractionRules}`;

  const parsed = await llm.completeJSON({
    system: 'Eres un asistente que extrae conceptos pedagógicos de clases. Usa SOLO la transcripción proporcionada. Responde SOLO JSON válido. No inventes citas.',
    user: promptUser,
  });
  const usedMode = llm.mode;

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

  // Validación en código: la cita debe estar literal en los fragmentos que el modelo citó.
  const conceptosBase = filteredRaw.map((c) => resolverYValidarTimestamp(c, chunks)).filter(Boolean);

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
  console.log(`[extract] mode=${usedMode} chunks=${chunks.length} raw=${rawConceptos.length} validos=${conceptos.length} reanchored=${anchorReanchored} dropped=${anchorDescartados.length} warnings=${anchorWarnings.length}`);
  return {
    mode: usedMode,
    resumen: String(parsed?.resumen || ''),
    conceptos,
    warning: conceptos.length ? null : 'No se encontraron conceptos con evidencia literal en la transcripción.',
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

  if (!llm.available) return { relations: [], mode: 'deterministic' };
  const parsed = await llm.completeJSON({ system, user });
  const usedMode = llm.mode;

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
  throw new Error('indexarClaseYouTube requiere transcriptChunks reales. Usa extraerConceptos().');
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
  if (!llm.available) {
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
    const parsed = await llm.completeJSON({ system, user });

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

  if (!llm.available) {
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
    const parsed = await llm.completeJSON({ system, user });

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
      mode: llm.mode,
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
