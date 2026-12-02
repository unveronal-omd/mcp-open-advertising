// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Per-user Google access settings (Auth0 Token Vault). See
 * docs/guides/cm360-per-user.md.
 *
 * Per-user mode is on when the four Auth0 client settings are set; it needs
 * `MCP_AUTH_MODE=oauth`, whose `MCP_OAUTH_ISSUER` (the Auth0 issuer) and
 * `MCP_RESOURCE_URI` (this server's `/mcp` URL) it reuses. Setting only some of
 * the client settings, or setting them in another auth mode, stops startup.
 * Without them nothing changes.
 */

export interface PerUserConfig {
  /** Auth0 issuer URL, ending in `/`. */
  issuer: string;
  /** This server's public origin, from `MCP_RESOURCE_URI` (no trailing slash). */
  publicBaseUrl: string;
  /** The exact `MCP_AUTHORIZATION_SERVERS` value; this server's own origin. */
  authorizationServer: string;
  /** The Regular Web Application that MCP clients and the connect step use. */
  connectClientId: string;
  connectClientSecret: string;
  /** The Custom API Client allowed the Token Vault grant. */
  tokenVaultClientId: string;
  tokenVaultClientSecret: string;
  /** The Google connection users sign in with. */
  googleConnection: string;
  /** The Google connection that holds the CM360 Token Vault grant. */
  tokenVaultConnection: string;
}

export const PER_USER_VARIABLES = [
  "AUTH0_CONNECT_CLIENT_ID",
  "AUTH0_CONNECT_CLIENT_SECRET",
  "AUTH0_TOKEN_VAULT_CLIENT_ID",
  "AUTH0_TOKEN_VAULT_CLIENT_SECRET",
] as const;

const CONNECTION_NAME = /^[A-Za-z0-9_-]{1,128}$/;

function httpsOrLoopback(raw: string | undefined): URL | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return url;
  } catch {
    // fall through
  }
  return undefined;
}

export function loadPerUserConfig(
  env: Record<string, string | undefined>,
  authMode: string
): PerUserConfig | undefined {
  const values = PER_USER_VARIABLES.map((name) => env[name]?.trim() ?? "");
  if (values.every((value) => value === "")) return undefined;
  if (values.some((value) => value === "")) {
    throw new Error(`Per-user mode: ${PER_USER_VARIABLES.join(", ")} must be set together`);
  }
  if (authMode !== "oauth") {
    throw new Error("Per-user mode requires MCP_AUTH_MODE=oauth");
  }

  const issuerUrl = httpsOrLoopback(env.MCP_OAUTH_ISSUER?.trim());
  if (!issuerUrl || issuerUrl.search || issuerUrl.hash) {
    throw new Error("Per-user mode: MCP_OAUTH_ISSUER must be the Auth0 https issuer URL");
  }
  const resourceUrl = httpsOrLoopback(env.MCP_RESOURCE_URI?.trim());
  if (!resourceUrl || resourceUrl.pathname !== "/mcp" || resourceUrl.search || resourceUrl.hash) {
    throw new Error(
      "Per-user mode: MCP_RESOURCE_URI must be this server's https URL ending in /mcp"
    );
  }
  const publicBaseUrl = resourceUrl.origin;

  // This server is the advertised authorization server: sign-in starts at its
  // /authorize (the connect step) and Auth0 issues the tokens.
  const authorizationServer = env.MCP_AUTHORIZATION_SERVERS?.trim() ?? "";
  if (authorizationServer !== publicBaseUrl && authorizationServer !== `${publicBaseUrl}/`) {
    throw new Error(
      `Per-user mode: MCP_AUTHORIZATION_SERVERS must be this server's origin (${publicBaseUrl})`
    );
  }

  const googleConnection = env.AUTH0_GOOGLE_CONNECTION?.trim() || "google-oauth2";
  const tokenVaultConnection = env.AUTH0_TOKEN_VAULT_CONNECTION?.trim() || googleConnection;
  for (const [name, value] of [
    ["AUTH0_GOOGLE_CONNECTION", googleConnection],
    ["AUTH0_TOKEN_VAULT_CONNECTION", tokenVaultConnection],
  ] as const) {
    if (!CONNECTION_NAME.test(value)) throw new Error(`${name} must be an Auth0 connection name`);
  }

  const [connectClientId, connectClientSecret, tokenVaultClientId, tokenVaultClientSecret] =
    values as [string, string, string, string];
  const issuer = issuerUrl.href.endsWith("/") ? issuerUrl.href : `${issuerUrl.href}/`;
  return {
    issuer,
    publicBaseUrl,
    authorizationServer,
    connectClientId,
    connectClientSecret,
    tokenVaultClientId,
    tokenVaultClientSecret,
    googleConnection,
    tokenVaultConnection,
  };
}
