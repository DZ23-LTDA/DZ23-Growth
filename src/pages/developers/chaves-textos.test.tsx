import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiKeysSection } from "@/components/settings/ApiKeysSection";
import { DevelopersPage } from "@/pages/DevelopersPage";
import { expectNoAxeViolations } from "@/test/axe";

const createKey = vi.hoisted(() => vi.fn());
const createWebhook = vi.hoisted(() => vi.fn());
const mode = vi.hoisted(() => ({ rest: true }));

vi.mock("@/config/runtime", () => ({
  runtime: {
    get USE_REST_API() { return mode.rest; },
    API_URL: "https://api.dz23.com.br",
  },
}));

vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "empresa" }, workspace: { id: "area" } } }),
}));

vi.mock("@/services/hooks/useDeveloper", () => {
  const idle = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false });
  const key = { id: "k1", active: true, name: "Loja", maskedToken: "dz23_live_***", environment: "production", usageKind: "sistema", permissions: ["contacts:read"], createdAt: "2026-07-15T00:00:00.000Z" };
  const hook = { id: "w1", active: true, name: "Aviso", url: "https://exemplo.test/h", events: ["contact.created"], environment: "sandbox" };
  return {
    useApiKeys: () => ({ data: [key, { ...key, id: "k2", name: "Robô", environment: "sandbox" }], isError: false, isLoading: false, error: null }),
    useWebhooks: () => ({ data: [hook], isError: false, isLoading: false, error: null }),
    useApiLogs: () => ({ data: [] }),
    useApiEvents: () => ({ data: [{ name: "contact.created", description: "Contato criado", module: "CRM" }] }),
    useCreateApiKey: () => ({ mutateAsync: createKey, isPending: false }),
    useUpdateApiKey: idle, useRotateApiKey: idle, useToggleApiKey: idle, useRevokeApiKey: idle,
    useCreateWebhook: () => ({ mutateAsync: createWebhook, isPending: false }), useUpdateWebhook: idle, useDeleteWebhook: idle, useToggleWebhook: idle,
    useTestWebhook: idle, useClearApiLogs: idle, useRecordLocalApiEvent: idle, useApiTester: idle,
  };
});

const open = (tab?: string) => render(<MemoryRouter initialEntries={[tab ? `/developers?tab=${tab}` : "/developers"]}><DevelopersPage /></MemoryRouter>);
const newKeyDialog = async () => {
  open("keys");
  fireEvent.click(screen.getByRole("button", { name: "Nova chave de integração" }));
  return within(await screen.findByRole("dialog", { name: "Nova chave de integração" }));
};

// O seletor do Radix usa estas duas funções, que o jsdom não traz.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = () => false;

beforeEach(() => { mode.rest = true; createKey.mockReset().mockResolvedValue({ oneTimeToken: "SINTETICO" }); createWebhook.mockReset().mockResolvedValue({}); });

describe("PEND-279: a tela de chaves fala a língua de quem usa", () => {
  it("cabeçalho, aviso, contadores e abas sem termo técnico", () => {
    open();
    expect(screen.getByText("Suas chaves e avisos ficam guardados no servidor")).toBeInTheDocument();
    expect(screen.getByText(/Cada empresa vê só o que é dela e o que se faz aqui fica no histórico de ações/)).toBeInTheDocument();
    for (const stat of ["Chaves ativas", "Pedidos hoje", "Pedidos com erro", "Último aviso enviado"]) expect(screen.getByText(stat)).toBeInTheDocument();
    for (const tab of ["Visão geral", "Chaves de integração", "Registros", "Documentação"]) expect(screen.getByRole("tab", { name: tab })).toBeInTheDocument();
    expect(screen.getByText("Gerencie chaves de integração, webhooks, eventos e teste a ligação de outros programas com o DZ23.")).toBeInTheDocument();
    expect(screen.getByText(/Crie chaves de integração, marcando o que cada uma pode fazer/)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/sandbox|backend|production|API Keys?\b/i);
  });

  it("modo de demonstração diz que nada vale de verdade", () => {
    mode.rest = false;
    open();
    expect(screen.getByText("Modo de demonstração")).toBeInTheDocument();
    expect(screen.getByText(/Nada aqui vale de verdade/)).toBeInTheDocument();
  });

  it("a lista mostra Dados reais e Teste, e o botão de revogar tem nome", () => {
    open("keys");
    expect(screen.getByRole("columnheader", { name: "Tipo" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Chave" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "Dados reais" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "Teste" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Revogar a chave Loja" })).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/production|sandbox/);
  });

  it("cada campo tem rótulo ligado a ele", async () => {
    const dialog = await newKeyDialog();
    expect(dialog.getByRole("textbox", { name: "Nome da integração" })).toBeInTheDocument();
    expect(dialog.getByRole("textbox", { name: "Descrição (opcional)" })).toBeInTheDocument();
    expect(dialog.getByRole("combobox", { name: "Tipo de chave" })).toBeInTheDocument();
    expect(dialog.getByLabelText("Vale até (opcional)")).toHaveAttribute("type", "date");
    expect(dialog.getByRole("textbox", { name: "Endereços de internet (IP) liberados (opcional)" })).toHaveAccessibleDescription(/Separe por vírgula/);
    expect(dialog.getByRole("group", { name: "O que ela pode fazer" })).toBeInTheDocument();
  });

  it("lista e janela de chave nova sem violação de acessibilidade", async () => {
    await newKeyDialog();
    await expectNoAxeViolations(document.body);
  });

  it("já vem em Dados reais e cria a chave assim", async () => {
    const dialog = await newKeyDialog();
    const kind = dialog.getByRole("combobox", { name: "Tipo de chave" });
    expect(kind).toHaveTextContent("Dados reais");
    expect(kind).toHaveAccessibleDescription(/Em uma empresa marcada como empresa de teste, ela é recusada/);
    fireEvent.change(dialog.getByRole("textbox", { name: "Nome da integração" }), { target: { value: "Loja" } });
    fireEvent.click(dialog.getByRole("radio", { name: /^Um sistema/ }));
    fireEvent.click(dialog.getByRole("checkbox", { name: "Conversar com a Sofia" }));
    fireEvent.click(dialog.getByRole("button", { name: "Criar chave" }));
    await waitFor(() => expect(createKey).toHaveBeenCalledWith(expect.objectContaining({ environment: "production" })));
  });

  it("ao escolher Teste, avisa antes de criar que empresa de verdade recusa", async () => {
    const dialog = await newKeyDialog();
    fireEvent.keyDown(dialog.getByRole("combobox", { name: "Tipo de chave" }), { key: "ArrowDown" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Teste" }), { key: "Enter" });
    expect(await dialog.findByRole("alert")).toHaveTextContent("Em uma empresa de verdade, tudo o que o programa pedir com ela é recusado.");
    expect(createKey).not.toHaveBeenCalled();
  });

  it("aviso automático novo já vem em Dados reais; ao escolher Teste, diz que ele não recebe os avisos do dia a dia", async () => {
    open("webhooks");
    fireEvent.click(screen.getByRole("button", { name: "Novo webhook" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Novo webhook" }));
    const kind = dialog.getByRole("combobox", { name: "Tipo" });
    expect(kind).toHaveTextContent("Dados reais");
    fireEvent.change(dialog.getByRole("textbox", { name: "Nome" }), { target: { value: "Loja" } });
    fireEvent.change(dialog.getByRole("textbox", { name: "URL do endpoint" }), { target: { value: "https://exemplo.test/h" } });
    fireEvent.keyDown(kind, { key: "ArrowDown" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Teste" }), { key: "Enter" });
    expect(await dialog.findByRole("alert")).toHaveTextContent("só recebe o que você enviar à mão");
    fireEvent.keyDown(kind, { key: "ArrowDown" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Dados reais" }), { key: "Enter" });
    await waitFor(() => expect(dialog.queryByRole("alert")).not.toBeInTheDocument());
    fireEvent.click(dialog.getByRole("button", { name: /Criar/ }));
    await waitFor(() => expect(createWebhook).toHaveBeenCalledWith(expect.objectContaining({ environment: "production" })));
  });

  it("as outras abas também não usam a palavra Sandbox", () => {
    for (const tab of ["docs", "events", "tester"]) {
      const view = open(tab);
      expect(document.body).not.toHaveTextContent("Sandbox");
      view.unmount();
    }
  });

  it("os seletores e botões só com ícone das outras abas têm nome", () => {
    const events = open("events");
    expect(screen.getByRole("combobox", { name: "Tipo de evento de teste" })).toHaveTextContent("Teste");
    events.unmount();
    const tester = open("tester");
    expect(screen.getByRole("combobox", { name: "Tipo de chave" })).toBeInTheDocument();
    expect(screen.getByLabelText("Chave de integração")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("Corpo do pedido (JSON)")).toBeInTheDocument();
    tester.unmount();
    const logs = open("logs");
    expect(screen.getByRole("combobox", { name: "Filtrar por tipo" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Filtrar por resultado" })).toBeInTheDocument();
    logs.unmount();
    open("webhooks");
    expect(screen.getByRole("button", { name: "Testar Aviso" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Excluir Aviso" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Novo webhook" }));
    expect(screen.getByRole("textbox", { name: "URL do endpoint" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Tipo" })).toHaveTextContent("Dados reais");
    expect(screen.getByRole("group", { name: "Eventos assinados" })).toBeInTheDocument();
  });

  it("no modo de demonstração, Configurações usa as mesmas palavras", () => {
    mode.rest = false;
    render(<ApiKeysSection />);
    expect(screen.getByRole("heading", { name: "Chaves de integração" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Nova chave" }));
    expect(screen.getByRole("dialog", { name: "Nova chave de integração" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Nome" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "O que ela pode fazer" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Administração" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Cobrança" })).toBeInTheDocument();
  });
});
