import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ConfigStore } from "../src/config.js";
import { RoomManager } from "../src/room.js";
import { MAX_STREAMS_PER_ROLE } from "../src/room-routes.js";
import { createUnilinkServer } from "../src/server.js";
import { StreamRegistry } from "../src/streams.js";

const PUBLIC_URL = "https://sala.example.test";

async function fixture(startTunnel) {
  const directory = await mkdtemp(join(tmpdir(), "unilink-room-"));
  const registry = new StreamRegistry({ idFactory: () => "candidate-1" });
  const upstream = [];
  const fetchImpl = async (url) => {
    upstream.push(String(url));
    const target = new URL(url);
    if (target.pathname.endsWith("/master.m3u8")) {
      return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvideo0.m3u8\n", { status: 200 });
    }
    if (target.pathname.endsWith(".m4s")) return new Response("segment", { status: 200 });
    if (target.pathname.includes("subtitles.vtt")) return new Response("WEBVTT\n\n00:00.000 --> 00:01.000\nHola\n");
    return new Response("{}", { status: 200 });
  };
  const rooms = new RoomManager();
  const server = createUnilinkServer({
    configStore: new ConfigStore(join(directory, "config.json")),
    registry,
    activationBaseUrl: "http://127.0.0.1:17891",
    fetchImpl,
    rooms,
    roomPort: 0,
    startTunnel,
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  registry.addCandidate({ name: "Unilink", title: "Película de prueba", infoHash: "a".repeat(40), fileIdx: 0,
    subtitles: [] });
  registry.activate("candidate-1");
  registry.setSubtitles([{ id: "es-1", url: "https://subs.example/subtitles.vtt", language: "es", label: "Español" }]);
  const adminCookie = (await fetch(`${baseUrl}/session?key=${encodeURIComponent(server.adminKey)}`, { redirect: "manual" }))
    .headers.get("set-cookie").split(";")[0];
  const sessionHtml = await fetch(`${baseUrl}/session`, { headers: { cookie: adminCookie } }).then(response => response.text());
  const token = sessionHtml.match(/data-room-admin data-token="([^"]+)"/)[1];
  const admin = (method, body, headers = {}) => fetch(`${baseUrl}/api/room`, {
    method,
    headers: { "content-type": "application/json", "x-unilink-token": token, cookie: adminCookie, ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { server, baseUrl, registry, rooms, admin, adminCookie, upstream, close: () => server.shutdown() };
}

async function createRoom(app) {
  const response = await app.admin("POST", { action: "create", publicUrl: `${PUBLIC_URL}/ignored/path` });
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(status.publicUrl, PUBLIC_URL);
  assert.equal(status.listening, true);
  const roomUrl = `http://127.0.0.1:${app.server.roomListener.address().port}`;
  const invitation = status.invitationUrl.slice(`${PUBLIC_URL}/sala/`.length);
  return { status, roomUrl, invitation };
}

const acceptInvitation = (roomUrl, invitation, headers = { origin: roomUrl }) => fetch(`${roomUrl}/sala/${invitation}`,
  { method: "POST", redirect: "manual", headers });

async function redeem(roomUrl, invitation) {
  const page = await fetch(`${roomUrl}/sala/${invitation}`, { redirect: "manual" });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<form method="post"><button type="submit">Entrar en la sala<\/button><\/form>/);
  const response = await acceptInvitation(roomUrl, invitation);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/sala");
  const cookie = response.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  return cookie.split(";")[0];
}

async function readEvents(response, until) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return events;
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const name = block.match(/^event: (.+)$/m)?.[1];
      const data = block.match(/^data: (.+)$/m)?.[1];
      if (!name) continue;
      events.push({ name, data: JSON.parse(data) });
      if (until(events)) { await reader.cancel(); return events; }
    }
  }
}

test("room administration is loopback-only, token-protected and validates the public URL", async t => {
  const app = await fixture();
  t.after(app.close);
  assert.equal((await app.admin("GET", null, { "x-unilink-token": "wrong" })).status, 403);
  const closed = await app.admin("GET").then(response => response.json());
  assert.equal(closed.open, false);
  assert.equal(app.server.roomListener.listening, false, "nothing listens until a room exists");
  const insecure = await app.admin("POST", { action: "create", publicUrl: "http://sala.example.test" });
  assert.equal(insecure.status, 409);
  assert.match((await insecure.json()).error, /https/);
  const { roomUrl } = await createRoom(app);
  assert.ok((await fetch(`${roomUrl}/room/state`)).status === 401);
  const closing = await app.admin("POST", { action: "close" }).then(response => response.json());
  assert.equal(closing.open, false);
  assert.equal(app.server.roomListener.listening, false);
  await assert.rejects(fetch(`${roomUrl}/room/state`));
});

test("the remote listener only serves room routes and requires the guest cookie", async t => {
  const app = await fixture();
  t.after(app.close);
  const { roomUrl, invitation } = await createRoom(app);
  for (const path of ["/configure", "/session", "/watch", "/settings", "/api/status", "/api/stremio/status",
    "/api/room", "/activate/candidate-1", "/manifest.json", "/media", "/"]) {
    const response = await fetch(`${roomUrl}${path}`, { redirect: "manual" });
    assert.equal(response.status, 404, path);
  }
  const hlsPath = `/hls/${app.server.roomListener && (await fetch(`${app.baseUrl}/api/status`).then(r => r.json())).serverInstanceId}/${app.registry.active.version}/master.m3u8`;
  for (const path of ["/sala", "/room/state", "/room/events?client=abcdefgh12", hlsPath, "/subtitle/0.vtt"]) {
    const response = await fetch(`${roomUrl}${path}`);
    assert.ok([401, 410].includes(response.status), path);
  }
  assert.equal((await acceptInvitation(roomUrl, "not-a-real-invitation-value")).status, 410);

  const cookie = await redeem(roomUrl, invitation);
  assert.equal((await acceptInvitation(roomUrl, invitation)).status, 410, "a forwarded invitation cannot be redeemed twice");
  const page = await fetch(`${roomUrl}/sala`, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(page.headers.get("access-control-allow-origin"), null);
  const html = await page.text();
  assert.match(html, /data-room-role="guest"/);
  assert.match(html, /data-status-url="\/room\/status"/);
  assert.doesNotMatch(html, /data-progress-token="[^"]/);
  assert.doesNotMatch(html, /data-marathon/);
  assert.doesNotMatch(html, /\/configure|data-subtitle-settings/);

  const playlist = await fetch(`${roomUrl}${hlsPath}`, { headers: { cookie } });
  assert.equal(playlist.status, 200);
  assert.match(await playlist.text(), /\/hls\/[a-f0-9-]+\/\d+\/video0\.m3u8/);
  const subtitle = await fetch(`${roomUrl}/subtitle/0.vtt`, { headers: { cookie } });
  assert.equal(subtitle.status, 200);
  const status = await fetch(`${roomUrl}/room/status`, { headers: { cookie } }).then(response => response.json());
  assert.deepEqual([status.version, status.room.open], [app.registry.active.version, true]);
  assert.equal(status.marathon, undefined);
});

test("opening an invitation only confirms; the same-origin POST consumes it once", async t => {
  const app = await fixture();
  t.after(app.close);
  const { roomUrl, invitation } = await createRoom(app);
  for (let index = 0; index < 2; index++) {
    const preview = await fetch(`${roomUrl}/sala/${invitation}`, { redirect: "manual" });
    assert.equal(preview.status, 200, "a link preview does not consume the invitation");
    assert.match(preview.headers.get("content-security-policy"), /form-action 'self'/);
    assert.equal(preview.headers.get("set-cookie"), null);
  }
  assert.equal(app.rooms.hostStatus().invitationPending, true);
  assert.equal((await acceptInvitation(roomUrl, invitation, { origin: "https://evil.example" })).status, 403);
  assert.equal((await acceptInvitation(roomUrl, invitation, {})).status, 403, "a POST without Origin is refused");
  assert.equal((await acceptInvitation(roomUrl, invitation, { origin: roomUrl, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal(app.rooms.hostStatus().invitationPending, true, "refused POSTs do not consume it");
  const cookie = await redeem(roomUrl, invitation);
  assert.equal((await acceptInvitation(roomUrl, invitation)).status, 410);
  const back = await fetch(`${roomUrl}/sala/${invitation}`, { redirect: "manual", headers: { cookie } });
  assert.deepEqual([back.status, back.headers.get("location")], [303, "/sala"], "the redeemed browser goes straight in");
  for (const malformed of ["%E0", "%E0%A4%A", "a%ZZbcdefghijklmnopqrstuvwxyz"]) {
    assert.equal((await fetch(`${roomUrl}/sala/${malformed}`)).status, 410, malformed);
    assert.equal((await acceptInvitation(roomUrl, malformed)).status, 410, malformed);
  }
});

test("polling players count as connected so the host can start playback", async t => {
  const app = await fixture();
  t.after(app.close);
  const { roomUrl, invitation } = await createRoom(app);
  const cookie = await redeem(roomUrl, invitation);
  const version = app.registry.active.version;
  const hostPoll = () => fetch(`${app.baseUrl}/api/room/state?client=hostpoll01`).then(response => response.json());
  const guestPoll = () => fetch(`${roomUrl}/room/state?client=guestpoll01`, { headers: { cookie } })
    .then(response => response.json());
  await hostPoll();
  const seen = await guestPoll();
  assert.deepEqual([seen.participants.guest.connected, seen.controllerId], [true, "hostpoll01"]);
  const hostPost = (path, body) => fetch(`${app.baseUrl}/api/room/${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await hostPost("report", { version, state: "ready", position: 0 })).status, 200);
  assert.equal((await fetch(`${roomUrl}/room/report`, { method: "POST",
    headers: { cookie, origin: roomUrl, "content-type": "application/json" },
    body: JSON.stringify({ version, state: "ready", position: 0 }) })).status, 200);
  const play = await hostPost("command", { action: "play", version, clientId: "hostpoll01", position: 3 });
  assert.equal(play.status, 200);
  assert.equal((await play.json()).state.phase, "playing");
});

test("each role keeps a bounded number of event streams", async t => {
  const app = await fixture();
  t.after(app.close);
  const { roomUrl, invitation } = await createRoom(app);
  const cookie = await redeem(roomUrl, invitation);
  const open = client => fetch(`${roomUrl}/room/events?client=${client}`, { headers: { cookie } });
  const streams = [];
  for (let index = 0; index < MAX_STREAMS_PER_ROLE; index++) streams.push(await open(`guestclient${index}`));
  assert.ok(streams.every(stream => stream.status === 200));
  const refused = await open("guestclientX");
  assert.equal(refused.status, 429);
  const reconnect = await open("guestclient0");
  assert.equal(reconnect.status, 200, "a reconnecting client replaces its own stale stream");
  const replaced = await readEvents(streams[0], () => false);
  assert.ok(replaced.length >= 1, "the stale stream is closed by the server");
  const host = await fetch(`${app.baseUrl}/api/room/events?client=hostclient01`);
  assert.equal(host.status, 200, "the cap is per role");
  for (const stream of [...streams.slice(1), reconnect, host]) await stream.body.cancel();
});

test("the guest cannot change shared playback and must post from the same origin", async t => {
  const app = await fixture();
  t.after(app.close);
  const { roomUrl, invitation } = await createRoom(app);
  const cookie = await redeem(roomUrl, invitation);
  const host = new URL(roomUrl).host;
  const post = (path, body, origin = `http://${host}`) => fetch(`${roomUrl}${path}`, {
    method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body) });
  const version = app.registry.active.version;
  assert.equal((await post("/room/command", { action: "play", version, clientId: "guest-client" })).status, 403);
  assert.equal((await post("/room/report", { version, state: "ready", position: 0 }, "https://evil.example")).status, 403);
  assert.equal((await post("/room/report", { version, state: "ready", position: 0 })).status, 200);
  assert.equal((await post("/room/report", { version, state: "ready", position: 0, padding: "x".repeat(2000) })).status, 413);
  assert.equal(app.rooms.snapshot().participants.guest.ready, true);
  assert.equal(app.rooms.snapshot().phase, "waiting");
});

test("host and guest share state over SSE and revocation cuts the guest off", async t => {
  const app = await fixture();
  t.after(app.close);
  const { roomUrl, invitation } = await createRoom(app);
  const cookie = await redeem(roomUrl, invitation);
  const version = app.registry.active.version;
  const hostEvents = await fetch(`${app.baseUrl}/api/room/events?client=hostclient01`);
  assert.equal(hostEvents.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const guestEvents = await fetch(`${roomUrl}/room/events?client=guestclient1`, { headers: { cookie } });
  const hostPost = (path, body) => fetch(`${app.baseUrl}/api/room/${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const guestPost = (path, body) => fetch(`${roomUrl}/room/${path}`, {
    method: "POST", headers: { cookie, origin: roomUrl, "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await hostPost("report", { version, state: "ready", position: 0 })).status, 200);
  assert.equal((await guestPost("report", { version, state: "ready", position: 0 })).status, 200);
  const play = await hostPost("command", { action: "play", version, clientId: "hostclient01", position: 12 });
  assert.equal(play.status, 200);

  const seen = await readEvents(guestEvents, events => events.some(event => event.data.phase === "playing"));
  const playing = seen.find(event => event.data.phase === "playing").data;
  assert.equal(playing.position, 12);
  assert.ok(playing.refTime > playing.serverTime, "the start is scheduled ahead of time");

  const second = await fetch(`${roomUrl}/room/events?client=guestclient1`, { headers: { cookie } });
  const revoked = app.admin("POST", { action: "revoke" });
  const ending = await readEvents(second, events => events.some(event => event.name === "expelled"));
  assert.equal(ending.at(-1).name, "expelled");
  assert.equal((await revoked).status, 200);
  assert.equal((await fetch(`${roomUrl}/room/state`, { headers: { cookie } })).status, 401);
  const hlsPath = `/hls/${(await fetch(`${app.baseUrl}/api/status`).then(r => r.json())).serverInstanceId}/${version}/video0/segment1.m4s`;
  assert.equal((await fetch(`${roomUrl}${hlsPath}`, { headers: { cookie } })).status, 401);
  assert.equal(app.rooms.snapshot().phase, "paused", "the guest leaving pauses the room");
  await hostEvents.body.cancel();
});

test("a source change moves the room back to waiting for both players", async t => {
  const app = await fixture();
  t.after(app.close);
  await createRoom(app);
  app.registry.addCandidate({ name: "Unilink", title: "Otra", infoHash: "b".repeat(40), fileIdx: 0 });
  app.registry.activate("candidate-1");
  const state = await fetch(`${app.baseUrl}/api/room/state`).then(response => response.json());
  assert.deepEqual([state.version, state.phase, state.pauseReason.code], [app.registry.active.version, "waiting", "source_changed"]);
  const watch = await fetch(`${app.baseUrl}/watch`).then(response => response.text());
  assert.match(watch, /data-room-url="\/api\/room\/" data-room-role="host"/);
  assert.match(watch, /data-room-panel/);
});

test("requests relayed by a tunnel to the main port are refused", async t => {
  const app = await fixture();
  t.after(app.close);
  for (const headers of [{ "x-forwarded-for": "203.0.113.5" }, { "cf-connecting-ip": "203.0.113.5" },
    { "tailscale-funnel-request": "?1" }, { forwarded: "for=203.0.113.5" }]) {
    for (const path of ["/configure", "/api/stremio/status", "/session", "/watch", "/media"]) {
      assert.equal((await fetch(`${app.baseUrl}${path}`, { headers })).status, 403, `${path} ${Object.keys(headers)}`);
    }
  }
  assert.equal((await fetch(`${app.baseUrl}/configure`, { headers: { cookie: app.adminCookie } })).status, 200,
    "ordinary local use keeps working");
});

test("publish uses the bound room port and keeps temporary invitations in memory", async t => {
  let port, disconnect, stops = 0;
  const app = await fixture((boundPort, onDisconnect) => {
    port = boundPort;
    disconnect = onDisconnect;
    return { ready: Promise.resolve(PUBLIC_URL), stop() { stops++; } };
  });
  t.after(app.close);
  const action = action => app.admin("POST", { action }).then(r => r.json());
  const first = await action("publish");
  assert.equal(port, app.server.roomListener.address().port);
  assert.notEqual(port, app.server.address().port);
  assert.ok(first.invitationUrl.startsWith(PUBLIC_URL + "/sala/"));
  assert.notEqual((await action("rotate")).invitationUrl, first.invitationUrl);
  assert.equal((await action("close")).publicUrl, "");
  assert.equal(stops, 1);
  await action("publish");
  disconnect("Conexión perdida");
  assert.equal(app.rooms.open, false);
  assert.equal(app.server.roomListener.listening, false);
  assert.equal(stops, 2);
});

test("a failed tunnel releases the listener and allows retry", async t => {
  const app = await fixture(() => ({ ready: Promise.reject(new Error("offline")), stop() {} }));
  t.after(app.close);
  const response = await app.admin("POST", { action: "publish" });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "offline");
  assert.equal(app.server.roomListener.listening, false);
  await createRoom(app);
});
