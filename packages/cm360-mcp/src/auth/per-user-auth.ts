// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Per-user Google access: every CM360 call runs with the caller's own Google
 * token, obtained from Auth0 Token Vault with the caller's Auth0 token.
 *
 * Session services are built once per user (the 2026 path keys them on the
 * `iss:sub:scope` fingerprint, which a token refresh does not change; the 2025
 * path once per session), so they cannot hold an Auth0 token. Instead the
 * auth strategy records the caller's latest Auth0 token on every request it
 * verifies, and the user's adapter reads it at exchange time. Every request
 * path reaches the strategy first: a new session and every modern request
 * call `verify` / `getCredentialFingerprint`, and session reuse calls
 * `getCredentialFingerprint` (`validateSessionReuse`).
 */

import type { Logger } from "pino";
import {
  extractBearerToken,
  JsonRpcErrorCode,
  McpError,
  SUPPORTED_SCOPES,
  type AuthResult,
  type AuthStrategy,
  type ExtraRoute,
  type GoogleAuthAdapter,
} from "@cesteral/shared";
import type { PerUserConfig } from "../config/per-user.js";
import { CM360_GOOGLE_SCOPES, createTokenVault, type TokenVault } from "./token-vault.js";
import {
  authorizationServerMetadata,
  CONNECT_PATHS,
  createConnectHandler,
  type ConnectHandler,
} from "./connect.js";

type Headers = Record<string, string | string[] | undefined>;

/** Each user's most recent verified Auth0 access token, in memory. */
export class UserTokenStore {
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Keep the token that expires last; drop expired entries. */
  record(userId: string, token: string, expiresAt: number): void {
    const time = this.now();
    for (const [id, entry] of this.tokens) if (entry.expiresAt <= time) this.tokens.delete(id);
    const current = this.tokens.get(userId);
    if (expiresAt > time && (!current || expiresAt >= current.expiresAt)) {
      this.tokens.set(userId, { token, expiresAt });
    }
  }

  /** The user's token, or undefined when none is held or it has expired. */
  current(userId: string): string | undefined {
    const entry = this.tokens.get(userId);
    return entry && entry.expiresAt > this.now() ? entry.token : undefined;
  }

  get size(): number {
    return this.tokens.size;
  }
}

/** `exp` of a token the inner strategy already verified, in ms. */
function expiresAtOf(token: string): number | undefined {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")
    ) as { exp?: unknown };
    return typeof payload.exp === "number" ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The adapter for one user. `validate()` checks nothing upstream: a user who
 * has not connected Google must reach the tool call and get the `/connect`
 * message there, not a 401 at session start, which would trap an MCP client
 * in a sign-in loop.
 */
export function createUserGoogleAdapter(
  userId: string,
  tokens: UserTokenStore,
  vault: TokenVault
): GoogleAuthAdapter {
  return {
    credentialType: "oauth2",
    scopes: [...CM360_GOOGLE_SCOPES],
    async getAccessToken() {
      const auth0Token = tokens.current(userId);
      if (!auth0Token) {
        // Never exchange an expired token. Unauthorized drops the session, so
        // the client's next request re-authenticates with a fresh token.
        throw new McpError(JsonRpcErrorCode.Unauthorized, "Your sign-in has expired. Try again.");
      }
      return vault.getGoogleToken(userId, auth0Token);
    },
    async validate() {},
  };
}

/**
 * Wraps the `oauth` (JWKS) strategy: same verification, same AuthResult, plus
 * the user's Google adapter and a record of the caller's Auth0 token.
 */
export class PerUserAuthStrategy implements AuthStrategy {
  constructor(
    private readonly inner: AuthStrategy,
    private readonly tokens: UserTokenStore,
    private readonly vault: TokenVault
  ) {}

  async verify(headers: Headers): Promise<AuthResult> {
    const result = await this.inner.verify(headers);
    const userId = result.authInfo.subject;
    if (!userId) throw new McpError(JsonRpcErrorCode.Unauthorized, "Invalid token");

    const raw = headers["authorization"];
    const token = extractBearerToken(Array.isArray(raw) ? raw[0] : raw);
    const expiresAt = expiresAtOf(token);
    if (expiresAt === undefined) throw new McpError(JsonRpcErrorCode.Unauthorized, "Invalid token");
    this.tokens.record(userId, token, expiresAt);

    return {
      ...result,
      googleAuthAdapter: createUserGoogleAdapter(userId, this.tokens, this.vault),
    };
  }

  /** Full verification, so every request path records the caller's token. */
  async getCredentialFingerprint(headers: Headers): Promise<string | undefined> {
    return (await this.verify(headers)).credentialFingerprint;
  }
}

export interface PerUserAccess {
  authStrategy: AuthStrategy;
  extraRoutes: ExtraRoute[];
}

/** The per-user strategy and the sign-in routes for a per-user deployment. */
export function createPerUserAccess(
  cfg: PerUserConfig,
  inner: AuthStrategy,
  logger: Logger,
  overrides: { fetch?: typeof fetch; now?: () => number } = {}
): PerUserAccess {
  const log = logger.child({ component: "per-user-auth" });
  const vault = createTokenVault({
    issuer: cfg.issuer,
    clientId: cfg.tokenVaultClientId,
    clientSecret: cfg.tokenVaultClientSecret,
    connection: cfg.tokenVaultConnection,
    connectUrl: `${cfg.publicBaseUrl}/connect`,
    ...overrides,
    onEvent: (event) =>
      event.outcome === "ok" ? log.debug(event, event.type) : log.warn(event, event.type),
  });
  const connect: ConnectHandler = createConnectHandler({
    issuer: cfg.issuer,
    publicBaseUrl: cfg.publicBaseUrl,
    clientId: cfg.connectClientId,
    clientSecret: cfg.connectClientSecret,
    connection: cfg.googleConnection,
    vaultConnection: cfg.tokenVaultConnection,
    ...overrides,
    onEvent: (event) =>
      event.outcome === "ok" ? log.info(event, event.type) : log.warn(event, event.type),
  });

  const metadata = authorizationServerMetadata({
    issuer: cfg.issuer,
    publicBaseUrl: cfg.publicBaseUrl,
    authorizationServer: cfg.authorizationServer,
    scopes: SUPPORTED_SCOPES,
  });

  const extraRoutes: ExtraRoute[] = [
    {
      method: "GET",
      path: "/.well-known/oauth-authorization-server",
      handler: (c) => c.json(metadata),
    },
    ...CONNECT_PATHS.map(
      (path): ExtraRoute => ({
        method: "GET",
        path,
        handler: (c) => {
          // Rebase on the public origin: the request's own Host is never trusted
          // for URLs that go back to the browser or to Auth0.
          const requestUrl = new URL(c.req.url);
          const url = new URL(`${requestUrl.pathname}${requestUrl.search}`, cfg.publicBaseUrl);
          return connect(path, url, c.req.header("cookie"));
        },
      })
    ),
  ];

  return {
    authStrategy: new PerUserAuthStrategy(inner, new UserTokenStore(overrides.now), vault),
    extraRoutes,
  };
}
