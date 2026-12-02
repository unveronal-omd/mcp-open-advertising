# Plan: cm360-mcp on Cloud Run with per-user Google access

Status: **done** (2026-12-02). Milestone 1 merged (`d1424f6e`); Milestone 2 deployed (revision `cm360-mcp-00001-jwq`) and the live check passed with two users. Results below; operating notes in [cm360-per-user.md](cm360-per-user.md#operations).

## Goal

Each person signs in with their own Google account, and every CM360 call runs with **that person's** Google token, so they see only the CM360 profiles and advertisers their account can already access. There is no shared Google identity and no service-account fallback. Behaviour without the new settings (stdio, `google-headers`, `jwt`, `oauth` with a service account) is unchanged.

Design: the same as the GA4, Google Ads and DV360 MCP servers (separate repositories). Auth0 signs users in and issues every token. A connect step inside sign-in stores the user's Google grant in Auth0 Token Vault. Each tool call exchanges the user's Auth0 token for their Google access token.

## Decisions (2026-12-01)

| #   | Topic          | Decision                                                                                                                                                                                                                                                              |
| --- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Auth0 / Google | A new Auth0 tenant with new connections: Google sign-in plus a separate CM360 Token Vault connection. A new Google Web OAuth client in the **MCP Servers** project, which also gets the CM360 API, the `dfareporting` and `dfatrafficking` scopes and the test users. |
| 2   | Deploy         | `gcloud` scripts like the Google Ads server's (bootstrap, secrets, build, deploy by digest, rollback), in `europe-west3`. The repo's fleet Terraform and Cloud Build are not used.                                                                                    |
| 3   | Code placement | A small generic route hook in `@cesteral/shared`. The Auth0 connect step and the Token Vault adapter live in `packages/cm360-mcp`.                                                                                                                                    |
| 4   | Scope          | Read-only at launch: one Reader role (`mcp:read`). A Writer role (`mcp:write`) comes after the live tests.                                                                                                                                                            |
| 5   | Governance     | Keep the hosted default token mode `warn`; no Firestore jti store.                                                                                                                                                                                                    |

Cloud Run runs at a maximum of one instance: sessions and the CM360 rate limit are held in each instance's memory.

## Milestone 1: Per-user sign-in in code (local, tested)

Everything is built and tested offline before any cloud work starts. Behaviour without the new settings stays exactly as it is now.

1. **Route hook in `@cesteral/shared`**
   - Add an optional `extraRoutes(app)` option to the transport factory. It registers routes after the Host/Origin guard and before `/mcp`.
   - The discovery document's sign-in server list already comes from `MCP_AUTHORIZATION_SERVERS`, so no change is needed there.
   - Add shared tests: extra routes are reachable, still protected by the Host guard, and can't shadow `/mcp` or `/health`.
2. **CM360 per-user config** (`packages/cm360-mcp/src/config`)
   - New settings: Auth0 domain, the connect client ID and secret, the Token Vault client ID and secret, the sign-in connection, the Token Vault connection, and the public URL.
   - Per-user mode is on when `MCP_AUTH_MODE=oauth` and all the Auth0 values are set. Setting only some of them stops startup.
   - In per-user mode the service-account fallback is never used.
3. **Token Vault adapter**
   - A `GoogleAuthAdapter` that exchanges the user's Auth0 token for their Google token. The Google token is cached per user (`sub`) until 2 minutes before it expires.
   - Fixed-outcome logging, ported from DV360 (`not_connected`, `scope_missing`, `misconfigured`, `error`, `unreachable`), with no tokens or user IDs logged.
   - Session services are built once per user and reused, so a CM360 auth strategy wraps the existing `oauth` check and records the caller's latest Auth0 token on every request. The exchange never uses an expired one.
   - First, confirm in code and tests that every request path (older session-based clients and the new stateless protocol) passes through that check.
4. **Connect step**
   - Port DV360's `/authorize`, `/connect`, `/connect/callback` and `/connect/complete`. They use PKCE, an AES-GCM encrypted cookie, a `login_hint`, and a check that both CM360 scopes were granted.
   - Add `/.well-known/oauth-authorization-server`, which advertises our `/authorize` and Auth0's token and registration endpoints.
   - All of these are registered through the step 1 hook.
5. **Not-connected handling**
   - If a user hasn't connected Google, they get a tool error with the `/connect` link, not a 401 at session start. A 401 there would trap claude.ai in a sign-in loop.
   - Decide how the adapter's `validate()` behaves with this.
6. **Registry, server card and docs**
   - If the fleet checks require it, add `oauth` to cm360's supported auth modes.
   - Add a "per-user Cloud Run" section to `packages/cm360-mcp/CLAUDE.md`.
   - Write a guide covering the variables, the flow, and the Auth0 and Google setup.
7. **Verify**
   - `pnpm run build`, `typecheck`, `test` and `test:scripts` all pass.
   - A local run with fake Auth0 settings starts in per-user mode. Without them it starts as before.

Done when: the checks pass, the code is on a feature branch, and it has been reviewed. No commit without approval.

## Milestone 2: Cloud setup, deploy and live check

1. **Google Cloud: MCP Servers project**
   - Enable these APIs: CM360 (`dfareporting`), Cloud Run, Artifact Registry, Cloud Build and Secret Manager.
   - Create a Web OAuth client whose redirect URI is the new tenant's `/login/callback`.
   - On the consent screen, add the `dfareporting` and `dfatrafficking` scopes and the test users.
2. **Auth0: new tenant**
   - Google sign-in connection: uses the new client (secret 1), with offline access.
   - CM360 Token Vault connection: the same client with its own secret (secret 2), Connected Accounts only. Create it with the Auth0 CLI if the dashboard allows only one Google connection.
   - Activate the My Account API.
   - API with identifier `<public URL>/mcp`, RBAC on, permissions in the token, and the permissions `mcp:read` and `mcp:write`.
   - Regular Web App:
     - Callbacks: `https://claude.ai/api/mcp/auth_callback`, `<public URL>/connect/callback` and `<public URL>/connect/complete`.
     - Access to the My Account API (`create:me:connected_accounts`, `read:me:connected_accounts`).
     - Connections: the sign-in connection and the Token Vault connection only.
   - Custom API Client: grant type Token Vault only, the Token Vault connection only.
   - Role "CM360 MCP Reader" with `mcp:read`, assigned to the pilot users.
3. **Deploy scripts** (`scripts/cm360-cloud-run/`, modelled on the Google Ads scripts)
   - `env.sh` plus a git-ignored `env.local.sh`.
   - Five scripts:
     - Bootstrap: Artifact Registry, a runtime service account, and a build service account.
     - Secrets: the two Auth0 client secrets.
     - Build: Cloud Build of only `cm360-mcp` from the repo Dockerfile (`SERVER_NAME=cm360-mcp`).
     - Deploy by digest.
     - Rollback.
4. **Deploy**
   - Region `europe-west3`, maximum 1 instance, minimum 0.
   - No invoker check: the app itself requires a token on every call.
   - `MCP_ALLOWED_HOSTS` set to the deterministic URL.
   - `MCP_AUTHORIZATION_SERVERS` set to the service's own origin.
   - `MCP_OAUTH_ISSUER`, `MCP_JWKS_URI` and `MCP_RESOURCE_URI` set for the new tenant.
   - Secrets pinned to numbered versions; the runtime account can read only those two secrets.
   - Exclude Cloud Run request logs from storage.
5. **Live check**
   - `/health` answers 200, and `/mcp` without a token answers 401 with the metadata link.
   - In claude.ai, add a connector with your own OAuth client (the Regular Web App's ID and secret). Connecting runs Google sign-in and the CM360 permission screen, then returns to Claude.
   - Two users with different CM360 access each see only their own profiles and advertisers (`cm360_list_user_profiles`, a list, a report).
   - A write tool is refused with 403 `insufficient_scope`.
   - A call more than an hour after sign-in still works, which shows Token Vault refreshes the Google token.
   - A user who hasn't connected gets the `/connect` message.
   - Prerequisite: each test user must already have a CM360 user profile.
   - From the Milestone 1 review, kept as in DV360 and to confirm live: claude.ai accepts the final redirect although Auth0, not this server's advertised issuer, issues the code (RFC 9207 `iss`; **result 2026-12-02:** claude.ai refused it while the tenant sent `iss`; with `authorization_response_iss_parameter_supported` off, as on DV360's tenant, sign-in works); whether Auth0 returns `state` on `/connect/complete` (if it always does, make the state check mandatory there); a local http run in Safari drops the `Secure` flow cookie.
6. **Close out**
   - An operator note (with placeholders, no real IDs).
   - A current-state update.
   - The steps for adding the Writer role later.

Done when: the live checks pass with two users.

## Results (2026-12-02)

| Check                                                                              | Result                                                                                        |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `/health` 200; `/mcp` without a token 401 with `resource_metadata`                 | Passed                                                                                        |
| Sign-in from claude.ai (Google sign-in, CM360 consent, back to Claude)             | Passed after one tenant change, below                                                         |
| Two users with different CM360 access each see only their own profiles and reports | Passed                                                                                        |
| A write tool is refused with 403 `insufficient_scope` (Reader role)                | Passed: Claude tried writes, none reached CM360                                               |
| A user without the role is refused                                                 | Passed (`insufficient_scope` with `mcp:read`)                                                 |
| A call 67 minutes after the Google consent, without reconnecting                   | Passed: Token Vault refreshed the Google token                                                |
| The not-connected `/connect` message                                               | Not seen live (every user connects Google during sign-in); covered by `per-user-http.test.ts` |

Changes from the plan, found while doing it:

- **The Auth0 tenant must not send `iss` in the authorization response.** New tenants have `authorization_response_iss_parameter_supported` on (RFC 9207); Auth0's `iss` does not match the issuer this server advertises, and claude.ai stopped the connection. Turned off, as on the DV360 server's older tenant. Keeping it on would need this server to proxy the whole code and token exchange.
- The sign-in connection has offline access off; only the Token Vault connection needs a Google refresh token.
- The API has offline access off (as DV360's): claude.ai reconnects when the 24h Auth0 token expires.
- The tenant is in the US region.
- Open question: report creation (`cm360_submit_report`, report schedules) needs `mcp:write`, so Readers cannot run new reports. Options: a role with `mcp:write` for report users (also allows entity edits), or a separate permission for report tools (a change to governed tool definitions).

## Known limits (from the earlier servers)

- In Testing mode the consent screen accepts listed test users only (at most 100), and users reconnect about every 7 days until the app is verified.
- Users must tick both CM360 permissions on Google's screen; otherwise the connect step is refused (`scope_missing`).
- Access is per claude.ai account: people who share one claude.ai login act as whoever connected last.
- A Google token revoked mid-hour stays cached until it expires.
