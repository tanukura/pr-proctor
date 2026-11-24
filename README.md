# PR Proctor

Local Mission Control for automated **Prism** pull request reviews, **DGX Spark** Smart Auto-Yield, multi-endpoint local LLM routing, and **WSL2 SmolVM** isolated verification — built under the **Tanukura** suite alongside [`model-mapper`](https://github.com/tanukura/model-mapper).

## Features

- **Master ON / OFF Switch (Backlog-Safe):** Starts safely OFF so incoming PRs are discovered and durably backlogged in SQLite without touching your GPUs until you flip **PROCTOR ON**.
- **Smart Auto-Yield for DGX Spark TP:** Continuously monitors your Spark cluster's live `/status` telemetry (`connections`, `decode_tokens_per_second`, `prefill_tokens_per_second`, VRAM). When interactive workloads (such as `code-puppy`) hit the Sparks, PR Proctor automatically yields and waits a configurable idle cooldown before resuming the PR backlog.
- **Multi-Endpoint LLM Registry:** Pre-configured for DGX Spark TP, LM Studio, Ollama, and any OpenAI-compatible `/v1` server. Assign distinct Finder and Checker models from the UI and sync directly to Prism's operator config (`prism.json`) without modifying upstream Prism.
- **Per-Repo Autonomy & Posting Identity:** Auto-discover repositories across your `gh` CLI account and organizations. Configure per-repo auto-review (`bots`, `own`, `external`, `drafts`), auto-approve, auto-merge, and posting identity (`Dashboard Only`, `User via gh`, or future `Prism App`).
- **SmolVM Sandbox Control:** Monitors WSL2 Ubuntu `/dev/kvm` and Prism's `autoreviewer-sandboxd`, with one-click PR verification or automatic reproduction on P0/P1 blocking findings.
- **Zero Secrets on Disk:** Pulls GitHub tokens dynamically via `gh auth token` and references endpoint keys by environment variable name only.

## Quick Start

```bash
# Install Python dependencies
uv sync

# Build the React frontend (one-time or after UI edits)
cd frontend && bun install && bun run build && cd ..

# Launch PR Proctor Mission Control (http://127.0.0.1:8765)
uv run pr-proctor
```

### CLI Commands

```bash
uv run pr-proctor            # Start Mission Control server and open browser
uv run pr-proctor serve --no-browser
uv run pr-proctor status     # Print live Spark telemetry & queue summary
uv run pr-proctor on         # Flip Master switch ON
uv run pr-proctor off        # Flip Master switch OFF (backlog-only)
```

## Development

```bash
uv sync --extra dev
uv run ruff check src tests
uv run pytest -v
```

## License

GNU Affero General Public License v3.0 only (`AGPL-3.0-only`).
