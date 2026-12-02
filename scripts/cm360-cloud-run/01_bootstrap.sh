#!/usr/bin/env bash
# One-time GCP setup for cm360-mcp on Cloud Run. Idempotent: existing
# resources are left as they are.
#
# Creates in $PROJECT_ID:
#   - required APIs (CM360, Cloud Run, Artifact Registry, Cloud Build, Secret Manager)
#   - Artifact Registry Docker repo $REPO in $REGION (shared with the other servers)
#   - runtime service account $SA_EMAIL (no CM360 access of its own; log writer only)
#   - build service account $BUILD_SA_EMAIL (roles/run.builder)
#   - a _Default sink exclusion for this service's request logs, whose URLs
#     carry sign-in codes and state
# Secrets and per-secret access: 02_secrets.sh.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "${SCRIPT_DIR}/env.sh"

echo "Project: ${PROJECT_ID}  Region: ${REGION}  Account: $(gcloud config get-value account 2>/dev/null)"

echo "==> Enabling APIs"
"${GCLOUD[@]}" services enable \
  dfareporting.googleapis.com \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  secretmanager.googleapis.com \
  logging.googleapis.com

echo "==> Artifact Registry repo ${REPO}"
if "${GCLOUD[@]}" artifacts repositories describe "${REPO}" --location="${REGION}" >/dev/null 2>&1; then
  echo "    exists"
else
  "${GCLOUD[@]}" artifacts repositories create "${REPO}" \
    --repository-format=docker --location="${REGION}" \
    --description="Container images for MCP servers"
fi

ensure_sa() {
  local name="$1" email="$2" display="$3"
  echo "==> Service account ${email}"
  if "${GCLOUD[@]}" iam service-accounts describe "${email}" >/dev/null 2>&1; then
    echo "    exists"
  else
    "${GCLOUD[@]}" iam service-accounts create "${name}" --display-name="${display}"
  fi
}
ensure_sa "${SA_NAME}" "${SA_EMAIL}" "CM360 MCP (Cloud Run runtime)"
ensure_sa "${BUILD_SA_NAME}" "${BUILD_SA_EMAIL}" "CM360 MCP (Cloud Build)"

bind_role() {
  "${GCLOUD[@]}" projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:$1" --role="$2" --condition=None >/dev/null
  echo "    $2 -> $1"
}
echo "==> Project roles"
bind_role "${SA_EMAIL}" roles/logging.logWriter
bind_role "${BUILD_SA_EMAIL}" roles/run.builder

echo "==> Request-log exclusion on _Default"
EXCLUSION="${SERVICE}-request-logs"
FILTER="resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${SERVICE}\" AND log_id(\"run.googleapis.com/requests\")"
if "${GCLOUD[@]}" logging sinks describe _Default --format="value(exclusions[].name)" |
  tr ';' '\n' | grep -qx "${EXCLUSION}"; then
  echo "    exists"
else
  "${GCLOUD[@]}" logging sinks update _Default \
    --add-exclusion="name=${EXCLUSION},filter=${FILTER}" >/dev/null
  echo "    added"
fi

echo "Done. Next: ./scripts/cm360-cloud-run/02_secrets.sh"
