#!/usr/bin/env bash
# Deploy cm360-mcp to Cloud Run in per-user mode (docs/guides/cm360-per-user.md).
#
# Usage: ./scripts/cm360-cloud-run/04_deploy.sh <image>@sha256:<digest>
#   (the line printed by 03_build.sh)
#
# - No Cloud Run invoker check: the app requires an Auth0 token on every /mcp call.
# - At most one instance: sessions, the Google-token cache and the CM360 rate
#   limit live in memory.
# - Secrets are pinned to their current numbered version, not `latest`.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "${SCRIPT_DIR}/env.sh"

IMAGE_REF="${1:?usage: $0 <image>@sha256:<digest>}"
if [[ "${IMAGE_REF}" != *@sha256:* ]]; then
  echo "Deploy by digest (<image>@sha256:...), as printed by 03_build.sh." >&2
  exit 1
fi

latest_version() {
  local v
  v="$("${GCLOUD[@]}" secrets versions list "$1" --filter="state=ENABLED" \
    --sort-by="~createTime" --limit=1 --format="value(name.basename())")"
  if [[ -z "${v}" ]]; then
    echo "Secret $1 has no enabled version; run 02_secrets.sh first." >&2
    exit 1
  fi
  printf '%s' "${v}"
}

ISSUER="https://${AUTH0_DOMAIN}/"
ENV_VARS=(
  "MCP_TRANSPORT_MODE=http"
  "MCP_HTTP_PORT=8080"
  "MCP_HTTP_HOST=0.0.0.0"
  "NODE_ENV=production"
  "LOG_LEVEL=info"
  "MCP_AUTH_MODE=oauth"
  "MCP_OAUTH_ISSUER=${ISSUER}"
  "MCP_JWKS_URI=${ISSUER}.well-known/jwks.json"
  "MCP_RESOURCE_URI=${SERVICE_URL}/mcp"
  "MCP_AUTHORIZATION_SERVERS=${SERVICE_URL}"
  "MCP_ALLOWED_HOSTS=${SERVICE_HOST}"
  "AUTH0_CONNECT_CLIENT_ID=${AUTH0_CONNECT_CLIENT_ID}"
  "AUTH0_TOKEN_VAULT_CLIENT_ID=${AUTH0_TOKEN_VAULT_CLIENT_ID}"
  "AUTH0_GOOGLE_CONNECTION=${AUTH0_GOOGLE_CONNECTION}"
  "AUTH0_TOKEN_VAULT_CONNECTION=${AUTH0_TOKEN_VAULT_CONNECTION}"
)
SECRET_VARS=(
  "AUTH0_CONNECT_CLIENT_SECRET=${SECRET_CONNECT_CLIENT_SECRET}:$(latest_version "${SECRET_CONNECT_CLIENT_SECRET}")"
  "AUTH0_TOKEN_VAULT_CLIENT_SECRET=${SECRET_TOKEN_VAULT_CLIENT_SECRET}:$(latest_version "${SECRET_TOKEN_VAULT_CLIENT_SECRET}")"
)

join() { local IFS=","; echo "$*"; }

echo "Project: ${PROJECT_ID}  Service: ${SERVICE}  URL: ${SERVICE_URL}"
echo "Image: ${IMAGE_REF}  Account: $(gcloud config get-value account 2>/dev/null)"
"${GCLOUD[@]}" run deploy "${SERVICE}" \
  --region="${REGION}" \
  --image="${IMAGE_REF}" \
  --service-account="${SA_EMAIL}" \
  --no-invoker-iam-check \
  --ingress=all \
  --port=8080 \
  --min-instances=0 \
  --max-instances=1 \
  --set-env-vars="$(join "${ENV_VARS[@]}")" \
  --set-secrets="$(join "${SECRET_VARS[@]}")"

echo "Deployed: ${SERVICE_URL}"
echo "Check: curl -s ${SERVICE_URL}/health"
echo "       curl -s -o /dev/null -w '%{http_code}\\n' -X POST ${SERVICE_URL}/mcp  (expect 401)"
