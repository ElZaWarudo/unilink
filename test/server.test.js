import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { request as httpRequest } from "node:http";
import { runInNewContext } from "node:vm";

import { ConfigStore } from "../src/config.js";
import { createUnilinkServer } from "../src/server.js";
import { StreamRegistry } from "../src/streams.js";
import { SpeechSetup } from "../src/speech-setup.js";

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

async function fixture(options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "unilink-server-"));
  let nextCandidateId = 0;
  const {
    configStore = new ConfigStore(join(directory, "config.json")),
    registry = new StreamRegistry({
      idFactory: () => `candidate-${++nextCandidateId}`,
    }),
    ...serverOptions
  } = options;
  const server = createUnilinkServer({
    configStore,
    registry,
    activationBaseUrl: "http://127.0.0.1:17891",
    ...serverOptions,
  });
  const baseUrl = await listen(server);
  const cookie = await adminCookie(baseUrl, server);
  return {
    baseUrl,
    server,
    configStore,
    registry,
    adminCookie: cookie,
    adminFetch: (path, init = {}) => fetch(`${baseUrl}${path}`, { ...init, headers: { cookie, ...init.headers } }),
    close: () => server.shutdown(),
  };
}

async function adminCookie(baseUrl, server) {
  const response = await fetch(`${baseUrl}/configure?key=${encodeURIComponent(server.adminKey)}`, { redirect: "manual" });
  assert.equal(response.status, 303);
  return response.headers.get("set-cookie").split(";")[0];
}

test('backend initialization retries transient config failures', async t => {
  let loads = 0;
  const app = await fixture({ configStore: { load: async () => {
    if (++loads === 1) throw Error('temporary read failure');
    return {};
  } } });
  t.after(app.close);
  assert.equal((await app.adminFetch("/configure")).status, 500);
  assert.equal((await app.adminFetch("/configure")).status, 200);
});

test('backend initialization restores partial changes before retrying', async t => {
  const changes = [];
  let fail = true, selected = 'cpu', setupSelected = 'cpu';
  const app = await fixture({ configStore: { load: async () => ({ speechBackend: 'vulkan' }) },
    subtitleSync: { close: async () => {}, setBackend: async value => { selected = value; changes.push(`sync:${value}`); } },
    speechSetup: { close: async () => {}, setBackend: async value => {
      setupSelected = value; changes.push(`setup:${value}`);
      if (value === 'vulkan' && fail) { fail = false; throw Error('temporary setup failure'); }
    } } });
  t.after(app.close);
  assert.equal((await app.adminFetch("/configure")).status, 500);
  assert.equal(selected, 'cpu');
  assert.equal(setupSelected, 'cpu');
  assert.equal((await app.adminFetch("/configure")).status, 200);
  assert.equal(selected, 'vulkan');
  assert.equal(setupSelected, 'vulkan');
  assert.deepEqual(changes, ['sync:vulkan', 'setup:vulkan', 'sync:cpu', 'setup:cpu', 'sync:vulkan', 'setup:vulkan']);
});

test('shutdown waits for native installation cleanup after cancellation', async () => {
  let entered, finish;
  const installing = new Promise(resolve => { entered = resolve; });
  const setup = new SpeechSetup({ paths: { backend: 'vulkan' }, available: async () => true,
    run: async () => {}, installNativeImpl: async (_paths, signal) => {
      entered();
      await new Promise(resolve => { finish = resolve; });
      signal.throwIfAborted();
    } });
  const app = await fixture({ speechSetup: setup });
  setup.start();
  await installing;
  let closed = false;
  const closing = app.close().then(() => { closed = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  const waited = !closed;
  finish();
  await closing;
  assert.equal(waited, true);
});

test('backend initialization deduplicates active work and retries incomplete rollback first', async t => {
  let finish, entered;
  const initializing = new Promise(resolve => { entered = resolve; });
  const changes = [];
  let failSetup = true, failRestore = true;
  const app = await fixture({ configStore: { load: async () => ({ speechBackend: 'vulkan' }) },
    subtitleSync: { close: async () => {}, setBackend: async value => {
      changes.push(`sync:${value}`);
      if (!finish) { entered(); await new Promise(resolve => { finish = resolve; }); }
      if (value === 'cpu' && failRestore) { failRestore = false; throw Error('still stopping'); }
    } },
    speechSetup: { close: async () => {}, setBackend: async value => {
      changes.push(`setup:${value}`);
      if (value === 'vulkan' && failSetup) { failSetup = false; throw Error('unavailable'); }
    } } });
  t.after(app.close);
  const first = app.adminFetch("/configure");
  await initializing;
  const receivedSecond = new Promise(resolve => app.server.once('request', () => setImmediate(resolve)));
  const second = app.adminFetch("/configure");
  await receivedSecond;
  assert.deepEqual(changes, ['sync:vulkan']);
  finish();
  assert.deepEqual((await Promise.all([first, second])).map(response => response.status), [500, 500]);
  assert.equal((await app.adminFetch("/configure")).status, 200);
  assert.deepEqual(changes, ['sync:vulkan', 'setup:vulkan', 'sync:cpu', 'setup:cpu',
    'sync:cpu', 'setup:cpu', 'sync:vulkan', 'setup:vulkan']);
});

test("backend selection is protected, persisted, restored on failure, and applied before startup requests", async t => {
  let selected = "cpu", setupSelected = "cpu", failSave = false;
  let stored = { speechBackend: "vulkan" };
  const changes = [];
  const app = await fixture({
    configStore: { load: async () => stored, save: async value => {
      if (failSave) throw new Error("disk full");
      stored = { ...stored, ...value }; return stored;
    } },
    subtitleSync: { close: async () => {}, setBackend: async value => { selected = value; changes.push(value); },
      backendStatus: () => ({ backend: "cpu", fallbackReason: "vulkan_unavailable" }) },
    speechSetup: { close: async () => {}, setBackend: async value => { setupSelected = value; },
      status: async () => ({ state: "ready", busy: false, backend: setupSelected }) },
  });
  t.after(app.close);
  const html = await app.adminFetch("/configure").then(r => r.text());
  const token = html.match(/data-speech-setup data-token="([^"]+)"/)[1];
  assert.equal(selected, "vulkan");
  const post = (backend, headers = {}) => app.adminFetch("/api/speech-backend", { method: "POST",
    headers: { "content-type": "application/json", "x-unilink-token": token, ...headers }, body: JSON.stringify({ backend }) });
  assert.equal((await post("cpu", { cookie: "" })).status, 403);
  assert.equal((await post("cpu", { "x-unilink-token": "wrong" })).status, 403);
  assert.equal((await post("cpu", { origin: "https://evil.example" })).status, 403);
  assert.equal((await post("unknown")).status, 400);
  assert.deepEqual(changes, ["vulkan"]);
  const response = await post("cuda");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal((await response.json()).requestedBackend, "cuda");
  assert.equal(stored.speechBackend, "cuda");
  failSave = true;
  assert.equal((await post("vulkan")).status, 500);
  assert.equal(selected, "cuda");
  assert.equal(setupSelected, "cuda");
  const status = await app.adminFetch("/api/speech-setup", { headers: { "x-unilink-token": token } }).then(r => r.json());
  assert.equal(status.requestedBackend, "cuda");
  assert.equal(status.runtime.fallbackReason, "vulkan_unavailable");
});

test("backend changes serialize and installation blocks a backend switch", async t => {
  let finish, entered = false, backend = "cpu";
  const setup = { task: null, close: async () => {}, setBackend: async () => {},
    status: async () => ({ state: "ready", busy: false }) };
  const app = await fixture({ speechSetup: setup, subtitleSync: { close: async () => {},
    setBackend: async value => {
      if (value === "vulkan") { entered = true; await new Promise(resolve => { finish = resolve; }); }
      backend = value;
    } } });
  t.after(app.close);
  const html = await app.adminFetch("/configure").then(r => r.text());
  const token = html.match(/data-speech-setup data-token="([^"]+)"/)[1];
  const post = value => app.adminFetch("/api/speech-backend", { method: "POST",
    headers: { "x-unilink-token": token }, body: JSON.stringify({ backend: value }) });
  const first = post("vulkan");
  for (let i = 0; i < 100 && !entered; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(entered, true);
  const second = post("cuda");
  finish();
  assert.equal((await first).status, 200);
  assert.equal((await second).status, 200);
  assert.equal(backend, "cuda");
  assert.equal((await app.configStore.load()).speechBackend, "cuda");
  setup.task = Promise.resolve();
  assert.equal((await post("cpu")).status, 500);
  assert.equal(backend, "cuda");
});

test("player timing reaches PC status securely without changing saved caption settings", async t => {
  const app = await fixture();
  t.after(app.close);
  app.registry.activate(app.registry.addCandidate({ url: "https://example.com/movie.mp4" }));
  app.registry.setSubtitles([{ id: "en-1", language: "en", label: "English", url: "https://example.com/en.srt" },
    { id: "en-2", language: "en", label: "English", url: "https://example.com/en2.srt" }]);
  app.registry.setPlaybackSettings({ subtitleLanguage: "en", subtitleId: "en-1", subtitleDelay: -2 });
  const html = await (await fetch(`${app.baseUrl}/watch`)).text();
  const token = html.match(/data-progress-token="([^"]+)"/)[1];
  const status = () => fetch(`${app.baseUrl}/api/status`).then(r => r.json());
  const initial = await status();
  const body = { serverInstanceId: initial.serverInstanceId, version: initial.version,
    subtitleUrl: initial.subtitleUrl, clientId: "tv", sequence: 1, enabled: true, state: "ready",
    automaticOffset: 1.458, manualBaseline: -2, time: 100 };
  const send = (change = {}, headers = {}) => fetch(`${app.baseUrl}/api/subtitle-sync/playback`, {
    method: "POST", headers: { "x-unilink-token": token, "content-type": "application/json", ...headers },
    body: JSON.stringify({ ...body, ...change }),
  });
  assert.equal(initial.subtitleSync, null);
  assert.equal((await send({}, { "x-unilink-token": "invalid" })).status, 403);
  assert.equal((await send({}, { origin: "https://evil.example" })).status, 403);
  assert.equal((await send({ automaticOffset: "1.458" })).status, 400);
  assert.equal((await send({ automaticOffset: 121 })).status, 400);
  assert.equal((await send({ sequence: -1 })).status, 400);
  assert.equal((await send({ enabled: "true" })).status, 400);
  assert.equal((await send({ state: "made-up" })).status, 400);
  assert.equal((await send({ subtitleUrl: "/old.vtt" })).status, 409);
  assert.equal((await send({ extra: "a".repeat(3000) })).status, 413);
  const response = await send();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal((await status()).subtitleSync.effectiveDelay, 1.458);
  assert.equal((await status()).subtitleDelay, -2);
  await send({ automaticOffset: 25 }); // duplicate sequence cannot overwrite a report
  assert.equal((await status()).subtitleSync.automaticOffset, 1.458);
  const settingsResponse = await fetch(`${app.baseUrl}/settings`, { method: "POST",
    headers: { accept: "application/json" }, body: new URLSearchParams({
      serverInstanceId: initial.serverInstanceId, version: String(initial.version),
      subtitleLanguage: "en", subtitleId: "en-1", subtitleDelay: "-1.95",
    }) });
  const settings = await settingsResponse.json();
  assert.ok(Math.abs(settings.subtitleSync.effectiveDelay - 1.508) < 1e-9);
  assert.equal((await app.configStore.load()).playbackSettings.subtitleDelay, -1.95);
  await send({ sequence: 2, enabled: false, state: "off" });
  assert.equal((await status()).subtitleSync.effectiveDelay, -1.95);
  app.registry.setPlaybackSettings({ subtitleLanguage: "en", subtitleId: "en-2", subtitleDelay: -1.95 });
  assert.equal((await status()).subtitleSync, null);
  assert.equal((await send({ sequence: 3 })).status, 409);
  app.registry.activate(app.registry.addCandidate({ url: "https://example.com/next.mp4" }));
  assert.equal((await send({ sequence: 4 })).status, 409);
});

test("speech installation requires the host configuration token and same origin", async (t) => {
  let starts = 0;
  let closes = 0;
  const app = await fixture({ speechSetup: {
    status: async () => ({ state: "idle", busy: false, message: "Ready to install" }),
    start: () => { starts++; return { state: "checking", busy: true, message: "Checking" }; },
    close: () => { closes++; },
  } });
  const html = await (await app.adminFetch("/configure")).text();
  const token = html.match(/data-speech-setup data-token="([^"]+)"/)[1];
  const send = headers => app.adminFetch("/api/speech-setup", { method: "POST", headers });
  assert.equal((await send({})).status, 403);
  assert.equal((await send({ "x-unilink-token": token, cookie: "" })).status, 403);
  assert.equal((await send({ "x-unilink-token": token, origin: "https://foreign.example" })).status, 403);
  assert.equal(starts, 0);
  const response = await send({ "x-unilink-token": token });
  assert.equal(response.status, 202);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal((await response.json()).busy, true);
  assert.equal(starts, 1);
  await app.close();
  assert.equal(closes, 1);
});

test("speech setup waits for worker release and never starts after release failure", async t => {
  let finishRelease, failRelease, starts = 0, releaseCalls = 0;
  const app = await fixture({
    subtitleSync: { close: async () => {}, release: () => {
      releaseCalls++;
      return new Promise((resolve, reject) => { finishRelease = resolve; failRelease = reject; });
    } },
    speechSetup: {
      status: async () => ({ state: "idle", busy: false }),
      start: () => { starts++; return { state: "checking", busy: true }; }, close: () => {},
    },
  });
  t.after(app.close);
  const html = await (await app.adminFetch("/configure")).text();
  const token = html.match(/data-speech-setup data-token="([^"]+)"/)[1];
  const post = () => app.adminFetch("/api/speech-setup", {
    method: "POST", headers: { "x-unilink-token": token },
  });
  const waitForRelease = async count => {
    for (let i = 0; i < 100 && releaseCalls < count; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(releaseCalls, count);
  };
  const first = post();
  await waitForRelease(1);
  assert.equal(starts, 0);
  finishRelease();
  assert.equal((await first).status, 202);
  assert.equal(starts, 1);
  const second = post();
  await waitForRelease(2);
  assert.equal(starts, 1);
  failRelease(new Error("termination unconfirmed"));
  assert.equal((await second).status, 500);
  assert.equal(starts, 1);
});

test("shutdown waits for temporary resource cleanup after HTTP close and deduplicates callers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "unilink-shutdown-test-"));
  let finishCleanup, closes = 0, setupCloses = 0, finished = false;
  const server = createUnilinkServer({ registry: new StreamRegistry(), configStore: {},
    subtitleSync: { close: async () => {
      closes++;
      await new Promise(resolve => { finishCleanup = resolve; });
      await rm(directory, { recursive: true, force: true });
    } },
    speechSetup: { close: () => { setupCloses++; } },
  });
  await listen(server);
  const httpClosed = new Promise(resolve => server.once("close", resolve));
  const shutdown = server.shutdown();
  shutdown.then(() => { finished = true; });
  assert.equal(server.shutdown(), shutdown);
  await httpClosed;
  assert.equal(finished, false);
  assert.equal(closes, 1);
  assert.equal(setupCloses, 1);
  await access(directory);
  finishCleanup();
  await shutdown;
  await assert.rejects(access(directory), { code: "ENOENT" });
});

test("shutdown cleanup failure is reported and can be explicitly retried", async () => {
  let attempts = 0;
  const server = createUnilinkServer({ registry: new StreamRegistry(), configStore: {},
    subtitleSync: { close: async () => { if (++attempts === 1) throw new Error("termination unconfirmed"); } },
    speechSetup: { close: () => {} },
  });
  await listen(server);
  await assert.rejects(server.shutdown(), /termination unconfirmed/);
  await server.shutdown();
  assert.equal(attempts, 2);
});

test("configuration reports JSON save results and preserves the previous URL on invalid input", async (t) => {
  const app = await fixture();
  t.after(app.close);
  const save = value => app.adminFetch("/configure", { method: "POST", headers: { accept: "application/json" },
    body: new URLSearchParams({ torrentioManifestUrl: value }) });
  const valid = "https://torrentio.strem.fun/manifest.json";
  const success = await save(valid);
  assert.equal(success.status, 200);
  assert.deepEqual(await success.json(), { saved: true });
  const failure = await save("https://example.com/not-a-manifest");
  assert.equal(failure.status, 400);
  assert.match((await failure.json()).error, /manifest/);
  assert.equal((await app.configStore.load()).torrentioManifestUrl, valid);
});

async function sessionForm(app, values) {
  const status = await fetch(`${app.baseUrl}/api/status`).then(r => r.json());
  const form = new URLSearchParams(values);
  form.set("version", String(status.version));
  form.set("serverInstanceId", status.serverInstanceId);
  return form;
}

async function preparedStatus(app) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const status = await fetch(`${app.baseUrl}/api/status`).then(r => r.json());
    if (!status.preparing) return status;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("Preparation did not finish");
}

test("browser progress updates Stremio and rejects stale players and cross-origin account access", async (t) => {
  const writes = [];
  const app = await fixture({ fetchImpl: async (url, options) => {
    if (url.endsWith("datastoreGet")) return Response.json({ result: [{ _id: "tt123", name: "Movie", type: "movie", state: {} }] });
    if (url.endsWith("datastorePut")) {
      writes.push(JSON.parse(options.body));
      return Response.json({ result: { success: true } });
    }
    throw new Error("Unexpected upstream");
  } });
  t.after(app.close);
  await app.configStore.save({ stremioAuthKey: "test-private-session" });
  app.registry.activate(app.registry.addCandidate({ url: "https://example.com/movie.mkv", unilinkContent: { type: "movie", id: "tt123" } }));
  const page = await fetch(`${app.baseUrl}/watch`);
  assert.equal(page.headers.get("access-control-allow-origin"), null);
  const html = await page.text();
  assert.doesNotMatch(html, /test-private-session/);
  const token = html.match(/data-progress-token="([^"]+)"/)[1];
  const serverInstanceId = html.match(/data-server-instance-id="([^"]+)"/)[1];
  const body = { serverInstanceId, version: app.registry.active.version, time: 300, duration: 1800 };
  const send = (headers = {}) => fetch(`${app.baseUrl}/api/progress`, {
    method: "POST", headers: { "x-unilink-token": token, ...headers }, body: JSON.stringify(body),
  });
  assert.deepEqual(await (await send()).json(), { state: "synced" });
  assert.equal(writes[0].changes[0].state.timeOffset, 300000);
  assert.equal((await send({ origin: "https://evil.example" })).status, 403);
  assert.equal((await send({ "x-unilink-token": "invalid" })).status, 403);
  const rebindingStatus = await new Promise((resolve, reject) => {
    httpRequest(`${app.baseUrl}/configure`, { headers: { host: "10.evil.example" } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject).end();
  });
  assert.equal(rebindingStatus, 403);
  const navigationStatus = await new Promise((resolve, reject) => {
    httpRequest(`${app.baseUrl}/watch`, { headers: {
      "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document",
    } }, response => { response.resume(); resolve(response.statusCode); }).on("error", reject).end();
  });
  assert.equal(navigationStatus, 200);
  const configuration = await app.adminFetch("/configure");
  assert.equal(configuration.headers.get("access-control-allow-origin"), null);
  assert.doesNotMatch(await configuration.text(), /test-private-session/);
  app.registry.activate(app.registry.addCandidate({ url: "https://example.com/next.mkv" }));
  assert.equal((await send()).status, 409);
  assert.equal(writes.length, 1);
});

test("Stremio connection routes persist the link without exposing the session and disconnect cleanly", async (t) => {
  const app = await fixture({ fetchImpl: async url => Response.json({ result: url.includes("/create")
    ? { code: "test-code", link: "https://link.stremio.com/TEST" }
    : { authKey: "test-private-session" } }) });
  t.after(app.close);
  const html = await app.adminFetch("/configure").then(r => r.text());
  const token = html.match(/data-stremio-settings data-token="([^"]+)"/)[1];
  const post = action => app.adminFetch(`/api/stremio/${action}`, { method: "POST", headers: { "x-unilink-token": token } });
  assert.equal((await fetch(`${app.baseUrl}/api/stremio/connect`, { method: "POST" })).status, 403);
  assert.equal((await fetch(`${app.baseUrl}/api/stremio/connect`, { method: "POST",
    headers: { "x-unilink-token": token } })).status, 403, "the token alone is not enough without the admin cookie");
  assert.equal((await fetch(`${app.baseUrl}/api/stremio/status`)).status, 403);
  assert.equal((await (await post("connect")).json()).state, "pending");
  assert.deepEqual(await (await post("poll")).json(), { state: "connected" });
  assert.equal((await app.configStore.load()).stremioAuthKey, "test-private-session");
  assert.deepEqual(await app.adminFetch("/api/stremio/status").then(r => r.json()), { state: "connected" });
  await post("disconnect");
  assert.equal((await app.configStore.load()).stremioAuthKey, undefined);
});

test("sirve HLS con audio AAC y oculta las URLs internas en todas las listas", async (t) => {
  const registry = new StreamRegistry();
  registry.activate(registry.addCandidate({ url: "https://example.com/movie.mkv" }));
  let requested;
  const app = await fixture({ registry, fetchImpl: async (url) => {
    requested = new URL(url);
    return new Response('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio1.m3u8?mediaURL=secret"\nvideo0.m3u8?mediaURL=secret\n');
  } });
  t.after(app.close);
  const status = await fetch(`${app.baseUrl}/api/status`).then(r => r.json());
  const base = `/hls/${status.serverInstanceId}/${status.version}/`;
  const response = await fetch(`${app.baseUrl}${base}master.m3u8`);
  assert.equal(response.status, 200);
  assert.equal(requested.searchParams.get("audioCodecs"), "aac");
  assert.equal(requested.searchParams.get("maxAudioChannels"), "2");
  assert.equal(new URL(requested.searchParams.get("mediaURL")).host, new URL(app.baseUrl).host);
  const playlist = await response.text();
  assert.match(playlist, new RegExp(`${base}audio1.m3u8`));
  assert.match(playlist, new RegExp(`${base}video0.m3u8`));
  assert.doesNotMatch(playlist, /secret|mediaURL/);
  registry.activate(registry.addCandidate({ url: "https://example.com/next.mkv" }));
  assert.equal((await fetch(`${app.baseUrl}${base}audio1/init.mp4`)).status, 409);
});

test("rechaza referencias HLS externas y no deja sustituir el origen por query", async (t) => {
  const registry = new StreamRegistry();
  registry.activate(registry.addCandidate({ url: "https://example.com/movie.mkv" }));
  const app = await fixture({ registry, fetchImpl: async () => new Response('#EXTM3U\nhttps://evil.example/video0.m3u8\n') });
  t.after(app.close);
  const status = await fetch(`${app.baseUrl}/api/status`).then(r => r.json());
  const base = `/hls/${status.serverInstanceId}/${status.version}/`;
  assert.equal((await fetch(`${app.baseUrl}${base}master.m3u8?mediaURL=https://evil.example`)).status, 502);
  assert.equal((await fetch(`${app.baseUrl}${base}probe`)).status, 404);
});

test("expone un manifest instalable y CORS", async (t) => {
  const app = await fixture();
  t.after(app.close);

  const response = await fetch(`${app.baseUrl}/manifest.json`);
  const manifest = await response.json();

  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(
    Number(response.headers.get("content-length")),
    Buffer.byteLength(JSON.stringify(manifest)),
  );
  assert.equal(manifest.id, "community.unilink.local");
  assert.equal(manifest.version, "0.2.0");
  assert.deepEqual(manifest.resources, ["stream"]);
  assert.deepEqual(manifest.types, ["movie", "series"]);
  assert.equal(manifest.configurable, true);
});

test("cada arranque expone una identidad distinta", async (t) => {
  const first = await fixture();
  const second = await fixture();
  t.after(first.close);
  t.after(second.close);

  const firstStatus = await fetch(`${first.baseUrl}/api/status`).then(
    (response) => response.json(),
  );
  const secondStatus = await fetch(`${second.baseUrl}/api/status`).then(
    (response) => response.json(),
  );

  assert.equal(firstStatus.version, secondStatus.version);
  assert.notEqual(
    firstStatus.serverInstanceId,
    secondStatus.serverInstanceId,
  );
  assert.equal(firstStatus.watchUrl, "http://127.0.0.1:17891/watch");
});

test("configura el delay solo desde el host y sirve un reproductor autocontenido", async (t) => {
  const registry = new StreamRegistry({ idFactory: () => "candidate-1" });
  const candidate = registry.addCandidate({
    url: "https://example.com/movie.mp4",
  });
  registry.activate(candidate);
  registry.setSubtitles([
    {
      id: "es-1",
      language: "es",
      label: "Español",
      url: "https://example.com/es.srt",
    },
  ]);
  const app = await fixture({ registry });
  t.after(app.close);
  const watchHtml = await fetch(`${app.baseUrl}/watch`).then((response) =>
    response.text(),
  );
  assert.doesNotMatch(watchHtml, /data-subtitle-sync/);

  const settings = await fetch(`${app.baseUrl}/settings`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: await sessionForm(app, "subtitleLanguage=es&subtitleId=es-1&subtitleDelay=0.05"),
  });
  const settingsHtml = await settings.text();
  assert.equal(settings.status, 200);
  assert.match(settingsHtml, /data-subtitle-delay-stepper/);
  assert.match(settingsHtml, /data-subtitle-delay-change="-0.05"/);
  assert.match(settingsHtml, /data-subtitle-delay-change="0.05"/);
  assert.match(settingsHtml, /data-subtitle-delay-reset/);
  assert.match(settingsHtml, /name="subtitleDelay" type="hidden"/);
  assert.equal(
    (await app.configStore.load()).playbackSettings.subtitleDelay,
    0.05,
  );

  const playerScript = await fetch(`${app.baseUrl}/player.js`).then(
    (response) => response.text(),
  );
  assert.doesNotMatch(playerScript, /^import\s/m);
});

test("devuelve una explicación cuando Torrentio aún no está configurado", async (t) => {
  const app = await fixture();
  t.after(app.close);

  const response = await fetch(`${app.baseUrl}/stream/movie/tt1254207.json`);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(body.streams, []);
  assert.match(response.headers.get("x-unilink-warning"), /configura Torrentio/i);
});

test("consulta Torrentio y publica acciones de activación", async (t) => {
  let requestedUrl;
  const app = await fixture({
    fetchImpl: async (url) => {
      requestedUrl = String(url);
      return Response.json({
        streams: [
          {
            name: "Torrentio 1080p",
            infoHash: "abcdef0123456789abcdef0123456789abcdef01",
            fileIdx: 2,
          },
        ],
      });
    },
  });
  t.after(app.close);
  await app.configStore.save({
    torrentioManifestUrl:
      "https://torrentio.strem.fun/providers=yts/manifest.json",
  });

  const response = await fetch(`${app.baseUrl}/stream/movie/tt1254207.json`);
  const body = await response.json();

  assert.equal(
    requestedUrl,
    "https://torrentio.strem.fun/providers=yts/stream/movie/tt1254207.json",
  );
  assert.equal(
    body.streams[0].externalUrl,
    "http://127.0.0.1:17891/activate/candidate-1",
  );
});

test("si Torrentio falla mantiene el contrato JSON del addon", async (t) => {
  const app = await fixture({
    fetchImpl: async () => new Response("upstream error", { status: 503 }),
  });
  t.after(app.close);
  await app.configStore.save({
    torrentioManifestUrl: "https://torrentio.strem.fun/manifest.json",
  });

  const response = await fetch(`${app.baseUrl}/stream/movie/tt1254207.json`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { streams: [] });
  assert.match(response.headers.get("x-unilink-warning"), /HTTP 503/);
});

test("activa una fuente y la página fija contiene un reproductor", async (t) => {
  const app = await fixture();
  t.after(app.close);
  const id = app.registry.addCandidate({
    url: "https://example.com/movie.mp4",
    name: "Torrentio 720p",
    description: "Película de prueba\n👤 13 💾 866 MB ⚙️ YTS",
  });

  const activation = await fetch(`${app.baseUrl}/activate/${id}`);
  assert.equal(activation.status, 200);
  await preparedStatus(app);

  const watch = await fetch(`${app.baseUrl}/watch`);
  const html = await watch.text();
  assert.match(html, /<video/);
  assert.match(html, /data-hls-url="\/hls\/[a-f0-9-]+\/1\/master\.m3u8"/);
  assert.match(html, /data-player-control="audio"/);
  assert.match(html, /src="\/hls.js"/);
  assert.match(html, /<h1>Película de prueba<\/h1>/);
  assert.match(html, /class="stream-data">👤 13 💾 866 MB ⚙️ YTS/);
});

test("carga automáticamente subtítulos de Stremio para el torrent activo", async (t) => {
  let subtitleProxyUrl;
  const app = await fixture({
    fetchImpl: async (url) => {
      const requestedUrl = String(url);
      if (requestedUrl.includes("/subtitles/movie/")) {
        return Response.json({
          subtitles: [
            {
              id: "subtitle-es-1",
              lang: "spa",
              url: "https://subs.example/movie-es-1.srt",
            },
            {
              id: "subtitle-es-2",
              lang: "spa",
              url: "https://subs.example/movie-es-2.srt",
            },
            {
              id: "subtitle-en",
              lang: "eng",
              url: "https://subs.example/movie-en.srt",
            },
          ],
        });
      }
      if (requestedUrl.includes("/subtitles.vtt?")) {
        subtitleProxyUrl = requestedUrl;
        return new Response(
          "WEBVTT\n\n00:01.000 --> 00:02.000\nHola\n",
          { headers: { "content-type": "text/vtt; charset=utf-8" } },
        );
      }
      return Response.json({
        streams: [
          {
            name: "Torrentio 1080p",
            infoHash: "abcdef0123456789abcdef0123456789abcdef01",
            fileIdx: 2,
          },
        ],
      });
    },
  });
  t.after(app.close);
  await app.configStore.save({
    torrentioManifestUrl: "https://torrentio.strem.fun/manifest.json",
  });

  await fetch(`${app.baseUrl}/stream/movie/tt1254207.json`);
  const activation = await fetch(
    `${app.baseUrl}/activate/candidate-1`,
  );
  await preparedStatus(app);
  const activationHtml = await fetch(`${app.baseUrl}/session`).then(r => r.text());
  assert.match(activationHtml, /3 pistas automáticas disponibles/);
  assert.match(activationHtml, /name="subtitleLanguage"/);
  assert.match(activationHtml, /name="subtitleId"/);
  assert.match(activationHtml, /Fuente 1 · Español/);
  assert.match(activationHtml, /Fuente 2 · Español/);
  assert.match(activationHtml, /name="subtitleDelay"/);
  assert.match(activationHtml, /id="copyWatchUrl"/);
  assert.match(activationHtml, /data-subtitle-settings/);
  assert.match(activationHtml, /event\.preventDefault\(\)/);
  assert.match(activationHtml, /accept:\s*"application\/json"/);

  let submit;
  let settings;
  const submitButton = {};
  const settingsMessage = {};
  const form = {
    action: `${app.baseUrl}/settings`,
    querySelector: () => submitButton,
    addEventListener: (_event, callback) => { submit = callback; },
  };
  const sessionNodes = new Map();
  const sessionNode = selector => {
    if (!sessionNodes.has(selector)) sessionNodes.set(selector, {
      value: selector === "#subtitleLanguage" ? "es" : "0", textContent: "",
      options: [], selectedOptions: [], addEventListener() {}, querySelector: sessionNode,
    });
    return sessionNodes.get(selector);
  };
  runInNewContext(activationHtml.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: { querySelector: selector =>
      selector === "[data-subtitle-settings]" ? form :
        selector === "[data-subtitle-settings-status]" ? settingsMessage : sessionNode(selector) },
    window: { addEventListener() {} },
    AbortController, AbortSignal, setTimeout: () => 1, clearTimeout() {}, URLSearchParams,
    FormData: class {
      constructor() {
        const fields = new FormData();
        fields.set("subtitleLanguage", "es");
        fields.set("subtitleId", "subtitle-es-2");
        fields.set("subtitleDelay", "1.5");
        fields.set("version", String(app.registry.active.version));
        fields.set("serverInstanceId", activationHtml.match(/name="serverInstanceId" value="([^"]+)"/)[1]);
        return fields;
      }
    },
    fetch: async (url, options) => {
      const response = await fetch(new URL(url, app.baseUrl), options);
      if (options.method === "POST") settings = response.clone();
      return response;
    },
  });
  let prevented = false;
  await submit({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(submitButton.disabled, false);
  assert.equal(settings.status, 200);
  assert.match(settings.headers.get("content-type"), /application\/json/);
  const settingsStatus = await settings.json();
  assert.equal(settingsStatus.subtitleDelay, 1.5);
  assert.equal(settingsStatus.version, 1);
  assert.equal(
    settingsStatus.subtitleUrl,
    "/subtitle/1.vtt?version=1&delay=0",
  );

  const delayOnlySettings = await fetch(`${app.baseUrl}/settings`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: await sessionForm(app, "subtitleLanguage=es&subtitleId=subtitle-es-2&subtitleDelay=2.5"),
  });
  assert.equal(delayOnlySettings.status, 200);

  const status = await fetch(`${app.baseUrl}/api/status`).then(
    (response) => response.json(),
  );
  assert.equal(status.version, 1);
  assert.equal(status.subtitleDelay, 2.5);
  assert.equal(status.subtitleId, "subtitle-es-2");
  assert.deepEqual((await app.configStore.load()).playbackSettings, {
    subtitleLanguage: "es",
    subtitleId: "subtitle-es-2",
    subtitleSourceIndex: 1,
    subtitleDelay: 2.5,
  });
  assert.match(
    status.serverInstanceId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );

  const watch = await fetch(`${app.baseUrl}/watch`);
  const html = await watch.text();
  assert.doesNotMatch(html, /<track kind="subtitles"/);
  assert.match(
    html,
    /data-subtitle-url="\/subtitle\/1\.vtt\?version=1&amp;delay=0"/,
  );
  assert.doesNotMatch(html, /src="\/subtitle\/0\.vtt/);
  assert.match(html, /data-unilink-player/);
  assert.match(html, /data-player-part="seek-feedback"/);
  assert.match(
    html,
    new RegExp(
      `data-server-instance-id="${status.serverInstanceId}"`,
    ),
  );
  assert.match(html, /data-resume-key="movie:tt1254207"/);
  assert.match(html, /Subtítulos: Español · fuente 2/);
  assert.match(html, /src="\/player\.js"/);
  assert.doesNotMatch(html, /applySubtitleDelay/);

  const playerScript = await fetch(`${app.baseUrl}/player.js`);
  assert.match(playerScript.headers.get("content-type"), /text\/javascript/);
  assert.match(await playerScript.text(), /cueAtTime/);

  const subtitle = await fetch(`${app.baseUrl}/subtitle/1.vtt`);
  assert.equal(subtitle.status, 200);
  assert.equal(
    subtitleProxyUrl,
    "http://127.0.0.1:11470/subtitles.vtt?from=https%3A%2F%2Fsubs.example%2Fmovie-es-2.srt",
  );
  assert.match(
    await subtitle.text(),
    /00:00:03\.500 --> 00:00:04\.500/,
  );

  const restarted = await fixture({
    configStore: app.configStore,
    fetchImpl: async (url) => {
      const requestedUrl = String(url);
      if (requestedUrl.includes("/subtitles/movie/")) {
        return Response.json({
          subtitles: [
            {
              id: "subtitle-es-1",
              lang: "spa",
              url: "https://subs.example/movie-es-1.srt",
            },
            {
              id: "subtitle-es-2",
              lang: "spa",
              url: "https://subs.example/movie-es-2.srt",
            },
          ],
        });
      }
      return Response.json({
        streams: [
          {
            name: "Torrentio 720p",
            infoHash:
              "abcdef0123456789abcdef0123456789abcdef01",
          },
        ],
      });
    },
  });
  t.after(restarted.close);
  await fetch(`${restarted.baseUrl}/stream/movie/tt1254207.json`);
  const restartedActivation = await fetch(
    `${restarted.baseUrl}/activate/candidate-1`,
  );
  const restartedHtml = await restartedActivation.text();

  assert.match(restartedHtml, /value="2\.5"/);
  assert.match(
    restartedHtml,
    /value="subtitle-es-2"[\s\S]*?selected/,
  );
});

test("prepara, reordena y avanza una maratón de episodios", async (t) => {
  const streamRequests = [];
  const app = await fixture({
    fetchImpl: async (url) => {
      const requestedUrl = String(url);
      if (requestedUrl.includes("/meta/series/tt0944947.json")) {
        return Response.json({
          meta: {
            id: "tt0944947",
            name: "Serie de prueba",
            videos: [
              {
                id: "tt0944947:2:4",
                title: "Episodio cuatro",
                season: 2,
                episode: 4,
              },
              {
                id: "tt0944947:2:1",
                title: "Episodio actual",
                season: 2,
                episode: 1,
              },
              {
                id: "tt0944947:2:2",
                title: "Episodio dos",
                season: 2,
                episode: 2,
              },
              {
                id: "tt0944947:2:5",
                title: "Episodio cinco",
                season: 2,
                episode: 5,
              },
              {
                id: "tt0944947:2:3",
                title: "Episodio tres",
                season: 2,
                episode: 3,
              },
            ],
          },
        });
      }
      if (requestedUrl.includes("/subtitles/series/")) {
        return Response.json({ subtitles: [] });
      }
      if (requestedUrl.includes("/stream/series/")) {
        const videoId = decodeURIComponent(
          requestedUrl.match(/\/stream\/series\/(.+)\.json$/)[1],
        );
        streamRequests.push(videoId);
        return Response.json({
          streams: [
            {
              name: "Torrentio 1080p",
              description: "WEB-DL · H264 · AAC",
              url: `https://media.example/${videoId}.mp4`,
            },
            {
              name: "Torrentio 2160p",
              description: "WEB-DL · HEVC · HDR",
              url: `https://media.example/${videoId}-4k.mkv`,
            },
          ],
        });
      }
      if (requestedUrl.startsWith("https://media.example/")) {
        return new Response(requestedUrl, {
          headers: { "content-type": "video/mp4" },
        });
      }
      throw new Error(`Solicitud inesperada: ${requestedUrl}`);
    },
  });
  t.after(app.close);
  await app.configStore.save({
    torrentioManifestUrl: "https://torrentio.strem.fun/manifest.json",
    marathonSettings: {
      autoplay: true,
      countdownSeconds: 7,
      queueSize: 3,
    },
  });

  await fetch(
    `${app.baseUrl}/stream/series/${encodeURIComponent("tt0944947:2:1")}.json`,
  );
  const activation = await fetch(
    `${app.baseUrl}/activate/candidate-1`,
  );
  assert.equal(activation.status, 200);
  await preparedStatus(app);

  let status = await fetch(`${app.baseUrl}/api/status`).then(
    (response) => response.json(),
  );
  assert.equal(status.marathon.autoplay, true);
  assert.equal(status.marathon.countdownSeconds, 7);
  assert.deepEqual(
    status.marathon.items.map((item) => item.id),
    [
      "tt0944947:2:2",
      "tt0944947:2:3",
      "tt0944947:2:4",
    ],
  );
  assert.ok(status.marathon.items.every((item) => item.prepared));
  assert.deepEqual(streamRequests.sort(), [
    "tt0944947:2:1",
    "tt0944947:2:2",
    "tt0944947:2:3",
    "tt0944947:2:4",
  ]);

  const watch = await fetch(`${app.baseUrl}/watch`);
  const watchHtml = await watch.text();
  assert.match(watchHtml, /data-marathon/);
  assert.match(watchHtml, /data-marathon-list/);
  assert.match(watchHtml, /Episodio dos/);
  assert.match(watchHtml, /data-marathon-action="advance"/);
  assert.match(watchHtml, /data-marathon-action="toggle-autoplay"/);
  assert.match(watchHtml, /<h1>Episodio actual<\/h1>/);

  const move = await fetch(`${app.baseUrl}/api/marathon/move`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: await sessionForm(app, `id=${encodeURIComponent("tt0944947:2:4")}&direction=-1`),
  });
  assert.equal(move.status, 200);
  assert.deepEqual(
    (await move.json()).marathon.items.map((item) => item.id),
    [
      "tt0944947:2:2",
      "tt0944947:2:4",
      "tt0944947:2:3",
    ],
  );

  const remove = await fetch(`${app.baseUrl}/api/marathon/remove`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: await sessionForm(app, `id=${encodeURIComponent("tt0944947:2:2")}`),
  });
  assert.equal(remove.status, 200);
  assert.deepEqual(
    (await remove.json()).marathon.items.map((item) => item.id),
    [
      "tt0944947:2:4",
      "tt0944947:2:3",
      "tt0944947:2:5",
    ],
  );
  assert.ok(streamRequests.includes("tt0944947:2:5"));

  const settings = await fetch(
    `${app.baseUrl}/api/marathon/settings`,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: await sessionForm(app, "autoplay=false&countdownSeconds=6&queueSize=3"),
    },
  );
  assert.equal(settings.status, 200);
  assert.equal((await settings.json()).marathon.autoplay, false);
  assert.deepEqual(
    (await app.configStore.load()).marathonSettings,
    {
      autoplay: false,
      countdownSeconds: 6,
      queueSize: 3,
    },
  );

  const advance = await fetch(
    `${app.baseUrl}/api/marathon/advance`,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: await sessionForm(app, `id=${encodeURIComponent("tt0944947:2:4")}`),
    },
  );
  assert.equal(advance.status, 200);
  status = await advance.json();
  assert.equal(status.active, true);
  assert.equal(status.contentId, "tt0944947:2:4");
  assert.equal(status.name, "Episodio cuatro");
  assert.deepEqual(
    status.marathon.items.map((item) => item.id),
    ["tt0944947:2:3", "tt0944947:2:5"],
  );

  const advancedWatch = await fetch(`${app.baseUrl}/watch`);
  assert.match(await advancedWatch.text(), /<h1>Episodio cuatro<\/h1>/);

  const media = await fetch(`${app.baseUrl}/media`);
  assert.match(await media.text(), /tt0944947:2:4\.mp4/);

  const staleAdvance = await fetch(
    `${app.baseUrl}/api/marathon/advance`,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: await sessionForm(app, `id=${encodeURIComponent("tt0944947:2:4")}`),
    },
  );
  assert.equal(staleAdvance.status, 409);
  assert.match((await staleAdvance.json()).error, /cola ha cambiado/i);
});

test("degrada la maratón sin interrumpir el episodio activo", async (t) => {
  const app = await fixture({
    fetchImpl: async (url) => {
      const requestedUrl = String(url);
      if (requestedUrl.includes("/subtitles/series/")) {
        return Response.json({ subtitles: [] });
      }
      if (requestedUrl.includes("/meta/series/")) {
        return new Response("metadata unavailable", { status: 503 });
      }
      throw new Error(`Solicitud inesperada: ${requestedUrl}`);
    },
  });
  t.after(app.close);
  const id = app.registry.addCandidate({
    url: "https://media.example/current.mp4",
    unilinkContent: {
      type: "series",
      id: "tt0944947:2:1",
    },
  });
  await app.configStore.save({
    torrentioManifestUrl: "https://torrentio.strem.fun/manifest.json",
  });

  const activation = await fetch(`${app.baseUrl}/activate/${id}`);
  assert.equal(activation.status, 200);
  await preparedStatus(app);

  const status = await fetch(`${app.baseUrl}/api/status`).then(
    (response) => response.json(),
  );
  assert.equal(status.active, true);
  assert.deepEqual(status.marathon.items, []);
  assert.match(status.marathon.warning, /Metadatos HTTP 503/);

  const advance = await fetch(
    `${app.baseUrl}/api/marathon/advance`,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
      },
      body: await sessionForm(app, "id=tt0944947%3A2%3A2"),
    },
  );
  assert.equal(advance.status, 409);
  assert.match((await advance.json()).error, /fuente preparada/);
});

test("el proxy conserva Range y las cabeceras de respuesta", async (t) => {
  let upstreamRange;
  const app = await fixture({
    fetchImpl: async (_url, init) => {
      upstreamRange = new Headers(init.headers).get("range");
      return new Response("56789", {
        status: 206,
        headers: {
          "accept-ranges": "bytes",
          "content-length": "5",
          "content-range": "bytes 5-9/10",
          "content-type": "video/mp4",
        },
      });
    },
  });
  t.after(app.close);
  const id = app.registry.addCandidate({
    url: "https://example.com/movie.mp4",
    behaviorHints: {
      proxyHeaders: {
        response: { "content-type": "video/webm" },
      },
    },
  });
  app.registry.activate(id);

  const response = await fetch(`${app.baseUrl}/media`, {
    headers: { range: "bytes=5-9" },
  });

  assert.equal(upstreamRange, "bytes=5-9");
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 5-9/10");
  assert.equal(response.headers.get("content-type"), "video/webm");
  assert.equal(await response.text(), "56789");
});

test("la URL fija informa cuando no existe una reproducción activa", async (t) => {
  const app = await fixture();
  t.after(app.close);

  const response = await fetch(`${app.baseUrl}/watch`);
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /Esperando una película/);
});

test("session mutations reject foreign origins and stale forms without changing state", async t => {
  const app = await fixture(); t.after(app.close);
  const id = app.registry.addCandidate({ url: "https://example.com/a.mp4" });
  app.registry.activate(id);
  app.registry.setMarathon({ items: [{ id: "episode", title: "Episode" }] });
  const status = await fetch(`${app.baseUrl}/api/status`).then(r => r.json());
  for (const path of ["/settings", "/api/marathon/settings", "/api/marathon/move", "/api/marathon/remove", "/api/marathon/advance", "/api/marathon/undo"]) {
    const body = new URLSearchParams({ serverInstanceId: status.serverInstanceId, version: status.version, id: "episode" });
    assert.equal((await fetch(`${app.baseUrl}${path}`, { method: "POST", body, headers: { origin: "https://evil.example" } })).status, 403);
    body.set("version", "999");
    assert.equal((await fetch(`${app.baseUrl}${path}`, { method: "POST", body })).status, 409);
  }
  assert.equal(app.registry.marathon.items.length, 1);
});

test("activation acknowledges before optional preparation and stale jobs cannot overwrite a newer source", async t => {
  let release;
  const deferred = new Promise(resolve => { release = resolve; });
  const app = await fixture({ fetchImpl: async () => { await deferred; return Response.json({ subtitles: [{ id: "old", lang: "eng", url: "https://example.com/old.srt" }], meta: { videos: [] } }); } });
  t.after(app.close); t.after(() => release());
  await app.configStore.save({ torrentioManifestUrl: "https://torrentio.strem.fun/manifest.json" });
  const first = app.registry.addCandidate({ url: "https://example.com/a.mp4", unilinkContent: { type: "series", id: "tt123:1:1" } });
  const response = await fetch(`${app.baseUrl}/activate/${first}`, { redirect: "manual", signal: AbortSignal.timeout(1000) });
  assert.equal(response.status, 303); assert.equal(response.headers.get("location"), "/session");
  assert.equal((await fetch(`${app.baseUrl}/api/status`).then(r => r.json())).preparing, true);
  const second = app.registry.addCandidate({ url: "https://example.com/b.mp4" });
  await fetch(`${app.baseUrl}/activate/${second}`);
  const active = app.registry.active;
  app.registry.setMarathon({ items: [{ id: "keep" }] });
  await fetch(`${app.baseUrl}/activate/expired`);
  assert.equal(app.registry.marathon.items[0].id, "keep");
  release(); await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(app.registry.active, active); assert.deepEqual(active.subtitles, []);
  assert.equal(app.registry.marathon.items[0].id, "keep");
});

test("advance rechecks the source after configuration loads", async t => {
  let unblock;
  let loading;
  const entered = new Promise(resolve => { loading = resolve; });
  const configStore = { load: async () => { loading(); return new Promise(resolve => { unblock = () => resolve({}); }); } };
  const app = await fixture({ configStore }); t.after(app.close);
  const id = app.registry.addCandidate({ url: "https://example.com/a.mp4" });
  const next = app.registry.addCandidate({ url: "https://example.com/b.mp4" });
  app.registry.activate(id);
  app.registry.setMarathon({ items: [{ id: "next", candidateIds: [next] }] });
  const body = await sessionForm(app, { id: "next" });
  const advancing = fetch(`${app.baseUrl}/api/marathon/advance`, { method: "POST", body });
  await entered;
  const selected = app.registry.activate(next);
  app.registry.setMarathon({ items: [{ id: "keep" }] });
  unblock();
  assert.equal((await advancing).status, 409);
  assert.equal(app.registry.active, selected);
  assert.equal(app.registry.marathon.items[0].id, "keep");
});

test("concurrent queue refills reserve pending episodes once and undo preserves them", async t => {
  let unblock;
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  const app = await fixture({ fetchImpl: async () => {
    started(); await new Promise(resolve => { unblock = resolve; });
    return Response.json({ streams: [{ url: "https://example.com/next.mp4" }] });
  } }); t.after(app.close);
  await app.configStore.save({ torrentioManifestUrl: "https://torrentio.strem.fun/manifest.json" });
  app.registry.activate(app.registry.addCandidate({ url: "https://example.com/current.mp4" }));
  app.registry.setMarathonSettings({ queueSize: 3 });
  app.registry.setMarathon({ items: [{ id: "a", title: "A" }, { id: "b", title: "B" }, { id: "c", title: "C" }], pending: [{ id: "tt123:1:4", title: "D" }] });
  const firstBody = await sessionForm(app, { id: "a" });
  const secondBody = await sessionForm(app, { id: "b" });
  const first = fetch(`${app.baseUrl}/api/marathon/remove`, { method: "POST", body: firstBody });
  await entered;
  const second = fetch(`${app.baseUrl}/api/marathon/remove`, { method: "POST", body: secondBody });
  // The second removal enters the same in-flight refill before it completes.
  for (let i = 0; i < 100 && app.registry.marathon.items.some(item => item.id === "b"); i++) await new Promise(resolve => setTimeout(resolve, 5));
  unblock();
  assert.equal((await first).status, 200); assert.equal((await second).status, 200);
  assert.deepEqual(app.registry.marathon.items.map(item => item.id), ["c", "tt123:1:4"]);
  const undo = await fetch(`${app.baseUrl}/api/marathon/undo`, { method: "POST", body: await sessionForm(app, {}) });
  assert.equal(undo.status, 200);
  assert.deepEqual(app.registry.marathon.items.map(item => item.id), ["b", "c", "tt123:1:4"]);
});

function requestStatus(baseUrl, path, headers = {}) {
  return new Promise((resolve, reject) => {
    httpRequest(`${baseUrl}/`, { path, headers }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject).end();
  });
}

test("a malformed request path is rejected without taking the server down", async t => {
  const app = await fixture(); t.after(app.close);
  assert.equal(await requestStatus(app.baseUrl, "//"), 400);
  assert.equal((await fetch(`${app.baseUrl}/watch`)).status, 200, "the server keeps answering");
});

test("activation refuses background requests from another website", async t => {
  const app = await fixture(); t.after(app.close);
  for (const site of ["cross-site", "same-site"]) {
    const id = app.registry.addCandidate({ url: "https://example.com/a.mp4" });
    assert.equal(await requestStatus(app.baseUrl, `/activate/${id}`, { "sec-fetch-site": site }), 403, site);
    assert.equal(app.registry.active, null, site);
  }
  const framed = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" };
  const framedId = app.registry.addCandidate({ url: "https://example.com/a.mp4" });
  assert.equal(await requestStatus(app.baseUrl, `/activate/${framedId}`, framed), 403, "iframe");
  // Stremio Web opens the stream link as a top-level navigation from its own origin.
  const stremioWeb = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  for (const headers of [stremioWeb, { "sec-fetch-site": "none" }, { "sec-fetch-site": "same-origin" }, {}]) {
    const id = app.registry.addCandidate({ url: "https://example.com/a.mp4" });
    assert.equal(await requestStatus(app.baseUrl, `/activate/${id}`, headers), 303, JSON.stringify(headers));
  }
});

test("only the add-on protocol is readable from other origins", async t => {
  const app = await fixture({ fetchImpl: async () => new Response("#EXTM3U\n") }); t.after(app.close);
  app.registry.activate(app.registry.addCandidate({ url: "https://example.com/a.mp4" }));
  const status = await fetch(`${app.baseUrl}/api/status`).then(r => r.json());
  for (const path of ["/manifest.json", "/stream/movie/tt1254207.json"]) {
    assert.equal((await fetch(`${app.baseUrl}${path}`)).headers.get("access-control-allow-origin"), "*", path);
    const preflight = await fetch(`${app.baseUrl}${path}`, { method: "OPTIONS" });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*", `OPTIONS ${path}`);
  }
  for (const path of ["/api/status", "/media", "/player.js", "/subtitle/0.vtt", "/watch",
    `/hls/${status.serverInstanceId}/${status.version}/master.m3u8`]) {
    const response = await fetch(`${app.baseUrl}${path}`);
    await response.body?.cancel();
    assert.equal(response.headers.get("access-control-allow-origin"), null, path);
  }
  const preflight = await fetch(`${app.baseUrl}/api/status`, { method: "OPTIONS" });
  assert.equal(preflight.headers.get("access-control-allow-origin"), null);
});

test("administration requires the admin key cookie, not just a loopback connection", async t => {
  const app = await fixture(); t.after(app.close);
  app.registry.activate(app.registry.addCandidate({ url: "https://example.com/a.mp4" }));
  const denied = await fetch(`${app.baseUrl}/configure`);
  assert.equal(denied.status, 403);
  assert.match(await denied.text(), /bandeja/);
  assert.equal((await fetch(`${app.baseUrl}/configure`, { method: "POST",
    body: new URLSearchParams({ torrentioManifestUrl: "https://torrentio.strem.fun/manifest.json" }) })).status, 403);
  assert.equal((await fetch(`${app.baseUrl}/configure?key=wrong`, { redirect: "manual" })).status, 403);
  assert.equal((await fetch(`${app.baseUrl}/configure`, { headers: { cookie: "unilink_admin=forged" } })).status, 403);

  const exchange = await fetch(`${app.baseUrl}/session?saved=1&key=${encodeURIComponent(app.server.adminKey)}`,
    { redirect: "manual" });
  assert.equal(exchange.status, 303);
  assert.equal(exchange.headers.get("location"), "/session?saved=1");
  const setCookie = exchange.headers.get("set-cookie");
  assert.match(setCookie, /^unilink_admin=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=31536000$/);
  assert.doesNotMatch(setCookie, new RegExp(app.server.adminKey));

  const plainSession = await fetch(`${app.baseUrl}/session`).then(r => r.text());
  assert.match(plainSession, /data-subtitle-settings/, "Stremio's activation landing keeps working");
  assert.doesNotMatch(plainSession, /data-room-admin/);
  const adminSession = await app.adminFetch("/session").then(r => r.text());
  const token = adminSession.match(/data-room-admin data-token="([^"]+)"/)[1];
  assert.equal((await fetch(`${app.baseUrl}/api/room`, { headers: { "x-unilink-token": token } })).status, 403);
  assert.equal((await app.adminFetch("/api/room", { headers: { "x-unilink-token": token } })).status, 200);
  assert.equal((await app.adminFetch("/configure")).status, 200);
});

test("shutdown does not wait forever for an open media stream", async t => {
  const app = await fixture({ fetchImpl: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("chunk")); },
  }), { status: 200, headers: { "content-type": "video/mp4" } }) });
  app.registry.activate(app.registry.addCandidate({ url: "https://example.com/a.mp4" }));
  const media = await fetch(`${app.baseUrl}/media`);
  const reader = media.body.getReader();
  await reader.read();
  let timer;
  const result = await Promise.race([
    app.close().then(() => "closed"),
    new Promise(resolve => { timer = setTimeout(() => resolve("hung"), 5_000); }),
  ]);
  clearTimeout(timer);
  await reader.read().catch(() => {});
  assert.equal(result, "closed");
});
