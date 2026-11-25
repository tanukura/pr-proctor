<div align="center">

<a href="https://github.com/tanukura">
  <img src="docs/assets/tanukura-bento-shield.svg" alt="Tanukura Bento Suite v0.0.1" width="280" />
</a>

# PR Proctor — System Design &amp; Architecture

<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Back_to-README-18181B?style=flat" alt="Back to README" /></a>
  <a href="https://github.com/tanukura"><img src="https://img.shields.io/badge/Tanukura-Bento_v0.0.1-BA2F1D?style=flat" alt="Tanukura Bento v0.0.1" /></a>
  <a href="https://github.com/mpfaffenberger/prism"><img src="https://img.shields.io/badge/Native_Engine-Prism-7C3AED?style=flat" alt="Native Engine: Prism" /></a>
</p>

</div>

---

## 1. Architectural Principles (Tanukura · Bento `v0.0.1`)

**PR Proctor** is built on the shared **Tanukura Bento** architecture so every box in the suite (`model-mapper`, `pr-proctor`, and future tools) follows the exact same operational contract:

1. **Single-Process Local Daemon:** One FastAPI + Uvicorn process serves the REST API, background supervisor threads, and compiled React SPA on `127.0.0.1:8765`—no external Redis, Postgres, or Docker daemon required.
2. **Durable Local State:** SQLite in `WAL` mode (`%APPDATA%\pr-proctor\state.db` on Windows, `~/.local/share/pr-proctor/state.db` on Linux/macOS) with automatic crash recovery and forward-compatible schema migrations.
3. **Clean Engine Bridge (Prism Native, Zero Upstream Drift):** **[Prism (`mpfaffenberger/prism`)](https://github.com/mpfaffenberger/prism)** is supported as PR Proctor's native review engine in its own untouched checkout. PR Proctor communicates solely via operator-owned config (`data/prism.json`), environment variables, and the `data/run-review.sh` WSL2 entrypoint—keeping the review engine decoupled so additional engines can be plugged in alongside Prism.
4. **Zero Secrets on Disk:** GitHub tokens are resolved dynamically at runtime via `GITHUB_TOKEN` or `gh auth token` (OS keyring). LLM endpoint credentials store only an optional environment variable name (`api_key_env`).
5. **Platform Interoperability:** Built to plug into Tanukura's unifying **Bento** platform layer so CLI tools, agent workflows (like `code-puppy`'s `prism-sandbox-review`), and sibling Bento apps can discover and coordinate with each other natively.

---

## 2. System Architecture

```mermaid
flowchart TB
    subgraph GH["GitHub (Zero Secrets on Disk)"]
        GHAPI["GitHub REST / GraphQL via gh CLI"]
        WH["Future GitHub App Webhook (/api/webhook/github)"]
    end

    subgraph PROCTOR["PR Proctor — Tanukura Bento v0.0.1 (127.0.0.1:8765)"]
        UI["React 19 + Tailwind v4 Mission Control SPA"]
        API["FastAPI REST + CSV Export + Live Log Bus"]
        DB[("SQLite WAL Store<br/>Backlog · Repos · Telemetry · Review Runs")]
        SUP["ProctorWorker Supervisor<br/>Telemetry Loop · Auto-Yield · Serial Dispatcher"]
        TPS["1.5s High-Res tok/s Sampler"]
    end

    subgraph WSL["WSL2 Ubuntu Isolation Layer"]
        PRISM["Upstream Prism Engine (Untouched)<br/>autoreviewer-review-pr (Multi-Lens Static)"]
        SMOL["SmolVM Daemon (/dev/kvm)<br/>autoreviewer-sandboxd"]
    end

    subgraph FLEET["Local LLM Endpoint Registry"]
        SPARK["DGX Spark TP Cluster<br/>/v1 + Native Status Telemetry"]
        LMS["LM Studio (127.0.0.1:1234/v1)"]
        OLL["Ollama / OpenAI-Compat (/v1)"]
    end

    subgraph BENTO["Ecosystem & Interactive Tools"]
        PUPPY["code-puppy + /sandbox Skill"]
        MM["Tanukura Bento · model-mapper"]
    end

    UI <--> API
    API <--> DB
    API <--> SUP
    GHAPI <--> SUP
    WH --> API
    SUP --> DB
    SUP -->|"Syncs data/prism.json & env"| PRISM
    SUP -->|"On-demand or P0/P1"| SMOL
    SUP --> TPS
    TPS -.->|"Live tok/s & VRAM"| SPARK
    PRISM --> SPARK
    PRISM -.-> LMS
    PRISM -.-> OLL
    PUPPY <-->|"Interactive workload (triggers Auto-Yield)"| SPARK
    PUPPY -.->|"Status & Trigger API"| API
    MM -.->|"Zero-copy weights"| FLEET
```

---

## 3. Smart Auto-Yield State Machine

PR Proctor continuously probes the primary cluster's native telemetry endpoint (`connections`, `decode_tokens_per_second`, `prefill_tokens_per_second`, `memory.active`) so background PR reviews automatically yield to interactive workloads like `code-puppy`:

```mermaid
stateDiagram-v2
    [*] --> paused_manual: Default safe startup (Master OFF)
    paused_manual --> ready: Master flipped ON & primary online
    paused_manual --> offline: Master flipped ON & primary unreachable

    ready --> paused_manual: Master flipped OFF (PRs stay queued)
    ready --> offline: Primary endpoint stops responding
    ready --> yielding_busy: Interactive workload detected (ext_conns > 0 or tok/s > 0.5)

    yielding_busy --> cooling_down: Interactive traffic drops to 0
    yielding_busy --> paused_manual: Master flipped OFF

    cooling_down --> yielding_busy: New interactive burst arrives (resets timer)
    cooling_down --> ready: idle_cooldown_s elapsed (default 60s)
    cooling_down --> paused_manual: Master flipped OFF

    offline --> ready: Primary endpoint returns online
    offline --> paused_manual: Master flipped OFF
```

### How External vs. Prism Traffic Is Distinguished
- Expected Prism concurrency is calculated as `prism_active_jobs * max(finder_lanes, checker_lanes)`.
- External connections: `ext_conns = max(0, live.connections - expected_prism_conns)`.
- When `prism_active_jobs == 0`, **any** active connection or `decode_tps > 0.5` / `prefill_tps > 0.5` belongs to interactive work and immediately latches `yielding_busy` + starts the cooldown timer (`idle_cooldown_s`, default `60s`).

---

## 4. End-to-End PR Review, Benchmarking & SmolVM Pipeline

```mermaid
sequenceDiagram
    participant GH as GitHub (gh CLI)
    participant W as ProctorWorker
    participant DB as SQLite WAL
    participant SP as DGX Spark TP
    participant P as Prism (WSL2)
    participant VM as SmolVM (/dev/kvm)

    W->>GH: Poll watched non-fork repos
    GH-->>W: Open PRs + CI statusCheckRollup
    W->>DB: Upsert PRs & queue matching repo policy (Bots/Own/External)

    Note over W,SP: Dispatch gated by Master ON + Auto-Yield == ready

    W->>P: Launch run-review.sh with Finder/Checker env + prism.json
    par High-Res Benchmark Sampling
        loop Every 1.5s while review active
            W->>SP: GET / (live decode t/s, prefill t/s, VRAM)
            SP-->>W: Live telemetry sample
        end
    and Multi-Lens Static Analysis (Zero Code Execution)
        P->>SP: Correctness, Security & DRY finder/checker lenses
        SP-->>P: Findings + Verdict
    end

    P-->>W: Verdict (APPROVE / REQUEST_CHANGES / PARTIAL) + Report + Logs
    W->>DB: Persist PR verdict + ReviewRunMetric (avg/peak t/s, est. tokens)

    opt P0/P1 Blocking Findings & Auto-SmolVM ON (or manual trigger)
        W->>VM: Checkout PR head & run test verification in isolation
        VM-->>W: Passed / Reproduced output
        W->>DB: Save sandbox output
    end

    alt Posting Identity == dashboard_only
        Note over W: Keep 100% local — never posts to GitHub
    else Posting Identity == user_gh
        alt Auto-Approve ON & Verdict == APPROVE & CI != failure
            W->>GH: gh pr review --approve (+ optional squash merge if CI green)
        else Auto-Approve OFF
            W->>GH: gh pr review --comment (never silently approves)
        end
    end
```

---

## 5. Subsystem Internals

### 5.1 Master Switch & Crash-Safe Durable Backlog (`db.py`, `worker.py`)
- Launches with **`enabled: false` (PROCTOR OFF)** so startup never fires unexpected GPU jobs.
- While OFF, GitHub polling continues discovering PRs and durably queueing eligible ones in SQLite (`status = queued`).
- On startup, `ProctorStore.reset_interrupted_reviews()` moves any PR left in `reviewing` or `smolvm_verifying` back into `queued`.
- When new commits land on an open PR (`head_sha` changes), the PR is automatically re-queued according to its repo policy.

### 5.2 Multi-Endpoint LLM Registry & Prism Bridge (`prism_bridge.py`, `telemetry.py`)
- Stores DGX Spark TP, LM Studio, Ollama, and custom OpenAI-compatible `/v1` endpoints in SQLite.
- Keeps Prism's `finder != checker` factory constraint intact by writing distinct factory specs (`spark_finder`, `spark_checker`) into operator-owned `workspaces/prism/data/prism.json` and injecting endpoint URLs/models/keys via WSL2 runtime environment variables (`SPARK_BASE_URL`, `SPARK_FINDER_MODEL`, `SPARK_CHECKER_BASE_URL`, `SPARK_CHECKER_MODEL`).
- Uses standalone `.sh` runner scripts invoked via `wsl -d <distro> -- env ... bash /mnt/...` to avoid PowerShell/WSL quote-escaping hazards.

### 5.3 Repo Governance, Fork Filtering & Posting Identity (`github_bridge.py`)
- **Org-First Grouping:** Organizations are classified via GitHub's `owner.type` (`Organization` vs `User`) and sorted alphabetically ahead of personal repositories across both **Repos & Rules** and **Pull Requests**, with an **`All` | `Orgs` | `Personal`** view toggle.
- **Public Safety Defaults:** Newly discovered public non-fork repos default to `watched = true` and `auto_review_bots = true`, with `auto_approve_bots = false`, `auto_approve_all = false`, and `auto_merge_bots = false`. Private repos default to `watched = false`.
- **Fork Exclusion:** Forked repositories (`is_fork = true`) are never auto-watched, skipped during polling, and hidden by default (`include_forks = false` in Settings).
- **Posting Identity Modes:**
  - `prism_app` *(default)*: Dedicated Prism GitHub App bot identity (`GITHUB_APP_ID` + private key + `/api/webhook/github`).
  - `user_gh`: Posts via authenticated `gh` CLI. Enforces `allow_approve=False` whenever Auto-Approve is OFF so formal `--approve` never fires unintentionally; automatically falls back to `--comment` on self-authored PRs.
  - `dashboard_only`: Keeps all verdicts strictly local; visually locks Auto-Approve/Auto-Merge in the UI.

### 5.4 Per-PR Model Token/s Tracker (`worker.py`, `db.py`, `Performance.tsx`)
- `_RunMetricsSampler` runs a 1.5-second probe thread against the active endpoint for the duration of every Prism review.
- Computes `avg_decode_tps`, `peak_decode_tps`, `avg_prefill_tps`, `peak_prefill_tps`, `peak_vram_bytes`, and integrated `estimated_decode_tokens` / `estimated_prefill_tokens` (`sum(tps * dt)`), plus parsed `llm_requests` and `tool_calls` from Prism's output.
- Persists each run to the `review_runs` SQLite table, aggregates per-model summaries (`ModelPerfSummary`), tags `telemetry_history` rows with `active_pr_id` & `active_model`, and streams full history via `GET /api/metrics/export.csv`.

### 5.5 SmolVM Sandbox Isolation (`sandbox.py`)
- Inspects WSL2 availability, `/dev/kvm` permissions, `smolmachines` installation in `~/.local/share/prism-venv`, and `autoreviewer-sandboxd` PID/socket state.
- Static Prism analysis always runs first with zero untrusted code execution; SmolVM verification triggers only on-demand or automatically when `smolvm_on_blocking` is enabled and Prism flags P0/P1 issues.
- Integrates cleanly with the `prism-sandbox-review` skill in **`code-puppy`** to pair PR Proctor's API with `code-puppy`'s native `/sandbox` microVM workflow.

---

## 6. SQLite Schema Overview

| Table | Purpose |
| :--- | :--- |
| `kv` | Serialized `ProctorSettings` (`settings` key) and runtime metadata. |
| `endpoints` | Registered LLM endpoints (`EndpointConfig`), including `is_primary_yield_source`. |
| `repos` | Discovered repositories (`RepoConfig`) with `owner_type`, `is_fork`, and per-repo autonomy rules. |
| `pr_items` | Durable PR backlog, status, CI rollup, Prism markdown report, raw logs, and SmolVM output. |
| `telemetry_history` | Rolling time-series samples (`connections`, `decode_tps`, `prefill_tps`, `memory_active_bytes`, `active_pr_id`, `active_model`). |
| `review_runs` | Permanent per-PR model performance benchmarks (`ReviewRunMetric`) powering the **Performance** dashboard and CSV export. |

---

## 7. Local REST API Contract (`http://127.0.0.1:8765`)

| Method & Endpoint | Description |
| :--- | :--- |
| `GET /api/health` | Health check & app version |
| `GET /api/overview` | Mission Control snapshot (settings, Auto-Yield, endpoints, sparkline, sandbox, counts, active run metrics) |
| `GET / PUT /api/settings` | Read or patch `ProctorSettings` (auto-syncs `prism.json`) |
| `POST /api/toggle` | Toggle Master `enabled`, `auto_yield`, or `idle_cooldown_s` |
| `GET / POST / DELETE /api/endpoints` · `POST /api/endpoints/probe` | Manage & live-probe LLM endpoint registry |
| `GET /api/repos` · `POST /api/repos/discover` · `PUT /api/repos/{owner}/{name}` · `POST /api/repos/poll` | Discover repos, update per-repo rules, and poll PRs |
| `GET /api/prs` · `POST /api/prs/{owner}/{name}/{n}/queue` · `/review-now` · `/skip` · `/post` · `/approve` · `/merge` · `/sandbox` | Manage PR backlog, trigger reviews, post/approve/merge, or verify in SmolVM |
| `POST /api/prs/cancel-active` | Gracefully terminate the active Prism review process |
| `GET /api/metrics/runs` · `GET /api/metrics/export.csv` | Query per-PR & per-model tok/s analytics or download CSV |
| `GET /api/sandbox/status` · `POST /api/sandbox/start` · `/stop` | Inspect or control WSL2 `autoreviewer-sandboxd` |
| `POST /api/webhook/github` | Pull request webhook receiver for future GitHub App mode |
| `GET /api/logs` · `POST /api/logs/verbose` · `/clear` | Ring-buffer live activity console |
