import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline";

export function startRoomTunnel(port, onDisconnect, { launch = spawn, probe = fetch, timeout = 60000 } = {}) {
  const child = launch(process.env.UNILINK_CLOUDFLARED || "cloudflared", [
    "tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`,
  ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const controller = new AbortController();
  const { signal } = controller;
  let connected = false;
  function stop(reason = new Error("Se canceló la conexión con Cloudflare.")) {
    if (signal.aborted) return;
    controller.abort(reason);
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
  }
  function failed(error) {
    if (signal.aborted) return;
    stop(new Error(error?.code === "ENOENT"
      ? "No se encontró cloudflared. Instálalo y reinicia Unilink o usa un túnel manual."
      : "Cloudflare se desconectó. Vuelve a activar la sesión pública."));
    if (connected) onDisconnect(signal.reason.message);
  }
  child.on("error", failed);
  child.once("exit", () => failed());
  const timer = setTimeout(() => stop(new Error("Cloudflare no respondió a tiempo. Comprueba tu conexión e inténtalo de nuevo.")), timeout);
  const origin = new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    let address, registered = false;
    for (const stream of [child.stdout, child.stderr]) {
      const lines = createInterface({ input: stream });
      lines.on("error", failed);
      lines.on("line", line => {
        const match = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=[\s|]|$)/i);
        if (match) address = match[0];
        if (line.includes("Registered tunnel connection")) registered = true;
        if (address && registered) resolve(address);
      });
    }
  });
  const ready = origin.then(async url => {
    // The host's DNS may still cache NXDOMAIN for a newly created public name.
    // Once Cloudflare registers the tunnel, check its local target without a guest cookie.
    while (!signal.aborted) {
      try {
        const response = await probe(`http://127.0.0.1:${port}/room/status`, { method: "HEAD", redirect: "manual",
          signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
        if (!signal.aborted && response.status === 401 && response.headers.get("x-unilink-room") === "1") {
          connected = true;
          return url;
        }
      } catch { /* Retry transient DNS and network failures until the deadline. */ }
      await delay(1000, undefined, { signal }).catch(() => {});
    }
    throw signal.reason;
  }).finally(() => clearTimeout(timer));
  return { ready, stop };
}
