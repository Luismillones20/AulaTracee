// Activar o desactivar Connected Reading como visor PDF. Lo usan el fondo, el panel y el lector.
globalThis.pdfReader = (() => {
  const handler = () => globalThis.browser?.mimeHandler ?? chrome.mimeHandler;
  const enabled = async () => (await chrome.storage.local.get('pdfReader')).pdfReader !== false;
  // La preferencia guardada manda: se vuelve a aplicar en cada arranque.
  const apply = async () => handler()?.setMimeHandlerOptions?.('application/pdf', { enabled: await enabled() });
  const set = async (value) => { await chrome.storage.local.set({ pdfReader: value }); await apply(); };
  return { supported: () => !!handler(), enabled, apply, set };
})();
