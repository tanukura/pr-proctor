"""Background supervisor orchestrating Spark telemetry, Auto-Yield, GitHub PR polling, Prism reviews, and SmolVM."""

from __future__ import annotations

import threading
import time
import uuid
from typing import Any

from pr_proctor.db import ProctorStore
from pr_proctor.github_bridge import (
    approve_pr_on_github,
    compute_pr_workflow,
    discover_repos,
    get_gh_identity,
    get_gh_token,
    merge_pr_on_github,
    poll_outgoing_prs,
    poll_repo_prs,
    post_pr_review,
    prism_app_configured,
    resolve_posting_mode,
    should_auto_approve,
    should_auto_merge,
    should_auto_review,
)
from pr_proctor.logging_bus import get_logger
from pr_proctor.models import (
    AutoYieldState,
    ControlOverview,
    EndpointTelemetry,
    PRItem,
    PRStatus,
    RepoConfig,
    ReviewRunMetric,
    SandboxStatus,
    TelemetryPoint,
    utc_now_iso,
)
from pr_proctor.prism_bridge import run_prism_review
from pr_proctor.sandbox import inspect_sandbox, run_pr_in_sandbox, start_sandboxd, stop_sandboxd
from pr_proctor.telemetry import AutoYieldController, probe_endpoint

log = get_logger("worker")


class _RunMetricsSampler:
    """Samples live tok/s & VRAM from the active LLM endpoint while a Prism PR review runs."""

    def __init__(self, pr_id: str, model: str) -> None:
        self.pr_id = pr_id
        self.model = model
        self._lock = threading.Lock()
        self._last_mono: float | None = None
        self.decode_samples: list[float] = []
        self.prefill_samples: list[float] = []
        self.peak_decode: float = 0.0
        self.peak_prefill: float = 0.0
        self.peak_vram: int = 0
        self.est_decode_tokens: float = 0.0
        self.est_prefill_tokens: float = 0.0
        self.sample_count: int = 0

    def add_sample(self, tel: EndpointTelemetry, now_mono: float | None = None) -> None:
        now = time.monotonic() if now_mono is None else now_mono
        with self._lock:
            dt = 0.0 if self._last_mono is None else max(0.0, min(15.0, now - self._last_mono))
            self._last_mono = now
            self.sample_count += 1
            if tel.decode_tps > 0.1:
                self.decode_samples.append(tel.decode_tps)
                self.peak_decode = max(self.peak_decode, tel.decode_tps)
                self.est_decode_tokens += tel.decode_tps * dt
            if tel.prefill_tps > 0.1:
                self.prefill_samples.append(tel.prefill_tps)
                self.peak_prefill = max(self.peak_prefill, tel.prefill_tps)
                self.est_prefill_tokens += tel.prefill_tps * dt
            if tel.memory_active_bytes > self.peak_vram:
                self.peak_vram = tel.memory_active_bytes

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            avg_dec = round(sum(self.decode_samples) / len(self.decode_samples), 1) if self.decode_samples else 0.0
            avg_pre = round(sum(self.prefill_samples) / len(self.prefill_samples), 1) if self.prefill_samples else 0.0
            return {
                "pr_id": self.pr_id,
                "model": self.model,
                "avg_decode_tps": avg_dec,
                "peak_decode_tps": round(self.peak_decode, 1),
                "avg_prefill_tps": avg_pre,
                "peak_prefill_tps": round(self.peak_prefill, 1),
                "peak_vram_bytes": self.peak_vram,
                "estimated_decode_tokens": int(round(self.est_decode_tokens)),
                "estimated_prefill_tokens": int(round(self.est_prefill_tokens)),
                "sample_count": self.sample_count,
            }


class ProctorWorker:
    """Single-process supervisor coordinating telemetry, GitHub polling, and serial Prism dispatch."""

    def __init__(self, store: ProctorStore, bento: Any | None = None) -> None:
        self.store = store
        self.bento = bento
        self.yield_ctrl = AutoYieldController()
        self._stop_event = threading.Event()
        self._lock = threading.RLock()
        self._last_cluster_busy: bool | None = None

        self._telemetry_thread: threading.Thread | None = None
        self._dispatch_thread: threading.Thread | None = None
        self._active_review_thread: threading.Thread | None = None
        self._active_pr_id: str | None = None
        self._active_sampler: _RunMetricsSampler | None = None
        self._active_log_lines: list[str] = []
        self._cancel_event: threading.Event | None = None

        self._latest_telemetry: dict[str, EndpointTelemetry] = {}
        self._latest_auto_yield: AutoYieldState = AutoYieldState(
            state="paused_manual",
            reason="Initializing...",
        )
        self._latest_sandbox: SandboxStatus = SandboxStatus()
        self._github_user: str = ""
        self._github_orgs: list[str] = []
        self._last_poll_mono: float = 0.0
        self._last_sandbox_mono: float = 0.0

    def start(self) -> None:
        recovered = self.store.reset_interrupted_reviews()
        if recovered:
            log.warning("Recovered %d interrupted PR review(s) back into durable backlog", recovered)

        self._stop_event.clear()
        self._telemetry_thread = threading.Thread(target=self._telemetry_loop, name="proctor-telemetry", daemon=True)
        self._dispatch_thread = threading.Thread(target=self._dispatch_loop, name="proctor-dispatch", daemon=True)
        self._telemetry_thread.start()
        self._dispatch_thread.start()
        log.info("ProctorWorker supervisor started")

    def stop(self) -> None:
        self._stop_event.set()
        if self._cancel_event:
            self._cancel_event.set()
        for t in (self._telemetry_thread, self._dispatch_thread):
            if t and t.is_alive():
                t.join(timeout=3.0)
        log.info("ProctorWorker supervisor stopped")

    # --- Telemetry & Auto-Yield ---

    def _telemetry_loop(self) -> None:
        # Resolve GitHub identity once in background so startup never blocks
        try:
            user, orgs = get_gh_identity()
            with self._lock:
                self._github_user = user
                self._github_orgs = orgs
            if user:
                log.info("Authenticated with GitHub CLI as @%s (orgs: %s)", user, ", ".join(orgs) or "none")
        except Exception as exc:
            log.debug("GitHub identity probe failed: %s", exc)

        # Initial sandbox probe
        try:
            self.refresh_sandbox_status()
        except Exception:
            pass

        while not self._stop_event.is_set():
            try:
                self.refresh_telemetry_now()
            except Exception as exc:
                log.debug("Telemetry tick error: %s", exc)

            # Refresh sandbox status every 30s
            now = time.monotonic()
            if now - self._last_sandbox_mono >= 30.0:
                try:
                    self.refresh_sandbox_status()
                except Exception:
                    pass

            interval = max(1, int(self.store.get_settings().telemetry_interval_s))
            self._stop_event.wait(timeout=interval)

    def refresh_telemetry_now(self) -> list[EndpointTelemetry]:
        settings = self.store.get_settings()
        endpoints = self.store.list_endpoints()
        results: list[EndpointTelemetry] = []
        primary_tel: EndpointTelemetry | None = None

        for ep in endpoints:
            if not ep.enabled:
                tel = EndpointTelemetry(
                    endpoint_id=ep.id,
                    name=ep.name,
                    kind=ep.kind,
                    online=False,
                    status="offline",
                    error="Disabled",
                )
            else:
                tel = probe_endpoint(ep, timeout=3.0)
            results.append(tel)
            with self._lock:
                self._latest_telemetry[ep.id] = tel
            if ep.is_primary_yield_source:
                primary_tel = tel
                with self._lock:
                    act_pr = self._active_pr_id or ""
                self.store.record_telemetry(
                    TelemetryPoint(
                        timestamp=tel.checked_at,
                        endpoint_id=tel.endpoint_id,
                        connections=tel.connections,
                        decode_tps=tel.decode_tps,
                        prefill_tps=tel.prefill_tps,
                        memory_active_bytes=tel.memory_active_bytes,
                        status=tel.status,
                        active_pr_id=act_pr,
                        active_model=tel.active_model or settings.finder_model,
                    )
                )

        if primary_tel is None and results:
            primary_tel = results[0]

        with self._lock:
            prism_jobs = 1 if self._active_pr_id else 0
            ay = self.yield_ctrl.evaluate(
                settings=settings,
                primary_telemetry=primary_tel,
                prism_active_jobs=prism_jobs,
            )
            self._latest_auto_yield = ay
            is_busy = bool(
                ay.state == "yielding_busy"
                or (primary_tel is not None and primary_tel.online and primary_tel.connections > 0)
            )
            prev_busy = self._last_cluster_busy
            self._last_cluster_busy = is_busy

        if self.bento is not None and primary_tel is not None and primary_tel.online and prev_busy != is_busy:
            topic = "cluster.busy" if is_busy else "cluster.idle"
            self.bento.publish(
                topic,
                {
                    "endpoint_id": primary_tel.endpoint_id,
                    "endpoint_name": primary_tel.name,
                    "connections": primary_tel.connections,
                    "decode_tps": primary_tel.decode_tps,
                    "active_model": primary_tel.active_model or settings.finder_model,
                    "auto_yield_state": ay.state,
                },
            )
        return results

    def probe_single_endpoint(self, endpoint_id: str) -> EndpointTelemetry | None:
        ep = self.store.get_endpoint(endpoint_id)
        if not ep:
            return None
        tel = probe_endpoint(ep, timeout=4.0)
        with self._lock:
            self._latest_telemetry[ep.id] = tel
        return tel

    # --- Dispatch & GitHub Polling Loop ---

    def _dispatch_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                settings = self.store.get_settings()
                now = time.monotonic()

                # 1. Poll watched repos & outgoing external PRs on schedule (always discovers even when Master is OFF)
                if now - self._last_poll_mono >= max(15, int(settings.poll_interval_s)):
                    self._last_poll_mono = now
                    watched = [r for r in self.store.list_repos() if r.watched]
                    if watched or settings.track_outgoing_prs:
                        self.poll_watched_repos_now()

                # 2. Dispatch next queued PR only if Master ON + Auto-Yield ready + no active Prism job
                with self._lock:
                    busy = self._active_pr_id is not None
                    ay = self._latest_auto_yield
                if settings.enabled and not busy and ay.state == "ready":
                    nxt = self.store.next_queued_pr()
                    if nxt is not None:
                        self._launch_review_async(nxt.id, force=False)
            except Exception as exc:
                log.debug("Dispatch loop error: %s", exc)

            self._stop_event.wait(timeout=2.0)

    # --- Repo Discovery & PR Polling ---

    def discover_github_repos(self) -> list[RepoConfig]:
        if not self._github_user:
            user, orgs = get_gh_identity()
            with self._lock:
                self._github_user = user
                self._github_orgs = orgs
        discovered = discover_repos()
        for repo in discovered:
            existing = self.store.get_repo(repo.full_name)
            if existing:
                # Preserve user's watched/autonomy toggles while updating metadata
                was_fork = existing.is_fork
                existing.private = repo.private
                existing.default_branch = repo.default_branch
                existing.owner_type = repo.owner_type
                existing.is_fork = repo.is_fork
                # When migrating an existing DB row newly identified as a fork, disable auto-watch
                if repo.is_fork and not was_fork:
                    existing.watched = False
                self.store.upsert_repo(existing)
            else:
                self.store.upsert_repo(repo)
        return self.store.list_repos()

    def enrich_pr_workflow(self, pr: PRItem) -> PRItem:
        settings = self.store.get_settings()
        repo = self.store.get_repo(pr.repo_full_name)
        with self._lock:
            ay = self._latest_auto_yield
            active_id = self._active_pr_id
        stage, reason, nxt = compute_pr_workflow(
            pr=pr,
            repo=repo,
            settings=settings,
            auto_yield=ay,
            active_pr_id=active_id,
        )
        pr.workflow_stage = stage
        pr.stage_reason = reason
        pr.next_action = nxt
        return pr

    def enrich_prs_workflow(self, prs: list[PRItem]) -> list[PRItem]:
        settings = self.store.get_settings()
        repos_map = {r.full_name.lower(): r for r in self.store.list_repos()}
        with self._lock:
            ay = self._latest_auto_yield
            active_id = self._active_pr_id
        for pr in prs:
            repo = repos_map.get(pr.repo_full_name.lower())
            stage, reason, nxt = compute_pr_workflow(
                pr=pr,
                repo=repo,
                settings=settings,
                auto_yield=ay,
                active_pr_id=active_id,
            )
            pr.workflow_stage = stage
            pr.stage_reason = reason
            pr.next_action = nxt
        return prs

    def poll_watched_repos_now(self) -> int:
        settings = self.store.get_settings()
        if not self._github_user:
            user, orgs = get_gh_identity()
            if user:
                with self._lock:
                    self._github_user = user
                    self._github_orgs = orgs

        all_repos = self.store.list_repos()
        watched = [
            r
            for r in all_repos
            if r.watched and (settings.include_forks or not r.is_fork)
        ]
        owner_login = self._github_user
        with self._lock:
            ay = self._latest_auto_yield
            active_id = self._active_pr_id

        total_seen = 0
        for repo in watched:
            prs = poll_repo_prs(repo.full_name, owner_login=owner_login)
            repo.last_polled_at = utc_now_iso()
            self.store.upsert_repo(repo)
            for incoming in prs:
                total_seen += 1
                existing = self.store.get_pr(incoming.id)
                if existing is None:
                    # If GitHub already has a Prism verdict / approval, preserve that imported state
                    if incoming.github_posted or incoming.github_approved:
                        log.info(
                            "Hydrated existing GitHub/Prism review state for %s (%s)",
                            incoming.id,
                            incoming.verdict or "approved",
                        )
                    elif should_auto_review(incoming, repo):
                        incoming.status = PRStatus.QUEUED
                        incoming.queued_at = utc_now_iso()
                        log.info("Backlogged new PR %s (%s) per repo policy", incoming.id, incoming.author_category)
                    else:
                        incoming.status = PRStatus.DISCOVERED
                    stage, reason, nxt = compute_pr_workflow(incoming, repo, settings, ay, active_id)
                    incoming.workflow_stage = stage
                    incoming.stage_reason = reason
                    incoming.next_action = nxt
                    self.store.upsert_pr(incoming)
                else:
                    # Update metadata; sync live GitHub approval/posted state; re-queue on new commit
                    sha_changed = bool(incoming.head_sha and existing.head_sha and incoming.head_sha != existing.head_sha)
                    existing.title = incoming.title
                    existing.is_draft = incoming.is_draft
                    existing.pr_state = incoming.pr_state
                    existing.review_decision = incoming.review_decision
                    existing.ci_status = incoming.ci_status
                    existing.checks_summary = incoming.checks_summary
                    existing.upstream_reviews = incoming.upstream_reviews
                    existing.base_ref = incoming.base_ref
                    existing.head_ref = incoming.head_ref
                    existing.url = incoming.url
                    existing.author_category = incoming.author_category
                    existing.is_external_submission = False
                    if incoming.github_approved:
                        existing.github_approved = True
                    if incoming.github_posted and not existing.github_posted:
                        existing.github_posted = True
                        existing.github_posted_as = incoming.github_posted_as
                        if not existing.report_markdown and incoming.report_markdown:
                            existing.report_markdown = incoming.report_markdown
                        if not existing.verdict and incoming.verdict:
                            existing.verdict = incoming.verdict
                            if incoming.verdict == "APPROVE":
                                existing.status = PRStatus.APPROVED
                            elif incoming.verdict == "REQUEST_CHANGES":
                                existing.status = PRStatus.CHANGES_REQUESTED
                    if sha_changed and existing.status not in (PRStatus.REVIEWING, PRStatus.SMOLVM_VERIFYING):
                        existing.head_sha = incoming.head_sha
                        existing.github_approved = incoming.github_approved
                        if should_auto_review(existing, repo):
                            existing.status = PRStatus.QUEUED
                            existing.queued_at = utc_now_iso()
                            existing.summary = "New commit pushed — re-queued"
                            log.info("New commit on %s — re-queued for Prism review", existing.id)
                    stage, reason, nxt = compute_pr_workflow(existing, repo, settings, ay, active_id)
                    existing.workflow_stage = stage
                    existing.stage_reason = reason
                    existing.next_action = nxt
                    self.store.upsert_pr(existing)

        # Poll outgoing PRs authored by @me on external repositories (strictly Dashboard Only)
        if settings.track_outgoing_prs and owner_login:
            managed_owners = set(self._github_orgs) | {owner_login}
            managed_repos = {r.full_name for r in all_repos if not r.is_fork}
            existing_ext = {p.id: p for p in self.store.list_prs() if p.is_external_submission}
            outgoing = poll_outgoing_prs(
                user_login=owner_login,
                managed_owners=managed_owners,
                managed_repos=managed_repos,
                include_closed=settings.include_closed_outgoing,
                existing_by_id=existing_ext,
            )
            for out_pr in outgoing:
                total_seen += 1
                existing = self.store.get_pr(out_pr.id)
                if existing is None:
                    stage, reason, nxt = compute_pr_workflow(out_pr, None, settings, ay, active_id)
                    out_pr.workflow_stage = stage
                    out_pr.stage_reason = reason
                    out_pr.next_action = nxt
                    self.store.upsert_pr(out_pr)
                else:
                    sha_changed = bool(out_pr.head_sha and existing.head_sha and out_pr.head_sha != existing.head_sha)
                    existing.is_external_submission = True
                    existing.title = out_pr.title
                    existing.is_draft = out_pr.is_draft
                    existing.pr_state = out_pr.pr_state
                    existing.review_decision = out_pr.review_decision
                    existing.ci_status = out_pr.ci_status
                    existing.checks_summary = out_pr.checks_summary
                    existing.upstream_reviews = out_pr.upstream_reviews
                    existing.base_ref = out_pr.base_ref
                    existing.head_ref = out_pr.head_ref
                    existing.url = out_pr.url
                    existing.github_approved = out_pr.github_approved
                    if sha_changed and existing.status not in (PRStatus.REVIEWING, PRStatus.SMOLVM_VERIFYING):
                        existing.head_sha = out_pr.head_sha
                        existing.status = PRStatus.DISCOVERED
                        existing.verdict = ""
                        existing.blocking_count = 0
                        existing.advisory_count = 0
                        existing.summary = "New commit pushed upstream — click Play for fresh local self-review"
                    stage, reason, nxt = compute_pr_workflow(existing, None, settings, ay, active_id)
                    existing.workflow_stage = stage
                    existing.stage_reason = reason
                    existing.next_action = nxt
                    self.store.upsert_pr(existing)
        return total_seen

    # --- Active Prism Review Execution ---

    def trigger_review_now(self, pr_id: str) -> PRItem | None:
        pr = self.store.get_pr(pr_id)
        if not pr:
            return None
        with self._lock:
            if self._active_pr_id is not None:
                # Queue it up next if something is already running
                pr.status = PRStatus.QUEUED
                pr.queued_at = utc_now_iso()
                return self.store.upsert_pr(pr)
        self._launch_review_async(pr_id, force=True)
        return self.store.get_pr(pr_id)

    def cancel_active_review(self) -> bool:
        with self._lock:
            if self._cancel_event and self._active_pr_id:
                self._cancel_event.set()
                return True
        return False

    def _launch_review_async(self, pr_id: str, force: bool = False) -> None:
        with self._lock:
            if self._active_pr_id is not None:
                return
            self._active_pr_id = pr_id
            self._cancel_event = threading.Event()
            cancel_ev = self._cancel_event

        t = threading.Thread(
            target=self._execute_review,
            args=(pr_id, cancel_ev, force),
            name=f"prism-review-{pr_id}",
            daemon=True,
        )
        self._active_review_thread = t
        t.start()

    def _execute_review(self, pr_id: str, cancel_ev: threading.Event, force: bool) -> None:
        try:
            pr = self.store.get_pr(pr_id)
            if not pr:
                return
            settings = self.store.get_settings()
            finder_ep = self.store.get_endpoint(settings.finder_endpoint_id)
            checker_ep = self.store.get_endpoint(settings.checker_endpoint_id)
            repo = self.store.get_repo(pr.repo_full_name)

            pr.status = PRStatus.REVIEWING
            pr.started_at = utc_now_iso()
            start_banner = f"[proctor] Launching Prism review for {pr.id} (finder={settings.finder_model}, checker={settings.checker_model})..."
            with self._lock:
                self._active_log_lines = [start_banner]
            pr.review_logs = start_banner
            pr.summary = f"Reviewing via {settings.finder_model}..."
            self.store.upsert_pr(pr)

            token = get_gh_token()
            if not token:
                pr.status = PRStatus.ERROR
                pr.verdict = "ERROR"
                pr.summary = "GitHub token unavailable (`gh auth login` required)."
                pr.finished_at = utc_now_iso()
                self.store.upsert_pr(pr)
                return

            last_flush_mono = time.monotonic()

            def _on_line(line: str) -> None:
                nonlocal last_flush_mono
                with self._lock:
                    self._active_log_lines.append(line)
                    if len(self._active_log_lines) > 500:
                        self._active_log_lines = self._active_log_lines[-400:]
                    snapshot_text = "\n".join(self._active_log_lines[-200:])
                now_m = time.monotonic()
                if now_m - last_flush_mono >= 1.5:
                    last_flush_mono = now_m
                    cur = self.store.get_pr(pr_id)
                    if cur:
                        cur.review_logs = snapshot_text
                        self.store.upsert_pr(cur)

            sampler = _RunMetricsSampler(pr_id=pr.id, model=settings.finder_model)
            with self._lock:
                self._active_sampler = sampler
            sampler_stop = threading.Event()
            sample_ep = finder_ep or checker_ep

            def _sample_loop() -> None:
                while not sampler_stop.is_set() and not self._stop_event.is_set():
                    cur_settings = self.store.get_settings()
                    probe_every = max(0.5, min(15.0, float(cur_settings.active_probe_interval_s)))
                    if sample_ep and sample_ep.enabled:
                        try:
                            tel = probe_endpoint(sample_ep, timeout=2.0)
                            sampler.add_sample(tel)
                            with self._lock:
                                self._latest_telemetry[sample_ep.id] = tel
                            if sample_ep.is_primary_yield_source:
                                self.store.record_telemetry(
                                    TelemetryPoint(
                                        timestamp=tel.checked_at,
                                        endpoint_id=tel.endpoint_id,
                                        connections=tel.connections,
                                        decode_tps=tel.decode_tps,
                                        prefill_tps=tel.prefill_tps,
                                        memory_active_bytes=tel.memory_active_bytes,
                                        status=tel.status,
                                        active_pr_id=pr.id,
                                        active_model=tel.active_model or cur_settings.finder_model,
                                    )
                                )
                        except Exception:
                            pass
                    sampler_stop.wait(timeout=probe_every)

            t_sampler = threading.Thread(target=_sample_loop, name=f"tps-sampler-{pr.id}", daemon=True)
            t_sampler.start()

            try:
                result = run_prism_review(
                    pr_ref=pr.id,
                    settings=settings,
                    finder_ep=finder_ep,
                    checker_ep=checker_ep,
                    github_token=token,
                    on_log=_on_line,
                    cancel_event=cancel_ev,
                )
            finally:
                sampler_stop.set()
                t_sampler.join(timeout=2.0)

            snap = sampler.snapshot()
            finished_iso = utc_now_iso()
            run_id = f"run_{uuid.uuid4().hex[:12]}"
            run_metric = ReviewRunMetric(
                id=run_id,
                pr_id=pr.id,
                repo_full_name=pr.repo_full_name,
                pr_number=pr.number,
                pr_title=pr.title,
                finder_endpoint_id=settings.finder_endpoint_id,
                finder_model=settings.finder_model,
                checker_endpoint_id=settings.checker_endpoint_id,
                checker_model=settings.checker_model,
                verdict=result.verdict,
                blocking_count=result.blocking_count,
                advisory_count=result.advisory_count,
                duration_s=result.duration_s,
                avg_decode_tps=snap["avg_decode_tps"],
                peak_decode_tps=snap["peak_decode_tps"],
                avg_prefill_tps=snap["avg_prefill_tps"],
                peak_prefill_tps=snap["peak_prefill_tps"],
                peak_vram_bytes=snap["peak_vram_bytes"],
                estimated_decode_tokens=snap["estimated_decode_tokens"],
                estimated_prefill_tokens=snap["estimated_prefill_tokens"],
                llm_requests=result.llm_requests,
                tool_calls=result.tool_calls,
                sample_count=snap["sample_count"],
                summary=result.summary,
                report_markdown=result.report_markdown,
                review_logs=result.raw_logs,
                started_at=pr.started_at,
                finished_at=finished_iso,
            )
            self.store.record_review_run(run_metric)
            if self.bento is not None:
                self.bento.publish(
                    "benchmark.recorded",
                    {
                        "run_id": run_metric.id,
                        "pr_id": pr.id,
                        "model": settings.finder_model,
                        "checker_model": settings.checker_model,
                        "avg_decode_tps": snap["avg_decode_tps"],
                        "peak_decode_tps": snap["peak_decode_tps"],
                        "avg_prefill_tps": snap["avg_prefill_tps"],
                        "peak_prefill_tps": snap["peak_prefill_tps"],
                        "peak_vram_bytes": snap["peak_vram_bytes"],
                        "duration_s": result.duration_s,
                    },
                )
            log.info(
                "Recorded perf metrics for %s (%s): avg=%.1f t/s, peak=%.1f t/s, prefill=%.1f t/s, ~%d tok",
                pr.id,
                settings.finder_model,
                snap["avg_decode_tps"],
                snap["peak_decode_tps"],
                snap["avg_prefill_tps"],
                snap["estimated_decode_tokens"],
            )

            pr = self.store.get_pr(pr_id) or pr
            pr.verdict = result.verdict
            pr.blocking_count = result.blocking_count
            pr.advisory_count = result.advisory_count
            pr.summary = result.summary
            pr.report_markdown = result.report_markdown
            pr.review_logs = result.raw_logs
            pr.duration_s = result.duration_s
            pr.finished_at = utc_now_iso()

            if result.verdict == "APPROVE":
                pr.status = PRStatus.APPROVED
            elif result.verdict == "REQUEST_CHANGES":
                pr.status = PRStatus.CHANGES_REQUESTED
            elif result.verdict == "PARTIALLY REVIEWED":
                pr.status = PRStatus.PARTIAL
            elif result.verdict == "CANCELLED":
                pr.status = PRStatus.QUEUED
            else:
                pr.status = PRStatus.ERROR

            self.store.upsert_pr(pr)
            if self.bento is not None and result.verdict != "CANCELLED":
                self.bento.publish(
                    "pr.reviewed",
                    {
                        "pr_id": pr.id,
                        "repo_full_name": pr.repo_full_name,
                        "pr_number": pr.number,
                        "verdict": result.verdict,
                        "blocking_count": result.blocking_count,
                        "advisory_count": result.advisory_count,
                        "duration_s": result.duration_s,
                        "finder_model": settings.finder_model,
                        "checker_model": settings.checker_model,
                        "summary": result.summary,
                    },
                )

            # Optional automatic SmolVM verification when P0/P1 blocking issues found
            if (
                settings.smolvm_on_blocking
                and pr.status == PRStatus.CHANGES_REQUESTED
                and pr.blocking_count > 0
                and not cancel_ev.is_set()
            ):
                pr.status = PRStatus.SMOLVM_VERIFYING
                pr.smolvm_status = "running"
                self.store.upsert_pr(pr)
                sm_status, sm_out = run_pr_in_sandbox(pr, settings, github_token=token)
                pr.smolvm_status = sm_status
                pr.smolvm_output = sm_out
                pr.status = PRStatus.CHANGES_REQUESTED
                self.store.upsert_pr(pr)
                run_metric.smolvm_status = sm_status
                run_metric.smolvm_output = sm_out
                self.store.record_review_run(run_metric)

            # Optional autonomous GitHub posting / approval / merge according to repo policy + posting identity
            # Hard Safety Law: NEVER auto-post, approve, or merge on external submitted PRs.
            if (
                not pr.is_external_submission
                and repo
                and pr.status in (PRStatus.APPROVED, PRStatus.CHANGES_REQUESTED, PRStatus.PARTIAL)
            ):
                mode = resolve_posting_mode(settings.posting_mode, repo)
                if pr.status == PRStatus.APPROVED and should_auto_approve(pr, repo):
                    ok, msg = approve_pr_on_github(pr.repo_full_name, pr.number, pr.report_markdown, mode)
                    if ok:
                        pr.github_posted = True
                        pr.github_posted_as = mode.value
                        pr.github_approved = True
                        self.store.upsert_pr(pr)
                        if should_auto_merge(pr, repo):
                            merge_pr_on_github(pr.repo_full_name, pr.number)
                    else:
                        log.info("Auto-approve skipped for %s: %s", pr.id, msg)
                elif mode.value != "dashboard_only":
                    # Auto-approve is disabled for this PR, so post review feedback as a comment (never auto-approve)
                    ok, msg = post_pr_review(
                        pr.repo_full_name,
                        pr.number,
                        pr.verdict,
                        pr.report_markdown,
                        mode,
                        allow_approve=False,
                    )
                    if ok:
                        pr.github_posted = True
                        pr.github_posted_as = mode.value
                        self.store.upsert_pr(pr)
        finally:
            with self._lock:
                self._active_pr_id = None
                self._active_sampler = None
                self._active_log_lines = []
                self._cancel_event = None

    # --- Sandbox ---

    def refresh_sandbox_status(self) -> SandboxStatus:
        settings = self.store.get_settings()
        st = inspect_sandbox(settings.wsl_distro)
        with self._lock:
            self._latest_sandbox = st
            self._last_sandbox_mono = time.monotonic()
        return st

    def start_sandbox(self) -> SandboxStatus:
        settings = self.store.get_settings()
        st = start_sandboxd(settings.wsl_distro)
        with self._lock:
            self._latest_sandbox = st
        return st

    def stop_sandbox(self) -> SandboxStatus:
        settings = self.store.get_settings()
        st = stop_sandboxd(settings.wsl_distro)
        with self._lock:
            self._latest_sandbox = st
        return st

    def run_sandbox_for_pr(self, pr_id: str, command: str = "") -> PRItem | None:
        pr = self.store.get_pr(pr_id)
        if not pr:
            return None
        settings = self.store.get_settings()
        token = get_gh_token()
        prev_status = pr.status
        pr.status = PRStatus.SMOLVM_VERIFYING
        pr.smolvm_status = "running"
        pr.smolvm_output = "Launching isolated WSL2/SmolVM check..."
        self.store.upsert_pr(pr)

        def _bg() -> None:
            sm_status, sm_out = run_pr_in_sandbox(pr, settings, command=command, github_token=token)
            latest = self.store.get_pr(pr_id)
            if latest:
                latest.smolvm_status = sm_status
                latest.smolvm_output = sm_out
                if latest.status == PRStatus.SMOLVM_VERIFYING:
                    latest.status = prev_status if prev_status != PRStatus.SMOLVM_VERIFYING else PRStatus.DISCOVERED
                self.store.upsert_pr(latest)

        threading.Thread(target=_bg, name=f"smolvm-{pr_id}", daemon=True).start()
        return self.store.get_pr(pr_id)

    # --- Webhook (Future GitHub App Ready) ---

    def handle_webhook_event(self, event: str, payload: dict[str, Any]) -> dict[str, Any]:
        if event != "pull_request":
            return {"ignored": True, "reason": f"Unhandled event {event}"}
        action = str(payload.get("action") or "")
        if action not in ("opened", "reopened", "synchronize", "ready_for_review"):
            return {"ignored": True, "reason": f"Unhandled action {action}"}
        repo_obj = payload.get("repository") or {}
        pr_obj = payload.get("pull_request") or {}
        full_name = str(repo_obj.get("full_name") or "")
        num = int(pr_obj.get("number") or 0)
        if not full_name or num <= 0:
            return {"ignored": True, "reason": "Missing repo or PR number"}

        repo = self.store.get_repo(full_name)
        if not repo or not repo.watched:
            return {"ignored": True, "reason": f"Repo {full_name} is not watched"}

        # Refresh PRs from GitHub so check-runs & classifications are consistent
        self.poll_watched_repos_now()
        return {"ok": True, "pr_id": f"{full_name}#{num}", "action": action}

    # --- Snapshot ---

    def get_overview(self) -> ControlOverview:
        settings = self.store.get_settings()
        endpoints_cfg = self.store.list_endpoints()
        with self._lock:
            tels: list[EndpointTelemetry] = []
            primary_id = ""
            for ep in endpoints_cfg:
                if ep.is_primary_yield_source:
                    primary_id = ep.id
                tel = self._latest_telemetry.get(ep.id)
                if tel is None:
                    tel = EndpointTelemetry(
                        endpoint_id=ep.id,
                        name=ep.name,
                        kind=ep.kind,
                        online=False,
                        status="offline",
                    )
                tels.append(tel)
            active_pr = self.store.get_pr(self._active_pr_id) if self._active_pr_id else None
            if active_pr is not None and self._active_log_lines:
                active_pr.review_logs = "\n".join(self._active_log_lines[-200:])
            ay = self._latest_auto_yield
            # Re-evaluate immediately so toggling Master ON/OFF reflects right away in UI
            primary_tel = next((t for t in tels if t.endpoint_id == primary_id), tels[0] if tels else None)
            ay = self.yield_ctrl.evaluate(
                settings=settings,
                primary_telemetry=primary_tel,
                prism_active_jobs=1 if self._active_pr_id else 0,
            )
            self._latest_auto_yield = ay
            sb = self._latest_sandbox
            gh_user = self._github_user
            gh_orgs = list(self._github_orgs)
            active_metrics = self._active_sampler.snapshot() if self._active_sampler else None

        history = self.store.get_telemetry_history(endpoint_id=primary_id or None, limit=120)
        recent_runs = self.store.list_review_runs(limit=1)
        latest_run = recent_runs[0].model_dump() if recent_runs else None
        counts = self.store.counts_by_status()
        if active_pr is not None:
            active_pr = self.enrich_pr_workflow(active_pr)

        watched_count = sum(
            1 for r in self.store.list_repos() if r.watched and (settings.include_forks or not r.is_fork)
        )
        queued_n = counts.get("queued", 0)
        disc_n = counts.get("discovered", 0)
        out_open = counts.get("outgoing_open", 0)
        out_attn = counts.get("outgoing_attention", 0)

        yield_stage_status = (
            "ready"
            if ay.state == "ready"
            else ("holding" if ay.state in ("paused_manual", "yielding_busy", "cooling_down") else "offline")
        )
        prism_stage_status = "active" if active_pr is not None else ("holding" if queued_n > 0 else "idle")
        prism_why = (
            f"Actively reviewing {active_pr.id} with {settings.finder_model}."
            if active_pr is not None
            else (
                f"{queued_n} queued PR(s) waiting on Gate 3 ({ay.reason})"
                if queued_n > 0
                else (
                    f"Standby — last run {recent_runs[0].pr_id} ({recent_runs[0].verdict})."
                    if recent_runs
                    else "Idle — no PRs currently executing."
                )
            )
        )
        verdict_status = (
            "attention"
            if (counts.get("changes_requested", 0) > 0 or out_attn > 0)
            else ("ready" if counts.get("approved", 0) > 0 else "idle")
        )
        verdict_why = (
            f"{counts.get('approved', 0)} approved · {counts.get('changes_requested', 0)} blocked · "
            f"{out_open} open external PR(s)"
            + (f" ({out_attn} needing attention; Dashboard Only)." if out_attn else " (Dashboard Only).")
        )

        workflow_pipeline = [
            {
                "id": "sync",
                "step": 1,
                "title": "GitHub Sync & Discovery",
                "status": "ready" if (watched_count > 0 or settings.track_outgoing_prs) else "idle",
                "badge": f"{counts.get('total', 0)} PRs",
                "why": (
                    f"Polling {watched_count} watched repo(s) every {settings.poll_interval_s}s"
                    + (
                        f" + tracking your external PRs ({out_open} open)."
                        if settings.track_outgoing_prs
                        else " (external PR tracking OFF)."
                    )
                ),
                "target_tab": "repos",
            },
            {
                "id": "triage",
                "step": 2,
                "title": "Policy & Triage Gate",
                "status": "holding" if disc_n > 0 else "ready",
                "badge": f"{queued_n} queued · {disc_n} held",
                "why": (
                    f"{queued_n} PR(s) promoted to queue; {disc_n} PR(s) held by draft/author/external rules."
                    if (queued_n or disc_n)
                    else "Evaluates bot/own/external & draft rules per repository."
                ),
                "target_tab": "prs",
            },
            {
                "id": "yield",
                "step": 3,
                "title": "Spark & Auto-Yield Gate",
                "status": yield_stage_status,
                "badge": ay.state.replace("_", " "),
                "why": ay.reason or "Monitors primary Spark cluster connections & idle cooldown.",
                "target_tab": "models",
            },
            {
                "id": "prism",
                "step": 4,
                "title": "Prism Finder + Verifier",
                "status": prism_stage_status,
                "badge": "running" if active_pr is not None else (f"{queued_n} waiting" if queued_n else "standby"),
                "why": prism_why,
                "target_tab": "prs",
            },
            {
                "id": "sandbox",
                "step": 5,
                "title": "SmolVM Repro Gate",
                "status": "active"
                if sb.active_runs > 0
                else ("ready" if sb.kvm_available else "offline"),
                "badge": "auto P0/P1" if settings.smolvm_on_blocking else "manual",
                "why": (
                    f"WSL2 /dev/kvm ready — {'auto-verifies blocking findings' if settings.smolvm_on_blocking else 'on-demand sandbox checks'}."
                    if sb.kvm_available
                    else "WSL2 /dev/kvm unavailable — sandbox checks skipped unless enabled."
                ),
                "target_tab": "sandbox",
            },
            {
                "id": "verdict",
                "step": 6,
                "title": "Verdict & Upstream Track",
                "status": verdict_status,
                "badge": f"{out_attn} ext attn" if out_attn > 0 else f"{counts.get('approved', 0)} ready",
                "why": verdict_why,
                "target_tab": "prs",
            },
        ]

        return ControlOverview(
            settings=settings,
            auto_yield=ay,
            endpoints=tels,
            telemetry_history=history,
            sandbox=sb,
            github_user=gh_user,
            github_orgs=gh_orgs,
            counts=counts,
            active_pr=active_pr,
            extra={
                "active_run_metrics": active_metrics,
                "latest_run": latest_run,
                "prism_app_configured": prism_app_configured(),
                "workflow_pipeline": workflow_pipeline,
                "bento_peers": self.bento.discover_peers() if self.bento is not None else [],
                "bento_verified_models_count": len(self.bento.verified_models) if self.bento is not None else 0,
            },
        )
