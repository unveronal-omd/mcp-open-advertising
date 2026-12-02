# cm360-mcp

Platform notes for this package: quirks that are easy to forget when editing it. Repo-wide conventions are in the [root CLAUDE.md](../../CLAUDE.md).

`profileId` required on all calls, `list_user_profiles` for profile discovery, `list_targeting_options` for targeting; scheduling via `create/list/delete_report_schedule`.

## Per-user Cloud Run mode

With `MCP_AUTH_MODE=oauth` and the four `AUTH0_*_CLIENT_*` settings, every CM360 call uses the caller's own Google token from Auth0 Token Vault ([guide](../../docs/guides/cm360-per-user.md)). The code is in `src/auth/` and `src/config/per-user.ts`; the sign-in routes are served through the shared factory's `extraRoutes`.

- `PerUserAuthStrategy` wraps the `oauth` (JWKS) strategy and records the caller's latest Auth0 token on every `verify` / `getCredentialFingerprint`, because session services are built once per user and cannot hold one. Keep `getCredentialFingerprint` a full verify: it is how the session-reuse path records a refreshed token.
- A not-connected user must get a tool error with the `/connect` link, never `Unauthorized`: that code drops the session and loops the client through sign-in. The adapter's `validate()` makes no upstream call for the same reason.
- Never log tokens, `sub` or emails; Token Vault and connect events have fixed shapes.
