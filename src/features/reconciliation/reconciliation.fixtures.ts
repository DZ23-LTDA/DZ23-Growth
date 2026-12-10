import type {
  BankAccountOption,
  PdfBatch,
  PdfLine,
  ReconciliationLine,
  ReconciliationPage,
  ReconciliationSummaryData,
  Suggestion,
  TrailEntry,
} from "./api";

/**
 * Dados de teste da conciliação (sintéticos; nada de banco, pessoa ou empresa reais). Só os testes importam este arquivo.
 */
export const ACCOUNT_A = "11111111-1111-4111-8111-111111111111";
export const ACCOUNT_B = "22222222-2222-4222-8222-222222222222";

export const ACCOUNTS: BankAccountOption[] = [
  { id: ACCOUNT_A, name: "Conta principal", kind: "conta_corrente", bankCode: "341", active: true },
  { id: ACCOUNT_B, name: "Conta poupança", kind: "poupanca", bankCode: "341", active: true },
];

export function makeLine(overrides: Partial<ReconciliationLine> = {}): ReconciliationLine {
  return {
    id: "aaaaaaaa-0000-4000-8000-000000000001",
    bankAccountId: ACCOUNT_A,
    postedOn: "2026-12-05",
    amountCents: 35_000,
    description: "PIX RECEBIDO MARIA SILVA",
    counterpartyName: "Maria Silva",
    counterpartyDocument: null,
    status: "pendente",
    duplicateOf: null,
    twinId: null,
    source: "arquivo",
    suggestions: [],
    trail: [],
    ...overrides,
  };
}

export function existingSuggestion(overrides: Partial<Suggestion> = {}): Suggestion {
  return {
    kind: "baixa_existente",
    confidence: 98,
    settlementIds: ["bbbbbbbb-0000-4000-8000-000000000001"],
    reasons: [
      "Dinheiro já baixado em 05/12/2026 (cobrança paga): Mensalidade dezembro.",
      "Mesmo valor e mesma conta: ligue a linha a essa baixa (nada é baixado de novo).",
    ],
    ...overrides,
  };
}

export const INSTALLMENT_ID = "cccccccc-0000-4000-8000-000000000001";

export function newPaymentSuggestion(overrides: Partial<Suggestion> = {}): Suggestion {
  return {
    kind: "baixa_nova",
    confidence: 80,
    installments: [{ installmentId: INSTALLMENT_ID, principalCents: 35_000, fineCents: 800, interestCents: 27, discountCents: 0 }],
    reasons: ["Valor devido na data (com multa, juros ou desconto).", "Vencimento em 03/12/2026."],
    ...overrides,
  };
}

export function makeTrail(overrides: Partial<TrailEntry> = {}): TrailEntry {
  return {
    id: "dddddddd-0000-4000-8000-000000000001",
    groupId: "dddddddd-0000-4000-8000-000000000001",
    kind: "baixa_nova",
    auto: false,
    ruleId: null,
    confidence: 80,
    note: null,
    by: "11111111-aaaa-4bbb-8ccc-000000000001",
    at: "2026-12-06T15:30:00.000Z",
    items: [{ line: 1, settlementId: "eeeeeeee-0000-4000-8000-000000000001", transferId: null, documentId: null }],
    undone: null,
    ...overrides,
  };
}

export function page(items: ReconciliationLine[]): ReconciliationPage {
  return { items, total: items.length, page: 1, pageSize: 50 };
}

export function makeSummary(overrides: Partial<ReconciliationSummaryData> = {}): ReconciliationSummaryData {
  return {
    bankAccountId: ACCOUNT_A,
    pendingCount: 2,
    pendingInCents: 35_000,
    pendingOutCents: 1_000,
    statementBalanceCents: 105_827,
    statementBalanceOn: "2026-12-05",
    ledgerBalanceCents: 71_827,
    ledgerBalanceOn: "2026-12-05",
    differenceCents: 34_000,
    ...overrides,
  };
}

export function makePdfLine(overrides: Partial<PdfLine> = {}): PdfLine {
  return {
    id: "ffffffff-0000-4000-8000-000000000001",
    lineNo: 1,
    postedOn: "2026-12-01",
    amountCents: -5_000,
    description: "COMPRA CARTAO MERCADO",
    document: null,
    balanceAfterCents: 95_000,
    reasons: [],
    decision: "pendente",
    edited: false,
    ...overrides,
  };
}

/** Rascunho do PDF: saldo 1.000,00 → 1.150,00 (variação de +150,00). Linhas somam +150,00 quando todas são importadas. */
export function makeBatch(overrides: Partial<PdfBatch> = {}): PdfBatch {
  const lines = overrides.lines ?? [
    makePdfLine({ id: "ffffffff-0000-4000-8000-000000000001", lineNo: 1, amountCents: 20_000, description: "PIX RECEBIDO JOAO", balanceAfterCents: 120_000 }),
    makePdfLine({ id: "ffffffff-0000-4000-8000-000000000002", lineNo: 2, amountCents: -5_000, description: "TARIFA MANUTENCAO", balanceAfterCents: 115_000 }),
    makePdfLine({
      id: "ffffffff-0000-4000-8000-000000000003", lineNo: 3, postedOn: "2026-12-03", amountCents: 3_000, description: "TRANSFERENCIA 8841",
      balanceAfterCents: null, reasons: ["sinal_incerto"],
    }),
  ];
  return {
    batchId: "99999999-0000-4000-8000-000000000001",
    bankAccountId: ACCOUNT_A,
    status: "extraido",
    layout: "valor-cd",
    fileLabel: "extrato-pdf (3 páginas)",
    pageCount: 3,
    periodFrom: "2026-12-01",
    periodTo: "2026-12-31",
    openingBalanceCents: 100_000,
    closingBalanceCents: 115_000,
    linesSumCents: 18_000,
    expectedChangeCents: 15_000,
    differenceCents: -3_000,
    differenceAccepted: false,
    totalLines: lines.length,
    flaggedLines: lines.filter((line) => line.reasons.length > 0).length,
    importId: null,
    importedLines: null,
    excludedLines: null,
    createdAt: "2026-12-07T13:00:00.000Z",
    createdBy: "11111111-aaaa-4bbb-8ccc-000000000001",
    reviewedAt: null,
    reviewedBy: null,
    concludedAt: null,
    expiresAt: "2027-01-06T13:00:00.000Z",
    lines,
    ...overrides,
  };
}
