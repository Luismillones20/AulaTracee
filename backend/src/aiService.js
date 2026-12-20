import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';

dotenv.config();

const apiKey = process.env.GEMINI_API_KEY;
const geminiModel = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;

export function mode() {
  return apiKey ? 'gemini' : 'mock';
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

function mockConceptsForLesson({ title = '', lessonOrder = 1, video_url = '' }) {
  // Determinista: si coincide con el curso demo, devolvemos los conceptos conocidos.
  if (lessonOrder === 1 || /derivad/i.test(title)) {
    return {
      resumen: 'Introducción a la derivada como pendiente de la recta tangente y su definición por límite.',
      conceptos: [
        {
          nombre: 'Derivada como pendiente',
          timestamp_sec: 165,
          cita_audio: 'La derivada en un punto es la pendiente de la recta tangente a la curva en ese punto.',
          contenido_visual: "f'(x) = lim(h->0) [f(x+h)-f(x)]/h  |  pendiente de la tangente",
        },
        {
          nombre: 'Límite del cociente incremental',
          timestamp_sec: 95,
          cita_audio: 'Para calcular la pendiente exacta usamos el límite cuando el incremento h se acerca a cero.',
          contenido_visual: 'h -> 0  =>  pendiente secante -> pendiente tangente',
        },
      ],
    };
  }
  if (lessonOrder === 2 || /cadena/i.test(title)) {
    return {
      resumen: 'Aplicación de la regla de la cadena para derivar funciones compuestas.',
      conceptos: [
        {
          nombre: 'Regla de la cadena',
          timestamp_sec: 410,
          cita_audio: 'La regla de la cadena dice que la derivada de una función compuesta es la derivada de la función externa por la derivada de la interna.',
          contenido_visual: "d/dx f(g(x)) = f'(g(x)) * g'(x)",
        },
      ],
    };
  }
  // Fallback genérico determinista
  const base = Math.max(30, (lessonOrder || 1) * 60);
  return {
    resumen: `Resumen mock de la lección ${lessonOrder}: ${title || video_url}`,
    conceptos: [
      {
        nombre: `Concepto clave lección ${lessonOrder}`,
        timestamp_sec: base,
        cita_audio: `Idea principal explicada en la lección ${lessonOrder}.`,
        contenido_visual: `Diagrama/slide del concepto principal (lección ${lessonOrder})`,
      },
    ],
  };
}

export async function indexarClaseYouTube({ youtubeUrl, lessonOrder, lessonTitle }) {
  if (!apiKey) {
    return { mode: 'mock', ...mockConceptsForLesson({ title: lessonTitle, lessonOrder, video_url: youtubeUrl }) };
  }

  const prompt = `Analiza esta clase de YouTube y devuelve SOLO JSON válido con esta estructura exacta:
{
  "resumen": "string",
  "conceptos": [
    {
      "nombre": "string",
      "timestamp_sec": 123,
      "cita_audio": "cita textual breve de lo dicho en clase",
      "contenido_visual": "texto/descripcion de lo visible en pantalla (OCR o descripcion)"
    }
  ]
}
Reglas: identifica 1 a 5 conceptos clave, timestamp_sec entero en segundos, sin markdown, sin texto extra.`;

  const response = await ai.models.generateContent({
    model: geminiModel,
    contents: [
      {
        role: 'user',
        parts: [
          { fileData: { fileUri: youtubeUrl, mimeType: 'video/mp4' } },
          { text: prompt },
        ],
      },
    ],
    config: { responseMimeType: 'application/json' },
  });

  const text = response.text || '{}';
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // intento de rescate simple
    const match = text.match(/\{[\s\S]*\}/);
    parsed = match ? JSON.parse(match[0]) : { resumen: '', conceptos: [] };
  }
  const conceptos = Array.isArray(parsed.conceptos) ? parsed.conceptos.map((c) => ({
    nombre: String(c.nombre || 'Concepto'),
    timestamp_sec: Math.max(0, parseInt(c.timestamp_sec || 0, 10)),
    cita_audio: String(c.cita_audio || ''),
    contenido_visual: String(c.contenido_visual || ''),
  })) : [];
  return { mode: 'gemini', resumen: String(parsed.resumen || ''), conceptos };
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

export async function evaluateAnswer({ question, studentAnswer, conceptName }) {
  if (!apiKey) {
    const keywords = expectedKeywords(conceptName);
    const { hits, total } = keywordScore(studentAnswer, keywords);
    const threshold = Math.max(1, Math.ceil(total * 0.4));
    const isCorrect = hits >= threshold && normalize(studentAnswer).length > 8;
    return {
      mode: 'mock',
      is_correct: isCorrect,
      feedback: isCorrect
        ? `Correcto. Tu respuesta menciona los elementos clave de "${conceptName}".`
        : `Aún falta precisión. Para "${conceptName}" intenta mencionar: ${keywords.slice(0, 4).join(', ')}.`,
    };
  }

  const prompt = `Eres un tutor de cálculo. Evalúa la respuesta del estudiante.
Concepto: ${conceptName}
Pregunta: ${question}
Respuesta del estudiante: ${studentAnswer}
Devuelve SOLO JSON válido: {"is_correct": true|false, "feedback": "breve y concreto en español"}`;
  try {
    const response = await ai.models.generateContent({
      model: geminiModel,
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      config: { responseMimeType: 'application/json' },
    });
    const parsed = JSON.parse(response.text || '{}');
    return { mode: 'gemini', is_correct: !!parsed.is_correct, feedback: String(parsed.feedback || '') };
  } catch (err) {
    // fallback seguro a mock si Gemini falla
    const keywords = expectedKeywords(conceptName);
    const { hits, total } = keywordScore(studentAnswer, keywords);
    const isCorrect = hits >= Math.max(1, Math.ceil(total * 0.4));
    return { mode: 'mock-fallback', is_correct: isCorrect, feedback: isCorrect ? 'Correcto (evaluación fallback).' : `Revisa el concepto "${conceptName}". (fallback por error de IA: ${err.message})` };
  }
}
