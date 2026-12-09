import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";

import {
  bankingErrorInfo,
  completeBankConnection,
  createBankAccount,
  createTransfer,
  getBalances,
  linkConnectionAccounts,
  listAccountMovements,
  listBankAccounts,
  listBankConnections,
  revokeBankConnection,
  startBankConnection,
  syncBankConnection,
  updateBankAccount,
} from "./api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocked = apiMock(api);

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
});

describe("api de contas bancárias (F3-I2, consome B4/B5/B6/D3)", () => {
  it("lista contas (inclui desativadas) e devolve lista vazia se o servidor não mandar itens", async () => {
    routeApi(mocked, { get: () => ok({}) });
    expect(await listBankAccounts()).toEqual([]);
    expect(mocked.get).toHaveBeenCalledWith("/api/finance/bank-accounts", expect.anything());
  });

  it("cria conta com a chave de idempotência e só os campos conhecidos", async () => {
    routeApi(mocked, { post: () => ok({ bankAccount: { id: "a1" } }) });
    const created = await createBankAccount({ name: "Itaú", kind: "corrente", bankCode: "341", branch: "1234", accountNumber: "5678-9", openingBalanceCents: 10_000, openingDate: "2026-12-01", isDefault: true }, "conta_chave_1");
    expect(created).toEqual({ id: "a1" });
    expect(mocked.post).toHaveBeenCalledWith(
      "/api/finance/bank-accounts",
      { idempotencyKey: "conta_chave_1", name: "Itaú", kind: "corrente", bankCode: "341", branch: "1234", accountNumber: "5678-9", openingBalanceCents: 10_000, openingDate: "2026-12-01", isDefault: true },
      expect.objectContaining({ skipGlobalErrorHandler: true }),
    );
  });

  it("altera só o que mudou", async () => {
    routeApi(mocked, { patch: () => ok({ bankAccount: { id: "a1", name: "Novo" } }) });
    await updateBankAccount("a1", { name: "Novo" });
    expect(mocked.patch).toHaveBeenCalledWith("/api/finance/bank-accounts/a1", { name: "Novo" }, expect.objectContaining({ skipGlobalErrorHandler: true }));
  });

  it("saldos: sem data usa o 'hoje' do servidor; com data manda a data", async () => {
    routeApi(mocked, { get: () => ok({ accounts: [], totalCents: 0, partial: false }) });
    await getBalances();
    expect(mocked.get).toHaveBeenLastCalledWith("/api/finance/balances", expect.objectContaining({ query: {} }));
    await getBalances("2026-12-01");
    expect(mocked.get).toHaveBeenLastCalledWith("/api/finance/balances", expect.objectContaining({ query: { date: "2026-12-01" } }));
  });

  it("saldos: completa campos que faltam sem inventar valor", async () => {
    routeApi(mocked, { get: () => ok({ accounts: [{ bankAccountId: "a1", name: "Itaú", kind: "corrente", balanceCents: 105_827, asOf: "2026-12-09", lastEntryAt: null }] }) });
    const result = await getBalances();
    expect(result.totalCents).toBe(105_827);
    expect(result.partial).toBe(false);
    expect(result.accounts[0]).toMatchObject({ bankAccountId: "a1", balanceCents: 105_827 });
  });

  it("transferência manda os dois lados, o valor em centavos, a data e a chave", async () => {
    routeApi(mocked, { post: () => ok({ transfer: { id: "t1" }, entries: [] }) });
    await createTransfer({ fromAccountId: "a1", toAccountId: "a2", amountCents: 35_000, transferDate: "2026-12-09", description: "Reforço do caixa" }, "transf_chave_1");
    expect(mocked.post).toHaveBeenCalledWith(
      "/api/finance/transfers",
      { fromAccountId: "a1", toAccountId: "a2", amountCents: 35_000, transferDate: "2026-12-09", description: "Reforço do caixa", idempotencyKey: "transf_chave_1" },
      expect.objectContaining({ skipGlobalErrorHandler: true }),
    );
  });

  it("conexões: lista, começa, conclui, liga contas, atualiza e desliga", async () => {
    routeApi(mocked, {
      get: () => ok({ items: [{ id: "c1" }] }),
      post: (path) => {
        if (path.endsWith("/callback")) return ok({ connectionId: "c1", accounts: [], redirectTo: "/dashboard/bancos?conexao=c1" });
        if (path.endsWith("/accounts")) return ok({ id: "c1" });
        if (path.endsWith("/sync")) return ok({ inserted: 3, duplicates: 0, probableDuplicates: 0 });
        return ok({ connectionId: "c1", url: "https://banco.example/auth", expiresAt: "2026-12-09T15:10:00.000Z" });
      },
      delete: () => ok({ revoked: true }),
    });
    expect(await listBankConnections()).toEqual([{ id: "c1" }]);
    expect(await startBankConnection({ holder: { cpf: "123.456.789-09" } })).toMatchObject({ url: "https://banco.example/auth" });
    expect(mocked.post).toHaveBeenLastCalledWith("/api/finance/bank-connections", { holder: { cpf: "123.456.789-09" } }, expect.objectContaining({ skipGlobalErrorHandler: true }));
    expect(await completeBankConnection({ state: "abcdefgh", code: "xyz" })).toMatchObject({ redirectTo: "/dashboard/bancos?conexao=c1" });
    expect(mocked.post).toHaveBeenLastCalledWith("/api/finance/bank-connections/callback", { state: "abcdefgh", code: "xyz" }, expect.anything());
    await linkConnectionAccounts("c1", [{ providerAccountId: "p1", bankAccountId: "nova" }]);
    expect(mocked.post).toHaveBeenLastCalledWith("/api/finance/bank-connections/c1/accounts", { links: [{ providerAccountId: "p1", bankAccountId: "nova" }] }, expect.anything());
    expect(await syncBankConnection("c1")).toEqual({ inserted: 3, duplicates: 0, probableDuplicates: 0 });
    await revokeBankConnection("c1");
    expect(mocked.delete).toHaveBeenCalledWith("/api/finance/bank-connections/c1", expect.objectContaining({ skipGlobalErrorHandler: true }));
  });

  it("movimentos da conta: títulos pagos nela, com a origem", async () => {
    routeApi(mocked, { get: () => ok({ items: [{ installmentId: "i1", origin: "cobranca" }], total: 1 }) });
    const list = await listAccountMovements("a1");
    expect(list).toHaveLength(1);
    expect(mocked.get).toHaveBeenCalledWith("/api/finance/titles", expect.objectContaining({ query: expect.objectContaining({ bankAccountId: "a1", status: "paga" }) }));
  });
});

describe("mensagens de erro (F3-I2)", () => {
  it("provedor do Open Finance sem credencial vira 'Pronto, aguardando credencial'", () => {
    const info = bankingErrorInfo(apiError(503, "BANKING_NOT_CONFIGURED", "texto do servidor"));
    expect(info.waitingCredential).toBe(true);
    expect(info.message).toMatch(/aguardando credencial/u);
  });

  it("abertura depois do primeiro lançamento mostra a data do primeiro lançamento", () => {
    const info = bankingErrorInfo(apiError(409, "BANK_ACCOUNT_OPENING_AFTER_ENTRIES", "x", { firstEntryDate: "2026-11-20" }));
    expect(info.serverCode).toBe("BANK_ACCOUNT_OPENING_AFTER_ENTRIES");
    expect(info.message).toContain("20/11/2026");
    expect(info.field).toBe("openingDate");
  });

  it("conta com saldo não desativa e diz quanto sobra", () => {
    const info = bankingErrorInfo(apiError(409, "BANK_ACCOUNT_HAS_BALANCE", "x", { balanceCents: 105_827 }));
    expect(info.message).toMatch(/R\$\s1\.058,27/u);
    expect(info.message).toMatch(/Transfira/u);
  });

  it("consentimento vencido manda reconectar", () => {
    const info = bankingErrorInfo(apiError(409, "BANKING_CONSENT_EXPIRED", "x"));
    expect(info.consentExpired).toBe(true);
  });

  it("erro sem código usa a mensagem do servidor; rede caída fala de internet", () => {
    expect(bankingErrorInfo(apiError(422, "OUTRO", "Mensagem do servidor.")).message).toBe("Mensagem do servidor.");
    expect(bankingErrorInfo(new Error("falhou")).message).toBe("Não foi possível concluir. Tente de novo.");
  });
});
