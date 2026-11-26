"""FastAPI application for PR Proctor mission control API and static SPA frontend."""

from __future__ import annotations

from contextlib import asynccontextmanager
import csv
import io
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from pr_proctor import __version__
from pr_proctor.bento_bridge import DEFAULT_BENTO_PORT, PrProctorBentoRuntime
from pr_proctor.db import ProctorStore
from pr_proctor.github_bridge import (
    approve_pr_on_github,
    merge_pr_on_github,
    post_pr_review,
    resolve_posting_mode,
)
from pr_proctor.logging_bus import clear_logs, get_logger, get_logs, set_verbose, setup_logging
from pr_proctor.models import EndpointConfig, PRStatus, RepoConfig, utc_now_iso
from pr_proctor.prism_bridge import sync_prism_config
from pr_proctor.prism_import import import_prism_history
from pr_proctor.worker import ProctorWorker

log = get_logger("api")
WEB_DIST_DIR = Path(__file__).resolve().parent / "web_dist"


class TogglePayload(BaseModel):
    enabled: bool | None = None
    auto_yield: bool | None = None
    idle_cooldown_s: int | None = None


class SandboxRunPayload(BaseModel):
    command: str = ""


class MergePayload(BaseModel):
    method: str = "squash"


def create_app(
    store: ProctorStore | None = None,
    start_worker: bool = True,
    host: str = "127.0.0.1",
    port: int = DEFAULT_BENTO_PORT,
    register_bento: bool = False,
    bento_registry: Any | None = None,
    bento_event_bus: Any | None = None,
) -> FastAPI:
    setup_logging(verbose=True)
    db = store or ProctorStore()
    bento = PrProctorBentoRuntime(
        host=host,
        port=port,
        registry=bento_registry,
        event_bus=bento_event_bus,
    )
    worker = ProctorWorker(db, bento=bento)

    @asynccontextmanager
    async def lifespan(app_inst: FastAPI):
        if start_worker:
            worker.start()
        try:
            async with bento.lifespan_context(app_inst, register=register_bento):
                yield
        finally:
            if start_worker:
                worker.stop()

    app = FastAPI(title="PR Proctor", version=__version__, lifespan=lifespan)
    app.state.store = db
    app.state.worker = worker
    app.state.bento = bento
    bento.mount(app)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # --- Health & Mission Control Overview ---

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {"status": "ok", "app": "pr-proctor", "version": __version__}

    @app.get("/api/overview")
    def overview() -> dict[str, Any]:
        return worker.get_overview().model_dump()

    # --- Settings & Master ON/OFF ---

    @app.get("/api/settings")
    def get_settings() -> dict[str, Any]:
        return db.get_settings().model_dump()

    @app.put("/api/settings")
    def update_settings(patch: dict[str, Any]) -> dict[str, Any]:
        updated = db.patch_settings(patch)
        try:
            sync_prism_config(updated)
        except Exception as exc:
            log.debug("prism.json sync note: %s", exc)
        return updated.model_dump()

    @app.post("/api/toggle")
    def toggle_proctor(payload: TogglePayload) -> dict[str, Any]:
        patch = {k: v for k, v in payload.model_dump().items() if v is not None}
        updated = db.patch_settings(patch)
        if "enabled" in patch:
            log.info("Master switch toggled -> %s", "ON" if updated.enabled else "OFF (backlogging)")
        if "auto_yield" in patch:
            log.info("Smart Auto-Yield toggled -> %s", "ON" if updated.auto_yield else "OFF")
        return worker.get_overview().model_dump()

    # --- Multi-Endpoint LLM Registry ---

    @app.get("/api/endpoints")
    def list_endpoints() -> list[dict[str, Any]]:
        return [ep.model_dump() for ep in db.list_endpoints()]

    @app.post("/api/endpoints")
    def create_or_update_endpoint(ep: EndpointConfig) -> dict[str, Any]:
        saved = db.upsert_endpoint(ep)
        tel = worker.probe_single_endpoint(saved.id)
        return {"endpoint": saved.model_dump(), "telemetry": tel.model_dump() if tel else None}

    @app.delete("/api/endpoints/{endpoint_id}")
    def delete_endpoint(endpoint_id: str) -> dict[str, Any]:
        if not db.delete_endpoint(endpoint_id):
            raise HTTPException(status_code=404, detail="Endpoint not found")
        return {"deleted": endpoint_id}

    @app.post("/api/endpoints/probe")
    def probe_all_endpoints() -> list[dict[str, Any]]:
        return [t.model_dump() for t in worker.refresh_telemetry_now()]

    @app.post("/api/endpoints/{endpoint_id}/probe")
    def probe_one_endpoint(endpoint_id: str) -> dict[str, Any]:
        tel = worker.probe_single_endpoint(endpoint_id)
        if not tel:
            raise HTTPException(status_code=404, detail="Endpoint not found")
        return tel.model_dump()

    # --- GitHub Repositories & Autonomy Policies ---

    @app.get("/api/repos")
    def list_repos() -> list[dict[str, Any]]:
        return [r.model_dump() for r in db.list_repos()]

    @app.post("/api/repos/discover")
    def discover_repos_endpoint() -> list[dict[str, Any]]:
        repos = worker.discover_github_repos()
        return [r.model_dump() for r in repos]

    @app.put("/api/repos/{owner}/{name}")
    def update_repo(owner: str, name: str, patch: dict[str, Any]) -> dict[str, Any]:
        full = f"{owner}/{name}"
        existing = db.get_repo(full)
        if existing is None:
            existing = RepoConfig(full_name=full, owner=owner, name=name)
        data = existing.model_dump()
        for k, v in patch.items():
            if k in data and k not in ("full_name", "owner", "name"):
                data[k] = v
        updated = db.upsert_repo(RepoConfig.model_validate(data))
        return updated.model_dump()

    @app.post("/api/repos/poll")
    def poll_repos_now() -> dict[str, Any]:
        seen = worker.poll_watched_repos_now()
        return {"ok": True, "seen_open_prs": seen, "counts": db.counts_by_status()}

    # --- Pull Requests Backlog & Actions ---

    @app.get("/api/prs")
    def list_prs(
        repo: str | None = Query(default=None),
        status: str | None = Query(default=None),
        scope: str | None = Query(default=None),
    ) -> list[dict[str, Any]]:
        settings = db.get_settings()
        items = db.list_prs(repo_full_name=repo, status=status)
        if not settings.include_closed_outgoing:
            items = [p for p in items if not (p.is_external_submission and p.pr_state in ("closed", "merged"))]
        if scope == "external":
            items = [p for p in items if p.is_external_submission]
        elif scope == "managed":
            items = [p for p in items if not p.is_external_submission]
        enriched = worker.enrich_prs_workflow(items)
        return [p.model_dump() for p in enriched]

    @app.get("/api/prs/{owner}/{name}/{number}")
    def get_pr_detail(owner: str, name: str, number: int) -> dict[str, Any]:
        pr = db.get_pr(f"{owner}/{name}#{number}")
        if not pr:
            raise HTTPException(status_code=404, detail="PR not found")
        return worker.enrich_pr_workflow(pr).model_dump()

    @app.post("/api/prs/{owner}/{name}/{number}/queue")
    def queue_pr(owner: str, name: str, number: int) -> dict[str, Any]:
        pr = db.get_pr(f"{owner}/{name}#{number}")
        if not pr:
            raise HTTPException(status_code=404, detail="PR not found")
        pr.status = PRStatus.QUEUED
        pr.queued_at = utc_now_iso()
        pr.summary = "Queued manually"
        return db.upsert_pr(pr).model_dump()

    @app.post("/api/prs/{owner}/{name}/{number}/review-now")
    def review_pr_now(owner: str, name: str, number: int) -> dict[str, Any]:
        pr = worker.trigger_review_now(f"{owner}/{name}#{number}")
        if not pr:
            raise HTTPException(status_code=404, detail="PR not found")
        return pr.model_dump()

    @app.post("/api/prs/{owner}/{name}/{number}/skip")
    def skip_pr(owner: str, name: str, number: int) -> dict[str, Any]:
        pr = db.get_pr(f"{owner}/{name}#{number}")
        if not pr:
            raise HTTPException(status_code=404, detail="PR not found")
        pr.status = PRStatus.SKIPPED
        pr.summary = "Skipped by operator"
        return db.upsert_pr(pr).model_dump()

    @app.post("/api/prs/{owner}/{name}/{number}/post")
    def post_pr_review_now(owner: str, name: str, number: int) -> dict[str, Any]:
        pr = db.get_pr(f"{owner}/{name}#{number}")
        if not pr:
            raise HTTPException(status_code=404, detail="PR not found")
        if pr.is_external_submission:
            raise HTTPException(
                status_code=400,
                detail="External submitted PRs are locked to Dashboard Only — PR Proctor never posts reviews to external repositories.",
            )
        settings = db.get_settings()
        repo = db.get_repo(pr.repo_full_name)
        mode = resolve_posting_mode(settings.posting_mode, repo)
        ok, msg = post_pr_review(
            pr.repo_full_name,
            pr.number,
            pr.verdict or "COMMENT",
            pr.report_markdown,
            mode,
            allow_approve=False,
        )
        if ok:
            pr.github_posted = True
            pr.github_posted_as = mode.value
            db.upsert_pr(pr)
        return {"ok": ok, "message": msg, "pr": worker.enrich_pr_workflow(pr).model_dump()}

    @app.post("/api/prs/{owner}/{name}/{number}/approve")
    def approve_pr_now(owner: str, name: str, number: int) -> dict[str, Any]:
        pr = db.get_pr(f"{owner}/{name}#{number}")
        if not pr:
            raise HTTPException(status_code=404, detail="PR not found")
        if pr.is_external_submission:
            raise HTTPException(
                status_code=400,
                detail="External submitted PRs are locked to Dashboard Only — PR Proctor never approves PRs on external repositories.",
            )
        settings = db.get_settings()
        repo = db.get_repo(pr.repo_full_name)
        mode = resolve_posting_mode(settings.posting_mode, repo)
        ok, msg = approve_pr_on_github(pr.repo_full_name, pr.number, pr.report_markdown or "Approved via PR Proctor", mode)
        if ok:
            pr.github_posted = True
            pr.github_posted_as = mode.value
            pr.github_approved = True
            db.upsert_pr(pr)
        return {"ok": ok, "message": msg, "pr": worker.enrich_pr_workflow(pr).model_dump()}

    @app.post("/api/prs/{owner}/{name}/{number}/merge")
    def merge_pr_now(owner: str, name: str, number: int, payload: MergePayload) -> dict[str, Any]:
        pr = db.get_pr(f"{owner}/{name}#{number}")
        if not pr:
            raise HTTPException(status_code=404, detail="PR not found")
        if pr.is_external_submission:
            raise HTTPException(
                status_code=400,
                detail="External submitted PRs are locked to Dashboard Only — PR Proctor never merges PRs on external repositories.",
            )
        ok, msg = merge_pr_on_github(pr.repo_full_name, pr.number, method=payload.method)
        return {"ok": ok, "message": msg, "pr": worker.enrich_pr_workflow(pr).model_dump()}

    @app.post("/api/prs/{owner}/{name}/{number}/sandbox")
    def sandbox_pr_now(owner: str, name: str, number: int, payload: SandboxRunPayload) -> dict[str, Any]:
        pr = worker.run_sandbox_for_pr(f"{owner}/{name}#{number}", command=payload.command)
        if not pr:
            raise HTTPException(status_code=404, detail="PR not found")
        return pr.model_dump()

    @app.post("/api/prs/cancel-active")
    def cancel_active() -> dict[str, Any]:
        cancelled = worker.cancel_active_review()
        return {"cancelled": cancelled}

    # --- SmolVM Sandbox Control ---

    @app.get("/api/sandbox/status")
    def sandbox_status() -> dict[str, Any]:
        return worker.refresh_sandbox_status().model_dump()

    @app.post("/api/sandbox/start")
    def sandbox_start() -> dict[str, Any]:
        return worker.start_sandbox().model_dump()

    @app.post("/api/sandbox/stop")
    def sandbox_stop() -> dict[str, Any]:
        return worker.stop_sandbox().model_dump()

    @app.post("/api/prism/import")
    def import_existing_prism_state() -> dict[str, Any]:
        return import_prism_history(db, db.get_settings())

    # --- GitHub Webhook Receiver (Future GitHub App Ready) ---

    @app.post("/api/webhook/github")
    async def github_webhook(
        request: Request,
        x_github_event: str = Header(default=""),
    ) -> dict[str, Any]:
        body = await request.json()
        return worker.handle_webhook_event(x_github_event, body if isinstance(body, dict) else {})

    # --- Model Performance & Token/s Analytics ---

    @app.get("/api/metrics/runs")
    def list_metric_runs(
        limit: int = Query(default=200, ge=1, le=1000),
        model: str | None = Query(default=None),
        repo: str | None = Query(default=None),
    ) -> dict[str, Any]:
        runs = db.list_review_runs(limit=limit, model=model or None, repo_full_name=repo or None)
        by_model = db.summarize_model_performance()
        return {
            "runs": [r.model_dump() for r in runs],
            "by_model": [m.model_dump() for m in by_model],
        }

    @app.get("/api/metrics/export.csv")
    def export_metrics_csv() -> PlainTextResponse:
        runs = db.list_review_runs(limit=1000)
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(
            [
                "finished_at",
                "pr_id",
                "repo",
                "pr_number",
                "pr_title",
                "finder_model",
                "checker_model",
                "verdict",
                "blocking_count",
                "advisory_count",
                "duration_s",
                "avg_decode_tps",
                "peak_decode_tps",
                "avg_prefill_tps",
                "peak_prefill_tps",
                "peak_vram_bytes",
                "estimated_decode_tokens",
                "estimated_prefill_tokens",
                "llm_requests",
                "tool_calls",
                "sample_count",
            ]
        )
        for r in runs:
            writer.writerow(
                [
                    r.finished_at,
                    r.pr_id,
                    r.repo_full_name,
                    r.pr_number,
                    r.pr_title,
                    r.finder_model,
                    r.checker_model,
                    r.verdict,
                    r.blocking_count,
                    r.advisory_count,
                    r.duration_s,
                    r.avg_decode_tps,
                    r.peak_decode_tps,
                    r.avg_prefill_tps,
                    r.peak_prefill_tps,
                    r.peak_vram_bytes,
                    r.estimated_decode_tokens,
                    r.estimated_prefill_tokens,
                    r.llm_requests,
                    r.tool_calls,
                    r.sample_count,
                ]
            )
        return PlainTextResponse(
            content=buf.getvalue(),
            media_type="text/csv",
            headers={"Content-Disposition": 'attachment; filename="pr-proctor-metrics.csv"'},
        )

    # --- Holistic PR Review Logs (Filterable by Org -> Repo -> PR) ---

    @app.get("/api/review-logs")
    def get_review_logs(
        org: str | None = Query(default=None),
        repo: str | None = Query(default=None),
        pr_id: str | None = Query(default=None),
        verdict: str | None = Query(default=None),
        q: str | None = Query(default=None),
        limit: int = Query(default=200, ge=1, le=500),
    ) -> dict[str, Any]:
        runs = db.list_review_runs(limit=500)
        prs = db.list_prs()
        pr_by_id = {p.id: p for p in prs}

        entries: list[dict[str, Any]] = []
        represented_pr_ids: set[str] = set()

        for r in runs:
            owner = r.repo_full_name.split("/", 1)[0] if "/" in r.repo_full_name else ""
            pr_obj = pr_by_id.get(r.pr_id)
            represented_pr_ids.add(r.pr_id)
            entries.append(
                {
                    "id": r.id,
                    "pr_id": r.pr_id,
                    "org": owner,
                    "repo_full_name": r.repo_full_name,
                    "pr_number": r.pr_number,
                    "pr_title": r.pr_title or (pr_obj.title if pr_obj else ""),
                    "url": pr_obj.url if pr_obj else f"https://github.com/{r.repo_full_name}/pull/{r.pr_number}",
                    "verdict": r.verdict,
                    "status": pr_obj.status.value if pr_obj else "completed",
                    "finder_model": r.finder_model,
                    "checker_model": r.checker_model,
                    "duration_s": r.duration_s,
                    "avg_decode_tps": r.avg_decode_tps,
                    "peak_decode_tps": r.peak_decode_tps,
                    "blocking_count": r.blocking_count,
                    "advisory_count": r.advisory_count,
                    "summary": r.summary or (pr_obj.summary if pr_obj else ""),
                    "report_markdown": r.report_markdown or (pr_obj.report_markdown if pr_obj else ""),
                    "review_logs": r.review_logs or (pr_obj.review_logs if pr_obj else ""),
                    "smolvm_status": r.smolvm_status or (pr_obj.smolvm_status if pr_obj else ""),
                    "smolvm_output": r.smolvm_output or (pr_obj.smolvm_output if pr_obj else ""),
                    "started_at": r.started_at,
                    "finished_at": r.finished_at,
                }
            )

        # Include active/legacy PRs that have logs or reports even if not yet finalized in review_runs
        for p in prs:
            has_content = bool(p.review_logs or p.report_markdown or p.verdict or p.status == PRStatus.REVIEWING)
            if not has_content:
                continue
            if p.id in represented_pr_ids and p.status != PRStatus.REVIEWING:
                continue
            owner = p.repo_full_name.split("/", 1)[0] if "/" in p.repo_full_name else ""
            entries.append(
                {
                    "id": f"live_{p.id}" if p.status == PRStatus.REVIEWING else f"pr_{p.id}",
                    "pr_id": p.id,
                    "org": owner,
                    "repo_full_name": p.repo_full_name,
                    "pr_number": p.number,
                    "pr_title": p.title,
                    "url": p.url or f"https://github.com/{p.repo_full_name}/pull/{p.number}",
                    "verdict": "REVIEWING" if p.status == PRStatus.REVIEWING else (p.verdict or p.status.value.upper()),
                    "status": p.status.value,
                    "finder_model": db.get_settings().finder_model,
                    "checker_model": db.get_settings().checker_model,
                    "duration_s": p.duration_s,
                    "avg_decode_tps": 0.0,
                    "peak_decode_tps": 0.0,
                    "blocking_count": p.blocking_count,
                    "advisory_count": p.advisory_count,
                    "summary": p.summary,
                    "report_markdown": p.report_markdown,
                    "review_logs": p.review_logs,
                    "smolvm_status": p.smolvm_status,
                    "smolvm_output": p.smolvm_output,
                    "started_at": p.started_at,
                    "finished_at": p.finished_at or p.updated_at,
                }
            )

        entries.sort(key=lambda e: (e["status"] != "reviewing", e["finished_at"] or e["started_at"] or ""), reverse=False)
        # Keep active reviews pinned at top, then newest finished_at first
        active_entries = [e for e in entries if e["status"] == "reviewing"]
        done_entries = sorted(
            [e for e in entries if e["status"] != "reviewing"],
            key=lambda e: e["finished_at"] or e["started_at"] or "",
            reverse=True,
        )
        all_entries = active_entries + done_entries

        # Build cascading facets (Org -> Repo -> PR) from all recorded entries
        orgs = sorted({e["org"] for e in all_entries if e["org"]}, key=str.lower)
        repos_by_org: dict[str, list[str]] = {}
        prs_by_repo: dict[str, list[dict[str, Any]]] = {}
        seen_prs: dict[str, set[str]] = {}
        for e in all_entries:
            o = e["org"]
            rp = e["repo_full_name"]
            if o:
                repos_by_org.setdefault(o, [])
                if rp not in repos_by_org[o]:
                    repos_by_org[o].append(rp)
            if rp:
                seen_prs.setdefault(rp, set())
                if e["pr_id"] not in seen_prs[rp]:
                    seen_prs[rp].add(e["pr_id"])
                    prs_by_repo.setdefault(rp, []).append(
                        {"pr_id": e["pr_id"], "pr_number": e["pr_number"], "pr_title": e["pr_title"]}
                    )
        for o in repos_by_org:
            repos_by_org[o].sort(key=str.lower)
        for rp in prs_by_repo:
            prs_by_repo[rp].sort(key=lambda item: -int(item["pr_number"]))

        # Apply user filters
        filtered = all_entries
        if org:
            filtered = [e for e in filtered if e["org"].lower() == org.lower()]
        if repo:
            filtered = [e for e in filtered if e["repo_full_name"].lower() == repo.lower()]
        if pr_id:
            filtered = [e for e in filtered if e["pr_id"].lower() == pr_id.lower()]
        if verdict:
            filtered = [e for e in filtered if str(e["verdict"]).upper() == verdict.upper()]
        if q:
            needle = q.strip().lower()
            filtered = [
                e
                for e in filtered
                if needle in e["pr_id"].lower()
                or needle in e["pr_title"].lower()
                or needle in e["summary"].lower()
                or needle in e["report_markdown"].lower()
                or needle in e["review_logs"].lower()
            ]

        return {
            "entries": filtered[:limit],
            "total": len(filtered),
            "facets": {
                "orgs": orgs,
                "repos_by_org": repos_by_org,
                "prs_by_repo": prs_by_repo,
            },
        }

    # --- Logs ---

    @app.get("/api/logs")
    def logs_get(since_id: int = 0, level: str = "ALL", limit: int = 400) -> dict[str, Any]:
        return get_logs(since_id=since_id, level=level, limit=limit)

    @app.post("/api/logs/verbose")
    def logs_verbose(payload: dict[str, Any]) -> dict[str, Any]:
        return {"verbose": set_verbose(bool(payload.get("verbose", True)))}

    @app.post("/api/logs/clear")
    def logs_clear() -> dict[str, Any]:
        clear_logs()
        return {"ok": True}

    # --- Static Frontend SPA ---

    if WEB_DIST_DIR.exists() and (WEB_DIST_DIR / "index.html").exists():
        assets_dir = WEB_DIST_DIR / "assets"
        if assets_dir.exists():
            app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

        @app.get("/{full_path:path}")
        def serve_spa(full_path: str):
            if full_path.startswith("api/"):
                return JSONResponse({"detail": "Not found"}, status_code=404)
            candidate = WEB_DIST_DIR / full_path
            if full_path and candidate.is_file():
                return FileResponse(candidate)
            return FileResponse(WEB_DIST_DIR / "index.html")

    return app
