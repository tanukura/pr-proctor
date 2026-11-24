"""Thread-safe in-memory ring buffer + persistent file logger for pr-proctor."""

from __future__ import annotations

import logging
import os
import threading
from collections import deque
from datetime import UTC, datetime
from pathlib import Path
from typing import Any


def get_data_dir() -> Path:
    override = os.environ.get("PR_PROCTOR_DATA_DIR", "").strip()
    if override:
        p = Path(override).resolve()
    elif os.name == "nt":
        base = Path(os.environ.get("APPDATA", str(Path.home() / "AppData" / "Roaming")))
        p = base / "pr-proctor"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local" / "share")))
        p = base / "pr-proctor"
    p.mkdir(parents=True, exist_ok=True)
    return p


class _RingBufferHandler(logging.Handler):
    def __init__(self, max_entries: int = 1200) -> None:
        super().__init__()
        self._lock = threading.Lock()
        self._buf: deque[dict[str, Any]] = deque(maxlen=max_entries)
        self._next_id = 1

    def emit(self, record: logging.LogRecord) -> None:
        try:
            msg = self.format(record)
        except Exception:
            msg = record.getMessage()
        entry = {
            "id": 0,
            "timestamp": datetime.now(UTC).isoformat(),
            "level": record.levelname,
            "logger": record.name.replace("pr_proctor.", ""),
            "message": msg,
        }
        with self._lock:
            entry["id"] = self._next_id
            self._next_id += 1
            self._buf.append(entry)

    def get_entries(self, since_id: int = 0, level: str = "ALL", limit: int = 400) -> tuple[list[dict[str, Any]], int]:
        lvl_rank = {"DEBUG": 10, "INFO": 20, "WARNING": 30, "ERROR": 40, "CRITICAL": 50}
        min_rank = lvl_rank.get(level.upper(), 0) if level.upper() != "ALL" else 0
        with self._lock:
            last_id = self._next_id - 1
            items = [
                e
                for e in self._buf
                if e["id"] > since_id and lvl_rank.get(e["level"], 20) >= min_rank
            ]
        return items[-limit:], last_id

    def clear(self) -> None:
        with self._lock:
            self._buf.clear()


_ring = _RingBufferHandler()
_configured = False
_verbose = True
_log_file: Path | None = None


def setup_logging(verbose: bool = True) -> Path:
    global _configured, _verbose, _log_file
    _verbose = verbose
    log_path = get_data_dir() / "pr-proctor.log"
    _log_file = log_path
    root = logging.getLogger("pr_proctor")
    root.setLevel(logging.DEBUG if verbose else logging.INFO)
    if not _configured:
        fmt = logging.Formatter("%(message)s")
        _ring.setFormatter(fmt)
        root.addHandler(_ring)
        try:
            fh = logging.FileHandler(log_path, encoding="utf-8")
            fh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s"))
            root.addHandler(fh)
        except OSError:
            pass
        _configured = True
    return log_path


def get_logger(name: str = "core") -> logging.Logger:
    if not _configured:
        setup_logging(verbose=True)
    return logging.getLogger(f"pr_proctor.{name}")


def set_verbose(enabled: bool) -> bool:
    global _verbose
    _verbose = enabled
    logging.getLogger("pr_proctor").setLevel(logging.DEBUG if enabled else logging.INFO)
    return _verbose


def is_verbose() -> bool:
    return _verbose


def get_logs(since_id: int = 0, level: str = "ALL", limit: int = 400) -> dict[str, Any]:
    entries, last_id = _ring.get_entries(since_id=since_id, level=level, limit=limit)
    return {
        "entries": entries,
        "last_id": last_id,
        "verbose": _verbose,
        "log_file": str(_log_file or (get_data_dir() / "pr-proctor.log")),
    }


def clear_logs() -> None:
    _ring.clear()
