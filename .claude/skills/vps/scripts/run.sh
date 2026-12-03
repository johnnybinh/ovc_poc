#!/usr/bin/env bash
# Run a command on the VPS, or open an interactive shell with no args.
#   ./run.sh                        # interactive shell
#   ./run.sh 'kubectl get pods -A'  # run a command, print output
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_lib.sh"

if [[ $# -eq 0 ]]; then vps_ssh "$TARGET"
else vps_ssh "$TARGET" "$*"; fi
