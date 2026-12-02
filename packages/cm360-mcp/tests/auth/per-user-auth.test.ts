// Copyright (c) Cesteral AB. Licensed under the Apache License, Version 2.0.
// See LICENSE.md in the project root for full license terms.

import { describe, expect, it, vi } from "vitest";
import { JsonRpcErrorCode, McpError, type AuthStrategy } from "@cesteral/shared";
import {
  createUserGoogleAdapter,
  PerUserAuthStrategy,
  UserTokenStore,
} from "../../src/auth/per-user-auth.js";
import type { TokenVault } from "../../src/auth/token-vault.js";

/** An unsigned token carrying `exp` (the inner strategy is faked here). */
function token(name: string, expSeconds: number): string {
  const body = Buffer.from(JSON.stringify({ sub: name, exp: expSeconds })).toString("base64url");
  return `h.${body}.${name}`;
}

describe("UserTokenStore", () => {
  it("keeps each user's token that expires last", () => {
    let now = 1_000_000;
    const store = new UserTokenStore(() => now);
    store.record("a", "a-late", now + 60_000);
    store.record("a", "a-early", now + 30_000);
    store.record("b", "b-1", now + 10_000);
    expect(store.current("a")).toBe("a-late");
    expect(store.current("b")).toBe("b-1");
    now += 10_000;
    expect(store.current("b")).toBeUndefined();
  });

  it("drops expired entries and never records an expired token", () => {
    let now = 1_000_000;
    const store = new UserTokenStore(() => now);
    store.record("a", "old", now - 1);
    expect(store.size).toBe(0);
    store.record("b", "b", now + 1_000);
    now += 2_000;
    store.record("c", "c", now + 1_000);
    expect(store.size).toBe(1);
  });
});

describe("createUserGoogleAdapter", () => {
  it("exchanges the user's current Auth0 token", async () => {
    const store = new UserTokenStore();
    store.record("a", "auth0-a", Date.now() + 60_000);
    const vault: TokenVault = { getGoogleToken: vi.fn(async () => "google-a") };
    const adapter = createUserGoogleAdapter("a", store, vault);
    await expect(adapter.getAccessToken()).resolves.toBe("google-a");
    expect(vault.getGoogleToken).toHaveBeenCalledWith("a", "auth0-a");
  });

  it("never exchanges an expired Auth0 token", async () => {
    let now = 1_000_000;
    const store = new UserTokenStore(() => now);
    store.record("a", "auth0-a", now + 1_000);
    now += 1_000;
    const vault: TokenVault = { getGoogleToken: vi.fn() };
    const error = await createUserGoogleAdapter("a", store, vault)
      .getAccessToken()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).code).toBe(JsonRpcErrorCode.Unauthorized);
    expect(vault.getGoogleToken).not.toHaveBeenCalled();
  });

  it("validate() makes no upstream call", async () => {
    const vault: TokenVault = { getGoogleToken: vi.fn() };
    await createUserGoogleAdapter("a", new UserTokenStore(), vault).validate();
    expect(vault.getGoogleToken).not.toHaveBeenCalled();
  });
});

describe("PerUserAuthStrategy", () => {
  const exp = Math.floor(Date.now() / 1000) + 3600;

  function inner(sub: string | undefined): AuthStrategy {
    return {
      verify: vi.fn(async () => ({
        authInfo: { clientId: sub ?? "x", subject: sub, authType: "oauth", scopes: ["mcp:read"] },
        credentialFingerprint: `fp-${sub}`,
      })),
    };
  }

  it("records the caller's token on verify and on the fingerprint check", async () => {
    const store = new UserTokenStore();
    const vault: TokenVault = { getGoogleToken: vi.fn(async () => "g") };
    const strategy = new PerUserAuthStrategy(inner("a"), store, vault);

    const first = token("first", exp);
    const result = await strategy.verify({ authorization: `Bearer ${first}` });
    expect(result.authInfo.authType).toBe("oauth");
    expect(result.credentialFingerprint).toBe("fp-a");
    expect(store.current("a")).toBe(first);

    const later = token("later", exp + 60);
    await expect(
      strategy.getCredentialFingerprint({ authorization: `Bearer ${later}` })
    ).resolves.toBe("fp-a");
    expect(store.current("a")).toBe(later);

    await (result.googleAuthAdapter as { getAccessToken(): Promise<string> }).getAccessToken();
    expect(vault.getGoogleToken).toHaveBeenCalledWith("a", later);
  });

  it("rejects a verified token without a subject", async () => {
    const strategy = new PerUserAuthStrategy(inner(undefined), new UserTokenStore(), {
      getGoogleToken: vi.fn(),
    });
    await expect(strategy.verify({ authorization: `Bearer ${token("x", exp)}` })).rejects.toThrow(
      /Invalid token/
    );
  });

  it("propagates the inner strategy's rejection", async () => {
    const failing: AuthStrategy = {
      verify: vi.fn(async () => {
        throw new McpError(JsonRpcErrorCode.Unauthorized, "Token has expired");
      }),
    };
    const strategy = new PerUserAuthStrategy(failing, new UserTokenStore(), {
      getGoogleToken: vi.fn(),
    });
    await expect(strategy.verify({ authorization: "Bearer x" })).rejects.toThrow(/expired/);
  });
});
