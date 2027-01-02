import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PayoutDialog } from "@/features/commissions/PayoutDialog";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { UseAccessResult } from "@/features/access/useAccess";
import { loadDraft, saveDraft } from "@/features/drafts/draft-storage";
import { api } from "@/lib/api";
import { CompanySettingsApiClient, type CompanySettingsDto } from "@/services/company-settings.service";
import { fakeAccess } from "@/test/access";
import { apiMock, ok, routeApi } from "@/test/parties";
import { preencher } from "@/test/preencher";

import { BankAccountsView } from "@/features/banking/BankAccountsView";
import { ACCOUNTS } from "@/features/banking/test-fixtures";

import { RecurrenceForm } from "./RecurrenceForm";
import { RenegotiateDialog, type RenegotiateTarget } from "./RenegotiateDialog";
import { SettleDialog, type SettleTarget } from "./SettleDialog";
import { TitleForm } from "./TitleForm";
import { CAT_ALUGUEL, CONTA_ITAU, PARC_1, PARC_2, PESSOA_PJ, financeRoutes, newFake, type FakeFinance } from "./test-utils";

/*
 * FUSO-TELAS (R-F6-31), parte do financeiro: título, baixa, renegociação, conta fixa e pagamento de comissão usam o dia da
 * EMPRESA ativa, nunca o de Brasília por chute nem o do computador. Dados SINTETICOS; relógio controlado.
 * Instantes (UTC) de 10/12/2026, as duas pontas da virada: Noronha 01:30Z/02:30Z, São Paulo 02:30Z/03:30Z,
 * Manaus 03:30Z/04:30Z, Rio Branco 04:30Z/05:30Z (23h30 do dia 09 e 00h30 do dia 10 no relógio da empresa).
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: { get: vi.fn() } }));
const mocks = vi.hoisted(() => ({
  access: { current: null as unknown as UseAccessResult },
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  createPayout: vi.fn(),
}));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/components/ds/RecordHistory", () => ({ RecordHistory: () => <p>histórico</p> }));
vi.mock("@/features/commissions/api", async (original) => ({ ...(await original<typeof import("@/features/commissions/api")>()), createPayout: mocks.createPayout }));

const mockedApi = apiMock(api);
const mockedSettings = vi.mocked(CompanySettingsApiClient.get);
let server: FakeFinance;

const FUSOS = [
  { zone: "America/Noronha", antes: "2026-12-10T01:30:00Z", depois: "2026-12-10T02:30:00Z" },
  { zone: "America/Sao_Paulo", antes: "2026-12-10T02:30:00Z", depois: "2026-12-10T03:30:00Z" },
  { zone: "America/Manaus", antes: "2026-12-10T03:30:00Z", depois: "2026-12-10T04:30:00Z" },
  { zone: "America/Rio_Branco", antes: "2026-12-10T04:30:00Z", depois: "2026-12-10T05:30:00Z" },
] as const;

function settingsOf(companyId: string, zone: string): CompanySettingsDto {
  return { tenantId: "tenant-sintetico", companyId, businessTimezone: zone };
}

function tenantOf(id: string): TenantContextValue {
  return {
    tenant: {
      company: { id, name: `Empresa SINTETICO ${id}`, slug: id, plan: "starter", branding: { brandName: "SINTETICO", accent: "#000000" }, createdAt: null },
      workspace: { id: `${id}-workspace`, companyId: id, name: "SINTETICO", slug: "sintetico" },
      membership: { id: `${id}-membership`, userId: "u1", companyId: id, workspaceId: `${id}-workspace`, role: "owner" },
    },
    tenants: [],
    switchTenant: async () => undefined,
  };
}

/** Empresa ativa trocável: `empresa.id` muda e `rerender` mostra a outra. */
function renderNaEmpresa(build: () => ReactElement, empresa = { id: "empresa-a" }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const wrap = () => (
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantOf(empresa.id)}>
        <MemoryRouter initialEntries={["/dashboard/financeiro"]}>{build()}</MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>
  );
  const view = render(wrap());
  return { ...view, empresa, trocar: (id: string) => { empresa.id = id; view.rerender(wrap()); } };
}

const postsTo = (path: string) => server.calls.filter((call) => call.method === "POST" && call.path === path);

const ALUGUEL: SettleTarget = { installmentId: PARC_1, description: "Aluguel do espaço", dueDate: "2026-12-10", openCents: 40000, direction: "receber", expectedBankAccountId: null, paymentMethod: null };
const ACORDO: RenegotiateTarget[] = [
  { installmentId: PARC_1, description: "Parcela SINTETICO 1", dueDate: "2026-11-10", openCents: 10000, direction: "receber", partyId: PESSOA_PJ },
  { installmentId: PARC_2, description: "Parcela SINTETICO 2", dueDate: "2026-11-20", openCents: 5000, direction: "receber", partyId: PESSOA_PJ },
];

async function fillPagar(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByLabelText("Fornecedor"));
  await user.paste("Pad");
  await user.click(await screen.findByRole("button", { name: /Padaria Sol/u }));
  await preencher(user, screen.getByLabelText("Descrição"), "Aluguel SINTETICO");
  await preencher(user, screen.getByLabelText("Valor (R$)"), "350,00");
  await user.selectOptions(await screen.findByRole("combobox", { name: "Categoria" }), CAT_ALUGUEL);
}

beforeEach(() => {
  mocks.access.current = fakeAccess();
  server = newFake();
  for (const fn of Object.values(mockedApi)) fn.mockReset();
  routeApi(mockedApi, financeRoutes(server));
  mockedSettings.mockReset();
  mockedSettings.mockImplementation(async (id) => settingsOf(id, "America/Manaus"));
  mocks.toast.success.mockReset();
  mocks.toast.error.mockReset();
  mocks.createPayout.mockReset();
  window.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("TitleForm: a competência e o vencimento nascem com o dia da empresa", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: 23h30 abre no dia 09 e 00h30 abre no dia 10`, async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(antes) });
      mockedSettings.mockResolvedValue(settingsOf("empresa-a", zone));
      const primeiro = renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-09"));
      primeiro.unmount();
      window.localStorage.clear();

      vi.setSystemTime(new Date(depois));
      renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-10"));
    });
  }

  it("o computador na Nova Zelândia não muda o dia da empresa em Manaus", async () => {
    const original = process.env.TZ;
    process.env.TZ = "Pacific/Auckland";
    try {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
      renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-09"));
    } finally {
      if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
    }
  });

  it("tela aberta desde ontem: virou o dia sem o temporizador rodar, ao salvar vai o dia novo", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
    const user = userEvent.setup();
    renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-09"));
    await fillPagar(user);
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(postsTo("/api/finance/documents")).toHaveLength(1));
    const body = postsTo("/api/finance/documents")[0]!.body as { competenceDate: string; installments: Array<{ dueDate: string }> };
    expect(body.competenceDate).toBe("2026-12-10");
    expect(body.installments[0]!.dueDate).toBe("2026-12-10");
  });

  it("a data que a pessoa escolheu não muda quando o dia vira", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
    const user = userEvent.setup();
    renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-09"));
    fireEvent.change(screen.getByLabelText("Competência"), { target: { value: "2026-11-30" } });
    await fillPagar(user);
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(postsTo("/api/finance/documents")).toHaveLength(1));
    const body = postsTo("/api/finance/documents")[0]!.body as { competenceDate: string; installments: Array<{ dueDate: string }> };
    expect(body.competenceDate).toBe("2026-11-30");
    expect(body.installments[0]!.dueDate).toBe("2026-12-10");
  });

  it("o dia semeado não conta como edição: fechar sem mexer não pergunta se descarta", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={onOpenChange} />);
    await waitFor(() => expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-09"));
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  /*
   * FIX-F6-FINAL (P-F6-05): rascunho de outro dia. A tela sugeriu 09/12; reabre em 10/12 e a pessoa decide. Manaus: 03:30Z = 09/12 23h30,
   * 13:00Z = 10/12 9h.
   */
  describe("rascunho de ontem", () => {
    async function rascunhoDeOntem(change?: () => void) {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
      const user = userEvent.setup();
      const first = renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-09"));
      await fillPagar(user);
      change?.();
      first.unmount();
      vi.setSystemTime(new Date("2026-12-10T13:00:00Z"));
      const view = renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByLabelText("Descrição")).toHaveValue("Aluguel SINTETICO"));
      return { user, view };
    }
    const pergunta = () => screen.findByRole("group", { name: "Data do rascunho" });
    const DRAFT_SCOPE = { tenantId: "empresa-a-workspace", companyId: "empresa-a", userId: "u1" };

    it("pergunta entre a data do rascunho e hoje, diz os campos, e não salva enquanto a pessoa não escolhe", async () => {
      const { user } = await rascunhoDeOntem();
      const group = await pergunta();
      expect(group).toHaveTextContent("Este rascunho é de 09/12/2026 e hoje é 10/12/2026.");
      expect(group).toHaveTextContent("Competência e primeiro vencimento");
      expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-09");
      await user.click(screen.getByRole("button", { name: "Salvar" }));
      expect(postsTo("/api/finance/documents")).toHaveLength(0);
      expect(within(group).getByRole("alert")).toHaveTextContent("Escolha a data antes de salvar.");
      expect(within(group).getByRole("button", { name: "Manter 09/12/2026" })).toHaveFocus();
    });

    it("\"Usar hoje\" troca só as datas do rascunho; \"Manter\" deixa como estava; a pergunta some e não volta", async () => {
      const { user, view } = await rascunhoDeOntem();
      await user.click(within(await pergunta()).getByRole("button", { name: "Usar hoje, 10/12/2026" }));
      expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-10");
      expect(screen.queryByRole("group", { name: "Data do rascunho" })).toBeNull();
      await user.click(screen.getByRole("button", { name: "Salvar" }));
      await waitFor(() => expect(postsTo("/api/finance/documents")).toHaveLength(1));
      expect(postsTo("/api/finance/documents")[0]!.body).toMatchObject({ competenceDate: "2026-12-10", installments: [{ dueDate: "2026-12-10" }] });
      view.unmount();

      window.localStorage.clear();
      const again = await rascunhoDeOntem();
      await again.user.click(within(await pergunta()).getByRole("button", { name: "Manter 09/12/2026" }));
      expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-09");
      again.view.unmount();
      renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-09"));
      expect(screen.queryByRole("group", { name: "Data do rascunho" })).toBeNull();
    });

    it("sem escolher e fechando de novo, a pergunta volta no outro dia", async () => {
      const { view } = await rascunhoDeOntem();
      await pergunta();
      fireEvent.change(screen.getByLabelText("Descrição"), { target: { value: "Aluguel SINTETICO 2" } });
      view.unmount();
      vi.setSystemTime(new Date("2026-12-11T13:00:00Z"));
      renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
      expect(await pergunta()).toHaveTextContent("Este rascunho é de 09/12/2026 e hoje é 11/12/2026.");
    });

    it("data que a pessoa escolheu não é da pergunta; rascunho sem o dia das datas usa o dia em que foi salvo", async () => {
      const { view } = await rascunhoDeOntem(() => fireEvent.change(screen.getByLabelText("Competência"), { target: { value: "2026-11-30" } }));
      expect(await pergunta()).toHaveTextContent("primeiro vencimento");
      expect(await pergunta()).not.toHaveTextContent("Competência");
      view.unmount();
      // Gravado quando a tela ainda não sabia o fuso da empresa. O que uma versão antiga deixou em texto claro não volta: é apagado (draft-cifrado).
      vi.setSystemTime(new Date("2026-12-10T03:30:00Z"));
      saveDraft(DRAFT_SCOPE, "financeiro:novo:pagar", loadDraft(DRAFT_SCOPE, "financeiro:novo:pagar")!.values);
      vi.setSystemTime(new Date("2026-12-10T13:00:00Z"));
      renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
      expect(await pergunta()).toHaveTextContent("Este rascunho é de 09/12/2026");
    });

    it("rascunho do mesmo dia não pergunta nada", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T13:00:00Z") });
      const user = userEvent.setup();
      const first = renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-10"));
      await fillPagar(user);
      first.unmount();
      renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
      expect(await screen.findByText("Recuperamos o que você estava preenchendo")).toBeInTheDocument();
      expect(screen.queryByRole("group", { name: "Data do rascunho" })).toBeNull();
    });
  });

  it("fuso com erro: campos vazios, aviso na tela e nada é gravado", async () => {
    mockedSettings.mockRejectedValue(new Error("falhou"));
    const user = userEvent.setup();
    renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
    expect(await screen.findByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Competência")).toHaveValue("");
    await fillPagar(user);
    await user.click(screen.getByRole("button", { name: "Salvar" }));
    expect(await screen.findByText("Informe a competência.")).toBeInTheDocument();
    expect(postsTo("/api/finance/documents")).toHaveLength(0);
    // a pessoa escolhe a data e grava
    fireEvent.change(screen.getByLabelText("Competência"), { target: { value: "2026-12-05" } });
    mockedSettings.mockResolvedValue(settingsOf("empresa-a", "America/Manaus"));
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(screen.queryByText(/Não consegui ler o fuso/u)).toBeNull());
    expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-05");
  });

  it("fuso ainda carregando: campo vazio e aviso; chegou o fuso, o dia aparece", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
    let liberar: (value: CompanySettingsDto) => void = () => undefined;
    mockedSettings.mockReturnValue(new Promise<CompanySettingsDto>((resolve) => { liberar = resolve; }));
    renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
    expect(screen.getByText(/Lendo o fuso horário da empresa/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Competência")).toHaveValue("");
    liberar(settingsOf("empresa-a", "America/Manaus"));
    await waitFor(() => expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-09"));
    expect(screen.queryByText(/Lendo o fuso horário/u)).toBeNull();
  });

  it("trocar de empresa troca o dia: A em Noronha e B em Rio Branco no mesmo instante", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T02:30:00Z") });
    mockedSettings.mockImplementation(async (id) => settingsOf(id, id === "empresa-a" ? "America/Noronha" : "America/Rio_Branco"));
    const view = renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-10"));
    view.unmount();
    renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />, { id: "empresa-b" });
    await waitFor(() => expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-09"));
  });

  it("a virada do dia com a tela montada leva a competência junto (temporizador da meia-noite da empresa)", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: new Date("2026-12-10T03:30:00Z") });
    renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-09");
    await act(async () => { await vi.advanceTimersByTimeAsync(60 * 60_000); });
    expect(screen.getByLabelText("Competência")).toHaveValue("2026-12-10");
  });
});

describe("SettleDialog: 'Pago em' é o dia da empresa", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: 23h30 sugere 09/12 e 00h30 sugere 10/12`, async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(antes) });
      mockedSettings.mockResolvedValue(settingsOf("empresa-a", zone));
      const primeiro = renderNaEmpresa(() => <SettleDialog open onOpenChange={vi.fn()} targets={[ALUGUEL]} />);
      await waitFor(() => expect(screen.getByLabelText("Pago em")).toHaveValue("2026-12-09"));
      primeiro.unmount();
      window.localStorage.clear();
      vi.setSystemTime(new Date(depois));
      renderNaEmpresa(() => <SettleDialog open onOpenChange={vi.fn()} targets={[ALUGUEL]} />);
      await waitFor(() => expect(screen.getByLabelText("Pago em")).toHaveValue("2026-12-10"));
    });
  }

  it("confirma com o dia da empresa (Manaus 23h30, computador na Nova Zelândia) no corpo enviado", async () => {
    const original = process.env.TZ;
    process.env.TZ = "Pacific/Auckland";
    try {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
      const user = userEvent.setup();
      renderNaEmpresa(() => <SettleDialog open onOpenChange={vi.fn()} targets={[ALUGUEL]} />);
      await screen.findByLabelText("Multa (R$)");
      await user.selectOptions(screen.getByLabelText("Conta do pagamento"), CONTA_ITAU);
      await user.click(screen.getByRole("button", { name: "Marcar como pago" }));
      await waitFor(() => expect(postsTo(`/api/finance/installments/${PARC_1}/settle`)).toHaveLength(1));
      expect(postsTo(`/api/finance/installments/${PARC_1}/settle`)[0]!.body).toMatchObject({ paidOn: "2026-12-09", bankAccountId: CONTA_ITAU });
    } finally {
      if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
    }
  });

  it("tela aberta desde ontem: o dia virou, a tela recalcula e pede para confirmar de novo; a segunda vai com o dia novo", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
    const user = userEvent.setup();
    renderNaEmpresa(() => <SettleDialog open onOpenChange={vi.fn()} targets={[ALUGUEL]} />);
    await screen.findByLabelText("Multa (R$)");
    await user.selectOptions(screen.getByLabelText("Conta do pagamento"), CONTA_ITAU);
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    await user.click(screen.getByRole("button", { name: "Marcar como pago" }));
    expect(await screen.findByText("O dia virou. Conferi os valores para hoje; confirme de novo.")).toBeInTheDocument();
    expect(postsTo(`/api/finance/installments/${PARC_1}/settle`)).toHaveLength(0);
    await waitFor(() => expect(screen.getByLabelText("Pago em")).toHaveValue("2026-12-10"));
    await screen.findByLabelText("Multa (R$)");
    await user.click(screen.getByRole("button", { name: "Marcar como pago" }));
    await waitFor(() => expect(postsTo(`/api/finance/installments/${PARC_1}/settle`)).toHaveLength(1));
    expect(postsTo(`/api/finance/installments/${PARC_1}/settle`)[0]!.body).toMatchObject({ paidOn: "2026-12-10" });
  });

  it("data que a pessoa escolheu fica quando o dia vira", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
    const user = userEvent.setup();
    renderNaEmpresa(() => <SettleDialog open onOpenChange={vi.fn()} targets={[ALUGUEL]} />);
    await screen.findByLabelText("Multa (R$)");
    fireEvent.change(screen.getByLabelText("Pago em"), { target: { value: "2026-12-05" } });
    await screen.findByLabelText("Multa (R$)");
    await user.selectOptions(screen.getByLabelText("Conta do pagamento"), CONTA_ITAU);
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    await user.click(screen.getByRole("button", { name: "Marcar como pago" }));
    await waitFor(() => expect(postsTo(`/api/finance/installments/${PARC_1}/settle`)).toHaveLength(1));
    expect(postsTo(`/api/finance/installments/${PARC_1}/settle`)[0]!.body).toMatchObject({ paidOn: "2026-12-05" });
  });

  it("fuso com erro: sem data sugerida, sem cálculo e sem botão até a pessoa escolher o dia", async () => {
    mockedSettings.mockRejectedValue(new Error("falhou"));
    renderNaEmpresa(() => <SettleDialog open onOpenChange={vi.fn()} targets={[ALUGUEL]} />);
    expect(await screen.findByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Pago em")).toHaveValue("");
    expect(screen.getByText("Escolha a data do pagamento para calcular multa e juros.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Marcar como pago" })).toBeDisabled();
    expect(server.calls.some((call) => call.path.endsWith("/amount-due"))).toBe(false);
    fireEvent.change(screen.getByLabelText("Pago em"), { target: { value: "2026-12-05" } });
    await screen.findByLabelText("Multa (R$)");
    expect(server.calls.some((call) => call.path.endsWith("/amount-due") && call.query?.payDate === "2026-12-05")).toBe(true);
  });
});

describe("RenegotiateDialog: o 1º vencimento nasce com o dia da empresa", () => {
  async function renegociar(user: ReturnType<typeof userEvent.setup>) {
    server.overrides.set("POST /api/finance/renegotiations", () => ok({ document: server.detail, charges: [] }));
    await preencher(user, screen.getByLabelText("Juros ou desconto (R$)"), "0");
    await preencher(user, screen.getByLabelText("Motivo"), "Acordo SINTETICO");
    await user.click(screen.getByRole("button", { name: "Renegociar" }));
    await waitFor(() => expect(postsTo("/api/finance/renegotiations")).toHaveLength(1));
    return postsTo("/api/finance/renegotiations")[0]!.body as { installments: Array<{ dueDate: string }> };
  }

  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: 23h30 (dia 09) e 00h30 (dia 10), dia certo no corpo enviado`, async () => {
      const user = userEvent.setup();
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(antes) });
      mockedSettings.mockResolvedValue(settingsOf("empresa-a", zone));
      const primeiro = renderNaEmpresa(() => <RenegotiateDialog open onOpenChange={vi.fn()} items={ACORDO} />);
      await waitFor(() => expect(screen.getByLabelText("Vencimento")).toHaveValue("2026-12-09"));
      expect((await renegociar(user)).installments[0]!.dueDate).toBe("2026-12-09");
      primeiro.unmount();
      window.localStorage.clear();
      server.calls.length = 0;
      vi.setSystemTime(new Date(depois));
      renderNaEmpresa(() => <RenegotiateDialog open onOpenChange={vi.fn()} items={ACORDO} />);
      await waitFor(() => expect(screen.getByLabelText("Vencimento")).toHaveValue("2026-12-10"));
      expect((await renegociar(user)).installments[0]!.dueDate).toBe("2026-12-10");
    });
  }

  it("tela aberta desde ontem: ao confirmar vai o dia novo", async () => {
    const user = userEvent.setup();
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
    renderNaEmpresa(() => <RenegotiateDialog open onOpenChange={vi.fn()} items={ACORDO} />);
    await waitFor(() => expect(screen.getByLabelText("Vencimento")).toHaveValue("2026-12-09"));
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    expect((await renegociar(user)).installments[0]!.dueDate).toBe("2026-12-10");
  });

  it("FIX-F6-W6: parcelas editadas que não fecham o total não passam só porque o dia virou com a tela aberta", async () => {
    const user = userEvent.setup();
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
    server.overrides.set("POST /api/finance/renegotiations", () => ok({ document: server.detail, charges: [] }));
    renderNaEmpresa(() => <RenegotiateDialog open onOpenChange={vi.fn()} items={ACORDO} />);
    await waitFor(() => expect(screen.getByLabelText("Vencimento")).toHaveValue("2026-12-09"));
    await preencher(user, screen.getByLabelText("Juros ou desconto (R$)"), "0");
    await preencher(user, screen.getByLabelText("Motivo"), "Acordo SINTETICO");
    await user.click(screen.getByRole("radio", { name: "Parcelado" }));
    await user.click(screen.getByRole("button", { name: "Editar parcelas" }));
    await preencher(user, screen.getByLabelText("Valor da parcela 1"), "1,00");
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    await user.click(screen.getByRole("button", { name: "Renegociar" }));
    await waitFor(() => expect(screen.getAllByText(/para fechar o total/u).length).toBeGreaterThan(1));
    expect(postsTo("/api/finance/renegotiations")).toHaveLength(0);
  });

  it("fuso com erro: vencimento vazio, aviso na tela e nada é enviado", async () => {
    mockedSettings.mockRejectedValue(new Error("falhou"));
    const user = userEvent.setup();
    renderNaEmpresa(() => <RenegotiateDialog open onOpenChange={vi.fn()} items={ACORDO} />);
    expect(await screen.findByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Vencimento")).toHaveValue("");
    await preencher(user, screen.getByLabelText("Juros ou desconto (R$)"), "0");
    await preencher(user, screen.getByLabelText("Motivo"), "Acordo SINTETICO");
    await user.click(screen.getByRole("button", { name: "Renegociar" }));
    expect(await screen.findByText("Confira o número de parcelas e o 1º vencimento.")).toBeInTheDocument();
    expect(postsTo("/api/finance/renegotiations")).toHaveLength(0);
  });
});

describe("RecurrenceForm: o 1º vencimento da conta fixa é o dia da empresa", () => {
  async function salvar(user: ReturnType<typeof userEvent.setup>) {
    server.overrides.set("POST /api/finance/recurrences", () => ({ success: true, data: { recurrence: {} } }));
    await preencher(user, screen.getByLabelText("Descrição"), "Aluguel SINTETICO");
    await preencher(user, screen.getByLabelText("Valor (R$)"), "2.500,00");
    await user.selectOptions(await screen.findByLabelText("Categoria"), CAT_ALUGUEL);
    await user.click(screen.getByRole("button", { name: "Salvar conta fixa" }));
    await waitFor(() => expect(postsTo("/api/finance/recurrences")).toHaveLength(1));
    return postsTo("/api/finance/recurrences")[0]!.body as { startDate: string; dayOfMonth?: number };
  }

  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: 23h30 (dia 09) e 00h30 (dia 10), dia certo no corpo enviado`, async () => {
      const user = userEvent.setup();
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(antes) });
      mockedSettings.mockResolvedValue(settingsOf("empresa-a", zone));
      const primeiro = renderNaEmpresa(() => <RecurrenceForm open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByLabelText("1º vencimento")).toHaveValue("2026-12-09"));
      expect(await salvar(user)).toMatchObject({ startDate: "2026-12-09", dayOfMonth: 9 });
      primeiro.unmount();
      window.localStorage.clear();
      server.calls.length = 0;
      vi.setSystemTime(new Date(depois));
      renderNaEmpresa(() => <RecurrenceForm open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByLabelText("1º vencimento")).toHaveValue("2026-12-10"));
      expect(await salvar(user)).toMatchObject({ startDate: "2026-12-10", dayOfMonth: 10 });
    });
  }

  it("tela aberta desde ontem: ao salvar vai o dia novo", async () => {
    const user = userEvent.setup();
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
    renderNaEmpresa(() => <RecurrenceForm open onOpenChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByLabelText("1º vencimento")).toHaveValue("2026-12-09"));
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    expect(await salvar(user)).toMatchObject({ startDate: "2026-12-10" });
  });

  it("fuso com erro: vencimento vazio, aviso na tela e nada é enviado", async () => {
    mockedSettings.mockRejectedValue(new Error("falhou"));
    const user = userEvent.setup();
    renderNaEmpresa(() => <RecurrenceForm open onOpenChange={vi.fn()} />);
    expect(await screen.findByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    expect(screen.getByLabelText("1º vencimento")).toHaveValue("");
    await preencher(user, screen.getByLabelText("Descrição"), "Aluguel SINTETICO");
    await preencher(user, screen.getByLabelText("Valor (R$)"), "2.500,00");
    await user.selectOptions(await screen.findByLabelText("Categoria"), CAT_ALUGUEL);
    await user.click(screen.getByRole("button", { name: "Salvar conta fixa" }));
    expect(await screen.findByText("Informe o 1º vencimento.")).toBeInTheDocument();
    expect(postsTo("/api/finance/recurrences")).toHaveLength(0);
  });
});

describe("PayoutDialog: o vencimento do título de comissão é o dia da empresa", () => {
  const LINHA = { salespersonId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", salespersonName: "Ana SINTETICO", entryCount: 3, expectedCents: 30_000, releasedCents: 12_550, paidCents: 2_550, payableCents: 10_000 };
  const PERIODO = { from: "2026-12-01", to: "2026-12-31" };
  const PAGAMENTO = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", salespersonId: LINHA.salespersonId, periodFrom: PERIODO.from, periodTo: PERIODO.to, dueDate: "2026-12-10", totalCents: 10_000, payableRecordId: "fin-123", status: "aberto" as const, entryCount: 2 };

  async function pagar(user: ReturnType<typeof userEvent.setup>) {
    mocks.createPayout.mockResolvedValue(PAGAMENTO);
    const dialogo = await screen.findByRole("dialog", { name: "Pagar comissões de Ana SINTETICO" });
    await user.click(within(dialogo).getByRole("button", { name: "Confirmar pagamento" }));
    await waitFor(() => expect(mocks.createPayout).toHaveBeenCalledTimes(1));
    const [body] = mocks.createPayout.mock.calls[0]!;
    mocks.createPayout.mockClear();
    return body as { dueDate: string };
  }
  const montar = () => <PayoutDialog open row={LINHA} period={PERIODO} onOpenChange={vi.fn()} onChanged={vi.fn()} />;

  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: 23h30 (dia 09) e 00h30 (dia 10), dia certo no corpo enviado`, async () => {
      const user = userEvent.setup();
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(antes) });
      mockedSettings.mockResolvedValue(settingsOf("empresa-a", zone));
      const primeiro = renderNaEmpresa(montar);
      await waitFor(() => expect(screen.getByLabelText("Vencimento do título")).toHaveValue("2026-12-09"));
      expect((await pagar(user)).dueDate).toBe("2026-12-09");
      primeiro.unmount();
      window.localStorage.clear();
      vi.setSystemTime(new Date(depois));
      renderNaEmpresa(montar);
      await waitFor(() => expect(screen.getByLabelText("Vencimento do título")).toHaveValue("2026-12-10"));
      expect((await pagar(user)).dueDate).toBe("2026-12-10");
    });
  }

  it("tela aberta desde ontem: ao confirmar vai o dia novo", async () => {
    const user = userEvent.setup();
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T03:30:00Z") });
    renderNaEmpresa(montar);
    await waitFor(() => expect(screen.getByLabelText("Vencimento do título")).toHaveValue("2026-12-09"));
    vi.setSystemTime(new Date("2026-12-10T04:30:00Z"));
    expect((await pagar(user)).dueDate).toBe("2026-12-10");
  });

  it("fuso com erro: vencimento vazio, aviso na tela e nada é enviado", async () => {
    mockedSettings.mockRejectedValue(new Error("falhou"));
    const user = userEvent.setup();
    renderNaEmpresa(montar);
    expect(await screen.findByText(/Não consegui ler o fuso horário da empresa/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Vencimento do título")).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Confirmar pagamento" }));
    expect(await screen.findByText("Informe o vencimento do título.")).toBeInTheDocument();
    expect(mocks.createPayout).not.toHaveBeenCalled();
  });
});

/** Internet lenta: o fuso (e com ele o "hoje") só chega quando o teste manda. */
function diaAtrasado() {
  let chegar = () => undefined as void;
  mockedSettings.mockReturnValue(new Promise((resolve) => { chegar = () => resolve(settingsOf("empresa-a", "America/Manaus")); }));
  return () => act(async () => chegar());
}

describe("internet lenta: quem salva espera o dia da empresa chegar", () => {
  const LINHA = { salespersonId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", salespersonName: "Ana SINTETICO", entryCount: 3, expectedCents: 30_000, releasedCents: 12_550, paidCents: 2_550, payableCents: 10_000 };
  const TELAS = [
    { tela: "TitleForm", botao: "Salvar", campo: "Competência", montar: () => <TitleForm direction="pagar" open onOpenChange={vi.fn()} /> },
    { tela: "RecurrenceForm", botao: "Salvar conta fixa", campo: "1º vencimento", montar: () => <RecurrenceForm open onOpenChange={vi.fn()} /> },
    { tela: "RenegotiateDialog", botao: "Renegociar", campo: "Vencimento", montar: () => <RenegotiateDialog open items={ACORDO} onOpenChange={vi.fn()} /> },
    { tela: "PayoutDialog", botao: "Confirmar pagamento", campo: "Vencimento do título", montar: () => <PayoutDialog open row={LINHA} period={{ from: "2026-12-01", to: "2026-12-31" }} onOpenChange={vi.fn()} onChanged={vi.fn()} /> },
  ];
  for (const { tela, botao, campo, montar } of TELAS) {
    it(`${tela}: o botão espera e libera quando o dia chega`, async () => {
      const chegar = diaAtrasado();
      renderNaEmpresa(montar);
      expect(await screen.findByRole("button", { name: botao })).toBeDisabled();
      await chegar();
      await waitFor(() => expect(screen.getByRole("button", { name: botao })).toBeEnabled());
      expect(screen.getByLabelText(campo)).not.toHaveValue("");
    });
  }

  it("data digitada vale sem esperar o dia", async () => {
    diaAtrasado();
    renderNaEmpresa(() => <RecurrenceForm open onOpenChange={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText("1º vencimento"), { target: { value: "2026-12-20" } });
    expect(screen.getByRole("button", { name: "Salvar conta fixa" })).toBeEnabled();
  });
});

describe("internet lenta em Contas bancárias: o saldo e o fuso ainda não responderam", () => {
  function semSaldos() {
    routeApi(mockedApi, financeRoutes(server));
    const base = mockedApi.get.getMockImplementation()!;
    mockedApi.get.mockImplementation((path, options) => {
      if (String(path) === "/api/finance/balances") return new Promise(() => undefined);
      if (String(path) === "/api/finance/bank-accounts") return Promise.resolve(ok({ items: ACCOUNTS }));
      if (String(path) === "/api/finance/bank-connections") return Promise.resolve(ok({ items: [] }));
      return base(path, options);
    });
  }

  it("Nova conta: salvar espera o dia e depois envia a data, sem erro de data", async () => {
    semSaldos();
    const chegar = diaAtrasado();
    const user = userEvent.setup();
    renderNaEmpresa(() => <BankAccountsView />);
    await user.click(await screen.findByRole("button", { name: "Nova conta" }));
    const dialog = await screen.findByRole("dialog", { name: "Nova conta" });
    await preencher(user, within(dialog).getByLabelText("Nome da conta"), "Caixa SINTETICO");
    const salvar = within(dialog).getByRole("button", { name: "Salvar conta" });
    expect(salvar).toBeDisabled();
    expect(within(dialog).getByText(/Lendo o fuso horário da empresa/u)).toBeInTheDocument();
    await user.click(salvar);
    expect(within(dialog).queryByText("Informe a data de abertura.")).not.toBeInTheDocument();
    await chegar();
    await waitFor(() => expect(salvar).toBeEnabled());
    expect(within(dialog).getByLabelText("Data de abertura")).not.toHaveValue("");
    await user.click(salvar);
    await waitFor(() => expect(postsTo("/api/finance/bank-accounts")).toHaveLength(1));
  });

  it("Transferir entre contas: o botão espera o dia", async () => {
    semSaldos();
    const chegar = diaAtrasado();
    const user = userEvent.setup();
    renderNaEmpresa(() => <BankAccountsView />);
    await user.click(await screen.findByRole("button", { name: "Transferir entre contas" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Transferir" })).toBeDisabled();
    await chegar();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Transferir" })).toBeEnabled());
  });
});

describe("internet lenta ou ausente: título e aviso", () => {
  it('"Salvar e criar outro igual" espera o dia', async () => {
    const chegar = diaAtrasado();
    renderNaEmpresa(() => <TitleForm direction="pagar" open onOpenChange={vi.fn()} />);
    const botao = await screen.findByRole("button", { name: "Salvar e criar outro igual" });
    expect(botao).toBeDisabled();
    await chegar();
    await waitFor(() => expect(botao).toBeEnabled());
  });

  it("sem internet: a tela diz o que fazer, e a data digitada libera o salvar", async () => {
    onlineManager.setOnline(false);
    let desmontar = () => undefined as void;
    try {
      desmontar = renderNaEmpresa(() => <RecurrenceForm open onOpenChange={vi.fn()} />).unmount;
      expect(await screen.findByText("Sem internet: não dá para saber o dia de hoje. Escolha a data para continuar ou espere a conexão voltar.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Salvar conta fixa" })).toBeDisabled();
      fireEvent.change(screen.getByLabelText("1º vencimento"), { target: { value: "2026-12-20" } });
      expect(screen.getByRole("button", { name: "Salvar conta fixa" })).toBeEnabled();
    } finally {
      desmontar();
      onlineManager.setOnline(true);
    }
  });
});
