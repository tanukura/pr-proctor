"""Durable SQLite persistence for pr-proctor settings, endpoints, watched repos, PR backlog, and telemetry."""

from __future__ import annotations

import json
import os
import sqlite3
import threading
from pathlib import Path
from typing import Any

from pr_proctor.logging_bus import get_data_dir
from pr_proctor.models import (
    EndpointConfig,
    EndpointKind,
    ModelPerfSummary,
    PRItem,
    PRStatus,
    ProctorSettings,
    RepoConfig,
    ReviewRunMetric,
    TelemetryPoint,
    utc_now_iso,
)

DEFAULT_ENDPOINTS: list[EndpointConfig] = [
    EndpointConfig(
        id="ep_spark_tp",
        name="DGX Spark TP Cluster",
        kind=EndpointKind.SPARK,
        base_url=os.environ.get("PR_PROCTOR_SPARK_URL", "http://127.0.0.1:8888/v1"),
        status_url=os.environ.get("PR_PROCTOR_SPARK_STATUS_URL", "http://127.0.0.1:8888/"),
        context_length=131072,
        enabled=True,
        is_primary_yield_source=True,
    ),
    EndpointConfig(
        id="ep_lmstudio",
        name="LM Studio (Localhost)",
        kind=EndpointKind.LMSTUDIO,
        base_url="http://127.0.0.1:1234/v1",
        status_url="",
        context_length=32768,
        enabled=True,
        is_primary_yield_source=False,
    ),
    EndpointConfig(
        id="ep_ollama",
        name="Ollama (Localhost)",
        kind=EndpointKind.OLLAMA,
        base_url="http://127.0.0.1:11434/v1",
        status_url="",
        context_length=32768,
        enabled=False,
        is_primary_yield_source=False,
    ),
]


class ProctorStore:
    """Thread-safe SQLite state store for durable PR queues, endpoints, repos, and settings."""

    def __init__(self, db_path: str | Path | None = None) -> None:
        self.db_path = Path(db_path) if db_path else (get_data_dir() / "state.db")
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=30.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS kv (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS endpoints (
                    id TEXT PRIMARY KEY,
                    payload TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS repos (
                    full_name TEXT PRIMARY KEY,
                    payload TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS pr_items (
                    id TEXT PRIMARY KEY,
                    repo_full_name TEXT NOT NULL,
                    number INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    payload TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS telemetry_history (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp TEXT NOT NULL,
                    endpoint_id TEXT NOT NULL,
                    connections INTEGER NOT NULL,
                    decode_tps REAL NOT NULL,
                    prefill_tps REAL NOT NULL,
                    memory_active_bytes INTEGER NOT NULL,
                    status TEXT NOT NULL,
                    active_pr_id TEXT NOT NULL DEFAULT '',
                    active_model TEXT NOT NULL DEFAULT ''
                );
                CREATE TABLE IF NOT EXISTS review_runs (
                    id TEXT PRIMARY KEY,
                    pr_id TEXT NOT NULL,
                    repo_full_name TEXT NOT NULL,
                    finder_model TEXT NOT NULL,
                    finished_at TEXT NOT NULL,
                    payload TEXT NOT NULL
                );
                """
            )
            # Safe schema upgrade for existing state.db telemetry_history tables
            cols = {str(r["name"]) for r in conn.execute("PRAGMA table_info(telemetry_history)").fetchall()}
            if "active_pr_id" not in cols:
                conn.execute("ALTER TABLE telemetry_history ADD COLUMN active_pr_id TEXT NOT NULL DEFAULT ''")
            if "active_model" not in cols:
                conn.execute("ALTER TABLE telemetry_history ADD COLUMN active_model TEXT NOT NULL DEFAULT ''")
            # Seed default settings & endpoints on first run
            cur = conn.execute("SELECT 1 FROM kv WHERE key='settings'")
            if cur.fetchone() is None:
                conn.execute(
                    "INSERT INTO kv(key, value) VALUES('settings', ?)",
                    (ProctorSettings().model_dump_json(),),
                )
            cur_ep = conn.execute("SELECT COUNT(*) FROM endpoints")
            if int(cur_ep.fetchone()[0]) == 0:
                for ep in DEFAULT_ENDPOINTS:
                    conn.execute(
                        "INSERT INTO endpoints(id, payload) VALUES(?, ?)",
                        (ep.id, ep.model_dump_json()),
                    )

    # --- Settings ---

    def get_settings(self) -> ProctorSettings:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT value FROM kv WHERE key='settings'").fetchone()
            if not row:
                return ProctorSettings()
            return ProctorSettings.model_validate_json(row["value"])

    def save_settings(self, settings: ProctorSettings) -> ProctorSettings:
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO kv(key, value) VALUES('settings', ?)",
                (settings.model_dump_json(),),
            )
        return settings

    def patch_settings(self, patch: dict[str, Any]) -> ProctorSettings:
        with self._lock:
            cur = self.get_settings()
            data = cur.model_dump()
            for k, v in patch.items():
                if v is not None and k in data:
                    data[k] = v
            updated = ProctorSettings.model_validate(data)
            return self.save_settings(updated)

    # --- Endpoints ---

    def list_endpoints(self) -> list[EndpointConfig]:
        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT payload FROM endpoints ORDER BY id").fetchall()
            eps = [EndpointConfig.model_validate_json(r["payload"]) for r in rows]
            eps.sort(key=lambda e: (not e.is_primary_yield_source, e.name.lower()))
            return eps

    def get_endpoint(self, endpoint_id: str) -> EndpointConfig | None:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT payload FROM endpoints WHERE id=?", (endpoint_id,)).fetchone()
            return EndpointConfig.model_validate_json(row["payload"]) if row else None

    def upsert_endpoint(self, ep: EndpointConfig) -> EndpointConfig:
        with self._lock, self._connect() as conn:
            if ep.is_primary_yield_source:
                # Ensure only one endpoint is marked primary yield source
                for other in self.list_endpoints():
                    if other.id != ep.id and other.is_primary_yield_source:
                        other.is_primary_yield_source = False
                        conn.execute(
                            "INSERT OR REPLACE INTO endpoints(id, payload) VALUES(?, ?)",
                            (other.id, other.model_dump_json()),
                        )
            conn.execute(
                "INSERT OR REPLACE INTO endpoints(id, payload) VALUES(?, ?)",
                (ep.id, ep.model_dump_json()),
            )
        return ep

    def delete_endpoint(self, endpoint_id: str) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM endpoints WHERE id=?", (endpoint_id,))
            return cur.rowcount > 0

    # --- Watched Repositories ---

    def list_repos(self) -> list[RepoConfig]:
        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT payload FROM repos ORDER BY full_name").fetchall()
            repos = [RepoConfig.model_validate_json(r["payload"]) for r in rows]
            repos.sort(key=lambda r: (not r.watched, r.full_name.lower()))
            return repos

    def get_repo(self, full_name: str) -> RepoConfig | None:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT payload FROM repos WHERE full_name=?", (full_name,)).fetchone()
            return RepoConfig.model_validate_json(row["payload"]) if row else None

    def upsert_repo(self, repo: RepoConfig) -> RepoConfig:
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO repos(full_name, payload) VALUES(?, ?)",
                (repo.full_name, repo.model_dump_json()),
            )
        return repo

    def delete_repo(self, full_name: str) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM repos WHERE full_name=?", (full_name,))
            return cur.rowcount > 0

    # --- Pull Request Backlog & History ---

    def list_prs(self, repo_full_name: str | None = None, status: str | None = None) -> list[PRItem]:
        with self._lock, self._connect() as conn:
            clauses: list[str] = []
            params: list[Any] = []
            if repo_full_name:
                clauses.append("repo_full_name = ?")
                params.append(repo_full_name)
            if status:
                clauses.append("status = ?")
                params.append(status)
            where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            rows = conn.execute(
                f"SELECT payload FROM pr_items {where} ORDER BY updated_at DESC",
                params,
            ).fetchall()
            return [PRItem.model_validate_json(r["payload"]) for r in rows]

    def get_pr(self, pr_id: str) -> PRItem | None:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT payload FROM pr_items WHERE id=?", (pr_id,)).fetchone()
            return PRItem.model_validate_json(row["payload"]) if row else None

    def upsert_pr(self, pr: PRItem) -> PRItem:
        pr.updated_at = utc_now_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO pr_items(id, repo_full_name, number, status, updated_at, payload) VALUES(?, ?, ?, ?, ?, ?)",
                (pr.id, pr.repo_full_name, pr.number, pr.status.value, pr.updated_at, pr.model_dump_json()),
            )
        return pr

    def next_queued_pr(self) -> PRItem | None:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT payload FROM pr_items WHERE status = ? ORDER BY updated_at ASC",
                (PRStatus.QUEUED.value,),
            ).fetchall()
            if not rows:
                return None
            items = [PRItem.model_validate_json(r["payload"]) for r in rows]
            items.sort(key=lambda p: (p.queued_at or p.updated_at))
            return items[0]

    def reset_interrupted_reviews(self) -> int:
        """On startup, recover any PR left in REVIEWING/SMOLVM_VERIFYING back into QUEUED (crash-safe)."""
        count = 0
        for pr in self.list_prs():
            if pr.status in (PRStatus.REVIEWING, PRStatus.SMOLVM_VERIFYING):
                pr.status = PRStatus.QUEUED
                pr.summary = "Re-queued after restart"
                self.upsert_pr(pr)
                count += 1
        return count

    def delete_pr(self, pr_id: str) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM pr_items WHERE id=?", (pr_id,))
            return cur.rowcount > 0

    def counts_by_status(self) -> dict[str, int]:
        counts = {s.value: 0 for s in PRStatus}
        outgoing_total = 0
        outgoing_open = 0
        outgoing_attention = 0
        managed_total = 0
        with self._lock, self._connect() as conn:
            for row in conn.execute("SELECT status, payload FROM pr_items"):
                st = str(row["status"])
                counts[st] = counts.get(st, 0) + 1
                try:
                    item = PRItem.model_validate_json(row["payload"])
                except Exception:
                    continue
                if item.is_external_submission:
                    outgoing_total += 1
                    if item.pr_state == "open":
                        outgoing_open += 1
                        has_up_changes = item.review_decision.upper() == "CHANGES_REQUESTED" or any(
                            u.get("state") == "CHANGES_REQUESTED"
                            for u in item.upstream_reviews
                            if u.get("kind") == "review"
                        )
                        if (
                            item.ci_status == "failure"
                            or has_up_changes
                            or item.status == PRStatus.CHANGES_REQUESTED
                        ):
                            outgoing_attention += 1
                else:
                    managed_total += 1
        counts["total"] = managed_total + outgoing_total
        counts["managed_total"] = managed_total
        counts["outgoing_total"] = outgoing_total
        counts["outgoing_open"] = outgoing_open
        counts["outgoing_attention"] = outgoing_attention
        return counts

    # --- Telemetry History ---

    def record_telemetry(self, pt: TelemetryPoint, keep_last: int = 240) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO telemetry_history(timestamp, endpoint_id, connections, decode_tps, prefill_tps, memory_active_bytes, status, active_pr_id, active_model) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    pt.timestamp,
                    pt.endpoint_id,
                    pt.connections,
                    pt.decode_tps,
                    pt.prefill_tps,
                    pt.memory_active_bytes,
                    pt.status,
                    pt.active_pr_id,
                    pt.active_model,
                ),
            )
            conn.execute(
                "DELETE FROM telemetry_history WHERE seq NOT IN (SELECT seq FROM telemetry_history ORDER BY seq DESC LIMIT ?)",
                (keep_last,),
            )

    def get_telemetry_history(self, endpoint_id: str | None = None, limit: int = 90) -> list[TelemetryPoint]:
        with self._lock, self._connect() as conn:
            if endpoint_id:
                rows = conn.execute(
                    "SELECT timestamp, endpoint_id, connections, decode_tps, prefill_tps, memory_active_bytes, status, active_pr_id, active_model "
                    "FROM telemetry_history WHERE endpoint_id=? ORDER BY seq DESC LIMIT ?",
                    (endpoint_id, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT timestamp, endpoint_id, connections, decode_tps, prefill_tps, memory_active_bytes, status, active_pr_id, active_model "
                    "FROM telemetry_history ORDER BY seq DESC LIMIT ?",
                    (limit,),
                ).fetchall()
            pts = [
                TelemetryPoint(
                    timestamp=r["timestamp"],
                    endpoint_id=r["endpoint_id"],
                    connections=r["connections"],
                    decode_tps=r["decode_tps"],
                    prefill_tps=r["prefill_tps"],
                    memory_active_bytes=r["memory_active_bytes"],
                    status=r["status"],
                    active_pr_id=r["active_pr_id"],
                    active_model=r["active_model"],
                )
                for r in reversed(rows)
            ]
            return pts

    # --- Per-PR Model Performance & tok/s History ---

    def record_review_run(self, run: ReviewRunMetric) -> ReviewRunMetric:
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO review_runs(id, pr_id, repo_full_name, finder_model, finished_at, payload) VALUES(?, ?, ?, ?, ?, ?)",
                (run.id, run.pr_id, run.repo_full_name, run.finder_model, run.finished_at, run.model_dump_json()),
            )
        return run

    def list_review_runs(
        self,
        limit: int = 200,
        model: str | None = None,
        repo_full_name: str | None = None,
    ) -> list[ReviewRunMetric]:
        with self._lock, self._connect() as conn:
            clauses: list[str] = []
            params: list[Any] = []
            if model:
                clauses.append("finder_model = ?")
                params.append(model)
            if repo_full_name:
                clauses.append("repo_full_name = ?")
                params.append(repo_full_name)
            where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            params.append(max(1, min(1000, limit)))
            rows = conn.execute(
                f"SELECT payload FROM review_runs {where} ORDER BY finished_at DESC LIMIT ?",
                params,
            ).fetchall()
            return [ReviewRunMetric.model_validate_json(r["payload"]) for r in rows]

    def summarize_model_performance(self) -> list[ModelPerfSummary]:
        runs = self.list_review_runs(limit=1000)
        buckets: dict[str, list[ReviewRunMetric]] = {}
        for r in runs:
            key = r.finder_model or "unknown"
            buckets.setdefault(key, []).append(r)

        summaries: list[ModelPerfSummary] = []
        for model_name, items in buckets.items():
            dec_vals = [x.avg_decode_tps for x in items if x.avg_decode_tps > 0]
            pre_vals = [x.avg_prefill_tps for x in items if x.avg_prefill_tps > 0]
            dur_vals = [x.duration_s for x in items if x.duration_s > 0]
            summaries.append(
                ModelPerfSummary(
                    model=model_name,
                    runs=len(items),
                    approved_count=sum(1 for x in items if x.verdict == "APPROVE"),
                    changes_requested_count=sum(1 for x in items if x.verdict == "REQUEST_CHANGES"),
                    error_count=sum(1 for x in items if x.verdict in ("ERROR", "CANCELLED")),
                    avg_decode_tps=round(sum(dec_vals) / len(dec_vals), 1) if dec_vals else 0.0,
                    peak_decode_tps=round(max((x.peak_decode_tps for x in items), default=0.0), 1),
                    avg_prefill_tps=round(sum(pre_vals) / len(pre_vals), 1) if pre_vals else 0.0,
                    peak_prefill_tps=round(max((x.peak_prefill_tps for x in items), default=0.0), 1),
                    avg_duration_s=round(sum(dur_vals) / len(dur_vals), 1) if dur_vals else 0.0,
                    total_estimated_decode_tokens=sum(x.estimated_decode_tokens for x in items),
                    total_estimated_prefill_tokens=sum(x.estimated_prefill_tokens for x in items),
                    last_run_at=max((x.finished_at for x in items), default=""),
                )
            )
        summaries.sort(key=lambda s: (-s.runs, s.model.lower()))
        return summaries

    def set_meta(self, key: str, value: Any) -> None:
        with self._lock, self._connect() as conn:
            conn.execute("INSERT OR REPLACE INTO kv(key, value) VALUES(?, ?)", (key, json.dumps(value)))

    def get_meta(self, key: str, default: Any = None) -> Any:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT value FROM kv WHERE key=?", (key,)).fetchone()
            return json.loads(row["value"]) if row else default
