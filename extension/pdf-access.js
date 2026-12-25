// Abrir y restaurar un PDF (lo usan el lector y spike.html). Sin DOM, para probar los permisos sin diálogos reales.
// Solo lectura. Nada se ejecuta solo: cada llamada nace de un clic.
export function createFlow({ pick, store, render, log }) {
  let running = null;
  const counts = { requestPermission: 0, picker: 0 };

  // Una sola operación a la vez: un segundo clic recibe la misma promesa.
  const once = (operation, task) => () => {
    if (running) {
      log(`${operation}: ignorado, hay una operación en curso`);
      return running;
    }
    running = task()
      .catch((e) => {
        const cancelled = e.name === 'AbortError';
        log(`${operation}: ${cancelled ? 'cancelado' : `error: ${e.message}`}`);
        const message = e.name === 'NotFoundError' ? 'El archivo se movió o se eliminó. Tus anotaciones se conservan.' : e.message;
        return { state: cancelled ? 'CANCELADO' : 'ERROR', message: cancelled ? '' : message };
      })
      .finally(() => { running = null; });
    return running;
  };

  async function load(operation, handle) {
    const file = await handle.getFile();
    if (!(await file.slice(0, 1024).text()).includes('%PDF-')) throw new Error('El archivo no es un PDF.');
    log(`${operation}: ${file.name}: PDF.js cargando`);
    const pages = await render(await file.arrayBuffer());
    log(`${operation}: PDF.js listo (${pages} páginas); solicitudes de permiso: ${counts.requestPermission}`);
    return { state: 'LISTO', name: file.name, pages };
  }

  return {
    counts,
    open: once('open', async () => {
      counts.picker++;
      // El selector ya concede la lectura: no se pide ningún permiso después.
      const handle = await pick();
      log(`open: elegido ${handle.name}`);
      const result = await load('open', handle);
      await store.put(handle);
      return result;
    }),
    restore: once('restore', async () => {
      const handle = await store.get();
      if (!handle) return { state: 'SIN_ARCHIVO', message: 'No hay ningún documento guardado. Pulsa «Abrir».' };
      let permission = await handle.queryPermission({ mode: 'read' });
      log(`restore: ${handle.name}: queryPermission(read) = ${permission}`);
      if (permission === 'prompt') {
        counts.requestPermission++;
        log(`restore: requestPermission(read), solicitud nº ${counts.requestPermission}`);
        permission = await handle.requestPermission({ mode: 'read' });
        log(`restore: requestPermission(read) = ${permission}`);
      }
      if (permission !== 'granted') {
        return { state: 'SIN_PERMISO', message: 'Chrome no concedió la lectura. Pulsa «Restaurar» para pedirla otra vez, o «Abrir» para elegir el archivo.' };
      }
      return load('restore', handle);
    }),
  };
}
