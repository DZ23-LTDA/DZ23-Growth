import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DevelopersPage } from "./DevelopersPage";
import * as phases from "@/app/modules/types";

type ApiKeyFixture = {
  id: string;
  active: boolean;
  name: string;
  maskedToken: string;
  environment: string;
  permissions: string[];
  createdAt: string;
};

type WebhookFixture = {
  id: string;
  active: boolean;
};

type QueryFixture<T> = {
  data: T[] | undefined;
  isError: boolean;
  isLoading: boolean;
  error: Error | null;
};

const developerHooksState = vi.hoisted<{
  apiKeys: QueryFixture<ApiKeyFixture>;
  webhooks: QueryFixture<WebhookFixture>;
}>(() => ({
  apiKeys: {
    data: [{
      id: "key_1",
      active: true,
      name: "Teste",
      maskedToken: "dz23_test_***",
      environment: "sandbox",
      permissions: ["contacts:read"],
      createdAt: "2026-07-15T00:00:00.000Z",
    }],
    isError: false,
    isLoading: false,
    error: null as Error | null,
  },
  webhooks: {
    data: [{ id: "webhook_1", active: true }],
    isError: false,
    isLoading: false,
    error: null as Error | null,
  },
}));

const createKey = vi.hoisted(() => vi.fn());

vi.mock("@/config/runtime", () => ({
  runtime: {
    USE_REST_API: true,
    API_URL: "https://api.dz23.com.br",
  },
}));

vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({
    tenant: {
      company: { id: "company_test" },
      workspace: { id: "tenant_test" },
    },
  }),
}));

vi.mock("@/services/hooks/useDeveloper", () => ({
  useApiKeys: () => developerHooksState.apiKeys,
  useWebhooks: () => developerHooksState.webhooks,
  useApiLogs: () => ({ data: [] }),
  useApiEvents: () => ({ data: [] }),
  useCreateApiKey: () => ({ mutateAsync: createKey, isPending: false }),
  useUpdateApiKey: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useToggleApiKey: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useRevokeApiKey: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useCreateWebhook: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateWebhook: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useDeleteWebhook: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useToggleWebhook: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useTestWebhook: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useClearApiLogs: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useRecordLocalApiEvent: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useApiTester: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

describe("DevelopersPage backend contract status", () => {
  beforeEach(() => {
    developerHooksState.apiKeys = {
      data: [{
        id: "key_1",
        active: true,
        name: "Teste",
        maskedToken: "dz23_test_***",
        environment: "sandbox",
        permissions: ["contacts:read"],
        createdAt: "2026-07-15T00:00:00.000Z",
      }],
      isError: false,
      isLoading: false,
      error: null,
    };
    developerHooksState.webhooks = {
      data: [{ id: "webhook_1", active: true }],
      isError: false,
      isLoading: false,
      error: null,
    };
  });

  it("does not mark API Keys and Webhooks as pending when REST contracts exist", () => {
    render(
      <MemoryRouter>
        <DevelopersPage />
      </MemoryRouter>,
    );

    expect(screen.getByText("Backend conectado para API Keys e Webhooks")).toBeInTheDocument();
    expect(screen.getByText(/Chaves, webhooks, eventos e o testador da API pública da Sofia usam contratos reais/i)).toBeInTheDocument();
    expect(screen.getByText(/CORS da plataforma, assinatura obrigatória e retenção são administrados com segurança pelo DZ23/i)).toBeInTheDocument();
    expect(screen.queryByText("Conectores backend pendentes")).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Configuracoes" })).not.toBeInTheDocument();
    expect(screen.queryByText("Ambiente padrao")).not.toBeInTheDocument();
  });

  it("F7-FIX-K4F: leva aos pedidos de IA para conferir só quando a F7 está ligada", () => {
    const page = <MemoryRouter><DevelopersPage /></MemoryRouter>;
    const phase = vi.spyOn(phases, "isAvailable").mockReturnValue(false);
    const { rerender } = render(page);
    expect(screen.queryByRole("link", { name: "Pedidos de IA para conferir" })).not.toBeInTheDocument();
    phase.mockReturnValue(true);
    rerender(<MemoryRouter key="f7"><DevelopersPage /></MemoryRouter>);
    expect(screen.getByRole("link", { name: "Pedidos de IA para conferir" })).toHaveAttribute("href", "/dashboard/desenvolvedores/pedidos-das-ias");
    expect(phase).toHaveBeenCalledWith("F7");
    phase.mockRestore();
  });

  it("opens the requested developer tab from the URL query", () => {
    render(
      <MemoryRouter initialEntries={["/developers?tab=keys"]}>
        <DevelopersPage />
      </MemoryRouter>,
    );

    expect(screen.getByRole("tab", { name: "API Keys" })).toHaveAttribute("aria-selected", "true");
  });

  it("a chave nova abre sem nada marcado, pergunta quem vai usar e só então cria", async () => {
    createKey.mockReset().mockResolvedValue({ oneTimeToken: "SINTETICO" });
    render(<MemoryRouter initialEntries={["/developers?tab=keys"]}><DevelopersPage /></MemoryRouter>);
    expect(screen.getByRole("cell", { name: "Ver clientes e contatos" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Nova API Key" }));
    const dialog = within(await screen.findByRole("dialog"));
    for (const box of [...dialog.getAllByRole("checkbox"), ...dialog.getAllByRole("radio")]) expect(box).not.toBeChecked();
    fireEvent.change(dialog.getAllByRole("textbox")[0]!, { target: { value: "Loja SINTETICA" } });
    fireEvent.click(dialog.getByRole("checkbox", { name: "Conversar com a Sofia" }));
    fireEvent.click(dialog.getByRole("button", { name: "Criar chave" }));
    expect(createKey).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("radio", { name: /^Um sistema/ }));
    fireEvent.click(dialog.getByRole("button", { name: "Criar chave" }));
    await waitFor(() => expect(createKey).toHaveBeenCalledWith(expect.objectContaining({ usageKind: "sistema", permissions: ["sofia:message"] })));
  });

  it("normalizes the obsolete local-only settings tab to the real overview", () => {
    render(
      <MemoryRouter initialEntries={["/developers?tab=settings"]}>
        <DevelopersPage />
      </MemoryRouter>,
    );

    expect(screen.getByRole("tab", { name: "Visao geral" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByText("Contrato backend pendente")).not.toBeInTheDocument();
  });

  it("does not present API Keys as an empty real state when the backend contract fails", () => {
    developerHooksState.apiKeys = {
      data: undefined,
      isError: true,
      isLoading: false,
      error: new Error("PLATFORM_CONTRACT_UNAVAILABLE"),
    };

    render(
      <MemoryRouter initialEntries={["/developers?tab=keys"]}>
        <DevelopersPage />
      </MemoryRouter>,
    );

    expect(screen.getByText("API Keys indisponíveis")).toBeInTheDocument();
    expect(screen.queryByText("Nenhuma API Key criada ainda.")).not.toBeInTheDocument();
  });

  it("does not present Webhooks as an empty real state when the backend contract fails", () => {
    developerHooksState.webhooks = {
      data: undefined,
      isError: true,
      isLoading: false,
      error: new Error("PLATFORM_CONTRACT_UNAVAILABLE"),
    };

    render(
      <MemoryRouter initialEntries={["/developers?tab=webhooks"]}>
        <DevelopersPage />
      </MemoryRouter>,
    );

    expect(screen.getByText("Webhooks indisponíveis")).toBeInTheDocument();
    expect(screen.queryByText("Nenhum webhook configurado.")).not.toBeInTheDocument();
  });
});
