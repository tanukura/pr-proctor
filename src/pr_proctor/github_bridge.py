"""GitHub CLI & REST bridge for repo discovery, PR polling, policy checks, and posting reviews/approvals."""

from __future__ import annotations

import json
import os
import subprocess
from typing import Any

from pr_proctor.logging_bus import get_logger
from pr_proctor.models import PostingMode, PRItem, PRStatus, RepoConfig, utc_now_iso

log = get_logger("github")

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


def poll_repo_prs(repo_full_name: str, owner_login: str = "") -> list[PRItem]:
    """Fetch currently open PRs for a watched repository using `gh pr list`."""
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
            "number,title,author,isDraft,headRefOid,baseRefName,headRefName,url,statusCheckRollup",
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
        items.append(
            PRItem(
                id=f"{repo_full_name}#{num}",
                repo_full_name=repo_full_name,
                number=num,
                title=str(row.get("title") or f"PR #{num}"),
                author=author_login,
                author_category=cat,
                is_draft=bool(row.get("isDraft", False)),
                head_sha=str(row.get("headRefOid") or ""),
                base_ref=str(row.get("baseRefName") or "main"),
                head_ref=str(row.get("headRefName") or ""),
                url=str(row.get("url") or f"https://github.com/{repo_full_name}/pull/{num}"),
                ci_status=_rollup_ci_status(row.get("statusCheckRollup")),
                status=PRStatus.DISCOVERED,
                updated_at=utc_now_iso(),
            )
        )
    return items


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
        return (
            False,
            "Dedicated Prism GitHub App credentials are not configured yet — switch to User (`gh`) or Dashboard Only.",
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
