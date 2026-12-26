import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, makeParty, ok, renderWithProviders } from "@/test/parties";
import { makeSubjectRequest } from "@/test/privacy";

import { AnonymizeDialog } from "./AnonymizeDialog";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const mockedApi = apiMock(api);
const PARTY = makeParty();
const REQUEST = makeSubjectRequest({ type: "anonimizacao", protocol: "LGPD-2026-000123" });

function renderDialog() {
  const onOpenChange = vi.fn();
  const onDone = vi.fn();
  const view = renderWithProviders(
    <AnonymizeDialog open onOpenChange={onOpenChange} party={PARTY} request={REQUEST} onDone={onDone} />,
  );
  return { ...view, onOpenChange, onDone };
}

describe("AnonymizeDialog — confirmação forte (F2-H4)", () => {
  beforeEach(() => {
    for (const fn of Object.values(mockedApi)) fn.mockReset();
  });

  it("mostra o que será apagado e o que a lei manda guardar, e avisa que é irreversível", async () => {
    renderDialog();
    const dialog = await screen.findByRole("alertdialog", { name: /Anonimizar Maria Souza/u });
    expect(within(dialog).getByText(/começa com \+ e o código do país/u)).toBeInTheDocument();
    const erased = within(dialog).getByRole("list", { name: "O que será apagado" });
    expect(erased).toHaveTextContent("endereços");
    expect(erased).toHaveTextContent("telefones");
    expect(erased).toHaveTextContent("consultas de crédito");
    expect(within(dialog).getByRole("list", { name: "O que a lei manda guardar" })).toHaveTextContent(/5 anos/u);
    expect(dialog).toHaveTextContent(/não pode ser desfeita/u);
  });

  it("confirmação exige o protocolo exato: parecido não libera, exato libera", async () => {
    const user = userEvent.setup();
    renderDialog();
    const confirm = await screen.findByRole("button", { name: "Anonimizar definitivamente" });
    const input = screen.getByLabelText(/Digite o protocolo LGPD-2026-000123/u);
    expect(confirm).toBeDisabled();
    await user.type(input, "LGPD-2026-00012");
    expect(confirm).toBeDisabled();
    await user.clear(input);
    await user.type(input, "lgpd-2026-000123");
    expect(confirm).toBeDisabled();
    await user.clear(input);
    await user.type(input, " LGPD-2026-000123 ");
    expect(confirm).toBeEnabled();
    expect(mockedApi.post).not.toHaveBeenCalled();
  });

  it("409 de título em aberto mostra \"Há valores em aberto. Quite ou cancele antes.\" e não fecha", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockRejectedValue(apiError(409, "PARTY_HAS_OPEN_RECEIVABLES", "Há valores em aberto. Quite ou cancele antes de anonimizar.", { openReceivables: 1 }));
    const { onOpenChange, onDone } = renderDialog();
    await user.type(await screen.findByLabelText(/Digite o protocolo/u), "LGPD-2026-000123");
    await user.click(screen.getByRole("button", { name: "Anonimizar definitivamente" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Há valores em aberto. Quite ou cancele antes.");
    expect(mockedApi.post).toHaveBeenCalledWith(`/api/parties/${PARTY.id}/anonymize`, { requestId: REQUEST.id, confirm: true }, expect.anything());
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(onDone).not.toHaveBeenCalled();
  });

  it("F2-FIX12: 409 de contrato recorrente ativo mostra os números e o que fazer, e não fecha", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockRejectedValue(apiError(409, "PARTY_HAS_ACTIVE_CONTRACTS", "Há contratos recorrentes ativos deste cliente. Encerre os contratos antes de anonimizar.", { contracts: [12, 15] }));
    const { onOpenChange, onDone } = renderDialog();
    await user.type(await screen.findByLabelText(/Digite o protocolo/u), "LGPD-2026-000123");
    await user.click(screen.getByRole("button", { name: "Anonimizar definitivamente" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Há contratos recorrentes ativos deste cliente (nº 12 e 15). Encerre os contratos antes de anonimizar.");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(onDone).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Anonimizar definitivamente" })).toBeEnabled();
  });

  it("sucesso: mostra o resultado (apagado e guardado até) e avisa quem abriu", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockResolvedValue(ok({
      party: { id: PARTY.id, name: "Titular anonimizado LGPD-2026-000123", anonymizedAt: "2026-12-02T12:00:00.000Z", retentionUntil: "2031-12-31" },
      request: { ...REQUEST, status: "concluido" },
      erased: ["endereços", "contatos"],
      retained: ["nome e documento ligados a 1 venda(s)/pedido(s) e 1 conta(s) a receber, até 2031-12-31 (guarda fiscal e contábil de 5 anos)"],
      retention: { count: 2 },
      cleared: { addresses: 1, contacts: 0, creditChecks: 0, importRows: 0, opportunities: 0, refreshedSearch: 1 },
    }));
    const { onDone } = renderDialog();
    await user.type(await screen.findByLabelText(/Digite o protocolo/u), "LGPD-2026-000123");
    await user.click(screen.getByRole("button", { name: "Anonimizar definitivamente" }));
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("Titular anonimizado LGPD-2026-000123");
    expect(status).toHaveTextContent("31/12/2031");
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("clique duplo não dispara duas anonimizações", async () => {
    const user = userEvent.setup();
    let release: (value: unknown) => void = () => {};
    mockedApi.post.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    renderDialog();
    await user.type(await screen.findByLabelText(/Digite o protocolo/u), "LGPD-2026-000123");
    const confirm = screen.getByRole("button", { name: "Anonimizar definitivamente" });
    await user.dblClick(confirm);
    expect(mockedApi.post).toHaveBeenCalledTimes(1);
    release(ok({ party: { id: PARTY.id, name: "Titular anonimizado LGPD-2026-000123", anonymizedAt: "x", retentionUntil: null }, erased: [], retained: [] }));
    await waitFor(() => expect(screen.getByRole("status")).toBeInTheDocument());
  });

  it("sem violações de acessibilidade (axe)", async () => {
    renderDialog();
    const dialog = await screen.findByRole("alertdialog");
    await expectNoAxeViolations(dialog);
  });
});
