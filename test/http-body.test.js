import assert from "node:assert/strict";
import test from "node:test";

import { readBody, readFormBody, readJsonBody } from "../src/http-body.js";

async function* chunks(...parts) {
  for (const part of parts) yield part;
}

test("multi-byte characters split across chunks are decoded intact", async () => {
  const bytes = Buffer.from(JSON.stringify({ title: "Película ñ €" }));
  const split = bytes.indexOf(Buffer.from("í")) + 1;
  assert.deepEqual(await readJsonBody(chunks(bytes.subarray(0, split), bytes.subarray(split)), 1024),
    { body: { title: "Película ñ €" } });
  const form = Buffer.from("name=%C3%B1&raw=ñ");
  const { form: params } = await readFormBody(chunks(form.subarray(0, form.length - 1), form.subarray(form.length - 1)), 64);
  assert.deepEqual([params.get("name"), params.get("raw")], ["ñ", "ñ"]);
});

test("bodies over the byte limit and invalid JSON are reported distinctly", async () => {
  assert.deepEqual(await readBody(chunks(Buffer.from("12345")), 5), { text: "12345" });
  assert.deepEqual(await readBody(chunks(Buffer.from("123"), Buffer.from("456")), 5), { error: 413 });
  assert.deepEqual(await readBody(chunks(Buffer.from("ññø")), 5), { error: 413 }, "the limit counts bytes");
  assert.deepEqual(await readJsonBody(chunks(Buffer.from("{")), 5), { error: 400 });
  assert.deepEqual(await readFormBody(chunks(Buffer.from("a=123456")), 5), { error: 413 });
});
