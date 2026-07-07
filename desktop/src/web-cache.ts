/**
 * Stage the packaged Next.js standalone build into a writable per-user cache
 * and patch the release-time placeholders so the frontend talks to the right
 * backend.
 *
 * This is the TypeScript mirror of DeepTutor's
 * ``_copy_packaged_web_if_needed`` (``launcher.py:454``) and
 * ``_patch_packaged_web_placeholders`` (``launcher.py:497``). We reimplement
 * them here because the desktop shell bypasses ``launcher.start()`` (it needs
 * loopback binding and non-TTY-safe port handling, neither of which the
 * launcher supports).
 *
 * Why cache + patch instead of rebuild: ``NEXT_PUBLIC_*`` values are inlined
 * into the browser bundle at ``next build`` time and cannot be changed without
 * a rebuild. The release build bakes sentinel placeholder strings so the
 * runtime can substitute the real values (see
 * ``.github/workflows/pypi-release.yml:112-116``).
 */

import fs from "node:fs";
import path from "node:path";
import { webCacheDir, webSourceDir } from "./paths";

const API_BASE_PLACEHOLDER = "__NEXT_PUBLIC_API_BASE_PLACEHOLDER__";
const AUTH_ENABLED_PLACEHOLDER = "__NEXT_PUBLIC_AUTH_ENABLED_PLACEHOLDER__";

interface CacheMarker {
  /** Absolute path to the packaged source the cache was populated from. */
  source: string;
  /** mtime (ms) of the source server.js when the cache was written. */
  source_mtime_ms: number;
  /** api_base value baked into this cache. */
  api_base: string;
  /** auth_enabled value baked into this cache ("true" | "false"). */
  auth_enabled: string;
}

function readMarker(cacheDir: string): CacheMarker | null {
  const markerPath = path.join(cacheDir, ".deeptutor-web-runtime.json");
  try {
    return JSON.parse(fs.readFileSync(markerPath, "utf8")) as CacheMarker;
  } catch {
    return null;
  }
}

function writeMarker(cacheDir: string, marker: CacheMarker): void {
  const markerPath = path.join(cacheDir, ".deeptutor-web-runtime.json");
  fs.writeFileSync(markerPath, JSON.stringify(marker, null, 2), "utf8");
}

function rmrf(target: string): void {
  fs.rmSync(target, { recursive: true, force: true });
}

function copyTree(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyTree(s, d);
    } else if (entry.isSymbolicLink()) {
      // Resolve and copy the target — symlinks don't survive cross-volume copies.
      const real = fs.realpathSync(s);
      const stat = fs.statSync(real);
      if (stat.isDirectory()) copyTree(real, d);
      else fs.copyFileSync(real, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

const PATCHABLE_SUFFIXES = new Set([".js", ".json", ".html", ".txt"]);

function patchPlaceholders(
  cacheDir: string,
  apiBase: string,
  authEnabled: string,
): void {
  const replacements: Record<string, string> = {
    [API_BASE_PLACEHOLDER]: apiBase,
    [AUTH_ENABLED_PLACEHOLDER]: authEnabled,
  };

  const patchFile = (filePath: string): void => {
    let text: string;
    try {
      text = fs.readFileSync(filePath, "utf8");
    } catch {
      return; // binary or undecodable — skip (matches Python's UnicodeDecodeError swallow)
    }
    let updated = text;
    for (const [placeholder, value] of Object.entries(replacements)) {
      if (updated.includes(placeholder)) {
        updated = updated.split(placeholder).join(value);
      }
    }
    if (updated !== text) {
      fs.writeFileSync(filePath, updated, "utf8");
    }
  };

  const walk = (root: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(root, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && PATCHABLE_SUFFIXES.has(path.extname(full))) {
        patchFile(full);
      }
    }
  };

  // Patch both .next/** and server.js, exactly like the launcher.
  const nextDir = path.join(cacheDir, ".next");
  if (fs.existsSync(nextDir)) walk(nextDir);
  const serverJs = path.join(cacheDir, "server.js");
  if (fs.existsSync(serverJs)) patchFile(serverJs);
}

/**
 * Ensure the per-user web cache is populated and patched for the current
 * ``apiBase``/``authEnabled``. Returns the cache directory (cwd for server.js).
 *
 * Cache hit: if the marker matches source identity + api_base + auth_enabled,
 * the existing cache is reused (no recopy/repatch).
 */
export function stageWebCache(
  apiBase: string,
  authEnabled: boolean,
): string {
  const source = webSourceDir();
  const sourceServer = path.join(source, "server.js");
  if (!fs.existsSync(sourceServer)) {
    throw new Error(
      `Packaged web build not found at ${source}. Run \`npm run build:web\` first.`,
    );
  }

  const cacheDir = webCacheDir();
  const authStr = authEnabled ? "true" : "false";
  const sourceMtime = fs.statSync(sourceServer).mtimeMs;

  const existing = readMarker(cacheDir);
  const desired: CacheMarker = {
    source,
    source_mtime_ms: sourceMtime,
    api_base: apiBase,
    auth_enabled: authStr,
  };
  if (
    existing &&
    existing.source === desired.source &&
    existing.source_mtime_ms === desired.source_mtime_ms &&
    existing.api_base === desired.api_base &&
    existing.auth_enabled === desired.auth_enabled &&
    fs.existsSync(path.join(cacheDir, "server.js"))
  ) {
    // Cache hit.
    return cacheDir;
  }

  // Fresh copy + patch.
  if (fs.existsSync(cacheDir)) rmrf(cacheDir);
  fs.mkdirSync(cacheDir, { recursive: true });
  copyTree(source, cacheDir);
  patchPlaceholders(cacheDir, apiBase, authStr);
  writeMarker(cacheDir, desired);
  return cacheDir;
}
