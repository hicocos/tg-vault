#!/usr/bin/env python3
"""Resolve one source revision and bind build outputs to a release plan.

This tool never writes to GitHub or to a registry. Release inputs enter through
environment variables, never through interpolation into shell source.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import urllib.error
import urllib.request

REPOSITORY = "hicocos/tg-vault"
VERSION = re.compile(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\Z")
SHA = re.compile(r"[0-9a-f]{40}\Z")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}\Z")
PLATFORMS = ["linux/amd64", "linux/arm64"]


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], text=True).strip()


def source_json(revision: str, path: str) -> dict:
    return json.loads(git("show", f"{revision}:{path}"))


def package_version(revision: str) -> str:
    versions = []
    for component in ("backend", "frontend"):
        package = source_json(revision, f"{component}/package.json")
        lock = source_json(revision, f"{component}/package-lock.json")
        versions.extend((package.get("version"), lock.get("version"),
                         lock.get("packages", {}).get("", {}).get("version")))
    require(all(isinstance(x, str) and VERSION.fullmatch(x) for x in versions),
            "Both package files and both lockfile root versions must be stable X.Y.Z versions")
    require(len(set(versions)) == 1, "Frontend/backend/package-lock versions disagree")
    return versions[0]


def published_release(tag: str) -> bool:
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    require(bool(token), "A read-only GitHub token is required for release preflight")
    request = urllib.request.Request(
        f"https://api.github.com/repos/{REPOSITORY}/releases/tags/{tag}",
        headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                 "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tg-vault-release-plan"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            release = json.load(response)
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return False
        raise
    require(release.get("tag_name") == tag, "Release lookup returned a different tag")
    return release.get("draft") is False


def prepare() -> dict:
    event = os.environ["GITHUB_EVENT_NAME"]
    ref = os.environ["GITHUB_REF"]
    sha = os.environ["GITHUB_SHA"]
    repository = os.environ["GITHUB_REPOSITORY"]
    operation = os.environ.get("RELEASE_OPERATION", "validate") or "validate"
    requested_tag = os.environ.get("RELEASE_TAG", "")
    require(bool(SHA.fullmatch(sha)), "Expected a full Git commit SHA")
    require(event in {"push", "pull_request", "workflow_dispatch"}, "Unsupported trigger")
    publish = event == "push" and ref.startswith("refs/tags/")
    tag = ref.removeprefix("refs/tags/") if publish else ""
    if event == "workflow_dispatch":
        require(operation in {"validate", "release"}, "Unknown operation")
        if operation == "release":
            require(ref == "refs/heads/main", "Manual releases must run the main workflow")
            publish, tag = True, requested_tag
        else:
            require(not requested_tag, "release_tag is only accepted for operation=release")
    if publish:
        require(repository == REPOSITORY, "Publishing is restricted to the upstream repository")
        require(tag.startswith("v") and bool(VERSION.fullmatch(tag[1:])),
                "Only stable tags vX.Y.Z are supported; prereleases never update stable")
        # Fetch an exact ref, not an arbitrary command or revision expression.
        git("fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main")
        # actions/checkout can store the peeled commit in the runner's local
        # tag. Resolve the remote tag without replacing that local ref.
        git("fetch", "--no-tags", "origin", f"refs/tags/{tag}")
        resolved = git("rev-parse", "--verify", "FETCH_HEAD^{commit}")
        require(bool(SHA.fullmatch(resolved)), "Tag did not resolve to a commit")
        if event == "push":
            require(resolved == sha, "Tag moved after this run was queued")
        sha = resolved
        subprocess.run(["git", "merge-base", "--is-ancestor", sha, "origin/main"], check=True)
        require(not published_release(tag),
                "This version is already published. It will not be rebuilt or overwritten; use a new version")
    version = package_version(sha)
    if publish:
        require(tag == f"v{version}", "Tag and package/lockfile versions must all agree")
        changelog = git("show", f"{sha}:CHANGELOG.md")
        require(bool(re.search(rf"^# {re.escape(tag)}\s*$", changelog, re.MULTILINE)),
                "CHANGELOG.md must contain a heading for this release")
    run_id, attempt = os.environ["GITHUB_RUN_ID"], os.environ["GITHUB_RUN_ATTEMPT"]
    require(run_id.isdecimal() and attempt.isdecimal(), "Invalid run identity")
    return {"sha": sha, "version": version, "tag": tag, "publish": str(publish).lower(),
            "candidate_tag": f"candidate-{sha}-{run_id}-{attempt}"}


def candidate(component: str, digest: str) -> dict:
    require(component in {"backend", "frontend"}, "Unknown component")
    require(bool(DIGEST.fullmatch(digest)), "Build action did not return a valid index digest")
    sha, version, tag = os.environ["SOURCE_SHA"], os.environ["SOURCE_VERSION"], os.environ["SOURCE_TAG"]
    require(bool(SHA.fullmatch(sha)) and bool(VERSION.fullmatch(version)) and tag == f"v{version}",
            "Invalid release identity")
    require(git("rev-parse", "HEAD") == sha, "The checked-out source differs from the release plan")
    return {"component": component, "repository": f"ghcr.io/{REPOSITORY}-{component}",
            "digest": digest, "revision": sha, "version": version, "tag": tag,
            "run_id": os.environ["GITHUB_RUN_ID"], "run_attempt": os.environ["GITHUB_RUN_ATTEMPT"]}


def assemble(directory: Path) -> dict:
    records = [json.loads((directory / f"{component}.json").read_text())
               for component in ("backend", "frontend")]
    expected = {"revision": os.environ["SOURCE_SHA"], "version": os.environ["SOURCE_VERSION"],
                "tag": os.environ["SOURCE_TAG"], "run_id": os.environ["GITHUB_RUN_ID"],
                "run_attempt": os.environ["GITHUB_RUN_ATTEMPT"]}
    require(bool(SHA.fullmatch(expected["revision"])) and bool(VERSION.fullmatch(expected["version"]))
            and expected["tag"] == f"v{expected['version']}", "Invalid planned release identity")
    images = {}
    for component, record in zip(("backend", "frontend"), records):
        require(record.get("component") == component, "Artifact component mismatch")
        require(all(record.get(key) == value for key, value in expected.items()),
                "Candidate artifacts do not belong to this run, attempt, version and source")
        require(record.get("repository") == f"ghcr.io/{REPOSITORY}-{component}", "Unexpected registry repository")
        require(bool(DIGEST.fullmatch(record.get("digest", ""))), "Invalid candidate digest")
        images[component] = {"repository": record["repository"], "digest": record["digest"]}
    return {"schema_version": 1, "repository": REPOSITORY, **expected,
            "platforms": PLATFORMS, "images": images}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("prepare")
    image = commands.add_parser("candidate")
    image.add_argument("--component", required=True)
    image.add_argument("--digest", required=True)
    image.add_argument("--output", type=Path, required=True)
    combined = commands.add_parser("assemble")
    combined.add_argument("--directory", type=Path, required=True)
    combined.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "prepare":
        result = prepare()
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as stream:
            stream.writelines(f"{key}={value}\n" for key, value in result.items())
        print(json.dumps(result, indent=2))
    else:
        result = candidate(args.component, args.digest) if args.command == "candidate" else assemble(args.directory)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print(f"::error::{error}", file=sys.stderr)
        sys.exit(1)
