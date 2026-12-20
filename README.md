# AulaTrace — guía para desarrolladores

AulaTrace es un MVP para **diagnosticar brechas de aprendizaje entre clases grabadas**: indexa una clase de YouTube, construye un grafo de conceptos/prerrequisitos, evalúa al estudiante y lo lleva al minuto exacto donde se explicó el concepto base.

**No necesitas `GEMINI_API_KEY` para probarlo.** Todo funciona de principio a fin en **modo MOCK determinista**. El adaptador de Gemini ya está implementado y se activa automáticamente si agregas la clave.

---

## Requisitos

| Herramienta | Versión recomendada | Para qué |
|---|---|---|
| Git | cualquiera | clonar el repo |
| Docker + Docker Compose | v2 | PostgreSQL + pgvector |
| Node.js | 18+ (mejor 20 LTS) | backend |
| npm | incluido con Node | dependencias |
| Chrome | reciente | extensión MV3 + Side Panel |
| `psql` | opcional | solo si quieres consultar la DB desde host |

> No se necesita clave de IA, ni cuenta de Google, para el flujo mock.

---

## 1. Clonar y levantar todo (TL;DR)

Desde tu carpeta de proyectos:

```bash
git clone https://github.com/Luismillones20/AulaTracee.git
cd AulaTracee

docker compose up -d
docker compose exec -T postgres psql -U postgres -d aulatrace < db/schema.sql

cd backend
cp .env.example .env
npm install
npm run seed
npm run dev
```

En Windows PowerShell, el paso del schema sería:

```powershell
Get-Content db/schema.sql | docker compose exec -T postgres psql -U postgres -d aulatrace
```

Después de esto:

- Backend: **http://localhost:3003**
- Health check: **http://localhost:3003/health**
- PostgreSQL: **localhost:5433** ( usuario `postgres`, password `postgres`, DB `aulatrace` )

> **Puertos usados:** `3003` para el backend y `5433` para Postgres en el host. El `5432` estaba ocupado en el entorno original, por eso `docker-compose.yml` mapea `5433:5432`.

---

## 2. ¿Qué hace el seed?

`npm run seed` crea el curso demo con IDs fijos (para que todos vean lo mismo):

| Recurso | ID / dato |
|---|---|
| Curso | `Cálculo I - Demo` · `11111111-1111-1111-1111-111111111111` |
| Clase 1 | `https://www.youtube.com/watch?v=WUvTyaaNkzM` · orden `1` |
| Clase 2 | `https://www.youtube.com/watch?v=YG15m2VwSjA` · orden `2` |
| Concepto base | **Derivada como pendiente** · `165s` · Clase 1 |
| Concepto base | **Límite del cociente incremental** · `95s` · Clase 1 |
| Concepto dependiente | **Regla de la cadena** · `410s` · Clase 2 |
| Arista | `Derivada como pendiente` → `Regla de la cadena` |

El seed es **idempotente**: puedes correrlo varias veces sin duplicar datos.

```bash
cd backend
npm run seed
npm run seed   # se puede repetir
```

---

## 3. Probar la API sin Chrome

Con el backend corriendo, en otra terminal:

```bash
API=http://localhost:3003
COURSE=11111111-1111-1111-1111-111111111111
LESSON2=22222222-2222-2222-2222-222222222222
C_CHAIN=33333333-3333-3333-3333-333333333333
C_SLOPE=33333333-3333-3333-3333-333333333331

# 0) Debe responder mode=mock
curl -s "$API/health" | python3 -m json.tool

# 1) Grafo inicial: 3 nodos "unknown" y 1 arista
curl -s "$API/courses/$COURSE/graph" | python3 -m json.tool

# 2) Pregunta de la Clase 2: Regla de la cadena + prerrequisito Derivada
curl -s "$API/lessons/$LESSON2/question" | python3 -m json.tool

# 3) Evaluar MAL: debe devolver gap y marcar el prerrequisito como weak
curl -s -X POST "$API/evaluate" \
  -H 'Content-Type: application/json' \
  -d "{\"concept_id\":\"$C_CHAIN\",\"question\":\"Explica la regla de la cadena\",\"student_answer\":\"no se\"}" \
  | python3 -m json.tool

# 4) Re-evaluar BIEN el prerrequisito: debe pasar a mastered
curl -s -X POST "$API/reevaluate" \
  -H 'Content-Type: application/json' \
  -d "{\"concept_id\":\"$C_SLOPE\",\"question\":\"¿Cómo explicarías la derivada como pendiente?\",\"student_answer\":\"la derivada es la pendiente de la recta tangente a la curva en un punto\"}" \
  | python3 -m json.tool

# 5) Verificar en DB: Derivada = mastered / 0.9, Regla de cadena = weak / 0.3
curl -s "$API/courses/$COURSE/graph" | python3 -m json.tool
```

### Resultado esperado del paso 3

```json
{
  "is_correct": false,
  "gap": {
    "concept_name": "Derivada como pendiente",
    "video_url": "https://www.youtube.com/watch?v=WUvTyaaNkzM",
    "timestamp_sec": 165,
    "exact_quote": "La derivada en un punto es la pendiente de la recta tangente a la curva en ese punto.",
    "visual_ocr": "f'(x) = lim(h->0) [f(x+h)-f(x)]/h  |  pendiente de la tangente"
  },
  "followup_question": "Repasemos la base: ¿Cómo explicarías \"Derivada como pendiente\" con tus propias palabras?"
}
```

### Resultado esperado del paso 4

```json
{
  "passed": true,
  "status": "mastered",
  "mastery_score": 0.9
}
```

> Si no tienes `python3`, quita `| python3 -m json.tool`; la respuesta JSON será la misma pero sin formato.

---

## 4. Probar con la extensión de Chrome

1. Abre `chrome://extensions`
2. Activa **Developer mode** (arriba a la derecha)
3. Click en **Load unpacked**
4. Selecciona la carpeta `extension/` del repo:
   ```text
   AulaTracee/extension
   ```
5. Haz click en el ícono de **AulaTrace** para abrir el **Side Panel**
6. Abre esta URL en YouTube:
   ```text
   https://www.youtube.com/watch?v=YG15m2VwSjA
   ```
   (usa la **Clase 2** para ver la tarjeta de brecha; la Clase 1 no tiene prerrequisito)

### Flujo completo en el Side Panel

1. Click en **“Indexar clase actual”**  
   Verás algo como: `conceptos creados: 0 · aristas: 0 · modo: mock` (si el seed ya los creó, los reutiliza).
2. El bloque **Estado del curso** muestra los nodos:
   - 🔴 rojo = `weak`
   - ⚪ gris = `unknown`
   - 🟢 verde = `mastered`
3. Click en **“Evaluarme”** → aparece la pregunta sobre **Regla de la cadena**.
4. Escribe una respuesta incorrecta, por ejemplo:
   ```text
   no se
   ```
   y pulsa **“Enviar respuesta”**.
5. Aparece la tarjeta **Brecha detectada**:
   - concepto base: **Derivada como pendiente**
   - cita textual
   - `visual_ocr`
   - botón **“Ir al minuto 02:45 de la Clase 1”**
6. Click en ese botón:
   - Si ya estás en el video de la Clase 1, el content script hace `video.currentTime = 165` y `play()`.
   - Si estás en otro video, abre o enfoca una pestaña con `&t=165s`.
7. En **Re-evaluación**, escribe:
   ```text
   la derivada es la pendiente de la recta tangente a la curva en un punto
   ```
   y pulsa **“Re-evaluar prerrequisito”**.
8. Verás `passed / mastered / 0.9` y el grafo se recarga con el nodo **en verde**.

> Si el autoplay de YouTube está bloqueado, el minuto igual se setea. Haz click en el video y vuelve a pulsar el botón si no arranca solo.

---

## 5. Endpoints disponibles

| Método | Ruta | Qué hace |
|---|---|---|
| `GET` | `/health` | Estado del backend y modo (`mock`/`gemini`) |
| `GET` | `/courses/:id/graph` | Nodos + aristas con `status` y `mastery_score` |
| `GET` | `/courses/:id/lessons` | Lista de lecciones del curso |
| `GET` | `/lessons/:id/question` | Pregunta del concepto principal + prerrequisito |
| `POST` | `/courses/:id/ingest` | Indexa `{ title, video_url, lesson_order }` |
| `POST` | `/evaluate` | Evalúa y, si falla, devuelve el `gap` del prerrequisito |
| `POST` | `/reevaluate` | Re-evalúa respuesta corta y actualiza `student_mastery` |

---

## 6. Activar Gemini (opcional)

El modo mock es el camino garantizado. Para probar con IA real:

```bash
cd backend
# edita .env
```

```env
GEMINI_API_KEY=tu_api_key_aqui
GEMINI_MODEL=gemini-2.0-flash
```

Reinicia el backend:

```bash
npm run dev
```

Verifica:

```bash
curl -s http://localhost:3003/health
# debe responder "mode":"gemini"
```

Sin o con clave, el adaptador `src/aiService.js` decide automáticamente qué ruta usar:

- **Sin key:** evaluación por palabras clave, determinista.
- **Con key:** `indexarClaseYouTube()` envía `fileData: { fileUri: youtubeUrl, mimeType: "video/mp4" }` a `@google/genai` y espera JSON con `resumen` y `conceptos[]`.

> Si la llamada a Gemini falla por cuota/modelo, quita la clave del `.env` y reinicia para volver al modo mock.

---

## 7. Reiniciar el estado de la demo

Para volver al punto de partida (borra la data del volumen de Docker):

```bash
docker compose down -v
docker compose up -d
docker compose exec -T postgres psql -U postgres -d aulatrace < db/schema.sql

cd backend
npm run seed
npm run dev
```

---

## 8. Solución de problemas

| Síntoma | Causa probable | Solución |
|---|---|---|
| `ECONNREFUSED` en la extensión | Backend apagado o en otro puerto | Corre `npm run dev` y verifica `/health` en `3003` |
| `course_id inválido` | UUID mal copiado | Usa los IDs de la sección 2 |
| `relation "courses" does not exist` | Falta aplicar el schema | Corre el comando `psql ... < db/schema.sql` |
| `port 3003 already in use` | Otro proceso ocupa el puerto | Cambia `PORT` en `backend/.env`, actualiza `API_BASE` en `extension/sidepanel.js` y recarga la extensión |
| `port 5433 already in use` | Postgres externo ocupa el puerto | Cambia el mapeo en `docker-compose.yml` y `DATABASE_URL` en `backend/.env` |
| El side panel no carga el grafo | Extensión apuntando a otro origen | Verifica `host_permissions` en `manifest.json` y recarga la extensión en `chrome://extensions` |
| El video no salta al minuto | Autoplay bloqueado por Chrome | Haz click en el video y pulsa otra vez el botón de salto |
| `mode: mock` aunque pusiste la key | Backend no reiniciado | Detén y vuelve a correr `npm run dev` |

---

## 9. Estructura del repo

```text
AulaTracee/
├─ docker-compose.yml          # Postgres 16 + pgvector (host 5433)
├─ db/schema.sql               # extensiones y 6 tablas
├─ mock/mock_curso.json        # curso demo con IDs fijos
├─ backend/
│  ├─ package.json             # scripts: dev, start, seed
│  ├─ .env.example             # PORT=3003, DATABASE_URL, GEMINI_API_KEY opcional
│  └─ src/
│     ├─ server.js             # Express + 7 endpoints
│     ├─ db.js                 # Pool pg
│     ├─ aiService.js          # adaptador mock / Gemini
│     └─ seed.js               # seed idempotente
└─ extension/
   ├─ manifest.json            # MV3, sidePanel, permisos
   ├─ background.js            # abre side panel al click
   ├─ content.js               # GET_VIDEO_INFO / SEEK_TO
   ├─ sidepanel.html
   ├─ sidepanel.css
   └─ sidepanel.js             # UI y llamadas al backend
```

---

## 10. Notas para contribuir

- El frontend de la extensión es **HTML/CSS/JS puro**: no hay paso de build.
- Después de cambiar `extension/sidepanel.js`, ve a `chrome://extensions` y pulsa **Reload** en AulaTrace.
- Después de cambiar `backend/src/*.js`, `node --watch` reinicia automáticamente el servidor.
- `backend/.env` está ignorado por Git: no subas tu API key.
- El seed usa los IDs fijos del mock para que los tutorials y los `curl` sean reproducibles.
