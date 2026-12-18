import { randomBytes } from "node:crypto";
import { resolve } from "node:path";

import { ConfigStore } from "./config.js";
import { selectLanAddress } from "./network.js";
import { createUnilinkServer } from "./server.js";
import { StreamRegistry } from "./streams.js";

const port = Number.parseInt(process.env.UNILINK_PORT ?? "17891", 10);
const host = process.env.UNILINK_HOST ?? "0.0.0.0";
const localBaseUrl = `http://127.0.0.1:${port}`;
const roomPort = Number.parseInt(process.env.UNILINK_ROOM_PORT ?? "17892", 10);

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("UNILINK_PORT debe ser un puerto válido.");
}
if (!Number.isInteger(roomPort) || roomPort < 1 || roomPort > 65_535 || roomPort === port) {
  throw new Error("UNILINK_ROOM_PORT debe ser un puerto válido y distinto de UNILINK_PORT.");
}

process.on("unhandledRejection", error => {
  console.error("Error no controlado:", error);
});

// The tray app passes a persistent key; a terminal run gets a fresh one printed below.
const providedAdminKey = process.env.UNILINK_ADMIN_KEY;
const adminKey = providedAdminKey || randomBytes(32).toString("base64url");
const lanBaseUrl = `http://${selectLanAddress(process.env.UNILINK_LAN_HOST)}:${port}`;
const server = createUnilinkServer({
  configStore: new ConfigStore(
    resolve(process.env.UNILINK_DATA_DIR ?? "data", "config.json"),
  ),
  registry: new StreamRegistry(),
  activationBaseUrl: localBaseUrl,
  manifestUrl: `${localBaseUrl}/manifest.json`,
  watchUrl: `${lanBaseUrl}/watch`,
  stremioServerUrl:
    process.env.STREMIO_SERVER_URL ?? "http://127.0.0.1:11470",
  metadataManifestUrl:
    process.env.UNILINK_METADATA_MANIFEST_URL ??
    "https://v3-cinemeta.strem.io/manifest.json",
  roomPort,
  adminKey,
});

server.listen(port, host, () => {
  console.log("Unilink está listo.");
  console.log(providedAdminKey
    ? "Configura Torrentio: abre «Configuración» desde el icono de Unilink."
    : `Configura Torrentio: ${localBaseUrl}/configure?key=${adminKey}`);
  console.log(`Instala el addon:     ${localBaseUrl}/manifest.json`);
  console.log(`Segunda pantalla:     ${lanBaseUrl}/watch`);
});

let forcedExit;
function shutdown() {
  // A cleanup that hangs or keeps failing must not leave the process running forever.
  forcedExit ??= setTimeout(() => {
    console.error("El cierre no terminó a tiempo. Unilink se cierra igualmente.");
    process.exit(1);
  }, 8_000).unref();
  server.shutdown().then(() => process.exit(0)).catch(() => {
    console.error("No se pudo confirmar el cierre del motor de voz. Vuelve a solicitar el cierre en los próximos segundos para reintentarlo.");
    process.exitCode = 1;
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// The tray app keeps our stdin open; when it dies the pipe closes and Unilink must follow.
if (process.env.UNILINK_EXIT_WITH_PARENT === "1") {
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.stdin.on("error", shutdown);
  process.stdin.resume();
}
