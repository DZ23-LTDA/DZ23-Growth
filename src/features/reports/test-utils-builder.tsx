import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import type { Mock } from "vitest";

import type { AccessAction, EffectiveAccess } from "../../../backend/shared/src/access-control";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { apiError, ok } from "@/test/parties";
import type { MembershipRole, Tenant } from "@/types/tenant";

import type { ReportResult } from "./api";
import type { DatasetSummary, DefinitionView, ItemCapabilities, ReportDefinitionBody, SavedView } from "./api-builder";
import { sinteticoResult } from "./test-utils";

/**
 * F6-F2 — apoio dos testes do construtor e das visões salvas. Tudo `SINTETICO`. A API é simulada no padrão da F1 (`vi.mock("@/lib/api")`):
 * o teste liga uma tabela "MÉTODO /caminho" → resposta, e as chamadas ficam registradas. NÃO é o backend real.
 */

const SCOPES = { bankAccountIds: "all", costCenterIds: "all" } as const;
const ALL_ACTIONS: AccessAction[] = ["view", "create", "edit", "delete", "approve"];

/** Os perfis como o servidor os manda em `/api/auth/me` (a matriz fica no servidor; aqui só o formato). */
export const ACCESS_DONO: EffectiveAccess = { profileId: "p-dono", profileName: "Dono", isOwner: true, grants: [], scopes: SCOPES };
export const ACCESS_ADMIN: EffectiveAccess = {
  profileId: "p-admin", profileName: "Administrador", isOwner: false, scopes: SCOPES,
  grants: [{ resource: "reports", actions: ALL_ACTIONS, ownOnly: false }, { resource: "sales", actions: ALL_ACTIONS, ownOnly: false }],
};
export const ACCESS_FINANCEIRO: EffectiveAccess = {
  profileId: "p-fin", profileName: "Financeiro", isOwner: false, scopes: SCOPES,
  grants: [{ resource: "reports", actions: ["view", "create", "edit", "delete"], ownOnly: true }],
};
export const ACCESS_VENDEDORA: EffectiveAccess = {
  profileId: "p-vend", profileName: "Vendedora", isOwner: false, scopes: SCOPES,
  grants: [{ resource: "reports", actions: ["view"], ownOnly: true }, { resource: "sales", actions: ["view", "create", "edit"], ownOnly: true }],
};
export const ACCESS_SOMENTE_LEITURA: EffectiveAccess = {
  profileId: "p-leitura", profileName: "Somente leitura", isOwner: false, scopes: SCOPES,
  grants: [{ resource: "reports", actions: ["view"], ownOnly: false }],
};

/** Perfil PERSONALIZADO (não é o do dono): ver, criar, editar e excluir relatórios de qualquer pessoa. O que o servidor diz do papel da empresa decide se grava. */
export const ACCESS_PERSONALIZADO: EffectiveAccess = {
  profileId: "p-custom", profileName: "Personalizado SINTETICO", isOwner: false, scopes: SCOPES,
  grants: [{ resource: "reports", actions: ["view", "create", "edit", "delete"], ownOnly: false }],
};

const TENANT_BASE = {
  company: { id: "empresa-1", name: "Empresa SINTETICO", slug: "empresa", plan: "growth", branding: { brandName: "DZ23", accent: "#2563eb" }, createdAt: null },
  workspace: { id: "ws-1", companyId: "empresa-1", name: "ws", slug: "ws" },
};

export function renderBuilder(ui: ReactElement, options: { role?: MembershipRole; route?: string } = {}) {
  const tenant = { ...TENANT_BASE, membership: { id: "m-1", userId: "usuario-1", companyId: "empresa-1", workspaceId: "ws-1", role: options.role ?? "owner" } } as unknown as Tenant;
  const value: TenantContextValue = { tenant, tenants: [], switchTenant: async () => undefined };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={value}>
        <MemoryRouter initialEntries={[options.route ?? "/"]}>{ui}</MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

/* ------------------------------------------------------------------------------------------------
 * Servidor simulado: tabela "MÉTODO /caminho/:id" → função (devolve o dado; lançar = erro HTTP)
 * ---------------------------------------------------------------------------------------------- */

export interface FakeCall { method: string; path: string; body: unknown; query: Record<string, string> }
export type FakeHandler = (call: FakeCall & { params: Record<string, string> }) => unknown;
type FakeApi = Record<"get" | "post" | "patch" | "delete", Mock<(path: string, arg?: unknown, options?: unknown) => Promise<unknown>>>;

function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const names: string[] = [];
  const source = pattern.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/:([a-z]+)/gu, (_all, name: string) => { names.push(name); return "([^/]+)"; });
  const found = new RegExp(`^${source}$`, "u").exec(path);
  return found ? Object.fromEntries(names.map((name, index) => [name, found[index + 1] ?? ""])) : null;
}

/** As permissões do papel na empresa, do lado do SERVIDOR falso (papel de gravação ou só de leitura). */
export const WRITE_PERMISSIONS: readonly string[] = ["user:read:self", "company:read", "workspace:data:read", "workspace:data:write"];
export const READ_PERMISSIONS: readonly string[] = ["user:read:self", "company:read", "workspace:data:read"];
let serverPermissions: readonly string[] = WRITE_PERMISSIONS;
/** Muda o papel que o servidor falso vê (chamar depois de `serveApi`, que volta ao padrão de gravação). */
export function setServerPermissions(permissions: readonly string[]): void { serverPermissions = permissions; }
let serverProfile: EffectiveAccess | null = ACCESS_DONO;
/** O perfil que o servidor falso usa para responder `capabilities` (o mesmo que a tela recebe em `useAccess`). */
export function setServerProfile(access: EffectiveAccess | null): void { serverProfile = access; }

const has = (action: AccessAction): boolean => serverProfile?.isOwner === true || (serverProfile?.grants.some((grant) => grant.resource === "reports" && grant.actions.includes(action)) ?? false);
const onAnyOwner = (action: AccessAction): boolean => serverProfile?.isOwner === true || (serverProfile?.grants.some((grant) => grant.resource === "reports" && grant.actions.includes(action) && !grant.ownOnly) ?? false);
const serverWrites = (): boolean => serverPermissions.includes("workspace:data:write");

/** `capabilities` como o servidor calcula. A regra de verdade e a prova dela ficam em `backend/tests/reports-builder-routes.test.ts`. */
function serverCapabilities(item: Pick<DefinitionView, "isMine" | "visibility" | "archivedAt">, kind: "definition" | "view"): ItemCapabilities {
  const active = serverWrites() && item.archivedAt === null;
  const touch = (action: "edit" | "delete") => active && ((item.isMine && has(action)) || onAnyOwner(action) || (kind === "view" && item.isMine && item.visibility === "privada" && has("view")));
  // Aqui a pessoa abre os dados; o caso "sem acesso aos dados" manda a própria `capabilities` (`capacidades-sem-acesso.test.tsx`).
  return { open: item.archivedAt === null, edit: touch("edit"), archive: touch("delete"), share: active && onAnyOwner("edit") };
}

/** Acrescenta `capabilities` às respostas de relatórios personalizados e visões, como as rotas reais. */
function withCapabilities(path: string, data: unknown): unknown {
  const kind = path.startsWith("/api/reports/definitions") ? "definition" : path.startsWith("/api/reports/views") ? "view" : null;
  if (kind === null || typeof data !== "object" || data === null) return data;
  const body = data as Record<string, unknown>;
  const mark = (item: unknown) => ({ ...(item as DefinitionView), capabilities: serverCapabilities(item as DefinitionView, kind) });
  return {
    ...body,
    ...(Array.isArray(body.items) ? { items: body.items.map(mark), capabilities: { create: serverWrites() && has("create"), saveView: serverWrites() && has("view") } } : {}),
    ...(typeof body[kind] === "object" && body[kind] !== null ? { [kind]: mark(body[kind]) } : {}),
  };
}

/** Liga o `api` falso à tabela. Rota sem entrada derruba o teste ("chamada inesperada"): nada é ignorado em silêncio. */
export function serveApi(api: unknown, table: Record<string, FakeHandler>): FakeCall[] {
  const calls: FakeCall[] = [];
  const mock = api as FakeApi;
  serverPermissions = WRITE_PERMISSIONS;
  for (const method of ["get", "post", "patch", "delete"] as const) {
    mock[method].mockImplementation(async (path: string, arg?: unknown) => {
      // JUNCAO-W6: "o que posso criar" vem da lista do servidor; teste de tela que só abre um relatório não precisa declarar a rota.
      if (method === "get" && path === "/api/reports/definitions" && !("GET /api/reports/definitions" in table)) return ok(withCapabilities(path, { items: [] }));
      const options = (method === "get" || method === "delete" ? arg : undefined) as { query?: Record<string, string> } | undefined;
      const call: FakeCall = { method: method.toUpperCase(), path, body: method === "post" || method === "patch" ? arg : undefined, query: options?.query ?? {} };
      calls.push(call);
      for (const [key, handler] of Object.entries(table)) {
        const [keyMethod, pattern] = key.split(" ") as [string, string];
        if (keyMethod !== call.method) continue;
        const params = matchRoute(pattern, path);
        if (params) return ok(withCapabilities(path, handler({ ...call, params })));
      }
      throw new Error(`chamada inesperada: ${call.method} ${path}`);
    });
  }
  return calls;
}


/* ------------------------------------------------------------------------------------------------
 * Respostas do servidor
 * ---------------------------------------------------------------------------------------------- */

export const DATASET_VENDAS_ITENS: DatasetSummary = {
  key: "vendas_itens", label: "Vendas por item", module: "vendas", periodBasis: "emissao", periodGrain: "dia",
  dimensions: [
    { key: "produto", label: "Produto", kind: "texto" },
    { key: "canal", label: "Canal", kind: "texto" },
    { key: "dia", label: "Dia da emissão", kind: "data" },
  ],
  measures: [
    { key: "faturamento_liquido", label: "Faturamento após descontos", kind: "centavos", metricKey: "vendas_itens_faturamento" },
    { key: "vendas_quantidade", label: "Quantidade de vendas", kind: "inteiro", metricKey: "vendas_quantidade" },
  ],
  filters: [
    { key: "canal", label: "Canais", kind: "em_lista", valueType: "lista_fechada", allowedValues: ["vendas", "pdv"] },
    { key: "descricao", label: "Descrição do item contém", kind: "texto_contem", valueType: "texto" },
    { key: "cliente", label: "Clientes", kind: "em_lista", valueType: "uuid" },
  ],
  limitations: ["Os itens do caixa entram com o desconto da venda rateado entre eles."],
};

export const DATASET_TITULOS: DatasetSummary = {
  key: "titulos_financeiros", label: "Títulos financeiros", module: "financeiro", periodBasis: "competencia", periodGrain: "dia",
  dimensions: [{ key: "mes", label: "Mês", kind: "mes" }],
  measures: [{ key: "valor_titulos", label: "Valor dos títulos", kind: "centavos", metricKey: "titulos_valor" }],
  filters: [],
  limitations: [],
};

export const DEFINICAO_PADRAO: ReportDefinitionBody = {
  dataset: "vendas_itens", dimensions: ["produto"], measures: ["faturamento_liquido"], filters: [], sort: [], period: { preset: "mes_atual" }, comparison: "nenhuma",
};

export function definitionView(overrides: Partial<DefinitionView> = {}): DefinitionView {
  return {
    id: "d1d1d1d1-1111-4111-8111-111111111111", name: "Vendas por produto SINTETICO", description: null, dataset: "vendas_itens",
    definition: { ...DEFINICAO_PADRAO }, version: 1, visibility: "privada", ownerId: "usuario-1", isMine: true, archivedAt: null,
    createdAt: "2026-12-20T12:00:00.000Z", updatedAt: "2026-12-21T12:00:00.000Z", capabilities: { open: true, edit: true, archive: true, share: true }, ...overrides,
  };
}

export function savedView(overrides: Partial<SavedView> = {}): SavedView {
  return {
    id: "a1a1a1a1-1111-4111-8111-111111111111", name: "Vendas do mês SINTETICO", target: { kind: "biblioteca", reportKey: "vendas" },
    filters: { preset: "mes_atual", canal: "todos", agruparPor: "canal" }, comparison: "nenhuma", visibility: "privada", version: 1,
    ownerId: "usuario-1", isMine: true, archivedAt: null, createdAt: "2026-12-20T12:00:00.000Z", updatedAt: "2026-12-21T12:00:00.000Z", capabilities: { open: true, edit: true, archive: true, share: true }, ...overrides,
  };
}

/** O relatório do construtor: Produto × Faturamento após descontos. P1 R$ 420,00 + P2 R$ 200,00 = total R$ 620,00 (o servidor soma; a tela só formata). */
export function builderResult(overrides: Partial<ReportResult> = {}): ReportResult {
  return sinteticoResult({
    reportKey: "personalizado", title: "Vendas por produto SINTETICO",
    columns: [
      { key: "produto", label: "Produto", kind: "texto" },
      { key: "faturamento_liquido", label: "Faturamento após descontos", kind: "centavos", metricKey: "vendas_itens_faturamento" },
    ],
    rows: [{ produto: "P1 SINTETICO", faturamento_liquido: 42000 }, { produto: "P2 SINTETICO", faturamento_liquido: 20000 }],
    page: { page: 1, pageSize: 50, total: 2 },
    totals: { faturamento_liquido: 62000 },
    reconciliation: [{ label: "Soma das linhas × total do conjunto (Faturamento após descontos)", reportCents: 62000, sourceCents: 62000, differenceCents: 0, source: "Mesma consulta do conjunto sem agrupar" }],
    metrics: ["vendas_itens_faturamento"], metricBases: { vendas_itens_faturamento: "emissao" }, limitations: [],
    ...overrides,
  });
}
