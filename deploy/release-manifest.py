#!/usr/bin/env python3
"""Resolve one published release and verify/persist its immutable image pair.

Only the Python standard library is required (Python 3.7+). Network failures,
unknown schema fields, changed tags and incomplete releases fail closed.
"""

import argparse
import importlib.util
import json
from pathlib import Path
import re
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


REPOSITORY = 'hicocos/tg-vault'
API = 'https://api.github.com/repos/' + REPOSITORY
SOURCE = 'https://github.com/' + REPOSITORY
MANIFEST_NAME = 'release-manifest.json'
MAX_BYTES = 1024 * 1024
TAG = re.compile(r'v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\Z')
REVISION = re.compile(r'[0-9a-f]{40}\Z')
DIGEST = re.compile(r'sha256:[0-9a-f]{64}\Z')
POSITIVE = re.compile(r'[1-9][0-9]*\Z')
PLATFORMS = {'linux/amd64', 'linux/arm64'}
PIN_KEYS = ('TG_VAULT_BACKEND_IMAGE', 'TG_VAULT_FRONTEND_IMAGE')


class ReleaseError(ValueError):
    """An actionable error which never embeds secrets or untrusted payloads."""


def require(condition, message):
    if not condition:
        raise ReleaseError(message)


def strict_object(value, keys, name):
    require(type(value) is dict and set(value) == set(keys), 'invalid ' + name + ' fields')


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, 'duplicate JSON key')
        result[key] = value
    return result


def invalid_constant(_value):
    raise ReleaseError('non-finite JSON number')


def parse_json(data):
    require(len(data) <= MAX_BYTES, 'JSON exceeds size limit')
    try:
        return json.loads(data, object_pairs_hook=unique_object, parse_constant=invalid_constant)
    except (UnicodeError, json.JSONDecodeError, RecursionError):
        raise ReleaseError('invalid or excessively nested JSON') from None


def read_json(path):
    with Path(path).open('rb') as stream:
        data = stream.read(MAX_BYTES + 1)
    require(len(data) <= MAX_BYTES, 'JSON exceeds size limit')
    return parse_json(data)


class HTTPSRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        require(urlsplit(newurl).scheme == 'https', 'release download attempted a non-HTTPS redirect')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def request_json(url, accept='application/vnd.github+json'):
    # URLs are constructed here, never taken from manifest fields. No bearer
    # token is needed for this public repository or forwarded to asset storage.
    request = Request(url, headers={
        'Accept': accept,
        'User-Agent': 'tg-vault-release-installer',
        'X-GitHub-Api-Version': '2022-11-28',
    })
    try:
        with build_opener(HTTPSRedirects()).open(request, timeout=30) as response:
            require(response.status == 200, 'unexpected GitHub HTTP status')
            data = response.read(MAX_BYTES + 1)
    except HTTPError as error:
        raise ReleaseError('GitHub request failed (HTTP %d); keep the current deployment and retry later' % error.code) from None
    except (URLError, TimeoutError, OSError):
        raise ReleaseError('GitHub request failed; keep the current deployment and retry later') from None
    require(len(data) <= MAX_BYTES, 'GitHub response exceeds size limit')
    return parse_json(data)


def validate_manifest(manifest, expected_tag=None):
    strict_object(manifest, (
        'schema_version', 'repository', 'tag', 'version', 'revision',
        'run_id', 'run_attempt', 'platforms', 'images',
    ), 'manifest')
    require(type(manifest['schema_version']) is int and manifest['schema_version'] == 1,
            'unsupported manifest schema_version')
    require(manifest['repository'] == REPOSITORY, 'manifest repository mismatch')
    tag = manifest['tag']
    require(type(tag) is str and TAG.fullmatch(tag), 'invalid stable release tag')
    require(expected_tag is None or tag == expected_tag, 'manifest does not belong to the selected release')
    require(manifest['version'] == tag[1:], 'manifest version does not match its tag')
    require(type(manifest['revision']) is str and REVISION.fullmatch(manifest['revision']), 'invalid source revision')
    for key in ('run_id', 'run_attempt'):
        require(type(manifest[key]) is str and POSITIVE.fullmatch(manifest[key]), 'invalid ' + key)
    platforms = manifest['platforms']
    require(type(platforms) is list and len(platforms) == 2
            and all(type(item) is str for item in platforms) and set(platforms) == PLATFORMS,
            'manifest must contain exactly linux/amd64 and linux/arm64')
    strict_object(manifest['images'], ('backend', 'frontend'), 'images')
    for service in ('backend', 'frontend'):
        item = manifest['images'][service]
        strict_object(item, ('repository', 'digest'), service + ' image')
        require(item['repository'] == 'ghcr.io/' + REPOSITORY + '-' + service,
                service + ' image repository mismatch')
        require(type(item['digest']) is str and DIGEST.fullmatch(item['digest']), 'invalid ' + service + ' digest')
    return manifest


def image_ref(manifest, service):
    item = manifest['images'][service]
    return item['repository'] + '@' + item['digest']


def tag_revision(tag):
    result = request_json(API + '/git/ref/tags/' + quote(tag, safe=''))
    for _depth in range(6):
        require(type(result) is dict and type(result.get('object')) is dict, 'invalid Git tag response')
        obj = result['object']
        sha = obj.get('sha')
        require(type(sha) is str and REVISION.fullmatch(sha), 'invalid Git tag object SHA')
        if obj.get('type') == 'commit':
            return sha
        require(obj.get('type') == 'tag', 'release tag does not point to a commit')
        result = request_json(API + '/git/tags/' + sha)
    raise ReleaseError('excessively nested annotated release tag')


def resolve_release():
    # Exactly one latest lookup: all following operations use this release's
    # asset ID and tag, even if a newer release appears while we are installing.
    release = request_json(API + '/releases/latest')
    require(type(release) is dict, 'invalid GitHub release response')
    require(type(release.get('id')) is int and release['id'] > 0, 'invalid release ID')
    require(release.get('draft') is False and release.get('prerelease') is False
            and type(release.get('published_at')) is str and bool(release['published_at']),
            'selected release is not a published stable release')
    tag = release.get('tag_name')
    require(type(tag) is str and TAG.fullmatch(tag), 'selected release has an invalid stable tag')
    assets = release.get('assets')
    require(type(assets) is list and all(type(asset) is dict for asset in assets), 'invalid release assets')
    matches = [asset for asset in assets if asset.get('name') == MANIFEST_NAME]
    require(len(matches) <= 1, 'release has duplicate manifests')
    if matches:
        asset = matches[0]
        require(type(asset.get('id')) is int and asset['id'] > 0, 'invalid manifest asset ID')
        require(asset.get('state') == 'uploaded', 'release manifest upload is incomplete')
        require(type(asset.get('size')) is int and 0 < asset['size'] <= MAX_BYTES, 'invalid manifest asset size')
        manifest = validate_manifest(request_json(
            API + '/releases/assets/' + str(asset['id']), 'application/octet-stream'), tag)
    else:
        # One explicit, audited migration bridge. Missing assets for every
        # other release are a publication failure, never a reason to use main.
        require(tag == 'v3.1.0', 'published release is missing release-manifest.json; installation stopped')
        manifest = validate_manifest(read_json(Path(__file__).with_name('release-bootstrap.json')), tag)
        require(manifest['revision'] == '09c2457bd764932d66dad413ba25c6f1a992058b'
                and manifest['run_id'] == '46692526317' and manifest['run_attempt'] == '1',
                'historical bootstrap metadata mismatch')
        print('Using the audited v3.1.0 bootstrap image pair.', file=sys.stderr)
    require(tag_revision(tag) == manifest['revision'], 'release tag changed or disagrees with its image manifest')
    print('Selected published release id=%d tag=%s revision=%s' %
          (release['id'], tag, manifest['revision']), file=sys.stderr)
    return manifest


def verify_config(manifest, config):
    require(type(config) is dict and type(config.get('services')) is dict, 'invalid Compose configuration')
    for service in ('backend', 'frontend', 'db-migrate'):
        item = config['services'].get(service)
        expected = image_ref(manifest, 'backend' if service == 'db-migrate' else service)
        require(type(item) is dict and item.get('image') == expected,
                'Compose override changes the selected ' + service + ' image')


def verify_image(manifest, service, images):
    require(type(images) is list and len(images) == 1 and type(images[0]) is dict, 'invalid Docker image inspection')
    item = images[0]
    require(type(item.get('Config')) is dict, 'invalid image configuration')
    labels = item['Config'].get('Labels') or {}
    require(type(labels) is dict, 'invalid image labels')
    require(labels.get('org.opencontainers.image.revision') == manifest['revision'], service + ' revision mismatch')
    # Docker metadata versions normally omit v; historical source builds may
    # contain exactly one v. Do not accept arbitrary lstrip('v') normalization.
    require(labels.get('org.opencontainers.image.version') in (manifest['version'], manifest['tag']),
            service + ' version mismatch')
    require(labels.get('org.opencontainers.image.source') == SOURCE, service + ' source repository mismatch')
    digests = item.get('RepoDigests')
    require(type(digests) is list and image_ref(manifest, service) in digests, service + ' digest mismatch')
    require(item.get('Os') == 'linux' and 'linux/' + str(item.get('Architecture')) in PLATFORMS,
            service + ' image has an unsupported platform')


def persist_pins(manifest, path):
    # Reuse the existing safe dotenv parser/writer. Both keys are committed by
    # one atomic replace, only after the new application passed its health gate.
    spec = importlib.util.spec_from_file_location('tgvault_install_config', Path(__file__).with_name('install-config.py'))
    config = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = config
    spec.loader.exec_module(config)
    lines = config.load_lines(path)
    newline = '\r\n' if any(line.raw.endswith('\r\n') for line in lines) else '\n'
    content = ''.join(line.raw for line in lines if line.key not in PIN_KEYS)
    if content and not content.endswith('\n'):
        content += newline
    for key, service in zip(PIN_KEYS, ('backend', 'frontend')):
        content += key + '=' + image_ref(manifest, service) + newline
    config.write_lines(path, content)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('resolve')
    for command in ('validate', 'environment', 'verify-config'):
        sub.add_parser(command).add_argument('manifest', type=Path)
    inspect = sub.add_parser('verify-image')
    inspect.add_argument('manifest', type=Path)
    inspect.add_argument('service', choices=('backend', 'frontend'))
    persist = sub.add_parser('persist-pins')
    persist.add_argument('manifest', type=Path)
    persist.add_argument('env_file', type=Path)
    args = parser.parse_args()
    if args.command == 'resolve':
        print(json.dumps(resolve_release(), indent=2, sort_keys=True))
        return
    manifest = validate_manifest(read_json(args.manifest))
    if args.command == 'environment':
        for key, value in (
            ('RELEASE_REVISION', manifest['revision']), ('RELEASE_VERSION', manifest['tag']),
            (PIN_KEYS[0], image_ref(manifest, 'backend')), (PIN_KEYS[1], image_ref(manifest, 'frontend')),
        ):
            print(key + '=' + value)
    elif args.command == 'verify-config':
        verify_config(manifest, parse_json(sys.stdin.buffer.read(MAX_BYTES + 1)))
    elif args.command == 'verify-image':
        verify_image(manifest, args.service, parse_json(sys.stdin.buffer.read(MAX_BYTES + 1)))
    elif args.command == 'persist-pins':
        persist_pins(manifest, args.env_file)


if __name__ == '__main__':
    try:
        main()
    except (ReleaseError, OSError, ValueError) as error:
        print('Release verification failed: ' + str(error), file=sys.stderr)
        sys.exit(1)
