"""DeepTutor desktop bootstrap helper.

Run once by the Electron main process at startup to:

1. Initialize the per-user ``DEEPTUTOR_HOME`` directory tree
   (``data/user/{settings,workspace,...}`` + default JSON/YAML).
2. Ensure all runtime settings files exist with their default values.
3. Export the resolved settings into the process environment.
4. Emit a single JSON object on stdout describing the resolved runtime so the
   Electron shell can spawn the backend / frontend sidecars with the right
   environment and ports.

This is the *single source of truth* for the env contract — the Electron side
never hand-replicates ``render_environment()``. It only adds the few keys that
are desktop-specific (loopback host, PORT/HOSTNAME for the Next server, etc.).

Usage::

    python bootstrap.py --home <path>

Output (one JSON object on stdout, line-delimited for streaming logs):

    {"event": "log", "level": "info", "message": "..."}     # optional, streamed
    {"event": "ready", "home": "...", "env": {...}, "settings": {...}}

Exit code 0 on success, non-zero on failure (error JSON on stdout/stderr).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import traceback
from pathlib import Path


def _emit(payload: dict) -> None:
    """Write one JSON object to stdout and flush (so Electron can stream-read)."""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))
    sys.stdout.write("\n")
    sys.stdout.flush()


def _log(message: str, level: str = "info") -> None:
    _emit({"event": "log", "level": level, "message": message})


def _fail(message: str, detail: str | None = None) -> None:
    _emit({"event": "error", "message": message, "detail": detail})
    sys.exit(1)


def main() -> int:
    parser = argparse.ArgumentParser(description="DeepTutor desktop bootstrap.")
    parser.add_argument(
        "--home",
        required=True,
        help="Path to DEEPTUTOR_HOME (per-user app data directory).",
    )
    args = parser.parse_args()

    home = Path(args.home).expanduser().resolve()
    try:
        home.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        _fail(f"Cannot create DEEPTUTOR_HOME at {home}: {exc}")
        return 1

    # ``get_runtime_home`` reads DEEPTUTOR_HOME at import/call time, so it must
    # be set before importing any deeptutor module that touches PathService.
    os.environ["DEEPTUTOR_HOME"] = str(home)

    _log(f"Bootstrapping DeepTutor home: {home}")

    try:
        # Reset cached singletons is unnecessary on a fresh process, but the
        # launcher does it defensively — we mirror that habit by importing the
        # reset helper. These imports also trigger first-time settings init.
        from deeptutor.runtime.home import get_runtime_home
        from deeptutor.services.config import (
            ensure_runtime_settings_files,
            export_runtime_settings_to_env,
            load_auth_settings,
        )
        from deeptutor.services.config.runtime_settings import (
            RuntimeSettingsService,
            get_runtime_settings_service,
        )
        from deeptutor.services.setup.init import init_user_directories
    except Exception as exc:  # pragma: no cover - import failure
        _fail(
            "Failed to import DeepTutor modules. The bundled Python may be "
            "missing the deeptutor package.",
            detail="".join(traceback.format_exception(exc)),
        )
        return 1

    try:
        resolved_home = get_runtime_home()
        _log(f"Resolved runtime home: {resolved_home}")

        # 1. Create data/user/{settings,workspace,...} + essential settings.
        init_user_directories(resolved_home)
        _log("Initialized user directories")

        # 2. Ensure ALL settings JSON files exist with defaults (system.json,
        #    auth.json, model_catalog.json, integrations.json, ...).
        ensure_runtime_settings_files()
        _log("Ensured runtime settings files")

        # 3. Render settings into os.environ so subprocesses inherit them, and
        #    capture the rendered dict to hand back to Electron.
        rendered_env = export_runtime_settings_to_env(overwrite=True)
        _log("Rendered runtime settings to environment")

        # 4. Read back the resolved settings the Electron side needs to make
        #    decisions (ports, auth). Use the service's own loaders so we match
        #    exactly what the backend will see.
        service: RuntimeSettingsService = get_runtime_settings_service()
        system = service.load_system()
        auth = load_auth_settings()
    except SystemExit as exc:  # DeepTutor sometimes raises SystemExit on config errors
        _fail(
            f"DeepTutor bootstrap aborted: {exc}",
            detail="".join(traceback.format_stack()),
        )
        return 1
    except Exception as exc:
        _fail(
            "Unexpected error during bootstrap.",
            detail="".join(traceback.format_exception(exc)),
        )
        return 1

    # The env handed to sidecars is the current process env (which now contains
    # the rendered settings) — Electron will overlay desktop-specific overrides.
    env_snapshot = {k: v for k, v in os.environ.items() if isinstance(v, str)}

    payload = {
        "event": "ready",
        "home": str(resolved_home),
        "python_executable": sys.executable,
        "env": env_snapshot,
        "settings": {
            "backend_port": system.get("backend_port"),
            "frontend_port": system.get("frontend_port"),
            "auth_enabled": bool(auth.get("enabled", False)),
            "next_public_api_base": system.get("next_public_api_base", ""),
            "next_public_api_base_external": system.get(
                "next_public_api_base_external", ""
            ),
        },
    }
    _emit(payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
