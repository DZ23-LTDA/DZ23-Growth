import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";

import { PosSettingsForm } from "./PosSettingsForm";
import { apiError, fakeApi, installPosFake, makeSettings, newPosFake, renderPos, type FakePos } from "./test-utils";

/**
 * P-D7-c — Configurações › Caixa (`pos_settings`, empresa inteira): venda sem internet (com o aviso dos limites), fechamento cego e
 * o formato da etiqueta de balança. Grava com `PUT /api/pos/v2/settings` (só `pos.approve`), levando o `updatedAt` lido como
 * versão: outra pessoa gravou antes → 409 `POS_SETTINGS_STALE`.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

const mockedApi = fakeApi(api);
let server: FakePos;

describe("PosSettingsForm — Configurações › Caixa (P-D7-c)", () => {
  beforeEach(() => {
    server = newPosFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("mostra o que o servidor guardou; sem formato gravado, a etiqueta usa o padrão (preço, posições 2–6 e 8–12)", async () => {
    const { container } = renderPos(<PosSettingsForm />);
    const form = await screen.findByRole("form", { name: "Configurações do caixa" });
    expect(within(form).getByRole("checkbox", { name: "Venda sem internet" })).not.toBeChecked();
    expect(within(form).getByRole("checkbox", { name: "Fechamento cego" })).not.toBeChecked();
    expect(within(form).getByLabelText("A etiqueta traz")).toHaveValue("preco");
    expect(within(form).getByLabelText("Código do produto: começa na posição")).toHaveValue("2");
    expect(within(form).getByLabelText("Código do produto: quantos dígitos")).toHaveValue("5");
    expect(within(form).getByLabelText("Valor: começa na posição")).toHaveValue("8");
    expect(within(form).getByLabelText("Valor: quantos dígitos")).toHaveValue("5");
    await expectNoAxeViolations(container);
  });

  it("ligar a venda sem internet mostra o aviso dos limites e grava com a versão lida", async () => {
    const user = userEvent.setup();
    renderPos(<PosSettingsForm />);
    const form = await screen.findByRole("form", { name: "Configurações do caixa" });
    await user.click(within(form).getByRole("checkbox", { name: "Venda sem internet" }));
    expect(within(form).getByText(/só em dinheiro e Pix, sem desconto, por até 24 horas/u)).toBeInTheDocument();
    await user.click(within(form).getByRole("checkbox", { name: "Fechamento cego" }));
    await user.click(within(form).getByRole("button", { name: "Salvar configurações" }));
    await waitFor(() => expect(server.last("PUT", /\/api\/pos\/v2\/settings$/u)).toBeTruthy());
    const body = server.last("PUT", /\/api\/pos\/v2\/settings$/u)!.arg as Record<string, unknown>;
    expect(body).toMatchObject({ offlineSalesEnabled: true, blindClosing: true, scaleLabelFormat: null, expectedUpdatedAt: "2026-12-19T10:00:00.000Z" });
    expect(String(body.idempotencyKey).length).toBeGreaterThanOrEqual(16);
    expect(await within(form).findByRole("status")).toHaveTextContent("Configurações do caixa salvas.");
  });

  it("formato da etiqueta: peso com outras posições vai ao servidor no mesmo objeto do leitor (posição na tela = índice + 1)", async () => {
    const user = userEvent.setup();
    renderPos(<PosSettingsForm />);
    const form = await screen.findByRole("form", { name: "Configurações do caixa" });
    await user.selectOptions(within(form).getByLabelText("A etiqueta traz"), "peso");
    const valueStart = within(form).getByLabelText("Valor: começa na posição");
    await user.clear(valueStart);
    await user.type(valueStart, "9");
    const valueLength = within(form).getByLabelText("Valor: quantos dígitos");
    await user.clear(valueLength);
    await user.type(valueLength, "4");
    await user.click(within(form).getByRole("button", { name: "Salvar configurações" }));
    await waitFor(() => expect(server.last("PUT", /\/api\/pos\/v2\/settings$/u)).toBeTruthy());
    expect(server.last("PUT", /\/api\/pos\/v2\/settings$/u)!.arg).toMatchObject({
      scaleLabelFormat: { kind: "peso", codeStart: 1, codeLength: 5, valueStart: 8, valueLength: 4 },
    });
  });

  it("formato inválido (código e valor nas mesmas posições) mostra o motivo e não salva", async () => {
    const user = userEvent.setup();
    renderPos(<PosSettingsForm />);
    const form = await screen.findByRole("form", { name: "Configurações do caixa" });
    const valueStart = within(form).getByLabelText("Valor: começa na posição");
    await user.clear(valueStart);
    await user.type(valueStart, "4");
    expect(within(form).getByText("O código do produto e o valor não podem ocupar as mesmas posições. Ajuste o início ou o tamanho.")).toBeInTheDocument();
    expect(within(form).getByRole("button", { name: "Salvar configurações" })).toBeDisabled();
    await user.clear(valueStart);
    await user.type(valueStart, "12");
    expect(within(form).getByText(/tem de ficar entre a 2ª e a 12ª posição/u)).toBeInTheDocument();
  });

  it("quem não aprova no caixa vê as configurações sem poder mudar", async () => {
    mocks.access.options = { denyActions: [["pos", "approve"]] };
    renderPos(<PosSettingsForm />);
    const form = await screen.findByRole("form", { name: "Configurações do caixa" });
    expect(within(form).getByRole("checkbox", { name: "Venda sem internet" })).toBeDisabled();
    expect(within(form).queryByRole("button", { name: "Salvar configurações" })).toBeNull();
    expect(within(form).getByText("Só quem aprova no caixa muda estas configurações.")).toBeInTheDocument();
  });

  it("o servidor recusa por acesso (403): a mensagem dele aparece e nada muda na tela", async () => {
    const user = userEvent.setup();
    server.failures.push({ method: "PUT", path: /\/api\/pos\/v2\/settings$/u, error: apiError(403, "ACCESS_OWN_ONLY", "Seu perfil vê só os próprios registros: as configurações do caixa valem para a empresa inteira.") });
    renderPos(<PosSettingsForm />);
    const form = await screen.findByRole("form", { name: "Configurações do caixa" });
    await user.click(within(form).getByRole("checkbox", { name: "Fechamento cego" }));
    await user.click(within(form).getByRole("button", { name: "Salvar configurações" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("as configurações do caixa valem para a empresa inteira");
    expect(server.settings.blindClosing).toBe(false);
  });

  it("outra pessoa gravou antes (409): avisa, recarrega a versão nova e o próximo envio leva a versão nova", async () => {
    const user = userEvent.setup();
    renderPos(<PosSettingsForm />);
    const form = await screen.findByRole("form", { name: "Configurações do caixa" });
    // Outra pessoa liga a venda sem internet depois que a tela abriu.
    server.settings = makeSettings({ offlineSalesEnabled: true, updatedAt: "2026-12-19T11:00:00.000Z" });
    await user.click(within(form).getByRole("checkbox", { name: "Fechamento cego" }));
    await user.click(within(form).getByRole("button", { name: "Salvar configurações" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("As configurações do caixa mudaram");
    await user.click(within(form).getByRole("button", { name: "Recarregar" }));
    await waitFor(() => expect(within(form).getByRole("checkbox", { name: "Venda sem internet" })).toBeChecked());
    await user.click(within(form).getByRole("checkbox", { name: "Fechamento cego" }));
    await user.click(within(form).getByRole("button", { name: "Salvar configurações" }));
    await waitFor(() => expect(server.all("PUT", /\/api\/pos\/v2\/settings$/u)).toHaveLength(2));
    expect(server.last("PUT", /\/api\/pos\/v2\/settings$/u)!.arg).toMatchObject({ expectedUpdatedAt: "2026-12-19T11:00:00.000Z", offlineSalesEnabled: true, blindClosing: true });
  });
});
