#!/usr/bin/env bash
# Roll an ovc environment's Helm release back to a previous revision.
#   ./rollback.sh dev          # ovc-server-dev, previous revision
#   ./rollback.sh prod 7       # revision 7 (see status.sh for history)
# Only Kubernetes objects roll back; MongoDB data and MinIO objects do not.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_lib.sh"

NS="$(env_ns "${1:-}")" || { echo "usage: rollback.sh dev|prod [revision]" >&2; exit 1; }
REV="${2:-}"
[[ -z "$REV" || "$REV" =~ ^[0-9]+$ ]] || { echo "revision must be a number" >&2; exit 1; }
vps_ssh "$TARGET" "helm -n '$NS' rollback '$NS' ${REV} --wait --timeout 5m && kubectl -n '$NS' rollout status deploy/ovc-api --timeout=3m"
