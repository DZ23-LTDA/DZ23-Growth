import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";
import { preencher } from "@/test/preencher";

import { makeIssued } from "@/features/fiscal/issue/issue-test-support";
import { ContractsList } from "./ContractsList";
import { callsTo, newServer, salesRoutes, type FakeSalesServer } from "./g5-fake-server";
import { makeContract, renderSalesPage } from "./g5-test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
let server: FakeSalesServer;

const PROPOSTO = { id: "aj-1", contractId: "contrato-1", competence: "2027-01", mode: "indice" as const, index: "ipca" as const, accumulatedPercent: "4.832100", beforeCents: 25000, afterCents: 26208, status: "proposto" as const, version: "2026-12-26T15:00:00.000001Z" };

const AVISO_CURTO = "O aviso do reajuste saiu com menos de 15 dias. O reajuste fica para a próxima cobrança; esta segue com o valor atual.";

function renderList(openId: string | null = null) {
  const onOpen = vi.fn();
  const onClose = vi.fn();
  const view = renderSalesPage(<ContractsList openId={openId} onOpen={onOpen} onClose={onClose} />);
  return { ...view, onOpen, onClose };
}

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
  server = newServer({
    contracts: [makeContract()],
    adjustments: { "contrato-1": [{ ...PROPOSTO }] },
    preview: Array.from({ length: 12 }, (_, index) => ({
      dueDate: `2027-${String(index + 1).padStart(2, "0")}-10`,
      competence: `2027-${String(index + 1).padStart(2, "0")}`,
      amountCents: 26208,
      projected: index === 0,
    })),
  });
  routeApi(mockedApi, salesRoutes(server));
});

describe("ContractsList (F2-G5)", () => {
  it("lista com cliente, situação e próxima cobrança; a linha abre o contrato", async () => {
    const user = userEvent.setup();
    const { onOpen } = renderList();
    const table = await screen.findByRole("table", { name: "Contratos" });
    expect(await within(table).findByText("Maria Silva Comércio")).toBeInTheDocument();
    expect(within(table).getByText("Ativo")).toBeInTheDocument();
    expect(within(table).getByText("10/01/2027")).toBeInTheDocument();
    await user.click(within(table).getByText("5"));
    expect(onOpen).toHaveBeenCalledWith("contrato-1");
  });

  it("detalhe: próxima cobrança, prévia de 12 meses e reajuste proposto com recusar e editar", async () => {
    const user = userEvent.setup();
    renderList("contrato-1");
    const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
    expect(await within(panel).findByText(/Próxima cobrança: 10\/01\/2027 · Cliente paga R\$\s250,00/u)).toBeInTheDocument();
    const preview = await within(panel).findByRole("table", { name: "Próximas 12 cobranças" });
    expect(within(preview).getAllByRole("row")).toHaveLength(13);
    expect(within(preview).getAllByText("com reajuste previsto")).toHaveLength(1);

    expect(await within(panel).findByText(/Reajuste proposto para janeiro de 2027/u)).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Editar percentual" }));
    await preencher(user, within(panel).getByLabelText("Novo percentual (%)"), "3,5");
    await user.click(within(panel).getByRole("button", { name: "Salvar percentual" }));
    await waitFor(() => expect(callsTo(server, "POST", /\/adjustments\/aj-1\/edit$/u)).toHaveLength(1));
    expect(callsTo(server, "POST", /\/edit$/u)[0]?.body).toEqual({ percentBp: 350, version: makeContract().version, adjustmentVersion: PROPOSTO.version });
  });

  it("contrato com imposto por fora: a próxima cobrança mostra preço, imposto e o total que o cliente paga (R27-D1)", async () => {
    server.contracts = [{ ...makeContract(), nextCharge: { competence: "2027-01", agreedCents: 25_000, taxesOnTopCents: 2_153, totalCents: 27_153, fiscalBlock: null } }];
    renderList("contrato-1");
    const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
    expect(await within(panel).findByText(/Próxima cobrança: 10\/01\/2027 · Cliente paga R\$\s271,53/u)).toBeInTheDocument();
    expect(within(panel).getByText(/Preço combinado R\$\s250,00 \+ impostos por fora R\$\s21,53/u)).toBeInTheDocument();
    expect(await within(panel).findByText("Valores sem os impostos por fora, que entram em cada cobrança.")).toBeInTheDocument();
  });

  it("contrato em rascunho com imposto por fora: a prévia dos 12 meses diz quanto a primeira cobrança custa ao cliente", async () => {
    server.contracts = [{ ...makeContract(), status: "rascunho", next: null }];
    server.previewCharge = { competence: "2027-01", agreedCents: 25_000, taxesOnTopCents: 2_153, totalCents: 27_153, fiscalBlock: null };
    renderList("contrato-1");
    const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
    expect(await within(panel).findByText(/Valores sem os impostos por fora, que entram em cada cobrança\. A primeira sai por R\$\s271,53/u)).toBeInTheDocument();
  });

  it("R-R27-B6-04: mensalidade de serviço sem conta exata: mostra o ajuste de centavo", async () => {
    server.contracts = [{ ...makeContract(), nextCharge: { competence: "2027-01", agreedCents: 3_200, taxesOnTopCents: -1, totalCents: 3_199, fiscalBlock: null } }];
    renderList("contrato-1");
    const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
    expect(await within(panel).findByText(/Próxima cobrança: 10\/01\/2027 · Cliente paga R\$\s31,99/u)).toBeInTheDocument();
    expect(within(panel).getByText(/Preço combinado R\$\s32,00 − ajuste de centavo da nota R\$\s0,01/u)).toBeInTheDocument();
    expect(await within(panel).findByText("Valores sem o ajuste de centavo da nota, que entra em cada cobrança.")).toBeInTheDocument();
    expect(panel).not.toHaveTextContent("impostos por fora");
  });

  it("contrato suspenso não promete quanto o cliente paga: o imposto por fora só vem para contrato ativo (R27-D1)", async () => {
    server.contracts = [{ ...makeContract(), status: "suspenso" }];
    renderList("contrato-1");
    const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
    expect(await within(panel).findByText(/Próxima cobrança: 10\/01\/2027 · R\$\s250,00/u)).toBeInTheDocument();
    expect(panel).not.toHaveTextContent("Cliente paga");
  });

  it("sem dado para calcular o imposto, a próxima cobrança diz o que falta e não promete total (R27-D1)", async () => {
    server.contracts = [{ ...makeContract(), nextCharge: { competence: "2027-01", agreedCents: 25_000, taxesOnTopCents: null, totalCents: null, fiscalBlock: { reasons: [{ code: "X", message: "Falta o tipo de comprador do cliente." }] } } }];
    renderList("contrato-1");
    const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
    expect(await within(panel).findByText(/Próxima cobrança: 10\/01\/2027\. O total ainda não pode ser calculado\./u)).toBeInTheDocument();
    expect(within(panel).getByText("Falta o tipo de comprador do cliente.")).toBeInTheDocument();
  });

  describe("tela velha (FIX-REV-D): o 409 não perde o que a pessoa digitou", () => {
    const EDIT = "POST /api/sales/contracts/contrato-1/adjustments/aj-1/edit";
    const REJECT = "POST /api/sales/contracts/contrato-1/adjustments/aj-1/reject";
    const NOVO = { version: "2026-12-27T15:00:00.000002Z", adjustmentVersion: "2026-12-27T15:00:00.000003Z" };

    async function digitar(user: ReturnType<typeof userEvent.setup>) {
      renderList("contrato-1");
      const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
      await user.click(await within(panel).findByRole("button", { name: "Editar percentual" }));
      await preencher(user, within(panel).getByLabelText("Novo percentual (%)"), "3,5");
      return panel;
    }
    /** O servidor muda enquanto a tela está aberta e só aceita a versão nova. */
    function mudarNoServidor(code: string, record: Partial<typeof PROPOSTO> | { status: "aplicado" | "recusado" | "adiado"; deferReason?: "aviso_curto" | "indice_nao_publicado" }, amountCents: number) {
      server.contracts = [makeContract({ version: NOVO.version, amountCents })];
      server.adjustments["contrato-1"] = [{ ...PROPOSTO, version: NOVO.adjustmentVersion, ...record }];
      const guard = (body: unknown) => {
        const sent = body as { version?: string; adjustmentVersion?: string };
        if (code === "CONTRACT_CHANGED" && sent.version === NOVO.version && sent.adjustmentVersion === NOVO.adjustmentVersion) return { data: { ...PROPOSTO, accumulatedPercent: "3.500000" } };
        throw apiError(409, code, "Este contrato mudou depois que você abriu a tela.");
      };
      server.overrides.set(EDIT, guard);
      server.overrides.set(REJECT, guard);
    }

    it("mostra o valor atual ao lado do digitado; salvar de novo é decisão da pessoa e vai com a versão nova", async () => {
      const user = userEvent.setup();
      const panel = await digitar(user);
      mudarNoServidor("CONTRACT_CHANGED", { accumulatedPercent: "9.000000", beforeCents: 30000, afterCents: 32700 }, 30000);
      await user.click(within(panel).getByRole("button", { name: "Salvar percentual" }));

      const alerta = await within(panel).findByRole("alert");
      expect(alerta).toHaveTextContent(/mudou depois que você abriu a tela/u);
      expect(alerta).toHaveTextContent(/Agora: .*R\$\s300,00 → R\$\s327,00.*9/u);
      expect(alerta).toHaveTextContent(/Você digitou: 3,5\s?%/u);
      expect(within(panel).getByLabelText("Novo percentual (%)")).toHaveValue("3,5");
      expect(callsTo(server, "POST", /\/edit$/u)).toHaveLength(1);
      expect(toast.success).not.toHaveBeenCalled();
      await expectNoAxeViolations(panel);

      await user.click(within(panel).getByRole("button", { name: "Salvar com o meu percentual" }));
      await waitFor(() => expect(callsTo(server, "POST", /\/edit$/u)).toHaveLength(2));
      expect(callsTo(server, "POST", /\/edit$/u)[1]?.body).toEqual({ percentBp: 350, ...NOVO });
      await waitFor(() => expect(toast.success).toHaveBeenCalled());
    });

    it("'Ficar com o atual' fecha a edição sem gravar", async () => {
      const user = userEvent.setup();
      const panel = await digitar(user);
      mudarNoServidor("CONTRACT_CHANGED", { accumulatedPercent: "9.000000", afterCents: 27250 }, 25000);
      await user.click(within(panel).getByRole("button", { name: "Salvar percentual" }));
      await user.click(await within(panel).findByRole("button", { name: "Ficar com o atual" }));
      expect(within(panel).queryByLabelText("Novo percentual (%)")).not.toBeInTheDocument();
      expect(within(panel).queryByRole("alert")).not.toBeInTheDocument();
      expect(callsTo(server, "POST", /\/edit$/u)).toHaveLength(1);
    });

    it("se a tela se atualiza sozinha durante a edição, vai a versão de quando a pessoa começou (o servidor recusa)", async () => {
      const user = userEvent.setup();
      server.contracts = [makeContract()];
      const onOpen = vi.fn();
      const view = renderSalesPage(<ContractsList openId="contrato-1" onOpen={onOpen} onClose={vi.fn()} />);
      const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
      await user.click(await within(panel).findByRole("button", { name: "Editar percentual" }));
      await preencher(user, within(panel).getByLabelText("Novo percentual (%)"), "3,5");
      mudarNoServidor("CONTRACT_CHANGED", { accumulatedPercent: "9.000000", afterCents: 27250 }, 25000);
      await view.client.invalidateQueries();
      expect(await within(panel).findByText(/R\$\s272,50/u)).toBeInTheDocument();
      await user.click(within(panel).getByRole("button", { name: "Salvar percentual" }));
      await waitFor(() => expect(callsTo(server, "POST", /\/edit$/u)).toHaveLength(1));
      expect(callsTo(server, "POST", /\/edit$/u)[0]?.body).toEqual({ percentBp: 350, version: makeContract().version, adjustmentVersion: PROPOSTO.version });
      expect(await within(panel).findByRole("button", { name: "Salvar com o meu percentual" })).toBeInTheDocument();
    });

    it("o robô já aplicou: o cartão não some, diz o valor atual e que o digitado não foi gravado", async () => {
      const user = userEvent.setup();
      const panel = await digitar(user);
      mudarNoServidor("CONTRACT_ADJUSTMENT_NOT_PENDING", { status: "aplicado" }, 26208);
      await user.click(within(panel).getByRole("button", { name: "Salvar percentual" }));
      const alerta = await within(panel).findByRole("alert");
      expect(alerta).toHaveTextContent(/já foi aplicado/u);
      expect(alerta).toHaveTextContent(/R\$\s262,08/u);
      expect(alerta).toHaveTextContent(/Você digitou 3,5\s?%.*não foi gravado/u);
      expect(within(panel).queryByRole("button", { name: /Salvar/u })).not.toBeInTheDocument();
      await user.click(within(panel).getByRole("button", { name: "Entendi" }));
      expect(within(panel).queryByRole("alert")).not.toBeInTheDocument();
    });

    it.each(["ao salvar", "com a tela se atualizando sozinha"])("o robô adiou durante a edição (%s): avisa e mostra o que não foi gravado; depois fica o cartão de adiado", async (como) => {
      const user = userEvent.setup();
      const view = renderList("contrato-1");
      const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
      await user.click(await within(panel).findByRole("button", { name: "Editar percentual" }));
      await preencher(user, within(panel).getByLabelText("Novo percentual (%)"), "3,5");
      mudarNoServidor("CONTRACT_ADJUSTMENT_NOT_PENDING", { status: "adiado", deferReason: "indice_nao_publicado" }, 25000);
      if (como === "ao salvar") await user.click(within(panel).getByRole("button", { name: "Salvar percentual" }));
      else await view.client.invalidateQueries();
      const alerta = await within(panel).findByRole("alert");
      await waitFor(() => expect(alerta).toHaveTextContent(/já foi adiado/u));
      expect(alerta).toHaveTextContent(/O índice do período ainda não saiu/u);
      expect(alerta).toHaveTextContent(/R\$\s250,00/u);
      expect(alerta).toHaveTextContent(/Você digitou 3,5\s?%.*não foi gravado/u);
      expect(toast.success).not.toHaveBeenCalled();
      await expectNoAxeViolations(panel);
      await user.click(within(panel).getByRole("button", { name: "Entendi" }));
      expect(within(panel).queryByRole("alert")).not.toBeInTheDocument();
      expect(within(panel).getByText("Reajuste de janeiro de 2027 adiado")).toBeInTheDocument();
    });

    it("J2-D18: adiado porque o aviso saiu com menos de 15 dias — os dois lugares dizem isso, não que falta o índice", async () => {
      const user = userEvent.setup();
      const panel = await digitar(user);
      mudarNoServidor("CONTRACT_ADJUSTMENT_NOT_PENDING", { status: "adiado", deferReason: "aviso_curto" }, 25000);
      await user.click(within(panel).getByRole("button", { name: "Salvar percentual" }));
      const alerta = await within(panel).findByRole("alert");
      await waitFor(() => expect(alerta).toHaveTextContent(/já foi adiado/u));
      expect(alerta).toHaveTextContent(AVISO_CURTO);
      expect(alerta).not.toHaveTextContent(/índice/u);
      expect(alerta).toHaveTextContent(/Você digitou 3,5\s?%.*não foi gravado/u);
      await user.click(within(panel).getByRole("button", { name: "Entendi" }));
      expect(within(panel).getByText("Reajuste de janeiro de 2027 adiado")).toBeInTheDocument();
      expect(within(panel).getByText(AVISO_CURTO)).toBeInTheDocument();
      expect(within(panel).queryByText(/O índice do período/u)).not.toBeInTheDocument();
    });

    it("J2-D18: sem o motivo na resposta, a tela não inventa um", async () => {
      server.adjustments["contrato-1"] = [{ ...PROPOSTO, status: "adiado" }];
      renderList("contrato-1");
      const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
      expect(await within(panel).findByText("O reajuste fica para a próxima cobrança; esta segue com o valor atual.")).toBeInTheDocument();
      expect(within(panel).queryByText(/índice do período|15 dias/u)).not.toBeInTheDocument();
    });

    it("recusar manda as versões da tela; se já foi aplicado, avisa em vez de sumir", async () => {
      const user = userEvent.setup();
      renderList("contrato-1");
      const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
      const botao = await within(panel).findByRole("button", { name: "Recusar reajuste" });
      mudarNoServidor("CONTRACT_ADJUSTMENT_NOT_PENDING", { status: "aplicado" }, 26208);
      await user.click(botao);
      expect(await within(panel).findByRole("alert")).toHaveTextContent(/já foi aplicado/u);
      expect(callsTo(server, "POST", /\/reject$/u)[0]?.body).toEqual({ version: makeContract().version, adjustmentVersion: PROPOSTO.version });
      expect(toast.success).not.toHaveBeenCalled();
    });

    it("sem conseguir reler, mantém o digitado e a versão antiga (nunca grava às cegas)", async () => {
      const user = userEvent.setup();
      const panel = await digitar(user);
      mudarNoServidor("CONTRACT_CHANGED", {}, 25000);
      server.overrides.set("GET /api/sales/contracts/contrato-1", () => { throw apiError(503, "UNAVAILABLE", "fora do ar"); });
      await user.click(within(panel).getByRole("button", { name: "Salvar percentual" }));
      expect(await within(panel).findByRole("alert")).toHaveTextContent(/não foi possível carregar o valor atual/iu);
      expect(within(panel).getByLabelText("Novo percentual (%)")).toHaveValue("3,5");
      await user.click(within(panel).getByRole("button", { name: "Salvar percentual" }));
      await waitFor(() => expect(callsTo(server, "POST", /\/edit$/u)).toHaveLength(2));
      expect(callsTo(server, "POST", /\/edit$/u)[1]?.body).toMatchObject({ version: makeContract().version });
    });
  });

  it("percentual inválido no reajuste não chama a API", async () => {
    const user = userEvent.setup();
    renderList("contrato-1");
    const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
    await within(panel).findByText(/Reajuste proposto/u);
    await user.click(within(panel).getByRole("button", { name: "Editar percentual" }));
    await preencher(user, within(panel).getByLabelText("Novo percentual (%)"), "abc");
    await user.click(within(panel).getByRole("button", { name: "Salvar percentual" }));
    expect(await within(panel).findByText("Informe um percentual de 0 a 100, como 4,5.")).toBeInTheDocument();
    expect(callsTo(server, "POST", /\/edit$/u)).toHaveLength(0);
  });

  it("sem contracts.edit, o reajuste aparece sem botões", async () => {
    accessState.options = { denyActions: [["contracts", "edit"]] };
    renderList("contrato-1");
    const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
    await within(panel).findByText(/Reajuste proposto/u);
    expect(within(panel).queryByRole("button", { name: "Recusar reajuste" })).not.toBeInTheDocument();
  });

  it("sem contratos: caminho para o formulário único", async () => {
    server.contracts = [];
    renderList();
    expect(await screen.findByRole("heading", { name: "Nenhum contrato ainda" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Novo contrato" })).toHaveAttribute("href", "/dashboard/vendas/novo?novo=contrato");
  });

  describe("emitir nota do ciclo (F4-I3)", () => {
    const BILLINGS = [
      { id: "cycle-3", competence: "2026-12", dueDate: "2026-12-10", amountCents: 25000, salesDocumentId: "doc-venda-3", status: "gerada" as const },
      { id: "cycle-2", competence: "2026-11", dueDate: "2026-11-10", amountCents: 25000, salesDocumentId: "doc-venda-2", status: "gerada" as const },
      { id: "cycle-1", competence: "2026-10", dueDate: "2026-10-10", amountCents: 25000, status: "cancelada" as const },
    ];

    it("cada cobrança gerada tem 'Emitir nota' (NFS-e); a cancelada não", async () => {
      server.contracts = [makeContract({ billings: BILLINGS })];
      renderList("contrato-1");
      const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
      const list = await within(panel).findByRole("list", { name: "Cobranças geradas" });
      const rows = within(list).getAllByRole("listitem");
      expect(rows).toHaveLength(3);
      expect(await within(rows[0]!).findByRole("button", { name: "Emitir nota" })).toBeInTheDocument();
      expect(await within(rows[1]!).findByRole("button", { name: "Emitir nota" })).toBeInTheDocument();
      expect(within(rows[2]!).getByText("Cancelada")).toBeInTheDocument();
      expect(within(rows[2]!).queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
      expect(callsTo(server, "GET", /\/api\/recurring-contracts\/contrato-1\/cycles\/cycle-3\/fiscal-documents$/u)).toHaveLength(1);
      expect(callsTo(server, "GET", /\/cycle-1\/fiscal-documents$/u)).toHaveLength(0);
    });

    it("ciclo com nota viva mostra a nota ligada no lugar do botão", async () => {
      server.contracts = [makeContract({ billings: BILLINGS.slice(0, 1) })];
      server.fiscalDocuments = [makeIssued({ type: "nfse", origin: { kind: "contrato_ciclo", id: "contrato-1:cycle-3" } })];
      renderList("contrato-1");
      const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
      const note = await within(panel).findByRole("group", { name: "Nota fiscal ligada" });
      expect(within(note).getByText("NFS-e nº 123 · série 1")).toBeInTheDocument();
      expect(within(panel).queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
    });

    it("sem fiscal.create não há botão e mais de 6 cobranças ficam recolhidas", async () => {
      const many = Array.from({ length: 8 }, (_, index) => ({
        id: `cycle-${index}`, competence: `2026-${String(index + 1).padStart(2, "0")}`, dueDate: `2026-${String(index + 1).padStart(2, "0")}-10`,
        amountCents: 25000, salesDocumentId: `doc-${index}`, status: "gerada" as const,
      }));
      server.contracts = [makeContract({ billings: many })];
      accessState.options = { denyActions: [["fiscal", "create"]] };
      const user = userEvent.setup();
      renderList("contrato-1");
      const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
      const list = await within(panel).findByRole("list", { name: "Cobranças geradas" });
      expect(within(list).getAllByRole("listitem")).toHaveLength(6);
      expect(within(panel).queryByRole("button", { name: "Emitir nota" })).not.toBeInTheDocument();
      await user.click(within(panel).getByRole("button", { name: "Ver todas as cobranças" }));
      expect(within(list).getAllByRole("listitem")).toHaveLength(8);
    });
  });

  it("sem violações de acessibilidade (axe)", async () => {
    const view = renderList();
    await screen.findByRole("table", { name: "Contratos" });
    await expectNoAxeViolations(view.container);
    view.unmount();
    renderList("contrato-1");
    const panel = await screen.findByRole("dialog", { name: "Contrato nº 5" });
    await within(panel).findByRole("table", { name: "Próximas 12 cobranças" });
    await expectNoAxeViolations(panel);
  });
});
