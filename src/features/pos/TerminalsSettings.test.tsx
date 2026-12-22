import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { TerminalsSettings } from "./TerminalsSettings";
import { TERMINAL, fakeApi, installPosFake, newPosFake, renderPos, type FakePos } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mockedApi = fakeApi(api);
let server: FakePos;

describe("TerminalsSettings — terminais do caixa (F5-D7)", () => {
  beforeEach(() => {
    server = newPosFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("P-D7-c: venda sem internet, fechamento cego e etiqueta de balança ficam em Configurações › Caixa (link)", async () => {
    renderPos(<TerminalsSettings />);
    await screen.findByText("Caixa 1");
    expect(screen.getByRole("link", { name: "Configurações › Caixa" })).toHaveAttribute("href", "/dashboard/configuracoes/caixa");
    expect(screen.queryByText(/quando o servidor publicar a rota/u)).toBeNull();
  });

  it("lista os terminais e cadastra um novo com chave de envio", async () => {
    const user = userEvent.setup();
    const { container } = renderPos(<TerminalsSettings />);
    expect(await screen.findByText("Caixa 1")).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole("button", { name: "Novo terminal" }));
    const form = await screen.findByRole("form", { name: "Novo terminal" });
    await user.type(within(form).getByLabelText("Nome"), "Caixa 2");
    await user.type(within(form).getByLabelText("Código"), "CX2");
    await user.click(within(form).getByRole("button", { name: "Cadastrar terminal" }));
    await waitFor(() => expect(server.last("POST", /\/api\/pos\/v2\/terminals$/u)).toBeTruthy());
    const body = server.last("POST", /\/api\/pos\/v2\/terminals$/u)!.arg as Record<string, unknown>;
    expect(body).toMatchObject({ name: "Caixa 2", code: "CX2" });
    expect(String(body.idempotencyKey).length).toBeGreaterThanOrEqual(16);
  });

  it("desativar pede confirmação e manda active=false", async () => {
    const user = userEvent.setup();
    renderPos(<TerminalsSettings />);
    await user.click(await screen.findByRole("button", { name: "Desativar Caixa 1" }));
    await user.click(await screen.findByRole("button", { name: "Desativar terminal" }));
    await waitFor(() => expect(server.last("PATCH", new RegExp(`/api/pos/v2/terminals/${TERMINAL}$`, "u"))?.arg).toEqual({ active: false }));
  });

  it("sem pos.approve: só vê a lista, sem cadastrar nem desativar", async () => {
    mocks.access.options = { denyActions: [["pos", "approve"]] };
    renderPos(<TerminalsSettings />);
    expect(await screen.findByText("Caixa 1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Novo terminal" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Desativar Caixa 1" })).toBeNull();
  });

  it("390 px: cartões, sem tabela", async () => {
    setViewport(390);
    renderPos(<TerminalsSettings />);
    await screen.findByText("Caixa 1");
    expect(document.querySelector("table")).toBeNull();
  });
});
