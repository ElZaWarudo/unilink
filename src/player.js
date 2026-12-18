import { cueAtTime, parseWebVtt } from "./player/captions.js";
import { audioLanguage, audioTrackLabel, preferredAudioTrack, startAudioPlayback } from "./player/audio.js";
import { alignedSubtitleCues, appliedSubtitleOffset, createSubtitleSyncController, createSubtitleSyncReporter, isEnglishLanguage } from "./player/subtitle-sync.js";
import { ROOM_SYNC, createRoomSync, estimateClockOffset, expectedRoomPosition, roomCorrection } from "./player/room-sync.js";

export { cueAtTime, parseWebVtt };
export { audioTrackLabel, preferredAudioTrack, startAudioPlayback };
export { alignedSubtitleCues, appliedSubtitleOffset, createSubtitleSyncController, createSubtitleSyncReporter, isEnglishLanguage };
export { ROOM_SYNC, createRoomSync, estimateClockOffset, expectedRoomPosition, roomCorrection };

export function createProgressReporter({ token, version, serverInstanceId, fetchImpl = fetch,
  now = Date.now, onState = () => {} }) {
  let lastAttempt = -Infinity;
  let inFlight = 0;
  let stopped = false;
  async function send(progress) {
    inFlight++;
    lastAttempt = now();
    try {
      const response = await fetchImpl("/api/progress", {
        method: "POST", headers: { "content-type": "application/json", "x-unilink-token": token },
        body: JSON.stringify({ ...progress, version, serverInstanceId }),
        keepalive: true, signal: AbortSignal.timeout(35000),
      });
      if (response.status === 409) { stopped = true; return; }
      if (!response.ok) throw new Error("Progress request failed");
      const result = await response.json();
      onState(result.state);
    } catch { onState("error"); }
    finally {
      inFlight--;
    }
  }
  return {
    report(time, duration, force = false) {
      if (!token || stopped || !Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0) return;
      const progress = { time, duration };
      if (inFlight && !force) return;
      if (!force && now() - lastAttempt < 15000) return;
      return send(progress);
    },
  };
}

export function resumeTime(value, duration) {
  const time = Number(value);
  const total = Number(duration);
  if (
    !Number.isFinite(time) ||
    !Number.isFinite(total) ||
    time < 1 ||
    total <= 0 ||
    time >= total - 10
  ) {
    return null;
  }
  return time;
}

export function seekTargetTime(currentTime, duration, offsetSeconds) {
  const current = Number(currentTime);
  const offset = Number(offsetSeconds);
  const total = Number(duration);
  if (!Number.isFinite(current) || !Number.isFinite(offset)) {
    return 0;
  }
  const maximum =
    Number.isFinite(total) && total > 0 ? total : Number.POSITIVE_INFINITY;
  return Math.max(0, Math.min(maximum, current + offset));
}

export function shouldReloadPlayer(
  status,
  { version, serverInstanceId },
) {
  if (Number(status?.version) !== Number(version)) {
    return true;
  }

  const expectedInstance = String(serverInstanceId ?? "");
  const currentInstance = String(status?.serverInstanceId ?? "");
  return Boolean(
    expectedInstance &&
      currentInstance &&
      expectedInstance !== currentInstance,
  );
}

export function shouldStartMarathonCountdown({
  ended,
  autoplay,
  canAdvance,
  itemCount,
}) {
  return Boolean(
    ended &&
      autoplay &&
      canAdvance &&
      Number(itemCount) > 0,
  );
}

function formatClock(value) {
  if (!Number.isFinite(value) || value < 0) {
    return "0:00";
  }
  const total = Math.floor(value);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const minuteText =
    hours > 0 ? String(minutes).padStart(2, "0") : String(minutes);
  return `${hours > 0 ? `${hours}:` : ""}${minuteText}:${String(seconds).padStart(2, "0")}`;
}

function numericDelay(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

const CONTROLS_HIDE_DELAY = 3000;
const DOUBLE_TAP_DELAY = 340;
const SEEK_STEP = 10;

export function startPlayer(root) {
  const video = root.querySelector("video");
  const caption = root.querySelector('[data-player-part="caption"]');
  const message = root.querySelector('[data-player-part="message"]');
  const seekFeedback = root.querySelector(
    '[data-player-part="seek-feedback"]',
  );
  const playButton = root.querySelector('[data-player-control="play"]');
  const seek = root.querySelector('[data-player-control="seek"]');
  const clock = root.querySelector('[data-player-part="clock"]');
  const muteButton = root.querySelector('[data-player-control="mute"]');
  const volume = root.querySelector('[data-player-control="volume"]');
  const audioSelect = root.querySelector('[data-player-control="audio"]');
  const syncButton = root.querySelector('[data-player-control="subtitle-sync"]');
  const syncStatus = root.querySelector('[data-player-part="subtitle-sync-status"]');
  const retryButton = root.querySelector('[data-player-control="retry"]');
  const subtitleRetry = root.querySelector('[data-player-control="subtitle-retry"]');
  const captionsButton = root.querySelector(
    '[data-player-control="captions"]',
  );
  const fullscreenButton = root.querySelector(
    '[data-player-control="fullscreen"]',
  );
  const controls = root.querySelector(".player-controls");
  const delayState = document.querySelector("[data-subtitle-delay-state]");
  const marathonRoot = document.querySelector("[data-marathon]");
  const marathonOperation = marathonRoot?.querySelector("[data-marathon-operation]");
  const marathonUndo = marathonRoot?.querySelector('[data-marathon-action="undo"]');
  const marathonList = marathonRoot?.querySelector(
    "[data-marathon-list]",
  );
  const marathonWarning = marathonRoot?.querySelector(
    "[data-marathon-warning]",
  );
  const marathonToggle = marathonRoot?.querySelector(
    '[data-marathon-action="toggle-autoplay"]',
  );
  const marathonAdvance = marathonRoot?.querySelector(
    '[data-marathon-action="advance"]',
  );
  const marathonCountdown = marathonRoot?.querySelector(
    "[data-marathon-countdown]",
  );
  const marathonCountdownText = marathonRoot?.querySelector(
    "[data-marathon-countdown-text]",
  );
  let subtitleUrl = root.dataset.subtitleUrl;
  const expectedVersion = Number(root.dataset.version);
  const expectedServerInstanceId =
    root.dataset.serverInstanceId || "";
  const statusUrl = root.dataset.statusUrl || "/api/status";
  const roomUrl = root.dataset.roomUrl || "";
  const roomRole = root.dataset.roomRole === "guest" ? "guest" : "host";
  const roomPanel = roomUrl ? document.querySelector("[data-room-panel]") : null;
  let room = null;
  const resumeKey = root.dataset.resumeKey
    ? `unilink:position:${root.dataset.resumeKey}`
    : "";

  if (
    !video ||
    !caption ||
    !message ||
    !seekFeedback ||
    !playButton ||
    !seek ||
    !clock ||
    !muteButton ||
    !volume ||
    !captionsButton ||
    !fullscreenButton ||
    !controls
  ) {
    return null;
  }

  let cues = [];
  let subtitleDelay = numericDelay(root.dataset.subtitleDelay);
  let captionsEnabled = Boolean(subtitleUrl);
  let captionsLoaded = false;
  let subtitleLoadGeneration = 0;
  let subtitleController;
  let statusController;
  let disposed = false;
  const mutationControllers = new Set();
  let animationFrame = 0;
  let lastCaption = "";
  let positionRestored = false;
  let hasPlayed = !video.paused;
  const progressStatus = document.querySelector("[data-stremio-progress]");
  const localProgress = document.querySelector("[data-local-progress]");
  const subtitleStatus = document.querySelector("[data-subtitle-status]");
  const progressReporter = createProgressReporter({
    token: root.dataset.progressToken,
    version: expectedVersion, serverInstanceId: expectedServerInstanceId,
    onState(state) {
      if (!progressStatus) return;
      progressStatus.textContent = ({
        synced: "Progreso guardado en Stremio.",
        disconnected: "Conecta Stremio en la configuración del PC para guardar el progreso en tu cuenta.",
        unsupported: "Este contenido no admite guardar el progreso en Stremio.",
        pending: "Stremio aún no ha confirmado el guardado del progreso.",
        error: "No se pudo guardar el progreso en Stremio. Se reintentará durante la reproducción.",
      })[state] || "Stremio no ha confirmado el guardado del progreso.";
    },
  });
  let lastSavedPosition = 0;
  let controlsTimer = 0;
  let keyboardInteraction = true;
  let controlsPointerDown = false;
  let surfaceTapTimer = 0;
  let feedbackTimer = 0;
  let lastSurfaceTap = null;
  let marathonState = null;
  let marathonFingerprint = "";
  let marathonBusy = false;
  let marathonFocus = null;
  let lastClock = "";
  let marathonRevision = 0;
  let marathonCountdownTimer = 0;
  let marathonCountdownRemaining = 0;
  let playbackFailure = "";
  let lastPositiveVolume = video.volume > 0 ? video.volume : 1;
  let actualAudio = { index: null, language: "" };
  let syncedCues = [], syncEnabled = false, syncManualBaseline = 0;
  let syncState = "off", syncCorrections = [];
  const syncReporter = createSubtitleSyncReporter({ token: root.dataset.progressToken,
    getSnapshot() {
      return { serverInstanceId: expectedServerInstanceId, version: expectedVersion, subtitleUrl,
        enabled: syncEnabled, state: syncState,
        automaticOffset: syncEnabled ? appliedSubtitleOffset(syncCorrections) : 0,
        manualBaseline: syncEnabled ? syncManualBaseline : 0,
        time: Number.isFinite(video.currentTime) ? video.currentTime : 0 };
    } });
  const subtitleSync = createSubtitleSyncController({
    token: root.dataset.progressToken,
    onChange({ state, stage, elapsedMs, enabled, eligible, corrections }) {
      if (enabled && !syncEnabled) syncManualBaseline = subtitleDelay;
      syncEnabled = enabled;
      syncState = state; syncCorrections = corrections;
      updateDelayState();
      syncedCues = enabled ? alignedSubtitleCues(cues, corrections) : cues;
      if (syncButton) {
        syncButton.disabled = !eligible;
        syncButton.textContent = "Auto-sync";
        syncButton.setAttribute("aria-pressed", String(enabled));
      }
      if (syncStatus) {
        const hasReference = corrections.length > 0;
        const labels = {
          off: eligible ? "" : "Requiere subtítulos y audio en inglés",
          waiting: "Esperando diálogo…", working: "Sincronizando este tramo… Puede tardar hasta 3 minutos",
          ready: "Referencia actualizada", insufficient: hasReference
            ? "Sin nueva coincidencia; se mantiene el último ajuste"
            : "Sin coincidencia fiable; esperando otra sección con diálogo",
          busy: "Motor ocupado; reintentando…", unavailable: "Motor no disponible; reintentando…",
          error: "No se pudo sincronizar; reintentando…",
          stale: "La fuente ha cambiado; abre la reproducción actual",
        };
        const stages = { preparing: "Preparando subtítulos", extracting: "Extrayendo audio",
          loading_model: "Cargando motor de voz", queued: "Esperando al motor",
          recognizing: "Reconociendo diálogo", matching: "Comprobando coincidencias" };
        const working = stages[stage] ? `${stages[stage]}… ${Math.floor(elapsedMs / 1000)} s` : labels.working;
        const text = (state === "working" ? working : labels[state] || "") +
          (hasReference && ["working", "waiting", "busy", "unavailable", "error"].includes(state)
            ? " · Último ajuste activo" : "");
        if (syncStatus.textContent !== text) syncStatus.textContent = text;
      }
      renderCaption();
      syncReporter.report();
    },
  });
  function updateSyncContext() {
    subtitleSync.setContext({ version: expectedVersion, serverInstanceId: expectedServerInstanceId,
      subtitleUrl, subtitleLanguage: root.dataset.subtitleLanguage,
      audioIndex: actualAudio.index, audioLanguage: actualAudio.language,
      captions: captionsEnabled && captionsLoaded });
  }

  video.controls = false;
  root.classList.add("is-enhanced");
  root.dataset.controlsState = "visible";
  const controlsObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
    root.style.setProperty("--controls-height", `${controls.offsetHeight}px`);
  }) : null;
  controlsObserver?.observe(controls);

  function isFullscreen() {
    return document.fullscreenElement === root;
  }

  function controlsHaveFocus() {
    return controls.contains(document.activeElement) &&
      (keyboardInteraction || document.activeElement.tagName === "SELECT");
  }

  function clearControlsTimer() {
    clearTimeout(controlsTimer);
    controlsTimer = 0;
  }

  function hideControls() {
    clearControlsTimer();
    if (root.clientWidth <= 760 && !isFullscreen()) return;
    if (video.paused || video.ended || playbackFailure || video.error || controlsPointerDown || controlsHaveFocus()) {
      return;
    }
    root.classList.add("is-controls-hidden");
    root.dataset.controlsState = "hidden";
  }

  function scheduleControlsHide() {
    clearControlsTimer();
    if (root.clientWidth <= 760 && !isFullscreen()) return;
    if (video.paused || video.ended || playbackFailure || video.error || controlsPointerDown || controlsHaveFocus()) {
      return;
    }
    controlsTimer = setTimeout(hideControls, CONTROLS_HIDE_DELAY);
  }

  function showControls({ schedule = true } = {}) {
    clearControlsTimer();
    root.classList.remove("is-controls-hidden");
    root.dataset.controlsState = "visible";
    if (schedule) {
      scheduleControlsHide();
    }
  }

  const roomReady = roomPanel?.querySelector("[data-room-ready]");
  const roomMessage = roomPanel?.querySelector("[data-room-message]");
  const roomPhase = roomPanel?.querySelector("[data-room-phase]");
  const roomDebug = roomPanel && new URLSearchParams(location.search).get("debug") === "sync"
    ? roomPanel.querySelector("[data-room-debug]") : null;
  if (roomDebug) roomDebug.hidden = false;
  let roomNotice = "";

  function setRoomMessage(text = "") {
    roomNotice = text;
    if (roomMessage) roomMessage.textContent = text;
  }

  function renderRoom(state, { ready, controller }) {
    if (!roomPanel) return;
    const labels = { waiting: "Pendiente de «Listo»", ready: "Listo", loading: "Cargando",
      playing: "Reproduciendo", paused: "En pausa", disconnected: "Desconectado" };
    for (const roleName of ["host", "guest"]) {
      const target = roomPanel.querySelector(`[data-room-person="${roleName}"]`);
      const participant = state.participants?.[roleName];
      if (!target || !participant) continue;
      const text = roleName === "guest" && !participant.joined ? "Sin invitado todavía"
        : labels[participant.state] || participant.state;
      target.textContent = text;
      target.dataset.state = roleName === "guest" && !participant.joined ? "absent" : participant.state;
    }
    const roleLabel = role => role === "guest" ? "el invitado" : "el anfitrión";
    const reasons = {
      waiting_ready: "Esperando a que los dos pulséis «Listo».",
      source_changed: "Nuevo contenido: pulsad «Listo» para continuar.",
      host: "En pausa por el anfitrión.",
      loading: `En pausa: ${roleLabel(state.pauseReason?.role)} está cargando el vídeo.`,
      disconnected: `En pausa: ${roleLabel(state.pauseReason?.role)} se ha desconectado.`,
      guest_left: "En pausa: el invitado ha salido de la sala.",
      not_ready: `En pausa: ${roleLabel(state.pauseReason?.role)} tiene que volver a pulsar «Listo».`,
    };
    if (roomPhase) {
      roomPhase.textContent = state.phase === "playing" ? "Reproduciendo a la vez."
        : reasons[state.pauseReason?.code] || "En pausa.";
    }
    if (roomReady) roomReady.hidden = ready;
    if (roomRole === "host" && !controller) setRoomMessage("Otro reproductor de la red local controla la sala.");
    else if (roomNotice === "Otro reproductor de la red local controla la sala.") setRoomMessage("");
  }

  function setMessage(text = "") {
    text = playbackFailure || text;
    root.classList[playbackFailure ? "add" : "remove"]("has-playback-error");
    message.textContent = text;
    message.hidden = !text;
  }

  function marathonButton(action, label, item, disabled = false) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.marathonAction = action;
    button.dataset.marathonId = item.id;
    button.textContent = label;
    button.disabled = marathonBusy || disabled;
    const actionLabel = {
      "move-up": "Subir",
      "move-down": "Bajar",
      remove: "Quitar",
    }[action];
    button.setAttribute("aria-label", `${actionLabel} ${item.title}`);
    return button;
  }

  function renderMarathon(state) {
    if (!marathonRoot || !marathonList) return;
    if (!state) {
      marathonState = null;
      marathonFingerprint = "";
      marathonRoot.hidden = true;
      cancelMarathonCountdown();
      return;
    }
    const fingerprint = JSON.stringify(state);
    if (fingerprint === marathonFingerprint) {
      marathonState = state;
      return;
    }
    marathonFingerprint = fingerprint;
    const focused = document.activeElement === document.body && marathonFocus
      ? marathonFocus : document.activeElement;
    marathonFocus = null;
    const focusAction = marathonRoot.contains(focused) ? focused.dataset.marathonAction : null;
    const focusId = focused?.dataset?.marathonId;
    const focusIndex = marathonState?.items?.findIndex(item => item.id === focusId) ?? -1;
    marathonState = state;
    marathonRoot.hidden = false;
    if (marathonToggle) {
      marathonToggle.textContent = state.autoplay
        ? "Parar después de este episodio"
        : "Activar reproducción automática";
      marathonToggle.setAttribute(
        "aria-pressed",
        String(Boolean(state.autoplay)),
      );
      marathonToggle.disabled = marathonBusy;
    }
    if (marathonAdvance) {
      marathonAdvance.disabled =
        marathonBusy || !state.canAdvance;
    }
    if (marathonUndo) {
      marathonUndo.hidden = !state.canUndo;
      marathonUndo.disabled = marathonBusy || !state.canUndo;
      marathonUndo.textContent = state.undoTitle ? `Deshacer: ${state.undoTitle}` : "Deshacer última eliminación";
    }
    if (marathonWarning) {
      marathonWarning.textContent = state.warning ?? "";
      marathonWarning.hidden = !state.warning;
    }
    marathonList.replaceChildren();
    if (!state.items?.length) {
      const empty = document.createElement("li");
      empty.className = "marathon-empty";
      empty.textContent = "No hay más episodios preparados.";
      marathonList.append(empty);
    }
    (state.items || []).forEach((item, index) => {
      const row = document.createElement("li");
      row.className =
        `marathon-item${item.prepared ? "" : " is-unavailable"}`;
      row.dataset.marathonItem = item.id;

      const content = document.createElement("div");
      const title = document.createElement("strong");
      title.className = "marathon-item-title";
      title.textContent = item.title;
      const meta = document.createElement("span");
      meta.className = "marathon-item-meta";
      const availability = item.prepared
        ? `${item.sourceCount} ${item.sourceCount === 1 ? "fuente preparada" : "fuentes preparadas"}`
        : item.error || "Fuente no disponible";
      meta.textContent =
        `T${item.season} · E${item.episode} · ${availability}`;
      content.append(title, meta);

      const actions = document.createElement("div");
      actions.className = "marathon-item-actions";
      actions.append(
        marathonButton("move-up", "↑", item, index === 0),
        marathonButton(
          "move-down",
          "↓",
          item,
          index === state.items.length - 1,
        ),
        marathonButton("remove", "Quitar", item),
      );
      row.append(content, actions);
      marathonList.append(row);
    });
    if (focusAction && !marathonBusy) {
      const buttons = [...marathonRoot.querySelectorAll("[data-marathon-action]")].filter(item => !item.disabled && !item.hidden);
      const neighborId = state.items?.[Math.min(Math.max(0, focusIndex), state.items.length - 1)]?.id;
      const target = buttons.find(item => item.dataset.marathonAction === focusAction && item.dataset.marathonId === focusId)
        || buttons.find(item => item.dataset.marathonId === (focusId || neighborId))
        || buttons.find(item => item.dataset.marathonId === neighborId && item.dataset.marathonAction === focusAction)
        || buttons.find(item => item.dataset.marathonId === neighborId)
        || buttons[0];
      target?.focus({ preventScroll: true });
    }
  }

  function setMarathonBusy(busy, text = "") {
    if (busy && marathonRoot?.contains(document.activeElement)) marathonFocus = document.activeElement;
    marathonBusy = busy;
    if (busy) marathonRevision++;
    if (marathonOperation) marathonOperation.textContent = text;
    marathonRoot?.setAttribute("aria-busy", String(busy));
    if (busy) {
      for (const button of marathonRoot?.querySelectorAll("[data-marathon-action]") || []) {
        if (button.dataset.marathonAction !== "cancel-countdown") button.disabled = true;
      }
    }
  }

  function cancelMarathonCountdown(messageText = "") {
    clearInterval(marathonCountdownTimer);
    marathonCountdownTimer = 0;
    marathonCountdownRemaining = 0;
    if (marathonCountdown) {
      marathonCountdown.hidden = true;
    }
    if (messageText) {
      setMessage(messageText);
    }
  }

  function updateMarathonCountdown() {
    if (marathonCountdownText) {
      const nextTitle =
        marathonState?.items?.[0]?.title ?? "el siguiente episodio";
      marathonCountdownText.textContent =
        `Siguiente: ${nextTitle}. Reproducción en ${marathonCountdownRemaining} s.`;
    }
  }

  async function postForm(path, values = {}) {
    const body = new URLSearchParams();
    for (const [name, value] of Object.entries(values)) {
      body.set(name, String(value));
    }
    body.set("version", String(expectedVersion));
    body.set("serverInstanceId", expectedServerInstanceId);
    const controller = new AbortController();
    mutationControllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
    const response = await fetch(path, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body,
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (controller.signal.aborted) throw new Error("La solicitud tardó demasiado. Comprueba la conexión e inténtalo de nuevo.");
    if (!response.ok) {
      const error = new Error(response.status === 409
        ? "La fuente ha cambiado. Recarga la página para actualizar la cola."
        : payload.error || `HTTP ${response.status}`);
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    return payload;
    } finally {
      clearTimeout(timeout);
      mutationControllers.delete(controller);
    }
  }

  function updateDelayState() {
    const delay = playbackSubtitleDelay();
    root.dataset.currentDelay = String(delay);
    if (delayState) {
      const sign = delay > 0 ? "+" : "";
      delayState.textContent =
        `${syncEnabled ? "Ajuste sobre Auto-sync" : "Sincronización"} ${sign}${delay.toFixed(2).replace(".", ",")} s`;
    }
  }

  function playbackSubtitleDelay() {
    return subtitleDelay - (syncEnabled ? syncManualBaseline : 0);
  }

  async function advanceMarathon() {
    if (marathonBusy || !marathonState?.canAdvance) {
      return;
    }
    setMarathonBusy(true, "Preparando el siguiente episodio…");
    cancelMarathonCountdown();
    setMessage("Preparando el siguiente episodio…");
    if (marathonAdvance) {
      marathonAdvance.disabled = true;
    }
    try {
      await postForm("/api/marathon/advance", {
        id: marathonState.items[0].id,
      });
      location.reload();
    } catch (error) {
      if (disposed) return;
      setMessage();
      setMarathonBusy(false, error.status === 409 ? error.message : "No se pudo abrir el siguiente episodio. Inténtalo de nuevo.");
      marathonFingerprint = "";
      renderMarathon(marathonState);
    }
  }

  function startMarathonCountdown() {
    if (
      !shouldStartMarathonCountdown({
        ended: video.ended,
        autoplay: marathonState?.autoplay,
        canAdvance: marathonState?.canAdvance,
        itemCount: marathonState?.items?.length,
      })
    ) {
      return;
    }
    cancelMarathonCountdown();
    marathonCountdownRemaining = Math.max(
      3,
      Number(marathonState.countdownSeconds) || 10,
    );
    if (marathonCountdown) {
      marathonCountdown.hidden = false;
    }
    updateMarathonCountdown();
    marathonCountdownTimer = setInterval(() => {
      marathonCountdownRemaining -= 1;
      if (marathonCountdownRemaining <= 0) {
        cancelMarathonCountdown();
        advanceMarathon();
        return;
      }
      updateMarathonCountdown();
    }, 1000);
  }

  async function handleMarathonAction(event) {
    const button = event.target.closest?.("[data-marathon-action]");
    if (!button || !marathonRoot?.contains(button) || marathonBusy) {
      return;
    }
    const action = button.dataset.marathonAction;
    if (action === "cancel-countdown") {
      cancelMarathonCountdown("Cuenta atrás cancelada.");
      return;
    }
    if (action === "advance") {
      await advanceMarathon();
      return;
    }
    setMarathonBusy(true, "Actualizando la cola…");
    try {
      let result;
      if (action === "toggle-autoplay") {
        cancelMarathonCountdown();
        result = await postForm("/api/marathon/settings", {
          autoplay: !marathonState?.autoplay,
          countdownSeconds:
            marathonState?.countdownSeconds ?? 10,
          queueSize: marathonState?.queueSize ?? 5,
        });
      } else if (action === "move-up" || action === "move-down") {
        result = await postForm("/api/marathon/move", {
          id: button.dataset.marathonId,
          direction: action === "move-up" ? -1 : 1,
        });
      } else if (action === "remove") {
        result = await postForm("/api/marathon/remove", {
          id: button.dataset.marathonId,
        });
      } else if (action === "undo") {
        result = await postForm("/api/marathon/undo");
      }
      if (disposed) return;
      setMarathonBusy(false, "Cola actualizada.");
      marathonFingerprint = "";
      if (result?.marathon) {
        renderMarathon(result.marathon);
      }
    } catch (error) {
      if (disposed) return;
      setMarathonBusy(false, error.status === 409 ? error.message : "No se pudo actualizar la cola. Comprueba la conexión e inténtalo de nuevo.");
      marathonFingerprint = "";
      renderMarathon(marathonState);
    }
  }

  function storedPosition() {
    if (!resumeKey) {
      return null;
    }
    try {
      return localStorage.getItem(resumeKey);
    } catch {
      return null;
    }
  }

  function restorePosition() {
    if (positionRestored) {
      return;
    }
    positionRestored = true;
    // In a room the shared position wins over this browser's saved position.
    if (roomUrl) {
      root.dataset.resumeState = "room";
      return;
    }
    const restored = resumeTime(storedPosition(), video.duration);
    if (restored === null) {
      root.dataset.resumeState = "fresh";
      return;
    }
    video.currentTime = restored;
    lastSavedPosition = restored;
    root.dataset.resumeState = "restored";
    updateClock();
    renderCaption();
  }

  function savePosition(force = false) {
    if (hasPlayed && positionRestored && video.readyState >= 2 && !video.seeking) {
      progressReporter.report(video.currentTime, video.duration, force);
    }
    if (!resumeKey || !positionRestored) {
      return;
    }
    if (video.ended) {
      try {
        localStorage.removeItem(resumeKey);
        if (localProgress) localProgress.textContent = "Reproducción terminada; posición local borrada.";
      } catch {
        if (localProgress) localProgress.textContent = "El navegador no permite actualizar el progreso local.";
      }
      return;
    }
    if (
      !Number.isFinite(video.currentTime) ||
      video.currentTime < 1 ||
      (!force && Math.abs(video.currentTime - lastSavedPosition) < 2)
    ) {
      return;
    }
    try {
      localStorage.setItem(resumeKey, String(video.currentTime));
      lastSavedPosition = video.currentTime;
      root.dataset.resumeState = "saved";
      if (localProgress) localProgress.textContent = "Progreso guardado en este navegador.";
    } catch {
      root.dataset.resumeState = "unavailable";
      if (localProgress) localProgress.textContent = "El navegador no permite guardar el progreso local.";
    }
  }

  function renderCaption() {
    const activeCue =
      captionsEnabled && captionsLoaded
        ? cueAtTime(syncEnabled ? syncedCues : cues, video.currentTime, playbackSubtitleDelay())
        : null;
    const nextCaption = activeCue?.text ?? "";
    if (nextCaption === lastCaption) {
      return;
    }
    lastCaption = nextCaption;
    caption.textContent = nextCaption;
    caption.hidden = !nextCaption;
  }

  function updateClock() {
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const progress = duration ? (video.currentTime / duration) * 1000 : 0;
    seek.value = String(Math.max(0, Math.min(1000, progress)));
    const currentText = formatClock(video.currentTime);
    const durationText = formatClock(duration);
    const nextClock = `${currentText} / ${durationText}`;
    if (nextClock !== lastClock) {
      lastClock = nextClock;
      seek.setAttribute("aria-valuetext", `${currentText} de ${durationText}`);
      clock.textContent = nextClock;
    }
  }

  function showSeekFeedback(offsetSeconds, side) {
    clearTimeout(feedbackTimer);
    const sign = offsetSeconds < 0 ? "−" : "+";
    seekFeedback.textContent = `${sign}${Math.abs(offsetSeconds)} s`;
    seekFeedback.dataset.side = side;
    seekFeedback.classList.remove("is-visible");
    void seekFeedback.offsetWidth;
    seekFeedback.classList.add("is-visible");
    feedbackTimer = setTimeout(() => {
      seekFeedback.classList.remove("is-visible");
      seekFeedback.textContent = "";
    }, 800);
  }

  function seekBy(offsetSeconds, side) {
    if (room) {
      room.seek(seekTargetTime(video.currentTime, video.duration, offsetSeconds));
      if (roomRole === "host") showSeekFeedback(offsetSeconds, side);
      showControls();
      return;
    }
    video.currentTime = seekTargetTime(
      video.currentTime,
      video.duration,
      offsetSeconds,
    );
    updateClock();
    renderCaption();
    savePosition(true);
    showSeekFeedback(offsetSeconds, side);
    showControls();
  }

  function updatePlayButton() {
    const playing = !video.paused && !video.ended;
    playButton.textContent = playing ? "Ⅱ" : "▶";
    playButton.setAttribute(
      "aria-label",
      playing ? "Pausar" : "Reproducir",
    );
    playButton.title = playing ? "Pausar (espacio)" : "Reproducir (espacio)";
  }

  function updateVolume() {
    if (video.volume > 0) lastPositiveVolume = video.volume;
    volume.value = String(video.volume);
    volume.setAttribute("aria-valuetext", `${Math.round(video.volume * 100)} %${video.muted ? ", silenciado" : ""}`);
    muteButton.textContent = video.muted || video.volume === 0 ? "MUDO" : "VOL";
    muteButton.setAttribute(
      "aria-label",
      video.muted || video.volume === 0 ? "Activar sonido" : "Silenciar",
    );
  }

  function toggleMute() {
    if (video.muted || video.volume === 0) {
      if (video.volume === 0) video.volume = lastPositiveVolume;
      video.muted = false;
    } else video.muted = true;
    updateVolume();
  }

  function tick() {
    updateClock();
    renderCaption();
    if (!video.paused && !video.ended) {
      animationFrame = requestAnimationFrame(tick);
    }
  }

  function startTicking() {
    cancelAnimationFrame(animationFrame);
    animationFrame = requestAnimationFrame(tick);
  }

  async function togglePlayback() {
    if (room) {
      room.toggle();
      return;
    }
    if (video.paused || video.ended) {
      audioPlayback?.resume();
      try {
        await video.play();
        if (playbackFailure === "No se pudo reanudar. Pulsa Reproducir otra vez o Reintentar.") {
          playbackFailure = "";
          setMessage();
          if (retryButton) retryButton.hidden = true;
          scheduleControlsHide();
        }
      } catch (error) {
        if (error.name !== "AbortError") {
          playbackFailure = "No se pudo reanudar. Pulsa Reproducir otra vez o Reintentar.";
          setMessage();
          showControls({ schedule: false });
          if (retryButton) retryButton.hidden = false;
        }
      }
    } else {
      audioPlayback?.pause();
      video.pause();
    }
  }

  async function toggleFullscreen() {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else if (root.requestFullscreen) {
      await root.requestFullscreen();
    } else if (video.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
    }
  }

  function surfaceSide(clientX) {
    const bounds = root.getBoundingClientRect();
    return clientX < bounds.left + bounds.width / 2
      ? "backward"
      : "forward";
  }

  function handleSurfacePointerUp(event) {
    if (
      event.button !== 0 ||
      event.target?.closest?.(".player-controls")
    ) {
      return;
    }

    const now = performance.now();
    const side = surfaceSide(event.clientX);
    const isDoubleTap =
      Boolean(lastSurfaceTap) &&
      lastSurfaceTap?.pointerType === event.pointerType &&
      (event.pointerType !== "touch" || lastSurfaceTap?.side === side) &&
      now - lastSurfaceTap.time <= DOUBLE_TAP_DELAY;

    clearTimeout(surfaceTapTimer);
    if (isDoubleTap) {
      event.preventDefault();
      lastSurfaceTap = null;
      if (event.pointerType === "touch") {
        seekBy(side === "backward" ? -SEEK_STEP : SEEK_STEP, side);
      } else {
        toggleFullscreen().catch(() => setMessage("No se pudo cambiar a pantalla completa."));
      }
      return;
    }

    lastSurfaceTap = { side, time: now, pointerType: event.pointerType };
    surfaceTapTimer = setTimeout(() => {
      lastSurfaceTap = null;
      togglePlayback();
    }, DOUBLE_TAP_DELAY);
  }

  async function loadSubtitles(nextUrl = subtitleUrl) {
    if (disposed) return;
    subtitleController?.abort();
    const previousUrl = subtitleUrl;
    subtitleUrl = String(nextUrl ?? "");
    root.dataset.subtitleUrl = subtitleUrl;
    const generation = ++subtitleLoadGeneration;
    if (subtitleRetry) subtitleRetry.hidden = true;
    cues = [];
    captionsLoaded = false;
    updateSyncContext();
    renderCaption();
    if (!subtitleUrl) {
      captionsEnabled = false;
      captionsButton.disabled = true;
      captionsButton.setAttribute("aria-label", "Subtítulos no disponibles");
      captionsButton.setAttribute("aria-pressed", "false");
      if (delayState) {
        delayState.textContent = "Sin subtítulos";
      }
      return;
    }

    if (!previousUrl) {
      captionsEnabled = true;
      captionsButton.setAttribute("aria-pressed", "true");
    }

    captionsButton.disabled = true;
    captionsButton.title = "Cargando subtítulos";
    const controller = new AbortController();
    subtitleController = controller;
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(subtitleUrl, { cache: "no-store", signal: controller.signal });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const nextCues = parseWebVtt(await response.text());
      if (controller.signal.aborted) throw new Error("Subtitle request timed out");
      if (disposed || generation !== subtitleLoadGeneration) {
        return;
      }
      cues = nextCues;
      captionsLoaded = cues.length > 0;
      updateSyncContext();
      captionsButton.disabled = !captionsLoaded;
      captionsButton.title = captionsLoaded
        ? "Activar o desactivar subtítulos (C)"
        : "Subtítulos no disponibles";
      root.dataset.subtitleState = captionsLoaded ? "ready" : "empty";
      renderCaption();
      updateDelayState();
    } catch {
      if (disposed || generation !== subtitleLoadGeneration) {
        return;
      }
      captionsLoaded = false;
      captionsButton.disabled = true;
      captionsButton.title = "No se pudieron cargar los subtítulos";
      root.dataset.subtitleState = "error";
      if (subtitleRetry) subtitleRetry.hidden = false;
      if (delayState) {
        delayState.textContent = "No se pudieron cargar los subtítulos. Pulsa Reintentar subtítulos.";
      }
    } finally {
      clearTimeout(timeout);
      if (subtitleController === controller) subtitleController = null;
    }
  }

  async function pollStatus() {
    if (disposed || statusController || marathonBusy) return;
    const revision = marathonRevision;
    const controller = new AbortController();
    statusController = controller;
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(statusUrl, { cache: "no-store", signal: controller.signal });
      if (!response.ok) {
        return;
      }
      const status = await response.json();
      if (disposed || controller.signal.aborted || marathonBusy || revision !== marathonRevision) return;
      if (
        shouldReloadPlayer(status, {
          version: expectedVersion,
          serverInstanceId: expectedServerInstanceId,
        }) ||
        (roomRole === "host" && status.room && Boolean(status.room.open) !== Boolean(roomUrl))
      ) {
        room?.destroy();
        subtitleSync.destroy();
        syncReporter.destroy();
        location.reload();
        return;
      }
      if (Object.hasOwn(status, "marathon")) {
        renderMarathon(status.marathon);
        if (!status.marathon?.autoplay) {
          cancelMarathonCountdown();
        }
      }
      if (status.subtitleLanguage !== undefined && status.subtitleLanguage !== root.dataset.subtitleLanguage) {
        root.dataset.subtitleLanguage = status.subtitleLanguage;
        updateSyncContext();
      }
      if (subtitleStatus && typeof status.subtitleStatus === "string") {
        subtitleStatus.textContent = status.subtitleStatus;
      }
      if (String(status.subtitleUrl ?? "") !== subtitleUrl) {
        loadSubtitles(status.subtitleUrl);
      }
      const nextDelay = numericDelay(status.subtitleDelay);
      if (nextDelay !== subtitleDelay) {
        subtitleDelay = nextDelay;
        updateDelayState();
        renderCaption();
      }
    } catch {
      // A transient status failure must not interrupt playback.
    } finally {
      clearTimeout(timeout);
      if (statusController === controller) statusController = null;
    }
  }

  playButton.addEventListener("click", () => {
    togglePlayback();
    showControls();
  });
  root.addEventListener("pointerup", handleSurfacePointerUp);
  root.addEventListener("dblclick", (event) => {
    if (!event.target?.closest?.(".player-controls")) {
      event.preventDefault();
    }
  });
  root.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch") return;
    if (!keyboardInteraction && document.activeElement?.tagName === "SELECT" &&
        controls.contains(document.activeElement) && !controls.contains(event.target)) {
      document.activeElement.blur();
    }
    showControls();
  });
  root.addEventListener("pointerdown", () => {
    keyboardInteraction = false;
  }, { capture: true });
  controls.addEventListener("change", (event) => {
    if (!keyboardInteraction && event.target.tagName === "SELECT") {
      event.target.blur();
      showControls();
    }
  });
  controls.addEventListener("pointerdown", () => {
    controlsPointerDown = true;
    showControls({ schedule: false });
  });
  const finishControlsPointer = () => {
    if (!controlsPointerDown) return;
    controlsPointerDown = false;
    scheduleControlsHide();
  };
  window.addEventListener("pointerup", finishControlsPointer);
  window.addEventListener("pointercancel", finishControlsPointer);
  const handleKeyboardInteraction = () => {
    keyboardInteraction = true;
    if (root.contains(document.activeElement)) showControls();
  };
  document.addEventListener("keydown", handleKeyboardInteraction, true);
  controls.addEventListener("focusin", () => {
    showControls();
  });
  controls.addEventListener("focusout", () => {
    setTimeout(scheduleControlsHide);
  });
  video.addEventListener("play", () => {
    hasPlayed = true;
    cancelMarathonCountdown();
    setMessage();
    updatePlayButton();
    startTicking();
    scheduleControlsHide();
  });
  video.addEventListener("pause", () => {
    showControls({ schedule: false });
    cancelAnimationFrame(animationFrame);
    updatePlayButton();
    updateClock();
    renderCaption();
    savePosition(true);
  });
  video.addEventListener("ended", () => {
    showControls({ schedule: false });
    updatePlayButton();
    savePosition(true);
    startMarathonCountdown();
  });
  video.addEventListener("loadedmetadata", () => {
    restorePosition();
    updateClock();
  });
  video.addEventListener("durationchange", updateClock);
  video.addEventListener("timeupdate", () => {
    subtitleSync.tick(video.currentTime, video.duration);
    updateClock();
    renderCaption();
    savePosition();
  });
  video.addEventListener("seeked", renderCaption);
  const syncSeek = () => subtitleSync.seek(video.currentTime, video.duration);
  video.addEventListener("seeking", syncSeek);
  video.addEventListener("waiting", () => setMessage("Cargando vídeo…"));
  video.addEventListener("playing", () => {
    if (!root.dataset.hlsUrl) playbackFailure = "";
    setMessage();
    scheduleControlsHide();
  });
  video.addEventListener("canplay", () => setMessage());
  video.addEventListener("error", () => {
    audioPlayback?.nativeError();
    const reasons = { 2: "Se interrumpió la conexión del vídeo.",
      3: "El navegador no pudo decodificar el vídeo (error 3).",
      4: "El navegador no admite esta fuente de vídeo (error 4)." };
    playbackFailure = `${reasons[video.error?.code] || "No se pudo reproducir esta fuente."} Pulsa Reintentar; si continúa, elige otra en Stremio.`;
    video.pause?.();
    showControls({ schedule: false });
    if (retryButton) retryButton.hidden = false;
    setMessage(playbackFailure);
  });

  seek.addEventListener("input", () => {
    if (roomUrl) return;
    if (Number.isFinite(video.duration) && video.duration > 0) {
      video.currentTime = (Number(seek.value) / 1000) * video.duration;
      updateClock();
      renderCaption();
    }
  });
  // In a room the host's seek is sent once the slider is released.
  seek.addEventListener("change", () => {
    if (room && Number.isFinite(video.duration) && video.duration > 0) {
      room.seek((Number(seek.value) / 1000) * video.duration);
    }
  });

  muteButton.addEventListener("click", toggleMute);
  volume.addEventListener("input", () => {
    video.volume = Number(volume.value);
    video.muted = video.volume === 0;
    updateVolume();
  });
  video.addEventListener("volumechange", updateVolume);

  captionsButton.addEventListener("click", () => {
    captionsEnabled = !captionsEnabled;
    captionsButton.setAttribute("aria-pressed", String(captionsEnabled));
    updateSyncContext();
    renderCaption();
  });
  const toggleSync = () => {
    subtitleSync.tick(video.currentTime, video.duration);
    subtitleSync.setEnabled(!syncEnabled);
  };
  syncButton?.addEventListener("click", toggleSync);
  marathonRoot?.addEventListener("click", handleMarathonAction);

  fullscreenButton.addEventListener("click", toggleFullscreen);
  document.addEventListener("fullscreenchange", () => {
    const fullscreen = isFullscreen();
    fullscreenButton.setAttribute(
      "aria-label",
      fullscreen ? "Salir de pantalla completa" : "Pantalla completa",
    );
    showControls();
  });

  root.addEventListener("keydown", (event) => {
    if (["BUTTON", "INPUT", "SELECT"].includes(event.target.tagName)) {
      return;
    }
    showControls();
    const key = event.key.toLowerCase();
    if (key === " " || key === "k") {
      event.preventDefault();
      togglePlayback();
    } else if (key === "arrowleft") {
      event.preventDefault();
      seekBy(-SEEK_STEP, "backward");
    } else if (key === "arrowright") {
      event.preventDefault();
      seekBy(SEEK_STEP, "forward");
    } else if (key === "m") {
      toggleMute();
    } else if (key === "c" && captionsLoaded) {
      captionsButton.click();
    } else if (key === "f") {
      toggleFullscreen();
    }
  });

  if (!root.requestFullscreen && !video.webkitEnterFullscreen) {
    fullscreenButton.hidden = true;
  }

  updatePlayButton();
  showControls();
  updateVolume();
  updateClock();
  updateDelayState();
  if (video.readyState >= 1) {
    restorePosition();
  }
  if (video.error) {
    setMessage(
      "Este navegador no puede reproducir esta fuente. Elige otra en Stremio.",
    );
  } else if (video.readyState >= 3) {
    setMessage();
  } else {
    setMessage("Preparando vídeo…");
  }
  loadSubtitles();
  const audioPlayback = root.dataset.hlsUrl ? startAudioPlayback({
    video,
    select: audioSelect,
    url: root.dataset.hlsUrl,
    onTrackChange(track) { actualAudio = track; updateSyncContext(); },
    onError(text) {
      playbackFailure = text;
      showControls({ schedule: false });
      setMessage(text);
      if (retryButton) retryButton.hidden = false;
    },
    onRecovered() {
      playbackFailure = "";
      setMessage();
      scheduleControlsHide();
      if (retryButton) retryButton.hidden = true;
    },
  }) : null;
  if (roomUrl) {
    if (roomRole === "guest") seek.disabled = true;
    room = createRoomSync({
      video,
      baseUrl: roomUrl,
      role: roomRole,
      version: expectedVersion,
      onState: renderRoom,
      onMessage: setRoomMessage,
      onDrift(drift) {
        if (roomDebug) roomDebug.textContent = `Desfase: ${drift >= 0 ? "+" : ""}${drift.toFixed(2)} s`;
      },
      onStale() { room?.destroy(); location.reload(); },
      onEnded(reason) {
        if (roomRole === "host") { location.reload(); return; }
        const text = reason === "expelled"
          ? "El anfitrión ha retirado esta invitación."
          : "El anfitrión ha cerrado la sala.";
        playbackFailure = text;
        setMessage(text);
        setRoomMessage(text);
        if (roomReady) roomReady.hidden = true;
        audioPlayback?.destroy();
      },
    });
    roomReady?.addEventListener("click", () => room?.markReady());
  }
  const retryPlayback = () => { savePosition(true); window.location.reload(); };
  retryButton?.addEventListener("click", retryPlayback);
  const retrySubtitles = () => loadSubtitles();
  subtitleRetry?.addEventListener("click", retrySubtitles);
  pollStatus();
  const statusTimer = setInterval(pollStatus, 1000);
  function stopRequests() {
    disposed = true;
    room?.destroy();
    controlsObserver?.disconnect();
    subtitleLoadGeneration++;
    subtitleController?.abort();
    statusController?.abort();
    for (const controller of mutationControllers) controller.abort();
    clearInterval(statusTimer);
  }
  const saveOnExit = () => { savePosition(true); stopRequests(); subtitleSync.destroy(); syncReporter.destroy(); audioPlayback?.destroy(); };
  window.addEventListener("pagehide", saveOnExit);
  const restoreAfterCache = (event) => { if (event.persisted) window.location.reload(); };
  window.addEventListener("pageshow", restoreAfterCache);

  return {
    destroy() {
      stopRequests();
      room?.destroy();
      subtitleSync.destroy();
      syncReporter.destroy();
      syncButton?.removeEventListener("click", toggleSync);
      video.removeEventListener("seeking", syncSeek);
      audioPlayback?.destroy();
      retryButton?.removeEventListener("click", retryPlayback);
      subtitleRetry?.removeEventListener("click", retrySubtitles);
      clearInterval(statusTimer);
      clearControlsTimer();
      window.removeEventListener("pointerup", finishControlsPointer);
      window.removeEventListener("pointercancel", finishControlsPointer);
      document.removeEventListener("keydown", handleKeyboardInteraction, true);
      clearTimeout(surfaceTapTimer);
      clearTimeout(feedbackTimer);
      cancelMarathonCountdown();
      cancelAnimationFrame(animationFrame);
      marathonRoot?.removeEventListener(
        "click",
        handleMarathonAction,
      );
      window.removeEventListener("pagehide", saveOnExit);
      window.removeEventListener("pageshow", restoreAfterCache);
      savePosition(true);
    },
    pollStatus,
    renderCaption,
  };
}

function boot() {
  for (const player of document.querySelectorAll("[data-unilink-player]")) {
    startPlayer(player);
  }
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
}
