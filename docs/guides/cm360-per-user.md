# cm360-mcp with per-user Google access

In per-user mode each person signs in with their own Google account, and every CM360 call runs with **that person's** Google token, so they see only the CM360 profiles and advertisers their account can already access. There is no shared Google identity and no service-account fallback. Without the settings below, nothing changes.

The design matches the DV360, GA4 and Google Ads MCP servers: Auth0 signs users in and issues every token; a connect step inside sign-in stores the user's Google grant in Auth0 Token Vault; each tool call exchanges the user's Auth0 token for their Google access token. The rollout plan is in [cm360-per-user-plan.md](cm360-per-user-plan.md).

## Settings

Per-user mode is on when the four `AUTH0_*_CLIENT_*` values are set. Setting only some of them, or setting them in a mode other than `oauth`, stops startup.

| Variable                                                          | Value                                                                                                                                             |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_AUTH_MODE`                                                   | `oauth`                                                                                                                                           |
| `MCP_OAUTH_ISSUER`                                                | The Auth0 issuer, e.g. `https://<tenant>.<region>.auth0.com/` (with the trailing slash Auth0 puts in `iss`)                                       |
| `MCP_JWKS_URI`                                                    | `<issuer>.well-known/jwks.json`                                                                                                                   |
| `MCP_RESOURCE_URI`                                                | This server's `/mcp` URL, e.g. `https://<service>.run.app/mcp`; also the Auth0 API identifier. Its origin is the public URL the connect step uses |
| `MCP_AUTHORIZATION_SERVERS`                                       | This server's origin, e.g. `https://<service>.run.app` (not Auth0: sign-in starts at this server's `/authorize`)                                  |
| `MCP_ALLOWED_HOSTS`                                               | The service's host name                                                                                                                           |
| `AUTH0_CONNECT_CLIENT_ID` / `AUTH0_CONNECT_CLIENT_SECRET`         | The Regular Web Application that MCP clients and the connect step use                                                                             |
| `AUTH0_TOKEN_VAULT_CLIENT_ID` / `AUTH0_TOKEN_VAULT_CLIENT_SECRET` | The Custom API Client allowed the Token Vault grant                                                                                               |
| `AUTH0_GOOGLE_CONNECTION`                                         | The Google sign-in connection (default `google-oauth2`)                                                                                           |
| `AUTH0_TOKEN_VAULT_CONNECTION`                                    | The Google connection that holds the CM360 grant (default: the sign-in connection)                                                                |

The two client secrets belong in Secret Manager. They are kept out of the general config object.

## Flow

1. The MCP client calls `/mcp` without a token and gets 401 with `resource_metadata`. The protected-resource document names this server as the authorization server, and `/.well-known/oauth-authorization-server` points `authorization_endpoint` at this server's `/authorize` while the token and registration endpoints stay at Auth0.
2. `/authorize` saves the client's request in an encrypted cookie and runs the connect step: Auth0 login (PKCE) for a My Account API token (`/connect/callback`), a Connected Accounts session for the `dfareporting` and `dfatrafficking` scopes on the Token Vault connection, Google's consent screen, then `/connect/complete`. That step checks both scopes were granted and resumes the client's request at Auth0's `/authorize`, which finishes without a prompt. The metadata lists no `registration_endpoint`: `/authorize` accepts only the connect client, so the MCP client is configured with that client's ID and secret.
3. The client calls `/mcp` with the Auth0 token. On every request the per-user strategy verifies it (JWKS, issuer, audience) and records it as the caller's latest token.
4. On a tool call, the user's adapter exchanges that token at Auth0 Token Vault for a Google access token, cached per user until two minutes before it expires, and CM360 is called with it.

`/connect` runs the same steps without an MCP client, for a user who needs to connect again.

**Auth0 tenant setting (required):** `authorization_response_iss_parameter_supported` must be `false` (`auth0 api patch tenants/settings`). New tenants have it on, so Auth0 adds its own `iss` to the sign-in redirect (RFC 9207). That does not match the issuer this server advertises, and claude.ai stops the connection ("couldn't confirm the identity of … sign-in service"). Found 2026-12-02; the tenant the DV360 server uses predates the setting and never sends `iss`.

## Behaviour

- **Not connected.** A user without a Google grant gets a tool error naming `<public URL>/connect`, not a 401. A 401 at session start would trap claude.ai in a sign-in loop. For the same reason the adapter's `validate()` makes no upstream call.
- **Scopes.** `mcp:read` and `mcp:write` come from the Auth0 role (RBAC, permissions in the token). A write tool without `mcp:write` gets 403 `insufficient_scope`.
- **Logging.** Token Vault and connect events log fixed outcomes (`ok`, `not_connected`, `scope_missing`, `misconfigured`, `error`, `unreachable`) and short Auth0 error codes only, never tokens, user IDs or emails.
- **Instances.** Run at most one instance: sessions, the Google-token cache and the CM360 rate limit live in memory.

## Deploy (Cloud Run)

`scripts/cm360-cloud-run/` deploys only cm360-mcp with `gcloud` (not the fleet Terraform or Cloud Build). Copy `env.local.example.sh` to the git-ignored `env.local.sh` (project, Auth0 domain, the two client IDs), then:

1. `01_bootstrap.sh`: APIs, the shared Artifact Registry repo, a runtime and a build service account, and a `_Default` exclusion for this service's request logs (their URLs carry sign-in codes).
2. `CONNECT_SECRET_FILE=… VAULT_SECRET_FILE=… 02_secrets.sh`: the two Auth0 client secrets into Secret Manager, readable by the runtime account only. Without the variables it prompts.
3. `03_build.sh`: Cloud Build of the committed tree (`SERVER_NAME=cm360-mcp`); prints the digest.
4. `04_deploy.sh <image>@sha256:…`: sets every variable in the table above from `env.local.sh`, pins the secrets' current versions, one instance at most, no invoker check.
5. `05_rollback.sh [revision]`: lists revisions, or routes all traffic to one.

## Operations

Placeholders: `<project>`, `<tenant>` (Auth0 tenant host), `<service URL>`, `<user id>` (Auth0 `sub`, e.g. `google-oauth2|…`), `<role id>`.

**Add a user.** Add their Google account as a test user on the consent screen's Audience page. They add the connector in claude.ai (URL `<service URL>/mcp`, the Regular Web App's client ID and secret under Advanced settings) and connect once; Auth0 creates their user then. Assign the role, and they disconnect and reconnect so the new token carries the permission:

```bash
auth0 users search --query "email:\"name@example.com\""
auth0 users roles assign "<user id>" --roles <role id>
```

Until the role is assigned every tool call is refused with `insufficient_scope` (logged as `event: insufficient_scope`). Each user needs a CM360 user profile of their own, or they connect but see nothing.

**Remove a user.** `auth0 users roles remove "<user id>" --roles <role id>` stops access when their current Auth0 token expires (24h at most); `auth0 users delete "<user id>"` also drops their Token Vault grant. Remove them from the test users as well.

**Rotate an Auth0 client secret.** Rotate it in Auth0, then `02_secrets.sh --rotate <secret name>` (prompts, or reads `CONNECT_SECRET_FILE` / `VAULT_SECRET_FILE`), then redeploy the same image with `04_deploy.sh`, which pins the new version. Rotating the Google client secret only touches the Auth0 connection that uses it (`auth0 api patch connections/<id>` with the new `options.client_secret`, sending the full `options` object).

**Redeploy or roll back.** `03_build.sh` then `04_deploy.sh <image>@sha256:…` for new code; `05_rollback.sh` lists revisions and `05_rollback.sh <revision>` routes all traffic back.

**Logs.** `gcloud logging read 'resource.labels.service_name="cm360-mcp"' --project=<project>`. Useful fields: `event: tool_access` (tool, success, clientId = the Auth0 `sub`), `event: insufficient_scope` (`requiredScope`), `type: connect.step` (step, outcome, reason), `type: token_vault.exchange` (failures at `warn`; successes only at `LOG_LEVEL=debug`). Request logs are excluded from storage because their URLs carry sign-in codes.

**Add a Writer role later.** Create a role with `mcp:read` and `mcp:write` on the CM360 MCP API (`auth0 roles create`, then `auth0 api post roles/<id>/permissions`) and assign it as above; the API and the Regular Web App already allow `mcp:write`. Writes stay governed in the hosted default token mode `warn`. Note that creating and running a report (`cm360_submit_report`, report schedules) counts as a write today, so Readers can read existing reports but cannot run new ones.

## Known limits

- In Google's Testing mode the consent screen accepts listed test users only (at most 100), and users reconnect about every 7 days until the app is verified.
- Users must tick both CM360 permissions on Google's screen; otherwise the connect step is refused.
- Access is per claude.ai account: people who share one claude.ai login act as whoever connected last.
- A Google token revoked mid-hour stays cached until it expires.
