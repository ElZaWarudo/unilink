function audioLanguage(track) {
  const language = track.lang || track.language || "";
  return ({ spa: "es", eng: "en", fra: "fr", fre: "fr", ger: "de", deu: "de", ita: "it", por: "pt", jpn: "ja" })[language] || language;
}

export function audioTrackLabel(track, index) {
  let language = audioLanguage(track);
  if (language === "und" || language === "unknown") language = "";
  try {
    // Some runtimes name the empty or undetermined code "root" instead of throwing.
    const named = language ? new Intl.DisplayNames(["es"], { type: "language" }).of(language) : "";
    if (named && !["root", "und"].includes(named.toLowerCase())) language = named;
  } catch { /* Older TV browsers can still show the language code. */ }
  const name = track.name || track.label || "";
  const details = name && name !== track.lang && name !== track.language ? name : "";
  const label = [language, details, `Pista ${index + 1}`].filter(Boolean).join(" · ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function preferredAudioTrack(tracks, preference) {
  if (!preference?.lang) return -1;
  const exact = tracks.findIndex(track => audioLanguage(track) === audioLanguage(preference) && (track.name || track.label || "") === preference.name);
  return exact >= 0 ? exact : tracks.findIndex(track => audioLanguage(track) === audioLanguage(preference));
}

export function startAudioPlayback({ video, select, url, onError, onRecovered = () => {}, onTrackChange = () => {}, Hls = globalThis.Hls, fetchImpl = fetch }) {
  let hls;
  let disposed = false;
  let pendingError = null;
  let recoveryAttempted = false;
  let recoveryPosition = null;
  let recoveryFrames = null;
  let resumeAfterAttach = false;
  const renderedFrames = () => {
    try {
      const quality = video.getVideoPlaybackQuality?.();
      if (quality && Number.isFinite(quality.totalVideoFrames) && Number.isFinite(quality.droppedVideoFrames))
        return Math.max(0, quality.totalVideoFrames - quality.droppedVideoFrames);
      if (Number.isFinite(video.webkitDecodedFrameCount)) return video.webkitDecodedFrameCount;
    } catch { /* Older TV browsers may not expose frame counters. */ }
    return null;
  };
  let tracks = [];
  let preference;
  try { preference = JSON.parse(localStorage.getItem("unilink:audio") || "null"); } catch { /* Playback works without storage. */ }
  let nativeTracks = [];
  let nativeIndex = -1;
  let nativeResume = null;
  const controller = new AbortController();
  const render = () => {
    if (disposed || !select) return;
    tracks = hls ? hls.audioTracks : nativeTracks;
    select.replaceChildren();
    for (const [index, track] of tracks.entries()) {
      const option = document.createElement("option");
      option.value = String(index);
      option.textContent = audioTrackLabel(track, index);
      select.append(option);
    }
    if (!tracks.length) {
      const option = document.createElement("option");
      option.textContent = "Sin pistas seleccionables";
      select.append(option);
    }
    select.disabled = tracks.length < 2;
    sync();
  };
  const sync = () => {
    const index = hls ? hls.audioTrack : nativeIndex;
    if (select && index >= 0) select.value = String(index);
    if (!disposed && index >= 0 && tracks[index]) onTrackChange({ index, language: audioLanguage(tracks[index]) });
  };
  const choose = (index) => {
    if (index < 0 || index >= tracks.length) return;
    if (hls) hls.audioTrack = index;
    else if (nativeIndex !== index) {
      nativeResume = {
        time: nativeResume?.time ?? (video.currentTime || 0),
        playing: nativeResume?.playing || !video.paused,
      };
      nativeIndex = index;
      video.src = `${url}?audio=${index}`;
      sync();
    }
  };
  const applyPreference = () => {
    render();
    choose(preferredAudioTrack(tracks, preference));
    sync();
  };
  const change = () => {
    const index = Number(select.value);
    if (!Number.isInteger(index) || !tracks[index]) return;
    choose(index);
    preference = { lang: audioLanguage(tracks[index]), name: tracks[index].name || tracks[index].label || "" };
    try { localStorage.setItem("unilink:audio", JSON.stringify(preference)); } catch { /* Optional preference. */ }
  };
  select?.addEventListener("change", change);
  const restoreNativePosition = () => {
    if (!nativeResume) return;
    const { time, playing } = nativeResume;
    nativeResume = null;
    if (time > 0) video.currentTime = time;
    if (playing) video.play().catch(() => onError("Pulsa Reproducir para continuar con la pista elegida."));
  };
  const captureRecovery = () => {
    if (recoveryPosition !== null) return;
    recoveryPosition = video.currentTime;
    recoveryFrames = renderedFrames();
    resumeAfterAttach = !video.paused;
  };
  const attached = () => {
    if (disposed || recoveryPosition === null || !resumeAfterAttach) return;
    resumeAfterAttach = false;
    video.play().catch(error => {
      if (!disposed && error.name !== "AbortError") onError("Pulsa Reproducir para continuar.");
    });
  };
  const failRecovery = (error) => {
    hls.stopLoad();
    video.pause?.();
    recoveryPosition = null;
    resumeAfterAttach = false;
    pendingError = error;
    if (select) select.disabled = true;
    onError("No se pudo reproducir con audio compatible. Comprueba que Stremio sigue abierto y actualizado, y pulsa Reintentar.");
  };
  const recover = (explicitResume = false) => {
    if (disposed || !hls || !pendingError || recoveryAttempted) return;
    const error = pendingError;
    if (!["networkError", "mediaError"].includes(error.type)) return;
    pendingError = null;
    recoveryAttempted = true;
    captureRecovery();
    if (explicitResume === true) resumeAfterAttach = true;
    if (error.type === "mediaError") {
      hls.recoverMediaError();
      hls.startLoad(recoveryPosition);
      if (!Hls.Events.MEDIA_ATTACHED) attached();
    }
    else if (["manifestLoadError", "manifestLoadTimeOut", "manifestParsingError"].includes(error.details)) {
      hls.loadSource(url);
      hls.startLoad(recoveryPosition);
    } else hls.startLoad(recoveryPosition);
  };
  const recoveredProgress = () => {
    if (recoveryPosition === null || video.paused || video.currentTime <= recoveryPosition + 1) return;
    if (video.videoWidth === 0) return;
    const frames = renderedFrames();
    if (frames !== null) {
      if (recoveryFrames === null || frames < recoveryFrames) recoveryFrames = 0;
      if (frames <= recoveryFrames) return;
    }
    recoveryPosition = null;
    recoveryAttempted = false;
    pendingError = null;
    resumeAfterAttach = false;
    render();
    onRecovered();
  };
  video.addEventListener("play", recover);
  video.addEventListener("timeupdate", recoveredProgress);
  if (Hls?.isSupported()) {
    hls = new Hls({ enableWorker: false, backBufferLength: 30, maxBufferLength: 20 });
    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, applyPreference);
    hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, sync);
    if (Hls.Events.MEDIA_ATTACHED) hls.on(Hls.Events.MEDIA_ATTACHED, attached);
    hls.on(Hls.Events.ERROR, (_, data) => {
      if (disposed) return;
      // ErrorController in hls.js 1.7.2 has already reset MediaSource before
      // this listener. The native error snapshot survives that detach/attach.
      const resetMediaSourceFlag = 16; // hls.js 1.7.2 ErrorActionFlags.ResetMediaSource.
      const libraryReset = data.details === "mediaSourceRequiresReset" || (data.errorAction?.flags & resetMediaSourceFlag);
      if (libraryReset) {
        if (recoveryAttempted) { failRecovery(data); return; }
        captureRecovery();
        recoveryAttempted = true;
        pendingError = null;
        // ErrorController stops loading after a fatal reset; restart loading
        // at the saved position without performing a second MediaSource reset.
        if (data.fatal) hls.startLoad(recoveryPosition);
        return;
      }
      if (data.fatal && !disposed) {
        hls.stopLoad();
        pendingError = data;
        if ((!video.paused || resumeAfterAttach) && !recoveryAttempted && ["networkError", "mediaError"].includes(data.type)) {
          recover();
          return;
        }
        failRecovery(data);
      }
    });
    hls.loadSource(url);
    hls.attachMedia(video);
  } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.addEventListener("loadedmetadata", restoreNativePosition);
    fetchImpl(url.replace(/master\.m3u8$/, "audio.json"), { signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error("No se pudieron obtener las pistas.");
        return response.json();
      })
      .then(({ tracks: available }) => {
        if (disposed) return;
        nativeTracks = available;
        render();
        const preferred = preferredAudioTrack(tracks, preference);
        if (tracks.length) choose(preferred >= 0 ? preferred : Math.max(0, tracks.findIndex(track => track.default)));
        else video.src = url;
      })
      .catch(() => { if (!disposed) onError("No se pudieron preparar las pistas de audio. Comprueba Stremio y pulsa Reintentar."); });
  } else {
    onError("Este navegador no admite la reproducción con audio compatible. Usa un navegador con soporte HLS o MediaSource.");
  }
  return {
    nativeError() {
      if (!hls || disposed) return;
      if (video.error?.code !== 3) {
        recoveryAttempted = true;
        failRecovery({ type: "otherError", details: "nativeMediaError" });
        return;
      }
      const error = { type: "mediaError", details: "nativeMediaError" };
      if (recoveryAttempted) { failRecovery(error); return; }
      captureRecovery();
      pendingError = error;
    },
    pause() { resumeAfterAttach = false; },
    resume() {
      if (recoveryPosition !== null && !pendingError) {
        resumeAfterAttach = true;
        return;
      }
      recoveryAttempted = false;
      recover(true);
    },
    destroy() {
      if (disposed) return;
      disposed = true;
      controller.abort();
      hls?.destroy();
      select?.removeEventListener("change", change);
      video.removeEventListener("loadedmetadata", restoreNativePosition);
      video.removeEventListener("play", recover);
      video.removeEventListener("timeupdate", recoveredProgress);
    },
  };
}

export { audioLanguage };
