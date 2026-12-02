import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import { StagesEditor } from "./StagesEditor";
import { PIPELINE, STAGES } from "./test-fixtures";

const mocks = vi.hoisted(() => ({
  createStage: vi.fn(),
  updateStage: vi.fn(),
  deleteStage: vi.fn(),
  reorder: vi.fn(),
  renamePipeline: vi.fn(),
  createPipeline: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  createStage: mocks.createStage,
  updateStage: mocks.updateStage,
  deleteStage: mocks.deleteStage,
  reorderStages: mocks.reorder,
  updatePipeline: mocks.renamePipeline,
  createPipeline: mocks.createPipeline,
}));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

beforeEach(() => {
  Object.values(mocks).forEach((fn) => (typeof fn === "function" ? fn.mockReset() : undefined));
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
});

describe("StagesEditor (F2-G10)", () => {
  it("lista as etapas na ordem com tipo e chance", async () => {
    renderWithClient(<StagesEditor pipeline={PIPELINE} onClose={vi.fn()} onChanged={vi.fn()} />);
    const painel = await screen.findByRole("dialog", { name: "Etapas do funil" });
    const lista = within(painel).getByRole("list", { name: "Etapas" });
    const linhas = within(lista).getAllByRole("listitem");
    expect(linhas).toHaveLength(5);
    expect(within(linhas[0]).getByDisplayValue("Novo lead")).toBeInTheDocument();
    expect(within(linhas[3]).getByText("Ganho")).toBeInTheDocument();
    expect(within(linhas[4]).getByText("Perda")).toBeInTheDocument();
    await expectNoAxeViolations(painel);
  });

  it("renomeia etapa e ajusta a chance em pontos-base", async () => {
    mocks.updateStage.mockResolvedValue({ ...STAGES.proposta, name: "Proposta enviada", probabilityBp: 5500 });
    const onChanged = vi.fn();
    const user = userEvent.setup();
    renderWithClient(<StagesEditor pipeline={PIPELINE} onClose={vi.fn()} onChanged={onChanged} />);
    const painel = await screen.findByRole("dialog", { name: "Etapas do funil" });
    await preencher(user, within(painel).getByLabelText("Nome da etapa 3"), "Proposta enviada");
    await preencher(user, within(painel).getByLabelText("Chance (%) da etapa 3"), "55");
    await user.click(within(painel).getByRole("button", { name: "Salvar etapa 3" }));
    await waitFor(() => expect(mocks.updateStage).toHaveBeenCalledWith(STAGES.proposta.id, { name: "Proposta enviada", probabilityBp: 5500 }));
    expect(onChanged).toHaveBeenCalled();
  });

  it("subir etapa manda a ordem completa", async () => {
    mocks.reorder.mockResolvedValue(PIPELINE);
    const user = userEvent.setup();
    renderWithClient(<StagesEditor pipeline={PIPELINE} onClose={vi.fn()} onChanged={vi.fn()} />);
    const painel = await screen.findByRole("dialog", { name: "Etapas do funil" });
    await user.click(within(painel).getByRole("button", { name: "Subir Qualificado" }));
    await waitFor(() => expect(mocks.reorder).toHaveBeenCalledWith("p1", ["s-qual", "s-novo", "s-prop", "s-ganho", "s-perdido"]));
  });

  it("excluir etapa com oportunidades mostra o 409 do servidor", async () => {
    mocks.deleteStage.mockRejectedValue(new ApiError({ code: "conflict", httpStatus: 409, message: "x", details: { serverCode: "STAGE_NOT_EMPTY" } }));
    const user = userEvent.setup();
    renderWithClient(<StagesEditor pipeline={PIPELINE} onClose={vi.fn()} onChanged={vi.fn()} />);
    const painel = await screen.findByRole("dialog", { name: "Etapas do funil" });
    await user.click(within(painel).getByRole("button", { name: "Excluir Qualificado" }));
    const confirmar = await screen.findByRole("alertdialog", { name: "Excluir a etapa “Qualificado”?" });
    await user.click(within(confirmar).getByRole("button", { name: "Excluir" }));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith("Esta etapa ainda tem oportunidades. Mova as oportunidades para outra etapa antes de excluir."));
  });

  it("nova etapa aberta entra antes das etapas de fechamento", async () => {
    mocks.createStage.mockResolvedValue({ ...STAGES.proposta, id: "s-neg", name: "Negociação", position: 3, probabilityBp: 8000 });
    const user = userEvent.setup();
    renderWithClient(<StagesEditor pipeline={PIPELINE} onClose={vi.fn()} onChanged={vi.fn()} />);
    const painel = await screen.findByRole("dialog", { name: "Etapas do funil" });
    await preencher(user, within(painel).getByLabelText("Nome da nova etapa"), "Negociação");
    await preencher(user, within(painel).getByLabelText("Chance (%) da nova etapa"), "80");
    await user.click(within(painel).getByRole("button", { name: "Adicionar etapa" }));
    await waitFor(() => expect(mocks.createStage).toHaveBeenCalledWith({ pipelineId: "p1", name: "Negociação", kind: "aberta", probabilityBp: 8000, position: 3 }));
  });

  it("renomeia o funil", async () => {
    mocks.renamePipeline.mockResolvedValue({ ...PIPELINE, name: "Funil B2B" });
    const user = userEvent.setup();
    renderWithClient(<StagesEditor pipeline={PIPELINE} onClose={vi.fn()} onChanged={vi.fn()} />);
    const painel = await screen.findByRole("dialog", { name: "Etapas do funil" });
    await preencher(user, within(painel).getByLabelText("Nome do funil"), "Funil B2B");
    await user.click(within(painel).getByRole("button", { name: "Salvar nome do funil" }));
    await waitFor(() => expect(mocks.renamePipeline).toHaveBeenCalledWith("p1", { name: "Funil B2B" }));
  });
});
