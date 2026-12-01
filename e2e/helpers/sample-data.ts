import type { BrowserContext, Route } from "@playwright/test";
import { PRESET_PROFILES } from "../../backend/api/src/access-control/presets";
import { PRESET_PROFILE_KEYS } from "../../backend/shared/src/access-control";

/**
 * Dados de exemplo para as telas que mostram TABELA (F1-I3).
 *
 * Com a API simulada devolvendo listas vazias, nenhuma tabela aparece e a largura dela nunca é
 * medida. Aqui entram registros de mentira — com textos longos e sem espaço, o pior caso de
 * quebra em tela estreita — nas telas que usam tabela do design system ou tabela larga:
 *   - Auditoria (`DataTable`);
 *   - Usuários e perfis (lista de perfis e matriz de permissões);
 *   - Documentos (arquivos enviados).
 *
 * Só GET; registrado depois da sessão simulada, então atende antes dela.
 */
const LONG_WORD = "relatorio-consolidado-de-vendas-por-vendedor-e-centro-de-custo-2026";

const auditItems = [
  {
    id: "evento-1",
    occurredAt: "2026-12-01T12:00:00.000Z",
    actorId: "dono-a",
    actorKind: "user",
    actorName: "Dono A com um nome de exibição bem comprido para testar a quebra",
    action: "update",
    resource: "customers",
    recordId: "cliente-0000000000000000000000000000000001",
    summary: `Alterou o cadastro do cliente ${LONG_WORD}`,
    changes: { name: ["Cliente antigo", LONG_WORD] },
    requestId: "req-1",
    ipHash: null,
  },
  {
    id: "evento-2",
    occurredAt: "2026-12-01T11:00:00.000Z",
    actorId: "dono-a",
    actorKind: "user",
    actorName: "Dono A",
    action: "create",
    resource: "sales",
    recordId: "venda-1",
    summary: "Criou a venda 1",
    changes: null,
    requestId: "req-2",
    ipHash: null,
  },
];

const profiles = PRESET_PROFILE_KEYS.map((key) => {
  const preset = PRESET_PROFILES[key];
  return {
    id: `preset-${key}`,
    name: preset.name,
    presetKey: key,
    isSystem: true,
    grants: preset.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: "all", costCenterIds: "all" },
    memberCount: key === "dono" ? 1 : 0,
  };
});

const documents = [
  { id: "doc-1", filename: `${LONG_WORD}.pdf`, mimeType: "application/pdf", sizeBytes: 482_113, sha256: "a".repeat(64), status: "stored", createdAt: "2026-12-01T10:00:00.000Z" },
  { id: "doc-2", filename: "contrato.pdf", mimeType: "application/pdf", sizeBytes: 12_000, sha256: "b".repeat(64), status: "stored", createdAt: "2026-11-30T10:00:00.000Z" },
];

const SAMPLES: Record<string, unknown> = {
  "/api/audit": { items: auditItems, nextCursor: null },
  "/api/access/profiles": { items: profiles },
  "/api/storage/documents": documents,
};

export async function routeSampleData(context: BrowserContext, apiUrl: string): Promise<void> {
  const origin = new URL(apiUrl).origin;
  await context.route(
    (url) => url.origin === origin && Object.hasOwn(SAMPLES, url.pathname),
    async (route: Route) => {
      const request = route.request();
      if (request.method() !== "GET") return route.fallback();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: {
          "access-control-allow-origin": request.headers().origin ?? "*",
          "access-control-allow-credentials": "true",
        },
        body: JSON.stringify({ success: true, data: SAMPLES[new URL(request.url()).pathname] }),
      });
    },
  );
}
