import { describe, expect, it } from "vitest";

import {
  InMemoryIntegrationOAuthGrantRepository,
  InMemoryIntegrationOAuthStateRepository,
  IntegrationCredentialCrypto,
  IntegrationOAuthCrypto,
  IntegrationOAuthPersistenceService,
  type IntegrationOAuthAuditEvent,
  type IntegrationOAuthAuditRecorder,
} from "../api/src/integration-connections/index.js";

const actorScope = {
  tenantId: "00000000-0000-4000-8000-000000000001",
  companyId: "00000000-0000-4000-8000-000000000011",
  actorId: "user-1",
};

class AuditSpy implements IntegrationOAuthAuditRecorder {
  readonly events: IntegrationOAuthAuditEvent[] = [];
  async record(event: IntegrationOAuthAuditEvent): Promise<void> {
    this.events.push(event);
  }
}

function setup() {
  const audit = new AuditSpy();
  const oauthCrypto = new IntegrationOAuthCrypto(new IntegrationCredentialCrypto({
    secret: "0123456789abcdef0123456789abcdef",
    keyId: "oauth-key-1",
  }));
  const grants = new InMemoryIntegrationOAuthGrantRepository();
  const states = new InMemoryIntegrationOAuthStateRepository();
  return {
    audit,
    grants,
    states,
    crypto: oauthCrypto,
    service: new IntegrationOAuthPersistenceService({
      states,
      grants,
      audit,
      crypto: oauthCrypto,
      now: () => new Date("2026-07-25T12:00:00.000Z"),
    }),
  };
}

describe("IntegrationOAuthPersistenceService", () => {
  it("creates PKCE S256 state without persisting plaintext and consumes it once", async () => {
    const { service, states } = setup();
    const start = await service.createAuthorizationState(actorScope, {
      providerId: "google_calendar",
      redirectUri: "https://www.dz23.com.br/settings/integrations/oauth/callback",
      scopes: ["calendar.readonly", "openid", "openid"],
    });

    expect(start.state).toMatch(/^[A-Za-z0-9_-]{40,128}$/u);
    expect(start.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(start.codeChallengeMethod).toBe("S256");
    expect(JSON.stringify(states)).not.toContain(start.state);

    const consumed = await service.consumeAuthorizationState(
      actorScope,
      "google_calendar",
      start.state,
    );
    expect(consumed.codeVerifier).toMatch(/^[A-Za-z0-9_-]{80,100}$/u);
    expect(consumed.scopes).toEqual(["calendar.readonly", "openid"]);

    await expect(service.consumeAuthorizationState(
      actorScope,
      "google_calendar",
      start.state,
    )).rejects.toMatchObject({ code: "INTEGRATION_OAUTH_STATE_INVALID_OR_EXPIRED" });
  });

  it("binds state to tenant, company, actor and provider", async () => {
    const { service } = setup();
    const start = await service.createAuthorizationState(actorScope, {
      providerId: "google_workspace",
      redirectUri: "https://www.dz23.com.br/settings/integrations/oauth/callback",
      scopes: ["User.Read"],
    });

    await expect(service.consumeAuthorizationState(
      { ...actorScope, actorId: "user-2" },
      "google_workspace",
      start.state,
    )).rejects.toMatchObject({ code: "INTEGRATION_OAUTH_STATE_INVALID_OR_EXPIRED" });
    await expect(service.consumeAuthorizationState(
      actorScope,
      "google_calendar",
      start.state,
    )).rejects.toMatchObject({ code: "INTEGRATION_OAUTH_STATE_INVALID_OR_EXPIRED" });
  });

  it("encrypts compound token sets, exposes only metadata and rotates versions", async () => {
    const { service, grants, crypto, audit } = setup();
    const first = await service.saveGrant(actorScope, {
      providerId: "google_drive",
      tokens: {
        accessToken: "access-secret",
        refreshToken: "refresh-secret",
        idToken: "identity-secret",
      },
      scopes: ["drive.file", "openid"],
      tokenType: "Bearer",
      expiresAt: new Date("2026-07-25T13:00:00.000Z"),
      externalAccountLabel: "conta@empresa.com.br",
    });

    expect(first.version).toBe(1);
    expect(JSON.stringify(first)).not.toContain("secret");
    const stored = await grants.find(actorScope, "google_drive");
    expect(JSON.stringify(stored)).not.toContain("access-secret");
    expect(crypto.decryptTokenSet(stored!.tokenEnvelope, stored!)).toEqual({
      accessToken: "access-secret",
      refreshToken: "refresh-secret",
      idToken: "identity-secret",
    });

    const second = await service.saveGrant(actorScope, {
      providerId: "google_drive",
      tokens: { accessToken: "rotated-access", refreshToken: "rotated-refresh" },
      scopes: ["drive.file"],
      tokenType: "Bearer",
      operation: "refresh",
    });
    expect(second.id).toBe(first.id);
    expect(second.version).toBe(2);
    expect(second.externalAccountLabel).toBe("conta@empresa.com.br");
    const refreshed = await service.getRuntimeTokens(actorScope, "google_drive");
    expect(refreshed.tokens).toEqual({
      accessToken: "rotated-access",
      refreshToken: "rotated-refresh",
      idToken: "identity-secret",
    });
    expect(audit.events.map((event) => event.operation)).toEqual([
      "authorize_exchange",
      "refresh",
    ]);
  });

  it("revokes only the scoped grant and blocks runtime token access", async () => {
    const { service } = setup();
    await service.saveGrant(actorScope, {
      providerId: "gmail",
      tokens: { accessToken: "tenant-a-token" },
      scopes: ["gmail.send"],
      tokenType: "Bearer",
    });
    await service.saveGrant(
      { ...actorScope, companyId: "00000000-0000-4000-8000-000000000022" },
      {
        providerId: "gmail",
        tokens: { accessToken: "tenant-b-token" },
        scopes: ["gmail.send"],
        tokenType: "Bearer",
      },
    );

    expect(await service.revoke(actorScope, "gmail")).toBe(true);
    await expect(service.getRuntimeTokens(actorScope, "gmail"))
      .rejects.toMatchObject({ code: "INTEGRATION_OAUTH_GRANT_NOT_ACTIVE" });
    const other = await service.getRuntimeTokens(
      { ...actorScope, companyId: "00000000-0000-4000-8000-000000000022" },
      "gmail",
    );
    expect(other.tokens.accessToken).toBe("tenant-b-token");
  });

  it("rejects unsafe redirects, empty scopes and invalid token sets", async () => {
    const { service } = setup();
    await expect(service.createAuthorizationState(actorScope, {
      providerId: "gmail",
      redirectUri: ["https://user", "pass@evil.example/callback"].join(":"),
      scopes: ["gmail.send"],
    })).rejects.toMatchObject({ code: "INTEGRATION_OAUTH_REDIRECT_URI_INVALID" });
    await expect(service.createAuthorizationState(actorScope, {
      providerId: "gmail",
      redirectUri: "https://www.dz23.com.br/callback",
      scopes: [],
    })).rejects.toMatchObject({ code: "INTEGRATION_OAUTH_SCOPES_INVALID" });
    await expect(service.saveGrant(actorScope, {
      providerId: "gmail",
      tokens: { accessToken: "" },
      scopes: ["gmail.send"],
      tokenType: "Bearer",
    })).rejects.toMatchObject({ code: "INTEGRATION_OAUTH_TOKEN_SET_INVALID" });
  });

  it("records successful and failed runtime operations against the scoped grant", async () => {
    const { service, audit } = setup();
    await service.saveGrant(actorScope, {
      providerId: "gmail",
      tokens: { accessToken: "runtime-access-token" },
      scopes: ["gmail.modify"],
      tokenType: "Bearer",
    });

    await service.recordRuntimeOperation(
      actorScope,
      "gmail",
      "list_messages",
      "success",
    );
    await service.recordRuntimeOperation(
      actorScope,
      "gmail",
      "send_email",
      "failure",
      "GOOGLE_WORKSPACE_RATE_LIMITED",
    );

    expect(audit.events.slice(-2)).toEqual([
      expect.objectContaining({
        providerId: "gmail",
        operation: "list_messages",
        outcome: "success",
        grantId: expect.any(String),
      }),
      expect.objectContaining({
        providerId: "gmail",
        operation: "send_email",
        outcome: "failure",
        errorCode: "GOOGLE_WORKSPACE_RATE_LIMITED",
        grantId: expect.any(String),
      }),
    ]);
  });
});
