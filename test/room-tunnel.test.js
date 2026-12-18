import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { startRoomTunnel } from "../src/room-tunnel.js";

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(),
    pid: 123, exitCode: null, signalCode: null,
    kill() { this.killed = true; },
  });
}

test("only a registered quick tunnel pointing to the guest listener becomes ready", async () => {
  const child = fakeChild();
  let disconnected = false;
  let target;
  const tunnel = startRoomTunnel(17999, () => { disconnected = true; }, {
    launch(_, args) {
      assert.equal(args.at(-1), "http://127.0.0.1:17999");
      return child;
    },
    async probe(url) {
      target = url;
      return new Response(null, { status: 401, headers: { "x-unilink-room": "1" } });
    },
  });
  child.stderr.write("https://fake.trycloudflare.com.invalid |\n");
  child.stderr.write("| https://sample.trycloud");
  child.stderr.write("flare.com |\n");
  await Promise.resolve();
  assert.equal(target, undefined);
  child.stdout.write("INF Registered tunnel connection connIndex=0\n");
  assert.equal(await tunnel.ready, "https://sample.trycloudflare.com");
  assert.equal(target, "http://127.0.0.1:17999/room/status");
  child.exitCode = 1;
  child.emit("exit", 1);
  assert.equal(disconnected, true);
});

test("missing cloudflared and startup timeout are recoverable", async () => {
  const child = fakeChild();
  const tunnel = startRoomTunnel(17999, assert.fail, { launch: () => child });
  child.emit("error", Object.assign(new Error(), { code: "ENOENT" }));
  await assert.rejects(tunnel.ready, /No se encontró cloudflared/);
  const stalled = fakeChild();
  await assert.rejects(startRoomTunnel(17999, assert.fail, { launch: () => stalled, timeout: 10 }).ready, /tiempo/);
  assert.equal(stalled.killed, true);
});
