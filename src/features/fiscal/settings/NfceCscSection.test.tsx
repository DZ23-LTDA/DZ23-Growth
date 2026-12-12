import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { NfceCscSection } from "./NfceCscSection";
import { CSC_VALUE, ESTAB_MATRIZ, bindSettingsApi, makeStatus, newSettingsFake, type FakeSettings } from "./settings-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as Parameters<typeof bindSettingsApi>[0];
let fake: FakeSettings;

const cscWrites = () => fake.writes.filter((write) => write.path === "/api/fiscal/v2/nfce-csc");

function renderSection() {
  return renderFiscal(<NfceCscSection establishment={{ id: ESTAB_MATRIZ, name: "Matriz" }} />, "/dashboard/configuracoes/fiscal");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newSettingsFake();
  bindSettingsApi(mockedApi, fake);
});

describe("NfceCscSection — CSC da NFC-e, campo só de escrita (F4-I5)", () => {
  it("sem CSC: pede o identificador e o código, e diz que o código nunca volta para a tela", async () => {
    renderSection();
    const section = await screen.findByRole("region", { name: "CSC da NFC-e" });
    expect(await within(section).findByText("CSC ainda não configurado para Matriz.")).toBeInTheDocument();
    expect(within(section).getByLabelText("Identificador do CSC")).toBeInTheDocument();
    expect(within(section).getByLabelText("Código CSC")).toHaveAttribute("type", "password");
    expect(within(section).getByText(/o código não volta para a tela/u)).toBeInTheDocument();
  });

  it("grava o CSC e mostra só 'configurado' e o identificador: o código nunca volta para a tela nem fica guardado", async () => {
    const user = userEvent.setup();
    const { client } = renderSection();
    await user.type(await screen.findByLabelText("Identificador do CSC"), "1");
    await user.type(screen.getByLabelText("Código CSC"), CSC_VALUE);
    await user.click(screen.getByRole("button", { name: "Salvar CSC" }));
    expect(await screen.findByRole("status")).toHaveTextContent("CSC salvo");
    expect(cscWrites()).toHaveLength(1);
    expect(cscWrites()[0]!.body).toEqual({ establishmentId: ESTAB_MATRIZ, cscId: "1", csc: CSC_VALUE });
    // Depois: situação "configurado" com o identificador público; o campo vazio; o código em lugar nenhum.
    expect(await screen.findByText(/CSC configurado \(identificador 000001\)/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Código CSC")).toHaveValue("");
    expect(document.body.innerHTML).not.toContain(CSC_VALUE);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(CSC_VALUE);
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(CSC_VALUE);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(JSON.stringify(client.getQueryCache().getAll().map((query) => query.state.data))).not.toContain(CSC_VALUE);
  });

  it("mesmo que o servidor devolvesse o código por engano, a tela nunca o mostra", async () => {
    const leaked = { configured: true as const, cscId: "000002", updatedAt: "2026-12-01T12:00:00.000Z", csc: CSC_VALUE };
    fake.statuses.set(ESTAB_MATRIZ, { ...makeStatus(), nfceCsc: leaked });
    renderSection();
    expect(await screen.findByText(/CSC configurado \(identificador 000002\)/u)).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(CSC_VALUE);
  });

  it("barra antes de chamar o servidor: identificador com letras e código fora de 16 a 36 letras e números", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.type(await screen.findByLabelText("Identificador do CSC"), "A1");
    await user.type(screen.getByLabelText("Código CSC"), "curto");
    await user.click(screen.getByRole("button", { name: "Salvar CSC" }));
    expect(await screen.findByText("Use só números, até 6 dígitos.")).toBeInTheDocument();
    expect(screen.getByText("O código tem de 16 a 36 letras e números.")).toBeInTheDocument();
    expect(cscWrites()).toHaveLength(0);
  });

  it("recusa do servidor: mostra o motivo e esvazia o código", async () => {
    const user = userEvent.setup();
    fake.forced.set("POST /api/fiscal/v2/nfce-csc", () => {
      throw apiError(422, "NFCE_CSC_INVALID", "O emissor recusou o CSC. Confira o identificador e o código na SEFAZ.");
    });
    renderSection();
    await user.type(await screen.findByLabelText("Identificador do CSC"), "1");
    await user.type(screen.getByLabelText("Código CSC"), CSC_VALUE);
    await user.click(screen.getByRole("button", { name: "Salvar CSC" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("O emissor recusou o CSC");
    expect(screen.getByLabelText("Código CSC")).toHaveValue("");
    expect(document.body.innerHTML).not.toContain(CSC_VALUE);
  });

  it("o servidor responde sem o identificador do CSC: mostra o erro com a próxima ação, sem dar como gravado", async () => {
    const user = userEvent.setup();
    fake.forced.set("POST /api/fiscal/v2/nfce-csc", () => ({ success: true, data: { configured: true } }));
    renderSection();
    await user.type(await screen.findByLabelText("Identificador do CSC"), "1");
    await user.type(screen.getByLabelText("Código CSC"), CSC_VALUE);
    await user.click(screen.getByRole("button", { name: "Salvar CSC" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/não confirmou/u);
    expect(alert).toHaveTextContent(/confira.*lista.*tente de novo/iu);
    expect(screen.queryByRole("status")).toBeNull();
  });
  it("sem permissão de editar: vê a situação, mas não o formulário", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "edit"]] };
    renderSection();
    expect(await screen.findByText("CSC ainda não configurado para Matriz.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Código CSC")).toBeNull();
  });

  it("sem violações de acessibilidade", async () => {
    renderSection();
    await screen.findByLabelText("Código CSC");
    await expectNoAxeViolations(document.body);
  });
});
