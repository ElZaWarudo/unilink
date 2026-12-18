// Watch-together tuning: kept together so real-network tests can adjust them.
export const ROOM_SYNC = Object.freeze({
  correctionMs: 1000,
  seekThreshold: 1.5,
  rateThreshold: 0.25,
  settledThreshold: 0.1,
  pausedTolerance: 0.5,
  slowRate: 0.95,
  fastRate: 1.05,
  sseWatchdogMs: 5000,
  pollMs: 1000,
  reportMs: 5000,
  clockSamples: 5,
  clockRefreshMs: 60000,
});

/** Picks the clock offset from the sample with the shortest round trip. */
export function estimateClockOffset(samples) {
  const valid = samples.filter(sample => Number.isFinite(sample.serverTime) && sample.received >= sample.sent);
  if (!valid.length) return null;
  const best = valid.reduce((left, right) =>
    right.received - right.sent < left.received - left.sent ? right : left);
  return best.serverTime - (best.sent + best.received) / 2;
}

/** Position the shared room expects at a given server time. */
export function expectedRoomPosition(state, serverNow) {
  if (!state || state.phase !== "playing" || serverNow <= state.refTime) return Number(state?.position) || 0;
  return state.position + ((serverNow - state.refTime) / 1000) * (state.rate || 1);
}

/** Decides how to bring the local video back in line with the room. */
export function roomCorrection({ state, serverNow, currentTime, paused, ended = false, duration = Number.NaN,
  settings = ROOM_SYNC }) {
  const expected = expectedRoomPosition(state, serverNow);
  const drift = currentTime - expected;
  const end = Number.isFinite(duration) && duration > 0 ? duration : ended ? currentTime : Infinity;
  if (expected >= end - settings.pausedTolerance) {
    // play() restarts a finished video from 0: let it finish by itself and never play it again.
    const behind = !ended && currentTime < end - settings.seekThreshold;
    return { expected, drift, seek: behind ? end : null, rate: 1 };
  }
  if (state.phase !== "playing") {
    return { expected, drift, pause: !paused, seek: Math.abs(drift) > settings.pausedTolerance ? expected : null, rate: 1 };
  }
  if (serverNow < state.refTime) {
    return { expected, drift, pause: !paused, seek: Math.abs(drift) > settings.rateThreshold ? expected : null,
      rate: 1, startIn: state.refTime - serverNow };
  }
  if (paused) return { expected, drift, play: true, seek: Math.abs(drift) > settings.pausedTolerance ? expected : null, rate: 1 };
  if (Math.abs(drift) > settings.seekThreshold) return { expected, drift, seek: expected, rate: 1 };
  if (Math.abs(drift) > settings.rateThreshold) return { expected, drift, rate: drift > 0 ? settings.slowRate : settings.fastRate };
  if (Math.abs(drift) < settings.settledThreshold) return { expected, drift, rate: 1 };
  return { expected, drift, rate: null };
}

/**
 * Keeps one <video> aligned with the shared room. The host sends commands; both
 * roles only change playback when the authoritative snapshot arrives.
 */
export function createRoomSync({ video, baseUrl, role, version, fetchImpl = fetch,
  EventSourceImpl = globalThis.EventSource, now = () => Date.now(), setTimer = setTimeout,
  clearTimer = clearTimeout, setRepeat = setInterval, clearRepeat = clearInterval,
  clientId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`,
  settings = ROOM_SYNC, onState = () => {}, onMessage = () => {}, onEnded = () => {}, onStale = () => {},
  onDrift = () => {} }) {
  let offset = 0, state = null, lastSeq = 0, roomId = null, ready = false, stopped = false;
  let source = null, watchdog = null, pollTimer = null, startTimer = null, lastEventAt = 0;
  let reportedState = "", loading = false, applying = false, clockSynced = false;
  let controlling = role !== "host";
  const timers = [];
  const serverNow = () => now() + offset;
  const url = path => `${baseUrl}${path}`;
  const post = (path, body) => fetchImpl(url(path), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000) });

  async function syncClock() {
    const samples = [];
    for (let index = 0; index < settings.clockSamples && !stopped; index++) {
      const sent = now();
      try {
        const response = await fetchImpl(url("clock"), { cache: "no-store", signal: AbortSignal.timeout(5000) });
        const body = await response.json();
        samples.push({ sent, received: now(), serverTime: body.serverTime });
      } catch { /* Partial samples are still useful. */ }
    }
    const estimate = estimateClockOffset(samples);
    if (estimate !== null) { offset = estimate; clockSynced = true; }
    if (state) correct();
  }

  function localState() {
    if (!ready) return "waiting";
    const active = !video.paused && !video.ended;
    // Stalls only matter while playing; a paused player is loading only until it has metadata.
    if (active ? loading : Number(video.readyState ?? 1) < 1) return "loading";
    return active ? "playing" : "paused";
  }

  async function report(force = false) {
    if (stopped || !state) return;
    const next = localState();
    if (!force && next === reportedState) return;
    reportedState = next;
    try {
      const response = await post("report", { version, clientId, state: next,
        position: Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0 });
      if (response.status === 409) onStale();
      else if (response.status === 401 || response.status === 410) end(response.status === 410 ? "closed" : "expelled");
    } catch { reportedState = ""; }
  }

  function setRate(rate) {
    if (rate !== null && video.playbackRate !== rate) video.playbackRate = rate;
  }

  function correct() {
    if (stopped || !state?.open || !ready || applying) return;
    if (video.seeking) return;
    const decision = roomCorrection({ state, serverNow: serverNow(), currentTime: video.currentTime || 0,
      paused: video.paused || video.ended, ended: Boolean(video.ended), duration: video.duration, settings });
    onDrift(decision.drift);
    applying = true;
    try {
      if (decision.pause) video.pause();
      if (decision.seek !== null && decision.seek !== undefined) video.currentTime = decision.seek;
      setRate(decision.rate);
      clearTimer(startTimer);
      startTimer = null;
      if (decision.startIn !== undefined) {
        startTimer = setTimer(() => { startTimer = null; correct(); }, Math.max(0, decision.startIn));
      } else if (decision.play && !loading) {
        const attempt = video.play();
        attempt?.catch?.(error => {
          if (error?.name === "NotAllowedError") {
            ready = false;
            onMessage("Pulsa Listo para volver a sincronizar la reproducción.");
            report();
          }
        });
      }
    } finally {
      applying = false;
    }
  }

  function apply(snapshot) {
    if (stopped || !snapshot) return;
    if (!snapshot.open) { end("closed"); return; }
    if (snapshot.roomId !== roomId) { roomId = snapshot.roomId; lastSeq = 0; }
    if (snapshot.seq <= lastSeq) return;
    lastSeq = snapshot.seq;
    if (snapshot.version !== version) { onStale(); return; }
    // Until the clock samples finish, the first snapshot timestamp is a reasonable estimate.
    if (state === null && !clockSynced) offset = snapshot.serverTime - now();
    state = snapshot;
    const controls = role !== "host" || snapshot.controllerId === clientId;
    // Reports from a following player are ignored, so the state is sent again on taking control.
    const gainedControl = controls && !controlling;
    controlling = controls;
    onState(snapshot, { ready, controller: controls });
    correct();
    report(gainedControl);
  }

  function stopTransport() {
    source?.close();
    source = null;
    clearTimer(watchdog);
    clearRepeat(pollTimer);
    watchdog = null;
    pollTimer = null;
  }

  async function poll() {
    try {
      const response = await fetchImpl(`${url("state")}?client=${encodeURIComponent(clientId)}`, { cache: "no-store",
        signal: AbortSignal.timeout(5000) });
      if (response.status === 401) { end("expelled"); return; }
      if (response.status === 410) { end("closed"); return; }
      if (response.ok) apply(await response.json());
    } catch { /* Keep polling: the connection may come back. */ }
  }

  function startPolling() {
    if (pollTimer || stopped) return;
    source?.close();
    source = null;
    poll();
    pollTimer = setRepeat(poll, settings.pollMs);
  }

  function connect() {
    if (!EventSourceImpl) { startPolling(); return; }
    source = new EventSourceImpl(`${url("events")}?client=${encodeURIComponent(clientId)}`);
    source.addEventListener("state", event => {
      lastEventAt = now();
      try { apply(JSON.parse(event.data)); } catch { /* Ignore malformed events. */ }
    });
    source.addEventListener("closed", () => end("closed"));
    source.addEventListener("expelled", () => end("expelled"));
    source.addEventListener("error", () => {
      // EventSource retries by itself; a closed source means the server refused the stream.
      if (source?.readyState === 2) startPolling();
    });
    // Some tunnels buffer event streams; fall back to polling when nothing arrives.
    watchdog = setTimer(() => { if (!lastEventAt) startPolling(); }, settings.sseWatchdogMs);
  }

  function end(reason) {
    if (stopped) return;
    stopped = true;
    stopTransport();
    clearTimer(startTimer);
    for (const timer of timers) clearRepeat(timer);
    video.playbackRate = 1;
    video.pause();
    onEnded(reason);
  }

  const onWaiting = () => { loading = true; report(); };
  const onPlaying = () => { loading = false; report(); };
  const onPause = () => { report(); };
  const onCanPlay = () => { const was = loading; loading = false; report(); if (was) correct(); };
  // The shared clock would run past the end: the controlling host stops it where its video finished.
  const onVideoEnded = () => {
    if (role === "host" && state?.phase === "playing" && state.controllerId === clientId) command("pause", video.currentTime);
  };
  video.addEventListener("waiting", onWaiting);
  video.addEventListener("ended", onVideoEnded);
  video.addEventListener("playing", onPlaying);
  video.addEventListener("pause", onPause);
  video.addEventListener("canplay", onCanPlay);
  video.addEventListener("loadedmetadata", onCanPlay);
  timers.push(setRepeat(correct, settings.correctionMs));
  timers.push(setRepeat(() => report(true), settings.reportMs));
  timers.push(setRepeat(syncClock, settings.clockRefreshMs));
  syncClock();
  connect();

  async function command(action, position) {
    if (role !== "host" || stopped) return;
    if (!state) { onMessage("Conectando con la sala…"); return; }
    try {
      const response = await post("command", { action, version, clientId,
        ...(Number.isFinite(position) ? { position: Math.max(0, position) } : {}) });
      const body = await response.json().catch(() => ({}));
      if (response.ok) { apply(body.state); onMessage(""); return; }
      if (body.state === "stale") onStale();
      else onMessage(body.error || "No se pudo enviar la orden.");
    } catch {
      onMessage("No se pudo contactar con la sala. Reintentando…");
    }
  }

  return {
    clientId,
    get state() { return state; },
    get ready() { return ready; },
    /** Must run inside a user gesture so later programmatic play() calls are allowed. */
    markReady() {
      if (ready || stopped) return;
      ready = true;
      if (!state || state.phase !== "playing") {
        const unlock = video.play();
        video.pause();
        unlock?.catch?.(() => {});
      }
      onMessage("");
      if (state) onState(state, { ready, controller: role !== "host" || state.controllerId === clientId });
      correct();
      report(true);
    },
    /** Play/pause intent from the local controls. */
    toggle() {
      if (!ready) { this.markReady(); return; }
      if (role !== "host") { onMessage("El anfitrión controla la reproducción."); return; }
      if (state?.phase === "playing") command("pause", video.currentTime);
      else command("play", video.currentTime);
    },
    seek(position) {
      if (role !== "host") { onMessage("El anfitrión controla la reproducción."); return; }
      command("seek", position);
    },
    destroy() {
      if (stopped) return;
      stopped = true;
      stopTransport();
      clearTimer(startTimer);
      for (const timer of timers) clearRepeat(timer);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("ended", onVideoEnded);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("canplay", onCanPlay);
      video.removeEventListener("loadedmetadata", onCanPlay);
    },
  };
}
