#!/usr/bin/env bash
# Deploys the OVC server and its MongoDB to the VPS with Docker Compose.
#
#   ./deploy.sh                          reads .env, builds the image here and loads it on the VPS
#   ENV_FILE=.env.production ./deploy.sh
#
# With GHCR_USER and GHCR_TOKEN set (the GitHub workflow), it pulls the image CI built instead.
# Only the server keys (PORT, OVC_AUTHOR, MONGODB_URI) are copied to the VPS; VPS_* never leave this machine.
set -euo pipefail
cd "$(dirname "$0")"

# ---------------------------------------------------------------- config
ENV_FILE="${ENV_FILE:-.env}"
[[ -f "$ENV_FILE" ]] || { echo "deploy: env file not found: $ENV_FILE" >&2; exit 1; }

# KEY=value from ENV_FILE, read as text (not sourced, so "Name <email>" stays a value); env vars win
env_get() {
  local v="${!1:-}"
  [[ -n "$v" ]] || v=$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1)
  v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
  printf '%s' "$v"
}

# where to deploy (the workflow passes DEPLOY_*, .env has VPS_*)
HOST="${DEPLOY_HOST:-$(env_get VPS_HOST)}"
SSH_PORT="${DEPLOY_PORT:-$(env_get VPS_PORT)}"; SSH_PORT="${SSH_PORT:-22}"
SSH_USER="${DEPLOY_USER:-$(env_get VPS_USER)}"
DEPLOY_PATH="${DEPLOY_PATH:-$(env_get DEPLOY_PATH)}"; DEPLOY_PATH="${DEPLOY_PATH:-/opt/ovc}"
PASSWORD="$(env_get VPS_PASSWORD)"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-180}"

# what the server gets in its .env
PORT="$(env_get PORT)"; PORT="${PORT:-3000}"
OVC_AUTHOR="$(env_get OVC_AUTHOR)"
MONGODB_URI="$(env_get MONGODB_URI)"; MONGODB_URI="${MONGODB_URI:-mongodb://mongo:27017/ovc}"

fail() { echo "deploy: $*" >&2; exit 1; }
[[ -n "$HOST" && -n "$SSH_USER" ]] || fail "set VPS_HOST and VPS_USER in $ENV_FILE (or DEPLOY_HOST/DEPLOY_USER)"
[[ "$PORT" =~ ^[0-9]+$ ]] || fail "PORT must be a number: $PORT"
[[ "$SSH_PORT" =~ ^[0-9]+$ ]] || fail "VPS_PORT must be a number: $SSH_PORT"

# ---------------------------------------------------------------- ssh
# one shared connection for every step, so a password is sent (or typed) once
CTL="/tmp/ovc-deploy-$$"
SSH_OPTS=(-p "$SSH_PORT" -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new
  -o ControlMaster=auto -o "ControlPath=$CTL" -o ControlPersist=300)
SSH=(ssh "${SSH_OPTS[@]}" "$SSH_USER@$HOST")
if [[ -n "$PASSWORD" ]] && command -v sshpass >/dev/null; then
  export SSHPASS="$PASSWORD" # sshpass -e reads it from the environment, never from argv
  SSH=(sshpass -e "${SSH[@]}")
elif [[ -n "$PASSWORD" ]]; then
  echo "deploy: sshpass is not installed, so type the VPS password once when ssh asks (brew install sshpass to skip this)"
fi

RPATH=$(printf '%q' "$DEPLOY_PATH")
remote() { "${SSH[@]}" "cd $RPATH && $1"; }

cleanup() {
  if [[ -n "${GHCR_TOKEN:-}" ]]; then "${SSH[@]}" "docker logout ghcr.io >/dev/null 2>&1 || true" || true; fi
  ssh -o "ControlPath=$CTL" -O exit "$SSH_USER@$HOST" 2>/dev/null || true
}
trap cleanup EXIT

# ---------------------------------------------------------------- 1. preflight
echo "==> $SSH_USER@$HOST:$SSH_PORT -> $DEPLOY_PATH"
"${SSH[@]}" true || fail "cannot reach $SSH_USER@$HOST on port $SSH_PORT"
"${SSH[@]}" "docker compose version >/dev/null 2>&1" || fail "Docker with the compose plugin is not installed on the VPS"

# ---------------------------------------------------------------- 2. compose file and server .env
"${SSH[@]}" "mkdir -p $RPATH"
"${SSH[@]}" "cat > $RPATH/docker-compose.yml" < docker-compose.yml
printf 'PORT=%s\nOVC_AUTHOR=%s\nMONGODB_URI=%s\n' "$PORT" "$OVC_AUTHOR" "$MONGODB_URI" |
  "${SSH[@]}" "umask 077 && cat > $RPATH/.env"

# ---------------------------------------------------------------- 3. image
if [[ -n "${GHCR_USER:-}" && -n "${GHCR_TOKEN:-}" ]]; then
  echo "==> pulling images from GHCR"
  printf '%s' "$GHCR_TOKEN" | "${SSH[@]}" "docker login ghcr.io -u $(printf '%q' "$GHCR_USER") --password-stdin" >/dev/null
  remote "docker compose pull"
else
  # build here for the VPS's CPU, then stream the image over ssh: the VPS needs no source and no registry
  case "$("${SSH[@]}" "uname -m")" in
    x86_64 | amd64) PLATFORM=linux/amd64 ;;
    aarch64 | arm64) PLATFORM=linux/arm64 ;;
    *) fail "unsupported VPS architecture" ;;
  esac
  IMAGE=$(sed -n 's/^ *image: *\(ghcr\.io[^ ]*\).*/\1/p' docker-compose.yml | head -n 1)
  [[ -n "$IMAGE" ]] || fail "no ghcr.io server image in docker-compose.yml"
  echo "==> building $IMAGE for $PLATFORM"
  docker build --platform "$PLATFORM" -f server/Dockerfile -t "$IMAGE" .
  echo "==> sending the image to the VPS"
  docker save "$IMAGE" | gzip | "${SSH[@]}" "gunzip | docker load"
  remote "docker compose pull mongo"
fi

# ---------------------------------------------------------------- 4. start (no database migration needed)
remote "docker compose up -d --remove-orphans"

# ---------------------------------------------------------------- 5. wait until server and mongo are healthy
deadline=$((SECONDS + HEALTH_TIMEOUT))
while :; do
  states=$(remote "docker compose ps --format '{{.Service}} {{.Health}}'")
  unhealthy=$(awk '$2 != "healthy" {print $1}' <<<"$states")
  [[ -n "$states" && -z "$unhealthy" ]] && break
  if ((SECONDS >= deadline)); then
    echo "deploy: not healthy after ${HEALTH_TIMEOUT}s: ${unhealthy:-no containers}" >&2
    for s in $unhealthy; do remote "docker compose logs --tail 50 $s" >&2 || true; done
    exit 1
  fi
  sleep 3
done

# ---------------------------------------------------------------- 6. tidy up and report
remote "docker image prune -f" >/dev/null
echo "Deployed commit: ${GITHUB_SHA:-$(git rev-parse --short HEAD 2>/dev/null || echo unknown)}"
remote "docker compose ps"
echo
echo "The server listens on 127.0.0.1:$PORT on the VPS. Reach it from your machine with:"
echo "  ssh -p $SSH_PORT -N -L $PORT:127.0.0.1:$PORT $SSH_USER@$HOST"
echo "Create users and repos with:"
echo "  ssh -p $SSH_PORT $SSH_USER@$HOST 'cd $DEPLOY_PATH && docker compose exec server bun src/admin.ts user add <name>'"
