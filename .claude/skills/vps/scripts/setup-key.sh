#!/usr/bin/env bash
# One-time: install your SSH public key on the VPS so later connections are
# passwordless. ssh-copy-id prompts for the password once; it is never printed.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_lib.sh"

KEY="${HOME}/.ssh/id_ed25519"
if [[ ! -f "$KEY" ]]; then
  echo "No SSH key at $KEY, generating one."
  ssh-keygen -t ed25519 -f "$KEY" -N "" -C "vps-skill"
fi

echo "Installing public key on ${TARGET} (port ${VPS_PORT}). Enter the VPS password when asked."
ssh-copy-id -i "${KEY}.pub" -p "$VPS_PORT" "$TARGET"
echo "Done. Test: .claude/skills/vps/scripts/run.sh 'hostname && uptime'"
echo "You can now blank VPS_PASSWORD in .env."
