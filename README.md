> [!IMPORTANT]
> **This repository has moved into the [`tanukura/tanukura-tools`](https://github.com/tanukura/tanukura-tools) monorepo** under [`pr-proctor/`](https://github.com/tanukura/tanukura-tools/tree/main/pr-proctor) (MIT licensed). Active development continues there.

<div align="center">

<a href="https://github.com/tanukura">
  <img src="docs/assets/tanukura-bento-shield.svg" alt="Tanukura Bento Suite v0.0.1" width="328" />
</a>

<br />

# PR Proctor

**Local-First Mission Control for Automated PR Reviews, DGX Spark Auto-Yield, Token/s Benchmarking &amp; SmolVM Sandboxes**

<p>
  <a href="https://github.com/tanukura"><img src="https://img.shields.io/badge/Tanukura-Bento_v0.0.1-BA2F1D?style=flat" alt="Tanukura Bento v0.0.1" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue" alt="License MIT" /></a>
  <a href="https://github.com/mpfaffenberger/prism"><img src="https://img.shields.io/badge/Native_Engine-Prism-7C3AED?style=flat" alt="Native Engine: Prism" /></a>
  <a href="DESIGN.md"><img src="https://img.shields.io/badge/Docs-DESIGN.md-10B981?style=flat" alt="System Design" /></a>
</p>

<p>
  <img src="https://img.shields.io/badge/Python-3.12+-3776AB?style=flat&logo=python&logoColor=white" alt="Python 3.12+" />
  <img src="https://img.shields.io/badge/FastAPI-REST_%2B_SPA-009688?style=flat&logo=fastapi&logoColor=white" alt="FastAPI" />
  <img src="https://img.shields.io/badge/React-19-20232A?style=flat&logo=react&logoColor=61DAFB" alt="React 19" />
  <img src="https://img.shields.io/badge/TypeScript-5-3178C6?style=flat&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Tailwind_CSS-v4-06B6D4?style=flat&logo=tailwindcss&logoColor=white" alt="Tailwind CSS v4" />
  <img src="https://img.shields.io/badge/SQLite-WAL-003B57?style=flat&logo=sqlite&logoColor=white" alt="SQLite WAL" />
  <img src="https://img.shields.io/badge/Sandbox-SmolVM_%2F_KVM-10B981?style=flat&logo=linux&logoColor=white" alt="SmolVM KVM" />
  <img src="https://img.shields.io/badge/Tooling-uv_%2B_bun-D97706?style=flat" alt="uv + bun" />
</p>

<p>
  <em>
    Built for <a href="https://github.com/mpfaffenberger/prism"><strong>Prism</strong></a> by
    <a href="https://github.com/mpfaffenberger">Michael Pfaffenberger</a> · Part of the
    <a href="https://github.com/tanukura"><strong>Tanukura Bento</strong></a> local-first AI developer platform.
  </em>
</p>

</div>

---

## Overview

**PR Proctor** is a durable, controllable **local Mission Control** for automated pull request reviews—with first-class, out-of-the-box support for [Prism](https://github.com/mpfaffenberger/prism)'s multi-lens static review engine—built for developers running their own inference hardware (**DGX Spark TP clusters**, **LM Studio**, **Ollama**, or any OpenAI-compatible `/v1` server).

> *Note: PR Proctor is an independent open-source orchestrator by Tanukura and is not officially affiliated with or endorsed by the Prism project. It invokes your local `prism` installation directly while keeping the upstream repo untouched.*

> For full system architecture, Mermaid workflow diagrams, state machines, SQLite schema, and REST API contracts, see **[DESIGN.md](DESIGN.md)**.

![PR Proctor Mission Control — Live DGX Spark dual-axis Prefill/Decode tok/s graph, Smart Auto-Yield, and streaming Prism PR review](docs/images/pr-proctor.gif)
*Live **PR Proctor** Mission Control: dual-axis Prefill &amp; Decode tok/s telemetry (`Linear` / `log()`), Smart Auto-Yield, active-only job stats, and real-time Prism review streaming on a 2-Spark TP cluster.*

### Key Capabilities

- **Master ON / OFF Switch (Backlog-Safe):** Starts safely **OFF** so incoming PRs are discovered and durably backlogged in SQLite without touching your GPUs until you flip **PROCTOR ON**.
- **Smart Auto-Yield for DGX Spark TP:** Monitors live cluster telemetry (`connections`, `decode_tokens_per_second`, `prefill_tokens_per_second`, VRAM) and automatically pauses new Prism dispatches when interactive workloads (such as `code-puppy`) hit your GPUs, resuming after a configurable idle cooldown.
- **Org-First Governance & Safe Public Defaults:** Groups repos and PRs by **Organizations → Personal** with an **`All` | `Orgs` | `Personal`** view toggle. Public non-fork repos auto-enable Watch + Bot review while keeping **Auto-Approve & Auto-Merge disabled** by default; forked repos are hidden by default.
- **Toggleable Posting Identity:** Defaults to **Prism Bot App** (`prism_app`), with one-click overrides per repo or globally to **User via `gh` CLI** (zero secrets on disk; posts comments unless Auto-Approve is explicitly enabled) or **Dashboard Only** (100% local, visually locks GitHub approvals).
- **Per-PR Model Token/s Performance Tracker:** High-resolution 1.5s live sampling records Avg/Peak decode & prefill tok/s, peak VRAM, estimated tokens, and verdicts per PR and per model, with a dedicated **Performance** tab and one-click **CSV export**.
- **Multi-Endpoint LLM Routing:** Assign distinct Finder and Checker models across DGX Spark, LM Studio, Ollama, or custom `/v1` servers—syncing cleanly to Prism's operator config while keeping upstream `prism/repo` untouched.
- **SmolVM Sandbox Control (WSL2 `/dev/kvm`):** Static Prism reviews run first with zero code execution; launch isolated SmolVM verification on-demand or automatically on P0/P1 blocking findings (and pair with `code-puppy`'s `/sandbox`).

---

## Tanukura · Bento Platform (`v0.0.1`)

**Bento** is the first suite of modular, local-first AI developer tools by **[Tanukura](https://github.com/tanukura)**. Each Bento tool is designed to work great on its own while plugging into Tanukura's own unifying platform layer—so every product in the suite can discover, coordinate, and communicate seamlessly with the others:

| Bento Tool | Role | Platform Synergy |
| :--- | :--- | :--- |
| **[`model-mapper`](https://github.com/tanukura/model-mapper)** | Zero-copy central Model Vault (Hard Links / Junctions), SHA-256 verification & visual Node Map for 25+ local AI apps. | Curates and verifies the exact local weights served to your inference endpoints. |
| **`pr-proctor`** *(this repo)* | Mission Control for Prism PR reviews, DGX Spark Auto-Yield, SmolVM isolation & per-PR tok/s benchmarking. | Monitors live GPU clusters, tracks real-world tok/s per model, and exposes local endpoints for agentic tools (`code-puppy`). |
| *Upcoming Bento Boxes* | Expanding the Tanukura local AI developer platform with new specialized tools. | Interoperates natively across the Tanukura Bento platform layer. |

---

## Tech Stack

| Layer | Stack |
| :--- | :--- |
| **Backend & CLI** | Python 3.12+, FastAPI, Uvicorn, Pydantic v2, httpx, Typer, Rich |
| **Storage** | SQLite (WAL mode) — durable backlog, policies, telemetry & `review_runs` benchmarks |
| **Frontend** | React 19, TypeScript 5, Tailwind CSS v4, Vite, Lucide Icons |
| **Review Engine (Default)** | [Prism (`mpfaffenberger/prism`)](https://github.com/mpfaffenberger/prism) via WSL2 Ubuntu *(extensible engine bridge)* |
| **Sandbox** | WSL2 Ubuntu `/dev/kvm`, `smolmachines`, `autoreviewer-sandboxd` |
| **GitHub Auth** | `gh` CLI OS keyring (`gh auth token`) — zero secrets persisted on disk |
| **Tooling** | `uv`, `bun`, `ruff`, `pytest`, `tsc` |

---

## Quick Start

### Prerequisites
- **Python 3.12+** & **[`uv`](https://docs.astral.sh/uv/)**
- **[`bun`](https://bun.sh/)** *(for building the frontend SPA)*
- **[GitHub CLI (`gh`)](https://cli.github.com/)** authenticated via `gh auth login`
- **WSL2 Ubuntu** with **[Prism](https://github.com/mpfaffenberger/prism)** installed in `~/.local/share/prism-venv`

### Install & Run

```bash
# 1. Clone PR Proctor
git clone https://github.com/tanukura/pr-proctor.git
cd pr-proctor

# 2. Install Python dependencies
uv sync

# 3. Build the React Mission Control SPA
cd frontend && bun install && bun run build && cd ..

# 4. Launch PR Proctor (opens http://127.0.0.1:8765 — starts safely OFF)
uv run pr-proctor
```

### CLI Commands

```bash
uv run pr-proctor                       # Start Mission Control server & open browser
uv run pr-proctor serve --no-browser    # Run headless on http://127.0.0.1:8765
uv run pr-proctor status                # Print live Spark telemetry, Auto-Yield & queue counts
uv run pr-proctor on                    # Flip Master switch ON
uv run pr-proctor off                   # Flip Master switch OFF (backlog-only)
```

### Optional Environment Variables

| Variable | Description | Default |
| :--- | :--- | :--- |
| `PR_PROCTOR_SPARK_URL` | Initial Spark OpenAI-compatible `/v1` URL seeded on first run | `http://127.0.0.1:8888/v1` |
| `PR_PROCTOR_SPARK_STATUS_URL` | Initial Spark native telemetry URL seeded on first run | `http://127.0.0.1:8888/` |
| `PRISM_WORKSPACE_DIR` | Path to your Prism operator workspace (`data/prism.json`, `data/run-review.sh`) | Sibling `../prism` directory |
| `PR_PROCTOR_DATA_DIR` | Override directory for `state.db` and `pr-proctor.log` | `%APPDATA%\pr-proctor` / `~/.local/share/pr-proctor` |

---

## Development & Verification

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

- **[Prism (`mpfaffenberger/prism`)](https://github.com/mpfaffenberger/prism)** by **[Michael Pfaffenberger](https://github.com/mpfaffenberger)** — Supported as PR Proctor's **native** static PR review engine (`autoreviewer-review-pr`) and SmolVM sandbox daemon (`autoreviewer-sandboxd`). PR Proctor keeps upstream Prism completely untouched behind a clean engine bridge so additional review engines can also be integrated over time while Prism works out of the box.

---

## License

MIT License ([`MIT`](LICENSE)).

<div align="center">
  <sub>Crafted by <a href="https://github.com/tanukura"><strong>Tanukura</strong></a> · Part of the <strong>Bento v0.0.1</strong> Platform · <a href="DESIGN.md">Architecture &amp; Design</a></sub>
</div>
