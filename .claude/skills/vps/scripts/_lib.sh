#!/usr/bin/env bash
# Shared helpers: load VPS_* from the repo-root .env and wrap ssh/scp.
# Sourced by the other scripts; not meant to be run directly.
set -euo pipefail

LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# scripts -> vps -> skills -> .claude -> repo root
ENV_FILE="${VPS_ENV_FILE:-$LIB_DIR/../../../../.env}"
# CI passes VPS_* as environment variables and has no .env file.
if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
elif [[ -z "${VPS_HOST:-}" ]]; then
  echo "No .env at $ENV_FILE and VPS_HOST is not set (set VPS_ENV_FILE to override)." >&2
  exit 1
fi

: "${VPS_HOST:?VPS_HOST missing in .env}"
: "${VPS_USER:?VPS_USER missing in .env}"
VPS_PORT="${VPS_PORT:-22}"
TARGET="${VPS_USER}@${VPS_HOST}"
SSH_OPTS=(-p "$VPS_PORT" -o ConnectTimeout=10 -o ServerAliveInterval=30 -o ServerAliveCountMax=4)
SCP_OPTS=(-P "$VPS_PORT" -o ConnectTimeout=10 -o ServerAliveInterval=30 -o ServerAliveCountMax=4)

# Key auth first. Password via sshpass only when it is set AND sshpass exists;
# otherwise ssh prompts interactively.
use_pass() { [[ -n "${VPS_PASSWORD:-}" ]] && command -v sshpass >/dev/null 2>&1; }

vps_ssh() {
  if use_pass; then SSHPASS="$VPS_PASSWORD" sshpass -e ssh "${SSH_OPTS[@]}" "$@"
  else ssh "${SSH_OPTS[@]}" "$@"; fi
}

vps_scp() {
  if use_pass; then SSHPASS="$VPS_PASSWORD" sshpass -e scp "${SCP_OPTS[@]}" "$@"
  else scp "${SCP_OPTS[@]}" "$@"; fi
}

# Map an environment (dev|prod) to its namespace, which is also the Helm
# release name: ovc-server-dev / ovc-server-prod.
env_ns() {
  case "${1:-}" in
    dev|prod) echo "ovc-server-$1" ;;
    *) echo "environment must be 'dev' or 'prod' (got '${1:-}')" >&2; return 1 ;;
  esac
}
