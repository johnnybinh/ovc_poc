#!/usr/bin/env bash
# Build ovc-api and web from this folder and deploy one environment to the VPS cluster:
#   upload source -> docker build (ovc-server, ovc-web) -> push to the VPS registry
#   -> namespace + registry-pull -> helm upgrade --atomic -> health check
#
#   ./deploy.sh dev                                   # namespace/release ovc-server-dev
#   ./deploy.sh prod                                  # asks for confirmation
#   ./deploy.sh dev --set ingress.enabled=true        # extra args are passed to helm
#   TAG=v5 ./deploy.sh dev                            # choose the image tag yourself
#   CONFIRM_PROD=yes ./deploy.sh prod                 # skip the prompt (only when the user said so)
#
# If the new version fails to become Ready, helm (--atomic) puts the previous one back.
# MongoDB data (/mnt/ovc-server-<env>-mongo) and objects in MinIO are never touched.
# Needs Secret ovc-silo in the namespace first: see deploy/scripts/setup-silo.sh.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_lib.sh"

ENV_NAME="${1:-}"
NS="$(env_ns "$ENV_NAME")" || { echo "usage: deploy.sh dev|prod [helm args...]" >&2; exit 1; }
shift
TAG="${TAG:-$(date +%Y%m%d-%H%M%S)}"
REPO_ROOT="$(cd "$LIB_DIR/../../../.." && pwd)"
BUILD_DIR=/root/ovc-build
# Namespace to copy the registry pull secret from, the first time only.
PULL_SECRET_FROM="${PULL_SECRET_FROM:-ats-core-dev}"

if [[ "$ENV_NAME" == prod && "${CONFIRM_PROD:-}" != yes ]]; then
  read -r -p "Deploy tag $TAG to PRODUCTION ($NS)? Type 'prod' to continue: " answer
  [[ "$answer" == prod ]] || { echo "Aborted."; exit 1; }
fi

# What goes up: everything both Dockerfiles may need, nothing secret. web/ is
# optional (the Next.js app may not exist yet); its node_modules/.next stay here.
cd "$REPO_ROOT"
PATHS=()
for p in client/src client/package.json client/bun.lock server/src server/package.json server/bun.lock \
         Dockerfile.server Dockerfile.web .dockerignore Dockerfile.server.dockerignore Dockerfile.web.dockerignore \
         web deploy/helm; do
  [[ -e "$p" ]] && PATHS+=("$p")
done
BUILD_WEB=1
if [[ ! -f Dockerfile.web || ! -d web ]]; then
  BUILD_WEB=0
  echo "WARNING: Dockerfile.web or web/ missing; ovc-web will not be built." >&2
fi

echo "==> [1/6] Uploading source to the VPS"
COPYFILE_DISABLE=1 tar --no-xattrs -czf - \
    --exclude 'node_modules' --exclude '.next' --exclude '.env*' --exclude '.DS_Store' \
    "${PATHS[@]}" \
  | vps_ssh "$TARGET" "rm -rf '$BUILD_DIR' && mkdir -p '$BUILD_DIR' && tar xzf - -C '$BUILD_DIR'"

q() { printf '%q' "$1"; }
REMOTE="ENV_NAME=$(q "$ENV_NAME") NS=$(q "$NS") TAG=$(q "$TAG") BUILD_WEB=$(q "$BUILD_WEB")"
REMOTE+=" BUILD_DIR=$(q "$BUILD_DIR") PULL_SECRET_FROM=$(q "$PULL_SECRET_FROM") bash -s --"
for a in "$@"; do REMOTE+=" $(q "$a")"; done

vps_ssh "$TARGET" "$REMOTE" <<'REMOTE_SCRIPT'
set -euo pipefail
cd "$BUILD_DIR"
PUSH=localhost:30500
CHART=deploy/helm/ovc-server

echo "==> [2/6] Building images (tag $TAG)"
docker build -q -f Dockerfile.server -t "$PUSH/ovc-server:$TAG" . >/dev/null
echo "    ovc-server:$TAG built"
WEB_ARGS=()
if [[ "$BUILD_WEB" == 1 ]]; then
  docker build -q -f Dockerfile.web -t "$PUSH/ovc-web:$TAG" . >/dev/null
  echo "    ovc-web:$TAG built"
  WEB_ARGS=(--set "web.image.tag=$TAG")
else
  # Keep whatever web image is live; with none yet, leave web out of the release.
  live="$(kubectl -n "$NS" get deploy web -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null || true)"
  if [[ -n "$live" ]]; then
    echo "    ovc-web not built; keeping live image $live"
    WEB_ARGS=(--set "web.image.tag=${live##*:}")
  else
    echo "    ovc-web not built and none live; deploying without web"
    WEB_ARGS=(--set web.enabled=false)
  fi
fi

echo "==> [3/6] Pushing images to the VPS registry"
docker push -q "$PUSH/ovc-server:$TAG" >/dev/null
if [[ "$BUILD_WEB" == 1 ]]; then docker push -q "$PUSH/ovc-web:$TAG" >/dev/null; fi
echo "    pushed"

echo "==> [4/6] Preparing namespace $NS"
kubectl get namespace "$NS" >/dev/null 2>&1 || kubectl create namespace "$NS"
if ! kubectl -n "$NS" get secret registry-pull >/dev/null 2>&1; then
  echo "    creating registry-pull secret (copied from $PULL_SECRET_FROM)"
  tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
  kubectl -n "$PULL_SECRET_FROM" get secret registry-pull -o jsonpath='{.data.\.dockerconfigjson}' | base64 -d > "$tmp"
  kubectl -n "$NS" create secret generic registry-pull \
    --type=kubernetes.io/dockerconfigjson --from-file=.dockerconfigjson="$tmp" >/dev/null
fi
if ! kubectl -n "$NS" get secret ovc-silo >/dev/null 2>&1; then
  echo "ERROR: Secret ovc-silo is missing in $NS. Ask the MinIO admin to run the" >&2
  echo "       commands printed by deploy/scripts/setup-silo.sh, then deploy again." >&2
  exit 1
fi

echo "==> [5/6] helm upgrade --install $NS"
helm upgrade --install "$NS" "$CHART" -n "$NS" -f "$CHART/values-$ENV_NAME.yaml" \
  --set api.image.tag="$TAG" "${WEB_ARGS[@]}" \
  --atomic --wait --timeout 10m "$@" >/dev/null

echo "==> [6/6] Health check"
kubectl -n "$NS" rollout status statefulset/mongodb --timeout=2m >/dev/null
kubectl -n "$NS" rollout status deploy/ovc-api --timeout=2m >/dev/null
kubectl -n "$NS" exec deploy/ovc-api -c api -- bun -e '
  const r = await fetch("http://127.0.0.1:3000/healthz");
  console.log("    ovc-api /healthz:", r.status, (await r.text()).slice(0, 200));
  if (!r.ok) process.exit(1);'
if kubectl -n "$NS" get deploy web >/dev/null 2>&1; then
  kubectl -n "$NS" rollout status deploy/web --timeout=2m >/dev/null
  kubectl -n "$NS" exec deploy/web -c web -- node -e '
    fetch("http://127.0.0.1:" + (process.env.PORT || 3000) + "/login")
      .then(r => { console.log("    web /login:", r.status); if (!r.ok) process.exit(1); })
      .catch(e => { console.error("    web /login failed:", e.message); process.exit(1); });'
fi

echo
echo "Deployed tag $TAG to $NS. Previous versions: helm -n $NS history $NS"
REMOTE_SCRIPT
