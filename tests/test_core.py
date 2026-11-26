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
    compute_pr_workflow,
    default_repo_config,
    poll_outgoing_prs,
    resolve_posting_mode,
    should_auto_approve,
    should_auto_merge,
    should_auto_review,
)
from pr_proctor.models import (
    AutoYieldState,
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


def test_outgoing_external_prs_discovery_and_workflow_stages(monkeypatch) -> None:
    def fake_run_gh(args: list[str], timeout: float = 20.0, stdin_text: str | None = None) -> tuple[int, str, str]:
        if args[:2] == ["search", "prs"]:
            return (
                0,
                json.dumps(
                    [
                        {
                            "number": 10,
                            "title": "Internal org PR should be skipped by outgoing poller",
                            "state": "open",
                            "isDraft": False,
                            "url": "https://github.com/tanukura/model-mapper/pull/10",
                            "updatedAt": "2026-11-25T10:00:00Z",
                            "repository": {"name": "model-mapper", "nameWithOwner": "tanukura/model-mapper"},
                        },
                        {
                            "number": 42,
                            "title": "fix: guard Windows proactor transport cleanup",
                            "state": "open",
                            "isDraft": False,
                            "url": "https://github.com/upstream-org/example-agent/pull/42",
                            "updatedAt": "2026-11-25T11:00:00Z",
                            "repository": {"name": "example-agent", "nameWithOwner": "upstream-org/example-agent"},
                        },
                        {
                            "number": 99,
                            "title": "fix: handle connection reset in client",
                            "state": "closed",
                            "isDraft": False,
                            "url": "https://github.com/upstream-lib/sdk/pull/99",
                            "updatedAt": "2026-11-25T09:00:00Z",
                            "repository": {"name": "sdk", "nameWithOwner": "upstream-lib/sdk"},
                        },
                    ]
                ),
                "",
            )
        if args[:3] == ["pr", "view", "42"]:
            return (
                0,
                json.dumps(
                    {
                        "number": 42,
                        "title": "fix: guard Windows proactor transport cleanup",
                        "state": "OPEN",
                        "author": {"login": "maintainer"},
                        "isDraft": False,
                        "headRefOid": "deadbeef1234",
                        "baseRefName": "main",
                        "headRefName": "fix/proactor-cleanup",
                        "url": "https://github.com/upstream-org/example-agent/pull/42",
                        "reviewDecision": "CHANGES_REQUESTED",
                        "statusCheckRollup": [
                            {
                                "name": "test (windows-latest)",
                                "status": "COMPLETED",
                                "conclusion": "SUCCESS",
                                "detailsUrl": "https://github.com/upstream-org/example-agent/runs/1",
                            },
                            {
                                "name": "autoreviewer",
                                "status": "COMPLETED",
                                "conclusion": "FAILURE",
                                "detailsUrl": "https://github.com/upstream-org/example-agent/runs/2",
                            },
                        ],
                        "reviews": [
                            {
                                "state": "CHANGES_REQUESTED",
                                "submittedAt": "2026-11-25T11:05:00Z",
                                "author": {"login": "reviewer-bot[bot]", "is_bot": True},
                                "body": "Found 1 blocking issue.\n<!-- autoreviewer:state REQUEST_CHANGES -->",
                            }
                        ],
                        "comments": [],
                    }
                ),
                "",
            )
        if args[:2] == ["api", "repos/upstream-org/example-agent/pulls/42/comments?per_page=50"]:
            return (
                0,
                json.dumps(
                    [
                        {
                            "user": {"login": "reviewer-bot[bot]", "type": "Bot"},
                            "body": "[P1] Guard import on non-Windows platforms.",
                            "path": "tests/test_proactor.py",
                            "line": 7,
                            "commit_id": "deadbeef12345678",
                            "created_at": "2026-11-25T11:04:30Z",
                            "html_url": "https://github.com/upstream-org/example-agent/pull/42#discussion_r1",
                        }
                    ]
                ),
                "",
            )
        if args[:3] == ["pr", "view", "99"]:
            return (
                0,
                json.dumps(
                    {
                        "number": 99,
                        "title": "fix: handle connection reset in client",
                        "state": "CLOSED",
                        "author": {"login": "maintainer"},
                        "isDraft": False,
                        "headRefOid": "feedface9999",
                        "baseRefName": "main",
                        "headRefName": "fix/reset",
                        "url": "https://github.com/upstream-lib/sdk/pull/99",
                        "reviewDecision": "",
                        "statusCheckRollup": [],
                        "reviews": [],
                        "comments": [
                            {
                                "author": {"login": "github-actions[bot]", "is_bot": True},
                                "body": "Closed pending linked issue approval.",
                                "createdAt": "2026-11-25T09:01:00Z",
                                "url": "https://github.com/upstream-lib/sdk/pull/99#issuecomment-1",
                            }
                        ],
                    }
                ),
                "",
            )
        if args[:2] == ["api", "repos/upstream-lib/sdk/pulls/99/comments?per_page=50"]:
            return 0, "[]", ""
        return 1, "", "unexpected gh call"

    monkeypatch.setattr("pr_proctor.github_bridge._run_gh", fake_run_gh)

    outgoing = poll_outgoing_prs(
        user_login="maintainer",
        managed_owners={"tanukura", "maintainer"},
        managed_repos={"tanukura/model-mapper"},
        include_closed=True,
    )
    assert len(outgoing) == 2
    by_id = {p.id: p for p in outgoing}
    ext_open = by_id["upstream-org/example-agent#42"]
    ext_closed = by_id["upstream-lib/sdk#99"]

    assert ext_open.is_external_submission is True
    assert ext_open.pr_state == "open"
    assert ext_open.ci_status == "failure"
    assert ext_open.checks_summary[0]["name"] == "autoreviewer"
    assert ext_open.checks_summary[0]["conclusion"] == "failure"
    assert any(u["kind"] == "inline_comment" and u["path"] == "tests/test_proactor.py" for u in ext_open.upstream_reviews)

    settings = ProctorSettings(enabled=False, auto_yield=True)
    stage, why, nxt = compute_pr_workflow(ext_open, None, settings)
    assert stage == "changes_needed"
    assert "autoreviewer" in why
    assert "1 inline comment" in why
    assert "Upstream Feedback" in nxt

    c_stage, c_why, _ = compute_pr_workflow(ext_closed, None, settings)
    assert c_stage == "closed"
    assert "github-actions[bot]" in c_why

    # Managed PR workflow causal reasons: policy hold vs Master OFF vs Auto-Yield busy
    repo = RepoConfig(
        full_name="tanukura/model-mapper",
        owner="tanukura",
        name="model-mapper",
        watched=True,
        auto_review_own=False,
    )
    own_managed = PRItem(
        id="tanukura/model-mapper#12",
        repo_full_name="tanukura/model-mapper",
        number=12,
        title="feat: add mapper rule",
        author="maintainer",
        author_category="own",
        head_sha="111",
        status=PRStatus.DISCOVERED,
    )
    st1, why1, _ = compute_pr_workflow(own_managed, repo, settings)
    assert st1 == "discovered"
    assert "Auto-Review Own PRs" in why1

    queued_managed = own_managed.model_copy(update={"status": PRStatus.QUEUED})
    st2, why2, _ = compute_pr_workflow(queued_managed, repo, settings)
    assert st2 == "queued"
    assert "Master Switch is OFF" in why2

    settings_on = ProctorSettings(enabled=True, auto_yield=True, idle_cooldown_s=60)
    busy_ay = AutoYieldState(state="yielding_busy", external_connections=2, reason="Spark busy")
    st3, why3, _ = compute_pr_workflow(queued_managed, repo, settings_on, auto_yield=busy_ay)
    assert st3 == "queued"
    assert "Smart Auto-Yield" in why3


def test_external_pr_dashboard_only_safety_guardrail(tmp_path: Path) -> None:
    store = ProctorStore(db_path=tmp_path / "ext_guard.db")
    ext_pr = PRItem(
        id="upstream-org/example-agent#42",
        repo_full_name="upstream-org/example-agent",
        number=42,
        title="fix: external PR",
        author="maintainer",
        author_category="own",
        is_external_submission=True,
        pr_state="open",
        ci_status="failure",
        review_decision="CHANGES_REQUESTED",
        head_sha="abc",
    )
    closed_ext = PRItem(
        id="upstream-org/example-agent#41",
        repo_full_name="upstream-org/example-agent",
        number=41,
        title="chore: closed external PR",
        author="maintainer",
        author_category="own",
        is_external_submission=True,
        pr_state="closed",
        head_sha="def",
    )
    store.upsert_pr(ext_pr)
    store.upsert_pr(closed_ext)

    app = create_app(store=store, start_worker=False)
    client = TestClient(app)

    # Overview exposes workflow_pipeline & outgoing counts
    ov = client.get("/api/overview").json()
    assert ov["counts"]["outgoing_total"] == 2
    assert ov["counts"]["outgoing_open"] == 1
    assert ov["counts"]["outgoing_attention"] == 1
    assert len(ov["extra"]["workflow_pipeline"]) == 6

    # Scope filter & workflow enrichment
    ext_list = client.get("/api/prs?scope=external").json()
    assert len(ext_list) == 2
    open_item = next(p for p in ext_list if p["number"] == 42)
    assert open_item["workflow_stage"] == "changes_needed"
    assert open_item["stage_reason"] != ""

    # Toggling include_closed_outgoing=False hides closed/merged external PRs without deleting DB rows
    client.put("/api/settings", json={"include_closed_outgoing": False})
    ext_open_only = client.get("/api/prs?scope=external").json()
    assert len(ext_open_only) == 1
    assert ext_open_only[0]["number"] == 42

    # Hard safety guardrail: posting, approving, or merging an external PR must fail with HTTP 400
    r_post = client.post("/api/prs/upstream-org/example-agent/42/post")
    assert r_post.status_code == 400
    assert "Dashboard Only" in r_post.json()["detail"]

    r_approve = client.post("/api/prs/upstream-org/example-agent/42/approve")
    assert r_approve.status_code == 400
    assert "Dashboard Only" in r_approve.json()["detail"]

    r_merge = client.post("/api/prs/upstream-org/example-agent/42/merge", json={"method": "squash"})
    assert r_merge.status_code == 400
    assert "Dashboard Only" in r_merge.json()["detail"]
