/**
 * F4-I4 — apoio dos testes das notas recebidas: notas, prévias e sugestões SINTETICAS e um "servidor" falso por caminho que
 * embrulha o da lista de emitidas (`fiscalRoutes`: estabelecimentos, modelos etc.). Os valores são do servidor falso: o teste
 * confere que a tela mostra o que veio e devolve o `previewHash` e as parcelas certos. Nada aqui calcula imposto.
 */
import { apiError, ok, type ApiRoutes } from "@/test/parties";

import { fiscalRoutes, newFake, type FakeFiscal } from "../test-utils";

import type {
  ManifestKind,
  ManifestPreview,
  PayableSuggestion,
  ReceivedAlert,
  ReceivedFile,
  ReceivedNote,
} from "./api";
import type { ProductImportAction, ProductImportOutcome, ProductImportPreview } from "./product-import";

export const TODAY = "2026-12-10";
/** Meio-dia em São Paulo: a data civil é 10/12/2026 em qualquer fuso da máquina de teste. */
export const NOW = "2026-12-10T15:00:00.000Z";

export const ESTAB = "11111111-0000-4000-8000-000000000001";
export const NOTE_1 = "bbbbbbbb-0000-4000-8000-000000000001";
export const NOTE_2 = "bbbbbbbb-0000-4000-8000-000000000002";
export const NOTE_3 = "bbbbbbbb-0000-4000-8000-000000000003";
export const FILE_XML = "cccccccc-0000-4000-8000-000000000001";
export const PAYABLE_DOC = "dddddddd-0000-4000-8000-000000000009";
export const CAT_COMPRAS = "eeeeeeee-0000-4000-8000-000000000001";
export const CAT_RECEITA = "eeeeeeee-0000-4000-8000-000000000002";
export const CC_LOJA = "ffffffff-0000-4000-8000-000000000001";
export const PREVIEW_HASH = "a".repeat(64);
export const PRODUCT_HASH = "b".repeat(64);
export const PRODUCT_IMPORT_ID = "99999999-0000-4000-8000-000000000001";
export const PRODUCT_EXISTING = "88888888-0000-4000-8000-000000000001";

export const CATEGORIES = [
  { id: CAT_COMPRAS, name: "Compras de mercadoria", kind: "despesa", active: true, parentId: null },
  { id: CAT_RECEITA, name: "Vendas", kind: "receita", active: true, parentId: null },
];
export const COST_CENTERS = [{ id: CC_LOJA, name: "Loja", code: null, active: true }];

let sequence = 0;

export function makeReceived(overrides: Partial<ReceivedNote> = {}): ReceivedNote {
  sequence += 1;
  return {
    id: `bbbbbbbb-1111-4000-8000-${String(sequence).padStart(12, "0")}`,
    establishmentId: ESTAB,
    providerId: "open_notas_br",
    environment: "producao",
    model: "nfe",
    accessKey: `3526121122233300018155001000000${String(sequence).padStart(3, "0")}1000000001`.slice(0, 44),
    nsu: null,
    issuerCnpj: "11222333000181",
    issuerName: "Moinho Sul Ltda",
    recipientCnpj: "99888777000166",
    totalCents: 125050,
    issuedAt: "2026-12-05T15:00:00.000Z",
    providerStatus: "autorizada",
    payloadKind: "completo",
    manifestationStatus: "sem_manifestacao",
    manifestationDeadline: "2026-12-13",
    xmlDownloaded: true,
    payableDocumentId: null,
    productImportId: null,
    firstSeenAt: "2026-12-06T10:00:00.000Z",
    lastSeenAt: "2026-12-06T10:00:00.000Z",
    ...overrides,
  };
}

export function makePreview(kind: ManifestKind, overrides: Partial<ManifestPreview> = {}): ManifestPreview {
  const conclusive = kind !== "ciencia";
  const event: Record<ManifestKind, string> = { ciencia: "210210", confirmacao: "210200", desconhecimento: "210220", nao_realizada: "210240" };
  return {
    allowed: true,
    kind,
    eventType: event[kind],
    sequence: 1,
    dueDate: "2026-12-13",
    deadlineSource: "Ajuste SINIEF 07/05, cláusula 15-C (SINTETICO)",
    requiresJustification: kind === "nao_realizada",
    justification: kind === "nao_realizada" ? { min: 15, max: 255 } : null,
    consequences: conclusive ? ["A manifestação conclusiva não pode ser desfeita."] : ["A ciência não encerra a manifestação."],
    previewHash: PREVIEW_HASH,
    ...overrides,
  };
}

export function makeSuggestion(overrides: Partial<PayableSuggestion> = {}): PayableSuggestion {
  return {
    receivedId: NOTE_1,
    payableDocumentId: null,
    totalCents: 100001,
    competenceDate: "2026-12-05",
    documentNumber: "4521",
    source: "xml",
    installments: [
      { number: "001", dueDate: "2026-12-30", amountCents: 50001 },
      { number: "002", dueDate: "2027-01-30", amountCents: 50000 },
    ],
    supplier: { document: "11222333000181", name: "Moinho Sul Ltda", partyId: null, willCreate: true },
    ddaMatches: [],
    warnings: [],
    ...overrides,
  };
}

/** Itens do XML como o servidor leu: um com produto existente sugerido (GTIN) e um novo. Valores SINTETICOS. */
export function makeProductItems(): ProductImportPreview["items"] {
  return [
    {
      itemNumber: 1, supplierCode: "FAR-10", name: "Farinha de trigo 1 kg", quantity: "20", unit: "UN", unitPriceCents: 489, ncm: "11010010", gtin: "7891000100103",
      suggestion: { action: "vincular", productId: PRODUCT_EXISTING, productName: "Farinha de trigo tipo 1", productSku: "FAR-001", matchedBy: "gtin" },
    },
    {
      itemNumber: 2, supplierCode: "ACU-05", name: "Açúcar refinado 5 kg", quantity: "4.5", unit: "PCT", unitPriceCents: 2150, ncm: "17019900", gtin: null,
      suggestion: { action: "criar" },
    },
  ];
}

export function makeAlert(receivedId: string, thresholdDays: 7 | 3 | 1 = 3): ReceivedAlert {
  return {
    id: `alerta-${receivedId}-${thresholdDays}`,
    receivedId,
    thresholdDays,
    dueDate: "2026-12-13",
    createdAt: "2026-12-10T08:00:00.000Z",
    title: "NF-e pendente de manifestação",
    accessKey: "35261211222333000181550010000000011000000011",
    issuerName: "Moinho Sul Ltda",
  };
}

export interface FakeReceived {
  fiscal: FakeFiscal;
  notes: ReceivedNote[];
  alerts: ReceivedAlert[];
  /** Falha a rota de alertas (a tela cai para os campos de prazo da própria lista). */
  alertsFail: boolean;
  /** `count` que o servidor devolve nos alertas (padrão: o tamanho da lista); pode passar do `limit` pedido. */
  alertsCount: number | null;
  files: ReceivedFile[];
  suggestion: PayableSuggestion;
  /** Prévia por tipo; o `previewHash` da confirmação tem de ser o dela. */
  previews: Partial<Record<ManifestKind, ManifestPreview>>;
  /** Corpo recebido por "MÉTODO caminho", na ordem das chamadas. */
  bodies: Array<{ method: string; path: string; body: unknown }>;
  calls: Array<{ method: string; path: string; query?: Record<string, unknown> }>;
  /** Respostas forçadas por "MÉTODO caminho": devolver o valor ou lançar. */
  forced: Map<string, () => unknown>;
  /** Resultado da manifestação (padrão: registrada com protocolo). */
  manifestResult: "registrado" | "situacao_incerta";
  /** Total da nota quando as duplicatas somam diferente: o servidor falso recusa (422) até receber `acceptTotalMismatch: true`. */
  noteTotalCents: number | null;
  /** Itens da prévia dos produtos da nota (`GET …/product-import`) e o hash que o servidor falso espera ao confirmar. */
  productItems: ProductImportPreview["items"];
  productHash: string;
  /** Importações já feitas por chave de idempotência, com a prévia (`hash`) usada: a mesma chave e a mesma prévia devolvem o mesmo resultado (replay); a mesma chave com outra prévia é conflito 409, como o servidor. */
  productImports: Map<string, { hash: string; resultado: ProductImportOutcome }>;
}

export function newReceivedFake(partial: Partial<FakeReceived> = {}): FakeReceived {
  const note = partial.notes?.[0] ?? makeReceived({ id: NOTE_1 });
  return {
    fiscal: partial.fiscal ?? newFake({ documents: [] }),
    notes: partial.notes ?? [note],
    alerts: partial.alerts ?? [],
    alertsFail: partial.alertsFail ?? false,
    alertsCount: partial.alertsCount ?? null,
    files: partial.files ?? [{ id: FILE_XML, kind: "xml_recebido", eventId: null, sha256: "0".repeat(64), sizeBytes: 2048, createdAt: "2026-12-06T10:00:00.000Z" }],
    suggestion: partial.suggestion ?? makeSuggestion({ receivedId: note.id }),
    previews: partial.previews ?? {},
    bodies: [],
    calls: [],
    forced: new Map(),
    manifestResult: partial.manifestResult ?? "registrado",
    noteTotalCents: partial.noteTotalCents ?? null,
    productItems: partial.productItems ?? makeProductItems(),
    productHash: partial.productHash ?? PRODUCT_HASH,
    productImports: new Map(),
  };
}

const NEEDS = ["sem_manifestacao", "ciencia"];
const needsManifest = (note: ReceivedNote) => note.model === "nfe" && note.providerStatus === "autorizada" && NEEDS.includes(note.manifestationStatus);

/** Dias entre duas datas AAAA-MM-DD (só para o servidor falso). */
const daysTo = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

export function receivedCounters(notes: readonly ReceivedNote[]) {
  const pending = notes.filter(needsManifest);
  return { toManifest: pending.length, dueIn7Days: pending.filter((note) => note.manifestationDeadline !== null && daysTo(TODAY, note.manifestationDeadline) <= 7).length };
}

const KIND_STATUS: Record<ManifestKind, ReceivedNote["manifestationStatus"]> = {
  ciencia: "ciencia", confirmacao: "confirmacao", desconhecimento: "desconhecimento", nao_realizada: "nao_realizada",
};

const idIn = (path: string) => /\/received\/([^/]+)/u.exec(path)?.[1] ?? "";

/** Liga o `api` falso ao servidor das notas recebidas; o resto (estabelecimentos, modelos) vai para o da lista de emitidas. */
export function receivedRoutes(fake: FakeReceived): ApiRoutes {
  const base = fiscalRoutes(fake.fiscal);
  const noteOf = (path: string) => {
    const found = fake.notes.find((note) => note.id === idIn(path));
    if (!found) throw apiError(404, "FISCAL_RECEIVED_NOT_FOUND", "Nota recebida não encontrada nesta empresa. Confira a lista de notas recebidas.");
    return found;
  };
  return {
    get: (path, arg) => {
      const query = (arg as { query?: Record<string, unknown> } | undefined)?.query;
      fake.calls.push({ method: "GET", path, ...(query ? { query } : {}) });
      const override = fake.forced.get(`GET ${path}`);
      if (override) return override();
      if (path === "/api/fiscal/v2/received") {
        let rows = fake.notes;
        if (query?.manifestation === "a_manifestar") rows = rows.filter(needsManifest);
        if (query?.manifestation === "vence_7_dias") rows = rows.filter((note) => needsManifest(note) && note.manifestationDeadline !== null && daysTo(TODAY, note.manifestationDeadline) <= 7);
        if (query?.payable === "sem") rows = rows.filter((note) => note.payableDocumentId === null);
        if (query?.payable === "com") rows = rows.filter((note) => note.payableDocumentId !== null);
        const offset = Number(query?.offset ?? 0);
        const limit = Number(query?.limit ?? 50);
        return ok({ items: rows.slice(offset, offset + limit), total: rows.length, counters: receivedCounters(fake.notes) });
      }
      if (path === "/api/fiscal/v2/received/alerts") {
        if (fake.alertsFail) throw apiError(500, "INTERNAL", "Falha SINTETICA nos alertas.");
        return ok({ count: fake.alertsCount ?? fake.alerts.length, alerts: fake.alerts.slice(0, Number(query?.limit ?? 50)) });
      }
      // FIX-O13 (item 4): os estabelecimentos que a captura consulta (para quem manifesta sem ver as configurações fiscais).
      if (path === "/api/fiscal/v2/received/capture-targets") {
        return ok({ establishments: [{ id: "11111111-0000-4000-8000-000000000001", cnpj: "12345678000195", isHeadOffice: true }] });
      }
      if (path === "/api/finance/categories") return ok({ items: CATEGORIES });
      if (path === "/api/finance/cost-centers") return ok({ items: COST_CENTERS });
      if (/\/received\/[^/]+\/manifestation\/preview$/u.test(path)) {
        noteOf(path);
        const kind = String(query?.kind) as ManifestKind;
        return ok({ preview: fake.previews[kind] ?? makePreview(kind) });
      }
      if (/\/received\/[^/]+\/product-import$/u.test(path)) {
        const note = noteOf(path);
        return ok({ preview: { receivedId: note.id, accessKey: note.accessKey, productImportId: note.productImportId, items: fake.productItems, previewHash: fake.productHash } });
      }
      if (/\/received\/[^/]+\/payable-suggestion$/u.test(path)) {
        const note = noteOf(path);
        return ok({ suggestion: { ...fake.suggestion, receivedId: note.id, payableDocumentId: note.payableDocumentId } });
      }
      const download = /\/received\/([^/]+)\/downloads\/([^/]+)$/u.exec(path);
      if (download) return ok({ url: `https://armazenamento.exemplo/${download[2]}?assinado=1`, expiresInSeconds: 300, file: fake.files.find((file) => file.id === download[2]) });
      if (/^\/api\/fiscal\/v2\/received\/[^/]+$/u.test(path)) return ok({ received: { ...noteOf(path), files: fake.files } });
      return base.get!(path, arg);
    },
    post: (path, body) => {
      fake.bodies.push({ method: "POST", path, body });
      const override = fake.forced.get(`POST ${path}`);
      if (override) return override();
      if (path === "/api/fiscal/v2/received/capture") return ok({ report: { establishmentId: (body as { establishmentId: string }).establishmentId, received: 3, inserted: 2, updated: 1, complete: true } });
      if (/\/received\/[^/]+\/manifestation$/u.test(path)) {
        const note = noteOf(path);
        const input = body as { kind: ManifestKind; previewHash: string; justification?: string };
        const expected = (fake.previews[input.kind] ?? makePreview(input.kind)).previewHash;
        if (input.previewHash !== expected) throw apiError(409, "FISCAL_MANIFEST_PREVIEW_STALE", "A nota mudou depois da prévia da manifestação. Abra a prévia de novo, confira o prazo e confirme.");
        const registered = fake.manifestResult === "registrado";
        const received = registered ? { ...note, manifestationStatus: KIND_STATUS[input.kind] } : note;
        if (registered) fake.notes = fake.notes.map((item) => (item.id === note.id ? received : item));
        return ok({
          received,
          replay: false,
          manifestation: {
            id: "man-1", receivedId: note.id, kind: input.kind, result: fake.manifestResult, protocol: registered ? "891260000000123" : null,
            registeredAt: registered ? NOW : null, justification: input.justification ?? null, rejection: null,
          },
        });
      }
      if (/\/received\/[^/]+\/product-import$/u.test(path)) {
        const note = noteOf(path);
        const input = body as { previewHash: string; idempotencyKey: string; items?: Array<{ itemNumber: number; action: ProductImportAction; productId?: string }> };
        // FIX-O10 (g): mesma chave, mesmo resultado (marcado como repetição), antes de conferir a prévia e o "já importado".
        // Como o servidor (que compara o pedido inteiro): a mesma chave com outra prévia OU outros itens não é repetição, é conflito (409).
        const previous = fake.productImports.get(input.idempotencyKey);
        if (previous) {
          if (previous.hash !== JSON.stringify([input.previewHash, input.items ?? null])) throw apiError(409, "FISCAL_IDEMPOTENCY_CONFLICT", "Esta chave de idempotência já foi usada com outro pedido. Gere uma chave nova.");
          return ok({ ...previous.resultado, replayed: true });
        }
        if (input.previewHash !== fake.productHash) throw apiError(409, "FISCAL_PREVIEW_STALE", "A prévia mudou (o XML ou o catálogo foram alterados). Abra a prévia de novo e confirme.");
        if (note.productImportId) throw apiError(409, "FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED", "Os produtos desta nota já foram importados nesta empresa.");
        const chosen = fake.productItems.map((item) => {
          const pick = input.items?.find((row) => row.itemNumber === item.itemNumber);
          const action: ProductImportAction = pick?.action ?? item.suggestion.action;
          const linked = action === "vincular" && item.suggestion.action === "vincular" ? item.suggestion : null;
          return {
            itemNumber: item.itemNumber, action,
            productId: linked ? linked.productId : `77777777-0000-4000-8000-00000000000${item.itemNumber}`,
            productName: linked ? linked.productName : item.name, productSku: linked ? linked.productSku : item.supplierCode,
          };
        });
        fake.notes = fake.notes.map((item) => (item.id === note.id ? { ...item, productImportId: PRODUCT_IMPORT_ID } : item));
        const outcome: ProductImportOutcome = {
          replayed: false, productImportId: PRODUCT_IMPORT_ID, receivedId: note.id, accessKey: note.accessKey,
          created: chosen.filter((row) => row.action === "criar").length, linked: chosen.filter((row) => row.action === "vincular").length, items: chosen,
        };
        fake.productImports.set(input.idempotencyKey, { hash: JSON.stringify([input.previewHash, input.items ?? null]), resultado: outcome });
        return ok(outcome);
      }
      if (/\/received\/[^/]+\/payable$/u.test(path)) {
        const note = noteOf(path);
        const input = body as { categoryId: string; installments?: Array<{ dueDate: string; amountCents: number }>; acceptTotalMismatch?: boolean };
        if (note.payableDocumentId) throw apiError(409, "PAYABLE_ALREADY_CREATED", "Esta nota recebida já virou conta a pagar. Abra a conta pelo link da nota em vez de lançar outra.", { payableDocumentId: note.payableDocumentId });
        const installments = input.installments ?? fake.suggestion.installments.map((item) => ({ dueDate: item.dueDate, amountCents: item.amountCents }));
        const payableTotalCents = installments.reduce((sum, item) => sum + item.amountCents, 0);
        if (fake.noteTotalCents !== null && payableTotalCents !== fake.noteTotalCents && input.acceptTotalMismatch !== true) {
          throw apiError(422, "PAYABLE_TOTAL_MISMATCH", "As duplicatas do XML somam diferente do total da nota. Confira descontos e retenções na fatura.", { noteTotalCents: fake.noteTotalCents, payableTotalCents });
        }
        fake.notes = fake.notes.map((item) => (item.id === note.id ? { ...item, payableDocumentId: PAYABLE_DOC } : item));
        return ok({
          replayed: false,
          payable: {
            documentId: PAYABLE_DOC, direction: "pagar", origin: "nota_recebida", originRef: note.id, totalCents: fake.suggestion.totalCents, competenceDate: fake.suggestion.competenceDate, partyId: "dddddddd-0000-4000-8000-0000000000aa",
            installments: installments.map((item, index) => ({ id: `parc-${index + 1}`, number: index + 1, ...item })),
          },
          supplier: { partyId: "dddddddd-0000-4000-8000-0000000000aa", created: true },
        });
      }
      return base.post!(path, body);
    },
  };
}
