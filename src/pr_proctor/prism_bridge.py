"""Bridge between pr-proctor and the WSL2 Prism review engine (keeps upstream Prism repo untouched)."""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from pr_proctor.logging_bus import get_logger
from pr_proctor.models import EndpointConfig, ProctorSettings

log = get_logger("prism")

FINDER_FACTORY = "factory:prism_local.providers:spark_finder"
CHECKER_FACTORY = "factory:prism_local.providers:spark_checker"


@dataclass
class PrismReviewResult:
    verdict: str  # APPROVE | REQUEST_CHANGES | PARTIALLY REVIEWED | ERROR | CANCELLED
    blocking_count: int
    advisory_count: int
    summary: str
    report_markdown: str
    raw_logs: str
    exit_code: int
    duration_s: float
    llm_requests: int = 0
    tool_calls: int = 0


def windows_to_wsl_path(win_path: str) -> str:
    """Convert a Windows absolute path (e.g. C:\\Users\\...) to WSL /mnt/c/Users/... format."""
    cleaned = win_path.strip().replace("\\", "/")
    if len(cleaned) >= 2 and cleaned[1] == ":":
        drive = cleaned[0].lower()
        rest = cleaned[2:].lstrip("/")
        return f"/mnt/{drive}/{rest}"
    return cleaned


def sync_prism_config(settings: ProctorSettings) -> Path:
    """Write Prism's operator-owned data/prism.json cleanly (preserving distinct finder/checker factories)."""
    data_dir = Path(settings.prism_workspace_dir) / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    cfg_path = data_dir / "prism.json"
    finder_lanes = max(1, min(8, int(settings.finder_lanes)))
    checker_lanes = max(1, min(8, int(settings.checker_lanes)))
    compact_at = max(16384, int(settings.compact_at))
    payload = {
        "finder": FINDER_FACTORY,
        "checker": CHECKER_FACTORY,
        "lanes": {
            FINDER_FACTORY: finder_lanes,
            CHECKER_FACTORY: checker_lanes,
        },
        "compact_at": {
            FINDER_FACTORY: compact_at,
            CHECKER_FACTORY: compact_at,
        },
    }
    cfg_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return cfg_path


def parse_prism_output(stdout: str, stderr: str, exit_code: int, duration_s: float = 0.0) -> PrismReviewResult:
    """Parse Prism CLI stdout/stderr into structured verdict, finding counts, and clean markdown report."""
    combined = stdout or ""
    if stderr:
        combined = f"{combined}\n{stderr}" if combined else stderr

    verdict = "ERROR"
    m_verdict = re.search(
        r"Verdict:\s*(APPROVE|REQUEST_CHANGES|REQUEST CHANGES|PARTIALLY REVIEWED|COMMENT)",
        combined,
        re.IGNORECASE,
    )
    if m_verdict:
        raw_v = m_verdict.group(1).upper().replace(" ", "_")
        if raw_v == "PARTIALLY_REVIEWED":
            verdict = "PARTIALLY REVIEWED"
        else:
            verdict = raw_v
    elif exit_code == 0:
        if re.search(r"\bLGTM\b|no blocking issues|approved", combined, re.IGNORECASE):
            verdict = "APPROVE"
        else:
            verdict = "PARTIALLY REVIEWED"

    # Count blocking / P0 / P1 / advisory findings if emitted in markdown
    blocking = 0
    advisory = 0
    m_block_num = re.search(r"(\d+)\s+blocking", combined, re.IGNORECASE)
    if m_block_num:
        blocking = int(m_block_num.group(1))
    else:
        blocking = len(re.findall(r"\b(?:P0|P1|BLOCKING)\b", combined))

    m_adv_num = re.search(r"(\d+)\s+(?:advisory|non-blocking|nit)", combined, re.IGNORECASE)
    if m_adv_num:
        advisory = int(m_adv_num.group(1))
    else:
        advisory = len(re.findall(r"\b(?:P2|P3|ADVISORY|NIT)\b", combined))

    # Extract clean markdown report if Prism emitted a report section, else fall back to trimmed stdout
    report = stdout.strip() if stdout.strip() else combined.strip()
    marker_idx = report.find("Verdict:")
    if marker_idx > 0:
        # Include the Verdict header and everything after it as the clean review body
        line_start = report.rfind("\n", 0, marker_idx)
        report = report[line_start + 1 :].strip()

    if not report:
        report = f"Prism exited with code {exit_code}."

    first_summary = ""
    for line in report.splitlines():
        s = line.strip().lstrip("#*- ").strip()
        if s and not s.startswith("```"):
            first_summary = s[:220]
            break

    if verdict == "APPROVE":
        summary = f"Approved ({advisory} advisory)" if advisory else "Approved — no blocking issues"
    elif verdict == "REQUEST_CHANGES":
        summary = f"Changes requested ({blocking} blocking, {advisory} advisory)"
    elif verdict == "PARTIALLY REVIEWED":
        summary = f"Partially reviewed ({blocking} blocking, {advisory} advisory)"
    else:
        summary = first_summary or f"Review failed (exit {exit_code})"

    # Parse LLM request / tool call counts emitted by Prism lens summaries (e.g. "14 requests, 20 tool calls")
    llm_requests = sum(int(m) for m in re.findall(r"(\d+)\s+requests?\b", combined, re.IGNORECASE))
    tool_calls = sum(int(m) for m in re.findall(r"(\d+)\s+tool\s*calls?\b", combined, re.IGNORECASE))

    return PrismReviewResult(
        verdict=verdict,
        blocking_count=blocking,
        advisory_count=advisory,
        summary=summary,
        report_markdown=report,
        raw_logs=combined[-40000:],
        exit_code=exit_code,
        duration_s=round(duration_s, 1),
        llm_requests=llm_requests,
        tool_calls=tool_calls,
    )


def _resolve_api_key(ep: EndpointConfig | None) -> str:
    if not ep or not ep.api_key_env:
        return "none"
    return os.environ.get(ep.api_key_env, "").strip() or "none"


def run_prism_review(
    pr_ref: str,
    settings: ProctorSettings,
    finder_ep: EndpointConfig | None,
    checker_ep: EndpointConfig | None,
    github_token: str,
    on_log: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> PrismReviewResult:
    """Execute Prism inside WSL2 Ubuntu via workspaces/prism/data/run-review.sh with streaming output."""
    t0 = time.monotonic()
    try:
        sync_prism_config(settings)
    except Exception as exc:
        log.warning("Failed to sync prism.json before review: %s", exc)

    script_win = Path(settings.prism_workspace_dir) / "data" / "run-review.sh"
    if not script_win.exists():
        msg = f"Prism runner script not found: {script_win}"
        log.error(msg)
        return PrismReviewResult(
            verdict="ERROR",
            blocking_count=0,
            advisory_count=0,
            summary=msg,
            report_markdown=msg,
            raw_logs=msg,
            exit_code=2,
            duration_s=round(time.monotonic() - t0, 1),
        )

    script_wsl = windows_to_wsl_path(str(script_win))
    finder_url = finder_ep.base_url if finder_ep else os.environ.get("PR_PROCTOR_SPARK_URL", "http://127.0.0.1:8888/v1")
    checker_url = checker_ep.base_url if checker_ep else finder_url
    finder_model = settings.finder_model or "DeepSeek-V4.1-Flash-1017"
    checker_model = settings.checker_model or finder_model

    env_pairs = [
        f"GITHUB_TOKEN={github_token}",
        f"SPARK_BASE_URL={finder_url}",
        f"SPARK_FINDER_MODEL={finder_model}",
        f"SPARK_API_KEY={_resolve_api_key(finder_ep)}",
        f"SPARK_CHECKER_BASE_URL={checker_url}",
        f"SPARK_CHECKER_MODEL={checker_model}",
        f"SPARK_CHECKER_API_KEY={_resolve_api_key(checker_ep)}",
        "PYTHONUNBUFFERED=1",
    ]

    cmd = [
        "wsl",
        "-d",
        settings.wsl_distro,
        "--",
        "env",
        *env_pairs,
        "bash",
        script_wsl,
        pr_ref,
    ]
    log.info(
        "Launching Prism review for %s (finder=%s @ %s, checker=%s @ %s)",
        pr_ref,
        finder_model,
        finder_url,
        checker_model,
        checker_url,
    )

    stdout_lines: list[str] = []
    stderr_lines: list[str] = []

    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
    except Exception as exc:
        err = f"Failed to launch WSL Prism process: {exc}"
        log.error(err)
        return PrismReviewResult(
            verdict="ERROR",
            blocking_count=0,
            advisory_count=0,
            summary=err,
            report_markdown=err,
            raw_logs=err,
            exit_code=1,
            duration_s=round(time.monotonic() - t0, 1),
        )

    def _pump(stream, sink: list[str], is_err: bool) -> None:
        if stream is None:
            return
        for line in stream:
            clean = line.rstrip("\r\n")
            sink.append(clean)
            if on_log and clean:
                on_log(clean)
            if clean:
                if is_err:
                    log.debug("[prism:err] %s", clean[:400])
                else:
                    log.debug("[prism] %s", clean[:400])

    t_out = threading.Thread(target=_pump, args=(proc.stdout, stdout_lines, False), daemon=True)
    t_err = threading.Thread(target=_pump, args=(proc.stderr, stderr_lines, True), daemon=True)
    t_out.start()
    t_err.start()

    cancelled = False
    while proc.poll() is None:
        if cancel_event and cancel_event.is_set():
            cancelled = True
            log.warning("Cancelling active Prism review for %s", pr_ref)
            try:
                proc.terminate()
                proc.wait(timeout=5)
            except Exception:
                proc.kill()
            break
        time.sleep(0.25)

    t_out.join(timeout=3)
    t_err.join(timeout=3)
    dur = time.monotonic() - t0

    if cancelled:
        raw = "\n".join(stdout_lines + stderr_lines)
        return PrismReviewResult(
            verdict="CANCELLED",
            blocking_count=0,
            advisory_count=0,
            summary="Review cancelled by operator",
            report_markdown="Review was cancelled before completion.",
            raw_logs=raw[-40000:],
            exit_code=-1,
            duration_s=round(dur, 1),
        )

    rc = int(proc.returncode or 0)
    res = parse_prism_output("\n".join(stdout_lines), "\n".join(stderr_lines), rc, duration_s=dur)
    log.info(
        "Prism finished %s in %.1fs -> verdict=%s (blocking=%d, advisory=%d, exit=%d)",
        pr_ref,
        dur,
        res.verdict,
        res.blocking_count,
        res.advisory_count,
        rc,
    )
    return res
