// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

/**
 * `extraRoutes` on the transport factory: extra routes are served, keep the
 * Host check, skip the Origin check, and can never shadow a factory route.
 */
import { describe, it, expect, afterEach } from "vitest";
import pino from "pino";
import {
  assertValidExtraRoutes,
  createMcpHttpTransport,
  type ExtraRoute,
  type TransportFactoryConfig,
  type TransportFactoryAppConfig,
} from "../../src/utils/transport/mcp-http-transport-factory.js";
import { SessionServiceStore } from "../../src/utils/transport/session-store.js";
import { NoAuthStrategy } from "../../src/auth/auth-strategy.js";

let shutdown: (() => Promise<void>) | undefined;
afterEach(async () => {
  await shutdown?.();
  shutdown = undefined;
});

function makeApp(extraRoutes: ExtraRoute[], appConfig: Partial<TransportFactoryAppConfig> = {}) {
  const store = new SessionServiceStore<unknown>(10);
  const platformConfig: TransportFactoryConfig = {
    authStrategy: new NoAuthStrategy(),
    corsAllowHeaders: ["Content-Type"],
    authErrorHint: "none",
    sessionServiceStore: store as unknown as TransportFactoryConfig["sessionServiceStore"],
    createSessionForAuth: async () => ({ services: null }),
    createMcpServer: async () => ({ connect: async () => {}, close: async () => {} }),
    packageJsonPath: "nonexistent-package.json",
    extraRoutes,
  };
  const config: TransportFactoryAppConfig = {
    serviceName: "test-mcp",
    nodeEnv: "test",
    port: 0,
    host: "127.0.0.1",
    mcpAuthMode: "none",
    mcpStatefulSessionTimeoutMs: 60_000,
    ...appConfig,
  };
  const built = createMcpHttpTransport(config, pino({ level: "silent" }), platformConfig);
  shutdown = built.shutdown;
  return built.app as unknown as { request: (p: string, i?: RequestInit) => Promise<Response> };
}

const hello: ExtraRoute = {
  method: "GET",
  path: "/connect",
  handler: (c) => c.text(`hello ${new URL(c.req.url).searchParams.get("name") ?? ""}`),
};

describe("transport factory extraRoutes", () => {
  it("serves an extra route", async () => {
    const res = await makeApp([hello]).request("http://127.0.0.1/connect?name=x");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello x");
  });

  it("does not answer POST on an extra route", async () => {
    const res = await makeApp([hello]).request("http://127.0.0.1/connect", { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("keeps the Host check on extra routes", async () => {
    const res = await makeApp([hello]).request("http://evil.example/connect");
    expect(res.status).toBe(403);
  });

  it("applies MCP_ALLOWED_HOSTS to extra routes", async () => {
    const app = makeApp([hello], { host: "0.0.0.0", mcpAllowedHosts: "mcp.example.com" });
    expect((await app.request("http://mcp.example.com/connect")).status).toBe(200);
    expect((await app.request("http://other.example.com/connect")).status).toBe(403);
  });

  it("does not apply the Origin check (browser navigations arrive cross-site)", async () => {
    const res = await makeApp([hello]).request("http://127.0.0.1/connect", {
      headers: { origin: "https://accounts.google.com" },
    });
    expect(res.status).toBe(200);
  });

  it("leaves /health and /mcp to the factory", async () => {
    const app = makeApp([hello]);
    expect((await app.request("http://127.0.0.1/health")).status).toBe(200);
    expect((await app.request("http://127.0.0.1/mcp")).status).toBe(405);
  });

  it.each([
    "/mcp",
    "/mcp/",
    "/health",
    "/.well-known/oauth-protected-resource",
    "/.well-known/mcp/server-card.json",
  ])("refuses a route that would shadow %s", (path) => {
    const route: ExtraRoute = { method: "GET", path, handler: (c) => c.text("x") };
    expect(() => assertValidExtraRoutes([route])).toThrow(/shadow/);
    expect(() => makeApp([route])).toThrow(/shadow/);
  });

  it.each(["/connect/:id", "/*", "connect", "/a//b", "/a?b"])(
    "refuses a non-exact path %s",
    (path) => {
      expect(() =>
        assertValidExtraRoutes([{ method: "GET", path, handler: (c) => c.text("x") }])
      ).toThrow(/exact path/);
    }
  );

  it("refuses a duplicate route", () => {
    expect(() => assertValidExtraRoutes([hello, hello])).toThrow(/Duplicate/);
  });
});
