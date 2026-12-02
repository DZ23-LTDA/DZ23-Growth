import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, routeApi, setViewport } from "@/test/parties";
import { preencher } from "@/test/preencher";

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

const PROPOSTO = { id: "aj-1", contractId: "contrato-1", competence: "2027-01", mode: "indice" as const, index: "ipca" as const, accumulatedPercent: "4.832100", beforeCents: 25000, afterCents: 26208, status: "proposto" as const };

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
    expect(await within(panel).findByText(/Próxima cobrança: 10\/01\/2027 · R\$\s250,00/u)).toBeInTheDocument();
    const preview = await within(panel).findByRole("table", { name: "Próximas 12 cobranças" });
    expect(within(preview).getAllByRole("row")).toHaveLength(13);
    expect(within(preview).getAllByText("com reajuste previsto")).toHaveLength(1);

    expect(await within(panel).findByText(/Reajuste proposto para janeiro de 2027/u)).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Editar percentual" }));
    await preencher(user, within(panel).getByLabelText("Novo percentual (%)"), "3,5");
    await user.click(within(panel).getByRole("button", { name: "Salvar percentual" }));
    await waitFor(() => expect(callsTo(server, "POST", /\/adjustments\/aj-1\/edit$/u)).toHaveLength(1));
    expect(callsTo(server, "POST", /\/edit$/u)[0]?.body).toEqual({ percentBp: 350 });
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
