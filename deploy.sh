#!/usr/bin/env bash
# Deploys the `latest` images to the server with Docker Compose.
# Usage: DEPLOY_HOST=... DEPLOY_USER=... DEPLOY_PATH=... GHCR_USER=... GHCR_TOKEN=... ./deploy.sh
# ENV_FILE defaults to .env.production. No secrets live in this file.
set -euo pipefail

cd "$(dirname "$0")"
ENV_FILE="${ENV_FILE:-.env.production}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-120}"
REQUIRED_ENV_KEYS=(PORT)   # values that must be non-empty in ENV_FILE

fail() { echo "deploy: $*" >&2; exit 1; }

# 1. preflight
missing=()
for v in DEPLOY_HOST DEPLOY_USER DEPLOY_PATH GHCR_USER GHCR_TOKEN; do
  [[ -n "${!v:-}" ]] || missing+=("$v")
done
((${#missing[@]} == 0)) || fail "missing environment variables: ${missing[*]}"
[[ -f "$ENV_FILE" ]] || fail "env file not found: $ENV_FILE"
for k in "${REQUIRED_ENV_KEYS[@]}"; do
  grep -Eq "^${k}=.+" "$ENV_FILE" || fail "$ENV_FILE: $k is missing or empty"
done

TARGET="${DEPLOY_USER}@${DEPLOY_HOST}"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 "$TARGET")
"${SSH[@]}" true || fail "cannot reach $TARGET over SSH"

# quote the path once for use inside remote commands
RPATH=$(printf '%q' "$DEPLOY_PATH")
remote() { "${SSH[@]}" "cd $RPATH && $1"; }

# 2. upload compose file and env file
"${SSH[@]}" "mkdir -p $RPATH"
"${SSH[@]}" "cat > $RPATH/docker-compose.yml" < docker-compose.yml
"${SSH[@]}" "umask 077 && cat > $RPATH/.env && chmod 600 $RPATH/.env" < "$ENV_FILE"

# 8. always log out of the registry on the server, also on failure
cleanup() { "${SSH[@]}" "docker logout ghcr.io >/dev/null 2>&1 || true" || true; }
trap cleanup EXIT

# 3. registry login, token over stdin
printf '%s' "$GHCR_TOKEN" | "${SSH[@]}" "docker login ghcr.io -u $(printf '%q' "$GHCR_USER") --password-stdin" >/dev/null

# 4. pull the new images (without this the server keeps its old copy of latest)
remote "docker compose pull"

# 5. no database, so no migration step

# 6. start the new version
remote "docker compose up -d --remove-orphans"

# 7. wait for every service to be healthy
deadline=$((SECONDS + HEALTH_TIMEOUT))
while :; do
  states=$(remote "docker compose ps --format '{{.Service}} {{.Health}}'")
  unhealthy=$(awk '$2 != "healthy" {print $1}' <<<"$states")
  [[ -z "$unhealthy" ]] && break
  if ((SECONDS >= deadline)); then
    echo "deploy: not healthy after ${HEALTH_TIMEOUT}s: $unhealthy" >&2
    for s in $unhealthy; do remote "docker compose logs --tail 50 $s" >&2 || true; done
    exit 1
  fi
  sleep 3
done

# 9. drop images left behind by the overwritten latest tag
remote "docker image prune -f" >/dev/null

# 10. report
echo "Deployed commit: ${GITHUB_SHA:-$(git rev-parse HEAD 2>/dev/null || echo unknown)}"
remote "docker compose ps"
