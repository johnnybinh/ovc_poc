#!/usr/bin/env bash
# Reach an in-cluster ovc service from this machine without an ingress:
#   local:$LOCAL_PORT --ssh -L--> VPS:localhost:$MID_PORT --kubectl port-forward--> svc/<service>:3000
#   ./forward.sh dev                 # ovc-api of ovc-server-dev on local 3300
#   ./forward.sh dev web 3301        # the web UI on local 3301
# Then e.g.: ovc clone http://localhost:3300/<owner>/<repo> ~/work/repo   (Ctrl-C stops both hops)
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_lib.sh"

NS="$(env_ns "${1:-dev}")"
SVC="${2:-ovc-api}"
case "$SVC" in ovc-api|web) ;; *) echo "service must be ovc-api or web" >&2; exit 1 ;; esac
LOCAL_PORT="${3:-3300}"
MID_PORT=13300
echo "Forwarding localhost:${LOCAL_PORT} -> ${NS}/${SVC}:3000 (Ctrl-C to stop)"
vps_ssh -o ExitOnForwardFailure=yes -L "${LOCAL_PORT}:localhost:${MID_PORT}" "$TARGET" \
  "kubectl port-forward -n '${NS}' svc/${SVC} ${MID_PORT}:3000"
