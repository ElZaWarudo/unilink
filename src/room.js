import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// Thresholds are deliberately centralized: they must be tuned with real networks.
export const ROOM_TIMING = Object.freeze({
  startDelayMs: 1500,
  loadingPauseMs: 3000,
  disconnectPauseMs: 5000,
  // A polling client (tunnels without SSE) stays present while it polls at least this often.
  pollPresenceMs: 4000,
  maxLifetimeMs: 6 * 60 * 60 * 1000,
});

export const ROOM_ROLES = Object.freeze(["host", "guest"]);
export const REPORTED_STATES = Object.freeze(["waiting", "ready", "loading", "playing", "paused"]);
const MAX_POSITION = 28_800;

function token(random) {
  return random(32).toString("base64url");
}

function digest(value) {
  return createHash("sha256").update(String(value)).digest();
}

function sameDigest(stored, candidate) {
  if (!stored || typeof candidate !== "string" || !candidate || candidate.length > 200) return false;
  return timingSafeEqual(stored, digest(candidate));
}

function clampPosition(value) {
  return Math.max(0, Math.min(MAX_POSITION, value));
}

function freshParticipant() {
  return { connections: new Map(), polls: new Map(), connected: false, ready: false, state: "waiting",
    position: 0, version: null, updatedAt: null, disconnectTimer: null, loadingTimer: null };
}

/**
 * Authoritative state for the single watch-together room. The room never
 * trusts the guest with playback changes; only the host controller may command.
 */
export class RoomManager {
  constructor({ now = Date.now, random = randomBytes, setTimer = setTimeout, clearTimer = clearTimeout,
    timing = ROOM_TIMING } = {}) {
    this.now = now;
    this.random = random;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.timing = timing;
    this.room = null;
    this.listeners = new Set();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of [...this.listeners]) {
      try { listener(event); } catch { /* A broken stream must not affect the room. */ }
    }
  }

  get open() {
    this.expireIfNeeded();
    return Boolean(this.room);
  }

  create({ version, name = null }) {
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new Error("Prepara una película o episodio antes de crear la sala.");
    }
    if (this.room) this.close("replaced");
    const createdAt = this.now();
    const invitation = token(this.random);
    this.room = {
      id: token(this.random).slice(0, 16),
      createdAt,
      expiresAt: createdAt + this.timing.maxLifetimeMs,
      invitationHash: digest(invitation),
      guestSessionHash: null,
      name,
      version,
      seq: 1,
      phase: "waiting",
      position: 0,
      refTime: createdAt,
      rate: 1,
      pauseReason: { code: "waiting_ready" },
      controllerId: null,
      participants: { host: freshParticipant(), guest: freshParticipant() },
      expiryTimer: null,
    };
    this.room.expiryTimer = this.setTimer(() => this.close("expired"), this.timing.maxLifetimeMs);
    this.room.expiryTimer?.unref?.();
    this.changed();
    return { invitation, status: this.hostStatus() };
  }

  expireIfNeeded() {
    if (this.room && this.now() >= this.room.expiresAt) this.close("expired");
  }

  close(reason = "closed") {
    const room = this.room;
    if (!room) return false;
    this.clearTimer(room.expiryTimer);
    for (const participant of Object.values(room.participants)) this.clearParticipantTimers(participant);
    this.room = null;
    this.emit({ type: "closed", reason, roomId: room.id });
    return true;
  }

  /** Replaces the invitation and expels any guest session redeemed earlier. */
  rotateInvitation() {
    this.expireIfNeeded();
    if (!this.room) throw new Error("No hay ninguna sala abierta.");
    const invitation = token(this.random);
    this.room.invitationHash = digest(invitation);
    this.expelGuest("replaced");
    return { invitation, status: this.hostStatus() };
  }

  revoke() {
    this.expireIfNeeded();
    if (!this.room) throw new Error("No hay ninguna sala abierta.");
    this.room.invitationHash = null;
    this.expelGuest("revoked");
    return this.hostStatus();
  }

  expelGuest(reason) {
    const room = this.room;
    const hadGuest = Boolean(room.guestSessionHash);
    room.guestSessionHash = null;
    this.clearParticipantTimers(room.participants.guest);
    room.participants.guest = freshParticipant();
    if (hadGuest) this.emit({ type: "guest-expelled", reason, roomId: room.id });
    if (room.phase === "playing") this.pauseAt(this.now(), { code: "guest_left" });
    this.changed();
  }

  /** Consumes the invitation and returns a guest session secret, or null. */
  redeem(invitation) {
    this.expireIfNeeded();
    const room = this.room;
    if (!room || !sameDigest(room.invitationHash, invitation)) return null;
    const session = token(this.random);
    room.invitationHash = null;
    room.guestSessionHash = digest(session);
    room.participants.guest = freshParticipant();
    this.changed();
    return { session, expiresAt: room.expiresAt };
  }

  validGuest(session) {
    this.expireIfNeeded();
    return Boolean(this.room && sameDigest(this.room.guestSessionHash, session));
  }

  /** Keeps the room on the source currently served; a new source must be readied again. */
  syncVersion(version) {
    const room = this.room;
    if (!room || !Number.isSafeInteger(version) || version === room.version) return;
    room.version = version;
    room.phase = "waiting";
    room.position = 0;
    room.refTime = this.now();
    room.pauseReason = { code: "source_changed" };
    for (const participant of Object.values(room.participants)) {
      participant.ready = false;
      participant.state = "waiting";
      participant.position = 0;
      this.clearTimer(participant.loadingTimer);
      participant.loadingTimer = null;
    }
    this.changed();
  }

  positionAt(time) {
    const room = this.room;
    if (!room) return 0;
    if (room.phase !== "playing" || time <= room.refTime) return room.position;
    return clampPosition(room.position + ((time - room.refTime) / 1000) * room.rate);
  }

  pauseAt(time, reason, position = this.positionAt(time)) {
    const room = this.room;
    room.position = clampPosition(position);
    room.refTime = time;
    room.phase = "paused";
    room.pauseReason = reason;
  }

  connect(role, clientId) {
    this.expireIfNeeded();
    const room = this.room;
    if (!room || !ROOM_ROLES.includes(role)) return () => {};
    const participant = room.participants[role];
    const connectionId = Symbol(clientId);
    participant.connections.set(connectionId, clientId);
    this.clearTimer(participant.disconnectTimer);
    participant.disconnectTimer = null;
    participant.connected = true;
    if (role === "host") room.controllerId = clientId;
    this.changed();
    return () => this.disconnect(room, role, connectionId);
  }

  disconnect(room, role, connectionId) {
    if (this.room !== room) return;
    const participant = room.participants[role];
    if (!participant.connections.delete(connectionId)) return;
    if (role === "host" && participant.connections.size) {
      room.controllerId = [...participant.connections.values()].at(-1);
      this.changed();
    }
    if (participant.connections.size) return;
    this.clearTimer(participant.disconnectTimer);
    participant.disconnectTimer = this.setTimer(() => {
      if (this.room !== room || participant.connections.size) return;
      participant.connected = false;
      participant.ready = false;
      participant.state = "waiting";
      if (role === "host") room.controllerId = null;
      if (room.phase === "playing") this.pauseAt(this.now(), { code: "disconnected", role });
      this.changed();
    }, this.timing.disconnectPauseMs);
    participant.disconnectTimer?.unref?.();
  }

  /** A poll counts as a connection until it is not renewed within pollPresenceMs. */
  touch(role, clientId) {
    this.expireIfNeeded();
    const room = this.room;
    if (!room || !ROOM_ROLES.includes(role)) return;
    const polls = room.participants[role].polls;
    let poll = polls.get(clientId);
    if (poll) this.clearTimer(poll.timer);
    else polls.set(clientId, poll = { release: this.connect(role, clientId), timer: null });
    poll.timer = this.setTimer(() => {
      if (polls.get(clientId) !== poll) return;
      polls.delete(clientId);
      poll.release();
    }, this.timing.pollPresenceMs);
    poll.timer?.unref?.();
  }

  clearParticipantTimers(participant) {
    this.clearTimer(participant.disconnectTimer);
    this.clearTimer(participant.loadingTimer);
    for (const poll of participant.polls.values()) this.clearTimer(poll.timer);
    participant.polls.clear();
  }

  report(role, body) {
    this.expireIfNeeded();
    const room = this.room;
    if (!room) return { status: 410, error: "La sala se ha cerrado." };
    if (!ROOM_ROLES.includes(role) || !body || typeof body !== "object") return { status: 400, error: "Solicitud no válida." };
    const { version, state, position } = body;
    if (!REPORTED_STATES.includes(state) || !Number.isFinite(position) || position < 0 || position > MAX_POSITION) {
      return { status: 400, error: "Solicitud no válida." };
    }
    if (version !== room.version) return { status: 409, error: "La fuente ha cambiado.", state: "stale" };
    // Other players on the local network follow the room; only the controlling one speaks for the host.
    if (role === "host" && typeof body.clientId === "string" && room.controllerId &&
        body.clientId !== room.controllerId) return { status: 200 };
    const participant = room.participants[role];
    const previous = participant.state;
    const wasReady = participant.ready;
    participant.state = state;
    participant.position = position;
    participant.version = version;
    participant.updatedAt = this.now();
    participant.ready = state !== "waiting";
    // A player that lost its Listo (e.g. autoplay blocked again) cannot be left behind.
    if (wasReady && !participant.ready && room.phase === "playing") this.pauseAt(this.now(), { code: "not_ready", role });
    if (state === "loading") {
      if (!participant.loadingTimer) {
        participant.loadingTimer = this.setTimer(() => {
          participant.loadingTimer = null;
          if (this.room !== room || participant.state !== "loading" || room.phase !== "playing") return;
          this.pauseAt(this.now(), { code: "loading", role });
          this.changed();
        }, this.timing.loadingPauseMs);
        participant.loadingTimer?.unref?.();
      }
    } else {
      this.clearTimer(participant.loadingTimer);
      participant.loadingTimer = null;
    }
    // Position-only reports do not need to be broadcast to every viewer.
    if (previous !== state || wasReady !== participant.ready) this.changed();
    return { status: 200 };
  }

  command(body) {
    this.expireIfNeeded();
    const room = this.room;
    if (!room) return { status: 410, error: "La sala se ha cerrado." };
    if (!body || typeof body !== "object" || !["play", "pause", "seek"].includes(body.action)) {
      return { status: 400, error: "Orden no válida." };
    }
    if (body.version !== room.version) return { status: 409, error: "La fuente ha cambiado.", state: "stale" };
    if (typeof body.clientId !== "string" || body.clientId !== room.controllerId) {
      return { status: 409, error: "Otro reproductor controla la sala.", state: "not_controller" };
    }
    const hasPosition = body.position !== undefined;
    if (hasPosition && (!Number.isFinite(body.position) || body.position < 0 || body.position > MAX_POSITION)) {
      return { status: 400, error: "Posición no válida." };
    }
    const now = this.now();
    if (body.action === "play") {
      const { host, guest } = room.participants;
      if (!guest.connected || !guest.ready || guest.state === "loading") {
        return { status: 409, error: "El invitado todavía no está listo.", state: "not_ready" };
      }
      if (!host.ready || host.state === "loading") {
        return { status: 409, error: "Tu reproductor todavía no está listo.", state: "not_ready" };
      }
      room.position = clampPosition(hasPosition ? body.position : this.positionAt(now));
      room.refTime = now + this.timing.startDelayMs;
      room.phase = "playing";
      room.pauseReason = null;
    } else if (body.action === "pause") {
      this.pauseAt(now, { code: "host" }, hasPosition ? body.position : this.positionAt(now));
    } else {
      if (!hasPosition) return { status: 400, error: "Posición no válida." };
      room.position = clampPosition(body.position);
      // Seeking while playing gives both players time to buffer at the new position.
      room.refTime = room.phase === "playing" ? now + this.timing.startDelayMs : now;
    }
    this.changed();
    return { status: 200, state: this.snapshot() };
  }

  changed() {
    if (!this.room) return;
    this.room.seq += 1;
    this.emit({ type: "state", roomId: this.room.id, state: this.snapshot() });
  }

  participantView(participant) {
    return {
      connected: participant.connected,
      ready: participant.ready,
      state: participant.connected ? participant.state : "disconnected",
    };
  }

  snapshot() {
    this.expireIfNeeded();
    const room = this.room;
    if (!room) return { open: false };
    return {
      open: true,
      roomId: room.id,
      version: room.version,
      seq: room.seq,
      phase: room.phase,
      position: room.position,
      refTime: room.refTime,
      rate: room.rate,
      serverTime: this.now(),
      pauseReason: room.pauseReason,
      controllerId: room.controllerId,
      expiresAt: room.expiresAt,
      participants: {
        host: this.participantView(room.participants.host),
        guest: { ...this.participantView(room.participants.guest), joined: Boolean(room.guestSessionHash) },
      },
    };
  }

  hostStatus() {
    const state = this.snapshot();
    if (!state.open) return state;
    return { ...state, invitationPending: Boolean(this.room.invitationHash), name: this.room.name };
  }
}
