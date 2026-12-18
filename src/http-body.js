/**
 * Reads a request body up to `limit` bytes and decodes it once as UTF-8, so multi-byte
 * characters split across chunks stay intact. Over-limit bodies resolve to `{ error: 413 }`.
 */
export async function readBody(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) return { error: 413 };
    chunks.push(buffer);
  }
  return { text: Buffer.concat(chunks, size).toString("utf8") };
}

/** Resolves to `{ body }`, or `{ error: 413 }` when too large and `{ error: 400 }` when not JSON. */
export async function readJsonBody(request, limit) {
  const { text, error } = await readBody(request, limit);
  if (error) return { error };
  try { return { body: JSON.parse(text) }; } catch { return { error: 400 }; }
}

/** Resolves to `{ form }` as URLSearchParams, or `{ error: 413 }` when too large. */
export async function readFormBody(request, limit) {
  const { text, error } = await readBody(request, limit);
  return error ? { error } : { form: new URLSearchParams(text) };
}
