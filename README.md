# Connected Reading

Extensión de Chrome para seguir cómo evolucionan tus ideas: cada idea tiene un expediente con lo que la respalda, lo que la contradice y lo que queda por resolver, sin perder de dónde salió cada fragmento. Todo es local: un usuario, sin servicios externos ni claves de terceros.

Funciona entera dentro de la extensión: sin servidor, sin base de datos que instalar, sin token y sin conexión a Internet para las funciones locales.

## Instalación

En `chrome://extensions`, activa el modo desarrollador, **Cargar descomprimida** → carpeta `extension/` (o la carpeta donde descomprimas el paquete). Requiere Chrome 151 o posterior para abrir los PDF al navegar; en versiones anteriores queda el lector manual.

## Tus datos

Todo se guarda automáticamente en IndexedDB, dentro del perfil de Chrome: no hace falta exportar nada para conservarlo.

- **Si desinstalas la extensión o borras el perfil, se pierden.** Guarda copias: panel → **Tus datos: guardado y copias** → **Crear copia de seguridad**.
- **Recuperar copia de seguridad** valida el archivo entero y lo escribe en una sola transacción. No duplica lo que ya tienes ni sobrescribe: si algo difiere, conserva lo de aquí y lo avisa.
- La copia lleva fuentes, anotaciones, anclas de PDF, relaciones e historial. No lleva los PDF, ni la dirección desde la que los abriste, ni los accesos a archivos: al restaurar en otro equipo, abre cada PDF de nuevo y los resaltados reaparecen.
- No hay sincronización entre navegadores ni cifrado propio.
- Una extensión cargada descomprimida tiene un identificador ligado a su carpeta: si la mueves, Chrome la trata como otra, sin datos. Haz una copia antes.

Si usaste una versión con backend, su exportación JSON se puede restaurar aquí.

## Uso

1. Selecciona texto → clic derecho → **Guardar en Connected Reading**.
2. Elige un label y escribe tu nota:

| Label | Vínculo con una idea |
|---|---|
| Idea / Contexto | ninguno; abre su propio expediente |
| Respalda | obligatorio |
| Contradice | obligatorio |
| Pregunta abierta | opcional; se puede resolver y reabrir |

3. **Expedientes** muestra cada idea con su estado, evidencias, preguntas y cronología.
   Cada respaldo o contradicción tiene **una sola** idea de destino. Puedes cambiarla desde la anotación o **retirarla del expediente**: el vínculo se cierra con fecha, pasa a **Vínculos anteriores** y deja de contar. Nada se borra.
4. **Anotaciones** permite buscar, editar, cambiar de label y relacionar. **Grafo** muestra los vínculos activos.
5. **Exportar contexto (Markdown)**, en **Tus datos**, prepara ideas, evidencias y fuentes para compartirlas con una IA (no es una copia de seguridad). Cada expediente se puede exportar desde su vista.

El estado (**Sin contrastar, Con respaldo, Cuestionada, En tensión**) describe la evidencia guardada; no dice si la idea es cierta.

## PDF

Abre un PDF como siempre (enlace o archivo local): se muestra en Connected Reading, con la misma dirección en la barra. Selecciona texto, elige un resaltador y completa la nota en el panel lateral, con las mismas reglas que en la web. Colores: Idea amarillo, Respalda verde, Contradice rojo, Pregunta azul; el nombre del label aparece además en el margen. Requiere Chrome 151 o posterior.

- **Volver al visor de Chrome:** desmarca **Abrir los PDF con Connected Reading** en el panel (se conserva al reiniciar), (en **Opciones avanzadas**), o usa **Visor de Chrome** para el documento abierto.
- Los PDF incrustados en páginas web no se interceptan. Los dañados o con contraseña pasan al visor de Chrome, sin anotaciones.
- Los PDF **no salen de tu equipo**. Un documento solo se registra cuando lo subrayas: nombre, tamaño, páginas, metadatos y huella SHA-256. La dirección se guarda aparte y no entra en las copias.
- Desde un expediente se vuelve a abrir la dirección y se salta al fragmento. Si ya no responde o su contenido cambió, usa **Elegir el archivo**.
- Sin OCR ni miniaturas. Se selecciona dentro de una sola página.
- Si instalas después otra extensión que abra PDF, Chrome le dará los documentos a ella.

**Lector manual** (alternativa, y para Chrome anterior): **Opciones avanzadas** → **Abrir PDF manualmente (alternativa)** → **Abrir PDF…**. El acceso al archivo se guarda en el navegador y es de solo lectura; si Chrome vuelve a pedirlo, pulsa **Restaurar**. El selector no admite archivos de carpetas del sistema como `AppData`.

PDF.js 6.5.438 va incluido en `extension/vendor/pdfjs/`, sin CDN. No trae decodificadores JBIG2/JPEG 2000 (imágenes de algunos escaneados) ni CMaps (texto CJK sin fuente incrustada).

## Estructura

```text
extension/
  manifest.json, background.js (captura web), sidepanel.*, reader.* (visor PDF), viewer.* (lector manual)
  marks.js, anchor.js, pdf-access.js, mime.js, common.js
  src/api.js        operaciones y validación; todas las vistas pasan por aquí
  src/db/           database.js, migrations.js (versiones del esquema), repository.js (reglas de integridad)
  src/services/     dossier.js, markdown.js, export.js, import.js, validate.js
backend/, db/      versión anterior con Express y PostgreSQL; no interviene (solo diagnóstico y comparación)
```

Las reglas se aplican en una transacción: el historial se escribe junto con cada cambio, label y relación no pueden divergir y las relaciones retiradas se cierran con fecha. Una idea con expediente, actual o pasado, no puede cambiar de label. Para cambiar el esquema se añade una entrada en `migrations.js`, sin tocar las publicadas.

## Empaquetar

`python package-extension.py` crea `dist/connected-reading-<versión>.zip`. No hay paso de compilación ni código remoto. Para publicarlo en Chrome Web Store faltan iconos (128 px como mínimo), política de privacidad, capturas y una cuenta de desarrollador.

## Pruebas

`cd backend && npm install && npm test` (solo para desarrollo). Las reglas del producto se ejecutan contra IndexedDB si se define `PLAYWRIGHT_PATH`, y contra PostgreSQL si está disponible; lo que falte se omite.

## Límites del MVP

No hay borrado de anotaciones ni relaciones, ni paginación; los expedientes se calculan leyendo toda la biblioteca. El grafo usa un círculo y se satura pasados unos 40 nodos. Fuera de alcance: IA, embeddings, recomendaciones y sincronización.
