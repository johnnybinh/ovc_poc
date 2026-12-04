# CI/CD

Workflow: [`.github/workflows/ci-cd.yml`](../.github/workflows/ci-cd.yml). Runs on GitHub-hosted runners. Nothing is installed on the VPS.

| Event | Jobs |
|---|---|
| Pull request, push to `main` | `client`, `server`, `web`, `chart` (tests only) |
| Push a tag `v*` (e.g. `v0.3.0`) | the four tests → `deploy-dev`, image tag = the git tag |
| Actions → ci-cd → Run workflow | the four tests → `deploy-dev`, image tag = `<UTC date>-<commit>` |

Only **dev** is deployed by CI for now. Prod is deployed by hand: `.claude/skills/vps/scripts/deploy.sh prod`.
A GitHub release (`release.yml`) creates a `v*` tag too, so publishing a release also deploys dev.

What each job checks:

- **client**: `bun check` and `bun test`, with libfuse so the mount tests build fuse-native. It also imports the daemon's modules under Node, because Node is stricter than Bun about import cycles.
- **server**: `bun test` against a throwaway MongoDB and MinIO started inside the job.
- **web**: `npm ci`, `tsc --noEmit` and `next build`.
- **chart**: `helm lint` and `helm template` with the dev and prod values.

Each deploy job SSHes to the VPS and runs [`.claude/skills/vps/scripts/deploy.sh`](../.claude/skills/vps/scripts/deploy.sh), the same script used by hand:
- It uploads the source, builds both images on the VPS, pushes them to `localhost:30500`, then runs `helm upgrade --atomic`. If the new pods don't become Ready, helm puts the previous version back.
- Deploys of one environment never overlap.

Pull requests from forks get no secrets and never deploy.

## One-time setup

You need admin on `shooting-star-studio/ovc_cli` for the GitHub steps. Run everything from the repo root on a machine that can already reach the VPS (it has the `.env` with `VPS_*`).

### 1. A deploy key just for GitHub

Use a separate key so it can be revoked without touching your own:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/ovc_github_deploy -N "" -C ovc-github-deploy
```

```bash
(set -a; source .env; ssh-copy-id -i ~/.ssh/ovc_github_deploy.pub -p "${VPS_PORT:-22}" "$VPS_USER@$VPS_HOST")
```

### 2. Secrets

These commands read the values from files or `.env`, so none of them is printed:

```bash
gh secret set VPS_SSH_KEY < ~/.ssh/ovc_github_deploy
```

```bash
(set -a; source .env; ssh-keyscan -p "${VPS_PORT:-22}" "$VPS_HOST" 2>/dev/null | gh secret set VPS_KNOWN_HOSTS)
```

```bash
(set -a; source .env; printf %s "$VPS_HOST" | gh secret set VPS_HOST; printf %s "$VPS_USER" | gh secret set VPS_USER)
```

Only if SSH is not on port 22:

```bash
(set -a; source .env; gh variable set VPS_PORT --body "${VPS_PORT:-22}")
```

### 3. Environment

Create the `dev` environment (no reviewers, no branch rule, so tags can deploy to it):

```bash
gh api -X PUT repos/shooting-star-studio/ovc_cli/environments/dev >/dev/null
```

### 4. Files the workflow needs in git

`.claude/skills/vps/` (the deploy scripts), `deploy/`, `Dockerfile.server`, `Dockerfile.web`, `.dockerignore`, `web/`, `server/` and `client/`. Never commit `.env`; `.gitignore` already excludes it.

## Day to day

- **Deploy dev:** tag the commit and push the tag:
  ```bash
  git tag v0.3.0 && git push origin v0.3.0
  ```
  The run shows under Actions → ci-cd. If a test fails, nothing is deployed.
- **Redeploy without a new tag:** Actions → ci-cd → Run workflow.
- **Roll back:**
  ```bash
  .claude/skills/vps/scripts/rollback.sh dev
  ```
  or rerun an older tag's deploy job.

## Security notes

- `VPS_USER` is the account `deploy.sh` already uses (root on the shared host). Anyone who can push a `v*` tag can deploy dev and so run commands there. Protect `main` (require a pull request) and limit who may create `v*` tags (Settings → Rules → Rulesets → tag rule).
- To revoke CI access, delete the `ovc-github-deploy` line from the VPS user's `~/.ssh/authorized_keys` and delete the `VPS_SSH_KEY` secret.
