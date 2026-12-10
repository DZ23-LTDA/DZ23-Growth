import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";

import { ConnectBankButton } from "./ConnectBankButton";
import { CONNECTION_EXPIRED } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

const mocked = apiMock(api);
const STARTED = { connectionId: "c9", url: "https://banco.example/autorizar?x=1", expiresAt: "2026-12-09T15:10:00.000Z" };

function renderButton(props: Partial<React.ComponentProps<typeof ConnectBankButton>> = {}) {
  const goTo = vi.fn();
  const view = renderWithClient(<ConnectBankButton goTo={goTo} {...props} />);
  return { ...view, goTo };
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  routeApi(mocked, { post: () => ok(STARTED), delete: () => ok({ revoked: true }) });
});

describe("Conectar banco (F3-I2, consome D3)", () => {
  it("explica o que acontece antes de ir ao banco, sem chamar nada ainda", async () => {
    renderButton();
    await userEvent.click(screen.getByRole("button", { name: "Conectar banco" }));
    const dialog = await screen.findByRole("dialog", { name: "Conectar banco" });
    expect(within(dialog).getByText(/Você vai ao site do seu banco autorizar o acesso ao extrato/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/O DZ23 só lê o extrato: não movimenta dinheiro/u)).toBeInTheDocument();
    expect(mocked.post).not.toHaveBeenCalled();
  });

  it("'Ir para o banco' começa a conexão e leva a pessoa ao endereço do banco", async () => {
    const { goTo } = renderButton();
    await userEvent.click(screen.getByRole("button", { name: "Conectar banco" }));
    const dialog = await screen.findByRole("dialog", { name: "Conectar banco" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Ir para o banco" }));
    await waitFor(() => expect(goTo).toHaveBeenCalledWith(STARTED.url));
    expect(mocked.post).toHaveBeenCalledWith("/api/finance/bank-connections", {}, expect.anything());
  });

  it("CPF do titular (e CNPJ da empresa), quando a pessoa digita, vão ao servidor só para o banco", async () => {
    const { goTo } = renderButton();
    await userEvent.click(screen.getByRole("button", { name: "Conectar banco" }));
    const dialog = await screen.findByRole("dialog", { name: "Conectar banco" });
    await userEvent.type(within(dialog).getByLabelText("CPF do titular (se o banco pedir)"), "529.982.247-25");
    await userEvent.type(within(dialog).getByLabelText("CNPJ da empresa (se o banco pedir)"), "11.222.333/0001-81");
    await userEvent.click(within(dialog).getByRole("button", { name: "Ir para o banco" }));
    await waitFor(() => expect(goTo).toHaveBeenCalled());
    expect(mocked.post).toHaveBeenCalledWith("/api/finance/bank-connections", { holder: { cpf: "529.982.247-25", cnpj: "11.222.333/0001-81" } }, expect.anything());
  });

  it("CNPJ sem CPF não envia e pede o CPF", async () => {
    const { goTo } = renderButton();
    await userEvent.click(screen.getByRole("button", { name: "Conectar banco" }));
    const dialog = await screen.findByRole("dialog", { name: "Conectar banco" });
    await userEvent.type(within(dialog).getByLabelText("CNPJ da empresa (se o banco pedir)"), "11.222.333/0001-81");
    await userEvent.click(within(dialog).getByRole("button", { name: "Ir para o banco" }));
    expect(await within(dialog).findByText("Informe também o CPF do titular.")).toBeInTheDocument();
    expect(mocked.post).not.toHaveBeenCalled();
    expect(goTo).not.toHaveBeenCalled();
  });

  it("provedor sem credencial: mostra 'Pronto, aguardando credencial' e não sai da tela", async () => {
    mocked.post.mockImplementation(async () => {
      throw apiError(503, "BANKING_NOT_CONFIGURED", "O Open Finance está pronto, aguardando credencial.");
    });
    const { goTo } = renderButton();
    await userEvent.click(screen.getByRole("button", { name: "Conectar banco" }));
    const dialog = await screen.findByRole("dialog", { name: "Conectar banco" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Ir para o banco" }));
    expect(await within(dialog).findByText("Pronto, aguardando credencial")).toBeInTheDocument();
    expect(within(dialog).getByText(/Enquanto isso, importe o extrato em OFX ou CSV/u)).toBeInTheDocument();
    expect(goTo).not.toHaveBeenCalled();
  });

  it("outro erro do servidor aparece com a mensagem dele", async () => {
    mocked.post.mockImplementation(async () => {
      throw apiError(422, "BANKING_INVALID_REQUEST", "Informe o CPF ou CNPJ do titular.");
    });
    renderButton();
    await userEvent.click(screen.getByRole("button", { name: "Conectar banco" }));
    const dialog = await screen.findByRole("dialog", { name: "Conectar banco" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Ir para o banco" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Informe o CPF ou CNPJ do titular.");
  });

  it("Reconectar: desliga a conexão vencida e abre o banco de novo", async () => {
    const { goTo } = renderButton({ label: "Reconectar", replacing: CONNECTION_EXPIRED, canDisconnect: true });
    await userEvent.click(screen.getByRole("button", { name: "Reconectar" }));
    const dialog = await screen.findByRole("dialog", { name: "Reconectar banco" });
    expect(within(dialog).getByText(/a autorização vencida é desligada/u)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Ir para o banco" }));
    await waitFor(() => expect(goTo).toHaveBeenCalledWith(STARTED.url));
    expect(mocked.delete).toHaveBeenCalledWith(`/api/finance/bank-connections/${CONNECTION_EXPIRED.id}`, expect.anything());
  });

  it("FIX-TELAS1 item 9: Reconectar cria a nova conexão primeiro e só desliga a vencida depois", async () => {
    const { goTo } = renderButton({ label: "Reconectar", replacing: CONNECTION_EXPIRED, canDisconnect: true });
    await userEvent.click(screen.getByRole("button", { name: "Reconectar" }));
    const dialog = await screen.findByRole("dialog", { name: "Reconectar banco" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Ir para o banco" }));
    await waitFor(() => expect(goTo).toHaveBeenCalledWith(STARTED.url));
    expect(mocked.post.mock.invocationCallOrder[0]!).toBeLessThan(mocked.delete.mock.invocationCallOrder[0]!);
  });

  it("FIX-TELAS1 item 9: se a nova conexão não abre, a vencida continua como está (nada é desligado)", async () => {
    mocked.post.mockImplementation(async () => {
      throw apiError(422, "BANKING_INVALID_REQUEST", "Informe o CPF ou CNPJ do titular.");
    });
    const { goTo } = renderButton({ label: "Reconectar", replacing: CONNECTION_EXPIRED, canDisconnect: true });
    await userEvent.click(screen.getByRole("button", { name: "Reconectar" }));
    const dialog = await screen.findByRole("dialog", { name: "Reconectar banco" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Ir para o banco" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Informe o CPF ou CNPJ do titular.");
    expect(mocked.delete).not.toHaveBeenCalled();
    expect(goTo).not.toHaveBeenCalled();
  });

  it("FIX-TELAS1 item 9: se desligar a vencida falha, não vai ao banco e a nova tentativa não cria outra conexão", async () => {
    mocked.delete.mockImplementationOnce(async () => {
      throw apiError(500, "INTERNAL", "Falha passageira.");
    });
    const { goTo } = renderButton({ label: "Reconectar", replacing: CONNECTION_EXPIRED, canDisconnect: true });
    await userEvent.click(screen.getByRole("button", { name: "Reconectar" }));
    const dialog = await screen.findByRole("dialog", { name: "Reconectar banco" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Ir para o banco" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/desligar a autorização vencida/u);
    expect(goTo).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Ir para o banco" }));
    await waitFor(() => expect(goTo).toHaveBeenCalledWith(STARTED.url));
    expect(mocked.post).toHaveBeenCalledTimes(1);
    expect(mocked.delete).toHaveBeenCalledTimes(2);
  });

  it("FIX-TELAS1 item 10: endereço do banco em http (fora de localhost) é recusado", async () => {
    mocked.post.mockImplementation(async () => ok({ ...STARTED, url: "http://banco.example/autorizar" }));
    const { goTo } = renderButton();
    await userEvent.click(screen.getByRole("button", { name: "Conectar banco" }));
    const dialog = await screen.findByRole("dialog", { name: "Conectar banco" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Ir para o banco" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/fora do formato esperado/u);
    expect(goTo).not.toHaveBeenCalled();
  });

  it("Reconectar sem poder desligar a antiga: manda pedir a quem administra e não chama nada", async () => {
    renderButton({ label: "Reconectar", replacing: CONNECTION_EXPIRED, canDisconnect: false });
    await userEvent.click(screen.getByRole("button", { name: "Reconectar" }));
    const dialog = await screen.findByRole("dialog", { name: "Reconectar banco" });
    expect(within(dialog).getByText(/Peça a quem administra a empresa/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Ir para o banco" })).not.toBeInTheDocument();
    expect(mocked.post).not.toHaveBeenCalled();
    expect(mocked.delete).not.toHaveBeenCalled();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    const { container } = renderButton();
    await userEvent.click(screen.getByRole("button", { name: "Conectar banco" }));
    await screen.findByRole("dialog", { name: "Conectar banco" });
    await expectNoAxeViolations(container.ownerDocument.body);
  });
});
