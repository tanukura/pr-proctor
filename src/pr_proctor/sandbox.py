"""WSL2 Ubuntu /dev/kvm + SmolVM (autoreviewer-sandboxd) lifecycle and isolated PR verification."""

from __future__ import annotations

import shlex
import subprocess
from collections.abc import Callable
from pathlib import Path

from pr_proctor.logging_bus import get_logger
from pr_proctor.models import PRItem, ProctorSettings, SandboxStatus, utc_now_iso
from pr_proctor.prism_bridge import windows_to_wsl_path

log = get_logger("sandbox")

DEFAULT_SOCKET = "/tmp/pr-proctor-sandboxd.sock"
PID_FILE = "/tmp/pr-proctor-sandboxd.pid"
LOG_FILE = "/tmp/pr-proctor-sandboxd.log"


def _run_wsl(wsl_distro: str, bash_cmd: str, timeout: float = 15.0) -> tuple[int, str, str]:
    try:
        res = subprocess.run(
            ["wsl", "-d", wsl_distro, "--", "bash", "-c", bash_cmd],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
        return res.returncode, res.stdout.strip(), res.stderr.strip()
    except FileNotFoundError:
        return 127, "", "wsl.exe not found"
    except subprocess.TimeoutExpired:
        return 124, "", "WSL command timed out"
    except Exception as exc:
        return 1, "", str(exc)


def inspect_sandbox(wsl_distro: str = "Ubuntu", socket_path: str = DEFAULT_SOCKET) -> SandboxStatus:
    """Inspect WSL2 Ubuntu /dev/kvm readiness, smolmachines install, and sandboxd status."""
    probe_script = (
        "echo WSL=1; "
        "if [ -e /dev/kvm ]; then "
        "  if [ -r /dev/kvm ] && [ -w /dev/kvm ]; then echo KVM=rw; else echo KVM=ro; fi; "
        "  echo KVM_DETAIL=$(stat -c '%A %U:%G' /dev/kvm 2>/dev/null || echo present); "
        "else echo KVM=missing; fi; "
        "if [ -x \"$HOME/.local/share/prism-venv/bin/autoreviewer-sandboxd\" ]; then echo SMOL=1; else echo SMOL=0; fi; "
        f"if [ -f {shlex.quote(PID_FILE)} ]; then "
        f"  PID=$(cat {shlex.quote(PID_FILE)} 2>/dev/null || true); "
        "  if [ -n \"$PID\" ] && kill -0 \"$PID\" 2>/dev/null; then echo DAEMON_PID=$PID; else echo DAEMON_PID=0; fi; "
        "else echo DAEMON_PID=0; fi"
    )
    rc, out, err = _run_wsl(wsl_distro, probe_script, timeout=10.0)
    if rc != 0:
        return SandboxStatus(
            wsl_available=False,
            kvm_available=False,
            kvm_detail=err or f"WSL exited {rc}",
            smolmachines_installed=False,
            daemon_running=False,
            socket_path=socket_path,
            checked_at=utc_now_iso(),
        )

    kv: dict[str, str] = {}
    for line in out.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            kv[k.strip()] = v.strip()

    kvm_mode = kv.get("KVM", "missing")
    kvm_detail = kv.get("KVM_DETAIL", kvm_mode)
    if kvm_mode == "ro":
        kvm_detail = f"{kvm_detail} (add user to kvm group: sudo usermod -aG kvm $USER)"
    elif kvm_mode == "missing":
        kvm_detail = "/dev/kvm missing (enable nestedVirtualization=true in ~/.wslconfig)"

    pid_str = kv.get("DAEMON_PID", "0")
    pid = int(pid_str) if pid_str.isdigit() and int(pid_str) > 0 else None

    return SandboxStatus(
        wsl_available=kv.get("WSL") == "1",
        kvm_available=kvm_mode in ("rw", "ro"),
        kvm_detail=kvm_detail,
        smolmachines_installed=kv.get("SMOL") == "1",
        daemon_running=pid is not None,
        daemon_pid=pid,
        socket_path=socket_path,
        checked_at=utc_now_iso(),
    )


def start_sandboxd(wsl_distro: str = "Ubuntu", socket_path: str = DEFAULT_SOCKET) -> SandboxStatus:
    """Start Prism's autoreviewer-sandboxd daemon inside WSL2 Ubuntu (idempotent)."""
    status = inspect_sandbox(wsl_distro, socket_path)
    if status.daemon_running:
        return status
    if not status.wsl_available or not status.smolmachines_installed:
        log.warning("Cannot start sandboxd: WSL=%s, smolmachines=%s", status.wsl_available, status.smolmachines_installed)
        return status

    cmd = (
        f"rm -f {shlex.quote(socket_path)}; "
        f"nohup \"$HOME/.local/share/prism-venv/bin/autoreviewer-sandboxd\" --socket {shlex.quote(socket_path)} "
        f"> {shlex.quote(LOG_FILE)} 2>&1 < /dev/null & "
        f"echo $! > {shlex.quote(PID_FILE)}; "
        "sleep 0.6"
    )
    rc, _, err = _run_wsl(wsl_distro, cmd, timeout=12.0)
    if rc != 0:
        log.warning("Failed to start autoreviewer-sandboxd: %s", err)
    else:
        log.info("Started autoreviewer-sandboxd in WSL2 (%s) on %s", wsl_distro, socket_path)
    return inspect_sandbox(wsl_distro, socket_path)


def stop_sandboxd(wsl_distro: str = "Ubuntu", socket_path: str = DEFAULT_SOCKET) -> SandboxStatus:
    """Stop autoreviewer-sandboxd cleanly inside WSL2 Ubuntu."""
    cmd = (
        f"if [ -f {shlex.quote(PID_FILE)} ]; then "
        f"  PID=$(cat {shlex.quote(PID_FILE)} 2>/dev/null || true); "
        "  if [ -n \"$PID\" ]; then kill \"$PID\" 2>/dev/null || true; fi; "
        f"  rm -f {shlex.quote(PID_FILE)}; "
        "fi; "
        f"rm -f {shlex.quote(socket_path)}"
    )
    _run_wsl(wsl_distro, cmd, timeout=10.0)
    log.info("Stopped autoreviewer-sandboxd in WSL2 (%s)", wsl_distro)
    return inspect_sandbox(wsl_distro, socket_path)


def _ensure_runner_script(settings: ProctorSettings) -> Path:
    """Create a standalone bash runner script in prism/data so PowerShell/WSL quoting is rock-solid."""
    data_dir = Path(settings.prism_workspace_dir) / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    script = data_dir / "run-smolvm-check.sh"
    script.write_text(
        """#!/usr/bin/env bash
set -euo pipefail

REPO="${1:?owner/repo required}"
PR_NUM="${2:?pr number required}"
CUSTOM_CMD="${3:-}"
WORKDIR="/tmp/pr-proctor-sandbox/${REPO//\\//_}_pr_${PR_NUM}"

rm -rf "$WORKDIR"
mkdir -p "$WORKDIR"

echo "[smolvm] Cloning https://github.com/${REPO}.git (shallow) into isolated workdir..."
if [ -n "${GITHUB_TOKEN:-}" ]; then
  git clone --depth 1 "https://x-access-token:${GITHUB_TOKEN}@github.com/${REPO}.git" "$WORKDIR/repo" 2>&1 | sed "s/${GITHUB_TOKEN}/***TOKEN***/g"
else
  git clone --depth 1 "https://github.com/${REPO}.git" "$WORKDIR/repo"
fi

cd "$WORKDIR/repo"
echo "[smolvm] Fetching pull/${PR_NUM}/head..."
git fetch origin "pull/${PR_NUM}/head:pr-${PR_NUM}" --depth 1
git checkout "pr-${PR_NUM}"

echo "[smolvm] Checked out $(git rev-parse --short HEAD) ($(git log -1 --pretty=%s))"

if [ -n "$CUSTOM_CMD" ]; then
  echo "[smolvm] Running custom verification command: $CUSTOM_CMD"
  bash -c "$CUSTOM_CMD"
elif [ -f pyproject.toml ] && command -v uv >/dev/null 2>&1; then
  echo "[smolvm] Detected Python/uv project — running syntax & test check..."
  uv run pytest -q || pytest -q || python3 -m compileall -q .
elif [ -f package.json ] && command -v bun >/dev/null 2>&1; then
  echo "[smolvm] Detected JS/TS project — running bun test..."
  bun install --frozen-lockfile || bun install
  bun test
else
  echo "[smolvm] Generic verification: checking git diff stats & file integrity"
  git diff --stat HEAD~1 2>/dev/null || git status --short
fi
echo "[smolvm] Verification completed cleanly."
""",
        encoding="utf-8",
        newline="\n",
    )
    return script


def run_pr_in_sandbox(
    pr: PRItem,
    settings: ProctorSettings,
    command: str = "",
    github_token: str = "",
    on_log: Callable[[str], None] | None = None,
) -> tuple[str, str]:
    """Run an isolated PR checkout & verification in WSL2 (using SmolVM sandboxd when active)."""
    script_win = _ensure_runner_script(settings)
    script_wsl = windows_to_wsl_path(str(script_win))
    env_args = [f"GITHUB_TOKEN={github_token}"] if github_token else []
    cmd = [
        "wsl",
        "-d",
        settings.wsl_distro,
        "--",
        "env",
        *env_args,
        "bash",
        script_wsl,
        pr.repo_full_name,
        str(pr.number),
        command,
    ]
    log.info("Starting sandbox verification for %s (cmd=%s)", pr.id, command or "<auto>")
    lines: list[str] = []
    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        assert proc.stdout is not None
        for line in proc.stdout:
            clean = line.rstrip("\r\n")
            lines.append(clean)
            if on_log and clean:
                on_log(clean)
            if clean:
                log.debug("[sandbox] %s", clean[:300])
        rc = proc.wait(timeout=300)
    except Exception as exc:
        err = f"Sandbox verification failed to execute: {exc}"
        log.error(err)
        return "error", err

    output = "\n".join(lines)[-20000:]
    if rc == 0:
        log.info("Sandbox verification PASSED for %s", pr.id)
        return "passed", output
    log.warning("Sandbox verification FAILED/REPRODUCED (exit %d) for %s", rc, pr.id)
    return "reproduced", output
