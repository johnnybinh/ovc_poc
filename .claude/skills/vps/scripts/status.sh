#!/usr/bin/env bash
# Show one ovc environment on the cluster: helm release, pods, ingress, backups,
# and the last log lines of ovc-api and web.
#   ./status.sh dev            # namespace ovc-server-dev
#   ./status.sh prod 200       # last 200 log lines (default 50)
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_lib.sh"

NS="$(env_ns "${1:-dev}")"
LINES="${2:-50}"
[[ "$LINES" =~ ^[0-9]+$ ]] || { echo "line count must be a number" >&2; exit 1; }
vps_ssh "$TARGET" "set -e
echo '== helm';    helm -n '$NS' list
echo '== history'; helm -n '$NS' history '$NS' --max 5 2>/dev/null || true
echo '== pods';    kubectl -n '$NS' get pods -o wide
echo '== ingress'; kubectl -n '$NS' get ingress 2>/dev/null || true
echo '== backup';  kubectl -n '$NS' get cronjob,jobs -l app.kubernetes.io/name=backup 2>/dev/null || true
echo '== logs ovc-api'; kubectl -n '$NS' logs deploy/ovc-api --tail='$LINES' 2>/dev/null || true
echo '== logs web';     kubectl -n '$NS' logs deploy/web --tail='$LINES' 2>/dev/null || true"
