import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ConfigStore } from "../src/config.js";
import { ACCESS_LEVELS, ROUTE_POLICIES, resolvePolicy } from "../src/route-policy.js";
import { createUnilinkServer } from "../src/server.js";
import { StreamRegistry } from "../src/streams.js";

// Every route served on the main port and the trust level it must have.
// [method, sample path, access, sameOrigin, token, cors]
const EXPECTED = [
  ["GET", "/manifest.json", "public-addon", false, null, true],
  ["GET", "/stream/movie/tt1.json", "public-addon", false, null, true],
  ["GET", "/player.js", "lan", false, null, false],
  ["GET", "/hls.js", "lan", false, null, false],
  ["GET", "/hls/0a-1/1/master.m3u8", "lan", false, null, false],
  ["HEAD", "/hls/0a-1/1/master.m3u8", "lan", false, null, false],
  ["GET", "/subtitle/0.vtt", "lan", false, null, false],
  ["GET", "/media", "lan", false, null, false],
  ["HEAD", "/media", "lan", false, null, false],
  ["GET", "/api/status", "lan", false, null, false],
  ["GET", "/watch", "lan", "navigation", null, false],
  ["POST", "/api/marathon/settings", "lan", true, null, false],
  ["POST", "/api/marathon/move", "lan", true, null, false],
  ["POST", "/api/marathon/remove", "lan", true, null, false],
  ["POST", "/api/marathon/undo", "lan", true, null, false],
  ["POST", "/api/marathon/advance", "lan", true, null, false],
  ["GET", "/api/room/events", "lan", true, null, false],
  ["POST", "/api/room/state", "lan", true, null, false],
  ["POST", "/api/progress", "lan", true, "progress", false],
  ["POST", "/api/subtitle-sync/playback", "lan", true, "progress", false],
  ["GET", "/api/subtitle-sync", "lan", true, "progress", false],
  ["POST", "/api/subtitle-sync", "lan", true, "progress", false],
  ["GET", "/activate/abc", "loopback", false, null, false],
  ["GET", "/session", "loopback", "navigation", null, false],
  ["POST", "/settings", "loopback", true, null, false],
  ["GET", "/configure", "admin", "navigation", null, false],
  ["POST", "/configure", "admin", "navigation", null, false],
  ["GET", "/api/room", "admin", true, "admin", false],
  ["POST", "/api/room", "admin", true, "admin", false],
  ["POST", "/api/speech-backend", "admin", true, "admin", false],
  ["GET", "/api/speech-setup", "admin", true, "admin", false],
  ["POST", "/api/speech-setup", "admin", true, "admin", false],
  ["GET", "/api/stremio/status", "admin", true, null, false],
  ["POST", "/api/stremio/connect", "admin", true, "admin", false],
  ["POST", "/api/stremio/poll", "admin", true, "admin", false],
  ["POST", "/api/stremio/disconnect", "admin", true, "admin", false],
];

test("every known route resolves to its expected policy", () => {
  for (const [method, path, access, sameOrigin, token, cors] of EXPECTED) {
    const policy = resolvePolicy(method, path);
    assert.ok(ACCESS_LEVELS.includes(policy.access), `${method} ${path}`);
    assert.deepEqual({ access: policy.access, sameOrigin: policy.sameOrigin, token: policy.token, cors: policy.cors },
      { access, sameOrigin, token, cors }, `${method} ${path}`);
  }
});

test("every policy entry is covered by the expected table", () => {
  const covered = new Set(EXPECTED.map(([, path]) =>
    ROUTE_POLICIES.find(route => route.path === path || (route.prefix && path.startsWith(route.prefix)) ||
      route.pattern?.test(path))));
  for (const route of ROUTE_POLICIES) {
    assert.ok(covered.has(route), `no expectation for ${route.path ?? route.prefix ?? route.pattern}`);
  }
});

test("every path handled in server.js has an explicit policy", async () => {
  const source = await readFile(new URL("../src/server.js", import.meta.url), "utf8");
  const literals = [...source.matchAll(/pathname === "([^"]+)"/g)].map(match => match[1]);
  const prefixes = [...source.matchAll(/pathname\.startsWith\("([^"]+)"\)/g)].map(match => `${match[1]}x`);
  assert.ok(literals.length > 10);
  for (const path of [...literals, ...prefixes]) {
    assert.ok(ROUTE_POLICIES.some(route => route.path === path || (route.prefix && path.startsWith(route.prefix)) ||
      route.pattern?.test(path)), `no policy for ${path}`);
    assert.ok(EXPECTED.some(([, sample]) => sample === path || (path.endsWith("/x") && sample.startsWith(path.slice(0, -1)))),
      `${path} is missing from EXPECTED`);
  }
  const regexRoutes = [...source.matchAll(/pathname\.match\(\s*\/(.+?)\/,?\s*\)/g)].map(match => new RegExp(match[1]));
  assert.equal(regexRoutes.length, 4);
  for (const route of regexRoutes) {
    const sample = EXPECTED.find(([, path]) => route.test(path));
    assert.ok(sample, `${route} is missing from EXPECTED`);
    assert.ok(ROUTE_POLICIES.some(policy => (policy.prefix && sample[1].startsWith(policy.prefix)) ||
      policy.pattern?.test(sample[1])), `no policy for ${route}`);
  }
});

test("unknown paths and unlisted methods fall back to LAN access", () => {
  for (const [method, path] of [["GET", "/nope"], ["POST", "/session"], ["DELETE", "/watch"], ["POST", "/activate/x"]]) {
    const policy = resolvePolicy(method, path);
    assert.equal(policy.access, "lan", `${method} ${path}`);
    assert.equal(policy.token, null);
  }
  assert.equal(resolvePolicy("POST", "/session").sameOrigin, "navigation", "same-origin is path-wide");
  assert.equal(resolvePolicy("GET", "/stream/anything").cors, true, "CORS is path-wide");
});

async function app() {
  const directory = await mkdtemp(join(tmpdir(), "unilink-policy-"));
  const server = createUnilinkServer({ configStore: new ConfigStore(join(directory, "config.json")),
    registry: new StreamRegistry(), activationBaseUrl: "http://127.0.0.1:17891" });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}`, close: () => server.shutdown() };
}

// Drives the request handler with a LAN (non-loopback) peer address.
function lanRequest(server, method, url, headers = {}) {
  return new Promise((resolve, reject) => {
    const sent = { headers: {} };
    const response = {
      headersSent: false,
      setHeader: (name, value) => { sent.headers[name.toLowerCase()] = value; },
      removeHeader: name => { delete sent.headers[name.toLowerCase()]; },
      getHeader: name => sent.headers[name.toLowerCase()],
      writeHead(status, extra = {}) {
        sent.status = status; this.headersSent = true;
        for (const [name, value] of Object.entries(extra)) sent.headers[name.toLowerCase()] = value;
      },
      end: body => resolve({ ...sent, body: String(body ?? "") }),
      destroy: reject,
    };
    const request = { method, url, headers: { host: "192.168.1.10:17891", ...headers },
      socket: { remoteAddress: "192.168.1.20" } };
    server.emit("request", request, response);
  });
}

test("a LAN client is refused on admin and loopback routes but served on LAN routes", async t => {
  const { server, close } = await app(); t.after(close);
  const configure = await lanRequest(server, "GET", "/configure");
  assert.equal(configure.status, 403);
  assert.match(configure.body, /solo está disponible en el PC/);
  const session = await lanRequest(server, "GET", "/session");
  assert.equal(session.status, 403);
  assert.deepEqual(JSON.parse(session.body), { error: "La sesión solo está disponible en el PC." });
  assert.equal((await lanRequest(server, "GET", "/api/status")).status, 200);
  assert.equal((await lanRequest(server, "GET", "/nope")).status, 404);
});

test("loopback without the admin cookie is refused on admin routes", async t => {
  const { baseUrl, close } = await app(); t.after(close);
  const configure = await fetch(`${baseUrl}/configure`);
  assert.equal(configure.status, 403);
  assert.match(await configure.text(), /bandeja/);
  const room = await fetch(`${baseUrl}/api/room`);
  assert.equal(room.status, 403);
  assert.deepEqual(await room.json(), { error: "La sala solo se gestiona desde el PC." });
});

test("token-protected routes refuse requests without the token", async t => {
  const { baseUrl, close } = await app(); t.after(close);
  const sync = await fetch(`${baseUrl}/api/subtitle-sync`);
  assert.equal(sync.status, 403);
  assert.deepEqual(await sync.json(), { state: "error" });
  const progress = await fetch(`${baseUrl}/api/progress`, { method: "POST", body: "{}" });
  assert.equal(progress.status, 403);
  assert.equal(progress.headers.get("content-type"), "application/json", "same writer as stremio-routes");
});

test("same-origin routes refuse cross-origin posts", async t => {
  const { baseUrl, close } = await app(); t.after(close);
  const response = await fetch(`${baseUrl}/api/marathon/undo`, { method: "POST",
    headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" } });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "Acceso no permitido." });
  assert.equal(response.headers.get("x-frame-options"), "DENY");
});

test("CORS headers are sent only on add-on routes", async t => {
  const { baseUrl, close } = await app(); t.after(close);
  for (const path of ["/manifest.json", "/stream/movie/tt1.json"]) {
    assert.equal((await fetch(`${baseUrl}${path}`)).headers.get("access-control-allow-origin"), "*", path);
  }
  for (const path of ["/api/status", "/watch", "/player.js", "/nope"]) {
    const response = await fetch(`${baseUrl}${path}`);
    await response.body?.cancel();
    assert.equal(response.headers.get("access-control-allow-origin"), null, path);
  }
});
