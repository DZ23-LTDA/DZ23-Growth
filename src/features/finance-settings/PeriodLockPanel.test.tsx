import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CompanyZoneContext } from "@/contexts/company-zone";
import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { PeriodLockPanel } from "./PeriodLockPanel";
import { apiError, newFake, renderSettings, settingsRoutes, wireApi, type FakeSettingsServer } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { current: null as unknown }, toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

let server: FakeSettingsServer;
beforeEach(() => {
  server = newFake();
  wireApi(api, settingsRoutes(server));
  mocks.access.current = fakeAccess();
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
});
const posts = (path: string) => server.calls.filter((call) => call.method === "POST" && call.path === path);

describe("Fechar o mês (R27 DIN-1)", () => {
  it("fecha com a prévia que a pessoa viu e mostra a situação nova", async () => {
    renderSettings(<PeriodLockPanel />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Fechar um mês" }));
    const panel = await screen.findByRole("dialog", { name: "Fechar um mês" });
    const facts = await within(panel).findByLabelText("O que há no período");
    expect(facts).toHaveTextContent(/1\.000,01/u);
    expect(within(panel).getByText(/sem conciliar\. Se fechar agora/u)).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Fechar o mês" }));
    expect(await screen.findByRole("heading", { name: "Financeiro fechado até 30/11/2026" })).toBeInTheDocument();
    expect(posts("/api/finance/period-lock/close")[0]!.body).toMatchObject({ closedThrough: "2026-11-30", previewHash: "a".repeat(64), idempotencyKey: expect.any(String) });
  });

  it("reabrir exige motivo e envia até onde continua fechado", async () => {
    server.period.closedThrough = "2026-11-30";
    renderSettings(<PeriodLockPanel />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Reabrir um mês" }));
    const panel = await screen.findByRole("dialog", { name: "Reabrir um mês" });
    await within(panel).findByLabelText("O que há no período");
    // R-DIN-05: a classificação trocada com o mês fechado não muda sozinha ao reabrir; a tela diz isso e como mudar.
    expect(within(panel).getByText(/categoria ou o modelo de DRE que você trocou com o mês fechado não muda nele sozinho/u)).toHaveTextContent(/escolha outro, salve e volte ao que você quer/u);
    await user.click(within(panel).getByRole("button", { name: "Reabrir" }));
    expect(await within(panel).findByText("Escreva por que o mês precisa ser reaberto.")).toBeInTheDocument();
    expect(posts("/api/finance/period-lock/reopen")).toHaveLength(0);
    await user.type(within(panel).getByLabelText("Motivo (fica no histórico)"), "Faltou uma nota");
    await user.click(within(panel).getByRole("button", { name: "Reabrir" }));
    await waitFor(() => expect(posts("/api/finance/period-lock/reopen")[0]?.body).toMatchObject({ closedThrough: "2026-10-31", reason: "Faltou uma nota" }));
    expect(await screen.findByText("Faltou uma nota")).toBeInTheDocument();
  });

  it("reabrir todos os meses: nada continua fechado (é o que libera a troca de fuso)", async () => {
    server.period.closedThrough = "2026-11-30";
    renderSettings(<PeriodLockPanel />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Reabrir um mês" }));
    const panel = await screen.findByRole("dialog", { name: "Reabrir um mês" });
    await user.selectOptions(within(panel).getByLabelText("Reabrir a partir de"), "Todos os meses");
    await within(panel).findByLabelText("O que há no período");
    expect(posts("/api/finance/period-lock/preview").at(-1)!.body).toEqual({ action: "reabrir", closedThrough: null });
    await user.type(within(panel).getByLabelText("Motivo (fica no histórico)"), "Trocar o fuso");
    await user.click(within(panel).getByRole("button", { name: "Reabrir" }));
    expect(await screen.findByRole("heading", { name: "Nenhum mês fechado" })).toBeInTheDocument();
    expect(posts("/api/finance/period-lock/reopen")[0]!.body).toMatchObject({ closedThrough: null, reason: "Trocar o fuso" });
    expect(mocks.toast.success).toHaveBeenCalledWith("Todos os meses reabertos.");
  });

  it("se algo mudou no meio, mostra o aviso do servidor e busca a prévia de novo", async () => {
    server.overrides.set("POST /api/finance/period-lock/close", () => { throw apiError(409, "FINANCE_PERIOD_CHANGED", "Confira a prévia de novo."); });
    renderSettings(<PeriodLockPanel />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Fechar um mês" }));
    const panel = await screen.findByRole("dialog");
    await within(panel).findByLabelText("O que há no período");
    await user.click(within(panel).getByRole("button", { name: "Fechar o mês" }));
    expect(await within(panel).findByText("Confira a prévia de novo.")).toBeInTheDocument();
    await waitFor(() => expect(posts("/api/finance/period-lock/preview").length).toBeGreaterThan(1));
    await within(panel).findByLabelText("O que há no período");
  });

  it("pendência mostra valor, data do fato e quando entrou; conferir pede uma observação", async () => {
    server.period.lateFacts = [{ id: "f1", kind: "fato_atrasado", subjectKind: "baixa", description: "Mensalidade", factDate: "2026-11-28", postedOn: "2026-12-02", amountCents: 10_003, ownerId: "usuario-2" }];
    renderSettings(<PeriodLockPanel />);
    expect(await screen.findByText("Pagamento: Mensalidade")).toBeInTheDocument();
    expect(screen.getByText("Data do fato: 28/11/2026. Lançado em 02/12/2026.")).toBeInTheDocument();
    expect(await screen.findByText("Responsável: Ana Gestora")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Marcar como conferida: Pagamento/u }));
    const panel = await screen.findByRole("dialog");
    await user.type(within(panel).getByLabelText("O que você conferiu"), "Conferi no banco");
    await user.click(within(panel).getByRole("button", { name: "Marcar como conferida" }));
    expect(await screen.findByText("Nada pendente")).toBeInTheDocument();
    expect(posts("/api/finance/late-facts/f1/resolve")[0]!.body).toEqual({ note: "Conferi no banco" });
  });

  it("devolução cancelada que não voltou sozinha: a pendência diz o que houve com o valor", async () => {
    server.period.lateFacts = [
      { id: "f2", kind: "credito_usado", subjectKind: "baixa", description: "Crédito de devolução", factDate: "2026-12-08", postedOn: null, amountCents: 7_001, ownerId: "sistema:contrato-fiscal" },
      { id: "f3", kind: "estorno_pendente", subjectKind: "titulo", description: "Venda 12", factDate: "2026-12-08", postedOn: null, amountCents: 20_000, ownerId: "usuario-2" },
    ];
    renderSettings(<PeriodLockPanel />);
    expect(await screen.findByText(/já tinha usado este crédito/u)).toBeInTheDocument();
    expect(screen.getByText(/está em outra operação/u)).toBeInTheDocument();
    expect(screen.queryByText(/Escolha no extrato/u)).toBeNull();
    expect(screen.getByText("Responsável: Sistema")).toBeInTheDocument();
  });

  it("linha do extrato sem lançamento: diz o que fazer, em palavras simples; e que desfazer encerra a pendência", async () => {
    server.period.lateFacts = [{ id: "f4", kind: "fato_atrasado", subjectKind: "linha_extrato", description: "PIX recebido", factDate: "2026-11-28", postedOn: null, amountCents: 500, ownerId: "sistema:extrato" }];
    renderSettings(<PeriodLockPanel />);
    expect(await screen.findByText(/Ainda não lançado\. Escolha no extrato a que se refere este valor\./u)).toBeInTheDocument();
    expect(screen.getByText(/Se você desfizer o lançamento, a pendência dele se encerra sozinha/u)).toBeInTheDocument();
  });

  it("antes de reabrir, avisa que números já entregues ao contador podem mudar", async () => {
    server.period.closedThrough = "2026-11-30";
    renderSettings(<PeriodLockPanel />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Reabrir um mês" }));
    const panel = await screen.findByRole("dialog", { name: "Reabrir um mês" });
    await within(panel).findByLabelText("O que há no período");
    expect(within(panel).getByText(/já entregou os números.*ao contador, avise/u)).toBeInTheDocument();
  });

  it("antes de fechar, mostra quantas pendências continuam abertas", async () => {
    server.period.openLateFacts = 2;
    renderSettings(<PeriodLockPanel />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Fechar um mês" }));
    const panel = await screen.findByRole("dialog");
    expect(await within(panel).findByLabelText("O que há no período")).toHaveTextContent(/Pendências em aberto2/u);
    expect(within(panel).getByText(/Há pendências para conferir/u)).toBeInTheDocument();
  });

  it("depois de fechar, tudo o que mostra número do financeiro é lido de novo; outra empresa e outro assunto não", async () => {
    const { client } = renderSettings(<PeriodLockPanel />);
    const stale = [["finance", "empresa-a", "titles"], ["finance-reports", "empresa-a", "dre", {}], ["reports", "empresa-a", "result", "kpis"], ["home-finance", "empresa-a", "balances"],
      ["banking", "empresa-a", "balances"], ["dashboard", "empresa-a", "list"], ["finance-settings", "empresa-a", "period-lock", "late-facts", 9, 9]];
    const fresh = [["finance", "empresa-b", "titles"], ["products", "empresa-a"]];
    for (const key of [...stale, ...fresh]) client.setQueryData(key, { items: [] });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Fechar um mês" }));
    const panel = await screen.findByRole("dialog");
    await within(panel).findByLabelText("O que há no período");
    await user.click(within(panel).getByRole("button", { name: "Fechar o mês" }));
    await screen.findByRole("heading", { name: "Financeiro fechado até 30/11/2026" });
    expect(stale.filter((key) => !client.getQueryState(key)?.isInvalidated)).toEqual([]);
    expect(fresh.filter((key) => client.getQueryState(key)?.isInvalidated)).toEqual([]);
  });

  describe("notas de devolução canceladas", () => {
    const items = [{ fiscalDocumentId: "n1", number: "77", series: "1", documentCents: 20_000, cancelledOn: "2026-12-08", totals: { reversedCents: 12_999, cancelledCreditCents: 0, usedCreditCents: 7_001, blockedCents: 0 } }];
    const pending = { items, totals: items[0]!.totals, more: false, previewHash: "c".repeat(64) };

    it("sem nota a acertar, nada aparece; quem não aprova nem pergunta", async () => {
      const { unmount } = renderSettings(<PeriodLockPanel />);
      await screen.findByText("Nada pendente");
      await waitFor(() => expect(server.calls.some((call) => call.path === "/api/finance/cancelled-returns")).toBe(true));
      expect(screen.queryByText(/devolução cancelada/iu)).toBeNull();
      unmount();
      server.calls.length = 0;
      server.period.cancelledReturns = pending;
      mocks.access.current = fakeAccess({ denyActions: [["finance_setup", "approve"]] });
      renderSettings(<PeriodLockPanel />);
      await screen.findByText("Nada pendente");
      expect(server.calls.some((call) => call.path === "/api/finance/cancelled-returns")).toBe(false);
    });

    it("mostra a prévia por nota, confirma aquela prévia e some depois; sem violação de axe", async () => {
      server.period.cancelledReturns = pending;
      const { container } = renderSettings(<PeriodLockPanel />);
      const user = userEvent.setup();
      expect(await screen.findByRole("heading", { name: "Notas de devolução canceladas (1)" })).toBeInTheDocument();
      await screen.findByText("Nada pendente");
      await expectNoAxeViolations(container);
      await user.click(screen.getByRole("button", { name: "Conferir e acertar" }));
      const panel = await screen.findByRole("dialog", { name: "Acertar notas de devolução canceladas" });
      expect(within(panel).getByText("Nota 77, série 1")).toBeInTheDocument();
      expect(within(panel).getByLabelText("Total do acerto")).toHaveTextContent(/129,99.*70,01/u);
      expect(posts("/api/finance/cancelled-returns/fix")).toHaveLength(0);
      await expectNoAxeViolations(panel);
      await user.click(within(panel).getByRole("button", { name: "Acertar agora" }));
      await waitFor(() => expect(posts("/api/finance/cancelled-returns/fix")[0]?.body).toEqual({ previewHash: "c".repeat(64) }));
      await waitFor(() => expect(screen.queryByRole("heading", { name: /Notas de devolução canceladas/u })).toBeNull());
      expect(mocks.toast.success).toHaveBeenCalledWith("1 nota acertada. O que não pôde voltar está nas pendências.");
    });

    it("prévia velha: mostra o aviso do servidor e lê de novo antes de deixar confirmar", async () => {
      server.period.cancelledReturns = pending;
      server.overrides.set("POST /api/finance/cancelled-returns/fix", () => { throw apiError(409, "FINANCE_CANCELLED_RETURNS_CHANGED", "Confira a prévia de novo."); });
      renderSettings(<PeriodLockPanel />);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Conferir e acertar" }));
      const panel = await screen.findByRole("dialog");
      const reads = () => server.calls.filter((call) => call.method === "GET" && call.path === "/api/finance/cancelled-returns").length;
      const before = reads();
      await user.click(within(panel).getByRole("button", { name: "Acertar agora" }));
      expect(await within(panel).findByText("Confira a prévia de novo.")).toBeInTheDocument();
      await waitFor(() => expect(reads()).toBeGreaterThan(before));
      await waitFor(() => expect(within(panel).getByRole("button", { name: "Acertar agora" })).toBeEnabled());
    });
  });

  it("o histórico mostra a hora da empresa, não a do aparelho", async () => {
    server.period.history = [{ id: "h1", action: "fechar", toThrough: "2026-11-30", reason: null, createdAt: "2026-12-06T02:30:00.000Z" }];
    renderSettings(<CompanyZoneContext.Provider value="America/Manaus"><PeriodLockPanel /></CompanyZoneContext.Provider>);
    expect(await screen.findByText("05/12/2026, 22:30")).toBeInTheDocument();
  });

  it("quem só vê não tem botões", async () => {
    server.period.closedThrough = "2026-11-30";
    mocks.access.current = fakeAccess({ denyActions: [["finance_setup", "edit"], ["finance_setup", "approve"]] });
    renderSettings(<PeriodLockPanel />);
    await screen.findByRole("heading", { name: "Financeiro fechado até 30/11/2026" });
    await screen.findByText("Nada pendente");
    expect(screen.queryByRole("button", { name: /Fechar um mês|Reabrir um mês/u })).toBeNull();
    expect(screen.getByText(/seu perfil não permite mudar/u)).toBeInTheDocument();
  });

  it("axe: sem violações na aba e no painel", async () => {
    server.period.closedThrough = "2026-10-31";
    const { container } = renderSettings(<PeriodLockPanel />);
    const user = userEvent.setup();
    await screen.findByText("Nada pendente");
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole("button", { name: "Fechar um mês" }));
    const panel = await screen.findByRole("dialog");
    await within(panel).findByLabelText("O que há no período");
    await expectNoAxeViolations(panel);
  });
});
