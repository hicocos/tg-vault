#!/usr/bin/env python3
"""Verify a release's two immutable OCI indexes and their runnable images.

Requires Docker + Buildx and an existing registry login. The JSON report goes to
stdout; diagnostics go to stderr. No registry tag is changed by this program.
"""

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path


REPOSITORY = "hicocos/tg-vault"
SOURCE = f"https://github.com/{REPOSITORY}"
PLATFORMS = ("linux/amd64", "linux/arm64")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}\Z")
VERSION = re.compile(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\Z")
INDEX_TYPES = {
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
}
MANIFEST_TYPES = {
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
}
CONFIG_TYPES = {
    "application/vnd.oci.image.config.v1+json",
    "application/vnd.docker.container.image.v1+json",
}


class VerificationError(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise VerificationError(message)


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, f"Duplicate JSON key: {key}")
        result[key] = value
    return result


def decode_json(text, description):
    try:
        return json.loads(text, object_pairs_hook=unique_object)
    except (ValueError, TypeError) as exc:
        raise VerificationError(f"Invalid JSON in {description}") from exc


def load_manifest(path):
    raw = Path(path).read_text(encoding="utf-8")
    require(len(raw) <= 1024 * 1024, "Release manifest is unexpectedly large")
    manifest = decode_json(raw, "release manifest")
    require(isinstance(manifest, dict), "Release manifest must be an object")
    require(type(manifest.get("schema_version")) is int and manifest["schema_version"] == 1,
            "Unsupported release manifest schema")
    require(manifest.get("repository") == REPOSITORY, "Unexpected source repository")
    version = manifest.get("version")
    require(isinstance(version, str) and len(version) < 100 and VERSION.fullmatch(version),
            "A canonical stable X.Y.Z release version is required")
    require(manifest.get("tag") == f"v{version}", "Tag and version disagree")
    revision = manifest.get("revision")
    require(isinstance(revision, str) and re.fullmatch(r"[0-9a-f]{40}", revision),
            "Expected a full, lowercase Git commit SHA")
    for key in ("run_id", "run_attempt"):
        require(isinstance(manifest.get(key), str)
                and re.fullmatch(r"[1-9][0-9]*", manifest[key]),
                f"Invalid workflow {key}")
    platforms = manifest.get("platforms")
    require(isinstance(platforms, list) and len(platforms) == 2
            and all(isinstance(item, str) for item in platforms)
            and set(platforms) == set(PLATFORMS),
            "The release must declare exactly linux/amd64 and linux/arm64")
    images = manifest.get("images")
    require(isinstance(images, dict) and set(images) == {"backend", "frontend"},
            "The release must contain exactly backend and frontend")
    for component, spec in images.items():
        require(isinstance(spec, dict), f"Invalid {component} image record")
        require(spec.get("repository") == f"ghcr.io/hicocos/tg-vault-{component}",
                f"Unexpected {component} image repository")
        require(isinstance(spec.get("digest"), str) and DIGEST.fullmatch(spec["digest"]),
                f"Invalid {component} image digest")
    return manifest


def docker(*arguments, timeout=180):
    command = ["docker", *arguments]
    try:
        result = subprocess.run(command, capture_output=True, text=True,
                                timeout=timeout, check=False)
    except subprocess.TimeoutExpired as exc:
        raise VerificationError(f"Docker operation timed out: {' '.join(arguments[:3])}") from exc
    except OSError as exc:
        raise VerificationError("Docker CLI could not be executed") from exc
    if result.returncode:
        # Arguments contain only validated image references, never credentials.
        detail = result.stderr.strip()[-2000:]
        raise VerificationError(f"Docker {' '.join(arguments[:3])} failed: {detail}")
    return result.stdout


def inspect_raw(reference):
    raw = docker("buildx", "imagetools", "inspect", "--raw", reference)
    result = decode_json(raw, reference)
    require(isinstance(result, dict) and result.get("schemaVersion") == 2,
            f"Invalid OCI/Docker manifest: {reference}")
    return result


def image_descriptors(index, component):
    require(index.get("mediaType") in INDEX_TYPES, f"{component} must be a multiarch index")
    descriptors = index.get("manifests")
    require(isinstance(descriptors, list) and descriptors, f"{component} index is empty")
    result = {}
    for descriptor in descriptors:
        require(isinstance(descriptor, dict), f"Invalid {component} index descriptor")
        platform = descriptor.get("platform")
        require(isinstance(platform, dict), f"{component} descriptor lacks a platform")
        os_name, arch = platform.get("os"), platform.get("architecture")
        annotation = descriptor.get("annotations", {})
        require(isinstance(annotation, dict), "Invalid descriptor annotations")
        attestation = annotation.get("vnd.docker.reference.type") == "attestation-manifest"
        if os_name == "unknown" and arch == "unknown":
            require(attestation, f"Unrecognised unknown/unknown descriptor in {component}")
            # BuildKit provenance/SBOM descriptors are not runnable applications.
            continue
        require(not attestation, "Attestation was labelled as a runnable application")
        name = f"{os_name}/{arch}"
        require(name in PLATFORMS, f"Unexpected runnable platform {name} in {component}")
        allowed_variants = (None, "", "v8") if arch == "arm64" else (None, "")
        require(platform.get("variant") in allowed_variants, f"Unsupported {name} variant")
        require(name not in result, f"Duplicate {name} application in {component} index")
        require(descriptor.get("mediaType") in MANIFEST_TYPES,
                f"{component}/{name} is not an image manifest")
        require(isinstance(descriptor.get("digest"), str)
                and DIGEST.fullmatch(descriptor["digest"]), f"Invalid {component}/{name} digest")
        require(type(descriptor.get("size")) is int and descriptor["size"] > 0,
                f"Invalid {component}/{name} manifest size")
        result[name] = descriptor
    require(set(result) == set(PLATFORMS), f"{component} lacks a required application platform")
    return result


def verify_platform(repository, descriptor, platform, manifest):
    reference = f"{repository}@{descriptor['digest']}"
    child = inspect_raw(reference)
    require(child.get("mediaType") in MANIFEST_TYPES, f"Invalid child image: {reference}")
    config = child.get("config")
    require(isinstance(config, dict) and config.get("mediaType") in CONFIG_TYPES,
            f"Invalid image configuration: {reference}")
    require(isinstance(config.get("digest"), str) and DIGEST.fullmatch(config["digest"]),
            f"Invalid image config digest: {reference}")
    # Pull the indexed child digest, never a mutable tag. This also avoids the
    # classic Docker image store reusing a cached image for a different platform.
    docker("pull", "--quiet", "--platform", platform, reference, timeout=600)
    inspected = decode_json(docker("image", "inspect", reference), reference)
    require(isinstance(inspected, list) and len(inspected) == 1
            and isinstance(inspected[0], dict), "Docker returned an ambiguous image")
    image = inspected[0]
    os_name, arch = platform.split("/")
    require(image.get("Os") == os_name and image.get("Architecture") == arch,
            f"Downloaded image architecture does not match {platform}")
    # The classic image store uses the config digest as the local ID. The
    # containerd store can use the platform manifest digest for the same pull.
    image_id = image.get("Id")
    if image_id != config["digest"]:
        local = image.get("Descriptor")
        require(isinstance(local, dict) and image_id == local.get("digest") == descriptor["digest"]
                and local.get("mediaType") == descriptor["mediaType"]
                and reference in (image.get("RepoDigests") or []),
                "Downloaded image identity disagrees with the indexed platform manifest")
    labels = (image.get("Config") or {}).get("Labels") or {}
    require(isinstance(labels, dict), "Image config labels are not an object")
    expected = {
        "org.opencontainers.image.revision": manifest["revision"],
        "org.opencontainers.image.version": manifest["version"],
        "org.opencontainers.image.source": SOURCE,
    }
    for key, value in expected.items():
        require(labels.get(key) == value, f"{repository}/{platform} has incorrect {key}")
    return {"reference": reference, "config_digest": config["digest"], "image_id": image_id, "labels": expected}


def verify(manifest, selected_platform=None):
    report = {"schema_version": 1, "repository": manifest["repository"],
              "tag": manifest["tag"], "version": manifest["version"],
              "revision": manifest["revision"], "run_id": manifest["run_id"],
              "run_attempt": manifest["run_attempt"], "images": {}}
    selected = (selected_platform,) if selected_platform else PLATFORMS
    for component in ("backend", "frontend"):
        spec = manifest["images"][component]
        reference = f"{spec['repository']}@{spec['digest']}"
        print(f"Verifying {component} index {spec['digest']}", file=sys.stderr)
        descriptors = image_descriptors(inspect_raw(reference), component)
        checked = {}
        for platform in selected:
            checked[platform] = verify_platform(spec["repository"], descriptors[platform], platform, manifest)
        report["images"][component] = {"index": reference, "platforms": checked}
    report["verified"] = True
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--platform", choices=PLATFORMS,
                        help="Inspect config labels for only this platform; still require both in each index")
    args = parser.parse_args()
    try:
        result = verify(load_manifest(args.manifest), args.platform)
        print(json.dumps(result, indent=2, sort_keys=True))
    except (VerificationError, OSError) as exc:
        print(f"Image verification failed: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
