/**
 * DeepTutor desktop main process.
 *
 * Owns the sidecar lifecycle (Python uvicorn backend + Node Next.js frontend)
 * and presents the running web app in a BrowserWindow. Replaces ``deeptutor
 * start`` for the desktop context: loopback-only binding, non-TTY-safe port
 * resolution, and sidecar cleanup bound to the app lifetime.
 *
 * Env contract is delegated to ``resources/bootstrap.py`` (the single source of
 * truth that calls DeepTutor's own ``render_environment()``).
 */

import { app, BrowserWindow, Menu } from "electron";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  bootstrapScript,
  nodeExecutable,
  pythonExecutable,
  settingsDir,
  userDataHome,
} from "./paths";
import { resolvePort } from "./ports";
import { stageWebCache } from "./web-cache";
import { Sidecar, waitForHttp } from "./sidecar";
import { closeSplash, createSplash, setSplashStatus } from "./splash";

// ----- Tunables ---------------------------------------------------------------

const BACKEND_READY_TIMEOUT_MS = 60_000;
const FRONTEND_READY_TIMEOUT_MS = 120_000;

// Default ports (match DEFAULT_SYSTEM_SETTINGS in runtime_settings.py:14).
const DEFAULT_BACKEND_PORT = 8001;
const DEFAULT_FRONTEND_PORT = 3782;

// ----- Bootstrap result -------------------------------------------------------

interface BootstrapSettings {
  backend_port?: number;
  frontend_port?: number;
  auth_enabled?: boolean;
  next_public_api_base?: string;
  next_public_api_base_external?: string;
}

interface BootstrapResult {
  home: string;
  pythonExecutable: string;
  env: Record<string, string>;
  settings: BootstrapSettings;
}

// ----- Globals (cleaned up on quit) -------------------------------------------

let backend: Sidecar | null = null;
let frontend: Sidecar | null = null;
let mainWindow: BrowserWindow | null = null;
let quitting = false;
/** Set once shutdown begins, to make the quit handlers re-entrancy-safe. */
let shuttingDown = false;

// =============================================================================

function log(message: string): void {
  const line = `${new Date().toISOString()} [main] ${message}`;
  if (!process.stdout.destroyed) process.stdout.write(line + "\n");
  try {
    const logPath = path.join(userDataHome(), "logs", "desktop-main.log");
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, line + "\n");
  } catch {
    // best effort
  }
}

async function runBootstrap(): Promise<BootstrapResult> {
  const python = pythonExecutable();
  if (!fs.existsSync(python)) {
    throw new Error(
      `Bundled Python not found at ${python}. The desktop build may be incomplete.`,
    );
  }
  const script = bootstrapScript();
  if (!fs.existsSync(script)) {
    throw new Error(`bootstrap.py not found at ${script}.`);
  }

  const home = userDataHome();
  fs.mkdirSync(home, { recursive: true });

  return new Promise<BootstrapResult>((resolve, reject) => {
    const child = spawn(python, [script, "--home", home], {
      cwd: home,
      env: { ...process.env, DEEPTUTOR_HOME: home, PYTHONUNBUFFERED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdoutBuffer = "";
    let stderrBuffer = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      // Process line-delimited JSON events as they arrive.
      stdoutBuffer += chunk.toString("utf8");
      let nl: number;
      while ((nl = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, nl).trim();
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        if (!line) continue;
        let event: { event?: string; [k: string]: unknown };
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.event === "log") {
          log(`[bootstrap] (${event.level}) ${event.message}`);
        } else if (event.event === "ready") {
          resolve(event as unknown as BootstrapResult);
        } else if (event.event === "error") {
          reject(
            new Error(
              `Bootstrap failed: ${event.message}${
                event.detail ? "\n" + String(event.detail) : ""
              }`,
            ),
          );
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuffer += chunk.toString("utf8");
    });

    child.on("exit", (code) => {
      if (code !== 0 && !stdoutBuffer.includes('"event": "ready"')) {
        reject(
          new Error(
            `Bootstrap process exited with code ${code}.\n${stderrBuffer}`,
          ),
        );
      }
    });
    child.on("error", (err) => reject(err));
  });
}

/** Persist the resolved ports back to system.json so DeepTutor sees them. */
function persistPorts(backendPort: number, frontendPort: number): void {
  const systemJson = path.join(settingsDir(), "system.json");
  try {
    let settings: Record<string, unknown> = {};
    if (fs.existsSync(systemJson)) {
      settings = JSON.parse(fs.readFileSync(systemJson, "utf8"));
    }
    settings.backend_port = backendPort;
    settings.frontend_port = frontendPort;
    fs.writeFileSync(systemJson, JSON.stringify(settings, null, 2), "utf8");
    log(`Persisted ports to ${systemJson}: backend=${backendPort} frontend=${frontendPort}`);
  } catch (err) {
    log(`Failed to persist ports: ${(err as Error).message}`);
  }
}

/** Build the env overlay that desktop adds on top of bootstrap's rendered env. */
function buildDesktopEnv(
  base: Record<string, string>,
  opts: { backendPort: number; frontendPort: number; authEnabled: boolean },
): NodeJS.ProcessEnv {
  const { backendPort, frontendPort, authEnabled } = opts;
  const backendUrl = `http://127.0.0.1:${backendPort}`;
  const apiBase =
    base.NEXT_PUBLIC_API_BASE_EXTERNAL ||
    base.NEXT_PUBLIC_API_BASE ||
    backendUrl;
  const authStr = authEnabled ? "true" : "false";

  return {
    ...base,
    DEEPTUTOR_HOME: userDataHome(),
    BACKEND_PORT: String(backendPort),
    FRONTEND_PORT: String(frontendPort),
    PORT: String(frontendPort),
    // Loopback only — avoids OS firewall prompts on the desktop.
    HOSTNAME: "127.0.0.1",
    NEXT_PUBLIC_API_BASE: apiBase,
    NEXT_PUBLIC_AUTH_ENABLED: authStr,
    // Read at request time by web/proxy.ts to forward /api/* and /ws/*.
    DEEPTUTOR_API_BASE_URL: backendUrl,
    DEEPTUTOR_AUTH_ENABLED: authStr,
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8:replace",
  };
}

async function startSidecars(): Promise<{ backendUrl: string; frontendUrl: string }> {
  setSplashStatus("Initializing configuration…");
  const boot = await runBootstrap();

  setSplashStatus("Resolving ports…");
  const desiredBackend = boot.settings.backend_port ?? DEFAULT_BACKEND_PORT;
  const desiredFrontend = boot.settings.frontend_port ?? DEFAULT_FRONTEND_PORT;
  const backendPort = await resolvePort(desiredBackend);
  const frontendPort = await resolvePort(desiredFrontend);
  if (backendPort !== desiredBackend || frontendPort !== desiredFrontend) {
    log(
      `Port fallback: backend ${desiredBackend}->${backendPort}, frontend ${desiredFrontend}->${frontendPort}`,
    );
    persistPorts(backendPort, frontendPort);
  }

  const authEnabled = !!boot.settings.auth_enabled;
  const apiBase = `http://localhost:${backendPort}`;

  // Stage (and patch) the web cache for this api_base/auth combo.
  setSplashStatus("Preparing web UI…");
  const webDir = stageWebCache(apiBase, authEnabled);

  const env = buildDesktopEnv(boot.env, { backendPort, frontendPort, authEnabled });

  // ---- Backend --------------------------------------------------------------
  setSplashStatus("Starting backend…");
  const python = boot.pythonExecutable || pythonExecutable();
  backend = new Sidecar({
    name: "backend",
    cmd: python,
    args: [
      "-m",
      "uvicorn",
      "deeptutor.api.main:app",
      "--host",
      "127.0.0.1",
      "--port",
      String(backendPort),
      "--log-level",
      "info",
      "--no-access-log",
    ],
    cwd: userDataHome(),
    env,
  });
  backend.spawn();

  const backendUrl = `http://127.0.0.1:${backendPort}`;
  setSplashStatus("Waiting for backend…");
  await waitForHttp(`${backendUrl}/`, {
    timeoutMs: BACKEND_READY_TIMEOUT_MS,
    shouldStop: () => quitting,
  });

  // ---- Frontend -------------------------------------------------------------
  setSplashStatus("Starting web UI…");
  const node = nodeExecutable();
  if (!fs.existsSync(node)) {
    throw new Error(`Bundled Node not found at ${node}.`);
  }
  const serverJs = path.join(webDir, "server.js");
  if (!fs.existsSync(serverJs)) {
    throw new Error(`server.js not found in staged web cache at ${webDir}.`);
  }
  frontend = new Sidecar({
    name: "frontend",
    cmd: node,
    args: [serverJs],
    cwd: webDir,
    env,
  });
  frontend.spawn();

  const frontendUrl = `http://127.0.0.1:${frontendPort}`;
  setSplashStatus("Waiting for web UI…");
  await waitForHttp(`${frontendUrl}/`, {
    timeoutMs: FRONTEND_READY_TIMEOUT_MS,
    shouldStop: () => quitting,
  });

  // Next.js standalone listens on HOSTNAME/PORT; browser connects via localhost.
  return { backendUrl, frontendUrl: `http://localhost:${frontendPort}` };
}

function createMainWindow(frontendUrl: string): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    backgroundColor: "#0f172a",
    title: "DeepTutor",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Hide the default menu bar (keep accelerators working via accelerator table).
  Menu.setApplicationMenu(null);

  mainWindow.loadURL(frontendUrl);
  mainWindow.once("ready-to-show", () => {
    closeSplash();
    mainWindow?.show();
    mainWindow?.focus();
  });

  // Open external links in the system browser, not a new Electron window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://localhost") || url.startsWith("http://127.0.0.1")) {
      return { action: "allow" };
    }
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function showErrorAndQuit(message: string): void {
  log(`FATAL: ${message}`);
  // Surface a minimal error in the splash window so the user sees something.
  setSplashStatus(`Failed to start: ${message}`);
  // Give the user a few seconds to read it, then quit.
  setTimeout(() => {
    app.quit();
  }, 8000);
}

async function bootApp(): Promise<void> {
  createSplash("Starting DeepTutor…");
  try {
    const { frontendUrl } = await startSidecars();
    createMainWindow(frontendUrl);
  } catch (err) {
    showErrorAndQuit((err as Error).message);
  }
}

async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  quitting = true;
  // Tear down frontend first (it depends on the backend), then backend.
  if (frontend) {
    await frontend.terminate();
    frontend = null;
  }
  if (backend) {
    await backend.terminate();
    backend = null;
  }
}

// ---- App lifecycle -----------------------------------------------------------

app.whenReady().then(() => {
  bootApp();
});

// Quit when all windows are closed (single-window desktop app).
app.on("window-all-closed", () => {
  // On macOS we still quit — the app's state lives in the sidecars, not the dock.
  app.quit();
});

app.on("before-quit", async (event) => {
  // Run async shutdown once, then re-issue quit. Subsequent fires fall through
  // (shuttingDown guards re-entry) so the app can actually terminate.
  if (!shuttingDown && (backend || frontend)) {
    event.preventDefault();
    await shutdown();
    app.quit();
  }
});

// Last-resort synchronous kill in case before-quit's async path is skipped.
process.on("exit", () => {
  for (const proc of [frontend, backend]) {
    if (proc?.pid) {
      try {
        process.kill(proc.pid);
      } catch {
        // best effort
      }
    }
  }
});
