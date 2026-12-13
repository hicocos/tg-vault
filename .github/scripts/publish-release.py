#!/usr/bin/env python3
"""Promote verified tg-vault images, publish a Release, or recover its journal.

Run only inside the shared `tg-vault-release-production` concurrency group.
This is a compensating transaction, not a cross-registry atomic transaction.
The workflow must finish quality checks and both platform smoke tests first.
Only Python's standard library, authenticated gh, and docker buildx are used.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote


REPOSITORY = "hicocos/tg-vault"
COMPONENTS = ("backend", "frontend")
IMAGE_REPOS = {c: f"ghcr.io/hicocos/tg-vault-{c}" for c in COMPONENTS}
PLATFORMS = {"linux/amd64", "linux/arm64"}
TAG_RE = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\Z")
SHA_RE = re.compile(r"[0-9a-f]{40}\Z")
DIGEST_RE = re.compile(r"sha256:[0-9a-f]{64}\Z")
MANIFEST_NAME = "release-manifest.json"
JOURNAL_NAME = "release-journal.json"
RESOLVED_NAME = "release-journal-resolved.json"
SBOM_NAMES = ("backend-sbom.cdx.json", "frontend-sbom.cdx.json")
ROOT = Path(__file__).resolve().parents[2]


class ReleaseError(RuntimeError):
    """A failed gate or an operation whose outcome needs reconciliation."""


class NotFound(ReleaseError):
    pass


def require(condition, message):
    if not condition:
        raise ReleaseError(message)


def canonical(value):
    return (json.dumps(value, sort_keys=True, indent=2, ensure_ascii=True) + "\n").encode()


def version_tuple(tag):
    require(isinstance(tag, str) and TAG_RE.fullmatch(tag), "Expected stable tag vX.Y.Z")
    return tuple(map(int, tag[1:].split(".")))


def release_notes(tag, revision):
    changelog = command(["git", "show", f"{revision}:CHANGELOG.md"]).decode("utf-8")
    sections = re.findall(rf"^# {re.escape(tag)}[ \t]*\n(.*?)(?=^# |\Z)", changelog, re.M | re.S)
    require(len(sections) == 1 and sections[0].strip(),
            f"Expected one non-empty CHANGELOG.md section for {tag}")
    return sections[0].strip()


def validate_manifest(value):
    keys = {"schema_version", "repository", "tag", "version", "revision", "run_id",
            "run_attempt", "platforms", "images"}
    require(isinstance(value, dict) and set(value) == keys, "Unexpected manifest schema")
    require(type(value["schema_version"]) is int and value["schema_version"] == 1,
            "Unsupported manifest schema version")
    require(value["repository"] == REPOSITORY, "Manifest repository mismatch")
    version_tuple(value["tag"])
    require(value["version"] == value["tag"][1:], "Manifest version/tag mismatch")
    require(isinstance(value["revision"], str) and SHA_RE.fullmatch(value["revision"]),
            "Manifest revision must be a complete commit SHA")
    for field in ("run_id", "run_attempt"):
        require(isinstance(value[field], str) and re.fullmatch(r"[1-9][0-9]*", value[field]),
                f"Manifest {field} must be a positive integer string")
    require(isinstance(value["platforms"], list) and len(value["platforms"]) == 2
            and all(isinstance(p, str) for p in value["platforms"])
            and set(value["platforms"]) == PLATFORMS, "Both supported platforms are required")
    require(isinstance(value["images"], dict) and set(value["images"]) == set(COMPONENTS),
            "Manifest must contain exactly backend and frontend")
    for component, image in value["images"].items():
        require(isinstance(image, dict) and set(image) == {"repository", "digest"},
                f"Unexpected {component} image schema")
        require(image["repository"] == IMAGE_REPOS[component], "Unexpected image repository")
        require(isinstance(image["digest"], str) and DIGEST_RE.fullmatch(image["digest"]),
                "Expected an immutable sha256 image index digest")
    return value


def same_release(left, right):
    # A re-run may have a different run/attempt, but must never change shipped bytes.
    return all(left[k] == right[k] for k in
               ("repository", "tag", "version", "revision", "images"))


def safe_error(value):
    text = str(value)
    for key in ("GH_TOKEN", "GITHUB_TOKEN"):
        if os.environ.get(key):
            text = text.replace(os.environ[key], "[redacted]")
    return text[:1800]


def command(argv, data=None, timeout=120):
    try:
        result = subprocess.run(argv, input=data, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as exc:
        raise ReleaseError(f"{argv[0]} timed out; remote outcome may be unknown") from exc
    if result.returncode:
        message = result.stderr.decode(errors="replace")
        # A network/authentication error must never be interpreted as a missing ref.
        if argv[0] == "gh" and re.search(r"\bHTTP 404\b", message):
            raise NotFound("GitHub object not found (HTTP 404)")
        raise ReleaseError(f"{argv[0]} failed: {safe_error(message)}")
    return result.stdout


class GitHub:
    @staticmethod
    def read_after_write(read, visible):
        # GitHub can serve a stale release list or asset immediately after a
        # successful write. Only repeat reads, never the write itself.
        for delay in (0, 1, 2, 4, 8):
            if delay:
                time.sleep(delay)
            try:
                value = read()
            except NotFound:
                value = None
            if value is not None and visible(value):
                return value
        return None

    def api(self, path, method="GET", payload=None):
        argv = ["gh", "api", "--method", method, path,
                "-H", "Accept: application/vnd.github+json",
                "-H", "X-GitHub-Api-Version: 2022-11-28"]
        data = None
        if payload is not None:
            argv += ["--input", "-"]
            data = canonical(payload)
        raw = command(argv, data)
        return json.loads(raw) if raw else None

    def endpoint(self, suffix):
        return f"repos/{REPOSITORY}/{suffix}"

    def releases(self):
        releases = []
        for page in range(1, 1001):
            batch = self.api(self.endpoint(f"releases?per_page=100&page={page}"))
            require(isinstance(batch, list), "Unexpected releases API response")
            releases.extend(batch)
            if len(batch) < 100:
                return releases
        raise ReleaseError("Release listing exceeded safety limit")

    def release(self, release_id):
        return self.api(self.endpoint(f"releases/{int(release_id)}"))

    def by_tag(self, tag):
        # List includes drafts for the authorized publisher, unlike public discovery.
        matches = [r for r in self.releases() if r["tag_name"] == tag]
        require(len(matches) <= 1, f"Ambiguous release for {tag}")
        return matches[0] if matches else None

    def latest(self):
        try:
            return self.api(self.endpoint("releases/latest"))
        except NotFound:
            return None

    def tag_revision(self, tag):
        version_tuple(tag)
        obj = self.api(self.endpoint(f"git/ref/tags/{quote(tag, safe='')}"))["object"]
        for _ in range(10):
            if obj["type"] == "commit":
                require(SHA_RE.fullmatch(obj["sha"]), "Invalid resolved commit SHA")
                return obj["sha"]
            require(obj["type"] == "tag", "Tag does not resolve to a commit")
            obj = self.api(self.endpoint(f"git/tags/{obj['sha']}"))["object"]
        raise ReleaseError("Tag indirection exceeded safety limit")

    def check_main_ancestor(self, revision):
        compare = self.api(self.endpoint(f"compare/{revision}...main"))
        require(compare.get("status") in ("ahead", "identical"),
                "Release commit must be reachable from main")

    def asset(self, release, name):
        assets = [a for a in release.get("assets", []) if a["name"] == name]
        require(len(assets) <= 1, f"Duplicate release asset: {name}")
        if not assets:
            return None
        return command(["gh", "api", self.endpoint(f"releases/assets/{int(assets[0]['id'])}"),
                        "-H", "Accept: application/octet-stream"])

    def upload(self, release, name, data):
        release = self.release(release["id"])
        require(release["draft"], "Never upload or replace assets on a published release")
        old = self.asset(release, name)
        if old is not None:
            require(old == data, f"Existing asset differs: {name}; use a new version")
            return
        error = None
        with tempfile.TemporaryDirectory(prefix="tgvault-release-") as temp:
            path = Path(temp) / name
            path.write_bytes(data)
            try:
                command(["gh", "release", "upload", release["tag_name"], str(path),
                         "--repo", REPOSITORY])
            except ReleaseError as exc:
                error = exc
        # Reconcile a timeout before deciding whether the upload failed. No clobber.
        actual = self.read_after_write(lambda: self.asset(self.release(release["id"]), name),
                                       lambda value: value == data)
        require(actual is not None, f"Asset upload/read-back failed for {name}: {error or 'mismatch'}")

    def draft(self, tag, body):
        release = self.by_tag(tag)
        if release:
            require(release["draft"], f"{tag} is already published")
            return release
        try:
            # A release uses its pre-existing, verified tag. Internal journals
            # stay drafts and never need a tag created at a historical commit.
            created = self.api(self.endpoint("releases"), "POST", {
                "tag_name": tag, "name": tag, "body": body, "draft": True, "prerelease": False,
            })
        except ReleaseError as exc:
            # POST may have committed even when the response was lost.
            release = self.read_after_write(lambda: self.by_tag(tag), lambda r: r["draft"])
            require(release is not None,
                    f"Could not reconcile draft creation for {tag}; no image tags were changed: {safe_error(exc)}")
            return release
        require(created["draft"] and created["tag_name"] == tag, "Unexpected draft creation response")
        release = self.read_after_write(lambda: self.release(created["id"]),
                                        lambda r: r["draft"] and r["tag_name"] == tag)
        require(release is not None, f"Draft creation did not verify for {tag}")
        return release

    def publish(self, release_id):
        # Visibility and latest selection are submitted in the same API operation.
        error = None
        try:
            self.api(self.endpoint(f"releases/{int(release_id)}"), "PATCH", {
                "draft": False, "prerelease": False, "make_latest": "true",
            })
        except ReleaseError as exc:
            error = exc
        release = self.read_after_write(lambda: self.release(release_id),
                                        lambda r: not r["draft"] and not r["prerelease"])
        require(release is not None, f"Release is not published: {error or 'read-back failed'}")
        latest = self.read_after_write(self.latest, lambda r: r["id"] == release_id)
        require(latest is not None,
                "Release is published but latest selector is not verified; do not undo it blindly")

    def select_latest(self, release_id):
        release = self.release(release_id)
        require(not release["draft"] and not release["prerelease"],
                "Latest target must be a published stable release")
        error = None
        try:
            self.api(self.endpoint(f"releases/{int(release_id)}"), "PATCH", {"make_latest": "true"})
        except ReleaseError as exc:
            error = exc
        actual = self.read_after_write(self.latest, lambda r: r["id"] == release_id)
        require(actual is not None, f"Latest selector read-back failed: {error or 'mismatch'}")


class Registry:
    def inspect(self, ref, missing_ok=False):
        try:
            raw = command(["docker", "buildx", "imagetools", "inspect", ref,
                           "--format", "{{json .Manifest}}"])
        except ReleaseError as exc:
            # GHCR/buildx reports 404 as "not found" or MANIFEST_UNKNOWN. Never
            # classify denied/unauthorized/TLS/timeouts as an absent tag.
            message = str(exc).lower()
            auth_error = any(word in message for word in
                             ("unauthorized", "denied", "forbidden", "authorization",
                              "authentication", "token", "tls", "certificate", "timed out",
                              "timeout", "connection"))
            if missing_ok and not auth_error and ("manifest unknown" in message
                                                   or "manifest_unknown" in message
                                                   or re.search(r"\b404\b.*not found", message)
                                                   or re.search(r"ghcr\.io/[^\s]+: not found", message)):
                return None
            raise
        value = json.loads(raw)
        require(isinstance(value, dict) and DIGEST_RE.fullmatch(value.get("digest", "")),
                "Registry did not return a valid manifest digest")
        return value

    def digest(self, repository, tag):
        result = self.inspect(f"{repository}:{tag}", missing_ok=True)
        return result["digest"] if result else None

    def verify_images(self, manifest):
        for component in COMPONENTS:
            image = manifest["images"][component]
            index = self.inspect(f"{image['repository']}@{image['digest']}")
            require(index["digest"] == image["digest"], "Image digest changed")
            leaves = {}
            for leaf in index.get("manifests", []):
                platform = leaf.get("platform", {})
                key = f"{platform.get('os')}/{platform.get('architecture')}"
                if key == "unknown/unknown":
                    continue  # BuildKit attestations, not executable platforms.
                require(key in PLATFORMS and key not in leaves, "Unexpected or duplicated image platform")
                leaves[key] = leaf
            require(set(leaves) == PLATFORMS, "Image index is missing a required platform")
            for platform, leaf in leaves.items():
                require(DIGEST_RE.fullmatch(leaf.get("digest", "")), "Invalid platform digest")
                config = json.loads(command([
                    "docker", "buildx", "imagetools", "inspect",
                    f"{image['repository']}@{leaf['digest']}", "--format", "{{json .Image}}",
                ]))
                labels = config.get("config", {}).get("Labels", {})
                require(labels.get("org.opencontainers.image.revision") == manifest["revision"],
                        f"{component}/{platform}: OCI revision mismatch")
                image_version = labels.get("org.opencontainers.image.version", "")
                require(image_version.removeprefix("v") == manifest["version"],
                        f"{component}/{platform}: OCI version mismatch")

    def promote(self, repository, tag, digest):
        try:
            command(["docker", "buildx", "imagetools", "create", "--tag",
                     f"{repository}:{tag}", f"{repository}@{digest}"])
        except ReleaseError:
            # A registry PUT may have succeeded despite a lost response.
            if self.digest(repository, tag) != digest:
                raise
        require(self.digest(repository, tag) == digest, f"Promotion read-back failed: {repository}:{tag}")


class Publisher:
    def __init__(self, github=None, registry=None):
        self.gh = github or GitHub()
        self.registry = registry or Registry()

    def read_journal(self, release):
        raw = self.gh.asset(release, JOURNAL_NAME)
        if raw is None:
            return None
        journal = json.loads(raw)
        require(journal.get("schema_version") == 1 and journal.get("repository") == REPOSITORY,
                "Unrecognized release journal; manual review required")
        require(journal.get("operation") in ("publish", "rollback"), "Invalid journal operation")
        require(journal.get("control_release_id") == release["id"]
                and journal.get("control_tag") == release["tag_name"], "Journal owner mismatch")
        validate_manifest(journal["manifest"])
        require(journal["target_tag"] == journal["manifest"]["tag"], "Journal target mismatch")
        require(type(journal["target_release_id"]) is int, "Invalid journal target release")
        require(type(journal["before_latest"]["id"]) is int, "Journal has no rollback baseline")
        expected = self.change_specs(journal["manifest"], journal["operation"])
        require(len(journal["changes"]) == len(expected), "Journal change count mismatch")
        for change, spec in zip(journal["changes"], expected):
            require(all(change.get(k) == v for k, v in spec.items()), "Invalid journal image target")
            require(change.get("before") is None or DIGEST_RE.fullmatch(change["before"]),
                    "Invalid journal baseline digest")
            if change["tag"] == "latest":
                require(change["before"] is not None, "A latest baseline is required")
        return journal

    def is_resolved(self, release, journal):
        raw = self.gh.asset(release, RESOLVED_NAME)
        if raw is None:
            return False
        marker = json.loads(raw)
        require(marker.get("journal_sha256") == hashlib.sha256(canonical(journal)).hexdigest()
                and marker.get("outcome") in ("compensated", "rolled_back", "published"),
                "Journal resolution marker is invalid")
        return True

    def pending(self):
        result = []
        for release in self.gh.releases():
            if not release["draft"] and not release["tag_name"].startswith(
                    ("publish-journal-", "rollback-journal-")):
                continue
            journal = self.read_journal(release)
            require(journal is None or release["draft"],
                    "Internal journal Release was published; restore its control policy manually")
            if journal is not None and not self.is_resolved(release, journal):
                result.append((release, journal))
        return result

    def no_pending(self):
        pending = self.pending()
        require(not pending, "Unresolved release journal(s); run recover first: "
                + ", ".join(r["tag_name"] for r, _ in pending))

    def check_preflight(self, tag):
        version = version_tuple(tag)
        self.no_pending()
        releases = self.gh.releases()
        current = next((r for r in releases if r["tag_name"] == tag), None)
        if current is not None and not current["draft"]:
            return {"status": "already-published", "tag": tag}
        published_versions = [version_tuple(r["tag_name"]) for r in releases
                              if not r["draft"] and TAG_RE.fullmatch(r["tag_name"])]
        require(not published_versions or version > max(published_versions),
                "A normal release must exceed every previously published stable-format version")
        revision = self.gh.tag_revision(tag)
        self.gh.check_main_ancestor(revision)
        return {"status": "ready", "tag": tag, "revision": revision}

    def change_specs(self, manifest, operation):
        if operation == "rollback":
            tags = [("latest", True)]
        else:
            major, minor, _ = manifest["version"].split(".")
            tags = [(manifest["version"], False), (f"sha-{manifest['revision']}", False),
                    (major, True), (f"{major}.{minor}", True), ("latest", True)]
        return [{"repository": IMAGE_REPOS[c], "tag": tag, "mutable": mutable,
                 "after": manifest["images"][c]["digest"]}
                for tag, mutable in tags for c in COMPONENTS]

    def snapshot(self, manifest, operation, control, target):
        previous = self.gh.latest()
        require(previous is not None and not previous["draft"] and not previous["prerelease"],
                "Existing stable Release baseline required; bootstrap a fresh repository explicitly")
        changes = self.change_specs(manifest, operation)
        for change in changes:
            change["before"] = self.registry.digest(change["repository"], change["tag"])
            if not change["mutable"]:
                require(change["before"] in (None, change["after"]),
                        f"Refusing to overwrite immutable image tag {change['tag']}")
            if change["tag"] == "latest":
                require(change["before"] is not None, "Both current latest images are required for recovery")
        return {"schema_version": 1, "repository": REPOSITORY, "operation": operation,
                "control_release_id": control["id"], "control_tag": control["tag_name"],
                "target_release_id": target["id"], "target_tag": manifest["tag"],
                "created_at": dt.datetime.now(dt.timezone.utc).isoformat(),
                "run_id": os.environ.get("GITHUB_RUN_ID", "local"),
                "run_attempt": os.environ.get("GITHUB_RUN_ATTEMPT", "local"),
                "before_latest": {"id": previous["id"], "tag": previous["tag_name"]},
                "manifest": manifest, "changes": changes}

    def apply(self, journal):
        for change in journal["changes"]:
            current = self.registry.digest(change["repository"], change["tag"])
            require(current in (change["before"], change["after"]),
                    f"Concurrent/out-of-band image mutation: {change['tag']}")
            if current != change["after"]:
                self.registry.promote(change["repository"], change["tag"], change["after"])
        require(self.all_after(journal), "Final image pair verification failed")

    def all_after(self, journal):
        return all(self.registry.digest(c["repository"], c["tag"]) == c["after"]
                   for c in journal["changes"])

    def resolve(self, control, journal, outcome, residues=None):
        marker = {"schema_version": 1, "outcome": outcome,
                  "journal_sha256": hashlib.sha256(canonical(journal)).hexdigest(),
                  "retained_unadvertised_tags": residues or []}
        self.gh.upload(control, RESOLVED_NAME, canonical(marker))
        return marker

    def reconcile(self, control, journal):
        """Read remote state before compensation; safe after an interrupted PUT/PATCH."""
        target = self.gh.release(journal["target_release_id"])
        latest = self.gh.latest()
        require(latest is not None, "Cannot reconcile latest selector; recovery remains blocked")
        if journal["operation"] == "publish" and not target["draft"]:
            # The visibility commit point was crossed. Never undo published content.
            require(target["tag_name"] == journal["target_tag"], "Published release identity changed")
            require(not target["prerelease"], "Published release was withdrawn; manual recovery required")
            require(latest["id"] in (journal["before_latest"]["id"], target["id"]),
                    "Another release owns latest; refusing to finish a stale transaction")
            newer = [r for r in self.gh.releases() if not r["draft"]
                     and TAG_RE.fullmatch(r["tag_name"])
                     and version_tuple(r["tag_name"]) > version_tuple(journal["target_tag"])]
            require(not newer, "A newer version is public; manual journal reconciliation required")
            raw = self.gh.asset(target, MANIFEST_NAME)
            require(raw is not None and same_release(validate_manifest(json.loads(raw)), journal["manifest"]),
                    "Published manifest does not match the journal")
            require(self.gh.tag_revision(journal["target_tag"]) == journal["manifest"]["revision"],
                    "Published Git tag moved")
            self.apply(journal)  # Complete forward, never compensate a public release.
            self.gh.select_latest(target["id"])
            self.resolve(control, journal, "published")
            return {"status": "published", "tag": journal["target_tag"]}
        if journal["operation"] == "rollback" and latest["id"] == target["id"] and self.all_after(journal):
            self.resolve(control, journal, "rolled_back")
            return {"status": "rolled-back", "tag": journal["target_tag"]}
        require(latest["id"] in (journal["before_latest"]["id"], target["id"]),
                "Latest was changed outside this transaction; refusing stale compensation")
        residues = []
        observed = [(change, self.registry.digest(change["repository"], change["tag"]))
                    for change in journal["changes"]]
        for change, current in observed:
            require(current in (change["before"], change["after"]),
                    f"Unexpected image state during recovery: {change['tag']}")
        for change, current in reversed(observed):
            if not change["mutable"]:
                continue  # Complete-version/SHA tags are never rewritten or deleted.
            if change["before"] is None:
                if current is not None:
                    residues.append(f"{change['repository']}:{change['tag']}")
                continue  # DELETE by digest can delete other tags; never do it.
            if current != change["before"]:
                self.registry.promote(change["repository"], change["tag"], change["before"])
        self.gh.select_latest(journal["before_latest"]["id"])
        for change in journal["changes"]:
            if change["mutable"] and change["before"] is not None:
                require(self.registry.digest(change["repository"], change["tag"]) == change["before"],
                        "Compensation read-back failed; journal remains unresolved")
        self.resolve(control, journal, "compensated", residues)
        return {"status": "compensated", "tag": journal["target_tag"],
                "retained_unadvertised_tags": residues,
                "note": "Complete-version/SHA tags and draft are retained; issue a new version"}

    def transact(self, control, journal):
        # The durable before/after snapshot must verify BEFORE the first image write.
        self.gh.upload(control, JOURNAL_NAME, canonical(journal))
        try:
            latest = self.gh.latest()
            require(latest is not None and latest["id"] == journal["before_latest"]["id"],
                    "Latest selector changed after the recovery snapshot")
            self.apply(journal)
            require(self.gh.tag_revision(journal["target_tag"]) == journal["manifest"]["revision"],
                    "Git tag moved while publishing")
            if journal["operation"] == "publish":
                require(all(r["draft"] or not TAG_RE.fullmatch(r["tag_name"])
                            or version_tuple(r["tag_name"]) < version_tuple(journal["target_tag"])
                            for r in self.gh.releases()),
                        "Another equal/newer version was published while this release was prepared")
                self.gh.publish(journal["target_release_id"])
                self.resolve(control, journal, "published")
                return {"status": "published", "tag": journal["target_tag"]}
            self.gh.select_latest(journal["target_release_id"])
            self.resolve(control, journal, "rolled_back")
            return {"status": "rolled-back", "tag": journal["target_tag"]}
        except (Exception, KeyboardInterrupt) as exc:
            try:
                recovered = self.reconcile(control, journal)
            except (Exception, KeyboardInterrupt) as recovery_error:
                raise ReleaseError(f"Transaction interrupted: {safe_error(exc)}; recovery is incomplete: "
                                   f"{safe_error(recovery_error)}. Run recover --tag {journal['target_tag']}") from exc
            if recovered["status"] in ("published", "rolled-back"):
                return recovered
            raise ReleaseError(f"Transaction failed: {safe_error(exc)}; "
                               f"stable channel restored. {json.dumps(recovered)}") from exc

    def publish(self, manifest, assets_dir):
        manifest = validate_manifest(manifest)
        preflight = self.check_preflight(manifest["tag"])
        if preflight["status"] == "already-published":
            release = self.gh.by_tag(manifest["tag"])
            raw = self.gh.asset(release, MANIFEST_NAME)
            require(raw is not None and same_release(validate_manifest(json.loads(raw)), manifest),
                    "Published release differs; no writes performed")
            return {"status": "already-published", "tag": manifest["tag"]}
        require(preflight["revision"] == manifest["revision"], "Manifest does not match current tag")
        self.registry.verify_images(manifest)
        assets = {}
        for name in SBOM_NAMES:
            path = Path(assets_dir) / name
            require(path.is_file(), f"Missing required SBOM asset: {name}")
            data = path.read_bytes()
            value = json.loads(data)
            require(isinstance(value, dict) and value.get("bomFormat") == "CycloneDX",
                    f"Invalid CycloneDX SBOM: {name}")
            assets[name] = data
        notes = release_notes(manifest["tag"], manifest["revision"])
        target = self.gh.draft(manifest["tag"], notes)
        require((target["body"] or "").replace("\r\n", "\n").strip() == notes,
                "Existing draft does not match the tagged changelog")
        old_manifest = self.gh.asset(target, MANIFEST_NAME)
        if old_manifest is not None:
            previous = validate_manifest(json.loads(old_manifest))
            require(same_release(previous, manifest), "Existing draft manifest differs; use a new version")
            manifest = previous  # Preserve original provenance on an identical retry.
        self.gh.upload(target, MANIFEST_NAME, old_manifest or canonical(manifest))
        for name, data in assets.items():
            self.gh.upload(target, name, data)
        control = self.control_draft("publish")
        journal = self.snapshot(manifest, "publish", control, target)
        return self.transact(control, journal)

    def historical_manifest(self, release):
        raw = self.gh.asset(release, MANIFEST_NAME)
        if raw is None:
            path = ROOT / "deploy" / "release-bootstrap.json"
            require(path.is_file(), "Historical release has no manifest or approved bootstrap")
            raw = path.read_bytes()
        manifest = validate_manifest(json.loads(raw))
        require(manifest["tag"] == release["tag_name"], "Historical bootstrap/release mismatch")
        require(self.gh.tag_revision(manifest["tag"]) == manifest["revision"], "Historical Git tag moved")
        self.registry.verify_images(manifest)
        return manifest

    def control_draft(self, operation):
        run_id = os.environ.get("GITHUB_RUN_ID", "")
        attempt = os.environ.get("GITHUB_RUN_ATTEMPT", "")
        require(re.fullmatch(r"[1-9][0-9]*", run_id) and re.fullmatch(r"[1-9][0-9]*", attempt),
                "A transaction requires GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT")
        control_tag = f"{operation}-journal-{run_id}-{attempt}"
        control = self.gh.draft(control_tag,
            "INTERNAL RELEASE JOURNAL. Keep this release as a draft; never publish or delete while unresolved.")
        require(self.read_journal(control) is None, "Attempt already has a journal; use recover")
        return control

    def rollback(self, tag):
        version_tuple(tag)
        self.no_pending()
        target = self.gh.by_tag(tag)
        require(target is not None and not target["draft"] and not target["prerelease"],
                "Rollback target must be a published stable release")
        manifest = self.historical_manifest(target)
        latest = self.gh.latest()
        if latest and latest["id"] == target["id"] and all(
                self.registry.digest(IMAGE_REPOS[c], "latest") == manifest["images"][c]["digest"]
                for c in COMPONENTS):
            return {"status": "already-current", "tag": tag}
        control = self.control_draft("rollback")
        journal = self.snapshot(manifest, "rollback", control, target)
        return self.transact(control, journal)

    def recover(self, tag):
        matches = [(r, j) for r, j in self.pending()
                   if tag in (j["target_tag"], j["control_tag"])]
        require(len(matches) == 1, "Expected exactly one pending journal for this tag; "
                "inspect drafts if it is already resolved, already published, or ambiguous")
        return self.reconcile(*matches[0])

    def verified_attempt(self, run_id, tag):
        version_tuple(tag)
        require(re.fullmatch(r"[1-9][0-9]*", run_id), "Expected a numeric release run ID")
        path = self.gh.endpoint(f"actions/runs/{run_id}")
        run = self.gh.api(path)
        require(str(run["id"]) == run_id and run["path"] == ".github/workflows/docker-publish.yml"
                and run["repository"]["full_name"] == run["head_repository"]["full_name"] == REPOSITORY
                and run["status"] == "completed" and run["conclusion"] == "failure",
                "Expected a failed upstream release workflow")
        revision = self.gh.tag_revision(tag)
        require((run["event"] == "push" and run["head_branch"] == tag and run["head_sha"] == revision)
                or (run["event"] == "workflow_dispatch" and run["head_branch"] == "main"),
                "Only a tag push or a manual release from main can be retried")
        self.gh.check_main_ancestor(run["head_sha"])
        attempt = run["run_attempt"]
        response = self.gh.api(f"{path}/attempts/{attempt}/jobs?per_page=100")
        jobs = response["jobs"]
        require(len(jobs) == response["total_count"] and all(
            str(j["run_id"]) == run_id and j["run_attempt"] == attempt
            and j["head_sha"] == run["head_sha"] for j in jobs), "Incomplete or mixed job attempts")
        results = {j["name"]: j["conclusion"] for j in jobs}
        required = ("plan", "quality", "candidates (backend)", "candidates (frontend)",
                    "manifest", "smoke (amd64)", "smoke (arm64)")
        require(len(results) == len(jobs) and results.get("publish") == "failure"
                and all(results.get(name) == "success" for name in required),
                "Both candidates and smoke checks must have passed before publication failed")
        return str(attempt), revision

    def retry_publish(self, run_id, tag):
        attempt, revision = self.verified_attempt(run_id, tag)
        with tempfile.TemporaryDirectory(prefix="verified-release-") as directory:
            root = Path(directory)
            for kind in ("manifest", "sboms"):
                command(["gh", "run", "download", run_id, "--repo", REPOSITORY, "--dir",
                         str(root / kind), "--name", f"release-{kind}-{run_id}-{attempt}"])
            manifest = validate_manifest(json.loads((root / "manifest" / MANIFEST_NAME).read_bytes()))
            require((manifest["run_id"], manifest["run_attempt"], manifest["tag"], manifest["revision"])
                    == (run_id, attempt, tag, revision), "Verified artifacts do not match this tag and attempt")
            return self.publish(manifest, root / "sboms")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="operation", required=True)
    publish_parser = sub.add_parser("publish")
    publish_parser.add_argument("--manifest", required=True, type=Path)
    publish_parser.add_argument("--assets-dir", required=True, type=Path)
    retry = sub.add_parser("retry-publish")
    retry.add_argument("--tag", required=True)
    retry.add_argument("--run-id", required=True)
    for name in ("check-preflight", "recover", "rollback"):
        child = sub.add_parser(name)
        child.add_argument("--tag", required=True)
    args = parser.parse_args()
    require(os.environ.get("GITHUB_REPOSITORY") == REPOSITORY, "Unexpected publishing repository")
    require(os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN"), "GitHub authentication is required")

    def interrupted(signum, frame):
        raise ReleaseError(f"Received signal {signum}; journal recovery may be needed")

    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    publisher = Publisher()
    if args.operation == "publish":
        result = publisher.publish(json.loads(args.manifest.read_bytes()), args.assets_dir)
    elif args.operation == "retry-publish":
        result = publisher.retry_publish(args.run_id, args.tag)
    elif args.operation == "check-preflight":
        result = publisher.check_preflight(args.tag)
    else:
        result = getattr(publisher, args.operation)(args.tag)
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except (ReleaseError, OSError, ValueError, KeyError, TypeError) as error:
        print(f"release gate: {safe_error(error)}", file=sys.stderr)
        sys.exit(1)
