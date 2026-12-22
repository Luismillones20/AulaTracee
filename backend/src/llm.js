// Único punto de entrada para modelos de IA. AulaTrace no usa servicios externos.
// El adaptador local irá aquí y solo podrá hablar con este equipo (127.0.0.1).
import 'dotenv/config';

const provider = String(process.env.AI_PROVIDER || 'none').trim().toLowerCase();
if (provider !== 'none') {
  throw new Error(`AI_PROVIDER="${provider}" no está permitido. Solo se admite "none": AulaTrace no usa servicios externos de IA.`);
}

const unavailable = (what) => async () => {
  throw new Error(`${what} todavía no está disponible: el modelo local aún no está integrado. AulaTrace no usa servicios externos de IA.`);
};

export const llm = {
  available: false,
  mode: 'mock',
  completeJSON: unavailable('La indexación de clases nuevas'),
  transcribe: unavailable('La transcripción de audio'),
};
