import assert from "node:assert/strict";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { ConfigStore } from "../src/config.js";
import { PLAYER_BUNDLE_FILES, PLAYER_SCRIPT, buildPlayerBundle } from "../src/player-assets.js";
import * as player from "../src/player.js";
import { RoomManager } from "../src/room.js";
import { createUnilinkServer } from "../src/server.js";
import { StreamRegistry } from "../src/streams.js";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "unilink-player-bundle-"));
  const registry = new StreamRegistry({ idFactory: () => "candidate-1" });
  const server = createUnilinkServer({
    configStore: new ConfigStore(join(directory, "config.json")),
    registry,
    activationBaseUrl: "http://127.0.0.1:17891",
    fetchImpl: async () => new Response("{}", { status: 200 }),
    rooms: new RoomManager(),
    roomPort: 0,
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  registry.addCandidate({ name: "Unilink", title: "Película de prueba", infoHash: "a".repeat(40), fileIdx: 0, subtitles: [] });
  registry.activate("candidate-1");
  return { server, baseUrl, directory, close: () => server.shutdown() };
}

async function guestRoom(app) {
  const adminCookie = (await fetch(`${app.baseUrl}/session?key=${encodeURIComponent(app.server.adminKey)}`,
    { redirect: "manual" })).headers.get("set-cookie").split(";")[0];
  const sessionHtml = await fetch(`${app.baseUrl}/session`, { headers: { cookie: adminCookie } }).then(r => r.text());
  const token = sessionHtml.match(/data-room-admin data-token="([^"]+)"/)[1];
  const created = await fetch(`${app.baseUrl}/api/room`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-unilink-token": token, cookie: adminCookie },
    body: JSON.stringify({ action: "create", publicUrl: "https://sala.example.test" }),
  }).then(r => r.json());
  const roomUrl = `http://127.0.0.1:${app.server.roomListener.address().port}`;
  const invitation = created.invitationUrl.slice("https://sala.example.test/sala/".length);
  const accepted = await fetch(`${roomUrl}/sala/${invitation}`,
    { method: "POST", redirect: "manual", headers: { origin: roomUrl } });
  assert.equal(accepted.status, 303);
  return { roomUrl, cookie: accepted.headers.get("set-cookie").split(";")[0] };
}

test("the served /player.js is one self-contained ES module with the same exports as src/player.js", async t => {
  const app = await fixture();
  t.after(app.close);
  const response = await fetch(`${app.baseUrl}/player.js`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/javascript; charset=utf-8");
  const served = await response.text();
  assert.equal(served, (await PLAYER_SCRIPT).toString());
  assert.doesNotMatch(served, /^\s*import[\s{*"']/m);
  assert.doesNotMatch(served, /\bfrom\s*["']\.\.?\//);
  const file = join(app.directory, "player-bundle.mjs");
  await writeFile(file, served);
  const bundle = await import(pathToFileURL(file).href);
  assert.deepEqual(Object.keys(bundle).sort(), Object.keys(player).sort());
  assert.deepEqual(bundle.parseWebVtt("WEBVTT\n\n00:01.000 --> 00:02.000\nHola\n"), [{ start: 1, end: 2, text: "Hola" }]);
});

test("player source modules are not served separately by either listener", async t => {
  const app = await fixture();
  t.after(app.close);
  for (const path of ["/player/room-sync.js", "/player/audio.js", "/player/unknown.js"]) {
    const response = await fetch(`${app.baseUrl}${path}`);
    assert.equal(response.status, 404, path);
    await response.body?.cancel();
  }
  const { roomUrl, cookie } = await guestRoom(app);
  for (const headers of [{}, { cookie }]) {
    const response = await fetch(`${roomUrl}/player/room-sync.js`, { headers });
    assert.equal(response.status, 404, JSON.stringify(headers));
    await response.body?.cancel();
  }
  const guestPlayer = await fetch(`${roomUrl}/player.js`, { headers: { cookie } });
  assert.equal(guestPlayer.status, 200);
  assert.equal(await guestPlayer.text(), (await PLAYER_SCRIPT).toString());
  assert.equal((await fetch(`${roomUrl}/player.js`)).status, 401);
});

test("every module in src/player/ is part of the bundle", async () => {
  const onDisk = (await readdir(new URL("../src/player/", import.meta.url))).filter(name => name.endsWith(".js"));
  for (const name of onDisk) assert.ok(PLAYER_BUNDLE_FILES.includes(`player/${name}`), `${name} is not bundled`);
  assert.equal(PLAYER_BUNDLE_FILES.at(-1), "player.js");
});

test("the bundle builder strips relative imports and export lists and rejects unsafe input", () => {
  const bundle = buildPlayerBundle([
    { name: "a.js", text: "function helper() { return 1; }\r\nexport function a() { return helper(); }\r\nexport { helper };\r\n" },
    { name: "main.js", text: 'import { a, helper } from "./a.js";\nexport { a };\nexport { helper } from "./a.js";\nexport const b = a();\n' },
  ]);
  assert.doesNotMatch(bundle, /import|export \{|from "/);
  assert.match(bundle, /export function a\(\)/);
  assert.match(bundle, /export const b = a\(\);/);
  assert.throws(() => buildPlayerBundle([
    { name: "a.js", text: "export function same() {}\n" },
    { name: "b.js", text: "const same = 1;\n" },
  ]), /"same" is declared in a\.js and b\.js/);
  assert.throws(() => buildPlayerBundle([{ name: "a.js", text: 'import Hls from "hls.js";\n' }]), /unsupported import/);
  assert.throws(() => buildPlayerBundle([{ name: "a.js", text: 'import {\n  x } from "./x.js";\n' }]), /unsupported import/);
  assert.throws(() => buildPlayerBundle([{ name: "a.js", text: 'export {\n  x } from "./x.js";\n' }]), /export list/);
  assert.throws(() => buildPlayerBundle([{ name: "a.js", text: "export {\n  x,\n};\n" }]), /export list/);
  assert.throws(() => buildPlayerBundle([{ name: "a.js", text: 'const x = 1; export { x } from "./x.js"; // trailing\n' }]),
    /relative specifier/);
});
