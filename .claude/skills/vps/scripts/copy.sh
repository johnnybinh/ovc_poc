#!/usr/bin/env bash
# Copy files to/from the VPS (directories work too).
#   ./copy.sh up   ./local/file  /remote/path/
#   ./copy.sh down /remote/file  ./local/path/
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_lib.sh"

DIR="${1:-}"; SRC="${2:-}"; DST="${3:-}"
if [[ -z "$DIR" || -z "$SRC" || -z "$DST" ]]; then
  echo "usage: copy.sh up|down <src> <dst>" >&2; exit 1
fi
case "$DIR" in
  up)   vps_scp -r "$SRC" "${TARGET}:${DST}" ;;
  down) vps_scp -r "${TARGET}:${SRC}" "$DST" ;;
  *)    echo "first arg must be 'up' or 'down'" >&2; exit 1 ;;
esac
