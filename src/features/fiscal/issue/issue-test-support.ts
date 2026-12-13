/**
 * F4-I3 — apoio dos testes de "emitir nota": prévia e notas sintéticas e um "servidor" falso por caminho. Os testes trocam
 * `@/lib/api` por `vi.fn()` e ligam `routeApi` neste servidor. Os números da prévia são do servidor falso (o navegador
 * nunca os calcula): o que o teste confere é que a tela mostra exatamente o que veio.
 */
import { apiError, ok, type ApiRoutes } from "@/test/parties";

import type { IssuedDocument, OriginGroup, OriginPreview } from "./api";

export const SALE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const CONTRACT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const CYCLE_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
export const POS_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
export const ESTABLISHMENT_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

export function makePreview(overrides: Partial<OriginPreview> = {}): OriginPreview {
  return {
    origin: { kind: "venda", id: SALE_ID, label: "Venda nº 40" },
    type: "nfe",
    establishmentId: ESTABLISHMENT_ID,
    // Ambiente, emissor e estabelecimento vêm NA prévia (o servidor já aplicou a escolha por estabelecimento e por modelo).
    establishment: { id: ESTABLISHMENT_ID, name: "Matriz", cnpj: "11222333000181" },
    environment: "homologacao",
    issuer: { id: "open_notas_br", label: "Emissor fiscal (open_notas_br)", environment: "homologacao", simulated: false, available: true, message: null },
    factDate: "2026-12-02",
    previewHash: "a".repeat(64),
    recipient: { partyId: "party-1", name: "Maria Silva Comércio", identified: true },
    installments: [{ number: 1, dueDate: "2026-12-02", amountCents: 3000 }],
    serviceCompetenceDate: null,
    preview: {
      model: "nfe",
      purpose: "normal",
      items: [
        {
          itemId: "l1",
          description: "Arroz 5 kg",
          cfop: "5102",
          warnings: [],
          taxes: [
            {
              taxKind: "icms", cst: "00", baseCents: 3000, ratePpm: 180_000, amountCents: 540, rule: "regra-icms@v3", informative: false, withheld: false,
              source: { kind: "empresa", status: "configurada_empresa", act: "Regra da empresa", article: null, url: null, validatedBy: "contador-1", label: "Regra da empresa (validada pelo contador)" },
            },
            {
              taxKind: "pis", cst: "01", baseCents: 3000, ratePpm: 16_500, amountCents: 50, rule: "regra-pis@v1", informative: false, withheld: false,
              source: { kind: "catalogo", status: "oficial", act: "Lei nº 10.637/2002", article: "art. 2º", url: "https://example.test/lei", validatedBy: null, label: "Lei nº 10.637/2002, art. 2º" },
            },
          ],
        },
      ],
      rules: [{ id: "regra-icms", version: 3 }],
      warnings: [],
      totals: {
        productsCents: 3000, documentCents: 3000, withheldCents: 0, expectedNetCents: 3000,
        icms: { baseCents: 3000, amountCents: 540 }, pis: { baseCents: 3000, amountCents: 50 },
      },
    },
    ...overrides,
  };
}

export function makeIssued(overrides: Partial<IssuedDocument> = {}): IssuedDocument {
  return {
    id: "nota-1",
    type: "nfe",
    status: "autorizada",
    environment: "homologacao",
    providerId: "open_notas_br",
    attempt: 1,
    number: "123",
    series: "1",
    accessKey: "35261234567890123456789012345678901234567890",
    protocol: "135260000000001",
    authorizedAt: "2026-12-02T15:00:00.000Z",
    factDate: "2026-12-02",
    legallyValid: false,
    rejection: null,
    totals: { documentCents: 3000, withheldCents: 0, expectedNetCents: 3000 },
    origin: { kind: "venda", id: SALE_ID },
    createdAt: "2026-12-02T14:59:00.000Z",
    ...overrides,
  };
}

const LIVE = new Set(["rascunho", "enviando", "processando", "autorizada", "cancelamento_pendente", "situacao_incerta", "em_contingencia"]);

export interface FakeIssueServer {
  preview: OriginPreview;
  /** Notas que a lista da operação devolve. */
  documents: IssuedDocument[];
  /** Grupos de itens da operação (produto/serviço) com a nota viva de cada um; `null` = o servidor não informa. */
  groups: OriginGroup[] | null;
  /** O que o POST de emissão devolve (e, depois dele, a lista passa a incluí-lo). */
  issued: IssuedDocument;
  /** Respostas da consulta da nota, uma por chamada (a última se repete). */
  polls: IssuedDocument[];
  calls: Array<{ method: "GET" | "POST"; path: string; body?: unknown }>;
  overrides: Map<string, (body: unknown) => unknown>;
  hold: { promise: Promise<void> | null; release: () => void };
}

export function newIssueServer(partial: Partial<Pick<FakeIssueServer, "preview" | "documents" | "issued" | "polls" | "groups">> = {}): FakeIssueServer {
  return {
    preview: partial.preview ?? makePreview(),
    documents: partial.documents ?? [],
    groups: partial.groups ?? null,
    issued: partial.issued ?? makeIssued(),
    polls: partial.polls ?? [],
    calls: [],
    overrides: new Map(),
    hold: { promise: null, release: () => undefined },
  };
}

export function holdIssue(server: FakeIssueServer): void {
  let release = () => undefined as void;
  server.hold.promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.hold.release = release;
}

export const callsTo = (server: FakeIssueServer, method: "GET" | "POST", pattern: RegExp) =>
  server.calls.filter((call) => call.method === method && pattern.test(call.path));

/** As rotas do servidor falso (as de emitir a partir da venda, do contrato e do PDV, mais a consulta da nota). */
export function issueRoutes(server: FakeIssueServer): ApiRoutes {
  const forced = (method: string, path: string, body: unknown) => {
    const handler = server.overrides.get(`${method} ${path}`);
    return handler ? { hit: true, value: handler(body) } : { hit: false, value: undefined };
  };
  let polled = 0;
  return {
    get: (path) => {
      server.calls.push({ method: "GET", path });
      const f = forced("GET", path, undefined);
      if (f.hit) return f.value;
      if (path.endsWith("/fiscal-documents")) {
        return ok({ documents: server.documents, live: server.documents.filter((doc) => LIVE.has(doc.status)), ...(server.groups ? { groups: server.groups } : {}) });
      }
      if (/^\/api\/fiscal\/v2\/documents\/[^/]+$/u.test(path)) {
        const next = server.polls[Math.min(polled, server.polls.length - 1)] ?? server.issued;
        polled += 1;
        return ok({ document: next });
      }

      throw new Error(`GET inesperado: ${path}`);
    },
    post: async (path, body) => {
      server.calls.push({ method: "POST", path, body });
      const f = forced("POST", path, body);
      if (f.hit) return f.value;
      if (path.endsWith("/fiscal-documents/preview")) return ok({ preview: server.preview });
      if (path.endsWith("/fiscal-documents")) {
        if (server.hold.promise) await server.hold.promise;
        server.documents = [server.issued, ...server.documents.filter((doc) => doc.id !== server.issued.id)];
        return ok({ document: server.issued });
      }
      throw new Error(`POST inesperado: ${path}`);
    },
  };
}

/** Recusa 422 com a lista do que falta (como `details.gaps` do servidor). */
export function gapsError(gaps: Array<{ code: string; itemId: string | null; field?: string; message: string; link?: string | null }>, serverCode = "FISCAL_ORIGIN_INCOMPLETE") {
  return apiError(422, serverCode, "Faltam dados para emitir a nota.", { gaps });
}
