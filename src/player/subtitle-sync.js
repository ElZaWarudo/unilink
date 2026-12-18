export function createSubtitleSyncReporter({ token, getSnapshot, fetchImpl = fetch,
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  const clientId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let sequence = 0, timer = null, inFlight = false, pending = null, stopped = false, rejectedContext = null;
  let observedContext = null, generation = 0;
  const contextKey = value => JSON.stringify([value.serverInstanceId, value.version, value.subtitleUrl]);
  const observe = value => {
    const key = contextKey(value);
    if (key !== observedContext) { observedContext = key; generation++; rejectedContext = null; }
    return { value, epoch: generation };
  };
  const heartbeat = () => {
    if (stopped || !token || timer !== null) return;
    timer = setTimer(() => { timer = null; reporter.report(); heartbeat(); }, 3000);
  };
  async function send({ value, epoch }) {
    inFlight = true;
    let delivered = false;
    try {
      const response = await fetchImpl("/api/subtitle-sync/playback", {
        method: "POST", headers: { "content-type": "application/json", "x-unilink-token": token },
        body: JSON.stringify({ ...value, clientId, sequence: ++sequence }),
        keepalive: true, signal: AbortSignal.timeout(10000),
      });
      delivered = response.ok;
      if (response.status === 409 && epoch === generation) rejectedContext = contextKey(value);
    } catch { /* The next heartbeat retries a failed delivery. */ }
    finally {
      inFlight = false;
      const next = pending; pending = null;
      if (next && (delivered || stopped || next.epoch !== epoch)) send(next);
    }
  }
  const reporter = {
    report() {
      if (!token || stopped) return;
      heartbeat();
      const value = { ...getSnapshot() };
      const report = observe(value);
      if (!value.subtitleUrl || contextKey(value) === rejectedContext) return;
      if (inFlight) pending = report;
      else send(report);
    },
    destroy() {
      if (stopped) return;
      stopped = true; clearTimer(timer); timer = null;
      if (!token) return;
      const value = { ...getSnapshot(), enabled: false, state: "off", automaticOffset: 0, manualBaseline: 0 };
      const report = observe(value);
      if (!value.subtitleUrl || contextKey(value) === rejectedContext) return;
      if (inFlight) pending = report;
      else send(report);
    },
  };
  return reporter;
}

export function isEnglishLanguage(language) {
  return /^(en|eng|english)([-_].*)?$/i.test(String(language || ""));
}

export function appliedSubtitleOffset(corrections) {
  return corrections.findLast(item =>
    [item.start, item.end, item.offset].every(Number.isFinite) && item.end > item.start)?.offset ?? 0;
}

// Keep one reference across the track until a newer reliable match replaces it.
// A uniform shift preserves cue gaps and avoids artificial section boundaries.
export function alignedSubtitleCues(cues, corrections) {
  const offset = appliedSubtitleOffset(corrections);
  return !offset ? cues : cues.map(cue => ({ ...cue,
    start: cue.start + offset, end: cue.end + offset,
  }));
}

export function createSubtitleSyncController({ token, fetchImpl = fetch, onChange = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  const clientId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let context = {}, enabled = false, disposed = false, contextStale = false, generation = 0;
  let jobId = null, timer = null, busy = false, corrections = [], state = "off";
  let stage = null, elapsedMs = 0;
  let attempted = new Map(), failures = 0, requestSequence = 0, position = 0, duration = 0, pendingBucket = null;
  const headers = { "content-type": "application/json", "x-unilink-token": token };
  const eligible = () => context.captions && isEnglishLanguage(context.subtitleLanguage) &&
    Number.isInteger(context.audioIndex) && context.audioIndex >= 0 &&
    (!context.audioLanguage || /^(und|unknown)$/i.test(context.audioLanguage) || isEnglishLanguage(context.audioLanguage));
  const emit = (next, progress = {}) => {
    state = next;
    stage = next === "working" ? progress.stage || null : null;
    elapsedMs = next === "working" && Number.isFinite(progress.elapsedMs) ? Math.max(0, progress.elapsedMs) : 0;
    onChange({ state, stage, elapsedMs, enabled, eligible: Boolean(eligible()), corrections });
  };
  const cancelJob = id => {
    if (id) fetchImpl(`/api/subtitle-sync?job=${encodeURIComponent(id)}`, { method: "DELETE", headers }).catch(() => {});
  };
  const cancel = () => {
    if (pendingBucket !== null) attempted.delete(pendingBucket);
    pendingBucket = null;
    generation++; clearTimer(timer); timer = null; busy = false;
    cancelJob(jobId); jobId = null;
  };
  async function request(path, options = {}) {
    const response = await fetchImpl(path, { ...options, headers, signal: AbortSignal.timeout(15000) });
    const payload = await response.json();
    if (!response.ok && !["unavailable", "busy", "stale", "error", "insufficient"].includes(payload.state))
      throw new Error("Subtitle synchronization failed");
    return payload;
  }
  const retry = (next, epoch) => {
    if (pendingBucket !== null) attempted.delete(pendingBucket);
    pendingBucket = null;
    cancelJob(jobId); jobId = null;
    emit(next);
    const delay = Math.min(30000, (next === "busy" ? 10000 : 2000) * 2 ** Math.min(failures++, 4));
    timer = setTimer(() => {
      if (epoch !== generation || disposed || !enabled) return;
      timer = null;
      checkCapability(epoch);
    }, delay);
  };
  async function checkCapability(epoch) {
    busy = true;
    try {
      const capability = await request("/api/subtitle-sync");
      if (epoch !== generation || disposed || !enabled) return;
      if (capability.state === "stale") { contextStale = true; emit("stale"); return; }
      if (!capability.available) { retry("unavailable", epoch); return; }
      busy = false; emit("waiting"); controller.tick(position, duration);
    } catch {
      if (epoch === generation && !disposed && enabled) retry("error", epoch);
    } finally { if (epoch === generation && state !== "working") busy = false; }
  }
  async function run(time, bucket, epoch, poll = false) {
    pendingBucket = bucket;
    busy = true;
    try {
      const result = await request(poll ? `/api/subtitle-sync?job=${encodeURIComponent(jobId)}` : "/api/subtitle-sync", poll ? {} : {
        method: "POST", body: JSON.stringify({ serverInstanceId: context.serverInstanceId, version: context.version,
            subtitleUrl: context.subtitleUrl, audioIndex: context.audioIndex, time, duration,
            requestId: `${clientId}:${epoch}:${bucket}:${++requestSequence}` }),
      });
      if (epoch !== generation || disposed || !enabled) {
        if (result.state === "working") cancelJob(result.jobId);
        return;
      }
      if (result.state === "working" && result.jobId) {
        jobId = result.jobId;
        if (state !== "working" || stage !== (result.stage || null) || elapsedMs !== (result.elapsedMs || 0)) emit("working", result);
        timer = setTimer(() => {
          if (epoch !== generation || disposed || !enabled) return;
          timer = null; run(time, bucket, epoch, true);
        }, 1000);
      } else {
        if (result.state === "ready" && result.result &&
            [result.result.start, result.result.end, result.result.offset].every(Number.isFinite) &&
            result.result.end > result.result.start && Math.abs(result.result.offset) <= 120) {
          attempted.set(bucket, "ready"); pendingBucket = null; jobId = null; failures = 0;
          corrections = [...corrections, result.result].slice(-32);
          emit("ready");
        } else if (["insufficient", "stale"].includes(result.state)) {
          attempted.set(bucket, result.state); pendingBucket = null; jobId = null; failures = 0;
          if (result.state === "stale") contextStale = true;
          emit(result.state);
        } else retry(["busy", "unavailable"].includes(result.state) ? result.state : "error", epoch);
      }
    } catch {
      if (epoch === generation && !disposed && enabled) retry("error", epoch);
    } finally { if (epoch === generation) busy = false; }
  }
  const controller = {
    setContext(next) {
      if (JSON.stringify(next) === JSON.stringify(context)) return;
      cancel(); context = { ...next }; corrections = []; attempted = new Map(); failures = 0; contextStale = false; enabled = false; emit("off");
    },
    async setEnabled(value) {
      cancel(); corrections = []; attempted = new Map(); failures = 0;
      enabled = Boolean(value && eligible() && !disposed && !contextStale);
      if (!enabled) { emit(value && contextStale ? "stale" : "off"); return; }
      emit("working");
      await checkCapability(generation);
    },
    tick(time, total) {
      position = Number(time); duration = Number(total);
      if (!enabled || disposed || busy || timer || !eligible() ||
          ["error", "unavailable", "stale"].includes(state) || !Number.isFinite(position) ||
          !Number.isFinite(duration) || duration <= 0) return;
      const coverage = corrections.findLast(item => position >= item.start + item.offset && position < item.end + item.offset);
      let target = position;
      if (coverage) {
        if (position < coverage.end + coverage.offset - 25) { if (state !== "ready") emit("ready"); return; }
        target = Math.min(duration - 1, coverage.end + coverage.offset + 1);
      } else if (state === "ready") emit("waiting");
      const bucket = Math.floor(target / 60);
      if (attempted.has(bucket)) {
        const settled = coverage ? "ready" : attempted.get(bucket) === "insufficient" ? "insufficient" : "waiting";
        if (state !== settled) emit(settled);
        return;
      }
      while (attempted.size >= 32) attempted.delete(attempted.keys().next().value);
      attempted.set(bucket, "working"); emit("working"); run(target, bucket, generation);
    },
    seek(time, total) {
      cancel();
      position = Number(time); duration = Number(total);
      if (enabled && ["error", "unavailable", "busy"].includes(state)) { checkCapability(generation); return; }
      if (enabled && state === "working") emit("waiting");
      controller.tick(time, total);
    },
    destroy() { cancel(); disposed = true; enabled = false; corrections = []; emit("off"); },
  };
  return controller;
}
