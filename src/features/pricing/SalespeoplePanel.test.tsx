import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient, restoreViewport, setViewport } from "@/features/catalog/test-utils";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import { SalespeoplePanel } from "./SalespeoplePanel";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  members: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  listSalespeople: mocks.list,
  createSalesperson: mocks.create,
  updateSalesperson: mocks.update,
  deleteSalesperson: mocks.remove,
}));
vi.mock("@/services/team.service", () => ({ TeamApiClient: { list: mocks.members } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

beforeEach(() => {
  mocks.list.mockReset().mockResolvedValue([
    { id: "s1", name: "Ana Souza", userId: "u-ana", email: "ana@exemplo.com.br", defaultCommissionBp: 500, active: true },
    { id: "s2", name: "Bruno Lima", active: false },
  ]);
  mocks.members.mockReset().mockResolvedValue([
    { id: "u-ana", name: "Ana Souza", email: "ana@exemplo.com.br", role: "Vendedor", status: "Ativo" },
    { id: "u-carla", name: "Carla Dias", email: "carla@exemplo.com.br", role: "Vendedor", status: "Ativo" },
    { id: "u-convite", name: "Diego", email: "diego@exemplo.com.br", role: "Vendedor", status: "Pendente" },
  ]);
  mocks.create.mockReset();
  mocks.update.mockReset();
  mocks.remove.mockReset();
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
  setViewport(1280);
});

afterEach(() => restoreViewport());

describe("SalespeoplePanel (F2-G4)", () => {
  it("lista vendedores com o membro vinculado e a comissão padrão", async () => {
    const { container } = renderWithClient(<SalespeoplePanel canEdit />);
    const tabela = await screen.findByRole("table", { name: "Vendedores" });
    expect(within(tabela).getByText("Ana Souza")).toBeInTheDocument();
    expect(within(tabela).getByText("ana@exemplo.com.br")).toBeInTheDocument();
    expect(within(tabela).getByText("5 %")).toBeInTheDocument();
    expect(within(tabela).getByText("Sem usuário")).toBeInTheDocument();
    expect(within(tabela).getByText("Inativo")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("vincula só a membro ativo e grava com idempotência", async () => {
    mocks.create.mockResolvedValue({ id: "s3", name: "Carla Dias", userId: "u-carla", active: true });
    const user = userEvent.setup();
    renderWithClient(<SalespeoplePanel canEdit />);
    await user.click(await screen.findByRole("button", { name: "Novo vendedor" }));
    const painel = await screen.findByRole("dialog", { name: "Novo vendedor" });
    const vinculo = within(painel).getByLabelText("Usuário do sistema");
    await waitFor(() => expect(within(vinculo).getByRole("option", { name: "Carla Dias (carla@exemplo.com.br)" })).toBeInTheDocument());
    expect(within(vinculo).queryByRole("option", { name: /Diego/u })).not.toBeInTheDocument();
    await preencher(user, within(painel).getByLabelText("Nome"), "Carla Dias");
    await user.selectOptions(vinculo, "u-carla");
    await preencher(user, within(painel).getByLabelText("Comissão padrão (%)"), "4,5");
    await expectNoAxeViolations(painel);
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    const [body, key] = mocks.create.mock.calls[0];
    expect(body).toEqual({ name: "Carla Dias", userId: "u-carla", defaultCommissionBp: 450, active: true });
    expect(key).toMatch(/^vendedor_/u);
  });

  it("membro fora da empresa (422) mostra a mensagem no campo do vínculo", async () => {
    mocks.create.mockRejectedValue(new ApiError({ code: "validation", httpStatus: 422, message: "Esse usuário não é membro ativo desta empresa.", details: { serverCode: "SALESPERSON_USER_NOT_MEMBER" } }));
    const user = userEvent.setup();
    renderWithClient(<SalespeoplePanel canEdit />);
    await user.click(await screen.findByRole("button", { name: "Novo vendedor" }));
    const painel = await screen.findByRole("dialog", { name: "Novo vendedor" });
    const vinculo = within(painel).getByLabelText("Usuário do sistema");
    await waitFor(() => expect(within(vinculo).getAllByRole("option").length).toBeGreaterThan(1));
    await preencher(user, within(painel).getByLabelText("Nome"), "Carla");
    await user.selectOptions(vinculo, "u-carla");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    expect(await within(painel).findByText("Esse usuário não é membro ativo desta empresa.")).toBeInTheDocument();
    expect(vinculo).toHaveAttribute("aria-invalid", "true");
  });

  it("editar e desvincular manda null", async () => {
    mocks.update.mockResolvedValue({ id: "s1", name: "Ana Souza", active: true });
    const user = userEvent.setup();
    renderWithClient(<SalespeoplePanel canEdit />);
    const tabela = await screen.findByRole("table", { name: "Vendedores" });
    await user.click(within(tabela).getByRole("button", { name: "Editar Ana Souza" }));
    const painel = await screen.findByRole("dialog", { name: "Editar Ana Souza" });
    await user.selectOptions(within(painel).getByLabelText("Usuário do sistema"), "");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith("s1", expect.objectContaining({ userId: null })));
  });

  it("sem permissão de editar: só leitura", async () => {
    renderWithClient(<SalespeoplePanel canEdit={false} />);
    await screen.findByRole("table", { name: "Vendedores" });
    expect(screen.queryByRole("button", { name: "Novo vendedor" })).not.toBeInTheDocument();
    expect(mocks.members).not.toHaveBeenCalled();
  });
});
