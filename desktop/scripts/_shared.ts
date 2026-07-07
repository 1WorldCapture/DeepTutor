/**
 * Shared helpers for the build scripts: platform detection, download + extract,
 * shell-out, and platform→target identifiers for python-build-standalone and
 * Node.js distributions.
 */

import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Extract } from "unzipper";

/** Resolve a URL, following redirects, into a readable stream + total size. */
function fetchStream(url: string): Promise<{ stream: NodeJS.ReadableStream; total: number }> {
  return new Promise((resolve, reject) => {
    const attempt = (target: string, depth = 0) => {
      if (depth > 8) return reject(new Error("too many redirects"));
      https
        .get(target, (res) => {
          if (
            (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307) &&
            res.headers.location
          ) {
            res.resume();
            return attempt(new URL(res.headers.location, target).toString(), depth + 1);
          }
          if (res.statusCode !== 200) {
            res.resume();
            return reject(new Error(`HTTP ${res.statusCode} for ${target}`));
          }
          const total = Number(res.headers["content-length"] ?? 0);
          resolve({ stream: res, total });
        })
        .on("error", reject);
    };
    attempt(url);
  });
}

export async function downloadFile(
  url: string,
  destPath: string,
  onProgress?: (ratio: number) => void,
): Promise<void> {
  mkdirSync(path.dirname(destPath), { recursive: true });
  const { stream, total } = await fetchStream(url);
  let received = 0;
  stream.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (onProgress && total) onProgress(received / total);
  });
  await pipeline(stream, createWriteStream(destPath));
}

export async function extractTarGz(archivePath: string, destDir: string): Promise<void> {
  mkdirSync(destDir, { recursive: true });
  await run("tar", ["-xzf", archivePath, "-C", destDir], process.cwd());
}

export async function extractZip(archivePath: string, destDir: string): Promise<void> {
  mkdirSync(destDir, { recursive: true });
  const data = fs.readFileSync(archivePath);
  await new Promise<void>((resolve, reject) => {
    (Extract({ path: destDir }) as unknown as NodeJS.WritableStream)
      .on("finish", () => resolve())
      .on("error", reject)
      .end(data);
  });
}

/** Run a command, inheriting stdio, throwing on non-zero exit. */
export function run(
  cmd: string,
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...(env ?? {}) },
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(" ")} exited with ${code}`));
    });
    child.on("error", reject);
  });
}

export function rmrf(target: string): void {
  rmSync(target, { recursive: true, force: true });
}

export function ensureEmptyDir(dir: string): void {
  rmrf(dir);
  mkdirSync(dir, { recursive: true });
}

export function dirSize(dir: string): number {
  let total = 0;
  if (!existsSync(dir)) return 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

export function humanSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

export interface PlatformTargets {
  /** python-build-standalone target triple, e.g. "aarch64-apple-darwin". */
  pythonTarget: string;
  /** Node.js platform string, e.g. "darwin-arm64". */
  nodeTarget: string;
  /** Archive extension expected from the distribution source. */
  archiveExt: ".tar.gz" | ".zip";
}

export function detectTargets(): PlatformTargets {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === "darwin") {
    return {
      pythonTarget: arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin",
      nodeTarget: arch === "arm64" ? "darwin-arm64" : "darwin-x64",
      archiveExt: ".tar.gz",
    };
  }
  if (platform === "win32") {
    return {
      pythonTarget: "x86_64-pc-windows-msvc-shared-pgo",
      nodeTarget: "win-x64",
      archiveExt: ".zip",
    };
  }
  if (platform === "linux") {
    return {
      pythonTarget:
        arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu",
      nodeTarget: arch === "arm64" ? "linux-arm64" : "linux-x64",
      archiveExt: ".tar.gz",
    };
  }
  throw new Error(`Unsupported platform: ${platform}-${arch}`);
}

export const DESKTOP_ROOT = path.resolve(__dirname, "..");
export const BUILD_DIR = path.join(DESKTOP_ROOT, "build");
export const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..");
export const TMP_DIR = path.join(os.tmpdir(), "deeptutor-desktop-build");

export function log(message: string): void {
  process.stdout.write(`${new Date().toISOString()} [build] ${message}\n`);
}

export function withProgress(label: string): (ratio: number) => void {
  let lastPct = -1;
  return (ratio: number) => {
    const pct = Math.floor(ratio * 100);
    if (pct !== lastPct && pct % 5 === 0) {
      lastPct = pct;
      log(`${label}: ${pct}%`);
    }
  };
}
