"""Mira's launcher for the Atlas backend (plan phase 3, ADR 0013). Started by the daemon only, as

    <ATLAS_HOME>/.venv/Scripts/python.exe -I atlas_sidecar.py      (cwd <ATLAS_HOME>/backend, no shell, hidden window)

with an environment the daemon built from a short allow-list (nothing like DATABASE_URL or ATLAS_IBKR_* is inherited).

1. The first line of stdin is one JSON object from the daemon: port, launch token, session secret, data and inbox
   folders, backend and frontend folders, whether to take Atlas's single-instance lock, whether this is a throwaway run.
   The token never appears in argv (tasklist shows argv) nor in the environment the daemon passes.
2. Only for the owner's real data folder: hold Local\\AtlasPersonalFinanceSingleInstance like Atlas.exe does. If Atlas.exe
   holds it, exit 3 ("close Atlas.exe"); while this runs, Atlas.exe refuses to open a second writer.
3. Every inherited ATLAS_* variable and DATABASE_URL is removed, then Atlas's own variables are set exactly as
   desktop/atlas_desktop.py sets them. A throwaway run switches off the inbox watcher, the sync scheduler and the OS
   credential store (PYTHON_KEYRING_BACKEND fail backend), so it can never read or overwrite the owner's real secrets.
4. A thread reads the rest of stdin. On end of file (the daemon closed the pipe or died) or a "stop" line, uvicorn is asked
   to shut down (Atlas's lifespan stops its inbox watcher and scheduler cleanly), and the process ends itself 5 s later at
   the latest. The daemon's process-tree kill is only the backup.
5. Atlas's logs go to <dataDir>/logs/atlas.log (Atlas's own folder, never Mira's log). stdout carries one line,
   "MIRA_SIDECAR pid=<pid>", for the daemon's orphan record; the daemon drops everything else.

Exit codes: 0 stopped, 2 bad launch line, 3 Atlas.exe is open, 4 Atlas failed to import or serve.
"""
from __future__ import annotations

import json
import os
import sys
import threading

EXIT_BAD_LAUNCH = 2
EXIT_ATLAS_OPEN = 3
EXIT_FAILED = 4
STOP_GRACE_SECONDS = 5.0
MUTEX_NAME = "Local\\AtlasPersonalFinanceSingleInstance"
_TOKEN_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")
_mutex_handles = []  # held for the life of the process


def _read_launch(stream):
    try:
        line = stream.readline(16384)
        cfg = json.loads(line)
    except Exception:
        return None
    if not isinstance(cfg, dict):
        return None
    port = cfg.get("port")
    token = cfg.get("token")
    if not isinstance(port, int) or not (1 <= port <= 65535):
        return None
    if not isinstance(token, str) or not (32 <= len(token) <= 512) or not all(c in _TOKEN_CHARS for c in token):
        return None
    for key in ("secretKey", "dataDir", "inboxDir", "backendDir", "frontendDir"):
        if not isinstance(cfg.get(key), str) or not cfg.get(key):
            return None
    return cfg


def _take_mutex(name: str = MUTEX_NAME) -> bool:
    """Create and hold Atlas's single-instance mutex. False when Atlas.exe (or anyone) already holds it."""
    if sys.platform != "win32":
        return True
    import ctypes
    from ctypes import wintypes
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.restype = wintypes.HANDLE
    kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
    handle = kernel32.CreateMutexW(None, False, name)
    already = ctypes.get_last_error() == 183  # ERROR_ALREADY_EXISTS
    if handle and not already:
        _mutex_handles.append(handle)
        return True
    if handle:
        kernel32.CloseHandle(wintypes.HANDLE(handle))
    return False


_OVERRIDE_KEYS = frozenset({"ATLAS_INBOX_ENABLED", "ATLAS_SYNC_ENABLED", "PYTHON_KEYRING_BACKEND"})


def _apply_env(cfg) -> None:
    for key in list(os.environ):
        if key.upper().startswith(("ATLAS_", "PYTHON")) or key.upper() == "DATABASE_URL":
            del os.environ[key]
    overrides = cfg.get("env")
    if isinstance(overrides, dict):
        for key, value in overrides.items():
            if key in _OVERRIDE_KEYS and isinstance(value, str) and len(value) < 200:
                os.environ[key] = value
    port = cfg["port"]
    os.environ["ATLAS_DATA_DIR"] = cfg["dataDir"]
    os.environ["ATLAS_INBOX_DIR"] = cfg["inboxDir"]
    os.environ["ATLAS_DESKTOP_TOKEN"] = cfg["token"]
    os.environ["ATLAS_ALLOWED_HOSTS"] = "127.0.0.1:%d,localhost:%d" % (port, port)
    os.environ["ATLAS_COOKIE_SECURE"] = "0"
    os.environ["ATLAS_SECRET_KEY"] = cfg["secretKey"]
    os.environ["ATLAS_FRONTEND_DIR"] = cfg["frontendDir"]
    if cfg.get("throwaway", True):
        os.environ["ATLAS_INBOX_ENABLED"] = "0"
        os.environ["ATLAS_SYNC_ENABLED"] = "0"
        os.environ["PYTHON_KEYRING_BACKEND"] = "keyring.backends.fail.Keyring"


def _setup_logging(data_dir: str) -> None:
    import logging
    import logging.handlers
    root = logging.getLogger()
    for h in list(root.handlers):
        root.removeHandler(h)
    try:
        log_dir = os.path.join(data_dir, "logs")
        os.makedirs(log_dir, exist_ok=True)
        handler = logging.handlers.RotatingFileHandler(os.path.join(log_dir, "atlas.log"), maxBytes=1_000_000,
                                                       backupCount=3, encoding="utf-8")
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
        root.addHandler(handler)
    except OSError:
        root.addHandler(logging.NullHandler())
    root.setLevel(logging.INFO)


def _watch_stdin(stream, on_stop) -> threading.Thread:
    def run():
        try:
            while True:
                line = stream.readline()
                if not line or line.strip() == "stop":
                    break
        except Exception:
            pass
        on_stop()

    t = threading.Thread(target=run, name="mira-stdin", daemon=True)
    t.start()
    return t


def main() -> int:
    cfg = _read_launch(sys.stdin)
    if cfg is None:
        return EXIT_BAD_LAUNCH
    # mutexName exists for the launcher's own tests only (a Local\MiraTest... name); the daemon never sends it.
    name = cfg.get("mutexName")
    if not (isinstance(name, str) and name.startswith("Local\\MiraTest") and len(name) < 80):
        name = MUTEX_NAME
    if cfg.get("mutex") and not _take_mutex(name):
        return EXIT_ATLAS_OPEN
    _apply_env(cfg)
    _setup_logging(cfg["dataDir"])
    try:
        print("MIRA_SIDECAR pid=%d" % os.getpid(), flush=True)
    except Exception:
        pass
    sys.path.insert(0, cfg["backendDir"])
    try:
        import uvicorn
        config = uvicorn.Config("main:app", host="127.0.0.1", port=cfg["port"], log_level="warning",
                                access_log=False, log_config=None)
        server = uvicorn.Server(config)
    except Exception:
        import logging
        logging.getLogger("mira.sidecar").exception("Atlas could not be loaded")
        return EXIT_FAILED

    def stop():
        server.should_exit = True
        timer = threading.Timer(STOP_GRACE_SECONDS, lambda: os._exit(0))
        timer.daemon = True
        timer.start()

    _watch_stdin(sys.stdin, stop)
    try:
        server.run()
    except BaseException:
        import logging
        logging.getLogger("mira.sidecar").exception("Atlas stopped with an error")
        os._exit(EXIT_FAILED)
    if getattr(server, "started", True) is False and not server.should_exit:
        os._exit(EXIT_FAILED)
    os._exit(0)


if __name__ == "__main__":
    sys.exit(main())
