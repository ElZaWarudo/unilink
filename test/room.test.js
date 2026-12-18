import assert from "node:assert/strict";
import test from "node:test";

import { ROOM_TIMING, RoomManager } from "../src/room.js";

function fakeClock(start = 1_000_000) {
  let time = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimer(callback, delay) {
      const id = nextId++;
      timers.set(id, { at: time + delay, callback });
      return id;
    },
    clearTimer(id) { timers.delete(id); },
    advance(ms) {
      const target = time + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        time = due[1].at;
        due[1].callback();
      }
      time = target;
    },
  };
}

function setup() {
  const clock = fakeClock();
  let counter = 0;
  const rooms = new RoomManager({ ...clock, random: size => Buffer.alloc(size, ++counter) });
  const events = [];
  rooms.subscribe(event => events.push(event));
  const { invitation } = rooms.create({ version: 3, name: "Película" });
  return { clock, rooms, events, invitation };
}

function joinBoth(context) {
  const { session } = context.rooms.redeem(context.invitation);
  const disconnectHost = context.rooms.connect("host", "host-a");
  const disconnectGuest = context.rooms.connect("guest", "guest-a");
  context.rooms.report("host", { version: 3, state: "ready", position: 0 });
  context.rooms.report("guest", { version: 3, state: "ready", position: 0 });
  return { session, disconnectHost, disconnectGuest };
}

test("an invitation is consumed into a single guest session", () => {
  const { rooms, invitation } = setup();
  assert.equal(rooms.redeem("wrong"), null);
  const redeemed = rooms.redeem(invitation);
  assert.ok(redeemed.session);
  assert.equal(rooms.validGuest(redeemed.session), true);
  assert.equal(rooms.redeem(invitation), null, "a forwarded link cannot be reused");
  assert.equal(rooms.validGuest("other"), false);
  assert.equal(rooms.hostStatus().invitationPending, false);
});

test("revoking or rotating the invitation expels the current guest", () => {
  const context = setup();
  const { session } = context.rooms.redeem(context.invitation);
  const { invitation: next } = context.rooms.rotateInvitation();
  assert.equal(context.rooms.validGuest(session), false);
  assert.ok(context.events.some(event => event.type === "guest-expelled" && event.reason === "replaced"));
  const second = context.rooms.redeem(next);
  assert.equal(context.rooms.validGuest(second.session), true);
  context.rooms.revoke();
  assert.equal(context.rooms.validGuest(second.session), false);
  assert.equal(context.rooms.redeem(next), null);
});

test("the room and its sessions expire after the maximum lifetime", () => {
  const context = setup();
  const { session } = context.rooms.redeem(context.invitation);
  context.clock.advance(ROOM_TIMING.maxLifetimeMs);
  assert.equal(context.rooms.validGuest(session), false);
  assert.equal(context.rooms.open, false);
  assert.ok(context.events.some(event => event.type === "closed" && event.reason === "expired"));
});

test("play requires both participants ready and schedules a shared start", () => {
  const context = setup();
  context.rooms.connect("host", "host-a");
  context.rooms.report("host", { version: 3, state: "ready", position: 0 });
  assert.equal(context.rooms.command({ action: "play", version: 3, clientId: "host-a" }).state, "not_ready");
  context.rooms.redeem(context.invitation);
  context.rooms.connect("guest", "guest-a");
  assert.equal(context.rooms.command({ action: "play", version: 3, clientId: "host-a" }).state, "not_ready",
    "a connected guest still has to press Listo");
  context.rooms.report("guest", { version: 3, state: "ready", position: 0 });
  const result = context.rooms.command({ action: "play", version: 3, clientId: "host-a", position: 42 });
  assert.equal(result.status, 200);
  assert.equal(result.state.phase, "playing");
  assert.equal(result.state.refTime, context.clock.now() + ROOM_TIMING.startDelayMs);
  assert.equal(context.rooms.positionAt(context.clock.now()), 42, "position holds until the scheduled start");
  context.clock.advance(ROOM_TIMING.startDelayMs + 10_000);
  assert.equal(context.rooms.positionAt(context.clock.now()), 52);
});

test("pause and seek update the shared position", () => {
  const context = setup();
  joinBoth(context);
  context.rooms.command({ action: "play", version: 3, clientId: "host-a", position: 10 });
  context.clock.advance(ROOM_TIMING.startDelayMs + 5000);
  const paused = context.rooms.command({ action: "pause", version: 3, clientId: "host-a" });
  assert.deepEqual([paused.state.phase, paused.state.position, paused.state.pauseReason.code], ["paused", 15, "host"]);
  const sought = context.rooms.command({ action: "seek", version: 3, clientId: "host-a", position: 600 });
  assert.deepEqual([sought.state.phase, sought.state.position], ["paused", 600]);
  assert.equal(context.rooms.command({ action: "seek", version: 3, clientId: "host-a" }).status, 400);
});

test("commands from stale versions or non-controller players are rejected", () => {
  const context = setup();
  joinBoth(context);
  assert.equal(context.rooms.command({ action: "pause", version: 2, clientId: "host-a" }).status, 409);
  assert.equal(context.rooms.command({ action: "pause", version: 3, clientId: "guest-a" }).state, "not_controller");
  context.rooms.connect("host", "host-b");
  assert.equal(context.rooms.command({ action: "pause", version: 3, clientId: "host-a" }).state, "not_controller",
    "the most recently connected LAN player controls the room");
  assert.equal(context.rooms.command({ action: "pause", version: 3, clientId: "host-b" }).status, 200);
  assert.equal(context.rooms.command({ action: "rewind", version: 3, clientId: "host-b" }).status, 400);
});

test("sustained loading pauses the room with a visible reason", () => {
  const context = setup();
  joinBoth(context);
  context.rooms.command({ action: "play", version: 3, clientId: "host-a", position: 0 });
  context.clock.advance(ROOM_TIMING.startDelayMs + 1000);
  context.rooms.report("guest", { version: 3, state: "loading", position: 1 });
  context.clock.advance(ROOM_TIMING.loadingPauseMs - 1);
  assert.equal(context.rooms.snapshot().phase, "playing");
  context.rooms.report("guest", { version: 3, state: "playing", position: 4 });
  context.clock.advance(5000);
  assert.equal(context.rooms.snapshot().phase, "playing", "short stalls do not pause");
  context.rooms.report("guest", { version: 3, state: "loading", position: 9 });
  context.clock.advance(ROOM_TIMING.loadingPauseMs);
  const state = context.rooms.snapshot();
  assert.equal(state.phase, "paused");
  assert.deepEqual(state.pauseReason, { code: "loading", role: "guest" });
  assert.equal(context.rooms.command({ action: "play", version: 3, clientId: "host-a" }).state, "not_ready");
});

test("a guest disconnect pauses after a grace period and reconnecting restores readiness", () => {
  const context = setup();
  const { disconnectGuest } = joinBoth(context);
  context.rooms.command({ action: "play", version: 3, clientId: "host-a", position: 0 });
  context.clock.advance(ROOM_TIMING.startDelayMs);
  disconnectGuest();
  context.clock.advance(ROOM_TIMING.disconnectPauseMs - 1);
  assert.equal(context.rooms.snapshot().participants.guest.state, "ready");
  context.clock.advance(1);
  const state = context.rooms.snapshot();
  assert.equal(state.phase, "paused");
  assert.deepEqual(state.pauseReason, { code: "disconnected", role: "guest" });
  assert.equal(state.participants.guest.state, "disconnected");
  context.rooms.connect("guest", "guest-a");
  context.rooms.report("guest", { version: 3, state: "paused", position: state.position });
  assert.equal(context.rooms.command({ action: "play", version: 3, clientId: "host-a" }).status, 200);
});

test("a quick reconnect inside the grace period does not pause", () => {
  const context = setup();
  const { disconnectGuest } = joinBoth(context);
  context.rooms.command({ action: "play", version: 3, clientId: "host-a", position: 0 });
  disconnectGuest();
  context.clock.advance(1000);
  context.rooms.connect("guest", "guest-a");
  context.clock.advance(ROOM_TIMING.disconnectPauseMs * 2);
  assert.equal(context.rooms.snapshot().phase, "playing");
});

test("a source change pauses the room and requires readiness again", () => {
  const context = setup();
  joinBoth(context);
  context.rooms.command({ action: "play", version: 3, clientId: "host-a", position: 30 });
  context.rooms.syncVersion(4);
  const state = context.rooms.snapshot();
  assert.deepEqual([state.version, state.phase, state.position, state.pauseReason.code], [4, "waiting", 0, "source_changed"]);
  assert.equal(state.participants.guest.ready, false);
  assert.equal(context.rooms.report("guest", { version: 3, state: "ready", position: 0 }).status, 409);
  assert.equal(context.rooms.command({ action: "play", version: 4, clientId: "host-a" }).state, "not_ready");
});

test("a polling guest counts as connected and lapsing polls pause after the grace period", () => {
  const context = setup();
  context.rooms.redeem(context.invitation);
  context.rooms.connect("host", "host-a");
  context.rooms.report("host", { version: 3, state: "ready", position: 0 });
  context.rooms.touch("guest", "guest-poll");
  context.rooms.report("guest", { version: 3, state: "ready", position: 0 });
  assert.equal(context.rooms.snapshot().participants.guest.connected, true);
  for (let index = 0; index < 10; index++) {
    context.clock.advance(1000);
    context.rooms.touch("guest", "guest-poll");
  }
  assert.equal(context.rooms.command({ action: "play", version: 3, clientId: "host-a", position: 0 }).status, 200,
    "regular polls keep the guest present well past the disconnect grace");
  context.clock.advance(ROOM_TIMING.pollPresenceMs + ROOM_TIMING.disconnectPauseMs - 1);
  assert.equal(context.rooms.snapshot().phase, "playing");
  context.clock.advance(1);
  const state = context.rooms.snapshot();
  assert.equal(state.phase, "paused");
  assert.deepEqual(state.pauseReason, { code: "disconnected", role: "guest" });
  context.rooms.touch("guest", "guest-poll");
  assert.equal(context.rooms.snapshot().participants.guest.connected, true, "polling again reconnects");
});

test("a polling host controls the room and loses control only when its polls stop", () => {
  const context = setup();
  context.rooms.redeem(context.invitation);
  context.rooms.touch("host", "host-poll");
  context.rooms.connect("guest", "guest-a");
  context.rooms.report("host", { version: 3, state: "ready", position: 0 });
  context.rooms.report("guest", { version: 3, state: "ready", position: 0 });
  context.clock.advance(ROOM_TIMING.pollPresenceMs - 1);
  context.rooms.touch("host", "host-poll");
  context.clock.advance(ROOM_TIMING.pollPresenceMs - 1);
  assert.equal(context.rooms.snapshot().controllerId, "host-poll");
  assert.equal(context.rooms.command({ action: "play", version: 3, clientId: "host-poll", position: 5 }).status, 200);
  context.clock.advance(ROOM_TIMING.pollPresenceMs + ROOM_TIMING.disconnectPauseMs);
  assert.equal(context.rooms.snapshot().controllerId, null);
  assert.deepEqual(context.rooms.snapshot().pauseReason, { code: "disconnected", role: "host" });
});

test("dropping back to waiting clears readiness and pauses a playing room", () => {
  const context = setup();
  joinBoth(context);
  context.rooms.command({ action: "play", version: 3, clientId: "host-a", position: 0 });
  context.clock.advance(ROOM_TIMING.startDelayMs + 2000);
  context.rooms.report("guest", { version: 3, state: "waiting", position: 2 });
  const state = context.rooms.snapshot();
  assert.equal(state.participants.guest.ready, false);
  assert.equal(state.phase, "paused");
  assert.deepEqual(state.pauseReason, { code: "not_ready", role: "guest" });
  assert.equal(state.position, 2);
  assert.equal(context.rooms.command({ action: "play", version: 3, clientId: "host-a" }).state, "not_ready");
});

test("a source change also forgets a pending loading timer", () => {
  const context = setup();
  joinBoth(context);
  context.rooms.report("guest", { version: 3, state: "loading", position: 0 });
  context.rooms.syncVersion(4);
  assert.equal(context.rooms.room.participants.guest.loadingTimer, null);
});

test("reports are validated strictly", () => {
  const context = setup();
  for (const body of [null, {}, { version: 3, state: "hacked", position: 0 },
    { version: 3, state: "ready", position: -1 }, { version: 3, state: "ready", position: Number.NaN }]) {
    assert.equal(context.rooms.report("guest", body).status, 400);
  }
  context.rooms.close();
  assert.equal(context.rooms.report("guest", { version: 3, state: "ready", position: 0 }).status, 410);
  assert.deepEqual(context.rooms.snapshot(), { open: false });
});

test("another local player that has not pressed Listo does not pause the room", () => {
  const { rooms, invitation } = setup();
  rooms.redeem(invitation);
  rooms.connect("host", "follower-1");
  rooms.connect("host", "host-main");
  rooms.connect("guest", "guest-1");
  rooms.report("host", { version: 3, clientId: "host-main", state: "paused", position: 0 });
  rooms.report("guest", { version: 3, state: "paused", position: 0 });
  assert.equal(rooms.command({ clientId: "host-main", version: 3, action: "play", position: 0 }).status, 200);
  assert.equal(rooms.report("host", { version: 3, clientId: "follower-1", state: "waiting", position: 0 }).status, 200);
  const state = rooms.snapshot();
  assert.equal(state.phase, "playing");
  assert.equal(state.participants.host.ready, true);
  // The controlling player still speaks for the host.
  rooms.report("host", { version: 3, clientId: "host-main", state: "waiting", position: 0 });
  assert.equal(rooms.snapshot().phase, "paused");
});
