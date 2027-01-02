/**
 * F4-I1 — apoio dos testes das notas fiscais: dados sintéticos e um "servidor" falso por caminho.
 * Os testes trocam `@/lib/api` por `vi.fn()` e ligam `fiscalRoutes` nele (mesmo padrão da F2/F3).
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { financeSettingsKeys } from "@/features/finance-settings/keys";
import type { Tenant } from "@/types/tenant";
import { apiError, ok, type ApiRoutes } from "@/test/parties";

import { FISCAL_DOCUMENT_MODELS, FISCAL_MODEL_INFO, hasEngine, modelsForBranch, type FiscalDocumentModel } from "../../../backend/shared/src/fiscal-document-models";
import type { BusinessBranch, BusinessSubtype } from "../../../backend/shared/src/business-branch";

import type {
  FiscalCertificateStatus,
  FiscalCounters,
  FiscalDocument,
  FiscalDocumentsPage,
  FiscalEstablishment,
  FiscalFileMeta,
  FiscalModelsInfo,
  FiscalSelectionLink,
  FiscalStatus,
} from "./api";
import type { BuyerToIdentify, BuyersToIdentify } from "./buyers/api";
import type { LegacyDocument } from "./legacy/api";
import type { YearEndPending, YearEndSale, YearEndSituation } from "./year-end/api";

export const ESTAB_MATRIZ = "11111111-0000-4000-8000-000000000001";
export const ESTAB_FILIAL = "11111111-0000-4000-8000-000000000002";
export const PESSOA_MARIA = "dddddddd-0000-4000-8000-000000000001";
export const PESSOA_PADARIA = "dddddddd-0000-4000-8000-000000000002";

const TENANT = {
  company: { id: "empresa-a", name: "Empresa A", slug: "a", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
  workspace: { id: "ws-a", companyId: "empresa-a", name: "ws", slug: "ws" },
  membership: { id: "m-a", userId: "usuario-1", companyId: "empresa-a", workspaceId: "ws-a", role: "owner" },
} as unknown as Tenant;
const tenantValue: TenantContextValue = { tenant: TENANT, tenants: [TENANT], switchTenant: async () => undefined };

/** Monta com React Query (sem nova tentativa), empresa A e roteador de memória. */
export function renderFiscal(ui: ReactElement, url = "/dashboard/fiscal") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  // FUSO-TELAS: o "hoje" das telas é o dia da empresa (`useBusinessDay`); a empresa dos testes é de São Paulo, com o fuso já lido.
  client.setQueryData(financeSettingsKeys.timezone(TENANT.company.id), { businessTimezone: "America/Sao_Paulo" });
  const view = render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantValue}>
        <MemoryRouter initialEntries={[url]}>{ui}</MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
  return { client, ...view };
}

let sequence = 0;

export function makeDoc(overrides: Partial<FiscalDocument> = {}): FiscalDocument {
  sequence += 1;
  const id = overrides.id ?? `aaaaaaaa-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
  return {
    id,
    establishmentId: ESTAB_MATRIZ,
    providerId: "open_notas_br",
    environment: "producao",
    type: "nfe",
    origin: { kind: "venda", id: `venda-${sequence}` },
    attempt: 1,
    reference: `REF${String(sequence).padStart(6, "0")}`,
    status: "autorizada",
    accessKey: null,
    number: String(100 + sequence),
    series: "1",
    protocol: "135260000000001",
    authorizedAt: "2026-12-09T15:00:00.000Z",
    factDate: "2026-12-09",
    totals: { documentCents: 15000, withheldCents: 0, expectedNetCents: 15000 },
    recipientPartyId: PESSOA_PADARIA,
    rejection: null,
    legallyValid: true,
    createdAt: "2026-12-09T14:59:00.000Z",
    updatedAt: "2026-12-09T15:00:00.000Z",
    ...overrides,
  };
}

const PENDING: readonly FiscalStatus[] = ["rascunho", "enviando", "processando", "situacao_incerta", "em_contingencia", "cancelamento_pendente"];
const REJECTED: readonly FiscalStatus[] = ["rejeitada", "denegada", "erro_envio"];

/**
 * Contadores como o servidor agrupa (mesmos grupos de `fiscal-document.repository.ts`): quantidade e valor por grupo nas
 * notas dos filtros menos o estado (`items`) e o IBS/CBS das notas de todos os filtros (`listed`). É o servidor FALSO dos
 * testes: a tela nunca soma.
 */
export function countersOf(items: readonly FiscalDocument[], listed: readonly FiscalDocument[] = items): FiscalCounters {
  const sum = (rows: readonly FiscalDocument[]) => rows.reduce((total, item) => total + item.totals.documentCents, 0);
  const pendentes = items.filter((item) => PENDING.includes(item.status));
  const autorizadas = items.filter((item) => item.status === "autorizada");
  const canceladas = items.filter((item) => item.status === "cancelada");
  const rejeitadas = items.filter((item) => REJECTED.includes(item.status));
  return {
    pendentes: pendentes.length,
    autorizadas: autorizadas.length,
    canceladas: canceladas.length,
    rejeitadas: rejeitadas.length,
    amountsCents: { pendentes: sum(pendentes), autorizadas: sum(autorizadas), canceladas: sum(canceladas), rejeitadas: sum(rejeitadas), total: sum(items) },
    reformTaxesCents: {
      ibsCents: listed.reduce((total, item) => total + (item.reformTaxes?.ibsCents ?? 0), 0),
      cbsCents: listed.reduce((total, item) => total + (item.reformTaxes?.cbsCents ?? 0), 0),
    },
  };
}

/** `primary`/`more` só têm modelos com emissor; o catálogo inteiro tem todos. Compara no tipo mais largo, sem forçar o tipo. */
const listed = (list: readonly FiscalDocumentModel[], model: FiscalDocumentModel): boolean => list.includes(model);

export function makeModels(branch: BusinessBranch | null = "comercio", subtype: BusinessSubtype | null = null, overrides: Partial<FiscalModelsInfo> = {}): FiscalModelsInfo {
  const { primary, more } = modelsForBranch(branch, subtype);
  return {
    branch,
    subtype,
    primary,
    more,
    items: FISCAL_DOCUMENT_MODELS.map((model) => ({
      model,
      label: FISCAL_MODEL_INFO[model].label,
      engine: hasEngine(model) ? "open_notas_br" : "sem_motor",
      availability: hasEngine(model) ? "disponivel" : "ainda_nao_disponivel",
      placement: listed(primary, model) ? "principal" : listed(more, model) ? "mais" : hasEngine(model) ? "outros" : null,
      // Capacidades como o servidor devolve pelo emissor do modelo (carta de correção só onde o leiaute tem: NF-e, CT-e, CT-e OS).
      issuer: hasEngine(model) ? { id: "open_notas_br", label: "Emissor fiscal", simulated: false } : null,
      actions: hasEngine(model)
        ? {
          cancel: true, correctionLetter: ["nfe", "cte", "cteos"].includes(model), voidNumbers: ["nfe", "nfce", "cte"].includes(model), pdf: true, eventXml: true,
          // FIX-O9 (g): eventos do transporte como o servidor devolve por modelo.
          deliveryProof: ["cte", "cte_simplificado"].includes(model), cancelDeliveryProof: ["cte", "cte_simplificado"].includes(model),
          close: model === "mdfe", includeDriver: model === "mdfe", includeDfe: model === "mdfe",
        }
        : null,
    })),
    provider: { id: "open_notas_br", mode: "real", simulated: false },
    notice: null,
    ...overrides,
  };
}

/** Resposta do servidor FALSO para as vendas de antes da virada: o resumo sai das vendas, como no Postgres. */
export function makeYearEnd({ sales, ...overrides }: Partial<YearEndPending> & { sales: YearEndSale[] }): YearEndPending {
  const total = (rows: readonly YearEndSale[]) => rows.reduce((total, sale) => ({ count: total.count + 1, cents: total.cents + sale.missingCents }), { count: 0, cents: 0 });
  const sum = (situations: readonly YearEndSituation[]) => total(sales.filter((sale) => !sale.mark && situations.includes(sale.situation)));
  const pending = sum(["sem_nota", "rejeitada", "nota_de_teste"]);
  return {
    from: "2026-01-01", startsOn: "2027-01-01", deadline: "2026-12-31", showFrom: "2026-12-01", today: "2026-12-22", phase: "antes_da_virada", issuesNotes: true, notify: pending.count > 0,
    pending,
    summary: { sem_nota: sum(["sem_nota"]), rejeitada: sum(["rejeitada"]), nota_de_teste: sum(["nota_de_teste"]), em_processamento: sum(["em_processamento"]), sem_configuracao: sum(["sem_configuracao"]) },
    marked: total(sales.filter((sale) => sale.mark)),
    situation: "pendentes", total: pending.count, limit: 50, offset: 0, items: sales, ...overrides,
  };
}

export function makeYearEndSale(number: number, overrides: Partial<YearEndSale> = {}): YearEndSale {
  return {
    saleId: `55555555-0000-4000-8000-${String(number).padStart(12, "0")}`, number: String(number), origin: "manual", factDate: "2026-12-10", totalCents: 10_000, missingCents: 10_000,
    partyName: "Maria SINTETICA", situation: "sem_nota", missing: ["produto"], ...overrides,
  };
}

/** Resposta de `buyers-to-identify`, contada como o servidor. */
export function makeBuyers(items: BuyerToIdentify[], overrides: Partial<BuyersToIdentify> = {}): BuyersToIdentify {
  const publicBodies = items.filter((item) => item.situation === "orgao_publico").length;
  return { startsOn: "2027-01-01", today: "2026-12-22", started: false, notify: items.length > 0, restricted: false, unanswered: items.length - publicBodies, publicBodies, total: items.length, limit: 50, offset: 0, items, ...overrides };
}

/** Filtro e página como o servidor. */
function yearEndPage(data: YearEndPending, query: Record<string, unknown> | undefined): YearEndPending {
  const situation = String(query?.situation ?? "pendentes");
  const offset = Number(query?.offset ?? 0);
  const limit = Number(query?.limit ?? 50);
  const [since, until] = [String(query?.since ?? ""), String(query?.until ?? "9999")];
  const matching = data.items.filter((sale) => sale.factDate >= since && sale.factDate <= until).filter((sale) => {
    if (situation === "marcada" || sale.mark) return situation === "marcada" && sale.mark !== undefined;
    return situation === "pendentes" ? ["sem_nota", "rejeitada", "nota_de_teste"].includes(sale.situation) : sale.situation === situation;
  });
  return { ...data, situation: situation as YearEndPending["situation"], total: matching.length, limit, offset, items: matching.slice(offset, offset + limit) };
}

export interface FakeFiscal {
  documents: FiscalDocument[];
  models: FiscalModelsInfo;
  establishments: FiscalEstablishment[];
  certificates: Map<string, FiscalCertificateStatus>;
  regimeVersions: Map<string, number>;
  files: Map<string, FiscalFileMeta[]>;
  /** Força os contadores do servidor (padrão: agrupa as notas que passaram nos filtros). */
  counters: FiscalCounters | null;
  /** Resposta do pedido do ZIP da seleção (POST /api/fiscal/v2/documents/download-selection). */
  selection: FiscalSelectionLink;
  /** Contadores das notas recebidas (GET /api/fiscal/v2/received): quantas a manifestar e quantas vencem em 7 dias. */
  receivedCounters: { toManifest: number; dueIn7Days: number };
  /** Notas do sistema anterior (GET /api/fiscal/documents, a API antiga de leitura): FIX-O16 (I-2): o servidor só devolve as antigas. */
  legacyDocuments: LegacyDocument[];
  /** `count` dos alertas de prazo das recebidas (GET /api/fiscal/v2/received/alerts): o sino usa o total do servidor. */
  receivedAlertsCount: number;
  /** Pendências abertas da emissão automática (GET /api/fiscal/v2/auto-issue/pendings): o sino só precisa saber se há alguma. */
  autoIssuePendings: { items: Array<{ id: string; establishmentId: string | null }>; restricted: boolean };
  /** Vendas confirmadas sem nota (GET /api/fiscal/v2/alerts/sales-without-document): o total e as primeiras. */
  salesWithoutDocument: { count: number; items: Array<{ saleId: string; number: string; issueDate: string; totalCents: number; partyName: string | null; ownerId: string }> };
  /** Vendas de antes da virada ainda sem nota (GET /api/fiscal/v2/alerts/year-end-pending); `null` = nada pendente. */
  yearEnd: YearEndPending | null;
  /** Clientes que falta identificar (GET /api/fiscal/v2/alerts/buyers-to-identify); `null` = nenhum. */
  buyers: BuyersToIdentify | null;
  /** F4-102: notas com valor da autoridade diferente (GET /api/fiscal/v2/alerts/authority-divergences). */
  authorityDivergences: { count: number; items: Array<{ documentId: string; type: string; number: string | null; environment: "producao" | "homologacao" | "simulacao"; detectedAt: string }> };
  posts: Array<{ path: string; body: unknown }>;
  calls: Array<{ method: string; path: string; query?: Record<string, unknown> }>;
  /** Respostas forçadas por "MÉTODO caminho" (lança o erro ou devolve o valor). */
  overrides: Map<string, () => unknown>;
}

export function newFake(partial: Partial<FakeFiscal> = {}): FakeFiscal {
  return {
    documents: partial.documents ?? [makeDoc()],
    models: partial.models ?? makeModels(),
    establishments: partial.establishments ?? [{ id: ESTAB_MATRIZ, name: "Matriz", isHeadOffice: true, active: true, missingFiscalData: [], timeZone: "America/Sao_Paulo" }],
    certificates: partial.certificates ?? new Map(),
    regimeVersions: partial.regimeVersions ?? new Map(),
    files: partial.files ?? new Map(),
    counters: partial.counters ?? null,
    selection: partial.selection ?? { url: "https://api.dz23.test/api/public/fiscal/selection?t=assinado", expiresInSeconds: 300, documents: 1, files: 2, missing: [] },
    receivedCounters: partial.receivedCounters ?? { toManifest: 0, dueIn7Days: 0 },
    legacyDocuments: partial.legacyDocuments ?? [],
    receivedAlertsCount: partial.receivedAlertsCount ?? 0,
    autoIssuePendings: partial.autoIssuePendings ?? { items: [], restricted: false },
    salesWithoutDocument: partial.salesWithoutDocument ?? { count: 0, items: [] },
    yearEnd: partial.yearEnd ?? null,
    buyers: partial.buyers ?? null,
    authorityDivergences: partial.authorityDivergences ?? { count: 0, items: [] },
    posts: [],
    calls: [],
    overrides: new Map(),
  };
}

export const PARTIES = [
  { id: PESSOA_MARIA, kind: "pf", roles: ["customer"], name: "Maria Souza", active: true, tags: [], addresses: [], contacts: [] },
  { id: PESSOA_PADARIA, kind: "pj", roles: ["customer"], name: "Padaria Sol", active: true, tags: [], addresses: [], contacts: [] },
];

function matches(query: Record<string, unknown> | undefined, document: FiscalDocument, withStatus: boolean): boolean {
  if (!query) return true;
  if (query.type && document.type !== query.type) return false;
  if (query.types && !String(query.types).split(",").includes(document.type)) return false;
  if (withStatus && query.status && document.status !== query.status) return false;
  if (query.from && document.factDate < String(query.from)) return false;
  if (query.to && document.factDate > String(query.to)) return false;
  if (query.establishmentId && document.establishmentId !== query.establishmentId) return false;
  if (query.recipientPartyId && document.recipientPartyId !== query.recipientPartyId) return false;
  // FIX-O9 (f): filtro por origem, como o servidor.
  if (query.originKind && document.origin.kind !== query.originKind) return false;
  if (query.originId && document.origin.id !== query.originId) return false;
  if (query.search) {
    const term = String(query.search).toLowerCase();
    if (![document.reference, document.number, document.accessKey].some((value) => value?.toLowerCase().includes(term))) return false;
  }
  return true;
}

/** Liga o `api` falso a um servidor fiscal em memória (a lista filtra e conta como o servidor). */
export function fiscalRoutes(server: FakeFiscal): ApiRoutes {
  const forced = (method: string, path: string) => {
    const handler = server.overrides.get(`${method} ${path}`);
    return handler ? { hit: true, value: handler() } : { hit: false, value: undefined };
  };
  return {
    get: (path, arg) => {
      const query = (arg as { query?: Record<string, unknown> } | undefined)?.query;
      server.calls.push({ method: "GET", path, ...(query ? { query } : {}) });
      const f = forced("GET", path);
      if (f.hit) return f.value;
      if (path === "/api/fiscal/v2/documents") {
        const scoped = server.documents.filter((document) => matches(query, document, false));
        const filtered = scoped.filter((document) => matches(query, document, true));
        const offset = Number(query?.offset ?? 0);
        const limit = Number(query?.limit ?? 50);
        const data: FiscalDocumentsPage = { items: filtered.slice(offset, offset + limit), total: filtered.length, counters: server.counters ?? countersOf(scoped, filtered) };
        return ok(data);
      }
      if (path === "/api/fiscal/v2/received") return ok({ items: [], total: server.receivedCounters.toManifest, counters: server.receivedCounters });
      if (path === "/api/fiscal/documents") {
        // FIX-O9 (d): com legacy=true o servidor devolve só as antigas (aqui: as do emissor antigo), por cursor em meta.nextCursor.
        if (query?.legacy !== "true") return ok(server.legacyDocuments.slice(0, Number(query?.limit ?? 100)));
        const legacy = server.legacyDocuments.filter((document) => document.providerId === "focus_nfe");
        const offset = query.cursor ? Number(String(query.cursor).replace("pagina-", "")) : 0;
        const limit = Number(query.limit ?? 100);
        const next = offset + limit < legacy.length ? `pagina-${offset + limit}` : null;
        return { success: true, data: legacy.slice(offset, offset + limit), error: null, meta: { nextCursor: next } };
      }
      if (path === "/api/fiscal/v2/received/alerts") return ok({ count: server.receivedAlertsCount, alerts: [] });
      if (path === "/api/fiscal/v2/auto-issue/pendings") return ok({ ...server.autoIssuePendings, items: server.autoIssuePendings.items.slice(0, Number(query?.limit ?? 50)), count: server.autoIssuePendings.restricted ? 0 : server.autoIssuePendings.items.length });
      if (path === "/api/fiscal/v2/alerts/sales-without-document") return ok({ count: server.salesWithoutDocument.count, items: server.salesWithoutDocument.items.slice(0, Number(query?.limit ?? 5)) });
      if (path === "/api/fiscal/v2/alerts/year-end-pending") return ok(yearEndPage(server.yearEnd ?? makeYearEnd({ sales: [] }), query));
      if (path === "/api/fiscal/v2/alerts/buyers-to-identify") {
        const buyers = server.buyers ?? makeBuyers([]);
        const [offset, limit] = [Number(query?.offset ?? 0), Number(query?.limit ?? 50)];
        return ok({ ...buyers, limit, offset, items: buyers.items.slice(offset, offset + limit) });
      }
      if (path === "/api/fiscal/v2/alerts/authority-divergences") return ok({ count: server.authorityDivergences.count, items: server.authorityDivergences.items.slice(0, Number(query?.limit ?? 5)) });
      if (path === "/api/fiscal/v2/models") return ok(server.models);
      if (path === "/api/establishments") return ok({ items: server.establishments });
      // F4-M8a: a página consulta a frota para decidir se o MDF-e de carga própria ganha aba (sem veículo, nada em destaque).
      if (path === "/api/fiscal/v2/fleet/vehicles") return ok({ items: [], total: 0 });
      const cert = /^\/api\/fiscal\/v2\/certificates\/([^/]+)$/u.exec(path);
      if (cert) return ok(server.certificates.get(cert[1]!) ?? { establishmentId: cert[1], certificate: { id: "c1" }, expired: false });
      const regime = /^\/api\/fiscal\/profile\/([^/]+)\/regime$/u.exec(path);
      if (regime) return ok({ profile: null, versions: Array.from({ length: server.regimeVersions.get(regime[1]!) ?? 1 }, () => ({})), missing: null });
      const files = /^\/api\/fiscal\/v2\/documents\/([^/]+)\/files$/u.exec(path);
      if (files) return ok({ files: server.files.get(files[1]!) ?? [] });
      const download = /^\/api\/fiscal\/v2\/files\/([^/]+)\/download$/u.exec(path);
      if (download) return ok({ url: `https://armazenamento.exemplo/${download[1]}?assinado=1`, expiresInSeconds: 300 });
      if (path === "/api/parties") return ok({ items: PARTIES, total: PARTIES.length, page: 1, pageSize: 100 });
      throw new Error(`GET inesperado ${path}`);
    },
    post: (path, body) => {
      server.posts.push({ path, body });
      const f = forced("POST", path);
      if (f.hit) return f.value;
      if (path === "/api/fiscal/v2/documents/download-selection") return ok(server.selection);
      throw new Error(`POST inesperado ${path}`);
    },
  };
}

export { apiError };
