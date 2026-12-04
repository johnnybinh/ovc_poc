# CI/CD

Workflow: [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml). Runs on GitHub-hosted runners. Nothing is installed on the VPS.

| Event | Jobs |
|---|---|
| Pull request | `client`, `server`, `web`, `chart` (tests only) |
| Push to `main` (merging a PR) | the four tests → `deploy-dev`, image tag `<UTC date>-<commit>` |
| Push a tag `v*` (e.g. `v0.3.0`) | the four tests → `deploy-prod`, image tag = the git tag. The tag must point at a commit on `main`. |
| Actions → deploy → Run workflow | the four tests → `deploy-dev` (redeploy without a new commit) |

So a commit reaches dev when it is merged, and prod only when you tag it.
A GitHub release (`release.yml`) creates a `v*` tag too, so publishing a CLI release also deploys prod.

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

GitHub names: `REGISTRY_SSH_KEY`, `REGISTRY_KNOWN_HOSTS`, `REGISTRY_HOST`, `REGISTRY_USER`, and variable `REGISTRY_PORT`. The workflow hands them to the scripts as `VPS_*`.

These commands read the values from files or `.env`, so none of them is printed:

```bash
gh secret set REGISTRY_SSH_KEY < ~/.ssh/ovc_github_deploy
```

```bash
(set -a; source .env; ssh-keyscan -p "${VPS_PORT:-22}" "$VPS_HOST" 2>/dev/null | gh secret set REGISTRY_KNOWN_HOSTS)
```

```bash
(set -a; source .env; printf %s "$VPS_HOST" | gh secret set REGISTRY_HOST; printf %s "$VPS_USER" | gh secret set REGISTRY_USER)
```

Only if SSH is not on port 22:

```bash
(set -a; source .env; gh variable set REGISTRY_PORT --body "${VPS_PORT:-22}")
```

### 3. Environments

GitHub creates `dev` and `prod` by itself the first time a deploy job uses them, so this step is optional and needs admin. Neither needs reviewers: merging is the gate for dev, the tag is the gate for prod. To create them ahead of time:

```bash
gh api -X PUT repos/shooting-star-studio/ovc_cli/environments/dev >/dev/null
```

```bash
gh api -X PUT repos/shooting-star-studio/ovc_cli/environments/prod >/dev/null
```

Optional, for a second gate before prod: Settings → Environments → `prod` → Required reviewers.

### After the first prod deploy

Prod has sign-up closed. Create the first account inside an api pod, then type the password when asked:

```bash
.claude/skills/vps/scripts/run.sh 'kubectl -n ovc-server-prod exec -it deploy/ovc-api -c api -- bun server/src/admin.ts create-user <username> <email>'
```

### 4. Files the workflow needs in git

`.claude/skills/vps/` (the deploy scripts), `deploy/`, `Dockerfile.server`, `Dockerfile.web`, `.dockerignore`, `web/`, `server/` and `client/`. Never commit `.env`; `.gitignore` already excludes it.

## Day to day

- **Dev:** merge a PR into `main`. Dev updates by itself.
- **Prod:** check the change on dev, then tag that commit on `main` and push the tag:
  ```bash
  git switch main && git pull && git tag v0.3.0 && git push origin v0.3.0
  ```
  The run shows under Actions → deploy. If a test fails, nothing is deployed.
- **Redeploy dev without a new commit:** Actions → deploy → Run workflow.
- **Roll back:**
  ```bash
  .claude/skills/vps/scripts/rollback.sh prod
  ```
  (or `dev`), or rerun an older tag's deploy job.

## Security notes

- `VPS_USER` is the account `deploy.sh` already uses (root on the shared host). Anyone who can merge to `main` or push a `v*` tag can deploy, and so run commands there. Protect `main` (require a pull request) and limit who may create `v*` tags (Settings → Rules → Rulesets → tag rule).
- To revoke CI access, delete the `ovc-github-deploy` line from the VPS user's `~/.ssh/authorized_keys` and delete the `REGISTRY_SSH_KEY` secret.
