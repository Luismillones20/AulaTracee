// Captura la selección desde el menú contextual y la deja como borrador para el panel.
importScripts('mime.js');

const MENU_ID = 'connected-reading-save';

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => chrome.contextMenus.create({
    id: MENU_ID, title: 'Guardar en Connected Reading', contexts: ['selection'],
    // No en el lector propio: tiene sus resaltadores y la dirección no debe guardarse como página web.
    documentUrlPatterns: ['http://*/*', 'https://*/*', 'file://*/*'],
  }));
});

// La preferencia del visor PDF se reaplica al arrancar Chrome y al instalar.
chrome.runtime.onStartup.addListener(() => globalThis.pdfReader.apply());
chrome.runtime.onInstalled.addListener(() => globalThis.pdfReader.apply());

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_ID || !tab?.id) return;
  // open() exige el gesto del usuario: va antes de cualquier await.
  chrome.sidePanel.open({ tabId: tab.id }).catch(console.warn);
  let selectedText = info.selectionText || '';
  try {
    // selectionText pierde los saltos de línea; se lee de la página si Chrome lo permite.
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [info.frameId || 0] },
      func: () => String(getSelection()),
    });
    if (frame?.result?.trim()) selectedText = frame.result;
  } catch (_) { /* PDF y páginas protegidas: se usa selectionText */ }
  await chrome.storage.session.set({
    draft: { selectedText, url: info.pageUrl || tab.url, title: tab.title || '' },
  });
});
