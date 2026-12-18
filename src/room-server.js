import { createServer } from "node:http";

import { HLS_RESOURCE } from "./hls.js";
import { joinPage as defaultJoinPage } from "./pages.js";
import { handleRoomRequest } from "./room-routes.js";

export const ROOM_COOKIE = "unilink_room";
export const DEFAULT_ROOM_PORT = 17892;
const INVITATION = /^[A-Za-z0-9_-]{20,100}$/;

// Inline scripts and styles are part of the existing pages; everything else stays same-origin.
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

function applyRoomHeaders(response) {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
}

function sendJson(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text) });
  response.end(text);
}

export function readCookie(request, name) {
  for (const part of String(request.headers.cookie ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return "";
}

function sessionCookie(value, maxAgeSeconds) {
  return `${ROOM_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

/** POSTs from the guest page must come from the same public origin the browser sees. */
function sameOriginPost(request) {
  const origin = request.headers.origin;
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  if (!origin) return false;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

/**
 * Request handler for the listener exposed to the Internet. It never looks at
 * the client IP (tunnels connect from loopback): only the room cookie counts.
 */
export function createRoomRequestHandler({ rooms, registry, serverInstanceId, mainMediaUrl,
  proxyHls, proxySubtitle, playerScript, hlsScript, guestPage, guestStatus, errorPage, stremioServerUrl, fetchImpl,
  joinPage = defaultJoinPage }) {
  const sendPage = (response, status, html) => {
    response.writeHead(status, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  };
  const notFound = response => sendPage(response, 404, errorPage(404, "Ruta no encontrada."));
  const ended = response => sendPage(response, 410,
    errorPage(410, "Esta invitación ya no es válida. Pide a quien te invitó un enlace nuevo."));

  return async function handleRemote(request, response) {
    applyRoomHeaders(response);
    try {
      const url = new URL(request.url, "http://unilink.room");
      const pathname = url.pathname;
      if (!["GET", "HEAD", "POST"].includes(request.method)) { sendJson(response, 405, { error: "Método no permitido." }); return; }

      const redeemMatch = pathname.match(/^\/sala\/([^/]+)$/);
      if (redeemMatch && ["GET", "POST"].includes(request.method)) {
        // A browser that already redeemed this link keeps working when it reopens it.
        if (rooms.validGuest(readCookie(request, ROOM_COOKIE))) {
          response.writeHead(303, { location: "/sala" }); response.end(); return;
        }
        let invitation = "";
        try { invitation = decodeURIComponent(redeemMatch[1]); } catch { /* Malformed escapes are just invalid. */ }
        if (!INVITATION.test(invitation)) { ended(response); return; }
        // Opening the link only asks for confirmation, so link previews in messengers cannot consume it.
        if (request.method === "GET") {
          // The form POST must carry an Origin header, which "no-referrer" would turn into "null".
          response.setHeader("Referrer-Policy", "same-origin");
          sendPage(response, 200, joinPage());
          return;
        }
        if (!sameOriginPost(request)) { sendJson(response, 403, { error: "Acceso no permitido." }); return; }
        const redeemed = rooms.redeem(invitation);
        if (!redeemed) { ended(response); return; }
        const maxAge = Math.max(1, Math.floor((redeemed.expiresAt - rooms.now()) / 1000));
        response.writeHead(303, { location: "/sala", "set-cookie": sessionCookie(redeemed.session, maxAge) });
        response.end();
        return;
      }

      const knownRoute = pathname === "/sala" || pathname.startsWith("/room/") || pathname === "/player.js" ||
        pathname === "/hls.js" || pathname.startsWith("/hls/") || /^\/subtitle\/\d+\.vtt$/.test(pathname);
      if (!knownRoute) { notFound(response); return; }

      if (pathname === "/room/status" && request.method === "HEAD") response.setHeader("X-Unilink-Room", "1");
      if (!rooms.validGuest(readCookie(request, ROOM_COOKIE))) {
        if (pathname === "/sala") ended(response);
        else sendJson(response, 401, { error: "La invitación ya no es válida.", state: "unauthorized" });
        return;
      }
      if (request.method === "POST" && !sameOriginPost(request)) {
        sendJson(response, 403, { error: "Acceso no permitido." });
        return;
      }
      rooms.syncVersion(registry.active?.version);

      if (pathname === "/sala" && request.method === "GET") {
        sendPage(response, 200, guestPage());
        return;
      }
      if (pathname === "/room/status" && request.method === "GET") {
        sendJson(response, 200, guestStatus());
        return;
      }
      if (pathname.startsWith("/room/")) {
        const handled = await handleRoomRequest({ request, response, url, role: "guest", rooms, registry,
          path: pathname.slice("/room/".length) });
        if (!handled) notFound(response);
        return;
      }
      if (pathname === "/player.js" && request.method === "GET") {
        response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
        response.end(await playerScript);
        return;
      }
      if (pathname === "/hls.js" && request.method === "GET") {
        response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
        response.end(await hlsScript);
        return;
      }
      const hlsMatch = pathname.match(/^\/hls\/([a-f0-9-]+)\/(\d+)\/(.+)$/);
      if (hlsMatch && ["GET", "HEAD"].includes(request.method)) {
        const [, instanceId, version, resource] = hlsMatch;
        if (!HLS_RESOURCE.test(resource) && resource !== "audio.json") { notFound(response); return; }
        if (instanceId !== serverInstanceId || Number(version) !== registry.active?.version) {
          sendJson(response, 409, { error: "La fuente ha cambiado. Recarga el reproductor." });
          return;
        }
        const audioIndex = url.searchParams.has("audio") ? Number(url.searchParams.get("audio")) : undefined;
        if (audioIndex !== undefined && (!Number.isInteger(audioIndex) || audioIndex < 0)) {
          sendJson(response, 400, { error: "Pista de audio no válida." });
          return;
        }
        await proxyHls({ request, response, resource, audioIndex, instanceId, version, stremioServerUrl,
          mediaUrl: mainMediaUrl(version), fetchImpl });
        return;
      }
      const subtitleMatch = pathname.match(/^\/subtitle\/(\d+)\.vtt$/);
      if (subtitleMatch && request.method === "GET") {
        if (url.searchParams.has("version") && Number(url.searchParams.get("version")) !== registry.active?.version) {
          sendJson(response, 409, { error: "La fuente ha cambiado." });
          return;
        }
        const requestedDelay = Number(url.searchParams.get("delay"));
        await proxySubtitle({ index: Number(subtitleMatch[1]), response, registry, fetchImpl, stremioServerUrl,
          delay: url.searchParams.has("delay") && Number.isFinite(requestedDelay)
            ? Math.max(-30, Math.min(30, requestedDelay)) : undefined });
        return;
      }
      notFound(response);
    } catch (error) {
      if (!response.headersSent) sendPage(response, 500, errorPage(500, "Error interno de la sala."));
      else response.destroy(error);
    }
  };
}

/** Opens the remote listener only while a room exists and tears down every connection on close. */
export class RoomListener {
  constructor({ handler, rooms, port = DEFAULT_ROOM_PORT, host = "127.0.0.1" }) {
    this.handler = handler;
    this.port = port;
    this.host = host;
    this.server = null;
    this.starting = null;
    this.unsubscribe = rooms.subscribe(event => {
      if (event.type === "closed") this.stop().catch(() => {});
    });
  }

  get listening() {
    return Boolean(this.server?.listening);
  }

  address() {
    return this.server?.address() ?? null;
  }

  start() {
    if (this.listening) return Promise.resolve(this.address());
    this.starting ??= new Promise((resolve, reject) => {
      const server = createServer(this.handler);
      server.once("error", error => {
        this.starting = null;
        reject(error.code === "EADDRINUSE"
          ? new Error(`El puerto ${this.port} de la sala está ocupado. Cierra la aplicación que lo usa o cambia UNILINK_ROOM_PORT.`)
          : error);
      });
      server.listen(this.port, this.host, () => {
        this.server = server;
        this.starting = null;
        resolve(server.address());
      });
    });
    return this.starting;
  }

  async stop() {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise(resolve => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  async dispose() {
    this.unsubscribe();
    await this.stop();
  }
}
