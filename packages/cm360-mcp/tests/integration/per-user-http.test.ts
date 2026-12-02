// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * Per-user mode through the real cm360 transport, tools and services: Auth0
 * tokens verified against a local JWKS, Token Vault and CM360 stubbed at
 * `fetch`. Covers both request eras, the not-connected tool error, the write
 * scope, the sign-in routes and the authorization-server metadata.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import pino from "pino";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";

const ISSUER = "https://tenant.example.test/";
const BASE = "https://mcp.example.test";
const RESOURCE = `${BASE}/mcp`;
const CM360 = "https://dfareporting.googleapis.com/dfareporting/v5";
const SCOPES =
  "https://www.googleapis.com/auth/dfareporting https://www.googleapis.com/auth/dfatrafficking";

const ENV: Record<string, string> = {
  MCP_AUTH_MODE: "oauth",
  MCP_OAUTH_ISSUER: ISSUER,
  MCP_RESOURCE_URI: RESOURCE,
  MCP_AUTHORIZATION_SERVERS: BASE,
  AUTH0_CONNECT_CLIENT_ID: "connect-client",
  AUTH0_CONNECT_CLIENT_SECRET: "connect-secret-value",
  AUTH0_TOKEN_VAULT_CLIENT_ID: "vault-client",
  AUTH0_TOKEN_VAULT_CLIENT_SECRET: "vault-secret-value",
  AUTH0_TOKEN_VAULT_CONNECTION: "google-cm360",
};

let jwksServer: Server;
let privateKey: KeyObject;
const savedEnv: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;

/** Users whose Google account is connected, and what Token Vault last saw. */
const connected = new Set<string>();
const vaultSubjects: string[] = [];
const cm360Tokens: string[] = [];

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function tokenFor(sub: string, scope = "mcp:read", expiresIn = 3600): string {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "ES256", kid: "k1", typ: "JWT" });
  const body = b64({
    iss: ISSUER,
    aud: RESOURCE,
    sub,
    scope,
    iat: now,
    exp: now + expiresIn,
    jti: randomUUID(),
  });
  const signature = sign("sha256", Buffer.from(`${head}.${body}`), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${head}.${body}.${signature}`;
}

/** The sub a token names (tests only; the server verifies tokens). */
function subOf(token: string): string {
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).sub;
}

const stubFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === `${ISSUER}oauth/token`) {
    const body = JSON.parse(String(init?.body));
    vaultSubjects.push(body.subject_token);
    const sub = subOf(body.subject_token);
    if (!connected.has(sub)) {
      return Response.json(
        { error: "federated_connection_refresh_token_not_found" },
        { status: 401 }
      );
    }
    return Response.json({ access_token: `google-${sub}`, expires_in: 3600, scope: SCOPES });
  }
  if (url.startsWith(CM360)) {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    cm360Tokens.push(auth);
    return Response.json({ items: [{ profileId: "1", userName: auth.replace("Bearer ", "") }] });
  }
  return realFetch(input, init);
});

type App = { request: (path: string, init?: RequestInit) => Promise<Response> };
let app: App;
let shutdown: () => Promise<void>;

beforeAll(async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  privateKey = pair.privateKey;
  const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid: "k1", alg: "ES256" };
  jwksServer = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  const jwksUri = `http://127.0.0.1:${(jwksServer.address() as AddressInfo).port}/jwks`;

  for (const key of [...Object.keys(ENV), "MCP_JWKS_URI"]) savedEnv[key] = process.env[key];
  Object.assign(process.env, ENV, { MCP_JWKS_URI: jwksUri });
  vi.stubGlobal("fetch", stubFetch);

  // The config module reads the environment at import.
  vi.resetModules();
  const { mcpConfig } = await import("../../src/config/index.js");
  const { createMcpHttpServer } = await import(
    "../../src/mcp-server/transports/streamable-http-transport.js"
  );
  const built = createMcpHttpServer(
    { ...mcpConfig, host: "0.0.0.0", mcpAllowedHosts: "mcp.example.test", nodeEnv: "test" },
    pino({ level: "silent" })
  );
  app = built.app as unknown as App;
  shutdown = built.shutdown;
});

afterAll(async () => {
  await shutdown?.();
  vi.unstubAllGlobals();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
});

afterEach(() => {
  vaultSubjects.length = 0;
  cm360Tokens.length = 0;
});

async function readRpc(res: Response): Promise<Record<string, any>> {
  const text = await res.text();
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(data[data.length - 1]!);
  }
  return JSON.parse(text);
}

const baseHeaders = (token?: string): Record<string, string> => ({
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

/** 2025-era: initialize a session, then call a tool on it. */
async function legacySession(token: string): Promise<string> {
  const res = await app.request(`${BASE}/mcp`, {
    method: "POST",
    headers: { ...baseHeaders(token), "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.0" },
      },
    }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("mcp-session-id")!;
}

function legacyCall(token: string, sessionId: string, name: string, args = {}) {
  return app.request(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      ...baseHeaders(token),
      "mcp-protocol-version": "2025-06-18",
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
}

/** 2026-07-28: stateless, per-request envelope. */
function modernCall(token: string, name: string, args = {}) {
  return app.request(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      ...baseHeaders(token),
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
          [CLIENT_INFO_META_KEY]: { name: "test", version: "0.0.0" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });
}

function toolText(rpc: Record<string, any>): string {
  return rpc.result?.content?.[0]?.text ?? "";
}

describe("cm360 per-user mode", () => {
  it("answers /mcp without a token with 401 and the metadata link", async () => {
    const res = await app.request(`${BASE}/mcp`, {
      method: "POST",
      headers: { ...baseHeaders(), "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${BASE}/.well-known/oauth-protected-resource"`
    );
  });

  it("lists this server as the authorization server, which sends tokens to Auth0", async () => {
    const prm = await (await app.request(`${BASE}/.well-known/oauth-protected-resource`)).json();
    expect(prm.authorization_servers).toEqual([BASE]);
    const asm = await (await app.request(`${BASE}/.well-known/oauth-authorization-server`)).json();
    expect(asm).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/authorize`,
      token_endpoint: `${ISSUER}oauth/token`,
    });
    expect(asm).not.toHaveProperty("registration_endpoint");
  });

  it("serves the connect step on the public origin", async () => {
    const res = await app.request(`${BASE}/connect`);
    expect(res.status).toBe(302);
    const login = new URL(res.headers.get("location")!);
    expect(`${login.origin}${login.pathname}`).toBe(`${ISSUER}authorize`);
    expect(login.searchParams.get("redirect_uri")).toBe(`${BASE}/connect/callback`);
  });

  it("refuses the connect step on a host that is not allowed", async () => {
    expect((await app.request("https://evil.example.test/connect")).status).toBe(403);
  });

  it("a user who has not connected Google gets a tool error with the /connect link, not a 401", async () => {
    const token = tokenFor("auth0|nobody");
    const sessionId = await legacySession(token);
    const res = await legacyCall(token, sessionId, "cm360_list_user_profiles");
    expect(res.status).toBe(200);
    const rpc = await readRpc(res);
    expect(rpc.result.isError).toBe(true);
    expect(toolText(rpc)).toContain(`${BASE}/connect`);

    // The session survives: the next call is not a 401.
    const again = await legacyCall(token, sessionId, "cm360_list_user_profiles");
    expect(again.status).toBe(200);
    expect(cm360Tokens).toEqual([]);
  });

  it("each user's CM360 calls carry their own Google token (2025 session path)", async () => {
    connected.add("auth0|alice").add("auth0|bob");
    const alice = tokenFor("auth0|alice");
    const bob = tokenFor("auth0|bob");
    const aliceSession = await legacySession(alice);
    const bobSession = await legacySession(bob);

    const a = await readRpc(await legacyCall(alice, aliceSession, "cm360_list_user_profiles"));
    const b = await readRpc(await legacyCall(bob, bobSession, "cm360_list_user_profiles"));
    expect(a.result.isError).toBeFalsy();
    expect(b.result.isError).toBeFalsy();
    expect(cm360Tokens).toEqual(["Bearer google-auth0|alice", "Bearer google-auth0|bob"]);
  });

  it("each user's CM360 calls carry their own Google token (2026 stateless path)", async () => {
    connected.add("auth0|carol");
    const rpc = await readRpc(
      await modernCall(tokenFor("auth0|carol"), "cm360_list_user_profiles")
    );
    expect(rpc.result.isError).toBeFalsy();
    expect(cm360Tokens).toEqual(["Bearer google-auth0|carol"]);
  });

  it("a refreshed Auth0 token on a held session is the one exchanged", async () => {
    connected.add("auth0|dave");
    const first = tokenFor("auth0|dave", "mcp:read", 600);
    const sessionId = await legacySession(first);
    const refreshed = tokenFor("auth0|dave", "mcp:read", 3600);
    const rpc = await readRpc(await legacyCall(refreshed, sessionId, "cm360_list_user_profiles"));
    expect(rpc.result.isError).toBeFalsy();
    expect(vaultSubjects).toEqual([refreshed]);
  });

  it("a write tool needs mcp:write (403 insufficient_scope)", async () => {
    connected.add("auth0|erin");
    const res = await modernCall(tokenFor("auth0|erin"), "cm360_delete_entity", {
      profileId: "1",
      entityType: "campaign",
      entityId: "2",
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toContain('scope="mcp:write"');
  });
});
