/**
 * F3-I2 — cenário fixo dos testes das contas bancárias (dados sintéticos, empresa A).
 *
 * "Hoje" dos testes: 2026-12-09, 12:00 em Brasília (15:00Z). Saldo da conta principal: R$ 1.058,27.
 */
import type { AccountLedger, BalancesResult, BankAccount, BankConnection, TransferRow } from "./api";

export const NOW = new Date("2026-12-09T15:00:00.000Z");
export const TODAY = "2026-12-09";

export const ITAU_ID = "11111111-1111-4111-8111-111111111111";
export const CAIXA_ID = "22222222-2222-4222-8222-222222222222";
export const ASAAS_ID = "33333333-3333-4333-8333-333333333333";

export function account(overrides: Partial<BankAccount> = {}): BankAccount {
  return {
    id: ITAU_ID,
    name: "Itaú Empresa",
    kind: "corrente",
    bankCode: "341",
    branch: "1234",
    accountNumber: "56789-0",
    openingBalanceCents: 100_000,
    openingDate: "2026-01-01",
    isDefault: true,
    active: true,
    ...overrides,
  };
}

export const ACCOUNTS: BankAccount[] = [
  account(),
  account({ id: CAIXA_ID, name: "Caixa da loja", kind: "caixa", bankCode: null, branch: null, accountNumber: null, openingBalanceCents: 0, isDefault: false }),
  account({ id: ASAAS_ID, name: "Cobranças Asaas", kind: "pagamento", bankCode: null, branch: null, accountNumber: null, openingBalanceCents: 0, isDefault: false }),
];

/** R$ 1.058,27 + R$ 123,45 + R$ 500,00 = R$ 1.681,72. */
export const BALANCES: BalancesResult = {
  accounts: [
    { bankAccountId: ITAU_ID, name: "Itaú Empresa", kind: "corrente", balanceCents: 105_827, asOf: TODAY, lastEntryAt: "2026-12-08" },
    { bankAccountId: CAIXA_ID, name: "Caixa da loja", kind: "caixa", balanceCents: 12_345, asOf: TODAY, lastEntryAt: null },
    { bankAccountId: ASAAS_ID, name: "Cobranças Asaas", kind: "pagamento", balanceCents: 50_000, asOf: TODAY, lastEntryAt: "2026-12-07" },
  ],
  totalCents: 168_172,
  partial: false,
};

export function connection(overrides: Partial<BankConnection> = {}): BankConnection {
  return {
    id: "c0000000-0000-4000-8000-000000000001",
    provider: "simulador",
    status: "ativa",
    institutionName: "Itaú",
    providerAccounts: [{ providerAccountId: "p1", bankCode: "341", bankName: "Itaú", branch: "1234", number: "56789-0", kind: "corrente" }],
    accounts: [{ providerAccountId: "p1", bankAccountId: ITAU_ID }],
    consentGrantedAt: "2026-11-01T12:00:00.000Z",
    consentGrantedBy: "u1",
    consentExpiresAt: "2027-11-01T12:00:00.000Z",
    consentRevokedAt: null,
    lastSyncAt: "2026-12-09T13:00:00.000Z",
    lastSuccessAt: "2026-12-09T13:00:00.000Z",
    lastErrorCode: null,
    syncRequested: false,
    nextAction: null,
    createdAt: "2026-11-01T12:00:00.000Z",
    ...overrides,
  };
}

export const CONNECTION_OK = connection();
export const CONNECTION_EXPIRED = connection({
  id: "c0000000-0000-4000-8000-000000000002",
  status: "expirada",
  lastSuccessAt: "2026-12-02T12:00:00.000Z",
  nextAction: "A autorização do banco venceu: Reconecte o banco para voltar a receber o extrato.",
});

/* ---------------------------------- transferências e razão da conta (FIX-TELAS3) ---------------------------------- */

export function transferRow(overrides: Partial<TransferRow> = {}): TransferRow {
  return {
    id: "d0000000-0000-4000-8000-000000000001",
    fromAccountId: ITAU_ID,
    toAccountId: CAIXA_ID,
    amountCents: 30_000,
    on: "2026-12-05",
    description: "Reforço do caixa",
    status: "ativa",
    createdAt: "2026-12-05T13:00:00.000Z",
    createdBy: "usuario-1",
    byName: "Carla Souza",
    reversal: null,
    ...overrides,
  };
}

export const TRANSFER_ATIVA = transferRow();
export const TRANSFER_DESFEITA = transferRow({
  id: "d0000000-0000-4000-8000-000000000002",
  amountCents: 99_900,
  description: "Transferência já desfeita",
  status: "desfeita",
  reversal: { id: "d0000000-0000-4000-8000-000000000003", on: "2026-12-06", reason: "Valor errado", at: "2026-12-06T10:00:00.000Z", by: "usuario-1", byName: "Carla Souza" },
});

export function ledger(overrides: Partial<AccountLedger> = {}): AccountLedger {
  return {
    account: { id: ITAU_ID, name: "Itaú Empresa" },
    from: "2026-12-01",
    to: "2026-12-09",
    openingBalanceCents: 100_000,
    accountOpening: { date: "2026-01-01", cents: 100_000 },
    items: [
      { entryId: "e1", on: "2026-12-03", amountCents: 20_000, kind: "baixa", description: "Mensalidade de dezembro", documentId: "doc1", installmentId: "i1", settlementId: "s1", transferId: null, createdAt: "2026-12-03T12:00:00.000Z", runningBalanceCents: 120_000 },
      { entryId: "e2", on: "2026-12-05", amountCents: -15_000, kind: "baixa", description: "Aluguel do galpão", documentId: "doc2", installmentId: "i2", settlementId: "s2", transferId: null, createdAt: "2026-12-05T12:00:00.000Z", runningBalanceCents: 105_000 },
      { entryId: "e3", on: "2026-12-05", amountCents: -30_000, kind: "transferencia", description: "Reforço do caixa", documentId: null, installmentId: null, settlementId: null, transferId: TRANSFER_ATIVA.id, createdAt: "2026-12-05T13:00:00.000Z", runningBalanceCents: 75_000 },
    ],
    total: 3,
    page: 1,
    pageSize: 50,
    periodCents: -25_000,
    closingBalanceCents: 75_000,
    partial: false,
    ...overrides,
  };
}
