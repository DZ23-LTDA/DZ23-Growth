/**
 * F3-I6 — apoio dos testes de pagamento em lote e DDA: dados sintéticos (empresa A) e um "servidor" falso por
 * caminho, no mesmo padrão da I1/I2/I4. Os testes trocam `@/lib/api` por `vi.fn()` e ligam `batchesRoutes` nele.
 *
 * "Hoje" dos testes: 2026-12-09. Quem está logado é `ME`. Nenhum dado pessoal real: o CNPJ do fornecedor e a chave
 * Pix só existem aqui para o teste provar que a tela não os mostra inteiros.
 */
import { BANK_ACCOUNTS, CATEGORIES, CONTA_ITAU, makeItem, makePage } from "@/features/finance/test-utils";
import { apiError, ok, type ApiRoutes } from "@/test/parties";

import type { TitleListItem } from "@/features/finance/api";

import type { ApprovalRow, BatchItemStatus, DdaBoleto, DdaStatus, PaymentBatch, PaymentBatchDetail, PaymentBatchItem } from "./api";

export { CONTA_ITAU };
export const TODAY = "2026-12-09";
export const ME = "usuario-1";
export const OTHER = "usuario-2";
export const THIRD = "usuario-3";
export const HASH_1 = "a".repeat(64);
export const HASH_2 = "b".repeat(64);

export const B_RASCUNHO = "b2000000-0000-4000-8000-000000000001";
export const B_AGUARDANDO = "b2000000-0000-4000-8000-000000000002";
export const B_APROVADO = "b2000000-0000-4000-8000-000000000003";
export const B_ENVIADO = "b2000000-0000-4000-8000-000000000004";
export const B_RECUSADO = "b2000000-0000-4000-8000-000000000005";
export const B_NOVO = "b2000000-0000-4000-8000-0000000000aa";

export const PAG_ALUGUEL = "f2000000-0000-4000-8000-000000000001";
export const PAG_ENERGIA = "f2000000-0000-4000-8000-000000000002";
export const PAG_FRETE = "f2000000-0000-4000-8000-000000000003";
export const PAG_DDA = "f2000000-0000-4000-8000-000000000004";

export const DDA_1 = "d2000000-0000-4000-8000-000000000001";
export const DDA_2 = "d2000000-0000-4000-8000-000000000002";
export const DDA_3 = "d2000000-0000-4000-8000-000000000003";

/* ---------------------------------- boleto de teste (47 dígitos, DVs corretos) ---------------------------------- */

function mod10(digits: string): number {
  let sum = 0;
  let weight = 2;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    const product = Number(digits[index]) * weight;
    sum += Math.floor(product / 10) + (product % 10);
    weight = weight === 2 ? 1 : 2;
  }
  return (10 - (sum % 10)) % 10;
}

function mod11(digits: string): number {
  let sum = 0;
  let weight = 2;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    sum += Number(digits[index]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const dv = 11 - (sum % 11);
  return dv === 0 || dv === 10 || dv === 11 ? 1 : dv;
}

/** Linha digitável de cobrança válida com o valor e o vencimento embutidos (só dígitos). */
export function linhaDe(amountCents: number, due = "2030-01-15"): string {
  const [year, month, day] = due.split("-").map(Number) as [number, number, number];
  const factor = 1000 + Math.round((Date.UTC(year, month - 1, day) - Date.UTC(2025, 1, 22)) / 86_400_000);
  const free = "1234567890123456789012345";
  const first4 = "0019";
  const value = String(amountCents).padStart(10, "0");
  const general = mod11(`${first4}${String(factor).padStart(4, "0")}${value}${free}`);
  const f1 = `${first4}${free.slice(0, 5)}`;
  const f2 = free.slice(5, 15);
  const f3 = free.slice(15, 25);
  return `${f1}${mod10(f1)}${f2}${mod10(f2)}${f3}${mod10(f3)}${general}${String(factor).padStart(4, "0")}${value}`;
}

/* ---------------------------------- lotes ---------------------------------- */

export function makeBatch(overrides: Partial<PaymentBatch> = {}): PaymentBatch {
  return {
    id: B_AGUARDANDO,
    number: 12,
    bankAccountId: CONTA_ITAU,
    scheduledFor: "2026-12-12",
    status: "aguardando_aprovacao",
    description: "Fornecedores da semana",
    totalCents: 800_000,
    itemsCount: 2,
    itemsHash: HASH_1,
    revision: 1,
    requiredApprovals: 2,
    provider: null,
    itemsUpdatedBy: OTHER,
    attentionReason: null,
    idempotencyKey: "lote-chave-0001",
    submittedAt: "2026-12-08T13:00:00.000Z",
    submittedBy: OTHER,
    approvedAt: null,
    sentAt: null,
    sentBy: null,
    finishedAt: null,
    cancelledAt: null,
    cancelledBy: null,
    cancelReason: null,
    createdAt: "2026-12-08T12:00:00.000Z",
    updatedAt: "2026-12-08T13:00:00.000Z",
    createdBy: OTHER,
    updatedBy: OTHER,
    createdByName: null,
    itemsUpdatedByName: null,
    approvalsCount: 0,
    ...overrides,
  };
}

export function makeBatchItem(overrides: Partial<PaymentBatchItem> = {}): PaymentBatchItem {
  return {
    id: "c2000000-0000-4000-8000-000000000001",
    batchId: B_AGUARDANDO,
    line: 1,
    installmentId: PAG_ALUGUEL,
    amountCents: 300_000,
    method: "boleto",
    target: linhaDe(300_000),
    status: "pendente",
    active: true,
    provider: null,
    providerPaymentId: null,
    failureReason: null,
    attemptedAt: null,
    settlementId: null,
    cancelledAt: null,
    cancelledBy: null,
    cancelReason: null,
    createdAt: "2026-12-08T12:00:00.000Z",
    updatedAt: "2026-12-08T12:00:00.000Z",
    createdBy: OTHER,
    installmentNumber: 1,
    dueDate: "2026-12-12",
    documentId: "e2000000-0000-4000-8000-000000000001",
    description: "Aluguel do galpão",
    partyId: "d2000000-0000-4000-8000-0000000000f1",
    partyName: null,
    ...overrides,
  };
}

export const PIX_KEY = "fornecedor@exemplo.test";
export const PARTNER_OFF_TEXT = "Pronto, aguardando credencial: o DDA chega pelo parceiro de pagamentos.";

export function defaultItems(batchId: string, status: BatchItemStatus = "pendente"): PaymentBatchItem[] {
  return [
    makeBatchItem({ batchId, status }),
    makeBatchItem({
      id: "c2000000-0000-4000-8000-000000000002", batchId, line: 2, installmentId: PAG_ENERGIA, amountCents: 500_000, method: "pix_chave", target: PIX_KEY,
      description: "Energia elétrica de novembro", status,
    }),
  ];
}

export function makeApproval(overrides: Partial<ApprovalRow> = {}): ApprovalRow {
  return { batchId: B_AGUARDANDO, revision: 1, approverId: THIRD, approverName: null, decision: "aprovado", reason: null, itemsHash: HASH_1, decidedAt: "2026-12-08T15:00:00.000Z", ...overrides };
}

export function makeDetail(overrides: { batch?: Partial<PaymentBatch>; items?: PaymentBatchItem[]; approvals?: ApprovalRow[]; previousApprovals?: ApprovalRow[] } = {}): PaymentBatchDetail {
  const batch = makeBatch(overrides.batch);
  const approvals = overrides.approvals ?? [];
  return {
    batch,
    items: overrides.items ?? defaultItems(batch.id),
    approvals,
    approvalsCount: approvals.filter((row) => row.decision === "aprovado").length,
    previousApprovals: overrides.previousApprovals ?? [],
  };
}

export const DETAIL_RASCUNHO = makeDetail({ batch: { id: B_RASCUNHO, number: 11, status: "rascunho", itemsUpdatedBy: ME, createdBy: ME, requiredApprovals: 2, submittedAt: null, submittedBy: null, description: "Rascunho da semana" }, items: defaultItems(B_RASCUNHO) });
export const DETAIL_AGUARDANDO = makeDetail();
export const DETAIL_APROVADO = makeDetail({
  batch: { id: B_APROVADO, number: 10, status: "aprovado", approvedAt: "2026-12-08T16:00:00.000Z", description: "Folha de fornecedores" },
  items: defaultItems(B_APROVADO),
  approvals: [makeApproval({ batchId: B_APROVADO, approverId: THIRD }), makeApproval({ batchId: B_APROVADO, approverId: ME })],
});
export const DETAIL_ENVIADO = makeDetail({
  batch: { id: B_ENVIADO, number: 9, status: "concluido", sentAt: "2026-12-05T13:00:00.000Z", finishedAt: "2026-12-05T13:05:00.000Z", description: "Pago na sexta" },
  items: defaultItems(B_ENVIADO, "pago"),
  approvals: [makeApproval({ batchId: B_ENVIADO, approverId: THIRD }), makeApproval({ batchId: B_ENVIADO, approverId: ME })],
});
export const DETAIL_RECUSADO = makeDetail({ batch: { id: B_RECUSADO, number: 8, status: "recusado", description: "Lote recusado" }, items: defaultItems(B_RECUSADO) });

/* ---------------------------------- DDA ---------------------------------- */

export function makeDda(overrides: Partial<DdaBoleto> = {}): DdaBoleto {
  return {
    id: DDA_1,
    provider: "parceiro",
    providerBoletoId: "dda-1",
    beneficiaryName: "Distribuidora Aurora Ltda",
    beneficiaryDocument: "12345678000195",
    amountCents: 125_000,
    dueDate: "2026-12-18",
    linhaDigitavel: linhaDe(125_000, "2026-12-18"),
    linhaValida: true,
    warning: null,
    status: "novo",
    installmentId: null,
    partyId: null,
    ignoreReason: null,
    decidedAt: null,
    decidedBy: null,
    firstSeenAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:00:00.000Z",
    createdBy: "sistema:dda",
    updatedBy: null,
    canLaunch: true,
    suggestion: null,
    ...overrides,
  };
}

export const DDA_NOVO = makeDda();
export const DDA_COM_SUGESTAO = makeDda({
  id: DDA_2, providerBoletoId: "dda-2", beneficiaryName: "Transportes Rápido ME", beneficiaryDocument: "98765432000110", amountCents: 80_000, dueDate: "2026-12-20",
  linhaDigitavel: linhaDe(80_000, "2026-12-20"),
  suggestion: { installmentId: PAG_FRETE, documentId: "e2000000-0000-4000-8000-000000000003", description: "Frete de novembro", dueDate: "2026-12-19", amountCents: 80_000, partyId: "d2000000-0000-4000-8000-0000000000f3" },
});
export const DDA_INVALIDO = makeDda({
  id: DDA_3, providerBoletoId: "dda-3", beneficiaryName: "Gráfica Delta", beneficiaryDocument: "11222333000181", amountCents: 45_000, dueDate: "2026-12-22", linhaDigitavel: "00000000000000000000000000000000000000000000000",
  linhaValida: false, canLaunch: false, warning: "A linha digitável não confere (dígito verificador). Confira o boleto com o fornecedor antes de pagar: ele não será lançado.",
});

/* ---------------------------------- contas a pagar (para montar o lote) ---------------------------------- */

export function payable(overrides: Partial<TitleListItem> = {}): TitleListItem {
  return makeItem({
    installmentId: PAG_ALUGUEL, documentId: "e2000000-0000-4000-8000-000000000001", direction: "pagar", partyId: "d2000000-0000-4000-8000-0000000000f1", partyName: "Imobiliária Central",
    description: "Aluguel do galpão", dueDate: "2026-12-12", amountCents: 300_000, openCents: 300_000, categoryNames: ["Aluguel"], ...overrides,
  });
}

export const PAYABLES: TitleListItem[] = [
  payable(),
  payable({ installmentId: PAG_ENERGIA, documentId: "e2000000-0000-4000-8000-000000000002", partyName: "Companhia de Energia", description: "Energia elétrica de novembro", dueDate: "2026-12-14", amountCents: 500_000, openCents: 500_000 }),
  payable({ installmentId: PAG_FRETE, documentId: "e2000000-0000-4000-8000-000000000003", partyName: "Transportes Rápido ME", description: "Frete de novembro", dueDate: "2026-12-19", amountCents: 80_000, openCents: 80_000 }),
];

/* ---------------------------------- servidor falso ---------------------------------- */

export interface FakeBatches {
  details: Map<string, PaymentBatchDetail>;
  dda: DdaBoleto[];
  payables: TitleListItem[];
  policies: Array<{ minCents: number; maxCents: number | null; requiredApprovals: number }> | "forbidden";
  truncatedBatches: boolean;
  truncatedDda: boolean;
  /** Parceiro sem credencial: a lista do DDA responde 200 com `partner.configured=false`; sincronizar e enviar o lote respondem 503. */
  noPartner: boolean;
  calls: Array<{ method: string; path: string; body?: unknown; query?: Record<string, unknown> }>;
  overrides: Map<string, (body: unknown) => unknown>;
  hold: { promise: Promise<void> | null };
}

export function newFake(partial: Omit<Partial<FakeBatches>, "details"> & { details?: PaymentBatchDetail[] } = {}): FakeBatches {
  const details = partial.details ?? [DETAIL_RASCUNHO, DETAIL_AGUARDANDO, DETAIL_APROVADO, DETAIL_ENVIADO, DETAIL_RECUSADO];
  return {
    details: new Map(details.map((detail) => [detail.batch.id, structuredClone(detail)])),
    dda: structuredClone(partial.dda ?? [DDA_NOVO, DDA_COM_SUGESTAO, DDA_INVALIDO]),
    payables: structuredClone(partial.payables ?? PAYABLES),
    policies: partial.policies ?? [{ minCents: 0, maxCents: 500_000, requiredApprovals: 1 }, { minCents: 500_001, maxCents: null, requiredApprovals: 2 }],
    truncatedBatches: partial.truncatedBatches ?? false,
    truncatedDda: partial.truncatedDda ?? false,
    noPartner: partial.noPartner ?? false,
    calls: [],
    overrides: new Map(),
    hold: { promise: null },
  };
}

function refresh(batch: PaymentBatch, patch: Partial<PaymentBatch>): PaymentBatch {
  return { ...batch, ...patch, updatedAt: "2026-12-09T12:00:00.000Z" };
}

export function batchesRoutes(server: FakeBatches, me: string = ME): ApiRoutes {
  const forced = (method: string, path: string, body: unknown) => {
    const handler = server.overrides.get(`${method} ${path}`);
    return handler ? { hit: true, value: handler(body) } : { hit: false, value: undefined };
  };
  const detailOf = (path: string): PaymentBatchDetail => {
    const id = /payment-batches\/([^/]+)/u.exec(path)?.[1] ?? "";
    const detail = server.details.get(id);
    if (!detail) throw apiError(404, "PAYMENT_BATCH_NOT_FOUND", "Lote não encontrado nesta empresa.");
    return detail;
  };
  const save = (detail: PaymentBatchDetail) => { server.details.set(detail.batch.id, detail); return ok(structuredClone(detail)); };
  const partnerOff = () => apiError(503, "PAYMENT_PARTNER_NOT_CONFIGURED", PARTNER_OFF_TEXT);

  return {
    get: (path, arg) => {
      const query = (arg as { query?: Record<string, unknown> } | undefined)?.query;
      server.calls.push({ method: "GET", path, ...(query ? { query } : {}) });
      const f = forced("GET", path, undefined);
      if (f.hit) return f.value;
      if (path === "/api/finance/payment-batches") {
        const all = [...server.details.values()].map((detail) => ({ ...detail.batch, approvalsCount: detail.approvalsCount }));
        const items = query?.status ? all.filter((batch) => batch.status === query.status) : all;
        return ok({ items: structuredClone(items), total: items.length, page: 1, pageSize: 200, partial: false, truncated: server.truncatedBatches });
      }
      if (path === "/api/finance/payment-batches/approval-policies") {
        if (server.policies === "forbidden") throw apiError(403, "ACCESS_ACTION_DENIED", "Seu perfil não permite ver as alçadas.");
        return ok({ policies: server.policies, isDefault: false });
      }
      if (/^\/api\/finance\/payment-batches\/[^/]+$/u.test(path)) return ok(structuredClone(detailOf(path)));
      if (path === "/api/finance/dda") {
        const items = query?.status ? server.dda.filter((boleto) => boleto.status === query.status) : server.dda;
        const partner = server.noPartner ? { configured: false, message: PARTNER_OFF_TEXT } : { configured: true, message: null };
        return ok({ items: structuredClone(items), total: items.length, page: 1, pageSize: 200, partial: false, truncated: server.truncatedDda, partner });
      }
      if (path === "/api/finance/titles") {
        const status = query?.status as string | undefined;
        const q = String(query?.q ?? "").toLocaleLowerCase("pt-BR");
        const items = server.payables.filter((item) => item.direction === "pagar" && (!status || item.status === status) && (!q || `${item.description} ${item.partyName}`.toLocaleLowerCase("pt-BR").includes(q)));
        return ok(makePage(items));
      }
      if (path === "/api/finance/bank-accounts") return ok({ items: BANK_ACCOUNTS });
      if (path === "/api/finance/categories") return ok({ items: CATEGORIES });
      throw new Error(`GET inesperado ${path}`);
    },
    post: (path, arg) => {
      server.calls.push({ method: "POST", path, body: arg });
      const f = forced("POST", path, arg);
      if (f.hit) return f.value;
      const body = (arg ?? {}) as Record<string, unknown>;
      if (path === "/api/finance/payment-batches") {
        const input = body as { bankAccountId: string; scheduledFor: string; description?: string; items: Array<{ installmentId: string; method: "boleto" | "pix_chave"; target: string }> };
        const make = () => {
          const items = input.items.map((item, index) => {
            const source = server.payables.find((row) => row.installmentId === item.installmentId);
            return makeBatchItem({ id: `c2000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`, batchId: B_NOVO, line: index + 1, installmentId: item.installmentId, method: item.method, target: item.target,
              amountCents: source?.openCents ?? 0, description: source?.description ?? null });
          });
          const total = items.reduce((sum, item) => sum + item.amountCents, 0);
          const detail: PaymentBatchDetail = {
            batch: makeBatch({ id: B_NOVO, number: 13, status: "rascunho", bankAccountId: input.bankAccountId, scheduledFor: input.scheduledFor, description: input.description ?? null, totalCents: total,
              itemsCount: items.length, itemsHash: HASH_2, requiredApprovals: total > 500_000 ? 2 : 1, itemsUpdatedBy: me, createdBy: me, submittedAt: null, submittedBy: null, idempotencyKey: String(body.idempotencyKey) }),
            items, approvals: [], approvalsCount: 0, previousApprovals: [],
          };
          server.details.set(B_NOVO, detail);
          return ok({ ...structuredClone(detail), replayed: false });
        };
        return server.hold.promise ? server.hold.promise.then(make) : make();
      }
      if (path === "/api/finance/dda/sync") {
        if (server.noPartner) throw partnerOff();
        return ok({ fetched: 3, created: 1, existing: 2, skipped: 0, paid: 0 });
      }
      const ddaMatch = /^\/api\/finance\/dda\/([^/]+)\/(launch|link|ignore)$/u.exec(path);
      if (ddaMatch) {
        const boleto = server.dda.find((row) => row.id === ddaMatch[1]);
        if (!boleto) throw apiError(404, "DDA_BOLETO_NOT_FOUND", "Boleto do DDA não encontrado nesta empresa. Atualize a lista.");
        const next: DdaStatus = ddaMatch[2] === "launch" ? "lancado" : ddaMatch[2] === "link" ? "vinculado" : "ignorado";
        boleto.status = next;
        if (next === "ignorado") boleto.ignoreReason = String(body.reason ?? "");
        if (next === "vinculado") boleto.installmentId = String(body.installmentId ?? "");
        if (next === "lancado") boleto.installmentId = PAG_DDA;
        return ok({ boleto: structuredClone(boleto), replayed: false, ...(next === "lancado" ? { documentId: "e2000000-0000-4000-8000-000000000009", installmentId: PAG_DDA } : {}) });
      }
      const detail = detailOf(path);
      const { batch } = detail;
      const action = /\/([a-z]+)$/u.exec(path)?.[1];
      const cancelLine = /\/items\/(\d+)\/cancel-scheduled$/u.exec(path);
      if (cancelLine) {
        const line = Number(cancelLine[1]);
        const items = detail.items.map((item) => (item.line === line
          ? { ...item, status: "cancelado" as BatchItemStatus, active: false, cancelledAt: "2026-12-09T12:00:00.000Z", cancelledBy: me, cancelReason: String(body.reason) }
          : item));
        return save({ ...detail, items });
      }
      const resolveLine = /\/items\/(\d+)\/resolve$/u.exec(path);
      if (resolveLine) {
        const line = Number(resolveLine[1]);
        const items = detail.items.map((item) => (item.line === line ? { ...item, status: (body.outcome === "pago" ? "pago" : "falhou") as BatchItemStatus, failureReason: body.outcome === "pago" ? null : String(body.reason) } : item));
        return save({ ...detail, items });
      }
      if (action === "submit") return save({ ...detail, batch: refresh(batch, { status: "aguardando_aprovacao", submittedBy: me, submittedAt: "2026-12-09T12:00:00.000Z" }) });
      if (action === "approve") {
        if (body.itemsHash !== batch.itemsHash) throw apiError(409, "PAYMENT_APPROVAL_STALE", "O lote mudou depois que você o abriu. Recarregue, confira os itens e aprove de novo.");
        const approvals = [...detail.approvals, makeApproval({ batchId: batch.id, revision: batch.revision, approverId: me, itemsHash: batch.itemsHash, decidedAt: "2026-12-09T12:00:00.000Z" })];
        const done = approvals.length >= batch.requiredApprovals;
        return save({ ...detail, approvals, approvalsCount: approvals.length, batch: refresh(batch, done ? { status: "aprovado", approvedAt: "2026-12-09T12:00:00.000Z" } : {}) });
      }
      if (action === "reject") return save({ ...detail, approvals: [...detail.approvals, makeApproval({ batchId: batch.id, approverId: me, decision: "recusado", reason: String(body.reason) })], batch: refresh(batch, { status: "recusado" }) });
      if (action === "cancel") return save({ ...detail, batch: refresh(batch, { status: "cancelado", cancelledAt: "2026-12-09T12:00:00.000Z", cancelledBy: me, cancelReason: String(body.reason) }) });
      if (action === "send") {
        if (server.noPartner) throw apiError(503, "PAYMENT_PROVIDER_NOT_CONFIGURED", "Pronto, aguardando credencial: cadastre a chave da subconta no parceiro de pagamentos.");
        const run = () => {
          const items = detail.items.map((item) => ({ ...item, status: (item.method === "boleto" ? "agendado" : "pago") as BatchItemStatus }));
          const saved = save({ ...detail, items, batch: refresh(batch, { status: "enviado", sentAt: "2026-12-09T12:00:00.000Z", sentBy: me }) });
          return ok({ ...saved.data, summary: { sent: 2, scheduled: 1, paid: 1, failed: 0, uncertain: 0, attention: null } });
        };
        return server.hold.promise ? server.hold.promise.then(run) : run();
      }
      throw new Error(`POST inesperado ${path}`);
    },
    patch: (path, arg) => {
      server.calls.push({ method: "PATCH", path, body: arg });
      const f = forced("PATCH", path, arg);
      if (f.hit) return f.value;
      const detail = detailOf(path);
      const input = arg as { items: Array<{ installmentId: string; method: "boleto" | "pix_chave"; target: string }>; scheduledFor?: string };
      const items = input.items.map((item, index) => {
        const source = server.payables.find((row) => row.installmentId === item.installmentId);
        const previous = detail.items.find((row) => row.installmentId === item.installmentId);
        return makeBatchItem({ id: `c2000000-0000-4000-8000-0000000002${String(index).padStart(2, "0")}`, batchId: detail.batch.id, line: index + 1, installmentId: item.installmentId, method: item.method, target: item.target,
          amountCents: previous?.amountCents ?? source?.openCents ?? 0, description: previous?.description ?? source?.description ?? null });
      });
      const total = items.reduce((sum, item) => sum + item.amountCents, 0);
      const reopened = detail.batch.status === "aprovado" || detail.batch.status === "aguardando_aprovacao";
      return save({
        batch: refresh(detail.batch, { status: reopened ? "aguardando_aprovacao" : detail.batch.status, revision: detail.batch.revision + 1, itemsHash: HASH_2, totalCents: total, itemsCount: items.length,
          itemsUpdatedBy: me, approvedAt: null, ...(input.scheduledFor ? { scheduledFor: input.scheduledFor } : {}) }),
        items, approvals: [], approvalsCount: 0, previousApprovals: [...detail.previousApprovals, ...detail.approvals],
      });
    },
    delete: () => { throw new Error("DELETE inesperado"); },
  };
}

export { apiError, ok };
