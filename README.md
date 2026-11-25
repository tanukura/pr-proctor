<div align="center">

<a href="https://github.com/tanukura">
  <img src="docs/assets/tanukura-bento-shield.svg" alt="Tanukura Bento Suite v0.0.1" width="328" />
</a>

<br />

# PR Proctor

**Local-First Mission Control for Automated Prism PR Reviews, DGX Spark Auto-Yield, Token/s Benchmarking &amp; SmolVM Sandboxes**

<p>
  <a href="https://github.com/tanukura"><img src="https://img.shields.io/badge/Tanukura-Bento_v0.0.1-BA2F1D?style=for-the-badge&labelColor=18181B" alt="Tanukura Bento v0.0.1" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--only-22D3EE?style=for-the-badge&labelColor=18181B" alt="License AGPL-3.0-only" /></a>
  <a href="https://github.com/mpfaffenberger/prism"><img src="https://img.shields.io/badge/Review_Engine-Prism-A78BFA?style=for-the-badge&labelColor=18181B" alt="Powered by Prism" /></a>
</p>

<p>
  <img src="https://img.shields.io/badge/Python-3.12+-3776AB?style=flat-square&logo=python&logoColor=white" alt="Python 3.12+" />
  <img src="https://img.shields.io/badge/FastAPI-REST_%2B_SPA-009688?style=flat-square&logo=fastapi&logoColor=white" alt="FastAPI" />
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black" alt="React 19" />
  <img src="https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Tailwind_CSS-v4-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white" alt="Tailwind CSS v4" />
  <img src="https://img.shields.io/badge/SQLite-WAL_Queue-003B57?style=flat-square&logo=sqlite&logoColor=white" alt="SQLite WAL" />
  <img src="https://img.shields.io/badge/Sandbox-SmolVM_%2F_WSL2_KVM-10B981?style=flat-square&logo=linux&logoColor=white" alt="SmolVM WSL2 KVM" />
  <img src="https://img.shields.io/badge/Tooling-uv_%2B_bun-F59E0B?style=flat-square" alt="uv + bun" />
</p>

<p>
  <em>
    Built on top of <a href="https://github.com/mpfaffenberger/prism"><strong>Prism</strong></a> by
    <a href="https://github.com/mpfaffenberger">Michael Pfaffenberger</a> · Part of the
    <a href="https://github.com/tanukura"><strong>Tanukura Bento</strong></a> local-first AI developer platform.
  </em>
</p>

</div>

---

## What is PR Proctor?

**PR Proctor** turns [Prism](https://github.com/mpfaffenberger/prism)'s multi-lens static pull request reviewer into a durable, controllable, local-hardware **Mission Control** built for developers running their own inference hardware (**DGX Spark TP clusters**, **LM Studio**, **Ollama**, or any OpenAI-compatible `/v1` server).

Instead of letting background PR reviews fight your interactive coding sessions for GPU throughput—or letting bots auto-approve public repositories unchecked—**PR Proctor** gives you:

- A **Master ON/OFF switch** that starts safely **OFF** (durably backlogging incoming PRs in SQLite without touching your GPUs until you flip it on).
- **Smart Auto-Yield**, polling live Spark cluster telemetry (`connections`, `decode_tokens_per_second`, `prefill_tokens_per_second`, VRAM) so interactive tools like `code-puppy` always get immediate GPU priority.
- **Granular per-repo governance** grouped by **Organizations → Personal**, with public-repo safety defaults, fork filtering, and toggleable **Posting Identity** (`Dashboard Only`, `User via gh CLI`, or future `Prism Bot App`).
- **High-resolution per-PR Model tok/s Benchmarking** with historical leaderboards and one-click CSV export.
- **WSL2 `/dev/kvm` SmolVM isolation** for verifying untrusted code or reproducing P0/P1 findings without ever executing external PR code on your host OS.

---

## Part of the Tanukura · Bento Platform (`v0.0.1`)

**Bento** is the first collection of modular, local-first developer tools by **[Tanukura](https://github.com/tanukura)**. Every Bento box is built on the exact same core architecture (**Python + FastAPI + SQLite WAL + React 19 + TypeScript + Tailwind CSS v4 + `uv` + `bun`**) with clean local HTTP APIs so tools can operate independently *or* snap together into a cohesive local AI platform:

| Bento Tool | Role in the Tanukura Platform | Inter-App Synergy |
| :--- | :--- | :--- |
| **[`model-mapper`](https://github.com/tanukura/model-mapper)** | Zero-copy central Model Vault (Hard Links / Junctions), SHA-256 verification & visual Node Map for 25+ local AI apps. | Manages & verifies the exact model weights served to LM Studio, Ollama, vLLM, and Spark nodes. |
| **`pr-proctor`** *(this repo)* | Mission Control for Prism PR reviews, Spark Auto-Yield, SmolVM isolation & per-PR model tok/s benchmarking. | Consumes local LLM endpoints, reports real-world tok/s & VRAM metrics per model, and exposes local REST APIs for agentic workflows (`code-puppy`). |
| *Future Bento Boxes* | Shared local discovery, cross-app telemetry & unified Tanukura platform bus. | Standardized FastAPI + SQLite WAL + React/Tailwind design language across the entire suite. |

---

## Architecture & Workflows

### 1. System Architecture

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

### 2. Smart Auto-Yield State Machine

PR Proctor never steals GPU capacity from interactive coding sessions. On every telemetry tick, `AutoYieldController` evaluates the Master switch, endpoint health, and non-Prism traffic:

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

### 3. End-to-End PR Review, Benchmarking & SmolVM Pipeline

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

## Tech Stack

| Layer | Technologies | Purpose |
| :--- | :--- | :--- |
| **Backend API & Supervisor** | **Python 3.12+**, **FastAPI**, **Uvicorn**, **Pydantic v2**, **httpx**, **Typer**, **Rich** | Single-process REST API, SPA host, CLI, background telemetry/dispatch supervisor, and CSV exporter. |
| **Persistence** | **SQLite (WAL mode)** | Crash-safe durable PR backlog, repo policies, endpoint registry, rolling telemetry history, and `review_runs` benchmark table (`%APPDATA%\pr-proctor\state.db`). |
| **Frontend UI** | **React 19**, **TypeScript 5**, **Tailwind CSS v4**, **Vite**, **Lucide Icons** | Dark-mode Mission Control dashboard with live SVG sparklines, floating hover info cards, click-outside + unsaved-changes modals, and collapsible log drawer. |
| **Static Review Engine** | **[Prism](https://github.com/mpfaffenberger/prism)** (WSL2 Ubuntu venv) | Multi-lens Finder/Checker static PR analysis running against your local OpenAI-compatible endpoints without executing untrusted PR code. |
| **MicroVM Sandbox** | **WSL2 Ubuntu**, **`/dev/kvm`**, **`smolmachines`**, **`autoreviewer-sandboxd`** | Hardware-isolated microVM execution for untrusted PR checkout, test runs, and reproducing P0/P1 findings (also paired with `code-puppy`'s `/sandbox`). |
| **GitHub Integration** | **GitHub CLI (`gh`)** | Dynamic keyring auth (`gh auth token`), repo discovery, PR polling, CI check rollup, reviews, approvals, and squash merges with **zero secrets written to disk**. |
| **Tooling & QA** | **`uv`**, **`bun`**, **`ruff`**, **`pytest`**, **`tsc`** | Fast deterministic Python/JS builds, linting, strict typechecking, and automated unit + FastAPI integration tests. |

---

## Deep Dive: How Each Subsystem Works

### 1. Master Switch & Crash-Safe Durable Backlog
- PR Proctor always starts with **`enabled: false` (PROCTOR OFF)** so launching the dashboard never immediately fires inference jobs.
- While OFF, the background poller continues discovering open PRs from watched repos and queueing eligible PRs into SQLite (`status = queued`).
- On startup, `ProctorStore.reset_interrupted_reviews()` automatically recovers any PR left in `reviewing` or `smolvm_verifying` from an unexpected crash or reboot back into `queued`.
- New commits pushed to an already-reviewed PR (`head_sha` change) automatically re-queue it for a fresh review.

### 2. Smart Auto-Yield for Local GPU Clusters
- Polls the primary endpoint's native telemetry endpoint (e.g. DGX Spark / tensorfold `GET /` returning `live.connections`, `decode_tokens_per_second`, `prefill_tokens_per_second`, `memory.active`).
- Distinguishes Prism's own active lanes (`prism_active_jobs * max(finder_lanes, checker_lanes)`) from external interactive traffic (`code-puppy`, chat UIs, benchmarks).
- When external traffic appears, PR Proctor enters `yielding_busy` and holds new backlog dispatches. Once external load returns to zero, it waits `idle_cooldown_s` (default `60s`) before transitioning to `ready`.

### 3. Multi-Endpoint LLM Registry & Clean Prism Sync
- Pre-seeded with **DGX Spark TP**, **LM Studio**, and **Ollama**, plus support for any custom OpenAI-compatible `/v1` server.
- Configure distinct **Finder** (lens discovery) and **Checker** (verification) models, parallel lanes, and context compaction thresholds (`compact_at`) directly in **Models & Sparks**.
- Syncs settings cleanly to Prism's operator-owned `data/prism.json` and passes runtime URLs/models via environment variables (`SPARK_BASE_URL`, `SPARK_FINDER_MODEL`, `SPARK_CHECKER_BASE_URL`, `SPARK_CHECKER_MODEL`)—leaving upstream `prism/repo` 100% clean for `git pull`.

### 4. Org-First Repo Governance, Fork Filtering & Posting Identity
- **Organizations First + `All` | `Orgs` | `Personal` Toggle:** Both **Repos & Rules** and **Pull Requests** group organizations alphabetically first, followed by personal repositories.
- **Safe Public Defaults:** Newly discovered **public** non-fork repos automatically enable **Watch** + **Bots** review while keeping **Auto-Approve** and **Auto-Merge** disabled. **Private** repos start unwatched (opt-in).
- **Forked Repos Hidden by Default:** Forked repos (`is_fork: true`) are excluded from auto-watch, polling, and the default UI view (toggleable via **Include Forked Repos** in Settings).
- **Posting Identity (`dashboard_only` · `user_gh` · `prism_app`):**
  - `dashboard_only` *(default)*: Reviews stay strictly local. **Repos & Rules** visually locks Auto-Approve/Auto-Merge and displays a *Local only — won't approve on GitHub* indicator.
  - `user_gh`: Posts via your authenticated `gh` CLI. When **Auto-Approve** is OFF, reviews post strictly as `--comment` (`allow_approve=False`) so formal GitHub approvals never fire unexpectedly. Reviews on your own PRs automatically fall back to `--comment`.
  - `prism_app`: Reserved for future dedicated GitHub App bot credentials + `/api/webhook/github`.

### 5. Per-PR Model Token/s Performance Tracker
- During every active Prism review, `_RunMetricsSampler` polls the active endpoint every **1.5 seconds** to compute:
  - **Avg & Peak Decode tok/s** and **Avg & Peak Prefill tok/s**
  - **Estimated Decode & Prefill Tokens** (trapezoidal/dt integration across samples)
  - **Peak VRAM**, **Wall-Clock Duration**, and parsed **LLM Requests / Tool Calls**
- Persisted permanently to SQLite (`review_runs`), aggregated by model on the **Performance** tab, and downloadable anytime via `GET /api/metrics/export.csv`.

### 6. SmolVM Isolation & `code-puppy` `/sandbox` Combo
- Static Prism analysis always runs first with **zero** untrusted code execution.
- When P0/P1 blocking findings need reproduction—or when you click the sandbox button on any PR—PR Proctor checks out the PR head inside WSL2 Ubuntu (monitoring `/dev/kvm` and Prism's `autoreviewer-sandboxd`).
- Pairs seamlessly with the `prism-sandbox-review` skill for **`code-puppy`**, combining PR Proctor status checks, static Prism review, and `code-puppy`'s interactive `/sandbox` SmolVM session.

### 7. Zero-Secrets Security Posture
- GitHub tokens are never persisted to SQLite or config files—always fetched dynamically at runtime from `GITHUB_TOKEN` or `gh auth token`.
- Endpoint API keys are referenced strictly by environment variable name (`api_key_env`), never stored as plaintext values.

---

## Quick Start

### Prerequisites
- **Python 3.12+** & **[`uv`](https://docs.astral.sh/uv/)**
- **[`bun`](https://bun.sh/)** *(for building the React frontend)*
- **[GitHub CLI (`gh`)](https://cli.github.com/)** authenticated via `gh auth login`
- **WSL2 Ubuntu** with **[Prism](https://github.com/mpfaffenberger/prism)** installed in `~/.local/share/prism-venv` (and operator wrapper `workspaces/prism/data/run-review.sh`)

### Install & Launch

```bash
# 1. Clone PR Proctor
git clone https://github.com/tanukura/pr-proctor.git
cd pr-proctor

# 2. Install Python dependencies
uv sync

# 3. Build the React Mission Control SPA (outputs to src/pr_proctor/web_dist/)
cd frontend && bun install && bun run build && cd ..

# 4. Launch PR Proctor (opens http://127.0.0.1:8765 — starts safely OFF)
uv run pr-proctor
```

### Optional Environment Variables

| Variable | Description | Default |
| :--- | :--- | :--- |
| `PR_PROCTOR_SPARK_URL` | Initial Spark OpenAI-compatible `/v1` URL seeded on first run | `http://127.0.0.1:8888/v1` |
| `PR_PROCTOR_SPARK_STATUS_URL` | Initial Spark native telemetry status URL seeded on first run | `http://127.0.0.1:8888/` |
| `PRISM_WORKSPACE_DIR` | Path to your Prism operator workspace (`data/prism.json`, `data/run-review.sh`) | Sibling `../prism` directory |
| `PR_PROCTOR_DATA_DIR` | Override directory for `state.db` and `pr-proctor.log` | `%APPDATA%\pr-proctor` / `~/.local/share/pr-proctor` |

---

## CLI & REST API Reference

### CLI Commands

```bash
uv run pr-proctor                       # Start Mission Control server & open browser
uv run pr-proctor serve --no-browser    # Headless server on http://127.0.0.1:8765
uv run pr-proctor status                # Live Spark telemetry, Auto-Yield & queue counts
uv run pr-proctor on                    # Flip Master switch ON
uv run pr-proctor off                   # Flip Master switch OFF (backlog-only)
```

### Key Local REST Endpoints (`http://127.0.0.1:8765`)

| Method & Path | Description |
| :--- | :--- |
| `GET /api/overview` | Full Mission Control snapshot (settings, Auto-Yield, endpoints, sparkline, sandbox, counts, active run metrics) |
| `POST /api/toggle` | Flip Master `enabled`, `auto_yield`, or `idle_cooldown_s` |
| `POST /api/repos/discover` · `POST /api/repos/poll` | Discover accessible GitHub repos / poll watched repos immediately |
| `GET /api/prs` · `POST /api/prs/{owner}/{name}/{n}/review-now` | List backlog or trigger immediate Prism review |
| `POST /api/prs/{owner}/{name}/{n}/post` · `/approve` · `/merge` · `/sandbox` | Manual GitHub review actions & isolated sandbox verification |
| `GET /api/metrics/runs` · `GET /api/metrics/export.csv` | Per-PR & per-model tok/s analytics + CSV export |
| `GET /api/sandbox/status` · `POST /api/sandbox/start` · `/stop` | Inspect or control WSL2 `autoreviewer-sandboxd` |
| `POST /api/webhook/github` | Future GitHub App pull request webhook receiver |

---

## Development & Testing

```bash
uv sync --extra dev
uv run ruff check src tests
uv run pytest -v

cd frontend
bun run typecheck
bun run build
```

---

## Acknowledgments & Upstream Credit

- **[Prism (`mpfaffenberger/prism`)](https://github.com/mpfaffenberger/prism)** by **[Michael Pfaffenberger](https://github.com/mpfaffenberger)** — PR Proctor is built directly around Prism's multi-lens Finder/Checker static PR review architecture (`autoreviewer-review-pr`) and SmolVM sandbox daemon (`autoreviewer-sandboxd`). All core review intelligence belongs to Prism; PR Proctor exists as an operator-owned local mission control, Auto-Yield scheduler, benchmark tracker, and web UI that keeps upstream Prism completely untouched.

---

## License

GNU Affero General Public License v3.0 only ([`AGPL-3.0-only`](LICENSE)).

<div align="center">
  <sub>Crafted by <a href="https://github.com/tanukura"><strong>Tanukura</strong></a> · Part of the <strong>Bento v0.0.1</strong> Platform</sub>
</div>
