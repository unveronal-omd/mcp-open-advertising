// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it } from "vitest";
import { loadPerUserConfig, PER_USER_VARIABLES } from "../../src/config/per-user.js";

const FULL: Record<string, string> = {
  MCP_OAUTH_ISSUER: "https://tenant.eu.auth0.com/",
  MCP_RESOURCE_URI: "https://cm360.example.run.app/mcp",
  MCP_AUTHORIZATION_SERVERS: "https://cm360.example.run.app",
  AUTH0_CONNECT_CLIENT_ID: "connect-id",
  AUTH0_CONNECT_CLIENT_SECRET: "connect-secret",
  AUTH0_TOKEN_VAULT_CLIENT_ID: "vault-id",
  AUTH0_TOKEN_VAULT_CLIENT_SECRET: "vault-secret",
};

describe("loadPerUserConfig", () => {
  it("is off when no Auth0 client setting is set, in any mode", () => {
    expect(loadPerUserConfig({}, "oauth")).toBeUndefined();
    expect(loadPerUserConfig({}, "google-headers")).toBeUndefined();
    expect(loadPerUserConfig({ MCP_OAUTH_ISSUER: FULL.MCP_OAUTH_ISSUER }, "oauth")).toBeUndefined();
  });

  it("reads a full configuration", () => {
    expect(loadPerUserConfig(FULL, "oauth")).toEqual({
      issuer: "https://tenant.eu.auth0.com/",
      publicBaseUrl: "https://cm360.example.run.app",
      authorizationServer: "https://cm360.example.run.app",
      connectClientId: "connect-id",
      connectClientSecret: "connect-secret",
      tokenVaultClientId: "vault-id",
      tokenVaultClientSecret: "vault-secret",
      googleConnection: "google-oauth2",
      tokenVaultConnection: "google-oauth2",
    });
  });

  it("adds the issuer's trailing slash and takes named connections", () => {
    const cfg = loadPerUserConfig(
      {
        ...FULL,
        MCP_OAUTH_ISSUER: "https://tenant.eu.auth0.com",
        MCP_AUTHORIZATION_SERVERS: "https://cm360.example.run.app/",
        AUTH0_GOOGLE_CONNECTION: "google-signin",
        AUTH0_TOKEN_VAULT_CONNECTION: "google-cm360",
      },
      "oauth"
    );
    expect(cfg).toMatchObject({
      issuer: "https://tenant.eu.auth0.com/",
      authorizationServer: "https://cm360.example.run.app/",
      googleConnection: "google-signin",
      tokenVaultConnection: "google-cm360",
    });
  });

  it.each(PER_USER_VARIABLES)("stops startup when only %s is missing", (name) => {
    expect(() => loadPerUserConfig({ ...FULL, [name]: "" }, "oauth")).toThrow(/set together/);
  });

  it("stops startup outside oauth mode", () => {
    expect(() => loadPerUserConfig(FULL, "jwt")).toThrow(/MCP_AUTH_MODE=oauth/);
  });

  it.each([
    ["an http issuer", { MCP_OAUTH_ISSUER: "http://tenant.eu.auth0.com/" }, /MCP_OAUTH_ISSUER/],
    ["a resource not at /mcp", { MCP_RESOURCE_URI: "https://cm360.example.run.app/" }, /\/mcp/],
    ["no authorization server", { MCP_AUTHORIZATION_SERVERS: "" }, /MCP_AUTHORIZATION_SERVERS/],
    [
      "Auth0 as the authorization server",
      { MCP_AUTHORIZATION_SERVERS: "https://tenant.eu.auth0.com/" },
      /MCP_AUTHORIZATION_SERVERS/,
    ],
    ["a bad connection name", { AUTH0_TOKEN_VAULT_CONNECTION: "a b" }, /connection name/],
  ])("stops startup on %s", (_name, override, message) => {
    expect(() => loadPerUserConfig({ ...FULL, ...override }, "oauth")).toThrow(message);
  });

  it("allows loopback http for a local run", () => {
    const cfg = loadPerUserConfig(
      {
        ...FULL,
        MCP_RESOURCE_URI: "http://localhost:3008/mcp",
        MCP_AUTHORIZATION_SERVERS: "http://localhost:3008",
      },
      "oauth"
    );
    expect(cfg?.publicBaseUrl).toBe("http://localhost:3008");
  });
});
