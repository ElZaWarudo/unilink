import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

import { normalizeSubtitleDelay } from "./subtitle-delay.js";

export const DEFAULT_MARATHON_SETTINGS = {
  autoplay: true,
  countdownSeconds: 10,
  queueSize: 5,
};

export const SPEECH_BACKENDS = ["cpu", "cuda", "vulkan"];

export function normalizeTorrentioManifestUrl(input) {
  const value = String(input ?? "").trim();
  if (!value) {
    throw new Error("La URL de Torrentio es obligatoria.");
  }

  const normalized = value.replace(/^stremio:\/\//i, "https://");
  let url;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error("La URL de Torrentio no es válida.");
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("La URL de Torrentio debe usar HTTP o HTTPS.");
  }
  if (!url.pathname.endsWith("/manifest.json")) {
    throw new Error("La URL de Torrentio debe terminar en manifest.json.");
  }

  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.toString();
}

/** Public HTTPS origin of the tunnel in front of the room port (no path, no credentials). */
export function normalizeRoomPublicUrl(input) {
  const value = String(input ?? "").trim();
  if (!value) throw new Error("Escribe la dirección pública HTTPS del túnel.");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("La dirección pública no es válida.");
  }
  if (url.protocol !== "https:") throw new Error("La dirección pública debe empezar por https://.");
  if (url.username || url.password) throw new Error("La dirección pública no puede incluir credenciales.");
  return url.origin;
}

export function torrentioResourceUrl(manifestUrl, type, id) {
  if (!["movie", "series"].includes(type)) {
    throw new Error("Tipo de contenido no compatible.");
  }
  const normalized = normalizeTorrentioManifestUrl(manifestUrl);
  return new URL(
    `stream/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`,
    normalized,
  ).toString();
}

export function normalizePlaybackSettings(settings) {
  if (!settings || typeof settings !== "object") {
    return null;
  }
  const subtitleSourceIndex = Number(settings.subtitleSourceIndex);
  return {
    subtitleLanguage: String(settings.subtitleLanguage ?? "")
      .trim()
      .toLowerCase(),
    subtitleId: String(settings.subtitleId ?? "").trim(),
    subtitleSourceIndex:
      Number.isInteger(subtitleSourceIndex) && subtitleSourceIndex >= 0
        ? subtitleSourceIndex
        : 0,
    subtitleDelay: normalizeSubtitleDelay(settings.subtitleDelay),
  };
}

export function normalizeMarathonSettings(settings = {}) {
  const countdownSeconds = Number(settings?.countdownSeconds);
  const queueSize = Number(settings?.queueSize);
  const autoplayValue = settings?.autoplay;
  return {
    autoplay: ![
      false,
      0,
      "0",
      "false",
      "off",
      "no",
    ].includes(autoplayValue),
    countdownSeconds: Number.isFinite(countdownSeconds)
      ? Math.max(3, Math.min(30, Math.round(countdownSeconds)))
      : DEFAULT_MARATHON_SETTINGS.countdownSeconds,
    queueSize: Number.isFinite(queueSize)
      ? Math.max(1, Math.min(10, Math.round(queueSize)))
      : DEFAULT_MARATHON_SETTINGS.queueSize,
  };
}

export class ConfigStore {
  constructor(path) {
    this.path = path;
    this.saveQueue = Promise.resolve();
  }

  async load() {
    try {
      const content = await readFile(this.path, "utf8");
      const parsed = JSON.parse(content);
      const config = {};
      if (SPEECH_BACKENDS.includes(parsed.speechBackend)) config.speechBackend = parsed.speechBackend;
      if (typeof parsed.stremioAuthKey === "string" && parsed.stremioAuthKey.length <= 4096) {
        config.stremioAuthKey = parsed.stremioAuthKey;
      }
      if (parsed.torrentioManifestUrl) {
        config.torrentioManifestUrl = normalizeTorrentioManifestUrl(
          parsed.torrentioManifestUrl,
        );
      }
      const playbackSettings = normalizePlaybackSettings(
        parsed.playbackSettings,
      );
      if (playbackSettings) {
        config.playbackSettings = playbackSettings;
      }
      if (parsed.marathonSettings) {
        config.marathonSettings = normalizeMarathonSettings(
          parsed.marathonSettings,
        );
      }
      if (parsed.roomPublicUrl) {
        try { config.roomPublicUrl = normalizeRoomPublicUrl(parsed.roomPublicUrl); } catch { /* ignore invalid */ }
      }
      return config;
    } catch (error) {
      if (error.code === "ENOENT") {
        return {};
      }
      throw error;
    }
  }

  save(config) {
    const pending = this.saveQueue.then(
      () => this.write(config),
      () => this.write(config),
    );
    this.saveQueue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  async write(config) {
    const current = await this.load();
    const merged = { ...current, ...config };
    const normalized = {};
    if (SPEECH_BACKENDS.includes(merged.speechBackend)) normalized.speechBackend = merged.speechBackend;
    if (typeof merged.stremioAuthKey === "string" && merged.stremioAuthKey.length <= 4096) {
      normalized.stremioAuthKey = merged.stremioAuthKey;
    }
    if (merged.torrentioManifestUrl) {
      normalized.torrentioManifestUrl = normalizeTorrentioManifestUrl(
        merged.torrentioManifestUrl,
      );
    }
    const playbackSettings = normalizePlaybackSettings(
      merged.playbackSettings,
    );
    if (playbackSettings) {
      normalized.playbackSettings = playbackSettings;
    }
    if (merged.marathonSettings) {
      normalized.marathonSettings = normalizeMarathonSettings(
        merged.marathonSettings,
      );
    }
    if (merged.roomPublicUrl) normalized.roomPublicUrl = normalizeRoomPublicUrl(merged.roomPublicUrl);
    await mkdir(dirname(this.path), { recursive: true });
    const temporaryPath = `${this.path}.${randomUUID()}.tmp`;
    await writeFile(
      temporaryPath,
      `${JSON.stringify(normalized, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await rename(temporaryPath, this.path);
    return normalized;
  }
}
