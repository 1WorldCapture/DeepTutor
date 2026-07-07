/**
 * Orchestrate the sidecar builds (Python + Node + Web), then hand off to
 * electron-builder to produce the packaged app.
 *
 * Run on the target platform — each platform produces its own artifact.
 *   node scripts/build.ts         # build sidecars only
 *   node scripts/build.ts --app   # build sidecars AND package the app
 */

import { BUILD_DIR, dirSize, humanSize, log } from "./_shared";
import { run } from "./_shared";
import path from "node:path";

async function buildPython(): Promise<void> {
  log("=== Building Python sidecar ===");
  await run("npx", ["tsx", "scripts/build-python.ts"], path.resolve(__dirname, ".."));
}

async function buildNode(): Promise<void> {
  log("=== Building Node sidecar ===");
  await run("npx", ["tsx", "scripts/build-node.ts"], path.resolve(__dirname, ".."));
}

async function buildWeb(): Promise<void> {
  log("=== Building Web sidecar ===");
  await run("npx", ["tsx", "scripts/build-web.ts"], path.resolve(__dirname, ".."));
}

async function packageApp(): Promise<void> {
  log("=== Compiling TypeScript ===");
  await run("npx", ["tsc", "-p", "tsconfig.json"], path.resolve(__dirname, ".."));
  log("=== Packaging app (electron-builder) ===");
  await run("npx", ["electron-builder"], path.resolve(__dirname, ".."));
}

async function main(): Promise<void> {
  const wantApp = process.argv.includes("--app");
  await buildPython();
  await buildNode();
  await buildWeb();

  log(
    `Sidecar build artifacts total size: ${humanSize(dirSize(BUILD_DIR))} (${BUILD_DIR})`,
  );

  if (wantApp) {
    await packageApp();
    log("Done. Packaged app is in desktop/dist/");
  } else {
    log(
      "Sidecars built. Run `npm run build:app` to package, or `npm run dev` to launch in dev mode.",
    );
  }
}

main().catch((err) => {
  log(`FAILED: ${(err as Error).message}`);
  process.exit(1);
});
