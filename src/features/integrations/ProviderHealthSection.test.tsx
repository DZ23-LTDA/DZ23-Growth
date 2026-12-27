import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, renderWithProviders, setViewport } from "@/test/parties";

import { ProviderHealthSection } from "./ProviderHealthSection";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const recently = new Date(Date.now() - 5 * 60_000).toISOString();

function card(id: string, name: string, mode: string, health: Record<string, unknown> | null, extra: Record<string, unknown> = {}) {
  return { id, name, group: "financeiro", mode, health, lastSuccessAt: health?.status === "ok" ? recently : null, nextAction: null, ...extra };
}

const ITEMS = [
  card("open-finance", "Open Finance (extratos dos bancos)", "sem_credencial", null, { nextAction: "Pronto, aguardando credencial do agregador." }),
  card("pix-bcb", "Pix (padrão do Banco Central)", "simulador", { status: "ok", checkedAt: recently, latencyMs: 20, message: "Token obtido." }),
  card("cartao-stripe", "Cartão em até 12x (Stripe)", "desligado", null),
  card("indices-reajuste", "Índices de reajuste (Banco Central)", "real", { status: "falha", checkedAt: recently, latencyMs: 5000, message: "Não respondeu em 5 segundos." }),
];

describe("F3-F1 — seção Financeiro e cobrança (cartão de saúde dos provedores)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    accessState.options = {};
    setViewport(1280);
  });

  it("mostra um cartão por provedor com os quatro modos, a saúde em palavras e a última verificação", async () => {
    mockedApi.get.mockResolvedValue({ success: true, data: { items: ITEMS, canCheck: true } });
    const { container } = renderWithProviders(<ProviderHealthSection />);

    expect(await screen.findByRole("heading", { name: "Financeiro e cobrança" })).toBeInTheDocument();
    const pix = await screen.findByRole("article", { name: "Pix (padrão do Banco Central)" });
    expect(within(pix).getByText("Simulador local (só teste)")).toBeInTheDocument();
    expect(within(pix).getByText("Funcionando")).toBeInTheDocument();
    expect(within(pix).getByText(/há 5 minutos/u)).toBeInTheDocument();

    const openFinance = screen.getByRole("article", { name: "Open Finance (extratos dos bancos)" });
    expect(within(openFinance).getByText("Ainda não conectado")).toBeInTheDocument();
    expect(within(openFinance).getByText("Ainda não verificado")).toBeInTheDocument();
    expect(within(openFinance).getByText("Pronto, aguardando credencial do agregador.")).toBeInTheDocument();

    expect(within(screen.getByRole("article", { name: "Cartão em até 12x (Stripe)" })).getByText("Desligado")).toBeInTheDocument();
    const bcb = screen.getByRole("article", { name: "Índices de reajuste (Banco Central)" });
    expect(within(bcb).getByText("Conectado, ainda não testado")).toBeInTheDocument();
    expect(within(bcb).getByText("Fora do ar")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Verificar agora/u })).toHaveLength(4);
    expect(mockedApi.get).toHaveBeenCalledWith("/api/integrations/providers", expect.objectContaining({ skipGlobalErrorHandler: true }));
    await expectNoAxeViolations(container);
  });

  it("Verificar agora chama o servidor e mostra o novo resultado; 429 vira aviso de espera", async () => {
    mockedApi.get.mockResolvedValue({ success: true, data: { items: ITEMS, canCheck: true } });
    const checked = card("open-finance", "Open Finance (extratos dos bancos)", "simulador", { status: "ok", checkedAt: new Date().toISOString(), latencyMs: 30, message: "O simulador respondeu." });
    mockedApi.post.mockResolvedValueOnce({ success: true, data: checked });
    renderWithProviders(<ProviderHealthSection />);

    const openFinance = await screen.findByRole("article", { name: "Open Finance (extratos dos bancos)" });
    await userEvent.click(within(openFinance).getByRole("button", { name: "Verificar agora: Open Finance (extratos dos bancos)" }));
    expect(mockedApi.post).toHaveBeenCalledWith("/api/integrations/providers/open-finance/check", undefined, expect.anything());
    await waitFor(() => expect(within(openFinance).getByText("Funcionando")).toBeInTheDocument());
    expect(within(openFinance).getByText("O simulador respondeu.")).toBeInTheDocument();

    mockedApi.post.mockRejectedValueOnce(new ApiError({ code: "rate_limited", message: "Este provedor acabou de ser verificado. Espere 50 segundos para verificar de novo.", httpStatus: 429 }));
    await userEvent.click(within(openFinance).getByRole("button", { name: /Verificar agora/u }));
    expect(await within(openFinance).findByRole("alert")).toHaveTextContent("Espere 50 segundos");
  });

  it("sem settings.edit o botão Verificar agora some (o servidor também diz canCheck: false)", async () => {
    mockedApi.get.mockResolvedValue({ success: true, data: { items: ITEMS, canCheck: false } });
    renderWithProviders(<ProviderHealthSection />);
    await screen.findByRole("article", { name: "Pix (padrão do Banco Central)" });
    expect(screen.queryByRole("button", { name: /Verificar agora/u })).not.toBeInTheDocument();

    accessState.options = { denyActions: [["settings", "edit"]] };
    mockedApi.get.mockResolvedValue({ success: true, data: { items: ITEMS, canCheck: true } });
    renderWithProviders(<ProviderHealthSection />);
    await waitFor(() => expect(screen.getAllByRole("article", { name: "Pix (padrão do Banco Central)" })).toHaveLength(2));
    expect(screen.queryByRole("button", { name: /Verificar agora/u })).not.toBeInTheDocument();
  });

  it("servidor fora: lista de reserva marcada não confirmado, sem verificar e com Tentar de novo", async () => {
    mockedApi.get.mockRejectedValue(new ApiError({ code: "network", message: "sem rede" }));
    const { container } = renderWithProviders(<ProviderHealthSection />);
    expect(await screen.findByText(/Não foi possível confirmar o estado dos provedores/u)).toBeInTheDocument();
    const articles = screen.getAllByRole("article");
    expect(articles).toHaveLength(10);
    expect(screen.getAllByText("Não confirmado").length).toBe(10);
    expect(screen.queryByText("Pronto")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Verificar agora/u })).not.toBeInTheDocument();
    mockedApi.get.mockResolvedValue({ success: true, data: { items: ITEMS, canCheck: true } });
    await userEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("article", { name: "Pix (padrão do Banco Central)" })).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("sem settings.view a seção não aparece nem chama o servidor", () => {
    accessState.options = { deny: ["settings"] };
    renderWithProviders(<ProviderHealthSection />);
    expect(screen.queryByRole("heading", { name: "Financeiro e cobrança" })).not.toBeInTheDocument();
    expect(mockedApi.get).not.toHaveBeenCalled();
  });

  it("390 px: uma coluna, sem rolagem horizontal", async () => {
    setViewport(390);
    mockedApi.get.mockResolvedValue({ success: true, data: { items: ITEMS, canCheck: true } });
    renderWithProviders(<ProviderHealthSection />);
    const grid = await screen.findByTestId("provider-health-grid");
    expect(grid.className).toMatch(/\bgrid-cols-1\b/u);
    expect(grid.className).not.toMatch(/\bmin-w-\[|w-\[\d{4}/u);
    for (const item of screen.getAllByRole("article")) expect(item.className).toMatch(/min-w-0/u);
  });
});
