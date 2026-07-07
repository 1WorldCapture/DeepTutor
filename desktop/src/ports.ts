/**
 * Free-port discovery — mirrors DeepTutor's ``_suggest_free_port``
 * (``launcher.py:261``) and ``_port_accepts_connection`` (``launcher.py:174``).
 *
 * Used so the desktop shell never hits the launcher's non-TTY ``SystemExit``
 * path (``launcher.py:398-400``) when the default port is busy.
 */

import net from "node:net";

/** True if something is already listening on ``port`` at 127.0.0.1. */
export function portAcceptsConnection(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const cleanup = () => {
      socket.removeAllListeners();
      socket.destroy();
    };
    socket.once("connect", () => {
      cleanup();
      resolve(true);
    });
    socket.once("error", () => {
      cleanup();
      resolve(false);
    });
    socket.once("timeout", () => {
      cleanup();
      resolve(false);
    });
    socket.setTimeout(400);
    socket.connect(port, "127.0.0.1");
  });
}

/** True if ``port`` is free (nothing listening on 127.0.0.1). */
export async function isPortFree(port: number): Promise<boolean> {
  return !(await portAcceptsConnection(port));
}

/**
 * Find a free port near ``preferred``. Scans ``[preferred, preferred+maxScan)``
 * and returns the first free one, falling back to an OS-assigned port
 * (port 0 bind) if that whole range is busy.
 */
export async function suggestFreePort(
  preferred: number,
  maxScan = 200,
): Promise<number> {
  for (let offset = 0; offset < maxScan; offset++) {
    const candidate = preferred + offset;
    if (candidate > 65535) break;
    if (await isPortFree(candidate)) {
      return candidate;
    }
  }
  // Last resort: ask the OS for an ephemeral port.
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Resolve a usable port: prefer the configured one if free, otherwise pick the
 * nearest free port. Returns the chosen port (caller persists it if changed).
 */
export async function resolvePort(
  preferred: number,
  maxScan = 200,
): Promise<number> {
  if (await isPortFree(preferred)) {
    return preferred;
  }
  return suggestFreePort(preferred, maxScan);
}
