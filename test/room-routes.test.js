import assert from "node:assert/strict";
import test from "node:test";

import { readJson } from "../src/room-routes.js";

async function* chunks(...parts) {
  for (const part of parts) yield part;
}

test("request bodies decode multi-byte characters split across chunks", async () => {
  const bytes = Buffer.from(JSON.stringify({ name: "Película ñ €" }));
  const split = bytes.indexOf(Buffer.from("€")) + 1;
  assert.deepEqual(await readJson(chunks(bytes.subarray(0, split), bytes.subarray(split))), { body: { name: "Película ñ €" } });
  assert.deepEqual(await readJson(chunks(Buffer.alloc(600, 32), Buffer.alloc(600, 32))), { error: 413 });
  assert.deepEqual(await readJson(chunks(Buffer.from("{"))), { error: 400 });
});
