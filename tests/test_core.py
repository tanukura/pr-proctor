"""Unit and API tests for pr-proctor persistence, Auto-Yield, policy evaluation, Prism sync, and REST API."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient

from pr_proctor.api import create_app
from pr_proctor.db import ProctorStore
from pr_proctor.github_bridge import (
    _extract_github_review_state,
    classify_author,
    default_repo_config,
    resolve_posting_mode,
    should_auto_approve,
    should_auto_merge,
    should_auto_review,
)
from pr_proctor.models import (
    EndpointKind,
    EndpointTelemetry,
    PostingMode,
    PRItem,
    PRStatus,
    ProctorSettings,
    RepoConfig,
    ReviewRunMetric,
)
from pr_proctor.prism_bridge import parse_prism_output, sync_prism_config, windows_to_wsl_path
from pr_proctor.telemetry import AutoYieldController
from pr_proctor.worker import _RunMetricsSampler


def test_store_backlog_durability_and_crash_recovery(tmp_path: Path) -> None:
    db_file = tmp_path / "state.db"
    store = ProctorStore(db_path=db_file)

    # Defaults start safely OFF, default posting identity to Prism Bot App, and seed endpoints
    settings = store.get_settings()
    assert settings.enabled is False
    assert settings.auto_yield is True
    assert settings.posting_mode == PostingMode.PRISM_APP
    assert len(store.list_endpoints()) == 3

    pr1 = PRItem(
        id="tanukura/model-mapper#1",
        repo_full_name="tanukura/model-mapper",
        number=1,
        title="Bump ruff",
        author="dependabot[bot]",
        author_category="bot",
        head_sha="abc123",
        status=PRStatus.REVIEWING,
        queued_at="2026-11-24T01:00:00+00:00",
    )
    pr2 = PRItem(
        id="tanukura/model-mapper#2",
        repo_full_name="tanukura/model-mapper",
        number=2,
        title="Bump vite",
        author="dependabot[bot]",
        author_category="bot",
        head_sha="def456",
        status=PRStatus.QUEUED,
        queued_at="2026-11-24T02:00:00+00:00",
    )
    store.upsert_pr(pr1)
    store.upsert_pr(pr2)

    # Simulate restart crash recovery
    store2 = ProctorStore(db_path=db_file)
    recovered = store2.reset_interrupted_reviews()
    assert recovered == 1
    nxt = store2.next_queued_pr()
    assert nxt is not None
    assert nxt.id == "tanukura/model-mapper#1"


def test_auto_yield_state_machine() -> None:
    ctrl = AutoYieldController()
    settings = ProctorSettings(enabled=False, auto_yield=True, idle_cooldown_s=60, finder_lanes=2, checker_lanes=2)
    idle_spark = EndpointTelemetry(
        endpoint_id="ep_spark_tp",
        name="Spark TP",
        kind=EndpointKind.SPARK,
        online=True,
        status="idle",
        connections=0,
        decode_tps=0.0,
    )
    busy_spark = EndpointTelemetry(
        endpoint_id="ep_spark_tp",
        name="Spark TP",
        kind=EndpointKind.SPARK,
        online=True,
        status="active",
        connections=1,
        decode_tps=48.2,
    )

    # 1. Master OFF -> paused_manual
    st = ctrl.evaluate(settings, idle_spark, prism_active_jobs=0, now_mono=100.0)
    assert st.state == "paused_manual"

    # 2. Master ON + Spark idle -> ready
    settings.enabled = True
    st = ctrl.evaluate(settings, idle_spark, prism_active_jobs=0, now_mono=105.0)
    assert st.state == "ready"

    # 3. Interactive traffic (code-puppy) hits Spark while Prism has 0 jobs -> yielding_busy
    st = ctrl.evaluate(settings, busy_spark, prism_active_jobs=0, now_mono=110.0)
    assert st.state == "yielding_busy"
    assert st.external_connections >= 1

    # 4. Traffic drops -> cooling_down for remaining 60s
    st = ctrl.evaluate(settings, idle_spark, prism_active_jobs=0, now_mono=130.0)
    assert st.state == "cooling_down"
    assert st.cooldown_remaining_s == 40

    # 5. Cooldown expires -> ready again
    st = ctrl.evaluate(settings, idle_spark, prism_active_jobs=0, now_mono=175.0)
    assert st.state == "ready"
    assert st.cooldown_remaining_s == 0

    # 6. Offline primary holds queue safely
    offline_spark = EndpointTelemetry(
        endpoint_id="ep_spark_tp",
        name="Spark TP",
        kind=EndpointKind.SPARK,
        online=False,
        status="offline",
    )
    st = ctrl.evaluate(settings, offline_spark, prism_active_jobs=0, now_mono=180.0)
    assert st.state == "offline"


def test_github_policy_rules() -> None:
    assert classify_author("dependabot[bot]", "maintainer") == "bot"
    assert classify_author("maintainer", "maintainer") == "own"
    assert classify_author("contributor42", "maintainer") == "external"

    repo = RepoConfig(
        full_name="tanukura/model-mapper",
        owner="tanukura",
        name="model-mapper",
        watched=True,
        auto_review_bots=True,
        auto_review_own=False,
        auto_review_external=True,
        include_drafts=False,
        auto_approve_bots=True,
        auto_merge_bots=True,
    )
    bot_pr = PRItem(
        id="tanukura/model-mapper#1",
        repo_full_name="tanukura/model-mapper",
        number=1,
        title="Bump ruff",
        author="dependabot[bot]",
        author_category="bot",
        head_sha="111",
        ci_status="success",
        verdict="APPROVE",
    )
    own_pr = PRItem(
        id="tanukura/model-mapper#2",
        repo_full_name="tanukura/model-mapper",
        number=2,
        title="My feature",
        author="maintainer",
        author_category="own",
        head_sha="222",
    )
    draft_ext = PRItem(
        id="tanukura/model-mapper#3",
        repo_full_name="tanukura/model-mapper",
        number=3,
        title="WIP",
        author="someone",
        author_category="external",
        is_draft=True,
        head_sha="333",
    )

    assert should_auto_review(bot_pr, repo) is True
    assert should_auto_review(own_pr, repo) is False
    assert should_auto_review(draft_ext, repo) is False
    assert should_auto_approve(bot_pr, repo) is True
    assert should_auto_merge(bot_pr, repo) is True

    # Failing CI blocks auto-approve and auto-merge
    bot_pr.ci_status = "failure"
    assert should_auto_approve(bot_pr, repo) is False
    assert should_auto_merge(bot_pr, repo) is False

    # Posting mode override
    assert resolve_posting_mode(PostingMode.DASHBOARD_ONLY, repo) == PostingMode.DASHBOARD_ONLY
    repo.posting_mode_override = "user_gh"
    assert resolve_posting_mode(PostingMode.DASHBOARD_ONLY, repo) == PostingMode.USER_GH

    # Default discovery policy: public repos watched + bot review ON, auto-approve/merge OFF
    pub = default_repo_config("tanukura/model-mapper", private=False, owner_type="org")
    assert pub.watched is True
    assert pub.auto_review_bots is True
    assert pub.auto_approve_bots is False
    assert pub.auto_approve_all is False
    assert pub.auto_merge_bots is False
    assert pub.owner_type == "org"

    priv = default_repo_config("maintainer/secret-repo", private=True, owner_type="user")
    assert priv.watched is False
    assert priv.auto_approve_bots is False
    assert priv.auto_merge_bots is False
    assert priv.owner_type == "user"

    # Forked repos are never auto-watched even when public
    forked = default_repo_config("maintainer/some-fork", private=False, owner_type="user", is_fork=True)
    assert forked.is_fork is True
    assert forked.watched is False


def test_prism_config_sync_and_output_parser(tmp_path: Path) -> None:
    assert windows_to_wsl_path(r"C:\workspace\prism\data") == "/mnt/c/workspace/prism/data"

    settings = ProctorSettings(
        prism_workspace_dir=str(tmp_path),
        finder_lanes=3,
        checker_lanes=2,
        compact_at=98304,
    )
    cfg_path = sync_prism_config(settings)
    data = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert data["finder"] != data["checker"]
    assert data["lanes"][data["finder"]] == 3
    assert data["lanes"][data["checker"]] == 2
    assert data["compact_at"][data["finder"]] == 98304

    parsed = parse_prism_output(
        stdout="Running lenses...\nVerdict: REQUEST_CHANGES\nFound 2 blocking issues (P0, P1) and 1 advisory note.",
        stderr="",
        exit_code=0,
        duration_s=42.5,
    )
    assert parsed.verdict == "REQUEST_CHANGES"
    assert parsed.blocking_count == 2
    assert parsed.advisory_count == 1
    assert parsed.duration_s == 42.5


def test_fastapi_endpoints_smoke(tmp_path: Path) -> None:
    store = ProctorStore(db_path=tmp_path / "api.db")
    app = create_app(store=store, start_worker=False)
    client = TestClient(app)

    r = client.get("/api/health")
    assert r.status_code == 200
    assert r.json()["app"] == "pr-proctor"

    ov = client.get("/api/overview").json()
    assert ov["settings"]["enabled"] is False
    assert ov["auto_yield"]["state"] == "paused_manual"

    # Toggle master ON via API & verify probing interval persistence
    toggled = client.post("/api/toggle", json={"enabled": True, "idle_cooldown_s": 45}).json()
    assert toggled["settings"]["enabled"] is True
    assert toggled["settings"]["idle_cooldown_s"] == 45

    updated_s = client.put("/api/settings", json={"telemetry_interval_s": 2, "active_probe_interval_s": 1.0}).json()
    assert updated_s["telemetry_interval_s"] == 2
    assert updated_s["active_probe_interval_s"] == 1.0

    # Repo update & PR queue endpoints
    repo = client.put("/api/repos/tanukura/model-mapper", json={"watched": True, "auto_approve_bots": True}).json()
    assert repo["watched"] is True
    assert repo["auto_approve_bots"] is True

    store.upsert_pr(
        PRItem(
            id="tanukura/model-mapper#9",
            repo_full_name="tanukura/model-mapper",
            number=9,
            title="Test PR",
            author="dependabot[bot]",
            author_category="bot",
            head_sha="999",
        )
    )
    q = client.post("/api/prs/tanukura/model-mapper/9/queue").json()
    assert q["status"] == "queued"

    sk = client.post("/api/prs/tanukura/model-mapper/9/skip").json()
    assert sk["status"] == "skipped"


def test_review_run_metrics_and_csv_export(tmp_path: Path) -> None:
    sampler = _RunMetricsSampler(pr_id="tanukura/model-mapper#1", model="DeepSeek-V4.1-Flash-1017")
    # Idle samples (0.0 t/s) before & after active job work must NOT dilute job averages
    sampler.add_sample(
        EndpointTelemetry(
            endpoint_id="ep_spark_tp",
            name="Spark",
            kind=EndpointKind.SPARK,
            online=True,
            decode_tps=0.0,
            prefill_tps=0.0,
            memory_active_bytes=100_000_000_000,
        ),
        now_mono=5.0,
    )
    sampler.add_sample(
        EndpointTelemetry(
            endpoint_id="ep_spark_tp",
            name="Spark",
            kind=EndpointKind.SPARK,
            online=True,
            decode_tps=40.0,
            prefill_tps=320.0,
            memory_active_bytes=100_000_000_000,
        ),
        now_mono=10.0,
    )
    sampler.add_sample(
        EndpointTelemetry(
            endpoint_id="ep_spark_tp",
            name="Spark",
            kind=EndpointKind.SPARK,
            online=True,
            decode_tps=60.0,
            prefill_tps=480.0,
            memory_active_bytes=112_000_000_000,
        ),
        now_mono=15.0,
    )
    sampler.add_sample(
        EndpointTelemetry(
            endpoint_id="ep_spark_tp",
            name="Spark",
            kind=EndpointKind.SPARK,
            online=True,
            decode_tps=0.0,
            prefill_tps=0.0,
            memory_active_bytes=100_000_000_000,
        ),
        now_mono=20.0,
    )
    snap = sampler.snapshot()
    assert snap["avg_decode_tps"] == 50.0
    assert snap["peak_decode_tps"] == 60.0
    assert snap["avg_prefill_tps"] == 400.0
    assert snap["peak_prefill_tps"] == 480.0
    assert snap["peak_vram_bytes"] == 112_000_000_000
    assert snap["estimated_decode_tokens"] == 500  # 40*5 + 60*5

    store = ProctorStore(db_path=tmp_path / "metrics.db")
    store.record_review_run(
        ReviewRunMetric(
            id="run_test1",
            pr_id="tanukura/model-mapper#1",
            repo_full_name="tanukura/model-mapper",
            pr_number=1,
            pr_title="Bump actions/checkout",
            finder_model="DeepSeek-V4.1-Flash-1017",
            checker_model="DeepSeek-V4.1-Flash-1017",
            verdict="APPROVE",
            duration_s=38.2,
            avg_decode_tps=snap["avg_decode_tps"],
            peak_decode_tps=snap["peak_decode_tps"],
            avg_prefill_tps=snap["avg_prefill_tps"],
            peak_prefill_tps=snap["peak_prefill_tps"],
            peak_vram_bytes=snap["peak_vram_bytes"],
            estimated_decode_tokens=snap["estimated_decode_tokens"],
            llm_requests=14,
            tool_calls=20,
            sample_count=2,
        )
    )

    app = create_app(store=store, start_worker=False)
    client = TestClient(app)

    res = client.get("/api/metrics/runs").json()
    assert len(res["runs"]) == 1
    assert res["runs"][0]["pr_id"] == "tanukura/model-mapper#1"
    assert res["by_model"][0]["model"] == "DeepSeek-V4.1-Flash-1017"
    assert res["by_model"][0]["avg_decode_tps"] == 50.0
    assert res["by_model"][0]["approved_count"] == 1

    csv_resp = client.get("/api/metrics/export.csv")
    assert csv_resp.status_code == 200
    assert "tanukura/model-mapper#1" in csv_resp.text
    assert "DeepSeek-V4.1-Flash-1017" in csv_resp.text

    # Holistic PR review logs with cascading Org -> Repo -> PR filters
    store.record_review_run(
        ReviewRunMetric(
            id="run_test2",
            pr_id="otherorg/demo#7",
            repo_full_name="otherorg/demo",
            pr_number=7,
            pr_title="Fix auth check",
            finder_model="DeepSeek-V4.1-Flash-1017",
            verdict="REQUEST_CHANGES",
            summary="1 blocking issue",
            report_markdown="Verdict: REQUEST_CHANGES\nP0 auth bypass",
            review_logs="[prism] lens=security found P0",
        )
    )
    all_logs = client.get("/api/review-logs").json()
    assert all_logs["total"] == 2
    assert set(all_logs["facets"]["orgs"]) == {"otherorg", "tanukura"}

    org_logs = client.get("/api/review-logs?org=tanukura").json()
    assert org_logs["total"] == 1
    assert org_logs["entries"][0]["pr_id"] == "tanukura/model-mapper#1"

    repo_logs = client.get("/api/review-logs?org=otherorg&repo=otherorg/demo&pr_id=otherorg/demo%237").json()
    assert repo_logs["total"] == 1
    assert "P0 auth bypass" in repo_logs["entries"][0]["report_markdown"]

    q_logs = client.get("/api/review-logs?q=lens=security").json()
    assert q_logs["total"] == 1
    assert q_logs["entries"][0]["pr_id"] == "otherorg/demo#7"

    # Hydrating existing upstream Prism reviews directly from GitHub review payloads
    hydrated = _extract_github_review_state(
        reviews=[
            {
                "state": "APPROVED",
                "author": {"login": "prism[bot]"},
                "body": "Looks solid.\n<!-- autoreviewer:state APPROVE outside=0 complete=1 -->\n<!-- autoreviewer:verdict -->",
            }
        ],
        review_decision="APPROVED",
    )
    assert hydrated["github_approved"] is True
    assert hydrated["github_posted"] is True
    assert hydrated["imported_verdict"] == "APPROVE"
    assert "prism[bot]" in hydrated["github_posted_as"]
