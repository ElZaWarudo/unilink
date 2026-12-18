import assert from "node:assert/strict";
import test from "node:test";

import { ROOM_SYNC, createRoomSync, estimateClockOffset, expectedRoomPosition, roomCorrection } from "../src/player.js";

const playing = { phase: "playing", position: 100, refTime: 10_000, rate: 1 };

test("clock offset uses the sample with the shortest round trip", () => {
  assert.equal(estimateClockOffset([
    { sent: 0, received: 400, serverTime: 5000 },
    { sent: 1000, received: 1020, serverTime: 6010 },
  ]), 5000);
  assert.equal(estimateClockOffset([]), null);
});

test("expected position advances only after the scheduled start", () => {
  assert.equal(expectedRoomPosition(playing, 9000), 100);
  assert.equal(expectedRoomPosition(playing, 14_000), 104);
  assert.equal(expectedRoomPosition({ ...playing, phase: "paused" }, 14_000), 100);
});

test("correction seeks large drift, nudges the rate for small drift and settles", () => {
  const at = (currentTime, paused = false) => roomCorrection({ state: playing, serverNow: 20_000, currentTime, paused });
  assert.equal(at(115).seek, 110);
  assert.equal(at(110.6).rate, ROOM_SYNC.slowRate);
  assert.equal(at(109.4).rate, ROOM_SYNC.fastRate);
  assert.equal(at(110.05).rate, 1);
  assert.equal(at(110.2).rate, null, "inside the hysteresis band the current rate is kept");
  const resumed = at(80, true);
  assert.deepEqual([resumed.play, resumed.seek], [true, 110]);
  const scheduled = roomCorrection({ state: playing, serverNow: 9500, currentTime: 100, paused: true });
  assert.deepEqual([scheduled.startIn, scheduled.seek, scheduled.play], [500, null, undefined]);
  const paused = roomCorrection({ state: { ...playing, phase: "paused" }, serverNow: 20_000, currentTime: 90, paused: false });
  assert.deepEqual([paused.pause, paused.seek], [true, 100]);
});

test("an ended video is never played again or pushed past its end", () => {
  const at = (overrides, state = playing) => roomCorrection({ state, serverNow: 20_000, currentTime: 110, paused: true,
    ended: true, duration: 110, ...overrides });
  for (const decision of [at({}), at({ serverNow: 30_000 })]) {
    assert.deepEqual([decision.play, decision.pause, decision.seek], [undefined, undefined, null]);
  }
  const behind = at({ serverNow: 30_000, currentTime: 90, ended: false });
  assert.deepEqual([behind.play, behind.seek], [undefined, 110], "a room past the end parks the video at its end");
  const rewound = at({}, { ...playing, phase: "paused", position: 40 });
  assert.equal(rewound.seek, 40, "seeking back after the end still works");
});

function harness({ role = "guest", version = 7 } = {}) {
  let time = 1_000_000;
  let nextTimer = 1;
  const timers = new Map();
  const listeners = {};
  const video = {
    currentTime: 0, paused: true, ended: false, seeking: false, playbackRate: 1, plays: 0,
    play() { this.plays++; this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    addEventListener(name, fn) { (listeners[name] ||= []).push(fn); },
    removeEventListener(name, fn) { listeners[name] = (listeners[name] || []).filter(item => item !== fn); },
    emit(name) { for (const fn of listeners[name] || []) fn(); },
  };
  const requests = [];
  const sources = [];
  class FakeEventSource {
    constructor(url) { this.url = url; this.listeners = {}; this.readyState = 1; sources.push(this); }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    send(name, data) { for (const fn of this.listeners[name] || []) fn({ data: JSON.stringify(data) }); }
    close() { this.readyState = 2; }
  }
  const responses = { command: { status: 200, body: {} } };
  const fetchImpl = async (url, options = {}) => {
    const path = url.replace(/^\/room\//, "").replace(/\?.*$/, "");
    requests.push({ path, body: options.body ? JSON.parse(options.body) : null });
    if (path === "clock") return Response.json({ serverTime: time + 2000 });
    const response = responses[path] ?? { status: 200, body: {} };
    return Response.json(response.body, { status: response.status });
  };
  const events = { states: [], messages: [], ended: [], stale: 0 };
  const sync = createRoomSync({
    video, baseUrl: "/room/", role, version, fetchImpl, EventSourceImpl: FakeEventSource, clientId: "client-0001",
    now: () => time,
    setTimer(fn, delay) { const id = nextTimer++; timers.set(id, { at: time + delay, fn, repeat: 0 }); return id; },
    clearTimer(id) { timers.delete(id); },
    setRepeat(fn, delay) { const id = nextTimer++; timers.set(id, { at: time + delay, fn, repeat: delay }); return id; },
    clearRepeat(id) { timers.delete(id); },
    onState: (state, extra) => events.states.push({ state, extra }),
    onMessage: text => events.messages.push(text),
    onEnded: reason => events.ended.push(reason),
    onStale: () => { events.stale++; },
  });
  const advance = ms => {
    const target = time + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, timer] = due;
      time = timer.at;
      if (timer.repeat) timer.at += timer.repeat; else timers.delete(id);
      timer.fn();
    }
    time = target;
  };
  const snapshot = (overrides = {}) => ({ open: true, roomId: "room-1", version, seq: 2, phase: "waiting", position: 0,
    refTime: time + 2000, rate: 1, serverTime: time + 2000, controllerId: "client-0001", pauseReason: null,
    participants: {}, ...overrides });
  return { sync, video, requests, sources, responses, events, advance, snapshot, now: () => time };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test("the guest stays put until Listo and then follows a scheduled start", async () => {
  const room = harness();
  await flush();
  const source = room.sources[0];
  assert.match(source.url, /^\/room\/events\?client=client-0001$/);
  // Server clock is 2 s ahead of this device.
  source.send("state", room.snapshot({ seq: 3, phase: "playing", position: 30, refTime: room.now() + 2000 + 1500 }));
  await flush();
  assert.equal(room.video.plays, 0, "nothing plays before the guest is ready");
  assert.equal(room.requests.find(request => request.path === "report").body.state, "waiting");

  room.sync.markReady();
  assert.equal(room.video.currentTime, 30, "aligned to the shared position while waiting for the start");
  assert.equal(room.video.paused, true);
  room.advance(1499);
  assert.equal(room.video.paused, true);
  room.advance(1);
  assert.equal(room.video.paused, false, "starts exactly at the scheduled server time");
  room.video.emit("playing");
  await flush();
  assert.ok(room.requests.some(request => request.path === "report" && request.body.state === "playing"));
});

test("drift is corrected by rate first and by seeking when it grows", async () => {
  const room = harness();
  await flush();
  room.sync.markReady();
  room.sources[0].send("state", room.snapshot({ seq: 3, phase: "playing", position: 50, refTime: room.now() + 2000 }));
  room.video.paused = false;
  room.video.currentTime = 50.8;
  room.advance(ROOM_SYNC.correctionMs);
  // One second after the start the room expects 51 s; the video at 50.8 s is 0.2 s behind until it moves.
  room.video.currentTime = 52.5;
  room.advance(ROOM_SYNC.correctionMs);
  assert.equal(room.video.playbackRate, ROOM_SYNC.slowRate, "0.5 s ahead slows down");
  room.video.currentTime = 56;
  room.advance(ROOM_SYNC.correctionMs);
  assert.equal(room.video.currentTime, 53, "large drift seeks to the expected position");
  assert.equal(room.video.playbackRate, 1);
});

test("old snapshots are ignored and a version change asks the page to reload", async () => {
  const room = harness();
  await flush();
  room.sync.markReady();
  room.sources[0].send("state", room.snapshot({ seq: 5, phase: "paused", position: 200 }));
  room.sources[0].send("state", room.snapshot({ seq: 4, phase: "paused", position: 10 }));
  assert.equal(room.video.currentTime, 200);
  room.sources[0].send("state", room.snapshot({ seq: 6, version: 8 }));
  assert.equal(room.events.stale, 1);
});

test("the guest cannot command and closing the room stops playback", async () => {
  const room = harness();
  await flush();
  room.sync.markReady();
  room.sync.toggle();
  room.sync.seek(500);
  assert.equal(room.requests.filter(request => request.path === "command").length, 0);
  assert.ok(room.events.messages.includes("El anfitrión controla la reproducción."));
  room.video.paused = false;
  for (const fn of room.sources[0].listeners.expelled) fn({ data: "{}" });
  assert.deepEqual(room.events.ended, ["expelled"]);
  assert.equal(room.video.paused, true);
  assert.equal(room.sources[0].readyState, 2);
});

test("the host sends commands with its position and surfaces refusals", async () => {
  const room = harness({ role: "host" });
  await flush();
  room.sync.markReady();
  room.sources[0].send("state", room.snapshot({ seq: 3, phase: "paused", position: 40 }));
  room.video.currentTime = 40;
  room.responses.command = { status: 409, body: { error: "El invitado todavía no está listo.", state: "not_ready" } };
  room.sync.toggle();
  await flush(); await flush();
  const command = room.requests.find(request => request.path === "command").body;
  assert.deepEqual([command.action, command.position, command.version, command.clientId], ["play", 40, 7, "client-0001"]);
  assert.ok(room.events.messages.includes("El invitado todavía no está listo."));
  room.sync.seek(90);
  await flush();
  assert.equal(room.requests.filter(request => request.path === "command").at(-1).body.position, 90);
});

test("when the host's video ends the room pauses there and the video is not restarted", async () => {
  const room = harness({ role: "host" });
  await flush();
  room.sync.markReady();
  Object.assign(room.video, { duration: 60, currentTime: 59.8, paused: false });
  room.sources[0].send("state", room.snapshot({ seq: 3, phase: "playing", position: 59.8, refTime: room.now() + 2000 }));
  const plays = room.video.plays;
  room.responses.command = { status: 200,
    body: { state: room.snapshot({ seq: 4, phase: "paused", position: 60, pauseReason: { code: "host" } }) } };
  Object.assign(room.video, { currentTime: 60, paused: true, ended: true });
  room.video.emit("ended");
  await flush(); await flush();
  room.advance(5 * ROOM_SYNC.correctionMs);
  await flush();
  const commands = room.requests.filter(request => request.path === "command").map(request => request.body);
  assert.deepEqual(commands.map(command => [command.action, command.position]), [["pause", 60]]);
  assert.equal(room.sync.state.phase, "paused");
  assert.equal(room.video.plays, plays, "an ended video is not played again");
  assert.equal(room.video.currentTime, 60);
  room.sync.destroy();
});

test("a buffered event stream falls back to polling", async () => {
  const room = harness();
  await flush();
  room.advance(ROOM_SYNC.sseWatchdogMs);
  assert.equal(room.sources[0].readyState, 2);
  await flush();
  assert.ok(room.requests.some(request => request.path === "state"));
  room.sync.destroy();
});
