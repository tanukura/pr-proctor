"""Import existing upstream Prism local state (DBOS SQLite workflows & ReviewMemory steps) into PR Proctor."""

from __future__ import annotations

import json
import re
import sqlite3
import subprocess
from pathlib import Path
from typing import Any

from pr_proctor.db import ProctorStore
from pr_proctor.logging_bus import get_logger
from pr_proctor.models import PRItem, PRStatus, ProctorSettings, ReviewRunMetric, utc_now_iso

log = get_logger("prism_import")

_WF_ID_RE = re.compile(r"^review:([^/]+/[^#]+)#(\d+)@([0-9a-f]+)$", re.IGNORECASE)


def _import_dbos_sqlite(db_path: Path, store: ProctorStore) -> int:
    """Import completed Prism DBOS workflows (`review:owner/repo#N@sha`) from a local dbos.sqlite file."""
    if not db_path.is_file():
        return 0
    imported = 0
    existing_ids = {r.id for r in store.list_review_runs(limit=1000)}
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5.0)
        conn.row_factory = sqlite3.Row
        tables = {str(r[0]) for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        if "workflow_status" not in tables:
            conn.close()
            return 0
        rows = conn.execute(
            "SELECT workflow_uuid, status, output, created_at, updated_at FROM workflow_status WHERE workflow_uuid LIKE 'review:%'"
        ).fetchall()
        conn.close()
    except Exception as exc:
        log.debug("Could not read Prism DBOS database %s: %s", db_path, exc)
        return 0

    for row in rows:
        wf_id = str(row["workflow_uuid"] or "")
        m = _WF_ID_RE.match(wf_id)
        if not m:
            continue
        repo_full, num_s, sha = m.group(1), m.group(2), m.group(3)
        pr_num = int(num_s)
        pr_id = f"{repo_full}#{pr_num}"
        run_id = f"prism_dbos_{sha[:10]}_{pr_num}"
        if run_id in existing_ids:
            continue
        wf_status = str(row["status"] or "").upper()
        raw_out = str(row["output"] or "")
        verdict = "APPROVE" if wf_status == "SUCCESS" else ("ERROR" if wf_status == "ERROR" else wf_status)
        if "REQUEST_CHANGES" in raw_out.upper() or "failure" in raw_out.lower():
            verdict = "REQUEST_CHANGES"

        store.record_review_run(
            ReviewRunMetric(
                id=run_id,
                pr_id=pr_id,
                repo_full_name=repo_full,
                pr_number=pr_num,
                pr_title=f"Imported Prism workflow ({sha[:7]})",
                finder_model="prism-imported",
                verdict=verdict,
                summary=f"Imported from Prism DBOS workflow ({wf_status})",
                report_markdown=raw_out[:12000] if raw_out else f"Imported from Prism DBOS ({wf_id})",
                finished_at=utc_now_iso(),
            )
        )
        if store.get_pr(pr_id) is None:
            store.upsert_pr(
                PRItem(
                    id=pr_id,
                    repo_full_name=repo_full,
                    number=pr_num,
                    title=f"PR #{pr_num} (imported from Prism)",
                    author="unknown",
                    head_sha=sha,
                    status=PRStatus.APPROVED if verdict == "APPROVE" else PRStatus.CHANGES_REQUESTED,
                    verdict=verdict,
                    summary=f"Imported from Prism DBOS ({wf_status})",
                    github_posted=True,
                    github_posted_as="prism-dbos",
                    github_approved=verdict == "APPROVE",
                )
            )
        imported += 1
    return imported


def _probe_wsl_prism_dbos(wsl_distro: str) -> list[dict[str, Any]]:
    """Query default WSL2 /var/lib/prism/dbos.sqlite if the user ran Prism's web receiver in WSL."""
    script = (
        "python3 -c \""
        "import json, os, sqlite3; "
        "p = os.environ.get('PRISM_DATABASE', '/var/lib/prism/dbos.sqlite'); "
        "if not os.path.isfile(p): print('[]'); raise SystemExit(0); "
        "c = sqlite3.connect(f'file:{p}?mode=ro', uri=True); "
        "rows = c.execute(\\\"SELECT workflow_uuid, status, COALESCE(output,'') FROM workflow_status WHERE workflow_uuid LIKE 'review:%'\\\").fetchall(); "
        "print(json.dumps([{'wf': r[0], 'status': r[1], 'output': str(r[2])[:4000]} for r in rows]))\""
    )
    try:
        res = subprocess.run(
            ["wsl", "-d", wsl_distro, "--", "bash", "-c", script],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=8.0,
            check=False,
        )
        if res.returncode == 0 and res.stdout.strip():
            data = json.loads(res.stdout.strip())
            return data if isinstance(data, list) else []
    except Exception:
        pass
    return []


def import_prism_history(store: ProctorStore, settings: ProctorSettings) -> dict[str, Any]:
    """Scan local Prism workspace & WSL2 /var/lib/prism for existing Prism DBOS state and import it."""
    imported = 0
    sources_checked: list[str] = []

    candidates = [
        Path(settings.prism_workspace_dir) / "data" / "dbos.sqlite",
        Path(settings.prism_workspace_dir) / "dbos.sqlite",
    ]
    for p in candidates:
        sources_checked.append(str(p))
        imported += _import_dbos_sqlite(p, store)

    # Also check default WSL2 /var/lib/prism/dbos.sqlite
    sources_checked.append(f"wsl:{settings.wsl_distro}:/var/lib/prism/dbos.sqlite")
    wsl_rows = _probe_wsl_prism_dbos(settings.wsl_distro)
    existing_ids = {r.id for r in store.list_review_runs(limit=1000)}
    for item in wsl_rows:
        wf_id = str(item.get("wf") or "")
        m = _WF_ID_RE.match(wf_id)
        if not m:
            continue
        repo_full, num_s, sha = m.group(1), m.group(2), m.group(3)
        pr_num = int(num_s)
        run_id = f"prism_dbos_{sha[:10]}_{pr_num}"
        if run_id in existing_ids:
            continue
        wf_status = str(item.get("status") or "").upper()
        verdict = "APPROVE" if wf_status == "SUCCESS" else "ERROR"
        store.record_review_run(
            ReviewRunMetric(
                id=run_id,
                pr_id=f"{repo_full}#{pr_num}",
                repo_full_name=repo_full,
                pr_number=pr_num,
                pr_title=f"Imported Prism workflow ({sha[:7]})",
                finder_model="prism-imported",
                verdict=verdict,
                summary=f"Imported from WSL Prism DBOS ({wf_status})",
                report_markdown=str(item.get("output") or ""),
                finished_at=utc_now_iso(),
            )
        )
        imported += 1

    if imported:
        log.info("Imported %d existing Prism workflow record(s) into PR Proctor", imported)
    return {"imported_runs": imported, "sources_checked": sources_checked}
