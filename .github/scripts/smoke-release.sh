#!/usr/bin/env bash
# Exercise a verified release pair against a new disposable database. This never
# reads the deployment .env, uses Compose's production names, or exposes ports.
set +x
set -Eeuo pipefail
umask 077

if [[ $# -ne 2 ]]; then
  echo 'Usage: smoke-release.sh MANIFEST_PATH|--local linux/amd64|linux/arm64' >&2
  exit 2
fi
manifest=$1
platform=$2
case "$platform" in linux/amd64|linux/arm64) ;; *) echo 'Unsupported platform' >&2; exit 2 ;; esac
for executable in docker python3 timeout; do command -v "$executable" >/dev/null; done
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
run_key=$(python3 -c 'import secrets; print(secrets.token_hex(8))')
prefix="tgv-release-smoke-$run_key"
label="io.tg-vault.release-smoke=$run_key"
log_root=${SMOKE_LOG_DIR:-${RUNNER_TEMP:-/tmp}/tg-vault-release-smoke-${platform//\//-}}
mkdir -p -- "$log_root/$run_key"
log_dir=$(cd -- "$log_root/$run_key" && pwd)
private_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/tgv-release-private.XXXXXXXX")
network="$prefix-network"
pg_volume="$prefix-postgres-data"
app_volume="$prefix-app-data"
postgres="$prefix-postgres"
backend="$prefix-backend"
frontend="$prefix-frontend"
migrate="$prefix-migrate"
check="$prefix-check"
postgres_image='postgres@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685'

cleanup() {
  local original_status=$1 cleanup_failed=0 owner remaining name
  trap - EXIT INT TERM
  set +e
  # Only inspect State, never Config.Env, and only remove our labelled resources.
  for name in "$frontend" "$backend" "$migrate" "$check" "$postgres"; do
    owner=$(timeout 10s docker container inspect --format '{{ index .Config.Labels "io.tg-vault.release-smoke" }}' "$name" 2>/dev/null)
    if [[ "$owner" == "$run_key" ]]; then
      timeout 10s docker logs "$name" > "$log_dir/$name.log" 2>&1
      timeout 10s docker container inspect --format '{{json .State}}' "$name" > "$log_dir/$name-state.json" 2>/dev/null
      timeout 15s docker rm --force "$name" >/dev/null 2>&1 || cleanup_failed=1
    fi
  done
  owner=$(timeout 10s docker network inspect --format '{{ index .Labels "io.tg-vault.release-smoke" }}' "$network" 2>/dev/null)
  if [[ "$owner" == "$run_key" ]]; then
    timeout 15s docker network rm "$network" >/dev/null 2>&1 || cleanup_failed=1
  fi
  for name in "$pg_volume" "$app_volume"; do
    owner=$(timeout 10s docker volume inspect --format '{{ index .Labels "io.tg-vault.release-smoke" }}' "$name" 2>/dev/null)
    if [[ "$owner" == "$run_key" ]]; then
      timeout 15s docker volume rm "$name" >/dev/null 2>&1 || cleanup_failed=1
    fi
  done
  remaining=$(timeout 10s docker container ls --all --filter "label=$label" --format '{{.Names}}') || cleanup_failed=1
  [[ -z "$remaining" ]] || cleanup_failed=1
  remaining=$(timeout 10s docker network ls --filter "label=$label" --format '{{.Name}}') || cleanup_failed=1
  [[ -z "$remaining" ]] || cleanup_failed=1
  remaining=$(timeout 10s docker volume ls --filter "label=$label" --format '{{.Name}}') || cleanup_failed=1
  [[ -z "$remaining" ]] || cleanup_failed=1
  [[ "$original_status" -ne 0 || "$cleanup_failed" -eq 0 ]] || original_status=1
  # Synthetic credentials are still redacted; private env files are never assets.
  python3 - "$private_dir" "$log_dir" "$platform" "$original_status" "$cleanup_failed" <<'PY'
import datetime, json, pathlib, sys
private, logs = map(pathlib.Path, sys.argv[1:3])
values = set()
for path in private.glob('*.env'):
    for line in path.read_text().splitlines():
        key, _, value = line.partition('=')
        if value and (key.endswith('SECRET') or 'PASSWORD' in key or key == 'DATABASE_URL'):
            values.add(value)
for path in logs.iterdir():
    if path.is_file():
        content = path.read_text(encoding='utf-8', errors='replace')
        for value in sorted(values, key=len, reverse=True):
            content = content.replace(value, '[REDACTED]')
        path.write_text(content, encoding='utf-8')
(logs / 'result.json').write_text(json.dumps({
    'platform': sys.argv[3], 'exit_code': int(sys.argv[4]),
    'cleanup_confirmed': sys.argv[5] == '0',
    'completed_at': datetime.datetime.now(datetime.timezone.utc).isoformat(),
}, indent=2) + '\n')
PY
  if [[ $? -ne 0 ]]; then
    original_status=1
    # This is a newly created per-run directory, not the caller's artifact root.
    rm -rf -- "$log_dir"
    echo 'Could not sanitize smoke logs; logs were removed.' >&2
  fi
  rm -rf -- "$private_dir"
  if [[ "$original_status" -eq 0 ]]; then
    echo "Release pair smoke passed for $platform; logs: $log_dir"
  else
    echo "Release pair smoke failed for $platform; logs: $log_dir" >&2
  fi
  exit "$original_status"
}
trap 'cleanup $?' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ "$manifest" == --local ]]; then
  # The unprivileged branch build has no registry manifest yet.
  version=$SOURCE_VERSION
  backend_image=tg-vault-backend:ci
  frontend_image=tg-vault-frontend:ci
  local_image_id() {
    local identity
    identity=$(docker image inspect "$1" --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "org.opencontainers.image.version"}}')
    [[ "$identity" == "$platform $SOURCE_REVISION $version" ]] || { echo "Unexpected CI image: $1" >&2; return 1; }
    docker image inspect "$1" --format '{{.Id}}'
  }
  backend_id=$(local_image_id "$backend_image")
  frontend_id=$(local_image_id "$frontend_image")
else
  python3 "$script_dir/check-images.py" --manifest "$manifest" --platform "$platform" > "$log_dir/image-check.json"
  fields_text=$(python3 - "$log_dir/image-check.json" "$platform" <<'PY'
import json, sys
report = json.load(open(sys.argv[1], encoding='utf-8'))
assert report['verified'] is True
for component in ('backend', 'frontend'):
    print(report['images'][component]['platforms'][sys.argv[2]]['reference'])
for component in ('backend', 'frontend'):
    print(report['images'][component]['platforms'][sys.argv[2]]['image_id'])
print(report['version'])
PY
  )
  mapfile -t fields <<< "$fields_text"
  [[ ${#fields[@]} -eq 5 ]]
  backend_image=${fields[0]}
  frontend_image=${fields[1]}
  backend_id=${fields[2]}
  frontend_id=${fields[3]}
  version=${fields[4]}
fi

python3 - "$private_dir" <<'PY'
import pathlib, secrets, sys
directory = pathlib.Path(sys.argv[1])
password = secrets.token_hex(24)
(directory / 'postgres.env').write_text(
    'POSTGRES_USER=tgvault_ci\nPOSTGRES_DB=tgvault_ci\nPOSTGRES_PASSWORD=' + password + '\n')
(directory / 'backend.env').write_text('\n'.join([
    f'DATABASE_URL=postgresql://tgvault_ci:{password}@postgres:5432/tgvault_ci',
    'NODE_ENV=production', 'PORT=51947', 'TELEGRAM_REQUIRED=false',
    'TELEGRAM_BOT_TOKEN=', 'TELEGRAM_API_ID=', 'TELEGRAM_API_HASH=',
    'UPDATE_CHECK_ENABLED=false', 'CORS_ORIGIN=http://frontend',
    'SESSION_SECRET=' + secrets.token_hex(32),
    'STORAGE_CREDENTIALS_SECRET=' + secrets.token_hex(32),
    'TG_VAULT_SECRET_DIR=/data/secrets', 'UPLOAD_DIR=/data/uploads',
    'THUMBNAIL_DIR=/data/thumbnails', 'PREVIEW_DIR=/data/previews',
    'CHUNK_DIR=/data/chunks', 'COOKIE_SECURE=false', 'LOG_LEVEL=info',
    'DB_MIGRATION_LOCK_TIMEOUT_MS=10000', 'DB_MIGRATION_STATEMENT_TIMEOUT_MS=120000',
]) + '\n')
PY

timeout 600s docker pull --quiet --platform "$platform" "$postgres_image" > "$log_dir/postgres-pull.log" 2>&1
docker network create --driver bridge --internal --label "$label" "$network" > "$log_dir/network.log"
docker volume create --label "$label" "$pg_volume" > "$log_dir/volumes.log"
docker volume create --label "$label" "$app_volume" >> "$log_dir/volumes.log"
docker run --detach --pull=never --platform "$platform" --name "$postgres" \
  --label "$label" --network "$network" --network-alias postgres \
  --env-file "$private_dir/postgres.env" --mount "type=volume,src=$pg_volume,dst=/var/lib/postgresql/data" \
  "$postgres_image" > "$log_dir/postgres-start.log" 2>&1

deadline=$((SECONDS + 180))
until timeout 10s docker exec "$postgres" pg_isready -h 127.0.0.1 -U tgvault_ci -d tgvault_ci > "$log_dir/postgres-ready.log" 2>&1; do
  [[ $(docker container inspect --format '{{.State.Running}}' "$postgres") == true ]]
  if (( SECONDS >= deadline )); then echo 'Disposable PostgreSQL did not become ready' >&2; exit 1; fi
  sleep 2
done

# Mirror production's separate migration job before starting the API process.
timeout 300s docker run --pull=never --platform "$platform" --name "$migrate" \
  --label "$label" --network "$network" --env-file "$private_dir/backend.env" \
  "$backend_image" node dist/scripts/database.js migrate > "$log_dir/migrate.log" 2>&1
timeout 120s docker run --pull=never --platform "$platform" --name "$check" \
  --label "$label" --network "$network" --env-file "$private_dir/backend.env" \
  "$backend_image" node dist/scripts/database.js check > "$log_dir/check.log" 2>&1
# Re-running the same migration command must be harmless for the current schema.
timeout 120s docker start --attach "$migrate" > "$log_dir/migrate-repeat.log" 2>&1
[[ $(docker container inspect --format '{{.State.ExitCode}}' "$migrate") == 0 ]]

docker run --detach --pull=never --platform "$platform" --name "$backend" \
  --label "$label" --network "$network" --network-alias backend \
  --env-file "$private_dir/backend.env" --mount "type=volume,src=$app_volume,dst=/data" \
  "$backend_image" > "$log_dir/backend-start.log" 2>&1
[[ $(docker container inspect --format '{{.Image}}' "$backend") == "$backend_id" ]]

ready_script='fetch("http://127.0.0.1:51947/readyz",{signal:AbortSignal.timeout(5000)}).then(async r=>{const b=await r.json();if(r.status!==200||b.status!=="ready"||b.components?.dependencies?.ready!==true||b.components?.telegramBot?.configured!==false)throw Error("Backend dependencies are not ready");console.log(JSON.stringify(b))}).catch(e=>{console.error(e.message);process.exit(1)})'
deadline=$((SECONDS + 240))
until timeout 15s docker exec "$backend" node -e "$ready_script" > "$log_dir/readiness.json" 2>&1; do
  [[ $(docker container inspect --format '{{.State.Running}}' "$backend") == true ]]
  if (( SECONDS >= deadline )); then echo 'Backend did not become ready' >&2; exit 1; fi
  sleep 2
done
timeout 120s docker exec "$backend" node dist/scripts/database.js check > "$log_dir/running-schema-check.log" 2>&1

docker run --detach --pull=never --platform "$platform" --name "$frontend" \
  --label "$label" --network "$network" --network-alias frontend \
  --env PORT=51947 --env VITE_API_URL= "$frontend_image" > "$log_dir/frontend-start.log" 2>&1
[[ $(docker container inspect --format '{{.Image}}' "$frontend") == "$frontend_id" ]]
deadline=$((SECONDS + 120))
until timeout 15s docker exec "$backend" node -e 'fetch("http://frontend/",{signal:AbortSignal.timeout(5000)}).then(r=>{if(r.status!==200)process.exit(1)}).catch(()=>process.exit(1))' > "$log_dir/frontend-ready.log" 2>&1; do
  [[ $(docker container inspect --format '{{.State.Running}}' "$frontend") == true ]]
  if (( SECONDS >= deadline )); then echo 'Frontend did not become ready' >&2; exit 1; fi
  sleep 2
done

# The HTTP client runs in the same isolated network. Nothing binds a host port.
timeout 90s docker exec --interactive "$backend" node --input-type=module - "$version" > "$log_dir/http-smoke.json" 2>&1 <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';

const version = JSON.parse(fs.readFileSync('/app/package.json', 'utf8')).version;
assert.equal(version, process.argv[2], 'Backend package version must equal the release version');
async function request(url, status = 200) {
  const result = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
  assert.equal(result.status, status, `${url} returned an unexpected status`);
  return result;
}
async function json(url, status = 200) {
  const result = await request(url, status);
  assert.match(result.headers.get('content-type') || '', /application\/json/i);
  return result.json();
}
const readiness = await json('http://127.0.0.1:51947/deepz');
assert.equal(readiness.status, 'ready');
assert.equal(readiness.components.dependencies.ready, true);
assert.equal(readiness.components.telegramBot.configured, false);
assert.equal(readiness.components.telegramBot.required, false);

const shellResponse = await request('http://frontend/');
assert.match(shellResponse.headers.get('content-type') || '', /text\/html/i);
const html = await shellResponse.text();
assert.match(html, /<title>TG Vault<\/title>/);
assert.match(html, /id=["']root["']/);
const script = html.match(/<script\b[^>]*\bsrc=["'](\/assets\/[^"']+\.js)["']/i);
assert.ok(script, 'The built frontend module script is missing');
const asset = await request(new URL(script[1], 'http://frontend'));
assert.match(asset.headers.get('content-type') || '', /(?:javascript|ecmascript)/i);
assert.ok((await asset.text()).length > 32, 'Frontend JavaScript asset is empty');
const runtime = await request('http://frontend/runtime-config.js');
assert.match(runtime.headers.get('cache-control') || '', /no-store/);
assert.match(await runtime.text(), /^window\.__TG_VAULT_CONFIG__\s*=\s*\{\s*API_URL:\s*""\s*\};\s*$/);

const direct = await json('http://127.0.0.1:51947/api/auth/status');
const proxied = await json('http://frontend/api/auth/status');
assert.deepEqual(proxied, direct, 'Frontend API proxy must reach this backend/database');
const initialStatus = { setupRequired: true, passwordRequired: true, telegramPinRequired: false };
// The v3.1.0 bootstrap pair predates the explicit session flag.
if (version !== '3.1.0') initialStatus.authenticated = false;
assert.deepEqual(proxied, initialStatus);
const unauthenticated = await json('http://frontend/api/auth/verify', 428);
assert.equal(unauthenticated.valid, false);
assert.equal(unauthenticated.setupRequired, true);
assert.equal((await json('http://frontend/health')).status, 'ok');
console.log(JSON.stringify({ passed: true, version, dependencyReadiness: true,
  frontendShell: true, frontendAsset: script[1], runtimeApi: 'same-origin',
  apiProxy: true, emptyDatabaseAuthentication: true }, null, 2));
JS
