/**
 * Build the DeepTutor web (Next.js) standalone bundle with the release-time
 * placeholder env vars, then stage the output into desktop/build/web/.
 *
 * This reproduces the exact recipe from
 * ``.github/workflows/pypi-release.yml:112-116``:
 *   env NEXT_PUBLIC_API_BASE=__NEXT_PUBLIC_API_BASE_PLACEHOLDER__
 *       NEXT_PUBLIC_AUTH_ENABLED=__NEXT_PUBLIC_AUTH_ENABLED_PLACEHOLDER__
 *     python scripts/prepare_web_package.py
 *
 * The placeholder values are then rewritten at install/run time by
 * src/web-cache.ts (mirroring _patch_packaged_web_placeholders in launcher.py).
 *
 * Prerequisite: ``web/`` must have its npm dependencies installed and built
 * from source (this script calls prepare_web_package.py which runs ``npm run
 * build`` itself, but requires node_modules to already be present).
 */

import fs from "node:fs";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  BUILD_DIR,
  REPO_ROOT,
  ensureEmptyDir,
  log,
  rmrf,
  run,
} from "./_shared";

const PLACEHOLDER_API_BASE = "__NEXT_PUBLIC_API_BASE_PLACEHOLDER__";
const PLACEHOLDER_AUTH_ENABLED = "__NEXT_PUBLIC_AUTH_ENABLED_PLACEHOLDER__";

function copyTree(src: string, dest: string): void {
  const { mkdirSync, readdirSync, statSync, copyFileSync, symlinkSync, readlinkSync } =
    require("node:fs") as typeof import("node:fs");
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        symlinkSync(readlinkSync(s), d);
      } catch {
        const real = statSync(s);
        if (real.isDirectory()) copyTree(s, d);
        else copyFileSync(s, d);
      }
    } else if (entry.isDirectory()) {
      copyTree(s, d);
    } else if (entry.isFile()) {
      copyFileSync(s, d);
    }
  }
}

/**
 * Resolve which Python interpreter to use for running prepare_web_package.py.
 *
 * Prefer the bundled relocatable Python (desktop/build/python/) so the build is
 * self-contained — no dependency on a system Python being installed. Fall back
 * to PATH lookup (python3 / python) if the bundled interpreter isn't present
 * yet (e.g. running build:web standalone before build:python).
 */
function resolveBuildPython(): string {
  const os = require("node:os") as typeof import("node:os");
  const candidates = [
    path.join(__dirname, "..", "build", "python", "bin", "python"),
    path.join(__dirname, "..", "build", "python", "python.exe"), // Windows
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      log(`Using bundled Python: ${candidate}`);
      return candidate;
    }
  }
  // Fallback to system python.
  const sysPython =
    process.platform === "win32" ? "python.exe" : "python3";
  log(`Bundled Python not found, falling back to system '${sysPython}'`);
  return sysPython;
}

async function main(): Promise<void> {
  const prepareScript = path.join(REPO_ROOT, "scripts", "prepare_web_package.py");
  const webDir = path.join(REPO_ROOT, "web");
  const packageDir = path.join(REPO_ROOT, "deeptutor_web");

  if (!existsSync(prepareScript)) {
    throw new Error(`prepare_web_package.py not found at ${prepareScript}`);
  }
  if (!existsSync(path.join(webDir, "package.json"))) {
    throw new Error(
      `web/ not found at ${webDir}. The repo must be the full DeepTutor checkout.`,
    );
  }

  // Ensure web/ has node_modules so prepare_web_package.py's `npm run build` works.
  if (!existsSync(path.join(webDir, "node_modules"))) {
    log("Installing web/ dependencies (npm install)…");
    await run("npm", ["install"], webDir);
  } else {
    log("web/node_modules present, skipping npm install");
  }

  const buildPython = resolveBuildPython();

  // Run the upstream packaging script with the placeholder env vars. It will
  // run `npm run build` and copy the standalone output into deeptutor_web/.
  log("Running prepare_web_package.py with placeholder env vars");
  await run(
    buildPython,
    [prepareScript],
    REPO_ROOT,
    {
      NEXT_PUBLIC_API_BASE: PLACEHOLDER_API_BASE,
      NEXT_PUBLIC_AUTH_ENABLED: PLACEHOLDER_AUTH_ENABLED,
    },
  );

  const serverJs = path.join(packageDir, "server.js");
  if (!existsSync(serverJs)) {
    throw new Error(
      `prepare_web_package.py did not produce ${serverJs}. Check build output above.`,
    );
  }

  // Stage into desktop/build/web (clear it first). desktop/build/web is the
  // copy the Electron app actually ships — deeptutor_web/ is only an
  // intermediate landing spot populated by prepare_web_package.py.
  const destDir = path.join(BUILD_DIR, "web");
  log(`Staging web bundle to ${destDir}`);
  ensureEmptyDir(destDir);
  copyTree(packageDir, destDir);

  // Sanity-check the placeholders actually made it into the bundle.
  const { readFileSync } = await import("node:fs");
  const sample = readFileSync(path.join(destDir, "server.js"), "utf8");
  if (sample.includes(PLACEHOLDER_API_BASE) || sample.includes(PLACEHOLDER_AUTH_ENABLED)) {
    log("Confirmed placeholder tokens present in staged server.js");
  } else {
    log(
      "WARNING: placeholder tokens not found in server.js — the bundle may have been built with real values.",
    );
  }

  // Clean up the intermediate artifacts that prepare_web_package.py dropped
  // into the source tree. deeptutor_web/ is tracked in git as empty (only
  // __init__.py); leaving server.js / .next / node_modules / BUILD_INFO /
  // package.json there would pollute `git status`. The desktop app ships from
  // desktop/build/web, so these intermediate files are no longer needed.
  log("Cleaning intermediate artifacts from deeptutor_web/");
  for (const entry of fs.readdirSync(packageDir, { withFileTypes: true })) {
    // Keep __init__.py — it's the only git-tracked file and the marker that
    // the package exists.
    if (entry.name === "__init__.py") continue;
    rmrf(path.join(packageDir, entry.name));
  }

  log("Web build complete");
}

main().catch((err) => {
  log(`FAILED: ${(err as Error).message}`);
  process.exit(1);
});
