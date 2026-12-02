#!/usr/bin/env bash
# Shared settings for the cm360-mcp per-user Cloud Run scripts
# (docs/guides/cm360-per-user.md). Source this file; do not execute it.
# Every value can be overridden from the environment.
#
# Deployment-specific values (project, Auth0 tenant and client IDs) are not
# committed: copy env.local.example.sh to env.local.sh (git-ignored) and fill
# it in. Client secrets live in Secret Manager only (02_secrets.sh).

_ENV_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "${_ENV_DIR}/env.local.sh" ]]; then
  # shellcheck source=/dev/null
  source "${_ENV_DIR}/env.local.sh"
fi
for _var in PROJECT_ID PROJECT_NUMBER AUTH0_DOMAIN AUTH0_CONNECT_CLIENT_ID \
  AUTH0_TOKEN_VAULT_CLIENT_ID; do
  if [[ -z "${!_var:-}" ]]; then
    echo "${_var} is not set; see scripts/cm360-cloud-run/env.local.example.sh" >&2
    exit 1
  fi
done

REGION="${REGION:-europe-west3}"
REPO="${REPO:-mcp-servers}"
SERVICE="${SERVICE:-cm360-mcp}"
SA_NAME="${SA_NAME:-${SERVICE}-run}"
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
# Build-only account: roles/run.builder, like the other servers in the project.
BUILD_SA_NAME="${BUILD_SA_NAME:-${SERVICE}-build}"
BUILD_SA_EMAIL="${BUILD_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

AUTH0_GOOGLE_CONNECTION="${AUTH0_GOOGLE_CONNECTION:-google-oauth2}"
AUTH0_TOKEN_VAULT_CONNECTION="${AUTH0_TOKEN_VAULT_CONNECTION:-google-cm360}"

# Secret Manager secret names (prefixed: the project hosts several servers).
SECRET_CONNECT_CLIENT_SECRET="${SERVICE}-auth0-connect-client-secret"
SECRET_TOKEN_VAULT_CLIENT_SECRET="${SERVICE}-auth0-token-vault-client-secret"
SECRETS=("${SECRET_CONNECT_CLIENT_SECRET}" "${SECRET_TOKEN_VAULT_CLIENT_SECRET}")

# Cloud Run URL is deterministic: <service>-<project number>.<region>.run.app.
SERVICE_HOST="${SERVICE}-${PROJECT_NUMBER}.${REGION}.run.app"
SERVICE_URL="https://${SERVICE_HOST}"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/${SERVICE}"

# Every gcloud call passes --project, so the caller's default configuration is
# never changed.
GCLOUD=(gcloud --project="${PROJECT_ID}" --quiet)
