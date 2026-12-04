#!/usr/bin/env bash
# Print (do NOT run) the one-time MinIO setup for ovc, for whoever administers
# the shared MinIO in namespace `registry` (also used by lilyo).
#
#   deploy/scripts/setup-silo.sh                 # alias "registry", quota 20GiB
#   deploy/scripts/setup-silo.sh myminio 30GiB   # other mc alias / quota
#
# What the printed commands do:
#   - create bucket ovc-objects (one bucket; environments split by prefix)
#   - set a HARD quota on it (MinIO quotas are per bucket, so dev + prod share it)
#   - create users ovc-dev / ovc-prod whose policies only allow
#     ovc-objects/dev/* and ovc-objects/prod/* respectively
#   - create Secret ovc-silo in ovc-server-dev / ovc-server-prod for the chart
#
# Review the output, then run it by hand on a machine with `mc` (admin alias
# configured) and kubectl. Secrets are generated there and never printed here.
set -euo pipefail

ALIAS="${1:-registry}"
QUOTA="${2:-20GiB}"
BUCKET=ovc-objects

cat <<EOF
# ---- ovc MinIO setup (alias: $ALIAS, bucket: $BUCKET, quota: $QUOTA) ----
# Check the alias points at the shared MinIO first:  mc admin info $ALIAS

mc mb --ignore-existing $ALIAS/$BUCKET
mc quota set $ALIAS/$BUCKET --size $QUOTA      # hard quota for dev + prod together
mc anonymous set none $ALIAS/$BUCKET

EOF

for ENV in dev prod; do
  UP="$(printf %s "$ENV" | tr a-z A-Z)"
  cat <<EOF
# ---- $ENV: user ovc-$ENV, only $BUCKET/$ENV/* ----
cat > /tmp/ovc-$ENV-policy.json <<'JSON'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetBucketLocation"],
      "Resource": ["arn:aws:s3:::$BUCKET"]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:ListBucket"],
      "Resource": ["arn:aws:s3:::$BUCKET"],
      "Condition": { "StringLike": { "s3:prefix": ["$ENV/*", "$ENV/"] } }
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject",
                 "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"],
      "Resource": ["arn:aws:s3:::$BUCKET/$ENV/*"]
    }
  ]
}
JSON
mc admin policy create $ALIAS ovc-$ENV /tmp/ovc-$ENV-policy.json
OVC_${UP}_SECRET="\$(openssl rand -hex 24)"
mc admin user add $ALIAS ovc-$ENV "\$OVC_${UP}_SECRET"
mc admin policy attach $ALIAS ovc-$ENV --user ovc-$ENV
rm -f /tmp/ovc-$ENV-policy.json

# Secret read by the chart (ovc-api envFrom + backup CronJob).
kubectl get namespace ovc-server-$ENV >/dev/null 2>&1 || kubectl create namespace ovc-server-$ENV
kubectl -n ovc-server-$ENV create secret generic ovc-silo \\
  --from-literal=S3_ENDPOINT=http://minio.registry.svc.cluster.local:9000 \\
  --from-literal=S3_BUCKET=$BUCKET \\
  --from-literal=S3_PREFIX=$ENV/ \\
  --from-literal=S3_ACCESS_KEY_ID=ovc-$ENV \\
  --from-literal=S3_SECRET_ACCESS_KEY="\$OVC_${UP}_SECRET"
unset OVC_${UP}_SECRET

EOF
done

cat <<EOF
# ---- verify (plan step 7): the dev key must be refused outside dev/ ----
#   mc alias set ovcdev http://<minio> ovc-dev <secret>
#   echo hi | mc pipe ovcdev/$BUCKET/dev/probe && mc rm ovcdev/$BUCKET/dev/probe   # allowed
#   echo hi | mc pipe ovcdev/$BUCKET/prod/probe                                    # Access Denied
#   mc ls ovcdev/<a lilyo bucket>                                                  # Access Denied
EOF
