export type PostingMode = 'dashboard_only' | 'user_gh' | 'prism_app'

export type PRStatus =
  | 'discovered'
  | 'queued'
  | 'reviewing'
  | 'smolvm_verifying'
  | 'approved'
  | 'changes_requested'
  | 'partial'
  | 'error'
  | 'skipped'

export type WorkflowStage =
  | 'discovered'
  | 'queued'
  | 'reviewing'
  | 'sandbox_verifying'
  | 'changes_needed'
  | 'awaiting_upstream'
  | 'ready_to_land'
  | 'merged'
  | 'closed'
  | 'skipped'
  | 'error'
  | string

export type EndpointKind = 'spark' | 'lmstudio' | 'ollama' | 'openai_compat'

export interface ProctorSettings {
  enabled: boolean
  auto_yield: boolean
  idle_cooldown_s: number
  poll_interval_s: number
  telemetry_interval_s: number
  active_probe_interval_s: number
  posting_mode: PostingMode
  include_forks: boolean
  track_outgoing_prs: boolean
  include_closed_outgoing: boolean
  smolvm_on_blocking: boolean
  prism_workspace_dir: string
  wsl_distro: string
  finder_endpoint_id: string
  finder_model: string
  checker_endpoint_id: string
  checker_model: string
  finder_lanes: number
  checker_lanes: number
  compact_at: number
}

export interface EndpointConfig {
  id: string
  name: string
  kind: EndpointKind
  base_url: string
  status_url: string
  api_key_env: string
  context_length: number
  enabled: boolean
  is_primary_yield_source: boolean
}

export interface EndpointTelemetry {
  endpoint_id: string
  name: string
  kind: EndpointKind
  online: boolean
  status: 'active' | 'idle' | 'warming' | 'offline'
  active_model: string
  available_models: string[]
  connections: number
  waiting: number
  max_batch_size: number
  decode_tps: number
  prefill_tps: number
  memory_active_bytes: number
  memory_peak_bytes: number
  checked_at: string
  error: string
}

export interface TelemetryPoint {
  timestamp: string
  endpoint_id: string
  connections: number
  decode_tps: number
  prefill_tps: number
  memory_active_bytes: number
  status: string
  active_pr_id: string
  active_model: string
}

export interface ReviewRunMetric {
  id: string
  pr_id: string
  repo_full_name: string
  pr_number: number
  pr_title: string
  finder_endpoint_id: string
  finder_model: string
  checker_endpoint_id: string
  checker_model: string
  verdict: string
  blocking_count: number
  advisory_count: number
  duration_s: number
  avg_decode_tps: number
  peak_decode_tps: number
  avg_prefill_tps: number
  peak_prefill_tps: number
  peak_vram_bytes: number
  estimated_decode_tokens: number
  estimated_prefill_tokens: number
  llm_requests: number
  tool_calls: number
  sample_count: number
  started_at: string
  finished_at: string
}

export interface ModelPerfSummary {
  model: string
  runs: number
  approved_count: number
  changes_requested_count: number
  error_count: number
  avg_decode_tps: number
  peak_decode_tps: number
  avg_prefill_tps: number
  peak_prefill_tps: number
  avg_duration_s: number
  total_estimated_decode_tokens: number
  total_estimated_prefill_tokens: number
  last_run_at: string
}

export interface ActiveRunMetrics {
  pr_id: string
  model: string
  avg_decode_tps: number
  peak_decode_tps: number
  avg_prefill_tps: number
  peak_prefill_tps: number
  peak_vram_bytes: number
  estimated_decode_tokens: number
  estimated_prefill_tokens: number
  sample_count: number
}

export interface RepoConfig {
  full_name: string
  owner: string
  owner_type: 'org' | 'user'
  name: string
  private: boolean
  is_fork: boolean
  default_branch: string
  watched: boolean
  posting_mode_override: string
  auto_review_bots: boolean
  auto_review_own: boolean
  auto_review_external: boolean
  include_drafts: boolean
  auto_approve_bots: boolean
  auto_approve_all: boolean
  auto_merge_bots: boolean
  last_polled_at: string
}

export interface CheckSummaryItem {
  name: string
  status: string
  conclusion: string
  details_url: string
}

export interface UpstreamReviewItem {
  kind: 'review' | 'inline_comment' | 'comment' | string
  author: string
  is_bot: boolean
  state: string
  body: string
  path: string
  line: number | null
  commit_oid: string
  submitted_at: string
  url: string
}

export interface WorkflowPipelineNode {
  id: string
  step: number
  title: string
  status: 'active' | 'holding' | 'ready' | 'attention' | 'idle' | 'offline' | string
  badge: string
  why: string
  target_tab: 'prs' | 'repos' | 'models' | 'performance' | 'logs' | 'sandbox'
}

export interface PRItem {
  id: string
  repo_full_name: string
  number: number
  title: string
  author: string
  author_category: 'bot' | 'own' | 'external'
  is_external_submission: boolean
  pr_state: 'open' | 'closed' | 'merged' | string
  review_decision: string
  is_draft: boolean
  head_sha: string
  base_ref: string
  head_ref: string
  url: string
  ci_status: 'success' | 'failure' | 'pending' | 'unknown'
  checks_summary: CheckSummaryItem[]
  upstream_reviews: UpstreamReviewItem[]
  status: PRStatus
  workflow_stage: WorkflowStage
  stage_reason: string
  next_action: string
  verdict: string
  blocking_count: number
  advisory_count: number
  summary: string
  report_markdown: string
  review_logs: string
  github_posted: boolean
  github_posted_as: string
  github_approved: boolean
  smolvm_status: string
  smolvm_output: string
  duration_s: number
  queued_at: string
  started_at: string
  finished_at: string
  updated_at: string
}

export interface AutoYieldState {
  state: 'disabled' | 'paused_manual' | 'yielding_busy' | 'cooling_down' | 'ready' | 'offline'
  reason: string
  external_connections: number
  prism_active_jobs: number
  cooldown_remaining_s: number
  primary_endpoint_id: string
  primary_online: boolean
}

export interface SandboxStatus {
  wsl_available: boolean
  kvm_available: boolean
  kvm_detail: string
  smolmachines_installed: boolean
  daemon_running: boolean
  daemon_pid: number | null
  socket_path: string
  active_runs: number
  checked_at: string
}

export interface LogEntry {
  id: number
  timestamp: string
  level: string
  logger: string
  message: string
}

export interface PRReviewLogEntry {
  id: string
  pr_id: string
  org: string
  repo_full_name: string
  pr_number: number
  pr_title: string
  url: string
  verdict: string
  status: string
  finder_model: string
  checker_model: string
  duration_s: number
  avg_decode_tps: number
  peak_decode_tps: number
  blocking_count: number
  advisory_count: number
  summary: string
  report_markdown: string
  review_logs: string
  smolvm_status: string
  smolvm_output: string
  started_at: string
  finished_at: string
}

export interface PRReviewLogFacets {
  orgs: string[]
  repos_by_org: Record<string, string[]>
  prs_by_repo: Record<string, { pr_id: string; pr_number: number; pr_title: string }[]>
}

export interface ControlOverview {
  settings: ProctorSettings
  auto_yield: AutoYieldState
  endpoints: EndpointTelemetry[]
  telemetry_history: TelemetryPoint[]
  sandbox: SandboxStatus
  github_user: string
  github_orgs: string[]
  counts: Record<string, number>
  active_pr: PRItem | null
  extra?: {
    active_run_metrics?: ActiveRunMetrics | null
    latest_run?: ReviewRunMetric | null
    prism_app_configured?: boolean
    workflow_pipeline?: WorkflowPipelineNode[]
  }
}
