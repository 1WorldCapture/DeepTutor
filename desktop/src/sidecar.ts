/**
 * Sidecar process lifecycle: spawn, health-check, terminate.
 *
 * Mirrors DeepTutor's launcher semantics (``launcher.py``) but tailored for the
 * desktop shell: loopback binding, stdio to a log file, Windows process-tree
 * kill via taskkill.
 */

import { spawn, ChildProcess } from "node:child_process";
import { createWriteStream, WriteStream } from "node:fs";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { sidecarLogFile } from "./paths";

export interface SpawnOptions {
  cmd: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Label prefixed to each log line (e.g. "backend" / "frontend"). */
  name: string;
}

/** A managed sidecar with graceful + forceful shutdown. */
export class Sidecar {
  readonly name: string;
  private proc: ChildProcess | null = null;
  private readonly spawnOpts: SpawnOptions;
  private logStream: WriteStream | null = null;

  constructor(opts: SpawnOptions) {
    this.spawnOpts = opts;
    this.name = opts.name;
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  get running(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  spawn(): void {
    const { cmd, args, cwd, env, name } = this.spawnOpts;
    this.openLog();

    const isWin = process.platform === "win32";
    this.proc = spawn(cmd, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // New process group so we can take down the whole tree on shutdown.
      // On Windows this enables Ctrl+break isolation; we use taskkill /T for kill.
      ...(isWin
        ? { windowsVerbatimArguments: false }
        : { detached: true }),
    });

    const log = this.log.bind(this);
    this.proc.stdout?.on("data", (chunk: Buffer) => {
      chunk
        .toString("utf8")
        .split("\n")
        .forEach((line) => line.trim() && log(`${name}: ${line}`));
    });
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      chunk
        .toString("utf8")
        .split("\n")
        .forEach((line) => line.trim() && log(`${name}! ${line}`));
    });
    this.proc.on("exit", (code, signal) => {
      log(`${name}: exited code=${code} signal=${signal}`);
    });
    this.proc.on("error", (err) => {
      log(`${name}: spawn error: ${err.message}`);
    });
  }

  private openLog(): void {
    try {
      const logPath = sidecarLogFile();
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      this.logStream = createWriteStream(logPath, { flags: "a" });
    } catch {
      this.logStream = null;
    }
  }

  private log(message: string): void {
    const line = `${new Date().toISOString()} ${message}\n`;
    this.logStream?.write(line);
    // Also mirror to the Electron main process stdout for dev visibility.
    if (!process.stdout.destroyed) process.stdout.write(line);
  }

  /**
   * Graceful shutdown: SIGTERM (SIGBREAK on Windows), then SIGKILL after
   * ``timeoutMs``. On Windows uses ``taskkill /T /F`` to take the whole tree.
   */
  async terminate(timeoutMs = 8000): Promise<void> {
    const proc = this.proc;
    if (!proc || !this.running) {
      this.cleanup();
      return;
    }
    const pid = proc.pid;
    if (pid === undefined) {
      this.cleanup();
      return;
    }

    try {
      if (process.platform === "win32") {
        // taskkill kills the whole process tree.
        spawn("taskkill", ["/PID", String(pid), "/T"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } else if (process.platform === "linux" || process.platform === "darwin") {
        // We spawned detached (own session/group) so -PID hits the whole group.
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          process.kill(pid, "SIGTERM");
        }
      }
    } catch (err) {
      this.log(`${this.name}: terminate signal failed: ${(err as Error).message}`);
    }

    await this.waitForExit(timeoutMs).catch(async () => {
      // Force kill.
      this.log(`${this.name}: force killing after timeout`);
      try {
        if (process.platform === "win32") {
          spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
        } else {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            process.kill(pid, "SIGKILL");
          }
        }
      } catch {
        // best effort
      }
      await this.waitForExit(2000).catch(() => undefined);
    });

    this.cleanup();
  }

  private waitForExit(timeoutMs: number): Promise<void> {
    const proc = this.proc;
    if (!proc) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private cleanup(): void {
    this.proc = null;
    if (this.logStream) {
      this.logStream.end(() => {
        this.logStream = null;
      });
    }
  }
}

/**
 * Poll an HTTP URL until it responds 2xx/3xx (mirrors ``_wait_for_http``,
 * ``launcher.py:413``). Rejects on timeout or if ``shouldStop`` returns true.
 */
export function waitForHttp(
  url: string,
  opts: { timeoutMs: number; intervalMs?: number; shouldStop?: () => boolean } = {
    timeoutMs: 60000,
  },
): Promise<void> {
  const { timeoutMs, intervalMs = 500, shouldStop = () => false } = opts;
  const deadline = Date.now() + timeoutMs;

  const probe = (): Promise<boolean> =>
    new Promise((resolve) => {
      const req = http.get(url, { timeout: 1000 }, (res) => {
        res.resume();
        resolve(res.statusCode !== undefined && res.statusCode < 500);
      });
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.on("error", () => resolve(false));
    });

  return new Promise<void>((resolve, reject) => {
    const tick = async () => {
      if (shouldStop()) return reject(new Error("aborted"));
      if (Date.now() > deadline) {
        return reject(new Error(`${url} not ready within ${timeoutMs}ms`));
      }
      if (await probe()) return resolve();
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}
