"""GitHub CLI & REST bridge for repo discovery, PR polling, policy checks, and posting reviews/approvals."""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
from typing import Any

from pr_proctor.logging_bus import get_logger
from pr_proctor.models import (
    AutoYieldState,
    PostingMode,
    PRItem,
    ProctorSettings,
    PRStatus,
    RepoConfig,
    utc_now_iso,
)

log = get_logger("github")

PRISM_VERDICT_MARKER = "<!-- autoreviewer:verdict -->"
PRISM_STATE_RE = re.compile(r"<!-- autoreviewer:state (APPROVE|REQUEST_CHANGES|COMMENT)\b")
PROCTOR_MARKER = "<!-- pr-proctor-review -->"


def prism_app_configured() -> bool:
    """Return True if real Prism GitHub App credentials (non-zero App ID + real PEM key) are present."""
    raw_id = os.environ.get("GITHUB_APP_ID", "").strip()
    key_path_str = os.environ.get("PRISM_PRIVATE_KEY_PATH", "").strip()
    if not raw_id.isdigit() or int(raw_id) <= 0 or not key_path_str:
        return False
    p = Path(key_path_str)
    if p.name == "cli-placeholder.pem" or not p.is_file():
        return False
    try:
        head = p.read_text(encoding="utf-8", errors="ignore")[:200]
        return "PRIVATE KEY" in head and "PLACEHOLDER" not in head.upper()
    except OSError:
        return False

KNOWN_BOT_SUFFIXES = ("[bot]", "-bot")
KNOWN_BOT_LOGINS = {
    "dependabot",
    "dependabot[bot]",
    "renovate",
    "renovate[bot]",
    "github-actions",
    "github-actions[bot]",
    "pre-commit-ci",
    "pre-commit-ci[bot]",
    "codecov",
    "codecov[bot]",
}


def _run_gh(args: list[str], timeout: float = 20.0, stdin_text: str | None = None) -> tuple[int, str, str]:
    try:
        res = subprocess.run(
            ["gh", *args],
            input=stdin_text,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
        return res.returncode, res.stdout.strip(), res.stderr.strip()
    except FileNotFoundError:
        return 127, "", "GitHub CLI (`gh`) not found in PATH."
    except subprocess.TimeoutExpired:
        return 124, "", f"gh {' '.join(args[:3])} timed out."
    except Exception as exc:
        return 1, "", str(exc)


def get_gh_token() -> str:
    """Dynamically obtain a GitHub token from env or `gh auth token` (never stored on disk)."""
    env_tok = os.environ.get("GITHUB_TOKEN", "").strip()
    if env_tok:
        return env_tok
    rc, out, _ = _run_gh(["auth", "token"], timeout=8.0)
    return out if rc == 0 else ""


def get_gh_identity() -> tuple[str, list[str]]:
    """Return (authenticated_user_login, org_logins)."""
    rc, out, err = _run_gh(["api", "user", "--jq", ".login"], timeout=10.0)
    if rc != 0 or not out:
        log.warning("Could not resolve gh user identity: %s", err)
        return "", []
    user_login = out.splitlines()[0].strip()

    orgs: list[str] = []
    rc2, out2, _ = _run_gh(["api", "user/orgs", "--jq", ".[].login"], timeout=10.0)
    if rc2 == 0 and out2:
        orgs = [line.strip() for line in out2.splitlines() if line.strip()]
    return user_login, orgs


def default_repo_config(
    full_name: str,
    private: bool,
    default_branch: str = "main",
    owner_type: str = "org",
    is_fork: bool = False,
) -> RepoConfig:
    """Build default repo policy: non-fork public repos auto-watched + bot review ON, auto-approve/merge OFF."""
    owner, name = full_name.split("/", 1)
    is_public = not private
    return RepoConfig(
        full_name=full_name,
        owner=owner,
        owner_type=owner_type,
        name=name,
        private=private,
        is_fork=is_fork,
        default_branch=default_branch,
        watched=is_public and not is_fork,
        auto_review_bots=True,
        auto_review_own=False,
        auto_review_external=True,
        include_drafts=False,
        auto_approve_bots=False,
        auto_approve_all=False,
        auto_merge_bots=False,
    )


def discover_repos() -> list[RepoConfig]:
    """Auto-discover accessible repositories across the authenticated user and all organizations."""
    rc, out, err = _run_gh(
        [
            "api",
            "user/repos?affiliation=owner,collaborator,organization_member&per_page=100&sort=updated",
        ],
        timeout=25.0,
    )
    if rc != 0:
        log.warning("Repo discovery via gh api failed: %s", err)
        return []

    try:
        items = json.loads(out)
    except json.JSONDecodeError as exc:
        log.warning("Invalid JSON from gh api user/repos: %s", exc)
        return []

    repos: list[RepoConfig] = []
    if isinstance(items, list):
        for r in items:
            if not isinstance(r, dict) or r.get("archived"):
                continue
            full = str(r.get("full_name") or "").strip()
            if not full or "/" not in full:
                continue
            owner_obj = r.get("owner") if isinstance(r.get("owner"), dict) else {}
            raw_type = str(owner_obj.get("type") or "").lower()
            owner_type = "org" if raw_type == "organization" else "user"
            repos.append(
                default_repo_config(
                    full_name=full,
                    private=bool(r.get("private", False)),
                    default_branch=str(r.get("default_branch") or "main"),
                    owner_type=owner_type,
                    is_fork=bool(r.get("fork", False)),
                )
            )
    log.info("Discovered %d active GitHub repositories", len(repos))
    return repos


def classify_author(author: str, owner_login: str) -> str:
    low = author.strip().lower()
    if low in KNOWN_BOT_LOGINS or any(low.endswith(sfx) for sfx in KNOWN_BOT_SUFFIXES) or low.startswith("app/"):
        return "bot"
    if owner_login and low == owner_login.strip().lower():
        return "own"
    return "external"


def _rollup_ci_status(checks: Any) -> str:
    """Summarize GitHub statusCheckRollup into success | failure | pending | unknown."""
    if not isinstance(checks, list) or not checks:
        return "unknown"
    saw_pending = False
    saw_success = False
    for c in checks:
        if not isinstance(c, dict):
            continue
        conclusion = str(c.get("conclusion") or c.get("state") or "").upper()
        status = str(c.get("status") or "").upper()
        if conclusion in ("FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"):
            return "failure"
        if status in ("IN_PROGRESS", "QUEUED", "PENDING", "WAITING") or conclusion in ("PENDING", ""):
            if conclusion != "SUCCESS" and conclusion != "NEUTRAL" and conclusion != "SKIPPED":
                saw_pending = True
        elif conclusion in ("SUCCESS", "NEUTRAL", "SKIPPED"):
            saw_success = True
    if saw_pending:
        return "pending"
    return "success" if saw_success else "unknown"


def _extract_github_review_state(reviews: Any, review_decision: str = "") -> dict[str, Any]:
    """Hydrate existing Prism, PR Proctor, or human GitHub reviews so prior history is picked up seamlessly."""
    info: dict[str, Any] = {
        "github_approved": review_decision.upper() == "APPROVED",
        "github_posted": False,
        "github_posted_as": "",
        "imported_verdict": "",
        "imported_body": "",
        "imported_summary": "",
    }
    if not isinstance(reviews, list) or not reviews:
        return info

    latest_prism: dict[str, Any] | None = None
    for rev in reviews:
        if not isinstance(rev, dict):
            continue
        state = str(rev.get("state") or "").upper()
        body = str(rev.get("body") or "")
        author_obj = rev.get("author") if isinstance(rev.get("author"), dict) else {}
        author_login = str(author_obj.get("login") or "")

        if state == "APPROVED":
            info["github_approved"] = True

        is_prism = PRISM_VERDICT_MARKER in body or bool(PRISM_STATE_RE.search(body))
        is_proctor = PROCTOR_MARKER in body
        if is_prism or is_proctor:
            latest_prism = {
                "state": state,
                "body": body,
                "author": author_login,
                "is_prism": is_prism,
            }

    if latest_prism:
        body = latest_prism["body"]
        state = latest_prism["state"]
        m_state = PRISM_STATE_RE.search(body)
        verdict = m_state.group(1) if m_state else ("APPROVE" if state == "APPROVED" else state or "COMMENT")
        info["github_posted"] = True
        info["github_posted_as"] = (
            f"prism ({latest_prism['author']})" if latest_prism["is_prism"] else f"pr-proctor ({latest_prism['author']})"
        )
        info["imported_verdict"] = verdict
        info["imported_body"] = body
        info["imported_summary"] = (
            f"Imported from GitHub ({info['github_posted_as']}): {verdict}"
        )
    elif info["github_approved"]:
        info["github_posted"] = True
        info["github_posted_as"] = "github"

    return info


def _extract_checks_summary(checks: Any) -> list[dict[str, Any]]:
    """Normalize GitHub statusCheckRollup entries (CheckRun or StatusContext) into compact dicts."""
    if not isinstance(checks, list) or not checks:
        return []
    items: list[dict[str, Any]] = []
    for c in checks:
        if not isinstance(c, dict):
            continue
        name = str(c.get("name") or c.get("context") or "check").strip()
        raw_conclusion = str(c.get("conclusion") or c.get("state") or "").upper()
        raw_status = str(c.get("status") or "").upper()
        url = str(c.get("detailsUrl") or c.get("targetUrl") or "")

        if raw_conclusion in ("FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"):
            norm_conclusion = "failure"
            norm_status = "completed"
        elif raw_status in ("IN_PROGRESS", "QUEUED", "PENDING", "WAITING") or (
            raw_conclusion in ("PENDING", "") and raw_conclusion not in ("SUCCESS", "NEUTRAL", "SKIPPED")
        ):
            norm_conclusion = "pending"
            norm_status = "pending"
        elif raw_conclusion in ("SUCCESS", "NEUTRAL", "SKIPPED"):
            norm_conclusion = "success" if raw_conclusion == "SUCCESS" else raw_conclusion.lower()
            norm_status = "completed"
        else:
            norm_conclusion = raw_conclusion.lower() or "unknown"
            norm_status = raw_status.lower() or "unknown"

        items.append(
            {
                "name": name,
                "status": norm_status,
                "conclusion": norm_conclusion,
                "details_url": url,
            }
        )
    # Sort failures first, then pending, then passed
    order = {"failure": 0, "pending": 1, "success": 2, "neutral": 3, "skipped": 4}
    items.sort(key=lambda x: (order.get(x["conclusion"], 5), x["name"].lower()))
    return items[:40]


def _is_bot_actor(login: str, user_type: str = "", explicit_flag: bool = False) -> bool:
    if explicit_flag or user_type.lower() == "bot":
        return True
    low = login.strip().lower()
    return low in KNOWN_BOT_LOGINS or any(low.endswith(sfx) for sfx in KNOWN_BOT_SUFFIXES) or low.startswith("app/")


def _extract_upstream_feedback(
    reviews: Any,
    issue_comments: Any = None,
    inline_comments: Any = None,
    pr_author: str = "",
) -> list[dict[str, Any]]:
    """Combine GitHub PR reviews, issue comments, and inline diff comments into structured feedback."""
    feedback: list[dict[str, Any]] = []
    author_low = pr_author.strip().lower()

    if isinstance(reviews, list):
        for rev in reviews:
            if not isinstance(rev, dict):
                continue
            actor_obj = rev.get("author") if isinstance(rev.get("author"), dict) else {}
            actor = str(actor_obj.get("login") or "unknown")
            state = str(rev.get("state") or "").upper()
            body = str(rev.get("body") or "").strip()
            # Skip empty COMMENTED wrapper events generated alongside inline comments
            if state == "COMMENTED" and not body:
                continue
            if actor.lower() == author_low and state == "COMMENTED" and not body:
                continue
            m_prism = PRISM_STATE_RE.search(body)
            effective_state = m_prism.group(1) if m_prism else state
            feedback.append(
                {
                    "kind": "review",
                    "author": actor,
                    "is_bot": _is_bot_actor(actor, explicit_flag=bool(actor_obj.get("is_bot", False))),
                    "state": effective_state or "COMMENTED",
                    "body": body,
                    "path": "",
                    "line": None,
                    "commit_oid": str((rev.get("commit") or {}).get("oid") or "")
                    if isinstance(rev.get("commit"), dict)
                    else "",
                    "submitted_at": str(rev.get("submittedAt") or ""),
                    "url": "",
                }
            )

    if isinstance(inline_comments, list):
        for ic in inline_comments:
            if not isinstance(ic, dict):
                continue
            user_obj = ic.get("user") if isinstance(ic.get("user"), dict) else {}
            actor = str(user_obj.get("login") or "unknown")
            body = str(ic.get("body") or "").strip()
            if not body:
                continue
            raw_line = ic.get("line") if ic.get("line") is not None else ic.get("original_line")
            line_num = int(raw_line) if isinstance(raw_line, int) else None
            feedback.append(
                {
                    "kind": "inline_comment",
                    "author": actor,
                    "is_bot": _is_bot_actor(actor, user_type=str(user_obj.get("type") or "")),
                    "state": "INLINE",
                    "body": body,
                    "path": str(ic.get("path") or ""),
                    "line": line_num,
                    "commit_oid": str(ic.get("commit_id") or "")[:12],
                    "submitted_at": str(ic.get("created_at") or ic.get("updated_at") or ""),
                    "url": str(ic.get("html_url") or ""),
                }
            )

    if isinstance(issue_comments, list):
        for cm in issue_comments:
            if not isinstance(cm, dict):
                continue
            actor_obj = cm.get("author") if isinstance(cm.get("author"), dict) else {}
            actor = str(actor_obj.get("login") or "unknown")
            body = str(cm.get("body") or "").strip()
            if not body:
                continue
            feedback.append(
                {
                    "kind": "comment",
                    "author": actor,
                    "is_bot": _is_bot_actor(actor, explicit_flag=bool(actor_obj.get("is_bot", False))),
                    "state": "COMMENT",
                    "body": body,
                    "path": "",
                    "line": None,
                    "commit_oid": "",
                    "submitted_at": str(cm.get("createdAt") or ""),
                    "url": str(cm.get("url") or ""),
                }
            )

    feedback.sort(key=lambda item: item.get("submitted_at") or "", reverse=True)
    return feedback[:60]


def fetch_pr_inline_comments(repo_full_name: str, number: int) -> list[dict[str, Any]]:
    """Fetch inline code review comments via GitHub REST API."""
    rc, out, err = _run_gh(
        ["api", f"repos/{repo_full_name}/pulls/{number}/comments?per_page=50"],
        timeout=15.0,
    )
    if rc != 0 or not out:
        if err:
            log.debug("Inline comment fetch skipped for %s#%d: %s", repo_full_name, number, err)
        return []
    try:
        parsed = json.loads(out)
        return parsed if isinstance(parsed, list) else []
    except json.JSONDecodeError:
        return []


def poll_repo_prs(repo_full_name: str, owner_login: str = "") -> list[PRItem]:
    """Fetch currently open PRs for a watched repository using `gh pr list` (including existing reviews)."""
    rc, out, err = _run_gh(
        [
            "pr",
            "list",
            "--repo",
            repo_full_name,
            "--state",
            "open",
            "--limit",
            "30",
            "--json",
            "number,title,state,author,isDraft,headRefOid,baseRefName,headRefName,url,statusCheckRollup,reviews,reviewDecision,comments",
        ],
        timeout=20.0,
    )
    if rc != 0:
        log.warning("Failed to poll PRs for %s: %s", repo_full_name, err)
        return []

    try:
        rows = json.loads(out)
    except json.JSONDecodeError:
        return []

    items: list[PRItem] = []
    if not isinstance(rows, list):
        return items

    for row in rows:
        if not isinstance(row, dict):
            continue
        num = int(row.get("number") or 0)
        if num <= 0:
            continue
        author_obj = row.get("author") if isinstance(row.get("author"), dict) else {}
        author_login = str(author_obj.get("login") or "unknown")
        is_bot = bool(author_obj.get("is_bot", False))
        cat = "bot" if is_bot else classify_author(author_login, owner_login)
        rev_decision = str(row.get("reviewDecision") or "")
        rev_info = _extract_github_review_state(row.get("reviews"), rev_decision)
        checks_raw = row.get("statusCheckRollup")

        status = PRStatus.DISCOVERED
        verdict = rev_info["imported_verdict"]
        if verdict == "APPROVE":
            status = PRStatus.APPROVED
        elif verdict == "REQUEST_CHANGES":
            status = PRStatus.CHANGES_REQUESTED

        items.append(
            PRItem(
                id=f"{repo_full_name}#{num}",
                repo_full_name=repo_full_name,
                number=num,
                title=str(row.get("title") or f"PR #{num}"),
                author=author_login,
                author_category=cat,
                is_external_submission=False,
                pr_state=str(row.get("state") or "OPEN").lower(),
                review_decision=rev_decision,
                is_draft=bool(row.get("isDraft", False)),
                head_sha=str(row.get("headRefOid") or ""),
                base_ref=str(row.get("baseRefName") or "main"),
                head_ref=str(row.get("headRefName") or ""),
                url=str(row.get("url") or f"https://github.com/{repo_full_name}/pull/{num}"),
                ci_status=_rollup_ci_status(checks_raw),
                checks_summary=_extract_checks_summary(checks_raw),
                upstream_reviews=_extract_upstream_feedback(
                    row.get("reviews"),
                    issue_comments=row.get("comments"),
                    pr_author=author_login,
                ),
                status=status,
                verdict=verdict,
                summary=rev_info["imported_summary"],
                report_markdown=rev_info["imported_body"],
                github_posted=rev_info["github_posted"],
                github_posted_as=rev_info["github_posted_as"],
                github_approved=rev_info["github_approved"],
                updated_at=utc_now_iso(),
            )
        )
    return items


def poll_outgoing_prs(
    user_login: str,
    managed_owners: set[str],
    managed_repos: set[str],
    include_closed: bool = True,
    limit: int = 25,
    existing_by_id: dict[str, PRItem] | None = None,
) -> list[PRItem]:
    """Discover and hydrate PRs submitted by `user_login` to external repositories."""
    login = user_login.strip()
    if not login:
        return []

    args = [
        "search",
        "prs",
        "--author",
        login,
        "--limit",
        str(max(1, min(50, limit))),
        "--json",
        "repository,number,title,state,isDraft,url,updatedAt",
    ]
    if not include_closed:
        args.extend(["--state", "open"])

    rc, out, err = _run_gh(args, timeout=20.0)
    if rc != 0 or not out:
        if err:
            log.warning("Failed to search outgoing PRs for @%s: %s", login, err)
        return []

    try:
        search_rows = json.loads(out)
    except json.JSONDecodeError:
        return []
    if not isinstance(search_rows, list):
        return []

    owners_low = {o.lower() for o in managed_owners if o}
    owners_low.add(login.lower())
    repos_low = {r.lower() for r in managed_repos if r}
    existing_map = existing_by_id or {}

    results: list[PRItem] = []
    for srow in search_rows:
        if not isinstance(srow, dict):
            continue
        repo_obj = srow.get("repository") if isinstance(srow.get("repository"), dict) else {}
        full_name = str(repo_obj.get("nameWithOwner") or "").strip()
        num = int(srow.get("number") or 0)
        if not full_name or "/" not in full_name or num <= 0:
            continue
        owner = full_name.split("/", 1)[0].lower()
        # Skip repos owned by user/orgs or explicitly watched as managed repos
        if owner in owners_low or full_name.lower() in repos_low:
            continue

        pr_id = f"{full_name}#{num}"
        prev = existing_map.get(pr_id)
        search_state = str(srow.get("state") or "open").lower()
        if not include_closed and search_state != "open":
            continue

        # Fast-path: if already merged/closed in DB and search confirms still closed, skip heavy re-hydration
        # when we already captured upstream reviews and checks.
        if (
            prev is not None
            and search_state != "open"
            and prev.pr_state in ("merged", "closed")
            and (prev.upstream_reviews or prev.checks_summary)
        ):
            results.append(prev)
            continue

        v_rc, v_out, v_err = _run_gh(
            [
                "pr",
                "view",
                str(num),
                "--repo",
                full_name,
                "--json",
                "number,title,state,author,isDraft,headRefOid,baseRefName,headRefName,url,statusCheckRollup,reviews,reviewDecision,comments",
            ],
            timeout=20.0,
        )
        if v_rc != 0 or not v_out:
            log.debug("Could not hydrate external PR %s: %s", pr_id, v_err)
            continue
        try:
            detail = json.loads(v_out)
        except json.JSONDecodeError:
            continue
        if not isinstance(detail, dict):
            continue

        raw_state = str(detail.get("state") or "OPEN").upper()
        pr_state = "merged" if raw_state == "MERGED" else ("closed" if raw_state == "CLOSED" else "open")
        if not include_closed and pr_state != "open":
            continue

        head_sha = str(detail.get("headRefOid") or "")
        rev_decision = str(detail.get("reviewDecision") or "")
        checks_raw = detail.get("statusCheckRollup")

        # Fetch inline diff comments when open, when SHA changed, or when not yet fetched
        need_inline = (
            pr_state == "open"
            or prev is None
            or prev.head_sha != head_sha
            or not prev.upstream_reviews
        )
        inline_raw = fetch_pr_inline_comments(full_name, num) if need_inline else []
        feedback = _extract_upstream_feedback(
            detail.get("reviews"),
            issue_comments=detail.get("comments"),
            inline_comments=inline_raw,
            pr_author=login,
        )
        if not need_inline and prev is not None and prev.upstream_reviews:
            # Preserve previously cached inline comments on closed/unchanged PRs
            cached_inline = [u for u in prev.upstream_reviews if u.get("kind") == "inline_comment"]
            feedback = (feedback + cached_inline)[:60]
            feedback.sort(key=lambda item: item.get("submitted_at") or "", reverse=True)

        results.append(
            PRItem(
                id=pr_id,
                repo_full_name=full_name,
                number=num,
                title=str(detail.get("title") or srow.get("title") or f"PR #{num}"),
                author=login,
                author_category="own",
                is_external_submission=True,
                pr_state=pr_state,
                review_decision=rev_decision,
                is_draft=bool(detail.get("isDraft", False)),
                head_sha=head_sha,
                base_ref=str(detail.get("baseRefName") or "main"),
                head_ref=str(detail.get("headRefName") or ""),
                url=str(detail.get("url") or srow.get("url") or f"https://github.com/{full_name}/pull/{num}"),
                ci_status=_rollup_ci_status(checks_raw),
                checks_summary=_extract_checks_summary(checks_raw),
                upstream_reviews=feedback,
                status=PRStatus.DISCOVERED,
                github_approved=rev_decision.upper() == "APPROVED",
                updated_at=utc_now_iso(),
            )
        )
    return results


def compute_pr_workflow(
    pr: PRItem,
    repo: RepoConfig | None,
    settings: ProctorSettings,
    auto_yield: AutoYieldState | None = None,
    active_pr_id: str | None = None,
) -> tuple[str, str, str]:
    """Compute deterministic (workflow_stage, stage_reason, next_action) for any managed or external PR."""
    if pr.pr_state == "merged":
        return (
            "merged",
            f"Merged into {pr.base_ref} on GitHub.",
            "Complete — pull request has landed upstream.",
        )

    if pr.pr_state == "closed":
        last_note = next((u for u in pr.upstream_reviews if u.get("author")), None)
        by_txt = f" (latest note by @{last_note['author']})" if last_note else ""
        return (
            "closed",
            f"Closed without merge on GitHub{by_txt}.",
            "Open Upstream Feedback & Checks tab to see close reason or maintainer requirements.",
        )

    if pr.status == PRStatus.SKIPPED:
        return (
            "skipped",
            "Skipped manually by operator — excluded from automatic Prism dispatch.",
            "Click Play to run an on-demand Prism review or Queue to return to backlog.",
        )

    if pr.status == PRStatus.REVIEWING or (active_pr_id and pr.id == active_pr_id):
        nxt = (
            "Streaming live output; external PRs stay Dashboard Only and never post to GitHub."
            if pr.is_external_submission
            else "Streaming live output; verdict will apply repo posting policy once complete."
        )
        return (
            "reviewing",
            f"Running local Prism Finder ({settings.finder_model}) + Verifier ({settings.checker_model}) lenses now.",
            nxt,
        )

    if pr.status == PRStatus.SMOLVM_VERIFYING:
        return (
            "sandbox_verifying",
            "Executing isolated test and reproduction check inside WSL2 SmolVM sandbox.",
            "Wait for sandbox run to complete and inspect SmolVM Verification tab.",
        )

    if pr.status == PRStatus.QUEUED:
        if active_pr_id and active_pr_id != pr.id:
            return (
                "queued",
                f"Queued in local backlog — waiting for active Prism review on {active_pr_id} to finish.",
                "Will dispatch automatically in FIFO order once the active job finishes.",
            )
        if not settings.enabled:
            return (
                "queued",
                "Queued in local backlog — held because Master Switch is OFF (Backlog-Only safe mode).",
                "Flip PROCTOR ON in the top header to drain queue, or click Play to force immediate review.",
            )
        if auto_yield is not None:
            if auto_yield.state == "yielding_busy":
                return (
                    "queued",
                    f"Queued — Smart Auto-Yield is pausing dispatch for interactive Spark traffic ({auto_yield.external_connections} active conn).",
                    f"Will dispatch automatically after {settings.idle_cooldown_s}s of cluster idle, or click Play to force now.",
                )
            if auto_yield.state == "cooling_down":
                return (
                    "queued",
                    f"Queued — Smart Auto-Yield idle cooldown ({auto_yield.cooldown_remaining_s}s remaining before dispatch).",
                    "Will launch automatically when the idle cooldown timer reaches 0s.",
                )
            if auto_yield.state == "offline":
                return (
                    "queued",
                    "Queued — held safely because the primary LLM cluster endpoint is offline.",
                    "Bring your Spark / LLM endpoint online in Models & Sparks.",
                )
        return (
            "queued",
            "Queued and ready — waiting for next supervisor dispatch tick.",
            "Prism Finder + Verifier will launch momentarily.",
        )

    if pr.status == PRStatus.ERROR:
        return (
            "error",
            pr.summary or "Local Prism review exited with an execution error.",
            "Inspect Raw Prism Logs tab for details, then click Play to retry.",
        )

    # External outgoing PRs submitted to other maintainers' repositories
    if pr.is_external_submission:
        inline_cnt = sum(1 for u in pr.upstream_reviews if u.get("kind") == "inline_comment")
        failed_checks = [str(c.get("name")) for c in pr.checks_summary if c.get("conclusion") == "failure"]
        pending_checks = [str(c.get("name")) for c in pr.checks_summary if c.get("status") == "pending"]
        up_changes = pr.review_decision.upper() == "CHANGES_REQUESTED" or any(
            u.get("state") in ("CHANGES_REQUESTED", "REQUEST_CHANGES")
            for u in pr.upstream_reviews
            if u.get("kind") == "review"
        )
        up_approved = pr.review_decision.upper() == "APPROVED" or pr.github_approved
        local_note = (
            f" Local self-review: {pr.verdict} ({pr.blocking_count} blocking, {pr.advisory_count} adv)."
            if pr.verdict
            else ""
        )

        if up_changes or pr.ci_status == "failure" or pr.status == PRStatus.CHANGES_REQUESTED:
            parts: list[str] = []
            if up_changes:
                parts.append("upstream reviewer requested changes")
            if failed_checks:
                shown = ", ".join(failed_checks[:3])
                more = f" +{len(failed_checks) - 3} more" if len(failed_checks) > 3 else ""
                parts.append(f"failing check(s): {shown}{more}")
            elif pr.ci_status == "failure":
                parts.append("upstream CI failed")
            if not parts and pr.status == PRStatus.CHANGES_REQUESTED:
                parts.append(f"local Prism self-review flagged {pr.blocking_count} blocking issue(s)")
            inline_txt = f" · {inline_cnt} inline comment(s)" if inline_cnt else ""
            reason = f"Needs attention ({'; '.join(parts)}{inline_txt}).{local_note}"
            return (
                "changes_needed",
                reason,
                "Inspect Upstream Feedback & Checks tab, push fixes to your branch, or click Play for local self-review.",
            )

        if pr.is_draft:
            return (
                "discovered",
                f"Open as Draft PR on external repo (locked to Dashboard Only).{local_note}",
                "Click Play to run a local Prism self-review before marking Ready for Review upstream.",
            )

        if up_approved and pr.ci_status in ("success", "unknown"):
            return (
                "ready_to_land",
                f"Approved upstream and CI is {pr.ci_status} — awaiting upstream maintainer merge.{local_note}",
                "No action needed; external repo is locked to Dashboard Only.",
            )

        if pr.ci_status == "pending" or pending_checks:
            p_cnt = len(pending_checks) or 1
            return (
                "awaiting_upstream",
                f"Upstream CI checks running ({p_cnt} pending) on external repo.{local_note}",
                "Wait for upstream checks & maintainer review, or click Play for local Prism self-review.",
            )

        inline_txt = f"{inline_cnt} inline comment(s); " if inline_cnt else ""
        return (
            "awaiting_upstream",
            f"Submitted upstream ({inline_txt}CI {pr.ci_status}) — awaiting maintainer review.{local_note}",
            "Click Play anytime to run a local Prism self-review (Dashboard Only — never posts upstream).",
        )

    # Managed repository PRs (personal / organization repos)
    if pr.status == PRStatus.CHANGES_REQUESTED:
        return (
            "changes_needed",
            f"Prism requested changes ({pr.blocking_count} blocking, {pr.advisory_count} advisory) · CI {pr.ci_status}.",
            "Review Prism Report / SmolVM output; pushing a new commit automatically re-queues review.",
        )

    if pr.status == PRStatus.PARTIAL:
        return (
            "changes_needed",
            f"Prism completed a partial review ({pr.blocking_count} blocking, {pr.advisory_count} advisory).",
            "Inspect Prism Report or click Play to re-run a full review.",
        )

    if pr.status == PRStatus.APPROVED:
        if pr.ci_status == "failure":
            return (
                "changes_needed",
                "Prism verdict is APPROVE, but GitHub CI checks failed (auto-approve/merge blocked by policy).",
                "Inspect failing check runs in Upstream Feedback & Checks before approving.",
            )
        if pr.ci_status == "pending":
            return (
                "awaiting_upstream",
                "Prism verdict is APPROVE — waiting for pending GitHub CI checks to complete.",
                "Approve or Squash Merge once CI turns green.",
            )
        if pr.github_approved:
            return (
                "ready_to_land",
                f"Approved on GitHub ({pr.github_posted_as or 'verified'}) and CI is {pr.ci_status}.",
                "Ready to Squash Merge on GitHub.",
            )
        return (
            "ready_to_land",
            f"Local Prism verdict is APPROVE (0 blocking) and CI is {pr.ci_status}, pending GitHub approval.",
            "Click Approve to submit approval on GitHub, or enable auto-approve in Repos & Rules.",
        )

    # Default: DISCOVERED on a managed repo — explain exact policy gate holding it
    if repo is None or not repo.watched:
        return (
            "discovered",
            f"Held at Policy Gate — repository {pr.repo_full_name} is not marked Watched.",
            "Enable Watch in Repos & Rules, or click Play for an on-demand review.",
        )
    if pr.is_draft and not repo.include_drafts:
        return (
            "discovered",
            f"Held at Policy Gate — PR is a Draft and 'Include Drafts' is OFF for {pr.repo_full_name}.",
            "Mark PR Ready for Review on GitHub, enable Include Drafts, or click Play.",
        )
    if pr.author_category == "own" and not repo.auto_review_own:
        return (
            "discovered",
            f"Held at Policy Gate — authored by @{pr.author} (own PR) and 'Auto-Review Own PRs' is OFF.",
            "Click Play for an on-demand self-review, or enable Auto-Review Own PRs in Repos & Rules.",
        )
    if pr.author_category == "bot" and not repo.auto_review_bots:
        return (
            "discovered",
            f"Held at Policy Gate — bot author @{pr.author} and 'Auto-Review Bots' is OFF.",
            "Click Play to review manually, or enable Auto-Review Bots in Repos & Rules.",
        )
    if pr.author_category == "external" and not repo.auto_review_external:
        return (
            "discovered",
            f"Held at Policy Gate — external author @{pr.author} and 'Auto-Review External' is OFF.",
            "Click Play to review manually, or enable Auto-Review External in Repos & Rules.",
        )
    return (
        "discovered",
        "Discovered on GitHub — awaiting policy evaluation on next poll cycle.",
        "Click Queue or Play to run Prism review immediately.",
    )


def should_auto_review(pr: PRItem, repo: RepoConfig) -> bool:
    """Evaluate per-repo auto-review policy for a discovered PR."""
    if not repo.watched:
        return False
    if pr.is_draft and not repo.include_drafts:
        return False
    if pr.author_category == "bot":
        return repo.auto_review_bots
    if pr.author_category == "own":
        return repo.auto_review_own
    return repo.auto_review_external


def should_auto_approve(pr: PRItem, repo: RepoConfig) -> bool:
    """Evaluate per-repo auto-approve policy (requires clean Prism APPROVE verdict & non-failing CI)."""
    if pr.verdict != "APPROVE" or pr.blocking_count > 0:
        return False
    if pr.ci_status == "failure":
        return False
    if repo.auto_approve_all:
        return True
    if pr.author_category == "bot" and repo.auto_approve_bots:
        return True
    return False


def should_auto_merge(pr: PRItem, repo: RepoConfig) -> bool:
    """Evaluate per-repo auto-merge policy (currently restricted to verified green bot PRs)."""
    if not repo.auto_merge_bots or pr.author_category != "bot":
        return False
    return pr.verdict == "APPROVE" and pr.blocking_count == 0 and pr.ci_status == "success"


def resolve_posting_mode(global_mode: PostingMode, repo: RepoConfig | None) -> PostingMode:
    if repo and repo.posting_mode_override:
        try:
            return PostingMode(repo.posting_mode_override)
        except ValueError:
            pass
    return global_mode


def post_pr_review(
    repo_full_name: str,
    number: int,
    verdict: str,
    body: str,
    mode: PostingMode,
    allow_approve: bool = True,
) -> tuple[bool, str]:
    """Post a Prism review comment/verdict to GitHub honoring the configured posting identity."""
    if mode == PostingMode.DASHBOARD_ONLY:
        return False, "Posting mode is set to Dashboard Only — review kept local."

    if mode == PostingMode.PRISM_APP:
        if not prism_app_configured():
            return (
                False,
                "Prism GitHub App credentials (GITHUB_APP_ID + PRISM_PRIVATE_KEY_PATH) are not configured yet — switch Posting Identity to 'User via gh CLI' in Settings or Repos & Rules to approve on GitHub now.",
            )
        return (
            False,
            "Prism GitHub App webhook server posts reviews directly via its own App installation token; use 'User via gh CLI' for local CLI-triggered approvals.",
        )

    header = f"<!-- pr-proctor-review -->\n### PR Proctor (Prism) Review — `{verdict}`\n\n"
    full_body = header + (body.strip() or f"Verdict: {verdict}")
    # GitHub review body limit safety
    if len(full_body) > 60000:
        full_body = full_body[:59900] + "\n\n_(truncated)_"

    flag = "--comment"
    if verdict == "APPROVE" and allow_approve:
        flag = "--approve"
    elif verdict == "REQUEST_CHANGES":
        flag = "--request-changes"

    rc, out, err = _run_gh(
        ["pr", "review", str(number), "--repo", repo_full_name, flag, "--body-file", "-"],
        timeout=20.0,
        stdin_text=full_body,
    )
    if rc != 0:
        # GitHub rejects --approve / --request-changes on your own PR; fall back to --comment cleanly
        if "Can not approve your own pull request" in err or "Can not request changes on your own pull request" in err:
            rc2, _, err2 = _run_gh(
                ["pr", "review", str(number), "--repo", repo_full_name, "--comment", "--body-file", "-"],
                timeout=20.0,
                stdin_text=full_body,
            )
            if rc2 == 0:
                log.info("Posted review as comment on own PR %s#%d", repo_full_name, number)
                return True, "Posted as comment (GitHub disallows approving/blocking own PR)"
            return False, err2 or err
        log.warning("Failed to post review on %s#%d: %s", repo_full_name, number, err)
        return False, err or out or "gh pr review failed"

    log.info("Posted %s review on %s#%d via gh", flag, repo_full_name, number)
    return True, f"Posted via gh ({flag})"


def approve_pr_on_github(
    repo_full_name: str,
    number: int,
    body: str,
    mode: PostingMode,
) -> tuple[bool, str]:
    """Explicitly approve a PR on GitHub."""
    return post_pr_review(repo_full_name, number, "APPROVE", body, mode)


def merge_pr_on_github(repo_full_name: str, number: int, method: str = "squash") -> tuple[bool, str]:
    """Merge an approved PR via `gh pr merge`."""
    flag = "--squash" if method == "squash" else ("--rebase" if method == "rebase" else "--merge")
    rc, out, err = _run_gh(
        ["pr", "merge", str(number), "--repo", repo_full_name, flag, "--auto"],
        timeout=20.0,
    )
    if rc != 0:
        # Retry direct merge if auto-merge isn't enabled on repo
        rc2, out2, err2 = _run_gh(
            ["pr", "merge", str(number), "--repo", repo_full_name, flag],
            timeout=20.0,
        )
        if rc2 != 0:
            return False, err2 or err or out2 or out or "gh pr merge failed"
    log.info("Merged %s#%d (%s)", repo_full_name, number, method)
    return True, f"Merged {repo_full_name}#{number} ({method})"
