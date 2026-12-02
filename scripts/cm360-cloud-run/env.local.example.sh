#!/usr/bin/env bash
# Deployment-specific settings for scripts/cm360-cloud-run/*.sh.
# Copy to env.local.sh (git-ignored) and fill in. These are identifiers, not
# secrets; the two Auth0 client secrets go to Secret Manager (02_secrets.sh).

PROJECT_ID="your-gcp-project-id"
PROJECT_NUMBER="123456789012" # gcloud projects describe <id> --format="value(projectNumber)"

# Auth0 tenant (host only) and the two clients from docs/guides/cm360-per-user.md.
AUTH0_DOMAIN="your-tenant.us.auth0.com"
AUTH0_CONNECT_CLIENT_ID="regular-web-application-client-id"
AUTH0_TOKEN_VAULT_CLIENT_ID="custom-api-client-client-id"

# Optional: connection names (defaults shown).
# AUTH0_GOOGLE_CONNECTION="google-oauth2"
# AUTH0_TOKEN_VAULT_CONNECTION="google-cm360"
