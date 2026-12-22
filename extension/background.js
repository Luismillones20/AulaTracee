// AulaTrace service worker (MV3)
// Nota crítica: openPanelOnActionClick NO concede activeTab (Chrome 158+).
// Usamos chrome.action.onClicked para abrir el side panel Y obtener el grant de
// activeTab sobre esa pestaña; el side panel podrá luego iniciar tabCapture porque
// chrome.tabCapture.getMediaStreamId solo requiere ese grant por pestaña.

const RECORD_MENU_ID = 'aulatrace-record-tab-audio';
const AUDIO_CAPTURE_GUIDANCE = 'Chrome requiere invocar la extensión sobre la pestaña de la clase: ' +
  'haz clic en el icono de AulaTrace estando en esa pestaña, usa clic derecho → ' +
  '"Grabar audio de esta pestaña (AulaTrace)" o el atajo Alt+Shift+R. ' +
  'No se pueden capturar páginas chrome:// ni la Chrome Web Store.';

// Desactivar explícitamente el comportamiento anterior: openPanelOnActionClick
// persiste en las preferencias de Chrome y NO concede activeTab (Chrome 158+).
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false })
  .catch((err) => console.warn('[AulaTrace] setPanelBehavior falló:', err));

registerContextMenu(); // en cada activación del service worker (tras recargar extensión)

function registerContextMenu() {
  try {
    chrome.contextMenus.create({
      id: RECORD_MENU_ID,
      title: 'Grabar audio de esta pestaña (AulaTrace)',
      contexts: ['page', 'video', 'frame'],
    });
  } catch (err) {
    const msg = String(err?.message || '');
    if (!msg.includes('already exists') && !msg.includes('duplicate id')) {
      console.warn('[AulaTrace] no se pudo registrar menú contextual:', err);
    }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  console.log('AulaTrace instalado.');
  try {
    chrome.contextMenus.removeAll(() => registerContextMenu());
  } catch (_) {
    registerContextMenu();
  }
});

chrome.runtime.onStartup.addListener(() => {
  registerContextMenu();
});

// Clic en el icono: abrir side panel de forma síncrona (gesto) + registrar grant de activeTab.
chrome.action.onClicked.addListener((tab) => {
  if (!tab?.id) return;
  try {
    chrome.sidePanel.open({ windowId: tab.windowId })
      .catch((err) => console.warn('[AulaTrace] sidePanel.open falló:', err));
  } catch (err) {
    console.warn('[AulaTrace] sidePanel.open falló:', err);
  }
  rememberInvokedTab(tab);
});

// Atajo de teclado: también concede activeTab y permite iniciar grabación directamente.
chrome.commands.onCommand.addListener((command) => {
  if (command !== 'start-audio-capture') return;
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs[0];
    if (!tab?.id) return;
    rememberInvokedTab(tab);
    beginTabAudioCapture(tab.id, { tab, url: tab.url, title: tab.title })
      .then((res) => {
        if (res.ok) {
          chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
        }
      })
      .catch((err) => console.warn('[AulaTrace] captura por atajo falló:', err));
  });
});

async function ensureOffscreenDocument() {
  const hasDoc = chrome.offscreen?.hasDocument
    ? await chrome.offscreen.hasDocument()
    : false;
  if (hasDoc) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Grabar audio de la pestaña activa para transcribir la clase con Whisper.',
  });
}

async function getSession(key) {
  try {
    const r = await chrome.storage.session.get(key);
    return r[key] || null;
  } catch (_) {
    return null;
  }
}

async function setSession(key, value) {
  try {
    await chrome.storage.session.set({ [key]: value });
  } catch (_) {}
}

function rememberInvokedTab(tab) {
  if (!tab?.id) return;
  setSession('aulatraceInvokedTab', {
    tabId: tab.id,
    url: tab.url || '',
    title: tab.title || '',
    at: Date.now(),
  });
}

function friendlyCaptureError(err) {
  const raw = err?.message || String(err || 'Error desconocido');
  if (/not been invoked|activeTab|cannot be captured|not allowed/i.test(raw)) {
    const e = new Error(AUDIO_CAPTURE_GUIDANCE);
    e.code = 'ACTIVETAB_REQUIRED';
    e.detail = raw;
    return e;
  }
  return err instanceof Error ? err : new Error(raw);
}

async function readVideoOffset(tabId) {
  try {
    let resp = await chrome.tabs.sendMessage(tabId, { type: 'GET_VIDEO_INFO' });
    if (!resp) throw new Error('sin content script');
    const t = Number(resp.currentTime ?? resp.current_time);
    return Number.isFinite(t) && t > 0 ? Math.floor(t) : 0;
  } catch (_) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      const resp = await chrome.tabs.sendMessage(tabId, { type: 'GET_VIDEO_INFO' });
      const t = Number(resp?.currentTime ?? resp?.current_time);
      return Number.isFinite(t) && t > 0 ? Math.floor(t) : 0;
    } catch (_) {
      return 0;
    }
  }
}

// Sin `await` antes de getMediaStreamId: preserva la cadena de gesto del usuario.
function beginTabAudioCapture(tabId, meta = {}) {
  if (!tabId) return Promise.reject(new Error('tabId requerido para iniciar captura de audio.'));
  const url = meta.url || '';
  const title = meta.title || '';
  if (url && (/^chrome:|^chrome-extension:|^edge:|^about:/i.test(url) || /chrome\.google\.com\/webstore/i.test(url))) {
    return Promise.reject(new Error('Esta página no se puede grabar. Abre la clase en una pestaña web normal (http/https).'));
  }

  if (/^https?:\/\/([^/]+\.)?(youtube\.com|youtube-nocookie\.com|youtu\.be)\//i.test(url)) {
    return Promise.reject(new Error('No se graba audio de YouTube (sus condiciones no lo permiten). Sube el archivo .vtt/.srt de la clase.'));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => { if (!settled) { settled = true; fn(val); } };
    try {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr || !streamId) {
          done(reject, friendlyCaptureError(new Error(lastErr?.message || 'No se obtuvo streamId de tabCapture.')));
          return;
        }
        finishTabAudioCapture(tabId, streamId, meta).then(
          (r) => done(resolve, r),
          (e) => done(reject, friendlyCaptureError(e))
        );
      });
    } catch (err) {
      done(reject, friendlyCaptureError(err));
    }
  });
}

async function finishTabAudioCapture(tabId, streamId, meta = {}) {
  let createdOffscreen = false;
  try {
    await ensureOffscreenDocument();
    createdOffscreen = true;

    const resp = await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_START_RECORDING',
      streamId,
      target: 'offscreen',
    });
    if (!resp?.ok) {
      throw new Error(resp?.error || 'No se pudo iniciar la grabación en offscreen.');
    }

    const startOffsetSec = Number.isFinite(Number(meta.startOffsetSec)) && Number(meta.startOffsetSec) > 0
      ? Math.floor(Number(meta.startOffsetSec))
      : 0;
    const session = {
      tabId,
      url: meta.url || '',
      title: String(meta.title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim(),
      startOffsetSec,
      startedAt: Date.now(),
    };
    await setSession('aulatraceAudioSession', session);
    return { ok: true, started: true, tabId, session };
  } catch (err) {
    if (createdOffscreen) {
      try { await chrome.offscreen.closeDocument(); } catch (_) {}
    }
    throw err;
  }
}

async function stopTabAudioCapture() {
  const session = await getSession('aulatraceAudioSession');
  const hasDoc = chrome.offscreen?.hasDocument
    ? await chrome.offscreen.hasDocument()
    : false;
  await setSession('aulatraceAudioSession', null);
  if (!hasDoc) return { ok: false, error: 'No hay offscreen document activo.', session };

  const resp = await chrome.runtime.sendMessage({
    type: 'OFFSCREEN_STOP_RECORDING',
    target: 'offscreen',
  });

  // Cerrar offscreen para liberar recursos; ignorar si ya no existe.
  try {
    await chrome.offscreen.closeDocument();
  } catch (_) {}

  return { ...(resp || {}), ok: !!(resp?.ok), session };
}

// Clic derecho sobre la página: ese gesto sí concede activeTab sobre ESA pestaña.
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== RECORD_MENU_ID || !tab?.id) return;
  rememberInvokedTab(tab);
  beginTabAudioCapture(tab.id, { tab, url: tab.url, title: tab.title })
    .then(async (result) => {
      if (!result.ok) return;
      const offset = await readVideoOffset(tab.id);
      if (offset > 0 && result.session) {
        result.session.startOffsetSec = offset;
        await setSession('aulatraceAudioSession', result.session);
      }
      try {
        await chrome.sidePanel.open({ tabId: tab.id });
      } catch (_) {
        // El side panel puede ya estar abierto; no es bloqueante.
      }
    })
    .catch((err) => console.warn('[AulaTrace] captura desde menú contextual falló:', err));
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === 'CAPTURE_VISIBLE_TAB') {
    (async () => {
      try {
        const dataUrl = await chrome.tabs.captureVisibleTab(null, { format: 'jpeg', quality: 70 });
        sendResponse({ ok: true, dataUrl });
      } catch (err) {
        console.warn('[AulaTrace] captureVisibleTab falló:', err);
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'START_TAB_AUDIO_CAPTURE') {
    beginTabAudioCapture(message.tabId, {
      url: message.url,
      title: message.title,
      startOffsetSec: message.startOffsetSec,
    }).then(sendResponse).catch((err) => {
      console.warn('[AulaTrace] start tab audio capture falló:', err);
      sendResponse({ ok: false, error: err?.message || String(err), code: err?.code || null, detail: err?.detail || null });
    });
    return true;
  }

  if (message.type === 'STOP_TAB_AUDIO_CAPTURE') {
    (async () => {
      try {
        const result = await stopTabAudioCapture();
        sendResponse(result);
      } catch (err) {
        console.warn('[AulaTrace] stop tab audio capture falló:', err);
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'GET_TAB_AUDIO_STATUS') {
    (async () => {
      try {
        const [session, invokedTab] = await Promise.all([
          getSession('aulatraceAudioSession'),
          getSession('aulatraceInvokedTab'),
        ]);
        const hasDoc = chrome.offscreen?.hasDocument
          ? await chrome.offscreen.hasDocument()
          : false;
        if (!hasDoc) return sendResponse({ ok: true, recording: false, session: null, invokedTab });
        const resp = await chrome.runtime.sendMessage({ type: 'OFFSCREEN_PING', target: 'offscreen' });
        const recording = !!(resp?.recording);
        if (!recording) await setSession('aulatraceAudioSession', null);
        sendResponse({
          ok: true,
          recording,
          session: recording ? session : null,
          invokedTab,
          elapsedMs: recording && session?.startedAt ? Date.now() - session.startedAt : 0,
        });
      } catch (err) {
        sendResponse({ ok: false, recording: false, session: null, error: err?.message || String(err) });
      }
    })();
    return true;
  }
});
