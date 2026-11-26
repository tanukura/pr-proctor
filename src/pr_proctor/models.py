"""Pydantic data models for pr-proctor settings, endpoints, telemetry, PR queue, and SmolVM."""

from __future__ import annotations

from datetime import UTC, datetime
from enum import StrEnum
import os
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field


def utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def default_prism_workspace_dir() -> str:
    env_dir = os.environ.get("PRISM_WORKSPACE_DIR", "").strip()
    if env_dir:
        return env_dir
    sibling = Path(__file__).resolve().parents[3] / "prism"
    if sibling.exists():
        return str(sibling)
    return str(Path.cwd().parent / "prism")


class PostingMode(StrEnum):
    DASHBOARD_ONLY = "dashboard_only"
    USER_GH = "user_gh"
    PRISM_APP = "prism_app"


class PRStatus(StrEnum):
    DISCOVERED = "discovered"
    QUEUED = "queued"
    REVIEWING = "reviewing"
    SMOLVM_VERIFYING = "smolvm_verifying"
    APPROVED = "approved"
    CHANGES_REQUESTED = "changes_requested"
    PARTIAL = "partial"
    ERROR = "error"
    SKIPPED = "skipped"


class EndpointKind(StrEnum):
    SPARK = "spark"
    LMSTUDIO = "lmstudio"
    OLLAMA = "ollama"
    OPENAI_COMPAT = "openai_compat"


class ProctorSettings(BaseModel):
    enabled: bool = False  # Starts safely OFF (backlog-only) until user flips Master ON
    auto_yield: bool = True
    idle_cooldown_s: int = 60
    poll_interval_s: int = 60
    telemetry_interval_s: int = 5
    active_probe_interval_s: float = 1.5
    posting_mode: PostingMode = PostingMode.PRISM_APP
    include_forks: bool = False
    track_outgoing_prs: bool = True
    include_closed_outgoing: bool = True
    smolvm_on_blocking: bool = True
    prism_workspace_dir: str = Field(default_factory=default_prism_workspace_dir)
    wsl_distro: str = "Ubuntu"
    finder_endpoint_id: str = "ep_spark_tp"
    finder_model: str = "DeepSeek-V4.1-Flash-1017"
    checker_endpoint_id: str = "ep_spark_tp"
    checker_model: str = "DeepSeek-V4.1-Flash-1017"
    finder_lanes: int = 2
    checker_lanes: int = 2
    compact_at: int = 65536


class EndpointConfig(BaseModel):
    id: str
    name: str
    kind: EndpointKind = EndpointKind.OPENAI_COMPAT
    base_url: str  # OpenAI-compatible URL e.g. http://spark-host:8888/v1
    status_url: str = ""  # Optional native status endpoint e.g. http://spark-host:8888/
    api_key_env: str = ""  # Optional env var name (never store raw secret keys in SQLite)
    context_length: int = 131072
    enabled: bool = True
    is_primary_yield_source: bool = False


class EndpointTelemetry(BaseModel):
    endpoint_id: str
    name: str
    kind: EndpointKind
    online: bool = False
    status: str = "offline"  # active | idle | warming | offline
    active_model: str = ""
    available_models: list[str] = Field(default_factory=list)
    connections: int = 0
    waiting: int = 0
    max_batch_size: int = 0
    decode_tps: float = 0.0
    prefill_tps: float = 0.0
    memory_active_bytes: int = 0
    memory_peak_bytes: int = 0
    checked_at: str = Field(default_factory=utc_now_iso)
    error: str = ""


class TelemetryPoint(BaseModel):
    timestamp: str
    endpoint_id: str
    connections: int = 0
    decode_tps: float = 0.0
    prefill_tps: float = 0.0
    memory_active_bytes: int = 0
    status: str = "idle"
    active_pr_id: str = ""
    active_model: str = ""


class ReviewRunMetric(BaseModel):
    id: str
    pr_id: str
    repo_full_name: str
    pr_number: int
    pr_title: str = ""
    finder_endpoint_id: str = ""
    finder_model: str = ""
    checker_endpoint_id: str = ""
    checker_model: str = ""
    verdict: str = ""
    blocking_count: int = 0
    advisory_count: int = 0
    duration_s: float = 0.0
    avg_decode_tps: float = 0.0
    peak_decode_tps: float = 0.0
    avg_prefill_tps: float = 0.0
    peak_prefill_tps: float = 0.0
    peak_vram_bytes: int = 0
    estimated_decode_tokens: int = 0
    estimated_prefill_tokens: int = 0
    llm_requests: int = 0
    tool_calls: int = 0
    sample_count: int = 0
    summary: str = ""
    report_markdown: str = ""
    review_logs: str = ""
    smolvm_status: str = ""
    smolvm_output: str = ""
    started_at: str = ""
    finished_at: str = Field(default_factory=utc_now_iso)


class ModelPerfSummary(BaseModel):
    model: str
    runs: int = 0
    approved_count: int = 0
    changes_requested_count: int = 0
    error_count: int = 0
    avg_decode_tps: float = 0.0
    peak_decode_tps: float = 0.0
    avg_prefill_tps: float = 0.0
    peak_prefill_tps: float = 0.0
    avg_duration_s: float = 0.0
    total_estimated_decode_tokens: int = 0
    total_estimated_prefill_tokens: int = 0
    last_run_at: str = ""


class RepoConfig(BaseModel):
    full_name: str  # owner/repo
    owner: str
    owner_type: str = "org"  # org | user
    name: str
    private: bool = False
    is_fork: bool = False
    default_branch: str = "main"
    watched: bool = False
    posting_mode_override: str = ""  # "" inherits global posting_mode
    auto_review_bots: bool = True
    auto_review_own: bool = False
    auto_review_external: bool = True
    include_drafts: bool = False
    auto_approve_bots: bool = False
    auto_approve_all: bool = False
    auto_merge_bots: bool = False
    last_polled_at: str = ""


class PRItem(BaseModel):
    id: str  # owner/repo#number
    repo_full_name: str
    number: int
    title: str
    author: str
    author_category: str = "external"  # bot | own | external
    is_external_submission: bool = False  # True when authored by @me on a non-managed external repo
    pr_state: str = "open"  # open | closed | merged
    review_decision: str = ""  # APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | ""
    is_draft: bool = False
    head_sha: str
    base_ref: str = "main"
    head_ref: str = ""
    url: str = ""
    ci_status: str = "unknown"  # success | failure | pending | unknown
    checks_summary: list[dict[str, Any]] = Field(default_factory=list)
    upstream_reviews: list[dict[str, Any]] = Field(default_factory=list)
    status: PRStatus = PRStatus.DISCOVERED
    workflow_stage: str = "discovered"
    stage_reason: str = ""
    next_action: str = ""
    verdict: str = ""  # APPROVE | REQUEST_CHANGES | PARTIALLY REVIEWED | ERROR
    blocking_count: int = 0
    advisory_count: int = 0
    summary: str = ""
    report_markdown: str = ""
    review_logs: str = ""
    github_posted: bool = False
    github_posted_as: str = ""
    github_approved: bool = False
    smolvm_status: str = ""  # "" | running | passed | reproduced | error
    smolvm_output: str = ""
    duration_s: float = 0.0
    queued_at: str = ""
    started_at: str = ""
    finished_at: str = ""
    updated_at: str = Field(default_factory=utc_now_iso)


class AutoYieldState(BaseModel):
    state: str = "ready"  # disabled | paused_manual | yielding_busy | cooling_down | ready | offline
    reason: str = ""
    external_connections: int = 0
    prism_active_jobs: int = 0
    cooldown_remaining_s: int = 0
    primary_endpoint_id: str = ""
    primary_online: bool = False


class SandboxStatus(BaseModel):
    wsl_available: bool = False
    kvm_available: bool = False
    kvm_detail: str = ""
    smolmachines_installed: bool = False
    daemon_running: bool = False
    daemon_pid: int | None = None
    socket_path: str = "/tmp/pr-proctor-sandboxd.sock"
    active_runs: int = 0
    checked_at: str = Field(default_factory=utc_now_iso)


class LogEntry(BaseModel):
    id: int
    timestamp: str
    level: str
    logger: str
    message: str


class ControlOverview(BaseModel):
    settings: ProctorSettings
    auto_yield: AutoYieldState
    endpoints: list[EndpointTelemetry]
    telemetry_history: list[TelemetryPoint]
    sandbox: SandboxStatus
    github_user: str = ""
    github_orgs: list[str] = Field(default_factory=list)
    counts: dict[str, int] = Field(default_factory=dict)
    active_pr: PRItem | None = None
    extra: dict[str, Any] = Field(default_factory=dict)
