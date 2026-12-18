import { readFile } from "node:fs/promises";

/**
 * The browser receives ONE self-contained /player.js (see commit 5cfad17): the
 * source modules are concatenated once at startup. Each file is named with a
 * literal `new URL(..., import.meta.url)` and listed in package.json
 * "pkg.assets" so the packaged sidecar ships it. Order: dependencies first.
 */
const PLAYER_SOURCES = Object.freeze([
  ["player/captions.js", new URL("./player/captions.js", import.meta.url)],
  ["player/audio.js", new URL("./player/audio.js", import.meta.url)],
  ["player/subtitle-sync.js", new URL("./player/subtitle-sync.js", import.meta.url)],
  ["player/room-sync.js", new URL("./player/room-sync.js", import.meta.url)],
  ["player.js", new URL("./player.js", import.meta.url)],
]);

export const PLAYER_BUNDLE_FILES = Object.freeze(PLAYER_SOURCES.map(([name]) => name));

// Source modules keep every relative import and export list on a single line.
const RELATIVE_IMPORT = /^import\s.*\sfrom\s+["']\.\.?\/[^"']+["'];?\s*$/;
const EXPORT_LIST = /^export\s*\{[^}]*\}(\s*from\s+["']\.\.?\/[^"']+["'])?;?\s*$/;
const TOP_LEVEL_NAME = /^(?:export\s+)?(?:async\s+)?(?:function\s*\*?|class|const|let|var)\s*([A-Za-z_$][\w$]*)/;

/**
 * Pure: concatenates [{ name, text }] in order, dropping relative import lines
 * and `export { ... }` lists (the declarations already carry `export`).
 * Throws when an import or relative specifier survives or a top-level name repeats.
 */
export function buildPlayerBundle(sources) {
  const declared = new Map();
  const parts = [];
  for (const { name, text } of sources) {
    const kept = [];
    for (const line of String(text).split(/\r?\n/)) {
      if (RELATIVE_IMPORT.test(line) || EXPORT_LIST.test(line)) continue;
      if (/^\s*import[\s{*"']/.test(line)) throw new Error(`Player bundle: unsupported import in ${name}: ${line.trim()}`);
      if (/^\s*export\s*(\{|\*)/.test(line)) throw new Error(`Player bundle: export list must fit one line in ${name}: ${line.trim()}`);
      if (/\bfrom\s*["']\.\.?\//.test(line)) throw new Error(`Player bundle: relative specifier survives in ${name}: ${line.trim()}`);
      const declaration = line.match(TOP_LEVEL_NAME);
      if (declaration) {
        const previous = declared.get(declaration[1]);
        if (previous) throw new Error(`Player bundle: "${declaration[1]}" is declared in ${previous} and ${name}`);
        declared.set(declaration[1], name);
      }
      kept.push(line);
    }
    parts.push(`// --- ${name} ---\n${kept.join("\n").replace(/\n+$/, "")}\n`);
  }
  return parts.join("\n");
}

async function loadPlayerScript() {
  const sources = await Promise.all(PLAYER_SOURCES.map(async ([name, source]) =>
    ({ name, text: await readFile(source, "utf8") })));
  return Buffer.from(buildPlayerBundle(sources));
}

/** Promise<Buffer> of the bundled player, built once at startup. */
export const PLAYER_SCRIPT = loadPlayerScript();
