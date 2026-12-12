import { describe, expect, it, vi } from "vitest";

import {
  InMemoryIntegrationConnectionRepository,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
  type IntegrationAuditEvent,
  type IntegrationAuditRecorder,
} from "../api/src/integration-connections/index.js";
import { buildTestApp } from "./helpers/app.js";

const scope = {
  tenantId: "00000000-0000-4000-8000-000000000001",
  companyId: "00000000-0000-4000-8000-000000000011",
  actorId: "00000000-0000-4000-8000-000000000111",
};
const TOKEN = "focus-token-sintetico-123";
const RNTRC = "12345678";

class AuditSpy implements IntegrationAuditRecorder {
  readonly events: IntegrationAuditEvent[] = [];

  async record(event: IntegrationAuditEvent): Promise<void> {
    this.events.push(event);
  }
}

function setup() {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json([], { status: 200 }));
  const repository = new InMemoryIntegrationConnectionRepository();
  const audit = new AuditSpy();
  const service = new IntegrationConnectionService({
    repository,
    audit,
    crypto: new IntegrationCredentialCrypto({
      secret: "0123456789abcdef0123456789abcdef",
      keyId: "integration-key-2026-01",
    }),
    providers: new IntegrationProviderRegistry({ fetch: fetcher, timeoutMs: 100 }),
    now: () => new Date("2026-12-10T12:00:00.000Z"),
  });
  return { fetcher, repository, audit, service };
}

function requestedUrl(fetcher: ReturnType<typeof setup>["fetcher"]): string {
  const input = fetcher.mock.calls[0]?.[0];
  return input instanceof Request ? input.url : String(input);
}

describe("Focus NFe: RNTRC do transportador no cofre da conexão", () => {
  it("conectar só com o token continua igual (chave simples)", async () => {
    const { service, fetcher, repository } = setup();

    const view = await service.save(scope, "focus_nfe", { apiKey: TOKEN });

    expect(view).toMatchObject({ providerId: "focus_nfe", status: "connected", baseUrl: "https://api.focusnfe.com.br" });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(requestedUrl(fetcher)).toBe("https://api.focusnfe.com.br/v2/empresas");
    expect((await repository.find(scope, "focus_nfe"))?.credential.ciphertext).not.toContain(TOKEN);
    await expect(service.resolveRuntimeCredential(scope, "focus_nfe")).resolves.toEqual({
      apiKey: TOKEN,
      baseUrl: "https://api.focusnfe.com.br",
      connectionRef: expect.stringMatching(/^[0-9a-f-]{36}:[0-9a-f]{32}$/u),
    });
    await expect(service.resolveRuntimeCredentialSet(scope, "focus_nfe")).resolves.toEqual({
      credentials: { apiKey: TOKEN },
      baseUrl: "https://api.focusnfe.com.br",
    });
  });

  it("conectar com token e RNTRC valida o token na Focus e guarda os dois cifrados", async () => {
    const { service, fetcher, repository, audit } = setup();

    const view = await service.saveCredentialSet(scope, "focus_nfe", {
      credentials: { apiKey: TOKEN, rntrc: RNTRC },
    });

    expect(view).toMatchObject({ providerId: "focus_nfe", status: "connected" });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(requestedUrl(fetcher)).toBe("https://api.focusnfe.com.br/v2/empresas");
    const stored = await repository.find(scope, "focus_nfe");
    expect(stored?.credential.algorithm).toBe("AES-256-GCM");
    expect(JSON.stringify(stored?.credential)).not.toContain(RNTRC);
    expect(JSON.stringify(stored?.credential)).not.toContain(TOKEN);
    expect(JSON.stringify(view)).not.toContain(RNTRC);
    expect(JSON.stringify(view)).not.toContain(TOKEN);
    expect(JSON.stringify(await service.list(scope))).not.toContain(RNTRC);
    expect(JSON.stringify(audit.events)).not.toContain(RNTRC);
  });

  it("resolveRuntimeCredentialSet devolve o token e o RNTRC; a chave simples continua disponível", async () => {
    const { service } = setup();
    await service.saveCredentialSet(scope, "focus_nfe", { credentials: { apiKey: TOKEN, rntrc: RNTRC } });

    await expect(service.resolveRuntimeCredentialSet(scope, "focus_nfe")).resolves.toEqual({
      credentials: { apiKey: TOKEN, rntrc: RNTRC },
      baseUrl: "https://api.focusnfe.com.br",
    });
    await expect(service.resolveRuntimeCredential(scope, "focus_nfe")).resolves.toEqual({
      apiKey: TOKEN,
      baseUrl: "https://api.focusnfe.com.br",
      connectionRef: expect.stringMatching(/^[0-9a-f-]{36}:[0-9a-f]{32}$/u),
    });
    const stored = await service.list(scope);
    await expect(service.resolveRuntimeConnectionById(stored[0]!.id, "focus_nfe")).resolves.toMatchObject({
      credential: { apiKey: TOKEN },
    });
  });

  it("a conexão por conjunto também passa no 'Testar conexão'", async () => {
    const { service, fetcher } = setup();
    await service.saveCredentialSet(scope, "focus_nfe", { credentials: { apiKey: TOKEN, rntrc: RNTRC } });

    await expect(service.test(scope, "focus_nfe")).resolves.toMatchObject({ status: "connected" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(["1234567", "123456789", "1234567a", "12.345.678"])(
    "RNTRC fora do formato (%s) responde 400 claro sem chamar a Focus nem gravar",
    async (rntrc) => {
      const { service, fetcher, repository, audit } = setup();

      const failure = await service
        .saveCredentialSet(scope, "focus_nfe", { credentials: { apiKey: TOKEN, rntrc } })
        .then(() => undefined, (error: unknown) => error as { code: string; statusCode: number; message: string });

      expect(failure).toMatchObject({
        code: "INTEGRATION_RNTRC_INVALID",
        statusCode: 400,
        message: "RNTRC inválido: informe os 8 dígitos do registro da ANTT",
      });
      expect(failure?.message).not.toContain(rntrc);
      expect(fetcher).not.toHaveBeenCalled();
      expect(await repository.find(scope, "focus_nfe")).toBeNull();
      expect(audit.events).toEqual([
        expect.objectContaining({ outcome: "failure", errorCode: "INTEGRATION_RNTRC_INVALID" }),
      ]);
      expect(JSON.stringify(audit.events)).not.toContain(rntrc);
    },
  );

  it("token recusado pela Focus no conjunto continua recusado como na chave simples", async () => {
    const { service, fetcher } = setup();
    fetcher.mockResolvedValueOnce(new Response("{}", { status: 401 }));

    await expect(
      service.saveCredentialSet(scope, "focus_nfe", { credentials: { apiKey: TOKEN, rntrc: RNTRC } }),
    ).rejects.toMatchObject({ code: "INTEGRATION_CREDENTIAL_REJECTED", statusCode: 400 });
  });

  it("campo desconhecido no conjunto é recusado", async () => {
    const { service, fetcher } = setup();

    await expect(
      service.saveCredentialSet(scope, "focus_nfe", { credentials: { apiKey: TOKEN, cnpj: "00000000000000" } }),
    ).rejects.toMatchObject({ code: "INTEGRATION_CREDENTIAL_FIELDS_INVALID", statusCode: 400 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("outros provedores não ganham o caminho cruzado", async () => {
    const { service } = setup();
    await service.save(scope, "deepseek", { apiKey: "sk-sintetico-123" });

    await expect(service.resolveRuntimeCredentialSet(scope, "deepseek")).resolves.toBeUndefined();
    await expect(service.resolveRuntimeCredential(scope, "deepseek")).resolves.toMatchObject({ apiKey: "sk-sintetico-123" });
  });

  it("a rota nova exige sessão antes de ler o corpo", async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({
      method: "PUT",
      url: "/api/integration-connections/focus_nfe/credentials",
      payload: { credentials: { apiKey: TOKEN, rntrc: RNTRC } },
    });
    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain(RNTRC);
    await context.close();
  });
});
