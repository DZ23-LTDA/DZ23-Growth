import { describe, expect, it, vi } from "vitest";

import {
  InMemoryIntegrationConnectionRepository,
  IntegrationConnectionError,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
  type IntegrationAuditEvent,
  type IntegrationAuditRecorder,
} from "../api/src/integration-connections/index.js";

const scope = {
  tenantId: "00000000-0000-4000-8000-000000000001",
  companyId: "00000000-0000-4000-8000-000000000011",
  actorId: "00000000-0000-4000-8000-000000000111",
};

class AuditSpy implements IntegrationAuditRecorder {
  readonly events: IntegrationAuditEvent[] = [];

  async record(event: IntegrationAuditEvent): Promise<void> {
    this.events.push(event);
  }
}

function setup(
  fetcher: typeof fetch = vi.fn(
    async () => Response.json({ ok: true }, { status: 200 }),
  ),
) {
  const audit = new AuditSpy();
  const repository = new InMemoryIntegrationConnectionRepository(undefined, audit);
  const crypto = new IntegrationCredentialCrypto({
    secret: "0123456789abcdef0123456789abcdef",
    keyId: "integration-key-2026-01",
  });
  const providers = new IntegrationProviderRegistry({
    fetch: fetcher,
    timeoutMs: 100,
  });
  return {
    repository,
    audit,
    service: new IntegrationConnectionService({
      repository,
      audit,
      crypto,
      providers,
      now: () => new Date("2026-07-25T12:00:00.000Z"),
    }),
  };
}

describe("IntegrationConnectionService", () => {
  it("F7-ON-AUTO: conexão ligada pelo DZ23 não é trocada, testada nem removida, e a resposta não traz a conta", async () => {
    const { service, repository, audit } = setup();
    const crypto = new IntegrationCredentialCrypto({ secret: "0123456789abcdef0123456789abcdef", keyId: "integration-key-2026-01" });
    const id = "00000000-0000-4000-8000-0000000000aa";
    const at = new Date("2026-07-25T12:00:00.000Z");
    const context = { tenantId: scope.tenantId, companyId: scope.companyId, providerId: "open_notas_br" as const, connectionId: id };
    await repository.upsert({ id, tenantId: scope.tenantId, companyId: scope.companyId, providerId: "open_notas_br", status: "connected", managedAccountId: "conta-SINTETICA-1",
      credential: crypto.encrypt("nb_SINTETICO-chave-da-empresa", context), lastTestedAt: at, createdAt: at, updatedAt: at });
    const refused = { code: "INTEGRATION_CONNECTION_MANAGED", statusCode: 409 };
    await expect(service.save(scope, "open_notas_br", { apiKey: "nb_SINTETICO-outra-chave-000" })).rejects.toMatchObject(refused);
    await expect(service.test(scope, "open_notas_br")).rejects.toMatchObject(refused);
    await expect(service.disconnect(scope, "open_notas_br")).rejects.toMatchObject(refused);
    const listed = await service.list(scope);
    expect(listed).toEqual([expect.objectContaining({ id, managed: true })]);
    expect(JSON.stringify([listed, audit.events])).not.toMatch(/nb_SINTETICO|conta-SINTETICA/u);
    // A identidade que a nota guarda é a da conta: trocar a chave dela não solta as notas em aberto.
    const before = (await service.resolveRuntimeCredential(scope, "open_notas_br"))!;
    await repository.upsert({ id, tenantId: scope.tenantId, companyId: scope.companyId, providerId: "open_notas_br", status: "connected", managedAccountId: "conta-SINTETICA-1",
      credential: crypto.encrypt("nb_SINTETICO-chave-trocada-02", context), lastTestedAt: at, createdAt: at, updatedAt: at });
    const after = (await service.resolveRuntimeCredential(scope, "open_notas_br"))!;
    expect(after.apiKey).not.toBe(before.apiKey);
    expect(after.connectionRef).toBe(before.connectionRef);
  });

  it("validates, encrypts and returns no credential material", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response("{}", { status: 200 }));
    const { service, repository, audit } = setup(fetcher);

    const result = await service.save(scope, "deepseek", {
      apiKey: "sk-secret-customer-value",
    });

    expect(result).toEqual(
      expect.objectContaining({
        providerId: "deepseek",
        status: "connected",
        tenantId: scope.tenantId,
        companyId: scope.companyId,
      }),
    );
    expect(JSON.stringify(result)).not.toContain("sk-secret");
    const stored = await repository.find(scope, "deepseek");
    expect(stored?.credential.ciphertext).not.toContain("sk-secret");
    expect(stored?.credential.algorithm).toBe("AES-256-GCM");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(audit.events).toEqual([
      expect.objectContaining({
        operation: "save",
        outcome: "success",
        actorId: scope.actorId,
      }),
    ]);
  });

  it("isolates records by tenant and company", async () => {
    const { service } = setup();
    await service.save(scope, "focus_nfe", { apiKey: "secret-key-company-a" });
    await service.save(
      { ...scope, companyId: "00000000-0000-4000-8000-000000000022" },
      "focus_nfe",
      { apiKey: "secret-key-company-b" },
    );

    expect(await service.list(scope)).toHaveLength(1);
    expect(
      await service.list({
        tenantId: scope.tenantId,
        companyId: "00000000-0000-4000-8000-000000000022",
      }),
    ).toHaveLength(1);
    expect(
      await service.list({
        tenantId: "00000000-0000-4000-8000-000000000099",
        companyId: scope.companyId,
      }),
    ).toEqual([]);
  });

  it("resolves a connected credential only for the matching runtime scope", async () => {
    const { service } = setup();
    await service.save(scope, "deepseek", {
      apiKey: "123456789:tenant-bot-secret",
    });

    await expect(
      service.resolveRuntimeCredential(scope, "deepseek"),
    ).resolves.toEqual({
      apiKey: "123456789:tenant-bot-secret",
      baseUrl: "https://api.deepseek.com",
      connectionRef: expect.stringMatching(/^[0-9a-f-]{36}:[0-9a-f]{32}$/u),
    });
    await expect(
      service.resolveRuntimeCredential(
        { ...scope, companyId: "00000000-0000-4000-8000-000000000099" },
        "deepseek",
      ),
    ).resolves.toBeUndefined();
  });

  it("F4-FIX-DS-D (item 7): a identidade da conexão muda ao gravar outra credencial, não ao testar, e não deriva do segredo", async () => {
    const { service } = setup();
    await service.save(scope, "deepseek", { apiKey: "sk-conta-A-SINTETICA" });
    const first = (await service.resolveRuntimeCredential(scope, "deepseek"))!.connectionRef;
    await service.test(scope, "deepseek");
    expect((await service.resolveRuntimeCredential(scope, "deepseek"))!.connectionRef).toBe(first);
    await service.save(scope, "deepseek", { apiKey: "sk-conta-B-SINTETICA" });
    const second = (await service.resolveRuntimeCredential(scope, "deepseek"))!.connectionRef;
    expect(second).not.toBe(first);
    // Mesma conexão (o id não muda), outra credencial.
    expect(second.split(":")[0]).toBe(first.split(":")[0]);
    expect(second).not.toContain("conta-B");
  });

  it("retests the encrypted credential and records a safe error state", async () => {
    let responseStatus = 200;
    const fetcher = vi.fn<typeof fetch>(
      async () => new Response("{}", { status: responseStatus }),
    );
    const { service, repository, audit } = setup(fetcher);
    await service.save(scope, "deepseek", { apiKey: "hubspot-secret-key" });
    responseStatus = 401;

    await expect(service.test(scope, "deepseek")).rejects.toMatchObject({
      code: "INTEGRATION_CREDENTIAL_REJECTED",
    });
    const stored = await repository.find(scope, "deepseek");
    expect(stored).toMatchObject({
      status: "error",
      lastErrorCode: "INTEGRATION_CREDENTIAL_REJECTED",
    });
    expect(audit.events.at(-1)).toMatchObject({
      operation: "test",
      outcome: "failure",
      errorCode: "INTEGRATION_CREDENTIAL_REJECTED",
    });
  });

  it("disconnects only the selected scoped provider", async () => {
    const { service, audit } = setup();
    await service.save(scope, "deepseek", { apiKey: "slack-secret-key" });
    await service.save(scope, "focus_nfe", { apiKey: "notion-secret-key" });

    await service.disconnect(scope, "deepseek");

    expect((await service.list(scope)).map((item) => item.providerId)).toEqual([
      "focus_nfe",
    ]);
    expect(audit.events.at(-1)).toMatchObject({
      operation: "disconnect",
      outcome: "success",
    });
  });

  it("does not overwrite a working credential when replacement validation fails", async () => {
    let responseStatus = 200;
    const { service, repository } = setup(
      vi.fn(async () => new Response("{}", { status: responseStatus })),
    );
    await service.save(scope, "focus_nfe", { apiKey: "working-secret-key" });
    const before = await repository.find(scope, "focus_nfe");
    responseStatus = 401;

    await expect(
      service.save(scope, "focus_nfe", { apiKey: "bad-secret-key" }),
    ).rejects.toBeInstanceOf(IntegrationConnectionError);

    expect(await repository.find(scope, "focus_nfe")).toEqual(before);
  });

  it("normalizes raw transport failures from specialized validators before auditing", async () => {
    const { service, repository, audit } = setup(
      vi.fn(async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("sensitive host detail"), { code: "ENOTFOUND" }),
        });
      }),
    );

    await expect(service.save(scope, "deepseek", { apiKey: "customer-secret-key" }))
      .rejects.toMatchObject({ code: "INTEGRATION_PROVIDER_DNS_FAILED", statusCode: 502 });
    expect(await repository.find(scope, "deepseek")).toBeNull();
    expect(audit.events.at(-1)).toMatchObject({
      operation: "save", outcome: "failure", errorCode: "INTEGRATION_PROVIDER_DNS_FAILED",
    });
  });

  it("stores, retests and resolves compound credentials without exposing them", async () => {
    const repository = new InMemoryIntegrationConnectionRepository();
    const audit = new AuditSpy();
    const validateCredentialSet = vi.fn(async () => ({}));
    const providers = {
      get: vi.fn(() => ({
        id: "deepseek",
        displayName: "Compound provider",
        defaultBaseUrl: "https://api.example.com",
        validate: vi.fn(),
        credentialFields: ["workspaceId", "accessToken", "model"],
        validateCredentialSet,
      })),
    } as unknown as IntegrationProviderRegistry;
    const service = new IntegrationConnectionService({
      repository,
      audit,
      providers,
      crypto: new IntegrationCredentialCrypto({
        secret: "0123456789abcdef0123456789abcdef",
        keyId: "integration-key-2026-01",
      }),
      now: () => new Date("2026-07-25T12:00:00.000Z"),
    });
    const credentials = {
      workspaceId: "workspace-123456789",
      accessToken: "provider-auth-secret",
      model: "deepseek-flash",
    };

    const result = await service.saveCredentialSet(scope, "deepseek", {
      credentials,
    });
    expect(JSON.stringify(result)).not.toContain("provider-auth-secret");
    expect(JSON.stringify(await repository.find(scope, "deepseek"))).not.toContain(
      "provider-auth-secret",
    );
    await expect(
      service.resolveRuntimeCredential(scope, "deepseek"),
    ).resolves.toBeUndefined();
    await expect(
      service.resolveRuntimeCredentialSet(scope, "deepseek"),
    ).resolves.toEqual({
      credentials,
      baseUrl: "https://api.example.com",
    });

    await service.test(scope, "deepseek");
    expect(validateCredentialSet).toHaveBeenCalledTimes(2);
  });

  it("encrypts Meta WhatsApp credentials and resolves them only for the owning company", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => String(input).includes('/phone_numbers')
      ? Response.json({ data: [{ id: 'phone-company-a' }] })
      : Response.json({ id: 'phone-company-a', verified_name: 'Company A' }));
    const { service, repository } = setup(fetcher);
    const credentials = {
      accessToken: 'meta-company-a-access-token',
      phoneNumberId: 'phone-company-a',
      wabaId: 'waba-company-a',
      verifyToken: 'meta-company-a-verify-token',
      appSecret: 'meta-company-a-app-secret',
    };

    const view = await service.saveCredentialSet(scope, 'meta_whatsapp', { credentials });
    expect(view.webhookPath).toBe(`/api/webhooks/integrations/meta/whatsapp/${view.id}`);
    expect(JSON.stringify(view)).not.toContain(credentials.accessToken);
    expect(JSON.stringify(await repository.find(scope, 'meta_whatsapp'))).not.toContain(credentials.accessToken);
    await expect(service.resolveRuntimeCredentialSet(scope, 'meta_whatsapp')).resolves.toEqual({
      credentials,
      baseUrl: 'https://graph.facebook.com',
    });
    await expect(service.resolveRuntimeCredentialSet({ ...scope, companyId: 'company-b' }, 'meta_whatsapp')).resolves.toBeUndefined();
  });

  it("rejects compound fields outside the provider contract", async () => {
    const { repository, audit } = setup();
    const providers = {
      get: vi.fn(() => ({
        id: "deepseek",
        displayName: "Compound provider",
        validate: vi.fn(),
        credentialFields: ["workspaceId", "accessToken"],
        validateCredentialSet: vi.fn(async () => ({})),
      })),
    } as unknown as IntegrationProviderRegistry;
    const service = new IntegrationConnectionService({
      repository,
      audit,
      providers,
      crypto: new IntegrationCredentialCrypto({
        secret: "0123456789abcdef0123456789abcdef",
        keyId: "integration-key-2026-01",
      }),
    });

    await expect(
      service.saveCredentialSet(scope, "deepseek", {
        credentials: {
          workspaceId: "workspace-123456789",
          accessToken: "auth-secret",
          injectedField: "must-not-be-accepted",
        },
      }),
    ).rejects.toMatchObject({
      code: "INTEGRATION_CREDENTIAL_FIELDS_INVALID",
    });
    expect(await repository.find(scope, "deepseek")).toBeNull();
  });
});
