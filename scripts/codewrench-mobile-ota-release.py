#!/usr/bin/env python3
"""Publish the Mobile EAS OTA update for a server release commit, once per active native runtime.

The Mobile OTA counterpart to codewrench-windows-release.py and codewrench-mac-release.py:

    python3 scripts/codewrench-mobile-ota-release.py <release-commit> [--dry-run]

Runs locally on the server from <repo>/apps/mobile (zero GitHub-hosted runner minutes) using
either EXPO_TOKEN or the server's signed-in ~/.expo/state.json session. For each platform
(ios, android):

  1. Computes the local native fingerprint via `eas fingerprint:generate --platform <p> --environment <channel>`.
  2. Checks the newest update for that platform and runtime. Only publishes over an ancestor
     of the requested commit, so a delayed server release cannot undo a mobile fix.
  3. Verifies `<p>` has a live shipped binary matching that fingerprint — either the active
     `<channel>` update stream for `<p>` already uses `runtimeVersion == fingerprint` (covering
     local Xcode / `eas build --local` installs) or a finished EAS production build exists with
     that fingerprint hash. Platforms without a matching native binary are skipped safely instead
     of publishing an incompatible JS bundle.
  4. Publishes `eas update` for each eligible platform not yet on `<release-commit>` and verifies
     the new update group appears on `<channel>` with the expected `runtimeVersion`.

When Expo CLI is not signed in, or when no platform currently has a matching native runtime
(for example, after a native dependency change before the next Xcode / TestFlight build), prints a
`skipped: ...` line and exits 3 so codewrench-apps-release.sh reports Mobile OTA as skipped rather
than failing Desktop releases.
"""
from __future__ import annotations

import argparse
import fcntl
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from typing import Any

COMMIT_RE = re.compile(r"^[0-9a-f]{7,40}$")
FULL_COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
DEFAULT_PLATFORMS = ("ios", "android")


class SkipRelease(Exception):
    """Raised when Mobile OTA cannot run legitimately (missing auth or native runtime drift)."""


def require(condition: Any, message: str) -> None:
    if not condition:
        raise RuntimeError(message)


def build_env(base_env: dict[str, str] | None = None) -> dict[str, str]:
    env = dict(os.environ if base_env is None else base_env)
    home = env.get("HOME") or str(Path.home())
    extra_paths = [
        str(Path(home) / ".local" / "node24" / "bin"),
        str(Path(home) / ".local" / "node" / "bin"),
        str(Path(home) / ".local" / "bin"),
    ]
    existing = env.get("PATH", "")
    env["PATH"] = ":".join([*extra_paths, *([existing] if existing else [])])
    env.setdefault("CI", "1")
    return env


def parse_eas_json(raw: str) -> Any:
    """Parse JSON emitted by eas-cli, discarding any leading environment notice lines."""
    text = (raw or "").strip()
    require(text, "Empty JSON output from eas-cli")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        lines = text.splitlines()
        for idx, line in enumerate(lines):
            stripped = line.lstrip()
            if stripped.startswith("{") or stripped.startswith("["):
                candidate = "\n".join(lines[idx:])
                try:
                    return json.loads(candidate)
                except json.JSONDecodeError:
                    continue
        raise RuntimeError(f"Could not parse JSON from eas-cli output: {text[:240]}")


def split_platforms(raw_platforms: Any) -> set[str]:
    if isinstance(raw_platforms, list):
        return {str(item).strip().lower() for item in raw_platforms if str(item).strip()}
    if isinstance(raw_platforms, str):
        return {part.strip().lower() for part in raw_platforms.split(",") if part.strip()}
    return set()


def format_update_message(subject: str, full_commit: str) -> str:
    clean_subject = " ".join((subject or "CodeWrench mobile update").split())
    trimmed = clean_subject[:110].rstrip()
    return f"{trimmed} ({full_commit[:12]})"


def latest_update(
    updates: list[dict[str, Any]], platform: str, runtime: str
) -> dict[str, Any] | None:
    # EAS returns groups newest first. Older matching entries are only history.
    return next((
        u for u in updates
        if platform in split_platforms(u.get("platforms")) and u.get("runtimeVersion") == runtime
    ), None)


@dataclass(frozen=True)
class PlatformPlan:
    platform: str
    status: str
    runtime: str
    reason: str
    group: str | None = None


def evaluate_platform(
    runner: EasRunner,
    *,
    platform: str,
    local_hash: str,
    channel_updates: list[dict[str, Any]],
    matching_finished_builds: list[dict[str, Any]],
    full_commit: str,
    allow_new_runtime: bool = False,
) -> PlatformPlan:
    require(FULL_COMMIT_RE.match(local_hash), f"Invalid {platform} fingerprint hash: {local_hash!r}")
    platform_updates = [
        update
        for update in channel_updates
        if platform in split_platforms(update.get("platforms"))
    ]
    existing = latest_update(channel_updates, platform, local_hash)
    if existing is not None:
        live = runner.published_commit(existing, platform)
        group = str(existing["group"])
        if live == full_commit:
            return PlatformPlan(
                platform=platform,
                status="current",
                runtime=local_hash,
                group=group,
                reason=f"group {group} (runtime {local_hash[:12]})",
            )
        base = runner.git("merge-base", live, full_commit)
        if base == full_commit:
            return PlatformPlan(
                platform=platform,
                status="skipped_newer",
                runtime=local_hash,
                group=group,
                reason=f"{platform} already has newer commit {live[:12]} in group {group}",
            )
        require(base == live, f"Refusing to replace divergent {platform} update {live[:12]}")

    latest_runtime = (
        str(platform_updates[0].get("runtimeVersion") or "")
        if platform_updates
        else ""
    )
    has_live_runtime = (
        allow_new_runtime
        or latest_runtime == local_hash
        or len(matching_finished_builds) > 0
    )
    if not has_live_runtime:
        if latest_runtime and latest_runtime != local_hash:
            return PlatformPlan(
                platform=platform,
                status="skipped_drift",
                runtime=local_hash,
                reason=(
                    f"{platform} native fingerprint changed to {local_hash[:12]} "
                    f"(live {latest_runtime[:12]}); native rebuild required"
                ),
            )
        return PlatformPlan(
            platform=platform,
            status="skipped_unshipped",
            runtime=local_hash,
            reason=f"no production {platform} build for runtime {local_hash[:12]}",
        )

    return PlatformPlan(
        platform=platform,
        status="publish",
        runtime=local_hash,
        reason=f"runtime {local_hash[:12]}",
    )


def summarize_plans(plans: list[PlatformPlan]) -> tuple[int, str]:
    """Return (exit_code, summary_line) once all 'publish' plans have either completed or been left as dry-run."""
    active = [p for p in plans if p.status in ("current", "published", "publish")]
    if not active:
        reasons = [p.reason for p in plans] or ["no eligible mobile platform"]
        return 3, f"skipped: {'; '.join(reasons)}."

    parts = [f"{p.platform}: {p.status} ({p.reason})" for p in plans]
    return 0, "; ".join(parts)


class EasRunner:
    def __init__(self, repo_root: Path, env: dict[str, str] | None = None) -> None:
        self.repo_root = repo_root
        self.mobile_dir = repo_root / "apps" / "mobile"
        self.env = build_env(env)
        custom = self.env.get("CW_EAS_BIN", "").strip()
        self.eas_prefix = [custom] if custom else ["npx", "--yes", "eas-cli@latest"]

    def git(self, *args: str) -> str:
        proc = subprocess.run(
            ["git", "-C", str(self.repo_root), *args],
            env=self.env,
            text=True,
            capture_output=True,
            check=False,
        )
        require(proc.returncode == 0, f"git {' '.join(args)} failed: {proc.stderr.strip()}")
        return proc.stdout.strip()

    def eas(self, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
        proc = subprocess.run(
            [*self.eas_prefix, *args],
            cwd=str(self.mobile_dir),
            env=self.env,
            text=True,
            capture_output=True,
            check=False,
        )
        if check and proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip()
            raise RuntimeError(f"eas {' '.join(args)} failed (exit {proc.returncode}): {detail[:400]}")
        return proc

    def has_credentials_hint(self) -> bool:
        if self.env.get("EXPO_TOKEN", "").strip():
            return True
        home = Path(self.env.get("HOME") or str(Path.home()))
        return (home / ".expo" / "state.json").is_file()

    def ensure_authenticated(self) -> str:
        if not self.has_credentials_hint():
            raise SkipRelease("Expo CLI is not signed in (missing EXPO_TOKEN and ~/.expo/state.json)")
        proc = self.eas("whoami", "--non-interactive", check=False)
        if proc.returncode != 0:
            combined = f"{proc.stdout}\n{proc.stderr}".lower()
            if "not logged in" in combined or "log in" in combined or "unauthorized" in combined:
                raise SkipRelease("Expo CLI session is not signed in")
            raise RuntimeError(f"eas whoami failed (exit {proc.returncode}): {(proc.stderr or proc.stdout).strip()[:300]}")
        lines = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
        return lines[-1] if lines else "expo"

    def list_channel_updates(self, channel: str, limit: int = 25) -> list[dict[str, Any]]:
        proc = self.eas("update:list", "--branch", channel, "--limit", str(limit), "--non-interactive", "--json")
        payload = parse_eas_json(proc.stdout)
        require(isinstance(payload, dict), "Expected JSON object from eas update:list")
        page = payload.get("currentPage") or []
        require(isinstance(page, list), "Expected currentPage list from eas update:list")
        return page

    def published_commit(self, update: dict[str, Any], platform: str) -> str:
        # update:list decorates the message and omits gitCommitHash. Use Expo's
        # actual source revision, even for republished updates with a new title.
        group = str(update.get("group") or "")
        require(bool(group), "Missing Expo update group")
        rows = parse_eas_json(self.eas("update:view", group, "--json").stdout)
        require(isinstance(rows, list), "Expected a list from eas update:view")
        commit = next((
            row.get("gitCommitHash") for row in rows
            if row.get("group") == group and row.get("platform") == platform
            and row.get("runtimeVersion") == update.get("runtimeVersion")
        ), None)
        require(isinstance(commit, str) and FULL_COMMIT_RE.fullmatch(commit) is not None,
                f"Cannot verify source commit for {platform} group {group}")
        return commit

    def generate_fingerprint(self, platform: str, environment: str) -> str:
        proc = self.eas(
            "fingerprint:generate",
            "--platform",
            platform,
            "--environment",
            environment,
            "--json",
            "--non-interactive",
        )
        payload = parse_eas_json(proc.stdout)
        require(isinstance(payload, dict), f"Expected JSON object from eas fingerprint:generate ({platform})")
        digest = str(payload.get("hash") or "").strip().lower()
        require(FULL_COMMIT_RE.match(digest), f"Invalid {platform} fingerprint hash from eas-cli: {digest!r}")
        return digest

    def list_matching_builds(self, platform: str, profile: str, fingerprint_hash: str) -> list[dict[str, Any]]:
        proc = self.eas(
            "build:list",
            "--platform",
            platform,
            "--build-profile",
            profile,
            "--status",
            "finished",
            "--fingerprint-hash",
            fingerprint_hash,
            "--limit",
            "1",
            "--json",
            "--non-interactive",
        )
        payload = parse_eas_json(proc.stdout)
        require(isinstance(payload, list), f"Expected JSON list from eas build:list ({platform})")
        return payload

    def publish_update(self, *, channel: str, platform: str, message: str) -> None:
        self.eas(
            "update",
            "--channel",
            channel,
            "--environment",
            channel,
            "--platform",
            platform,
            "--message",
            message,
            "--non-interactive",
        )


def run_release(
    runner: EasRunner,
    requested_commit: str,
    *,
    channel: str = "production",
    platforms: tuple[str, ...] = DEFAULT_PLATFORMS,
    dry_run: bool = False,
    allow_new_runtime: bool = False,
) -> tuple[int, str]:
    commit_arg = requested_commit.strip().lower()
    require(COMMIT_RE.match(commit_arg), f"Expected a 7..40-char git commit SHA, got {requested_commit!r}")
    require(runner.mobile_dir.is_dir(), f"Missing apps/mobile directory at {runner.mobile_dir}")

    full_commit = runner.git("rev-parse", "--verify", f"{commit_arg}^{{commit}}").lower()
    head_commit = runner.git("rev-parse", "HEAD").lower()
    require(
        head_commit == full_commit,
        f"Checkout HEAD ({head_commit[:12]}) does not match requested release commit ({full_commit[:12]})",
    )
    subject = runner.git("log", "-1", "--format=%s", full_commit)

    account = runner.ensure_authenticated()
    print(f"Expo account: {account}; release commit: {full_commit[:12]}; channel: {channel}", flush=True)

    channel_updates = runner.list_channel_updates(channel, limit=25)
    plans: list[PlatformPlan] = []
    for platform in platforms:
        local_hash = runner.generate_fingerprint(platform, channel)
        platform_updates = [
            u for u in channel_updates if platform in split_platforms(u.get("platforms"))
        ]
        latest_runtime = str(platform_updates[0].get("runtimeVersion") or "") if platform_updates else ""
        matching_builds: list[dict[str, Any]] = []
        if latest_runtime != local_hash and not allow_new_runtime:
            matching_builds = runner.list_matching_builds(platform, channel, local_hash)
        plan = evaluate_platform(
            runner,
            platform=platform,
            local_hash=local_hash,
            channel_updates=channel_updates,
            matching_finished_builds=matching_builds,
            full_commit=full_commit,
            allow_new_runtime=allow_new_runtime,
        )
        print(f"{platform}: {plan.status} — {plan.reason}", flush=True)
        plans.append(plan)

    to_publish = [p for p in plans if p.status == "publish"]
    if dry_run or not to_publish:
        return summarize_plans(plans)

    message = format_update_message(subject, full_commit)
    completed: list[PlatformPlan] = []
    published_any = False
    for plan in plans:
        if plan.status != "publish":
            completed.append(plan)
            continue
        print(f"Publishing {plan.platform} OTA on {channel}: {message!r}", flush=True)
        runner.publish_update(channel=channel, platform=plan.platform, message=message)
        published_any = True
        completed.append(plan)

    if published_any:
        refreshed = runner.list_channel_updates(channel, limit=10)
        verified_plans: list[PlatformPlan] = []
        for plan in completed:
            if plan.status != "publish":
                verified_plans.append(plan)
                continue
            verified = latest_update(refreshed, plan.platform, plan.runtime)
            require(
                verified is not None and runner.published_commit(verified, plan.platform) == full_commit,
                f"Published {plan.platform} OTA for {full_commit[:12]}, but it is not the latest on {channel}",
            )
            group = str(verified.get("group") or verified.get("id") or "unknown")
            verified_plans.append(
                PlatformPlan(
                    platform=plan.platform,
                    status="published",
                    runtime=plan.runtime,
                    group=group,
                    reason=f"group {group} (runtime {plan.runtime[:12]})",
                )
            )
        completed = verified_plans

    return summarize_plans(completed)


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("commit", help="Release git commit SHA (7..40 hex chars)")
    parser.add_argument("--channel", default="production", help="EAS Update channel/branch (default: production)")
    parser.add_argument(
        "--platforms",
        default=",".join(DEFAULT_PLATFORMS),
        help="Comma-separated platforms to evaluate (default: ios,android)",
    )
    parser.add_argument("--dry-run", action="store_true", help="Inspect fingerprints and channel state without publishing")
    parser.add_argument(
        "--allow-new-runtime",
        action="store_true",
        help="Allow publishing the first seed OTA onto a newly locally-built native runtimeVersion",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    platforms = tuple(p.strip().lower() for p in args.platforms.split(",") if p.strip())
    require(platforms and all(p in ("ios", "android") for p in platforms), f"Invalid --platforms: {args.platforms!r}")
    repo_root = Path(__file__).resolve().parent.parent
    runner = EasRunner(repo_root)
    try:
        # Server releases and manual hotfixes run in separate worktrees. Hold
        # one lock from the channel read through publication and verification.
        common = Path(runner.git("rev-parse", "--path-format=absolute", "--git-common-dir"))
        with (common / "codewrench-mobile-ota.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            rc, summary = run_release(
                runner,
                args.commit,
                channel=args.channel,
                platforms=platforms,
                dry_run=args.dry_run,
                allow_new_runtime=args.allow_new_runtime,
            )
        print(summary, flush=True)
        return rc
    except SkipRelease as exc:
        print(f"skipped: {exc}.", flush=True)
        return 3
    except Exception as exc:  # noqa: BLE001
        print(f"error: {exc}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
