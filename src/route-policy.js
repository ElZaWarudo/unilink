// Trust level of every route on the main (LAN) port, enforced in one place by server.js.
//
// Path-level fields apply to every method on a matching path:
//   cors        Stremio add-on protocol: readable from any origin.
//   sameOrigin  true | "navigation": Host must be local and Origin/Sec-Fetch-Site same-origin;
//               "navigation" also admits top-level GET navigations (links, bookmarks).
// Method-level fields (`methods[METHOD]` or `methods["*"]`):
//   access      "public-addon" | "lan"  any LAN client (the LAN check applies to every route)
//               "loopback"              only this PC
//               "admin"                 this PC with the admin session cookie
//   token       "admin" | "progress": required x-unilink-token header
//   crossSite   "refuse": also refuse same-site/cross-site Sec-Fetch-Site (activation links)
//   afterSetup  check runs after backend initialisation / form parsing, as it always has
//   deny        403 response: { html } | { html, loopbackHtml } | { json } | { json, plain }
// A method with no entry gets DEFAULT_ACCESS, so it reaches the usual 404.

export const ACCESS_LEVELS = ["public-addon", "lan", "loopback", "admin"];

export const DEFAULT_ACCESS = Object.freeze({ access: "lan" });

const ADMIN_ONLY = { access: "admin", token: "admin" };
const ALLOWED = { error: "Acceso no permitido." };

export const ROUTE_POLICIES = [
  { path: "/manifest.json", cors: true, methods: { GET: { access: "public-addon" } } },
  { prefix: "/stream/", cors: true, methods: { GET: { access: "public-addon" } } },
  { path: "/player.js", methods: { GET: { access: "lan" } } },
  { path: "/hls.js", methods: { GET: { access: "lan" } } },
  { pattern: /^\/hls\/[a-f0-9-]+\/\d+\/.+$/, methods: { GET: { access: "lan" }, HEAD: { access: "lan" } } },
  { pattern: /^\/subtitle\/\d+\.vtt$/, methods: { GET: { access: "lan" } } },
  { path: "/media", methods: { GET: { access: "lan" }, HEAD: { access: "lan" } } },
  { path: "/api/status", methods: { GET: { access: "lan" } } },
  { path: "/watch", sameOrigin: "navigation", methods: { GET: { access: "lan" } } },
  { prefix: "/api/marathon/", sameOrigin: true, methods: { POST: { access: "lan" } } },
  { prefix: "/api/room/", sameOrigin: true, methods: { "*": { access: "lan" } } },
  { path: "/api/progress", sameOrigin: true,
    methods: { "*": { access: "lan", token: "progress", deny: { json: ALLOWED, plain: true } } } },
  { path: "/api/subtitle-sync/playback", sameOrigin: true,
    methods: { "*": { access: "lan", token: "progress", deny: { json: { state: "error" } } } } },
  { path: "/api/subtitle-sync", sameOrigin: true,
    methods: { "*": { access: "lan", token: "progress", deny: { json: { state: "error" } } } } },
  { pattern: /^\/activate\/[^/]+$/, methods: { GET: { access: "loopback", crossSite: "refuse",
    deny: { html: "La activación debe iniciarse desde Stremio en el PC." } } } },
  { path: "/session", sameOrigin: "navigation", methods: { GET: { access: "loopback",
    deny: { json: { error: "La sesión solo está disponible en el PC." } } } } },
  { path: "/settings", sameOrigin: true, methods: { POST: { access: "loopback",
    deny: { html: "Los ajustes solo están disponibles en el PC." } } } },
  { path: "/configure", sameOrigin: "navigation", methods: { "*": { access: "admin",
    deny: { html: "La configuración solo está disponible en el PC.",
      loopbackHtml: "Abre «Configuración» desde el icono de Unilink en la bandeja del sistema (o la dirección que aparece en la consola si lo ejecutas desde un terminal)." } } } },
  { path: "/api/room", sameOrigin: true,
    methods: { "*": { ...ADMIN_ONLY, deny: { json: { error: "La sala solo se gestiona desde el PC." } } } } },
  { path: "/api/speech-backend", sameOrigin: true, methods: { "*": { ...ADMIN_ONLY,
    deny: { json: { error: "El motor solo se puede cambiar desde la configuración del PC." } } } } },
  { path: "/api/speech-setup", sameOrigin: true, methods: { "*": { ...ADMIN_ONLY,
    deny: { json: { error: "La instalación solo está disponible desde la configuración del PC." } } } } },
  // handleStremioRequest repeats these checks; status is the one read that needs no token.
  { path: "/api/stremio/status", sameOrigin: true, methods: {
    GET: { access: "admin", deny: { json: ALLOWED, plain: true } },
    "*": { ...ADMIN_ONLY, deny: { json: ALLOWED, plain: true } } } },
  { prefix: "/api/stremio/", sameOrigin: true,
    methods: { "*": { ...ADMIN_ONLY, deny: { json: ALLOWED, plain: true } } } },
];

function matches(route, pathname) {
  if (route.path !== undefined) return pathname === route.path;
  if (route.prefix !== undefined) return pathname.startsWith(route.prefix);
  return route.pattern.test(pathname);
}

export function resolvePolicy(method, pathname) {
  const route = ROUTE_POLICIES.find(candidate => matches(candidate, pathname));
  return {
    cors: Boolean(route?.cors),
    sameOrigin: route?.sameOrigin ?? false,
    token: null,
    crossSite: null,
    afterSetup: false,
    ...(route?.methods[method] ?? route?.methods["*"] ?? DEFAULT_ACCESS),
  };
}
