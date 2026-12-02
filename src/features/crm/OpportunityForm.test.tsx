import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import { OpportunityForm } from "./OpportunityForm";
import { CESTA, PIPELINE, STAGES } from "./test-fixtures";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  customers: vi.fn(),
  salespeople: vi.fn(),
  partyName: vi.fn(),
}));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  createOpportunity: mocks.create,
  updateOpportunity: mocks.update,
  searchCustomers: mocks.customers,
  listSalespeopleOptions: mocks.salespeople,
  getPartyName: mocks.partyName,
}));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

beforeEach(() => {
  mocks.create.mockReset();
  mocks.update.mockReset();
  mocks.customers.mockReset().mockResolvedValue([{ id: "c-mercado", name: "Mercado Bom Preço" }]);
  mocks.salespeople.mockReset().mockResolvedValue([{ id: "v-ana", name: "Ana Souza" }]);
  mocks.partyName.mockReset().mockResolvedValue("Mercado Bom Preço");
});

describe("OpportunityForm (F2-G10)", () => {
  it("nova oportunidade: título obrigatório, foco no erro, nada enviado", async () => {
    const user = userEvent.setup();
    renderWithClient(<OpportunityForm pipeline={PIPELINE} opportunity={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    const painel = await screen.findByRole("dialog", { name: "Nova oportunidade" });
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    const titulo = within(painel).getByLabelText("Título");
    expect(titulo).toHaveAttribute("aria-invalid", "true");
    await waitFor(() => expect(titulo).toHaveFocus());
    expect(within(painel).getByText("Digite um título para a oportunidade (ex.: Cestas de Natal).")).toBeInTheDocument();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("cria com cliente, valor em centavos, etapa, vendedor e chave de idempotência", async () => {
    mocks.create.mockResolvedValue({ ...CESTA });
    const onSaved = vi.fn();
    const user = userEvent.setup();
    renderWithClient(<OpportunityForm pipeline={PIPELINE} opportunity={null} defaultStageId={STAGES.qualificado.id} onClose={vi.fn()} onSaved={onSaved} />);
    const painel = await screen.findByRole("dialog", { name: "Nova oportunidade" });
    await preencher(user, within(painel).getByLabelText("Título"), "Cestas de Natal");
    await preencher(user, within(painel).getByLabelText("Buscar cliente"), "merc");
    await user.click(await within(painel).findByRole("button", { name: "Escolher Mercado Bom Preço" }));
    expect(within(painel).getByText("Cliente: Mercado Bom Preço")).toBeInTheDocument();
    await preencher(user, within(painel).getByLabelText("Valor estimado (R$)"), "1.500,00");
    await preencher(user, within(painel).getByLabelText("Previsão de fechamento"), "2026-12-20");
    const vendedor = within(painel).getByLabelText("Vendedor");
    await waitFor(() => expect(within(vendedor).getByRole("option", { name: "Ana Souza" })).toBeInTheDocument());
    await user.selectOptions(vendedor, "v-ana");
    expect(within(painel).getByLabelText("Etapa")).toHaveValue(STAGES.qualificado.id);
    await expectNoAxeViolations(painel);
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    const [body, key] = mocks.create.mock.calls[0];
    expect(body).toEqual({
      title: "Cestas de Natal",
      pipelineId: "p1",
      stageId: STAGES.qualificado.id,
      partyId: "c-mercado",
      valueCents: 150000,
      expectedCloseDate: "2026-12-20",
      salespersonId: "v-ana",
    });
    expect(key).toMatch(/^oportunidade_/u);
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it("valor inválido fica no campo", async () => {
    const user = userEvent.setup();
    renderWithClient(<OpportunityForm pipeline={PIPELINE} opportunity={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    const painel = await screen.findByRole("dialog", { name: "Nova oportunidade" });
    await preencher(user, within(painel).getByLabelText("Título"), "Teste");
    await preencher(user, within(painel).getByLabelText("Valor estimado (R$)"), "mil");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    expect(within(painel).getByLabelText("Valor estimado (R$)")).toHaveAttribute("aria-invalid", "true");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("editar manda só PATCH e limpa o cliente com null", async () => {
    mocks.update.mockResolvedValue({ ...CESTA, partyId: undefined });
    const user = userEvent.setup();
    renderWithClient(<OpportunityForm pipeline={PIPELINE} opportunity={CESTA} onClose={vi.fn()} onSaved={vi.fn()} />);
    const painel = await screen.findByRole("dialog", { name: "Editar Cestas de Natal" });
    expect(await within(painel).findByText("Cliente: Mercado Bom Preço")).toBeInTheDocument();
    expect(within(painel).queryByLabelText("Etapa")).not.toBeInTheDocument();
    await user.click(within(painel).getByRole("button", { name: "Remover cliente" }));
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    const [id, patch] = mocks.update.mock.calls[0];
    expect(id).toBe(CESTA.id);
    expect(patch).toMatchObject({ title: "Cestas de Natal", partyId: null, valueCents: 150000, salespersonId: "v-ana", expectedCloseDate: "2026-12-20" });
  });

  it("vendedor inativo vindo do servidor vira erro no campo Vendedor", async () => {
    mocks.create.mockRejectedValue(new ApiError({ code: "validation", httpStatus: 422, message: "x", details: { serverCode: "OPPORTUNITY_SALESPERSON_NOT_FOUND" } }));
    const user = userEvent.setup();
    renderWithClient(<OpportunityForm pipeline={PIPELINE} opportunity={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    const painel = await screen.findByRole("dialog", { name: "Nova oportunidade" });
    await preencher(user, within(painel).getByLabelText("Título"), "Teste");
    const vendedor = within(painel).getByLabelText("Vendedor");
    await waitFor(() => expect(within(vendedor).getByRole("option", { name: "Ana Souza" })).toBeInTheDocument());
    await user.selectOptions(vendedor, "v-ana");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(vendedor).toHaveAttribute("aria-invalid", "true"));
    expect(within(painel).getByText("Vendedor não encontrado ou inativo nesta empresa. Escolha um vendedor da lista.")).toBeInTheDocument();
  });
});
