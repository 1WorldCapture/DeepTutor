/**
 * Download a standalone Node.js binary distribution and extract it to
 * desktop/build/node/. The Next.js standalone server.js is run by this Node,
 * separate from Electron's bundled runtime (avoiding ABI/version mismatches).
 *
 * Output layout:
 *   desktop/build/node/
 *     bin/node                (macOS / Linux)
 *     node.exe                (Windows)
 *
 * Node dist tarballs already extract as "node-vX.Y.Z-<target>/" — we flatten
 * that top-level dir so the layout matches paths.ts's expectations.
 */

import { existsSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import {
  BUILD_DIR,
  detectTargets,
  downloadFile,
  ensureEmptyDir,
  extractTarGz,
  extractZip,
  log,
  PlatformTargets,
  rmrf,
  TMP_DIR,
  withProgress,
} from "./_shared";

const NODE_VERSION = "v22.11.0"; // LTS

function nodeArchiveName(targets: PlatformTargets): string {
  return `node-${NODE_VERSION}-${targets.nodeTarget}${
    targets.archiveExt === ".zip" ? ".zip" : ".tar.gz"
  }`;
}

function nodeArchiveUrl(targets: PlatformTargets): string {
  return `https://nodejs.org/dist/${NODE_VERSION}/${nodeArchiveName(targets)}`;
}

function flattenExtractedTopLevel(buildDir: string): void {
  // The Node dist extracts a single top-level dir; flatten its contents.
  const nodeBuildDir = path.join(buildDir, "node");
  const listing = fs
    .readdirSync(nodeBuildDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith("node-"));
  if (listing.length !== 1) {
    throw new Error(
      `Expected exactly one node-v* dir inside ${nodeBuildDir}, found: ${listing.map((l) => l.name).join(", ") || "none"}`,
    );
  }
  const topDir = path.join(nodeBuildDir, listing[0].name);
  for (const entry of fs.readdirSync(topDir)) {
    renameSync(path.join(topDir, entry), path.join(nodeBuildDir, entry));
  }
  rmSync(topDir, { recursive: true, force: true });
}

async function main(): Promise<void> {
  const targets = detectTargets();
  log(`Node: ${NODE_VERSION} (${targets.nodeTarget})`);

  const nodeDir = path.join(BUILD_DIR, "node");
  const nodeBinary =
    process.platform === "win32"
      ? path.join(nodeDir, "node.exe")
      : path.join(nodeDir, "bin", "node");

  if (existsSync(nodeBinary) && existsSync(path.join(nodeDir, ".deeptutor-desktop-built"))) {
    log(`Node already built at ${nodeDir}, skipping`);
    return;
  }

  const url = nodeArchiveUrl(targets);
  const archivePath = path.join(TMP_DIR, nodeArchiveName(targets));
  log(`Downloading ${url}`);
  await downloadFile(url, archivePath, withProgress("node download"));

  log(`Extracting to ${nodeDir}`);
  ensureEmptyDir(nodeDir);
  if (targets.archiveExt === ".zip") {
    await extractZip(archivePath, nodeDir);
  } else {
    // Extract into nodeDir; the tarball has a single top-level "node-v*/" dir.
    await extractTarGz(archivePath, nodeDir);
  }
  flattenExtractedTopLevel(BUILD_DIR);
  rmrf(archivePath);

  if (!existsSync(nodeBinary)) {
    throw new Error(`node binary not found at ${nodeBinary} after extract`);
  }

  // Verify it runs and print its version.
  const { run } = await import("./_shared");
  await run(nodeBinary, ["--version"], process.cwd());

  fs.writeFileSync(
    path.join(nodeDir, ".deeptutor-desktop-built"),
    JSON.stringify({ node: NODE_VERSION, target: targets.nodeTarget, builtAt: new Date().toISOString() }, null, 2),
  );
  log("Node build complete");
}

main().catch((err) => {
  log(`FAILED: ${(err as Error).message}`);
  process.exit(1);
});
