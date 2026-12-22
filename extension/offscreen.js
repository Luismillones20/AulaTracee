// AulaTrace offscreen recorder (MV3)
// Graba audio de una pestaña usando tabCapture streamId y devuelve el audio al detener.

let mediaRecorder = null;
let recordedChunks = [];
let activeStream = null;
let audioContext = null;
let startTimeMs = 0;
let stopResolver = null;

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('No se pudo leer el audio'));
    reader.readAsDataURL(blob);
  });
}

async function startRecording(streamId) {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    throw new Error('Ya hay una grabación en curso.');
  }

  recordedChunks = [];
  stopResolver = null;

  activeStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  });

  // Mantener el audio audible para el usuario mientras se graba.
  audioContext = new AudioContext();
  const source = audioContext.createMediaStreamSource(activeStream);
  source.connect(audioContext.destination);

  const mimeCandidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
  ];
  const mimeType = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
  mediaRecorder = new MediaRecorder(activeStream, mimeType ? { mimeType } : undefined);

  mediaRecorder.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) recordedChunks.push(event.data);
  };

  mediaRecorder.onstop = () => {
    if (stopResolver) {
      const r = stopResolver;
      stopResolver = null;
      r();
    }
  };

  mediaRecorder.start(1000); // chunks periódicos por robustez
  startTimeMs = Date.now();

  return { ok: true, started: true, mimeType: mediaRecorder.mimeType || mimeType || 'audio/webm' };
}

async function stopRecording() {
  if (!mediaRecorder || mediaRecorder.state === 'inactive') {
    return { ok: false, error: 'No hay grabación activa.' };
  }

  const stopped = new Promise((resolve) => { stopResolver = resolve; });
  try {
    mediaRecorder.stop();
  } catch (_) {
    // ignore
  }
  await stopped;

  const durationSec = Math.max(0, Math.round((Date.now() - startTimeMs) / 1000));
  const mimeType = mediaRecorder.mimeType || 'audio/webm';
  const blob = new Blob(recordedChunks, { type: mimeType });

  try {
    if (activeStream) activeStream.getTracks().forEach((t) => t.stop());
  } catch (_) {}
  try {
    if (audioContext) await audioContext.close();
  } catch (_) {}

  const base64 = await blobToBase64(blob);

  // Limpieza
  mediaRecorder = null;
  recordedChunks = [];
  activeStream = null;
  audioContext = null;
  startTimeMs = 0;

  return {
    ok: true,
    base64,
    mimeType,
    durationSec,
    sizeBytes: blob.size,
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === 'OFFSCREEN_START_RECORDING') {
    startRecording(message.streamId)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === 'OFFSCREEN_STOP_RECORDING') {
    stopRecording()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === 'OFFSCREEN_PING') {
    sendResponse({ ok: true, recording: !!(mediaRecorder && mediaRecorder.state !== 'inactive') });
    return true;
  }
});
