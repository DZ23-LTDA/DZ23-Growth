/**
 * F3-I4 — apoio dos testes de cobrança: dados sintéticos (empresa A) e um "servidor" falso por caminho.
 * Os testes trocam `@/lib/api` por `vi.fn()` e ligam `chargesRoutes` nele (mesmo padrão da I1/I2).
 *
 * "Hoje" dos testes: 2026-12-09. Nenhum dado pessoal real: o CPF/CNPJ do pagador só existe aqui para o
 * teste provar que a página pública NUNCA o mostra.
 */
import { apiError, ok, type ApiRoutes } from "@/test/parties";

import type { ChargeListItem, ChargeView, MandateView, RefundNotice, StoppedNotice, UnappliedPayment } from "./api";

export const TODAY = "2026-12-09";
export const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE";
export const PUBLIC_URL = `https://app.dz23.test/cobranca/${TOKEN}`;
export const PIX = "00020126580014br.gov.bcb.pix0136123e4567-e89b-12d3-a456-4266141740005204000053039865802BR5909Padaria S6009SAO PAULO62070503***63041D3D";
export const LINHA = "34191.79001 01043.510047 91020.150008 5 91270026000";

export const CH_ATIVA = "c1000000-0000-4000-8000-000000000001";
export const CH_PAGA = "c1000000-0000-4000-8000-000000000002";
export const CH_CRIANDO = "c1000000-0000-4000-8000-000000000003";
export const CH_ENCERRADA = "c1000000-0000-4000-8000-000000000004";
export const CH_CANCELADA = "c1000000-0000-4000-8000-000000000005";
export const PARC_A = "f1000000-0000-4000-8000-000000000001";
export const PARC_B = "f1000000-0000-4000-8000-000000000002";
export const PARC_C = "f1000000-0000-4000-8000-000000000003";
export const PESSOA = "d1000000-0000-4000-8000-000000000001";
export const CONTRATO = "a1000000-0000-4000-8000-000000000001";
export const UNAPPLIED_1 = "b1000000-0000-4000-8000-000000000001";

export function makeCharge(overrides: Partial<ChargeListItem> = {}): ChargeListItem {
  return {
    id: CH_ATIVA,
    installmentId: PARC_A,
    kind: "boleto_pix",
    provider: "parceiro",
    simulated: false,
    status: "ativa",
    amountCents: 40_000,
    dueDate: "2026-12-15",
    expiresAt: "2027-01-15T02:59:59.000Z",
    description: "Aluguel do espaço",
    terms: { fineBp: 200, interestMonthlyBp: 100, discountCents: 0, discountUntil: null },
    maxInstallments: null,
    payer: { name: "Padaria Sol Ltda", documentKind: "cnpj" },
    providerChargeId: "pay_1",
    txid: null,
    pixCopiaECola: PIX,
    linhaDigitavel: LINHA,
    barcode: null,
    checkoutUrl: null,
    publicUrl: PUBLIC_URL,
    paidAt: null,
    paidCents: null,
    failureCode: null,
    failureMessage: null,
    outcomeUncertain: false,
    cancelReason: null,
    cancelledAt: null,
    replacesChargeId: null,
    createdAt: "2026-12-05T13:00:00.000Z",
    updatedAt: "2026-12-05T13:00:00.000Z",
    createdBy: "usuario-1",
    installmentNumber: 1,
    installmentsCount: 3,
    documentId: "e1000000-0000-4000-8000-000000000001",
    partyId: PESSOA,
    ownerId: "usuario-1",
    ...overrides,
  };
}

export const CHARGE_ATIVA = makeCharge();
export const CHARGE_PAGA = makeCharge({
  id: CH_PAGA, installmentId: PARC_B, status: "paga", kind: "pix", description: "Mensalidade de novembro", payer: { name: "Maria Souza", documentKind: "cpf" },
  amountCents: 25_000, paidCents: 25_000, paidAt: "2026-12-07T15:00:00.000Z", dueDate: "2026-12-05", pixCopiaECola: PIX, linhaDigitavel: null,
});
export const CHARGE_CRIANDO = makeCharge({ id: CH_CRIANDO, installmentId: PARC_C, status: "criando", kind: "pix_automatico", description: "Plano mensal", payer: { name: "Café Aurora", documentKind: "cnpj" }, pixCopiaECola: null, linhaDigitavel: null, outcomeUncertain: true });
export const CHARGE_ENCERRADA = makeCharge({ id: CH_ENCERRADA, status: "encerrada", description: "Tentativa antiga", pixCopiaECola: null, linhaDigitavel: null });
export const CHARGE_CANCELADA = makeCharge({ id: CH_CANCELADA, status: "cancelada", description: "Venda cancelada", cancelReason: "Cliente desistiu", cancelledAt: "2026-12-06T12:00:00.000Z", pixCopiaECola: null, linhaDigitavel: null });

export function makeMandate(overrides: Partial<MandateView> = {}): MandateView {
  return {
    id: "ab000000-0000-4000-8000-000000000001",
    contractId: CONTRATO,
    status: "aguardando_autorizacao",
    provider: "pix_bcb",
    simulated: false,
    frequency: "mensal",
    startDate: "2026-12-10",
    endDate: null,
    maxAmountCents: 50_000,
    authorizationPayload: PIX,
    authorizedAt: null,
    cancelledAt: null,
    cancelReason: null,
    failureCode: null,
    failureMessage: null,
    outcomeUncertain: false,
    createdAt: "2026-12-09T12:00:00.000Z",
    updatedAt: "2026-12-09T12:00:00.000Z",
    createdBy: "usuario-1",
    notices: [],
    ...overrides,
  };
}

export function makeUnapplied(overrides: Partial<UnappliedPayment> = {}): UnappliedPayment {
  return {
    id: UNAPPLIED_1,
    chargeId: CH_PAGA,
    installmentId: PARC_B,
    provider: "parceiro",
    providerChargeId: "pay_9",
    amountCents: 25_000,
    paidAt: "2026-12-08T14:00:00.000Z",
    paidOn: "2026-12-08",
    reason: "titulo_pago",
    status: "pendente",
    resolution: null,
    resolutionInstallmentId: null,
    resolutionSettlementId: null,
    resolutionNote: null,
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "2026-12-08T14:00:00.000Z",
    createdBy: "sistema:webhook",
    ...overrides,
  };
}

export function makeStoppedNotice(overrides: Partial<StoppedNotice> = {}): StoppedNotice {
  return { chargeId: CH_PAGA, state: "parado", reason: "sem_resposta", amountCents: 25_000, payerName: "Padaria Sol Ltda", description: "Aluguel do espaço",
    firstNoticeAt: "2026-12-08T14:00:00.000Z", attempts: 120, nextCheckAt: null, ...overrides };
}

export function makeRefundNotice(overrides: Partial<RefundNotice> = {}): RefundNotice {
  return { id: "99999999-0000-4000-8000-000000000001", chargeId: CH_PAGA, reason: "falha", amountCents: 7_500, chargeAmountCents: 25_000, payerName: "Padaria Sol Ltda",
    description: "Aluguel do espaço", receivedAt: "2026-12-08T14:00:00.000Z", attempts: 1, overdue: false, ...overrides };
}

export interface FakeCharges {
  charges: ChargeListItem[];
  unapplied: UnappliedPayment[];
  stoppedNotices: StoppedNotice[];
  refundNotices: RefundNotice[];
  mandate: MandateView | null;
  dunning: { paused: boolean; status: string; messages: Array<Record<string, unknown>> };
  /** Parcelas abertas para o seletor do "Nova cobrança". */
  openTitles: Array<Record<string, unknown>>;
  /** O que `GET /api/finance/charges/availability` devolve (`false` = provedor sem credencial) ou `forbidden` (403). */
  availability: { boleto_pix: boolean; pix: boolean; cartao_link: boolean } | "forbidden";
  calls: Array<{ method: string; path: string; body?: unknown; query?: Record<string, unknown> }>;
  overrides: Map<string, (body: unknown) => unknown>;
  /** O que o "Atualizar situação" (POST .../refresh) devolve por cobrança. */
  refreshTo: Map<string, Partial<ChargeListItem>>;
}

export function newFake(partial: Partial<FakeCharges> = {}): FakeCharges {
  return {
    charges: (partial.charges ?? [CHARGE_ATIVA, CHARGE_PAGA, CHARGE_CRIANDO]).map((charge) => ({ ...charge })),
    unapplied: (partial.unapplied ?? []).map((item) => ({ ...item })),
    stoppedNotices: (partial.stoppedNotices ?? []).map((item) => ({ ...item })),
    refundNotices: (partial.refundNotices ?? []).map((item) => ({ ...item })),
    mandate: partial.mandate ?? null,
    dunning: partial.dunning ?? { paused: false, status: "aberta", messages: [] },
    openTitles: partial.openTitles ?? [
      { installmentId: PARC_A, documentId: "e1000000-0000-4000-8000-000000000001", direction: "receber", number: 1, installments: 3, partyId: PESSOA, partyName: "Padaria Sol Ltda",
        description: "Aluguel do espaço", dueDate: "2026-12-15", amountCents: 40_000, paidCents: 0, openCents: 40_000, status: "aberta", overdue: false, documentStatus: "ativo" },
    ],
    availability: partial.availability ?? { boleto_pix: true, pix: true, cartao_link: true },
    calls: [],
    overrides: partial.overrides ?? new Map(),
    refreshTo: new Map(),
  };
}

const page = <T,>(items: T[]) => ({ items, total: items.length, page: 1, pageSize: 200 });

/** Liga o `api` falso a um servidor de cobranças em memória. */
export function chargesRoutes(server: FakeCharges): ApiRoutes {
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
      if (path === "/api/finance/charges/availability") {
        if (server.availability === "forbidden") throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso.");
        return ok(server.availability);
      }
      if (path === "/api/finance/charges") {
        const wantedInstallment = query?.installmentId;
        return ok(page(server.charges.filter((item) => !wantedInstallment || item.installmentId === wantedInstallment).map((item) => ({ ...item }))));
      }
      const one = /^\/api\/finance\/charges\/([^/]+)$/u.exec(path);
      if (one) {
        const found = server.charges.find((item) => item.id === one[1]);
        if (!found) throw apiError(404, "CHARGE_NOT_FOUND", "Cobrança não encontrada nesta empresa.");
        return ok({ charge: { ...found } });
      }
      if (path === "/api/finance/payment-notices/stopped") {
        return ok({ items: server.stoppedNotices.map((item) => ({ ...item })), refunds: server.refundNotices.map((item) => ({ ...item })) });
      }
      if (path === "/api/finance/unapplied-payments") return ok(page(server.unapplied.filter((item) => !query?.status || item.status === query.status).map((item) => ({ ...item }))));
      if (/\/dunning$/u.test(path)) return ok({ installmentId: PARC_A, ...server.dunning });
      if (/\/pix-mandate$/u.test(path)) return ok({ mandate: server.mandate });
      if (path === "/api/finance/titles") return ok({ items: server.openTitles, total: server.openTitles.length, page: 1, pageSize: 20, totals: { amountCents: 0, paidCents: 0, openCents: 0, overdueCents: 0 }, partial: false });
      throw new Error(`GET inesperado ${path}`);
    },
    post: (path, arg) => {
      server.calls.push({ method: "POST", path, body: arg });
      const f = forced("POST", path, arg);
      if (f.hit) return f.value;
      let match = /^\/api\/finance\/installments\/([^/]+)\/charges$/u.exec(path);
      if (match) {
        const body = arg as { kind: ChargeView["kind"]; maxInstallments?: number };
        const created = makeCharge({ id: "c9000000-0000-4000-8000-000000000009", installmentId: match[1]!, kind: body.kind, maxInstallments: body.maxInstallments ?? null,
          linhaDigitavel: body.kind === "boleto_pix" ? LINHA : null, pixCopiaECola: body.kind === "cartao_link" ? null : PIX,
          checkoutUrl: body.kind === "cartao_link" ? "https://pagar.exemplo.test/checkout/abc" : null });
        server.charges.unshift(created);
        return ok({ charge: created });
      }
      match = /^\/api\/finance\/charges\/([^/]+)\/refresh$/u.exec(path);
      if (match) {
        const found = server.charges.find((item) => item.id === match![1]);
        if (!found) throw apiError(404, "CHARGE_NOT_FOUND", "Cobrança não encontrada nesta empresa.");
        const next = server.refreshTo.get(found.id);
        if (next) Object.assign(found, next);
        return ok({ charge: { ...found } });
      }
      match = /^\/api\/finance\/charges\/([^/]+)\/cancel$/u.exec(path);
      if (match) {
        const found = server.charges.find((item) => item.id === match![1])!;
        Object.assign(found, { status: "cancelada", cancelReason: (arg as { reason: string }).reason });
        return ok({ charge: found });
      }
      match = /^\/api\/finance\/charges\/([^/]+)\/reissue$/u.exec(path);
      if (match) return ok({ charge: makeCharge({ id: "c9000000-0000-4000-8000-00000000000a", dueDate: (arg as { dueDate: string }).dueDate, replacesChargeId: match[1]! }) });
      if (/\/dunning\/(pause|resume)$/u.test(path)) {
        server.dunning.paused = path.endsWith("/pause");
        return ok({ installmentId: PARC_A, ...server.dunning });
      }
      match = /^\/api\/finance\/unapplied-payments\/([^/]+)\/resolve$/u.exec(path);
      if (match) {
        const found = server.unapplied.find((item) => item.id === match![1])!;
        Object.assign(found, { status: "resolvido", resolution: (arg as { resolution: UnappliedPayment["resolution"] }).resolution });
        return ok({ unappliedPayment: found });
      }
      match = /^\/api\/finance\/payment-notices\/([^/]+)\/retry$/u.exec(path);
      if (match) {
        server.stoppedNotices = server.stoppedNotices.filter((item) => item.chargeId !== match![1]);
        return ok({ state: "pago", reason: null });
      }
      match = /^\/api\/finance\/refund-notices\/([^/]+)\/retry$/u.exec(path);
      if (match) {
        server.refundNotices = server.refundNotices.filter((item) => item.id !== match![1]);
        return ok({ state: "registrado", reason: null });
      }
      if (/\/pix-mandate$/u.test(path)) {
        server.mandate = makeMandate({ maxAmountCents: (arg as { maxAmountCents?: number }).maxAmountCents ?? null });
        return ok({ mandate: server.mandate });
      }
      if (/\/pix-mandates\/[^/]+\/cancel$/u.test(path)) {
        server.mandate = makeMandate({ status: "cancelada", cancelReason: (arg as { reason: string }).reason, authorizationPayload: null });
        return ok({ mandate: server.mandate });
      }
      throw new Error(`POST inesperado ${path}`);
    },
    patch: (path) => {
      throw new Error(`PATCH inesperado ${path}`);
    },
    delete: (path) => {
      throw new Error(`DELETE inesperado ${path}`);
    },
  };
}

export { apiError, ok };
