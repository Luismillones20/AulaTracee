function getActiveVideo() {
  // YouTube usa un <video> principal con clase html5-main-video
  return document.querySelector('video.html5-main-video') || document.querySelector('video');
}

function getVideoInfo() {
  return {
    url: window.location.href,
    title: document.title.replace(' - YouTube', '').trim(),
  };
}

async function seekTo(timestampSec) {
  const video = getActiveVideo();
  if (!video) {
    return { ok: false, error: 'No se encontró un elemento de video en esta página.' };
  }
  try {
    video.currentTime = Number(timestampSec);
    await video.play();
    return { ok: true, currentTime: video.currentTime };
  } catch (err) {
    // Si el autoplay falla, al menos dejamos el tiempo seteado
    try {
      video.currentTime = Number(timestampSec);
      return { ok: true, currentTime: video.currentTime, warning: 'Tiempo seteado pero no se pudo reproducir automáticamente: ' + err.message };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === 'GET_VIDEO_INFO') {
    sendResponse({ ok: true, ...getVideoInfo() });
    return true;
  }

  if (message.type === 'SEEK_TO') {
    seekTo(message.timestamp_sec).then(sendResponse);
    return true; // async response
  }

  if (message.type === 'PING') {
    sendResponse({ ok: true, pong: true });
    return true;
  }
});
