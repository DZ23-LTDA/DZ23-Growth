/**
 * F4-I2 — apoio dos testes do detalhe da nota: nota, prévias e linha do tempo sintéticas e um "servidor" falso por caminho.
 * Os testes trocam `@/lib/api` por `vi.fn()` e ligam `detailRoutes` nele. Todos os números e textos da prévia são do servidor
 * falso: o que o teste confere é que a tela mostra exatamente o que veio e devolve o `previewHash` certo.
 */
import { apiError, ok, type ApiRoutes } from "@/test/parties";

import { fiscalRoutes, makeDoc, newFake, type FakeFiscal } from "../test-utils";

import type { FiscalFileMeta } from "../api";
import type { SettlementLinkView } from "./settlement-api";
import type {
  CancellationPreview,
  CorrectionChange,
  DocumentCalculation,
  CorrectionLetterView,
  CorrectionPreview,
  FiscalDelivery,
  FiscalDocumentDetailData,
  FiscalTimelineEvent,
} from "./api";

export const ACCESS_KEY = "35261211222333000181550010000001231000001230";
export const CANCEL_HASH = "c".repeat(64);
export const NOW = "2026-12-10T15:00:00.000Z";

export function makeDetail(overrides: Partial<FiscalDocumentDetailData> = {}): FiscalDocumentDetailData {
  const base = makeDoc({ accessKey: ACCESS_KEY, number: "123", series: "1", protocol: "135260000000123", ...overrides });
  return {
    ...base,
    purpose: "normal",
    replacesReference: null,
    replacesDocumentId: null,
    providerStatus: "autorizado",
    verificationCode: null,
    processedAt: null,
    authorityStatusCode: "100",
    calculationId: "calc-1",
    referencedDocumentId: null,
    cancelledAt: null,
    recheck: { pendingSince: null, nextCheckAt: null, checkCount: 0, alertAt: null, lastCheckedAt: null },
    timeline: [],
    ...overrides,
  };
}

/** Nota ainda sem resposta do emissor: sem chave, sem protocolo, sem data de autorização. */
export function makeProcessing(overrides: Partial<FiscalDocumentDetailData> = {}): FiscalDocumentDetailData {
  return makeDetail({ status: "processando", accessKey: null, number: null, series: null, protocol: null, authorizedAt: null, ...overrides });
}

let eventSequence = 0;
export function makeEvent(overrides: Partial<FiscalTimelineEvent> = {}): FiscalTimelineEvent {
  eventSequence += 1;
  return {
    id: `evt-${eventSequence}`,
    documentId: "doc",
    kind: "emissao",
    sequence: 1,
    result: "sucesso",
    statusBefore: null,
    statusAfter: "autorizada",
    protocol: null,
    providerStatus: null,
    httpStatus: null,
    errorCode: null,
    message: null,
    actorId: "pessoa-1",
    actorKind: "pessoa",
    occurredAt: "2026-12-09T15:00:00.000Z",
    ...overrides,
  };
}

export function makeDelivery(overrides: Partial<FiscalDelivery> = {}): FiscalDelivery {
  return {
    id: "env-1",
    documentId: "doc",
    recipientKind: "cliente",
    recipient: "m***@padaria.com.br",
    trigger: "manual",
    outcome: "enviado",
    errorCode: null,
    legallyValid: true,
    requestedBy: "pessoa-1",
    createdAt: "2026-12-09T16:00:00.000Z",
    ...overrides,
  };
}

export function makeCancellation(overrides: Partial<CancellationPreview> = {}): CancellationPreview {
  return {
    allowed: true,
    deadline: "2026-12-15T15:00:00.000Z",
    deadlineSource: "Ajuste SINIEF 07/05, cláusula décima",
    deadlineNote: null,
    consequences: ["O título no financeiro NÃO é cancelado: ajuste-o à parte.", "A nota some da apuração do período."],
    reversible: false,
    reversibility: "O cancelamento não pode ser desfeito depois de homologado. Se a venda continuar valendo, será preciso emitir uma nota nova.",
    previewHash: CANCEL_HASH,
    ...overrides,
  };
}

export const CCE_CONDITION = "A Carta de Correção é disciplinada pelo § 1º-A do art. 7º do Convênio S/N, de 15 de dezembro de 1970.";

/** Hash de prévia que muda com o texto: o teste vê se a tela manda o hash do texto que está na tela. */
export const cceHashFor = (text: string, changes: readonly CorrectionChange[] = []): string =>
  `${"d".repeat(40)}${String(text.length).padStart(4, "0")}${String(changes.length).padStart(4, "0")}${"e".repeat(16)}`;

export function makeCorrection(overrides: Partial<CorrectionPreview> = {}): CorrectionPreview {
  return {
    allowed: true,
    model: "nfe",
    nextSequence: 1,
    maxSequence: 20,
    textLimits: { min: 15, max: 1000 },
    requiresChanges: false,
    conditionOfUse: { text: CCE_CONDITION, source: "Ajuste SINIEF 07/05", version: "2026-01" },
    forbidden: [{ id: "valor", text: "o valor do imposto, base de cálculo e alíquota", source: "Ajuste SINIEF 07/05" }],
    consolidationNotice: "A última carta deve consolidar as correções das anteriores.",
    previousLetters: [],
    textProblem: null,
    changesProblem: null,
    warnings: [],
    previewHash: cceHashFor(""),
    ...overrides,
  };
}

export function makeLetter(overrides: Partial<CorrectionLetterView> = {}): CorrectionLetterView {
  return {
    id: "carta-1",
    documentId: "doc",
    sequence: 1,
    state: "registrada",
    text: "Corrigir o endereço de entrega para Rua das Flores, 100.",
    changes: null,
    protocol: "135260000000999",
    registeredAt: "2026-12-10T12:00:00.000Z",
    providerSequence: null,
    rejection: null,
    createdAt: "2026-12-10T12:00:00.000Z",
    ...overrides,
  };
}

/** Impostos da nota como o servidor lê do snapshot (valores propositalmente fora de base × alíquota: a tela não recalcula). */
export function makeCalculation(overrides: Partial<DocumentCalculation> = {}): DocumentCalculation {
  const source = { kind: "catalogo", status: "oficial", act: "Lei Complementar nº 87/1996", article: "art. 13", url: null, documentSha256: null, validatedBy: null,
    label: "Lei Complementar nº 87/1996, art. 13" };
  return {
    id: "calc-1",
    factDate: "2026-12-09",
    knownAt: "2026-12-09T14:59:00.000Z",
    engineVersion: "fiscal-engine:v1",
    roundingRule: "nbr5891-half-even-v1",
    model: "nfe",
    items: [{
      // FIX-O13 (item 6): o id do item é um uuid (a tela nunca mostra); a descrição vem do snapshot do cálculo.
      itemId: "3f1c9d2e-7b4a-4c1d-9e2f-0a1b2c3d4e5f", description: "Cadeira SINTETICA", cfop: "5102",
      taxes: [{ taxKind: "icms", cst: "00", baseCents: 15000, ratePpm: 180000, amountCents: 2701, informative: false, withheld: false, rule: "icms-sp@v1", source }],
    }],
    totals: { icms: { baseCents: 15000, amountCents: 2701 }, documentCents: 15000 },
    rules: [{ id: "icms-sp", version: 1, source }],
    warnings: [],
    ...overrides,
  };
}

export interface DetailFake {
  fiscal: FakeFiscal;
  detail: FiscalDocumentDetailData;
  calculation: DocumentCalculation;
  files: FiscalFileMeta[];
  deliveries: FiscalDelivery[];
  cancellation: CancellationPreview;
  /** Prévia da carta de correção; `null` = o modelo não tem carta (como numa NFS-e). */
  correction: CorrectionPreview | null;
  /** Corpo recebido por rota ("MÉTODO caminho"), na ordem das chamadas. */
  bodies: Array<{ method: string; path: string; body: unknown }>;
  /** Respostas forçadas por "MÉTODO caminho": devolver o valor ou lançar. */
  forced: Map<string, () => unknown>;
  /** O que o servidor devolve ao cancelar e ao enviar a carta (padrão: nota cancelada / carta registrada). */
  afterCancel: (document: FiscalDocumentDetailData) => FiscalDocumentDetailData;
  /** F4-I4: vínculos nota × liquidação (GET /api/fiscal/v2/documents/:id/settlement-links); vazio = sem título ligado. */
  settlementLinks: SettlementLinkView[];
}

export function newDetailFake(detail: FiscalDocumentDetailData = makeDetail(), partial: Partial<DetailFake> = {}): DetailFake {
  const fiscal = partial.fiscal ?? newFake({ documents: [detail] });
  return {
    fiscal,
    detail,
    calculation: partial.calculation ?? makeCalculation(),
    files: partial.files ?? [{ id: "arq-xml", kind: "xml_autorizado" }, { id: "arq-pdf", kind: "pdf" }],
    deliveries: partial.deliveries ?? [],
    cancellation: partial.cancellation ?? makeCancellation(),
    correction: partial.correction === undefined ? makeCorrection() : partial.correction,
    bodies: [],
    forced: new Map(),
    afterCancel: partial.afterCancel ?? ((document) => ({ ...document, status: "cancelada", cancelledAt: NOW })),
    settlementLinks: partial.settlementLinks ?? [],
  };
}

const idOf = (path: string) => /\/documents\/([^/]+)/u.exec(path)?.[1] ?? "";

/** Liga o `api` falso ao detalhe da nota; o que não é do detalhe vai para o servidor da lista (modelos, clientes etc.). */
export function detailRoutes(fake: DetailFake): ApiRoutes {
  const base = fiscalRoutes(fake.fiscal);
  const forced = (method: string, path: string) => fake.forced.get(`${method} ${path}`);
  const mine = (path: string) => idOf(path) === fake.detail.id;
  return {
    get: (path, arg) => {
      const override = forced("GET", path);
      if (override) return override();
      if (path === `/api/fiscal/v2/documents/${fake.detail.id}`) return ok({ document: fake.detail });
      if (/^\/api\/fiscal\/v2\/documents\/[^/]+$/u.test(path)) throw apiError(404, "FISCAL_DOCUMENT_NOT_FOUND", "Nota fiscal não encontrada nesta empresa. Confira a lista de notas.");
      if (path.endsWith("/cancellation") && mine(path)) return ok({ preview: fake.cancellation });
      if (path.endsWith("/deliveries") && mine(path)) return ok({ deliveries: fake.deliveries });
      if (path.endsWith("/files") && mine(path)) return ok({ files: fake.files });
      if (path.endsWith("/calculation") && mine(path)) return ok({ calculation: fake.calculation });
      if (path.endsWith("/settlement-links") && mine(path)) return ok({ fiscalDocumentId: fake.detail.id, links: fake.settlementLinks });
      return base.get!(path, arg);
    },
    post: (path, arg) => {
      fake.bodies.push({ method: "POST", path, body: arg });
      const override = forced("POST", path);
      if (override) return override();
      if (!mine(path)) throw new Error(`POST inesperado ${path}`);
      if (path.endsWith("/refresh")) return ok({ document: fake.detail });
      if (path.endsWith("/cancel")) {
        const body = arg as { previewHash: string; justification: string };
        if (body.previewHash !== fake.cancellation.previewHash) throw apiError(409, "FISCAL_CANCEL_PREVIEW_STALE", "A nota mudou desde a prévia. Abra a prévia de novo.");
        return ok({ document: fake.afterCancel(fake.detail) });
      }
      if (path.endsWith("/correction-letters/preview")) {
        if (!fake.correction) return ok({ preview: makeCorrection({ allowed: false, code: "FISCAL_CCE_NOT_AVAILABLE", reason: "Este modelo de nota não tem carta de correção.", model: null, nextSequence: null, conditionOfUse: null, forbidden: [] }) });
        const body = (arg ?? {}) as { text?: string; changes?: CorrectionChange[] };
        const text = body.text ?? "";
        const tooShort = text.length > 0 && text.length < fake.correction.textLimits.min;
        return ok({ preview: { ...fake.correction, previewHash: cceHashFor(text, body.changes ?? []), textProblem: tooShort ? "O texto precisa ter de 15 a 1000 caracteres." : null } });
      }
      if (path.endsWith("/correction-letters")) {
        const body = arg as { text: string; changes?: CorrectionChange[]; previewHash: string };
        if (body.previewHash !== cceHashFor(body.text, body.changes ?? [])) throw apiError(409, "FISCAL_CCE_PREVIEW_STALE", "A nota ou as cartas mudaram desde a prévia.");
        return ok({ letter: makeLetter({ text: body.text }), document: fake.detail, warnings: [], archived: true, message: null, sequenceDivergence: null });
      }
      if (path.endsWith("/deliveries")) {
        const body = arg as { recipient: "cliente" | "contador" };
        return ok({ delivery: makeDelivery({ recipientKind: body.recipient }), replay: false });
      }
      throw new Error(`POST inesperado ${path}`);
    },
  };
}


export const TITLE_DOC = "dddddddd-0000-4000-8000-0000000000a1";

/** Vínculo nota × liquidação como o servidor devolve (valores SINTETICOS; a tela não recalcula a diferença). */
export function makeSettlementLink(overrides: Partial<SettlementLinkView> = {}): SettlementLinkView {
  return {
    financeDocumentId: TITLE_DOC,
    grossCents: 100000,
    withheld: { iss: 3000, irrf: 1500, pis_retido: 0, cofins_retido: 0, csll: 0, inss: 0 },
    expectedNetCents: 95500,
    settledCents: 95500,
    discountCents: 0,
    differenceCents: 0,
    state: "conferido",
    reason: null,
    withholdingPending: false,
    lastSettlementId: "liq-1",
    settledOn: "2026-12-09",
    splitStatus: "nao_aplicavel",
    contractVersion: "fiscal-finance-contract:v1",
    ...overrides,
  };
}
