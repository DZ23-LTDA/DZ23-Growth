import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { AutomationSection } from "./AutomationSection";
import { ESTAB_MATRIZ, bindSettingsApi, newSettingsFake, type FakeSettings } from "./settings-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as Parameters<typeof bindSettingsApi>[0];
let fake: FakeSettings;

const puts = () => fake.writes.filter((write) => write.method === "PUT");

function renderSection() {
  return renderFiscal(<AutomationSection establishment={{ id: ESTAB_MATRIZ, name: "Matriz" }} />, "/dashboard/configuracoes/fiscal");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newSettingsFake();
  bindSettingsApi(mockedApi, fake);
});

describe("AutomationSection — envio automático da nota (F4-I5)", () => {
  it("padrão desligado: explica o que o envio faz e não repete o aviso antigo de que a emissão automática não existe", async () => {
    renderSection();
    const section = await screen.findByRole("region", { name: "Envio automático da nota" });
    expect(await within(section).findByRole("checkbox", { name: "Enviar a nota autorizada ao cliente" })).not.toBeChecked();
    expect(within(section).getByRole("checkbox", { name: "Enviar a nota autorizada ao contador" })).not.toBeChecked();
    expect(within(section).queryByText(/emissão automática ainda não está disponível/u)).toBeNull();
  });

  it("liga o envio ao cliente e ao contador (com o e-mail) e mostra o que vai valer, com o resumo do que muda antes", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("checkbox", { name: "Enviar a nota autorizada ao cliente" }));
    await user.click(screen.getByRole("checkbox", { name: "Enviar a nota autorizada ao contador" }));
    await user.type(screen.getByLabelText("E-mail do contador"), "contadora@escritorio.com.br");
    expect(screen.getByText(/Vale só para as notas autorizadas depois de ligar/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Salvar envio automático" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Envio automático salvo");
    expect(puts()).toHaveLength(1);
    expect(puts()[0]!.path).toBe(`/api/fiscal/v2/delivery-settings/${ESTAB_MATRIZ}`);
    expect(puts()[0]!.body).toEqual({ autoSendCustomer: true, autoSendAccountant: true, accountantEmail: "contadora@escritorio.com.br" });
  });

  it("contador ligado sem e-mail válido não chama o servidor", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("checkbox", { name: "Enviar a nota autorizada ao contador" }));
    await user.click(screen.getByRole("button", { name: "Salvar envio automático" }));
    expect(await screen.findByText("Informe o e-mail do contador.")).toBeInTheDocument();
    await user.type(screen.getByLabelText("E-mail do contador"), "sem-arroba");
    await user.click(screen.getByRole("button", { name: "Salvar envio automático" }));
    expect(await screen.findByText("Esse e-mail não parece certo.")).toBeInTheDocument();
    expect(puts()).toHaveLength(0);
  });

  it("mostra a configuração que já está valendo e desde quando", async () => {
    fake.delivery.set(ESTAB_MATRIZ, { establishmentId: ESTAB_MATRIZ, autoSendCustomer: true, autoSendAccountant: false, accountantEmail: null, autoSince: "2026-12-01T12:00:00.000Z" });
    renderSection();
    expect(await screen.findByRole("checkbox", { name: "Enviar a nota autorizada ao cliente" })).toBeChecked();
    expect(screen.getByText(/Ligado desde 01\/12\/2026/u)).toBeInTheDocument();
  });

  it("quem só edita (sem aprovar) vê a configuração, mas não muda", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "approve"]] };
    renderSection();
    const customer = await screen.findByRole("checkbox", { name: "Enviar a nota autorizada ao cliente" });
    expect(customer).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Salvar envio automático" })).toBeNull();
    expect(screen.getByText(/Só quem aprova as configurações fiscais liga ou desliga o envio automático/u)).toBeInTheDocument();
  });

  it("recusa do servidor aparece como veio", async () => {
    const user = userEvent.setup();
    fake.forced.set(`PUT /api/fiscal/v2/delivery-settings/${ESTAB_MATRIZ}`, () => {
      throw apiError(422, "FISCAL_DELIVERY_SETTINGS_INVALID", "O e-mail do contador é inválido.");
    });
    renderSection();
    await user.click(await screen.findByRole("checkbox", { name: "Enviar a nota autorizada ao cliente" }));
    await user.click(screen.getByRole("button", { name: "Salvar envio automático" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("O e-mail do contador é inválido.");
    await waitFor(() => expect(screen.getByRole("button", { name: "Salvar envio automático" })).toBeEnabled());
  });

  it("sem violações de acessibilidade", async () => {
    renderSection();
    await screen.findByRole("checkbox", { name: "Enviar a nota autorizada ao cliente" });
    await expectNoAxeViolations(document.body);
  });
});
