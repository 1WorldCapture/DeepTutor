/**
 * Download a relocatable CPython from astral-sh/python-build-standalone, install
 * DeepTutor (core, no optional extras) into its site-packages, then prune the
 * heavy caches that don't belong in a redistributable bundle.
 *
 * Output layout (consumed by paths.ts at runtime):
 *   desktop/build/python/         ← install_only tarball extracts as "python/"
 *     bin/python, lib/python3.12/site-packages/...
 *
 * The install_only flavor is already relocatable (python-build-standalone
 * patches PYTHONHOME to be derived from the executable path), so no venv is
 * needed — we install straight into the interpreter's own site-packages.
 */

import { existsSync } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import {
  BUILD_DIR,
  DESKTOP_ROOT,
  detectTargets,
  downloadFile,
  ensureEmptyDir,
  extractTarGz,
  extractZip,
  humanSize,
  log,
  PlatformTargets,
  rmrf,
  run,
  TMP_DIR,
  withProgress,
} from "./_shared";

// Bump this when targeting a newer patch release. install_only builds are
// published per-day; we pin a recent stable date for reproducibility.
const PYTHON_VERSION = "3.12.13";
const PYTHON_BUILD_DATE = "20260623";
const PBS_RELEASE_TAG = PYTHON_BUILD_DATE;

const PYTHON_CACHE_KEY = `${PYTHON_VERSION}+${PYTHON_BUILD_DATE}`;

/** Resolve to the python-build-standalone download URL for the current host. */
function pythonArchiveUrl(targets: PlatformTargets): string {
  const buildFlavor =
    process.platform === "win32"
      ? "install_only"
      : "install_only";
  const filename = `cpython-${PYTHON_VERSION}+${PYTHON_BUILD_DATE}-${targets.pythonTarget}-${buildFlavor}.tar.gz`;
  return `https://github.com/indygreg/python-build-standalone/releases/download/${PBS_RELEASE_TAG}/${filename}`;
}

function pythonBinary(buildDir: string): string {
  return process.platform === "win32"
    ? path.join(buildDir, "python", "python.exe")
    : path.join(buildDir, "python", "bin", "python");
}

async function fetchPython(targets: PlatformTargets): Promise<void> {
  const url = pythonArchiveUrl(targets);
  const archiveName = path.basename(new URL(url).pathname);
  const archivePath = path.join(TMP_DIR, archiveName);
  const pythonDir = path.join(BUILD_DIR, "python");

  if (
    existsSync(pythonBinary(BUILD_DIR)) &&
    existsSync(path.join(pythonDir, ".deeptutor-desktop-built"))
  ) {
    log(`Python already built at ${pythonDir}, skipping download`);
    return;
  }

  log(`Downloading ${url}`);
  await downloadFile(url, archivePath, withProgress("python download"));

  log(`Extracting to ${pythonDir}`);
  ensureEmptyDir(pythonDir);
  if (targets.archiveExt === ".zip") {
    await extractZip(archivePath, BUILD_DIR);
  } else {
    // tarball extracts as "python/" at BUILD_DIR root.
    await extractTarGz(archivePath, BUILD_DIR);
  }
  // Some tarballs extract as "python/" — normalize so BUILD_DIR/python exists.
  const candidate = path.join(BUILD_DIR, "python");
  if (!existsSync(candidate)) {
    throw new Error(`Expected "python/" directory after extract in ${BUILD_DIR}`);
  }
  rmrf(archivePath);
}

async function pip(python: string, args: string[]): Promise<void> {
  // platform-native pip; inherit stdio so install progress is visible.
  const pipArgs = ["-m", "pip", ...args];
  await run(python, pipArgs, process.cwd(), {
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PIP_NO_INPUT: "1",
  });
}

async function installDeeptutor(python: string): Promise<void> {
  log("Upgrading pip / setuptools / wheel");
  await pip(python, ["install", "--upgrade", "pip", "setuptools", "wheel"]);

  // Install the core deeptutor package. If a source checkout of deeptutor is
  // present at the repo root, prefer it (editable) so local changes are picked
  // up; otherwise pull the published wheel from PyPI.
  const repoSource = path.join(DESKTOP_ROOT, "..");
  const hasSource =
    existsSync(path.join(repoSource, "pyproject.toml")) &&
    existsSync(path.join(repoSource, "deeptutor", "__init__.py"));
  if (hasSource) {
    log(`Installing deeptutor from source: ${repoSource}`);
    await pip(python, ["install", repoSource]);
  } else {
    log("Installing deeptutor from PyPI");
    await pip(python, ["install", "deeptutor"]);
  }

  // Verify import works (catches ABI/library issues early). Import from a
  // neutral CWD so the repo source doesn't shadow the installed copy, and read
  // __version__ from its actual location (deeptutor/__version__.py).
  log("Verifying deeptutor import");
  await run(
    python,
    ["-c", "from deeptutor.__version__ import __version__; print('deeptutor', __version__)"],
    require("node:os").tmpdir(),
  );
}

/** Remove __pycache__, tests, static type-check artifacts to slim the bundle. */
function pruneSitePackages(pythonDir: string): void {
  const sitePackages = findSitePackages(pythonDir);
  if (!sitePackages) {
    log("site-packages not found, skipping prune");
    return;
  }
  let removed = 0;
  const prune = (entryName: string, predicate: (full: string) => boolean): void => {
    const walk = (dir: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (predicate(entry.name) || (entry.isDirectory() && predicate(full))) {
          rmrf(full);
          removed++;
          continue;
        }
        if (entry.isDirectory()) walk(full);
      }
    };
    walk(sitePackages);
    log(`Pruned ${removed} ${entryName} entries under ${sitePackages}`);
    removed = 0;
  };

  prune("__pycache__", (name) => name === "__pycache__");
  prune("tests", (name) => name === "tests" || name === "test");
  prune(".pyc", (name) => name.endsWith(".pyc"));
  prune("type stubs", (name) => name.endsWith(".pyi.typed") && false);
}

function findSitePackages(pythonDir: string): string | null {
  const libBase = process.platform === "win32" ? pythonDir : path.join(pythonDir, "lib");
  if (!existsSync(libBase)) return null;
  if (process.platform === "win32") {
    const candidate = path.join(libBase, "site-packages");
    return existsSync(candidate) ? candidate : null;
  }
  for (const entry of fs.readdirSync(libBase, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith("python")) {
      const candidate = path.join(libBase, entry.name, "site-packages");
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

async function main(): Promise<void> {
  const targets = detectTargets();
  log(`Platform targets: ${JSON.stringify(targets)}`);
  log(`Python: ${PYTHON_CACHE_KEY}`);

  await fetchPython(targets);
  const python = pythonBinary(BUILD_DIR);
  if (!existsSync(python)) {
    throw new Error(`Python binary not found at ${python} after extract`);
  }
  log(`Python interpreter: ${python}`);
  await run(python, ["--version"], process.cwd());

  await installDeeptutor(python);
  pruneSitePackages(path.join(BUILD_DIR, "python"));

  // Write a build marker so re-runs skip the slow download step.
  fs.writeFileSync(
    path.join(BUILD_DIR, "python", ".deeptutor-desktop-built"),
    JSON.stringify(
      { python: PYTHON_CACHE_KEY, target: targets.pythonTarget, builtAt: new Date().toISOString() },
      null,
      2,
    ),
  );
  log("Python build complete");
}

main().catch((err) => {
  log(`FAILED: ${(err as Error).message}`);
  process.exit(1);
});
