#!/usr/bin/env bash
# One-time ovc setup on the shared MinIO (namespace `registry`), run ON THE VPS by
# the MinIO admin. Uses mc inside the minio-0 pod, so the root credentials never
# leave the pod and are never printed. Idempotent: skips an env whose Secret exists.
#
#   .claude/skills/vps/scripts/copy.sh up deploy/scripts/setup-silo-in-pod.sh /root/
#   .claude/skills/vps/scripts/run.sh 'bash /root/setup-silo-in-pod.sh; rm -f /root/setup-silo-in-pod.sh'
#
# Creates bucket ovc-objects (hard quota 20GiB), users ovc-dev / ovc-prod limited to
# ovc-objects/dev/* and ovc-objects/prod/*, Secret ovc-silo in ovc-server-dev/-prod,
# then checks that the dev key is refused outside dev/.
set -euo pipefail
M=(kubectl -n registry exec -i minio-0 --)
BUCKET=ovc-objects
QUOTA="${QUOTA:-20GiB}"

"${M[@]}" sh -c 'mc alias set ovcadm http://127.0.0.1:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null'
trap '"${M[@]}" mc alias rm ovcadm >/dev/null 2>&1 || true' EXIT
"${M[@]}" mc mb --ignore-existing "ovcadm/$BUCKET"
"${M[@]}" mc quota set "ovcadm/$BUCKET" --size "$QUOTA"
"${M[@]}" mc anonymous set none "ovcadm/$BUCKET" >/dev/null

for ENV in dev prod; do
  NS="ovc-server-$ENV"
  kubectl get namespace "$NS" >/dev/null 2>&1 || kubectl create namespace "$NS"
  if kubectl -n "$NS" get secret ovc-silo >/dev/null 2>&1; then
    echo "$NS: Secret ovc-silo exists, skipping"
    continue
  fi
  "${M[@]}" sh -c "cat > /tmp/ovc-$ENV-policy.json" <<JSON
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:GetBucketLocation"],"Resource":["arn:aws:s3:::$BUCKET"]},
 {"Effect":"Allow","Action":["s3:ListBucket"],"Resource":["arn:aws:s3:::$BUCKET"],"Condition":{"StringLike":{"s3:prefix":["$ENV/*","$ENV/"]}}},
 {"Effect":"Allow","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject","s3:AbortMultipartUpload","s3:ListMultipartUploadParts"],"Resource":["arn:aws:s3:::$BUCKET/$ENV/*"]}
]}
JSON
  "${M[@]}" mc admin policy create ovcadm "ovc-$ENV" "/tmp/ovc-$ENV-policy.json" >/dev/null
  "${M[@]}" rm -f "/tmp/ovc-$ENV-policy.json"
  SECRET="$(openssl rand -hex 24)"
  "${M[@]}" mc admin user add ovcadm "ovc-$ENV" "$SECRET" >/dev/null
  "${M[@]}" mc admin policy attach ovcadm "ovc-$ENV" --user "ovc-$ENV" >/dev/null 2>&1 || true
  kubectl -n "$NS" create secret generic ovc-silo \
    --from-literal=S3_ENDPOINT=http://minio.registry.svc.cluster.local:9000 --from-literal=S3_BUCKET="$BUCKET" \
    --from-literal=S3_PREFIX="$ENV/" --from-literal=S3_ACCESS_KEY_ID="ovc-$ENV" \
    --from-literal=S3_SECRET_ACCESS_KEY="$SECRET" >/dev/null
  unset SECRET
  echo "$NS: user ovc-$ENV and Secret ovc-silo created"
done

"${M[@]}" mc quota info "ovcadm/$BUCKET"

# Isolation check with the dev user's own key (passed on stdin, used only inside the pod).
kubectl -n ovc-server-dev get secret ovc-silo -o jsonpath='{.data.S3_SECRET_ACCESS_KEY}' | base64 -d | "${M[@]}" sh -c '
  read -r key || true
  mc alias set ovcdevchk http://127.0.0.1:9000 ovc-dev "$key" >/dev/null
  echo probe | mc pipe ovcdevchk/'"$BUCKET"'/dev/probe >/dev/null && echo "dev/ write: allowed (ok)"
  mc rm ovcdevchk/'"$BUCKET"'/dev/probe >/dev/null 2>&1 || true
  if echo probe | mc pipe ovcdevchk/'"$BUCKET"'/prod/probe >/dev/null 2>&1; then echo "prod/ write: ALLOWED (BAD)"; else echo "prod/ write: denied (ok)"; fi
  # MinIO lists the buckets a user has some permission on, so ovc-objects itself shows up;
  # anything else (e.g. a lilyo bucket) would be a leak. (The pod has no grep.)
  others=$(mc ls ovcdevchk/ 2>/dev/null | while read -r line; do
    case "$line" in (*" '"$BUCKET"'/") ;; (*) echo "$line" ;; esac
  done)
  if [ -n "$others" ]; then echo "other buckets: VISIBLE (BAD):"; echo "$others"; else echo "other buckets: hidden (ok)"; fi
  mc alias rm ovcdevchk >/dev/null'
