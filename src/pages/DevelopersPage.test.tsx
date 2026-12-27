import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DevelopersPage } from "./DevelopersPage";
import { ApiError } from "@/lib/http/ApiError";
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
const updateKey = vi.hoisted(() => vi.fn());
const rotateKey = vi.hoisted(() => vi.fn());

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
  useUpdateApiKey: () => ({ mutateAsync: updateKey, isPending: false }),
  useRotateApiKey: () => ({ mutateAsync: rotateKey, isPending: false }),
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

    expect(screen.getByText("Suas chaves e avisos ficam guardados no servidor")).toBeInTheDocument();
    expect(screen.getByText(/Cada empresa vê só o que é dela e o que se faz aqui fica no histórico de ações/i)).toBeInTheDocument();
    expect(screen.getByText(/A proteção do acesso, a assinatura dos avisos e o tempo de guarda são cuidados pelo DZ23/i)).toBeInTheDocument();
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

    expect(screen.getByRole("tab", { name: "Chaves de integração" })).toHaveAttribute("aria-selected", "true");
  });

  it("a chave nova abre sem nada marcado, pergunta quem vai usar e só então cria", async () => {
    createKey.mockReset().mockResolvedValue({ oneTimeToken: "SINTETICO" });
    render(<MemoryRouter initialEntries={["/developers?tab=keys"]}><DevelopersPage /></MemoryRouter>);
    expect(screen.getByRole("cell", { name: "Ver clientes e contatos" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Nova chave de integração" }));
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

  describe("mudar o que a chave pode e gerar novo segredo", () => {
    beforeEach(() => {
      updateKey.mockReset().mockResolvedValue({});
      rotateKey.mockReset().mockResolvedValue("SEGREDO-NOVO-SINTETICO");
    });
    const open = () => render(<MemoryRouter initialEntries={["/developers?tab=keys"]}><DevelopersPage /></MemoryRouter>);
    const dialog = async (name: string) => within(await screen.findByRole("dialog", { name }));

    it("gerar novo segredo: avisa antes, só troca com a confirmação e mostra o novo uma vez só", async () => {
      open();
      fireEvent.click(screen.getByRole("button", { name: "Gerar novo segredo de Teste" }));
      const ask = await dialog("Gerar novo segredo?");
      expect(ask.getByText(/O segredo antigo para de valer na hora/)).toBeInTheDocument();
      expect(ask.getByText(/Quem usa esta chave precisa trocar pelo novo/)).toBeInTheDocument();
      expect(rotateKey).not.toHaveBeenCalled();
      fireEvent.click(ask.getByRole("button", { name: "Gerar novo segredo" }));
      const shown = await dialog("Salve esta chave agora");
      expect(rotateKey).toHaveBeenCalledExactlyOnceWith("key_1");
      expect(shown.getByText("SEGREDO-NOVO-SINTETICO")).toBeInTheDocument();
      fireEvent.click(shown.getByRole("button", { name: "Já salvei" }));
      await waitFor(() => expect(screen.queryByText("SEGREDO-NOVO-SINTETICO")).not.toBeInTheDocument());
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("cancelar ou falhar não mostra segredo nenhum", async () => {
      open();
      fireEvent.click(screen.getByRole("button", { name: "Gerar novo segredo de Teste" }));
      fireEvent.click((await dialog("Gerar novo segredo?")).getByRole("button", { name: "Cancelar" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(rotateKey).not.toHaveBeenCalled();
      rotateKey.mockRejectedValueOnce(new ApiError({ code: "server", message: "Falha SINTETICA", httpStatus: 500 }));
      fireEvent.click(screen.getByRole("button", { name: "Gerar novo segredo de Teste" }));
      const ask = await dialog("Gerar novo segredo?");
      fireEvent.click(ask.getByRole("button", { name: "Gerar novo segredo" }));
      expect(await ask.findByRole("alert")).toHaveTextContent("Falha SINTETICA");
      expect(screen.queryByText("Salve esta chave agora")).not.toBeInTheDocument();
    });

    it("quem tem o segredo muda o que a chave pode direto", async () => {
      open();
      fireEvent.click(screen.getByRole("button", { name: "Mudar o que Teste pode fazer" }));
      const edit = await dialog("O que esta chave pode fazer");
      expect(edit.getByRole("checkbox", { name: "Ver clientes e contatos" })).toBeChecked();
      fireEvent.click(edit.getByRole("checkbox", { name: "Conversar com a Sofia" }));
      fireEvent.click(edit.getByRole("button", { name: "Salvar" }));
      await waitFor(() => expect(updateKey).toHaveBeenCalledExactlyOnceWith({ id: "key_1", patch: { permissions: ["contacts:read", "sofia:message"] } }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(rotateKey).not.toHaveBeenCalled();
    });

    it("mudança recusada leva ao novo segredo e depois volta com as marcas da pessoa", async () => {
      updateKey.mockRejectedValueOnce(new ApiError({ code: "conflict", httpStatus: 409, message: "SINTETICO", details: { serverCode: "DEVELOPER_API_KEY_ROTATE_REQUIRED" } }));
      open();
      fireEvent.click(screen.getByRole("button", { name: "Mudar o que Teste pode fazer" }));
      const edit = await dialog("O que esta chave pode fazer");
      fireEvent.click(edit.getByRole("checkbox", { name: "Conversar com a Sofia" }));
      fireEvent.click(edit.getByRole("button", { name: "Salvar" }));
      const ask = await dialog("Gerar novo segredo?");
      expect(ask.getByText(/O segredo desta chave está com outra pessoa/)).toBeInTheDocument();
      expect(rotateKey).not.toHaveBeenCalled();
      fireEvent.click(ask.getByRole("button", { name: "Gerar novo segredo" }));
      fireEvent.click((await dialog("Salve esta chave agora")).getByRole("button", { name: "Já salvei" }));
      const again = await dialog("O que esta chave pode fazer");
      expect(again.getByRole("checkbox", { name: "Conversar com a Sofia" })).toBeChecked();
      fireEvent.click(again.getByRole("button", { name: "Salvar" }));
      await waitFor(() => expect(updateKey).toHaveBeenCalledTimes(2));
      expect(updateKey).toHaveBeenLastCalledWith({ id: "key_1", patch: { permissions: ["contacts:read", "sofia:message"] } });
    });

    it("outra recusa fica na janela, sem oferecer troca de segredo", async () => {
      updateKey.mockRejectedValueOnce(new ApiError({ code: "forbidden", httpStatus: 403, message: "Peça a quem administra a empresa." }));
      open();
      fireEvent.click(screen.getByRole("button", { name: "Mudar o que Teste pode fazer" }));
      const edit = await dialog("O que esta chave pode fazer");
      fireEvent.click(edit.getByRole("checkbox", { name: "Conversar com a Sofia" }));
      fireEvent.click(edit.getByRole("button", { name: "Salvar" }));
      expect(await edit.findByRole("alert")).toHaveTextContent("Peça a quem administra a empresa.");
      expect(screen.queryByText("Gerar novo segredo?")).not.toBeInTheDocument();
    });
  });

  it("normalizes the obsolete local-only settings tab to the real overview", () => {
    render(
      <MemoryRouter initialEntries={["/developers?tab=settings"]}>
        <DevelopersPage />
      </MemoryRouter>,
    );

    expect(screen.getByRole("tab", { name: "Visão geral" })).toHaveAttribute("aria-selected", "true");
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

    expect(screen.getByText("Chaves de integração indisponíveis")).toBeInTheDocument();
    expect(screen.queryByText("Nenhuma chave de integração criada ainda.")).not.toBeInTheDocument();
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
