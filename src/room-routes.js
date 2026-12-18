// Room endpoints shared by the LAN host mount (/api/room/…) and the remote guest listener (/room/…).
import { readJsonBody } from "./http-body.js";

const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const HEARTBEAT_MS = 15_000;
// Each role may keep a few tabs open. A reconnecting client replaces its own stale stream; past the cap a
// new client is refused, its EventSource stops and the player falls back to polling.
export const MAX_STREAMS_PER_ROLE = 4;
const openStreams = new WeakMap();
// Some proxies hold small streamed responses until a buffer fills; a comment pad flushes them.
const SSE_PADDING = `:${" ".repeat(2048)}\n\n`;

function json(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  response.end(text);
}

export const readJson = (request, limit = 1024) => readJsonBody(request, limit);

function sendEvent(response, name, data) {
  response.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

function openEvents({ request, response, url, role, rooms }) {
  const clientId = url.searchParams.get("client") ?? "";
  if (!CLIENT_ID.test(clientId)) { json(response, 400, { error: "Cliente no válido." }); return; }
  const state = rooms.snapshot();
  if (!state.open) { json(response, 410, { error: "La sala se ha cerrado.", state: "closed" }); return; }
  let streams = openStreams.get(rooms);
  if (!streams) openStreams.set(rooms, streams = {});
  const active = streams[role] ??= new Set();
  for (const stream of [...active]) if (stream.clientId === clientId) stream.finish();
  if (active.size >= MAX_STREAMS_PER_ROLE) {
    json(response, 429, { error: "Demasiadas conexiones abiertas a la sala." });
    return;
  }
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store, no-transform",
    "x-accel-buffering": "no",
    connection: "keep-alive",
  });
  response.write(`retry: 2000\n${SSE_PADDING}`);
  const roomId = state.roomId;
  const release = rooms.connect(role, clientId);
  sendEvent(response, "state", rooms.snapshot());
  let ended = false;
  const finish = (name, data) => {
    if (ended) return;
    ended = true;
    if (name) sendEvent(response, name, data);
    cleanup();
    response.end();
  };
  const unsubscribe = rooms.subscribe(event => {
    if (event.roomId !== roomId) return;
    if (event.type === "state") sendEvent(response, "state", event.state);
    else if (event.type === "closed") finish("closed", { reason: event.reason });
    else if (event.type === "guest-expelled" && role === "guest") finish("expelled", { reason: event.reason });
  });
  const heartbeat = setInterval(() => response.write(": ping\n\n"), HEARTBEAT_MS);
  heartbeat.unref?.();
  const stream = { clientId, finish: () => finish() };
  active.add(stream);
  function cleanup() {
    active.delete(stream);
    clearInterval(heartbeat);
    unsubscribe();
    release();
  }
  request.once("close", () => { if (!ended) { ended = true; cleanup(); } });
}

/**
 * Handles `path` (already stripped of its mount prefix). Returns false for unknown paths.
 * The caller is responsible for authenticating the role before calling.
 */
export async function handleRoomRequest({ request, response, path, url, role, rooms, registry }) {
  rooms.syncVersion(registry.active?.version);
  if (path === "events" && request.method === "GET") {
    openEvents({ request, response, url, role, rooms });
    return true;
  }
  if (path === "state" && request.method === "GET") {
    // Polling replaces the event stream on tunnels that buffer it, so a poll also proves presence.
    const clientId = url.searchParams.get("client");
    if (clientId && CLIENT_ID.test(clientId)) rooms.touch(role, clientId);
    json(response, 200, rooms.snapshot());
    return true;
  }
  if (path === "clock" && request.method === "GET") {
    json(response, 200, { serverTime: rooms.now() });
    return true;
  }
  if (path === "report" || path === "command") {
    if (request.method !== "POST") { json(response, 405, { error: "Método no permitido." }); return true; }
    if (path === "command" && role !== "host") {
      json(response, 403, { error: "Solo el anfitrión controla la reproducción." });
      return true;
    }
    const { body, error } = await readJson(request);
    if (error) { json(response, error, { error: "Solicitud no válida." }); return true; }
    const result = path === "report" ? rooms.report(role, body) : rooms.command(body);
    const { status, ...rest } = result;
    json(response, status, rest);
    return true;
  }
  return false;
}
