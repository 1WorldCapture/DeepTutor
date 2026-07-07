/**
 * Cross-platform path resolution for the bundled sidecar runtimes.
 *
 * All sidecars live under ``process.resourcesPath`` (outside ``app.asar``) so
 * they are directly spawnable. In development (``electron .`` without
 * packaging) we fall back to ``desktop/build/`` so the dev flow mirrors the
 * packaged layout.
 */

import { app } from "electron";
import path from "node:path";

/** True when running from a packaged app (not ``electron .`` dev mode). */
export function isPackaged(): boolean {
  return app.isPackaged;
}

/**
 * Root directory holding the bundled python/, node/, web/ trees.
 * - Packaged: ``<Resources>/`` (extraResources target root).
 * - Dev: ``<desktop>/build/``.
 */
export function resourcesRoot(): string {
  if (isPackaged()) {
    return process.resourcesPath;
  }
  // dev mode: desktop/build
  return path.join(__dirname, "..", "build");
}

/** Path to the bundled Python executable. */
export function pythonExecutable(): string {
  const root = path.join(resourcesRoot(), "python");
  return process.platform === "win32"
    ? path.join(root, "python.exe")
    : path.join(root, "bin", "python");
}

/** Path to the bundled Node executable (runs deeptutor_web/server.js). */
export function nodeExecutable(): string {
  const root = path.join(resourcesRoot(), "node");
  if (process.platform === "win32") {
    return path.join(root, "node.exe");
  }
  // macOS/Linux Node distributions are unpacked as node-vX/bin/node
  return path.join(root, "bin", "node");
}

/** Directory holding the packaged Next.js standalone build (server.js lives here). */
export function webSourceDir(): string {
  return path.join(resourcesRoot(), "web");
}

/** Path to bootstrap.py (shipped as an extraResource). */
export function bootstrapScript(): string {
  return path.join(resourcesRoot(), "bootstrap.py");
}

/**
 * Per-user writable data directory used as DEEPTUTOR_HOME.
 *
 * - macOS:   ~/Library/Application Support/DeepTutor
 * - Windows: %APPDATA%\DeepTutor
 * - Linux:   ~/.config/DeepTutor (XDG_CONFIG_HOME if set)
 *
 * ``app.getPath('userData')`` resolves to these by default and is created on
 * first access, so callers can write into it without mkdir.
 */
export function userDataHome(): string {
  return app.getPath("userData");
}

/** Where the launcher copies the web runtime cache (data/user/runtime/web). */
export function webCacheDir(): string {
  return path.join(userDataHome(), "data", "user", "runtime", "web");
}

/** Settings directory inside the user home (data/user/settings). */
export function settingsDir(): string {
  return path.join(userDataHome(), "data", "user", "settings");
}

/** Per-user log file for sidecar stdout/stderr. */
export function sidecarLogFile(): string {
  return path.join(userDataHome(), "logs", "desktop-sidecar.log");
}
