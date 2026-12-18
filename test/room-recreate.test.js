import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ConfigStore } from "../src/config.js";
import { createUnilinkServer } from "../src/server.js";
import { StreamRegistry } from "../src/streams.js";

const PUBLIC_URL = "https://sala.example.test";

test("creating a room while one is open keeps the remote listener serving the new invitation", async t => {
  const directory = await mkdtemp(join(tmpdir(), "unilink-room-recreate-"));
  const registry = new StreamRegistry({ idFactory: () => "candidate-1" });
  const server = createUnilinkServer({
    configStore: new ConfigStore(join(directory, "config.json")),
    registry,
    activationBaseUrl: "http://127.0.0.1:17891",
    fetchImpl: async () => new Response("{}"),
    roomPort: 0,
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.shutdown());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  registry.addCandidate({ name: "Unilink", title: "Película de prueba", infoHash: "a".repeat(40), fileIdx: 0 });
  registry.activate("candidate-1");

  const cookie = (await fetch(`${baseUrl}/session?key=${encodeURIComponent(server.adminKey)}`, { redirect: "manual" }))
    .headers.get("set-cookie").split(";")[0];
  const html = await fetch(`${baseUrl}/session`, { headers: { cookie } }).then(response => response.text());
  const token = html.match(/data-room-admin data-token="([^"]+)"/)[1];
  const create = async () => {
    const response = await fetch(`${baseUrl}/api/room`, { method: "POST",
      headers: { "content-type": "application/json", "x-unilink-token": token, cookie },
      body: JSON.stringify({ action: "create", publicUrl: PUBLIC_URL }) });
    assert.equal(response.status, 200);
    return response.json();
  };

  const first = await create();
  const second = await create();
  assert.notEqual(second.invitationUrl, first.invitationUrl);
  assert.equal(second.open, true);
  assert.equal(second.listening, true);
  assert.equal(server.roomListener.listening, true);

  const roomUrl = `http://127.0.0.1:${server.roomListener.address().port}`;
  const redeem = url => fetch(`${roomUrl}/sala/${url.slice(`${PUBLIC_URL}/sala/`.length)}`,
    { method: "POST", redirect: "manual", headers: { origin: roomUrl } });
  assert.equal((await redeem(first.invitationUrl)).status, 410, "the replaced room's invitation is dead");
  const redeemed = await redeem(second.invitationUrl);
  assert.equal(redeemed.status, 303);
  assert.equal(redeemed.headers.get("location"), "/sala");
  assert.match(redeemed.headers.get("set-cookie"), /HttpOnly/);
});
