# DeepTutor Desktop

An Electron shell that bundles a relocatable CPython runtime, a standalone
Node.js, and the DeepTutor Next.js web UI into a single double-clickable
desktop app — no system Python, Node, or terminal required.

This directory is the **desktop packaging layer**. It does **not** modify the
core DeepTutor Python package; it reuses DeepTutor's own configuration and
launch mechanisms, only replacing `deeptutor start`'s process orchestration
with an Electron main process.

---

## How it works

```
┌──────────────────────────────────────────────────────────────┐
│  DeepTutor.app  (Electron)                                   │
│                                                              │
│  Main process (src/main.ts)                                  │
│    1. bootstrap.py  → init DEEPTUTOR_HOME, render env        │
│    2. pick free ports (127.0.0.1)                            │
│    3. stage + patch web cache                                │
│    4. spawn backend  ──► uvicorn deeptutor.api.main:app      │
│    5. spawn frontend ──► node server.js  (Next.js standalone) │
│    6. BrowserWindow ──► http://localhost:<frontend_port>     │
│                                                              │
│  Bundled sidecars (in Resources/, outside app.asar):         │
│    python/   ← python-build-standalone + deeptutor installed │
│    node/     ← Node.js LTS distribution                     │
│    web/      ← Next.js standalone build (placeholder patch) │
└──────────────────────────────────────────────────────────────┘
```

**Why bypass `launcher.start()`?** The launcher hardcodes `0.0.0.0` binding
(`launcher.py:817,836`) and `raise SystemExit` on a busy port when not a TTY
(`launcher.py:398-400`) — both unsuitable for a GUI-spawned process. The
desktop shell reimplements just the orchestration, but **reuses** DeepTutor's
`render_environment()` (via `bootstrap.py`) so the env contract stays in one
place.

### What's bundled vs. installed at runtime

| Component        | Bundled in app | Notes                                              |
| ---------------- | -------------- | -------------------------------------------------- |
| Python 3.12      | ✅             | python-build-standalone (relocatable, no install)  |
| DeepTutor (core) | ✅             | pip-installed into Python's site-packages          |
| faiss / PyMuPDF  | ✅             | prebuilt wheels pulled by pip                      |
| Node.js 22 LTS   | ✅             | runs `server.js`                                   |
| Next.js web      | ✅             | standalone build, placeholder-patched per run      |
| LLM API keys     | ❌             | configured in-app via Settings                     |
| manim / MinerU   | ❌             | optional extras, not bundled (graceful "unavailable") |

### Where user data lives

`DEEPTUTOR_HOME` is set to the OS-standard per-user app-data directory:

- macOS:   `~/Library/Application Support/DeepTutor`
- Windows: `%APPDATA%\DeepTutor`
- Linux:   `~/.config/DeepTutor`

All knowledge bases, settings, chat history, and logs land under
`<DEEPTUTOR_HOME>/data/user/`.

---

## Build

> Builds are **per-platform** — run the build on the target OS. Cross-compile
> is not supported (native wheels like faiss/PyMuPDF must match the host).

### Prerequisites

- Node.js 18+ and npm (for running the build scripts and electron-builder)
- Python 3.11+ on PATH (only used to run `prepare_web_package.py`)
- ~2 GB free disk space for the build artifacts
- On the repo: `web/node_modules` is optional — the web build installs it if missing

### One-shot build

```bash
cd desktop
npm install            # install electron, electron-builder, tsx, typescript
npm run build          # build python + node + web sidecars, then package the app
```

Output: `desktop/dist/DeepTutor-<version>-<platform>-<arch>.{dmg,exe,AppImage}`.

### Step-by-step (faster iteration)

```bash
npm run build:sidecars # build python/node/web into desktop/build/, skip packaging
npm run dev            # compile TS + launch unpacked Electron against build/
npm run build:app      # package what's in desktop/build/ into an installer
```

Individual sidecar builds (each caches on re-run via a `.deeptutor-desktop-built`
marker):

```bash
npm run build:python   # ~1 GB download (CPython + all of deeptutor's deps)
npm run build:node     # ~40 MB
npm run build:web      # runs next build + prepare_web_package.py
```

### Configuring versions

Edit the version constants at the top of the build scripts:

- `desktop/scripts/build-python.ts` — `PYTHON_VERSION`, `PYTHON_BUILD_DATE`
- `desktop/scripts/build-node.ts` — `NODE_VERSION`

---

## Run (dev)

```bash
cd desktop
npm run build:sidecars   # first time only
npm run dev              # launches Electron pointing at desktop/build/
```

Dev mode resolves the bundled sidecars from `desktop/build/` instead of the
packaged `Resources/` directory (see `src/paths.ts`).

---

## First run as an end user

1. Open the app. A splash window shows startup progress.
2. Once the web UI loads, open **Settings → Providers** and configure an LLM
   provider (e.g. OpenAI) with an API key. Keys are stored in
   `model_catalog.json` under `DEEPTUTOR_HOME`, **not** in environment
   variables.
3. Start chatting.

### Troubleshooting

- **"Bundled Python not found"** — the app is incomplete; rebuild with
  `npm run build:python`.
- **App won't start, port stuck** — the shell auto-picks a free port near 8001/
  3782; if both ranges are saturated, free one. Sidecar stdout/stderr is logged
  to `<DEEPTUTOR_HOME>/logs/desktop-sidecar.log`.
- **macOS "unidentified developer"** — unsigned builds must be opened via
  right-click → Open (or `xattr -dr com.apple.quarantine /Applications/DeepTutor.app`).
  Code signing + notarization is a planned follow-up.

---

## Architecture decisions

See the commit that introduced this directory and `AGENTS.md` for the broader
DeepTutor architecture. Key invariants the desktop shell relies on:

1. **`DEEPTUTOR_HOME`** drives all path resolution (`deeptutor/runtime/home.py:12`);
   setting it explicitly sidesteps the CWD-relative default.
2. **Settings live in JSON** (`data/user/settings/*.json`), not `.env`
   (`runtime_settings.py` docstring) — so the desktop wrapper only needs to
   seed the home dir and let DeepTutor bootstrap its own config.
3. **`NEXT_PUBLIC_*` are build-time inlined** (`web/next.config.js:78-85`); the
   release build bakes placeholder sentinels that `src/web-cache.ts` rewrites
   at run time (mirroring `launcher.py:497`).
4. **`web/proxy.ts` reads `DEEPTUTOR_API_BASE_URL` at request time**, so the
   frontend→backend proxy only needs the env set on the `server.js` process.

## File map

| Path                          | Purpose                                            |
| ----------------------------- | -------------------------------------------------- |
| `src/main.ts`                 | Electron main: orchestration, windows, lifecycle   |
| `src/paths.ts`                | Cross-platform sidecar path resolution             |
| `src/ports.ts`                | Free-port discovery (mirrors `_suggest_free_port`) |
| `src/web-cache.ts`            | Stage + placeholder-patch Next.js standalone       |
| `src/sidecar.ts`              | spawn / health-check / terminate                   |
| `src/splash.ts`               | Startup progress window                            |
| `resources/bootstrap.py`      | Python-side init + env render (single source)      |
| `scripts/build-python.ts`     | Download python-build-standalone, install deeptutor|
| `scripts/build-node.ts`       | Download Node.js LTS                               |
| `scripts/build-web.ts`        | Build + stage Next.js standalone with placeholders |
| `scripts/build.ts`            | Orchestrate sidecar builds + packaging             |
| `electron-builder.yml`        | Packaging config (extraResources, targets)         |
