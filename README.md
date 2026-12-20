# AulaTrace (MVP)

AulaTrace diagnostica brechas de aprendizaje entre clases grabadas. MVP con:
- **Extensión Chrome (MV3 + Side Panel)** para indexar la clase actual de YouTube, evaluar al estudiante y saltar al minuto exacto donde se explicó el prerrequisito.
- **Backend Node.js/Express** (puerto `3003`) con endpoints de ingesta, grafo, pregunta, evaluación y reevaluación.
- **PostgreSQL + pgvector** (Docker, puerto host `5433`) con esquema de cursos/lecciones/conceptos/aristas/mastery.
- **Modo MOCK determinista** (sin `GEMINI_API_KEY`) para que funcione end-to-end. El adaptador Gemini queda listo para activarse con la clave.

> **Nota de puertos (conflictos detectados en tu máquina):**  
> - `5432` ya estaba ocupado, así que Docker expone Postgres en **`5433`** (`5433:5432`).  
> - Se dejó el backend en **`3003`** por defecto (configurable con `PORT`). La extensión apunta a `http://localhost:3003`.

## Estructura

```text
forgehacks/
├─ docker-compose.yml
├─ README.md
├─ db/
│  └─ schema.sql
├─ mock/
│  └─ mock_curso.json
├─ backend/
│  ├─ package.json
│  ├─ .env.example
│  └─ src/
│     ├─ server.js
│     ├─ db.js
│     ├─ aiService.js
│     └─ seed.js
└─ extension/
   ├─ manifest.json
   ├─ background.js
   ├─ content.js
   ├─ sidepanel.html
   ├─ sidepanel.css
   └─ sidepanel.js
```

## 1) Levantar PostgreSQL (Docker)

Desde la raíz del proyecto:

```bash
cd /home/luism/Documents/projects/forgehacks
docker compose up -d
```

Verifica que esté saludable:

```bash
docker compose ps
```

## 2) Aplicar el schema

```bash
cd /home/luism/Documents/projects/forgehacks
docker compose exec -T postgres psql -U postgres -d aulatrace < db/schema.sql
```

(Alternativa si prefieres desde host con psql instalado: `psql postgres://postgres:postgres@localhost:5433/aulatrace -f db/schema.sql`)

## 3) Configurar y levantar el backend

```bash
cd /home/luism/Documents/projects/forgehacks/backend
cp .env.example .env
npm install
npm run seed
npm run dev
```

- Backend: `http://localhost:3003`
- Health: `http://localhost:3003/health`
- El seed es **idempotente** (puedes correrlo varias veces sin duplicar).

### Activar Gemini (cuando tengas la clave)
En `backend/.env` descomenta y define:

```env
GEMINI_API_KEY=tu_api_key_aqui
GEMINI_MODEL=gemini-2.0-flash
```

Reinicia el backend. `aiService.js` detecta la key automáticamente:
- Sin key: modo `mock` (determinista, por palabras clave).
- Con key: usa `@google/genai` con `fileData.fileUri` (YouTube URL) y salida JSON estructurada (`resumen`, `conceptos[]`).

## 4) Cargar la extensión en Chrome

1. Abre `chrome://extensions`
2. Activa **Developer mode** (arriba a la derecha)
3. Click en **Load unpacked**
4. Selecciona la carpeta: `/home/luism/Documents/projects/forgehacks/extension`
5. Fija la extensión (opcional) y haz click en el ícono **AulaTrace** para abrir el Side Panel.

## 5) Flujo de prueba (manual, en Chrome)

1. Abre un video de YouTube (por ejemplo el de la Clase 1):  
   `https://www.youtube.com/watch?v=WUvTyaaNkzM`
2. Abre el Side Panel de **AulaTrace**.
3. Click en **"Indexar clase actual"** → verás confirmación (modo mock, conceptos/aristas creadas).
4. Observa el bloque **Estado del curso** (nodos gris/rojo/verde según `student_mastery`).
5. Click en **"Evaluarme"** → aparece una pregunta conceptual.
6. Responde algo incorrecto (ej: "no se") y pulsa **"Enviar respuesta"**.
7. Aparece la tarjeta **Brecha detectada** con el prerrequisito (`Derivada como pendiente`), cita, OCR y el botón **"Ir al minuto MM:SS de la Clase X"**.
8. Click en **"Ir al minuto..."**:
   - Si ya estás en ese video: el content script hace `video.currentTime = 165` y `play()`.
   - Si es otro video: abre/enfoca una pestaña con `&t=165s`.
9. En **Re-evaluación**, responde correctamente (ej: "la derivada es la pendiente de la recta tangente en un punto de la curva") y envía.
10. Al aprobar, el grafo se recarga y el nodo pasa a **verde (mastered)**.

## 6) Prueba rápida por API (curl)

Con el backend corriendo:

```bash
# Health
curl -s http://localhost:3003/health

# Grafo del curso demo
curl -s http://localhost:3003/courses/11111111-1111-1111-1111-111111111111/graph

# Pregunta de la lección 2 (Regla de la cadena)
curl -s http://localhost:3003/lessons/22222222-2222-2222-2222-222222222222/question

# Evaluación con respuesta incorrecta (debe marcar prerrequisito como weak y devolver gap)
curl -s -X POST http://localhost:3003/evaluate \
  -H 'Content-Type: application/json' \
  -d '{
    "concept_id":"33333333-3333-3333-3333-333333333333",
    "question":"Explica la regla de la cadena",
    "student_answer":"no se"
  }'

# Reevaluación correcta del prerrequisito (debe pasar a mastered)
curl -s -X POST http://localhost:3003/reevaluate \
  -H 'Content-Type: application/json' \
  -d '{
    "concept_id":"33333333-3333-3333-3333-333333333331",
    "question":"Como explicarias la derivada como pendiente?",
    "student_answer":"la derivada es la pendiente de la recta tangente a la curva en un punto"
  }'

# Ver grafo actualizado (prerrequisito en verde/mastered)
curl -s http://localhost:3003/courses/11111111-1111-1111-1111-111111111111/graph
```

## Datos demo (mock)

- Curso: `Cálculo I - Demo` (`11111111-1111-1111-1111-111111111111`)
- Lección 1: `Derivadas: intuición y definición` — `https://www.youtube.com/watch?v=WUvTyaaNkzM`
  - Concepto: **Derivada como pendiente** (165s)
  - Concepto: **Límite del cociente incremental** (95s)
- Lección 2: `Regla de la cadena y aplicaciones` — `https://www.youtube.com/watch?v=YG15m2VwSjA`
  - Concepto: **Regla de la cadena** (410s)
- Arista: `Derivada como pendiente` -> `Regla de la cadena`

## Notas

- El modo mock evalúa por palabras clave (determinista) para no depender de IA.
- `POST /courses/:id/ingest` es idempotente por curso+URL+orden y también reusa conceptos por (lección, nombre).
- La extensión incluye `localhost:3003` en `host_permissions`; por defecto usa `3003`.
