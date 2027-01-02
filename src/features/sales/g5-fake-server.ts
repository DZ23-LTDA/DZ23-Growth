/**
 * F2-G5 — "servidor" falso das telas de Vendas para os testes de componente (o `@/lib/api` vira
 * `vi.fn()` e `routeApi` liga cada método a estas funções). Guarda o que a tela pediu para os
 * testes conferirem o contrato (corpo, chave de idempotência, quantas vezes).
 */
import { apiError, ok, type ApiRoutes } from "@/test/parties";

import type { SalesDocument } from "../../../backend/shared/src/sales";
import type { IssuedDocument } from "../fiscal/issue/api";
import type { ContractAdjustmentRecord, ContractDetail, ContractPreviewEntry, SalesDocumentDetail } from "./api";
import { CLIENTE_ID } from "./g5-test-utils";

export interface FakeSalesServer {
  docs: SalesDocumentDetail[];
  contracts: ContractDetail[];
  adjustments: Record<string, ContractAdjustmentRecord[]>;
  preview: ContractPreviewEntry[];
  previewCharge?: ContractDetail["nextCharge"];
  /** F4-I3: notas fiscais das operações; `GET .../fiscal-documents` devolve só as da origem do caminho, como o servidor. */
  fiscalDocuments: IssuedDocument[];
  calls: Array<{ method: string; path: string; body?: unknown; query?: Record<string, unknown> }>;
  /** Respostas forçadas por "MÉTODO caminho" (lança o erro ou devolve o valor). */
  overrides: Map<string, (body: unknown) => unknown>;
  /** Faz o POST /convert esperar até `release()` (para testar o clique duplo). */
  hold: { promise: Promise<void> | null; release: () => void };
}

export function newServer(partial: Partial<Pick<FakeSalesServer, "docs" | "contracts" | "adjustments" | "preview" | "fiscalDocuments">> = {}): FakeSalesServer {
  return {
    docs: partial.docs ?? [],
    contracts: partial.contracts ?? [],
    adjustments: partial.adjustments ?? {},
    preview: partial.preview ?? [],
    fiscalDocuments: partial.fiscalDocuments ?? [],
    calls: [],
    overrides: new Map(),
    hold: { promise: null, release: () => undefined },
  };
}

export function holdConvert(server: FakeSalesServer): void {
  let release = () => undefined as void;
  server.hold.promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.hold.release = release;
}

function listedDoc(doc: SalesDocumentDetail): SalesDocument {
  const { receivables: _receivables, ...rest } = doc;
  return rest;
}

let nextNumber = 100;

/** Origem (`kind` + `id`, como o servidor grava na nota) que o caminho de `.../fiscal-documents` representa; `null` = não é um deles. */
function originOfPath(path: string): { kind: string; id: string } | null {
  const sale = /^\/api\/sales\/([^/]+)\/fiscal-documents$/u.exec(path);
  if (sale) return { kind: "venda", id: decodeURIComponent(sale[1]!) };
  const cycle = /^\/api\/recurring-contracts\/([^/]+)\/cycles\/([^/]+)\/fiscal-documents$/u.exec(path);
  if (cycle) return { kind: "contrato_ciclo", id: `${decodeURIComponent(cycle[1]!)}:${decodeURIComponent(cycle[2]!)}` };
  const pos = /^\/api\/pos\/sales\/([^/]+)\/fiscal-documents$/u.exec(path);
  if (pos) return { kind: "pdv", id: decodeURIComponent(pos[1]!) };
  return null;
}

/** Notas ainda valendo (as rejeitadas, denegadas, não enviadas e canceladas ficam só no histórico). */
const LIVE_STATUSES = new Set(["rascunho", "enviando", "processando", "autorizada", "cancelamento_pendente", "situacao_incerta", "em_contingencia"]);

export function salesRoutes(server: FakeSalesServer): ApiRoutes {
  const forced = (method: string, path: string, body: unknown) => {
    const handler = server.overrides.get(`${method} ${path}`);
    return handler ? { hit: true, value: handler(body) } : { hit: false, value: undefined };
  };
  return {
    get: (path, arg) => {
      const query = (arg as { query?: Record<string, unknown> } | undefined)?.query;
      server.calls.push({ method: "GET", path, ...(query ? { query } : {}) });
      const f = forced("GET", path, undefined);
      if (f.hit) return f.value;
      const origin = originOfPath(path);
      if (origin) {
        const documents = server.fiscalDocuments.filter((doc) => doc.origin.kind === origin.kind && doc.origin.id === origin.id);
        return ok({ documents, live: documents.filter((doc) => LIVE_STATUSES.has(doc.status)) });
      }
      if (path === "/api/fiscal/v2/sale-note-marks") return ok({ marks: [] });
      if (path === "/api/sales/documents") {
        const items = server.docs.filter((doc) => doc.kind === query?.kind).map(listedDoc);
        return ok({ items, total: items.length, page: 1, pageSize: 50 });
      }
      const docMatch = /^\/api\/sales\/documents\/([^/]+)$/u.exec(path);
      if (docMatch) {
        const doc = server.docs.find((entry) => entry.id === decodeURIComponent(docMatch[1]!));
        if (!doc) throw apiError(404, "SALES_DOCUMENT_NOT_FOUND", "Documento não encontrado.");
        return ok(doc);
      }
      if (path.startsWith("/api/parties/")) return ok({ id: path.slice("/api/parties/".length), name: "Maria Silva Comércio", roles: ["customer"] });
      if (path === "/api/parties") return ok({ items: [{ id: CLIENTE_ID, name: "Maria Silva Comércio" }], total: 1, page: 1, pageSize: 20 });
      if (path === "/api/salespeople") return ok({ items: [{ id: "vend-1", name: "Joana Vendas", active: true }] });
      if (path === "/api/price-lists") return ok({ items: [] });
      if (path === "/api/sales/rules") return ok({ rules: { maxDiscountBp: 10000, defaultValidityDays: 15 } });
      if (path === "/api/finance/categories" || path === "/api/finance/cost-centers") return ok({ items: [] });
      if (path === "/api/sales/contracts") return ok({ items: server.contracts });
      const contractMatch = /^\/api\/sales\/contracts\/([^/]+)(\/preview|\/adjustments)?$/u.exec(path);
      if (contractMatch) {
        const id = decodeURIComponent(contractMatch[1]!);
        if (contractMatch[2] === "/preview") return ok({ items: server.preview, ...(server.previewCharge ? { nextCharge: server.previewCharge } : {}) });
        if (contractMatch[2] === "/adjustments") return ok({ items: server.adjustments[id] ?? [] });
        const contract = server.contracts.find((entry) => entry.id === id);
        if (!contract) throw apiError(404, "CONTRACT_NOT_FOUND", "Contrato não encontrado.");
        return ok(contract);
      }
      throw new Error(`GET inesperado: ${path}`);
    },
    post: async (path, body) => {
      server.calls.push({ method: "POST", path, body });
      const f = forced("POST", path, body);
      if (f.hit) return f.value;
      const action = /^\/api\/sales\/documents\/([^/]+)\/([a-z-]+)$/u.exec(path);
      if (action) {
        const id = decodeURIComponent(action[1]!);
        const source = server.docs.find((entry) => entry.id === id)!;
        const verb = action[2];
        if (verb === "convert" || verb === "invoice") {
          if (server.hold.promise) await server.hold.promise;
          const to = verb === "invoice" ? "venda" : (body as { to: "venda" | "pedido" }).to;
          const created: SalesDocumentDetail = {
            ...source,
            id: `doc-${to}-${(nextNumber += 1)}`,
            kind: to,
            number: nextNumber,
            status: to === "venda" ? "confirmada" : "aberto",
            sourceDocumentId: source.id,
            receivables: [],
          };
          source.status = verb === "invoice" ? "faturado" : "convertido";
          server.docs.push(created);
          return ok(listedDoc(created));
        }
        if (verb === "cancel") {
          source.status = source.kind === "venda" ? "cancelada" : "cancelado";
          return ok(listedDoc(source));
        }
        if (verb === "duplicate") {
          const copy: SalesDocumentDetail = { ...source, id: `doc-copia-${(nextNumber += 1)}`, number: nextNumber, kind: source.kind === "venda" ? "orcamento" : source.kind, status: source.kind === "pedido" ? "aberto" : "rascunho", receivables: [] };
          server.docs.push(copy);
          return ok(listedDoc(copy));
        }
        if (verb === "share") {
          if (source.status === "rascunho") source.status = "enviado";
          return ok({ url: "https://app.exemplo.test/orcamento/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG", expiresAt: "2026-12-17T23:59:59.000Z" });
        }
        if (verb === "send-email") return ok({ sent: true });
        if (verb === "status") return ok(listedDoc(source));
      }
      const adjustment = /^\/api\/sales\/contracts\/([^/]+)\/adjustments\/([^/]+)\/(reject|edit)$/u.exec(path);
      if (adjustment) {
        const list = server.adjustments[decodeURIComponent(adjustment[1]!)] ?? [];
        const record = list.find((entry) => entry.id === decodeURIComponent(adjustment[2]!))!;
        if (adjustment[3] === "reject") record.status = "recusado";
        else record.accumulatedPercent = String((body as { percentBp: number }).percentBp / 100);
        return ok(record);
      }
      throw new Error(`POST inesperado: ${path}`);
    },
    patch: (path, body) => {
      server.calls.push({ method: "PATCH", path, body });
      const f = forced("PATCH", path, body);
      if (f.hit) return f.value;
      const match = /^\/api\/sales\/documents\/([^/]+)$/u.exec(path);
      const doc = match ? server.docs.find((entry) => entry.id === decodeURIComponent(match[1]!)) : undefined;
      if (!doc) throw new Error(`PATCH inesperado: ${path}`);
      return ok(listedDoc(doc));
    },
    delete: (path) => {
      server.calls.push({ method: "DELETE", path });
      const f = forced("DELETE", path, undefined);
      if (f.hit) return f.value;
      return ok({ revoked: 1 });
    },
  };
}

export function callsTo(server: FakeSalesServer, method: string, pattern: RegExp) {
  return server.calls.filter((call) => call.method === method && pattern.test(call.path));
}
