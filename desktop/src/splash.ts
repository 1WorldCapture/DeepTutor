/**
 * Lightweight startup splash window. Shows progress text while the backend and
 * frontend sidecars boot, then is replaced by the main BrowserWindow.
 *
 * Uses a data: URL so no extra HTML asset is needed.
 */

import { BrowserWindow } from "electron";

let splash: BrowserWindow | null = null;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function createSplash(status = "Starting DeepTutor…"): BrowserWindow {
  splash = new BrowserWindow({
    width: 440,
    height: 240,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    center: true,
    show: true,
    alwaysOnTop: false,
    backgroundColor: "#0f172a",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  splash.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(renderHtml(status)));
  return splash;
}

export function setSplashStatus(status: string): void {
  if (!splash || splash.isDestroyed()) return;
  splash.webContents.executeJavaScript(
    `document.getElementById('status').textContent = ${JSON.stringify(status)};`,
  );
}

export function closeSplash(): void {
  if (splash && !splash.isDestroyed()) {
    splash.close();
  }
  splash = null;
}

function renderHtml(status: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>DeepTutor</title>
<style>
  html, body { margin: 0; height: 100%; background: #0f172a; color: #e2e8f0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  .wrap { display: flex; flex-direction: column; align-items: center; justify-content: center;
    height: 100%; gap: 18px; user-select: none; -webkit-app-region: drag; }
  .title { font-size: 22px; font-weight: 600; letter-spacing: 0.5px; }
  .spinner { width: 28px; height: 28px; border: 3px solid rgba(148,163,184,0.25);
    border-top-color: #38bdf8; border-radius: 50%; animation: spin 0.9s linear infinite; }
  #status { font-size: 12px; color: #94a3b8; min-height: 16px; text-align: center;
    padding: 0 24px; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
</head>
<body>
  <div class="wrap">
    <div class="title">DeepTutor</div>
    <div class="spinner"></div>
    <div id="status">${escapeHtml(status)}</div>
  </div>
</body>
</html>`;
}
