/**
 * F4-I6 — apoio dos testes da aba "Reforma Tributária": servidor falso da prévia, das regras de operação e da soma por
 * fornecedor das recebidas, sobre o servidor falso das notas emitidas (`fiscalRoutes`). Dados sintéticos.
 */
import { apiError, ok, type ApiRoutes } from "@/test/parties";

import { ESTAB_MATRIZ, fiscalRoutes, type FakeFiscal } from "../test-utils";

import type { ReformaPreview, ReformaTaxLine, ReformaOperationRule, SupplierTotal, SupplierTotals } from "./api";

export const RULE_VENDA = "bbbbbbbb-0000-4000-8000-000000000001";
export const RULE_SERVICO = "bbbbbbbb-0000-4000-8000-000000000002";

export const OPERATION_RULES: ReformaOperationRule[] = [
  { id: RULE_VENDA, version: 1, name: "Venda de mercadoria", documentType: "nfe", purpose: "normal" },
  { id: RULE_SERVICO, version: 1, name: "Prestação de serviço", documentType: "nfse", purpose: "normal" },
  { id: "bbbbbbbb-0000-4000-8000-000000000003", version: 1, name: "Devolução de venda", documentType: "nfe", purpose: "devolucao" },
];

const OFFICIAL_SOURCE = {
  kind: "catalogo",
  status: "oficial",
  act: "Lei Complementar nº 214/2025",
  article: "art. 18",
  url: "https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp214.htm",
  documentSha256: "a".repeat(64),
  validatedBy: null,
  label: "Lei Complementar nº 214/2025, art. 18",
} as const;

export function makeLine(overrides: Partial<ReformaTaxLine> = {}): ReformaTaxLine {
  return {
    taxKind: "cbs",
    cst: "000",
    baseCents: 10000,
    ratePpm: 9000,
    // Valor propositalmente diferente de base × alíquota (90): a tela mostra o do servidor, não recalcula.
    amountCents: 12345,
    ruleId: "cbs-2026",
    ruleVersion: 1,
    rule: "cbs-2026@v1",
    informative: false,
    withheld: false,
    source: { ...OFFICIAL_SOURCE },
    ...overrides,
  };
}

export function makePreview(overrides: Partial<ReformaPreview> = {}): ReformaPreview {
  return {
    previewHash: "f".repeat(64),
    establishmentId: ESTAB_MATRIZ,
    model: "nfe",
    purpose: "normal",
    factDate: "2026-12-10",
    knownAt: "2026-12-10T12:00:00.000Z",
    items: [
      {
        itemId: "item-1",
        cfop: "5102",
        taxes: [
          makeLine(),
          makeLine({ taxKind: "ibs_uf", ratePpm: 1000, amountCents: 777, rule: "ibs-uf-2026@v1", ruleId: "ibs-uf-2026", informative: true, source: { ...OFFICIAL_SOURCE, label: "Lei Complementar nº 214/2025, art. 28", article: "art. 28" } }),
          makeLine({ taxKind: "ibs_mun", ratePpm: 0, amountCents: 0, rule: "ibs-mun-2026@v1", ruleId: "ibs-mun-2026", informative: true, source: { ...OFFICIAL_SOURCE, label: "Lei Complementar nº 214/2025, art. 29", article: "art. 29" } }),
          makeLine({ taxKind: "icms", ratePpm: 180000, amountCents: 1800, rule: "icms-sp@v1", ruleId: "icms-sp" }),
        ],
        warnings: [],
      },
    ],
    result: {
      totals: {
        documentCents: 10000,
        cbs: { baseCents: 10000, amountCents: 12345 },
        ibs_uf: { baseCents: 10000, amountCents: 777 },
        ibs_mun: { baseCents: 10000, amountCents: 0 },
        is: { baseCents: 0, amountCents: 0 },
      },
    },
    rules: [],
    warnings: [],
    ...overrides,
  };
}

export function makeSupplier(overrides: Partial<SupplierTotal> = {}): SupplierTotal {
  return {
    issuerCnpj: "11222333000181",
    issuerName: "Distribuidora Alfa",
    documents: 2,
    totalCents: 250000,
    // Valores do servidor (lidos do XML): a tela mostra como vieram, sem somar nada.
    ibsCents: 1234,
    cbsCents: 5678,
    unreadDocuments: 0,
    ...overrides,
  };
}

export function makeSupplierTotals(items: SupplierTotal[] = [makeSupplier()], totals?: Partial<SupplierTotals["totals"]>): SupplierTotals {
  return {
    items,
    totals: { documents: 2, totalCents: 250000, ibsCents: 1234, cbsCents: 5678, unreadDocuments: 0, ...totals },
    informative: true,
  };
}

/** Corpo que a tela manda à prévia (o que os testes conferem). */
export interface PreviewBody {
  establishmentId: string;
  type: string;
  purpose: string;
  factDate: string;
  draft: {
    operationRuleId: string;
    recipient: { kind: string; uf: string; cityIbge: string | null; icmsTaxpayer: string; finalConsumer: boolean };
    items: Array<Record<string, unknown>>;
  };
}

export interface FakeReforma extends FakeFiscal {
  rules: ReformaOperationRule[];
  suppliers: SupplierTotals;
  /** O que o servidor responde à prévia (lança o erro, ou devolve a prévia). */
  previewHandler: (body: Record<string, unknown>) => unknown;
  posts: Array<{ path: string; body: PreviewBody }>;
}

export function withReforma(server: FakeFiscal): FakeReforma {
  const fake = server as FakeReforma;
  fake.rules = OPERATION_RULES;
  fake.suppliers = makeSupplierTotals();
  fake.previewHandler = () => ok({ preview: makePreview() });
  fake.posts = [];
  return fake;
}

/** Rotas das notas emitidas + as da Reforma. */
export function reformaRoutes(server: FakeReforma): ApiRoutes {
  const base = fiscalRoutes(server);
  return {
    get: (path, arg) => {
      if (path === "/api/fiscal/operation-rules") {
        const query = (arg as { query?: Record<string, unknown> } | undefined)?.query;
        server.calls.push({ method: "GET", path, ...(query ? { query } : {}) });
        const forced = server.overrides.get(`GET ${path}`);
        if (forced) return forced();
        return ok({ items: server.rules });
      }
      if (path === "/api/fiscal/v2/received/suppliers") {
        const query = (arg as { query?: Record<string, unknown> } | undefined)?.query;
        server.calls.push({ method: "GET", path, ...(query ? { query } : {}) });
        const forced = server.overrides.get(`GET ${path}`);
        if (forced) return forced();
        return ok(server.suppliers);
      }
      return base.get!(path, arg);
    },
    post: (path, body) => {
      if (path === "/api/fiscal/preview") {
        server.posts.push({ path, body: body as PreviewBody });
        return server.previewHandler(body as Record<string, unknown>);
      }
      throw new Error(`POST inesperado ${path}`);
    },
  };
}

export { apiError, ok };
