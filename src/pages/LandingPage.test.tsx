import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLANS_CATALOG } from "@/features/billing/catalog";
import { BillingApiClient, type BillingPlanDto } from "@/services/billing/billing-api-client";
import { LandingPage } from "./LandingPage";
import { planCtaAccessibleLabel, publicPlanHighlights } from "./landing-pricing";
import { apiRequest } from "@/lib/api";

vi.mock("@/services/billing/billing-api-client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/billing/billing-api-client")>();
  return { ...original, BillingApiClient: { ...original.BillingApiClient, listPlans: vi.fn() } };
});

vi.mock("@/lib/api", () => ({ apiRequest: vi.fn() }));

const starterPlan: BillingPlanDto = {
  id: "plan-starter",
  code: "starter",
  name: "Starter",
  status: "active",
  checkout: { provider: "none", monthly: true, yearly: true },
  limits: { users: 2, companies: 1, whatsappNumbers: 1, fiscalDocumentsPerMonth: 50, sofiaMessagesPerMonth: 100, storageGb: 5 },
  permissions: [],
  createdAt: "2026-07-27T00:00:00.000Z",
  updatedAt: "2026-07-27T00:00:00.000Z",
};

describe("LandingPage", () => {
  beforeEach(() => {
    vi.mocked(BillingApiClient.listPlans).mockResolvedValue([starterPlan]);
    vi.mocked(apiRequest).mockResolvedValue({ data: { answer: "Sim. O módulo de oficina reúne clientes, veículos, ordens de serviço e estoque." } });
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));
  });

  it("derives public plan limits from the production billing contract", () => {
    const starter = PLANS_CATALOG.find((plan) => plan.id === "starter");
    expect(starter).toBeDefined();
    expect(publicPlanHighlights(starter!, starterPlan)).toEqual([
      "2 usuários",
      "1 empresa",
      "1 número de WhatsApp",
      "50 notas fiscais/mês",
      "100 mensagens da Sofia/mês",
    ]);
  });

  it("keeps billing outside the initial render path until pricing is near the viewport", async () => {
    let notifyIntersection: IntersectionObserverCallback | undefined;
    const disconnect = vi.fn();
    const observe = vi.fn();

    class TestIntersectionObserver {
      readonly root = null;
      readonly rootMargin = "700px 0px";
      readonly thresholds = [0];

      constructor(callback: IntersectionObserverCallback) {
        notifyIntersection = callback;
      }

      disconnect = disconnect;
      observe = observe;
      takeRecords = vi.fn(() => []);
      unobserve = vi.fn();
    }

    vi.stubGlobal("IntersectionObserver", TestIntersectionObserver);
    vi.mocked(BillingApiClient.listPlans).mockClear();

    render(<MemoryRouter><LandingPage /></MemoryRouter>);

    expect(observe).toHaveBeenCalledOnce();
    expect(BillingApiClient.listPlans).not.toHaveBeenCalled();

    await act(async () => {
      notifyIntersection?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });

    await waitFor(() => expect(BillingApiClient.listPlans).toHaveBeenCalledOnce());
    expect(disconnect).toHaveBeenCalled();
  });

  it("labels checkout verification as pending until the billing API responds", async () => {
    let resolvePlans!: (plans: BillingPlanDto[]) => void;
    vi.mocked(BillingApiClient.listPlans).mockReturnValue(new Promise((resolve) => { resolvePlans = resolve; }));
    render(<MemoryRouter><LandingPage /></MemoryRouter>);

    expect(screen.getAllByText("Carregando planos")).toHaveLength(4);
    expect(screen.queryByText("Pagamento indisponível")).not.toBeInTheDocument();

    await act(async () => {
      resolvePlans([{ ...starterPlan, checkout: { provider: "stripe", monthly: true, yearly: true } }]);
    });
    expect(await screen.findByRole("link", { name: "Testar grátis por 14 dias" })).toBeInTheDocument();
  });

  it("keeps the neutral billing placeholder during the ephemeral prerender capture", async () => {
    vi.stubGlobal("__DZ23_PRERENDER_CAPTURE__", true);
    vi.mocked(BillingApiClient.listPlans).mockClear();

    render(<MemoryRouter><LandingPage /></MemoryRouter>);
    await act(async () => {
      await Promise.resolve();
    });

    expect(BillingApiClient.listPlans).not.toHaveBeenCalled();
    expect(screen.getAllByText("Carregando planos")).toHaveLength(4);
    expect(screen.queryByText("Pagamento indisponível")).not.toBeInTheDocument();
  });

  it("loads checkout availability after a bounded delay when intersection is never reported", async () => {
    vi.useFakeTimers();
    const disconnect = vi.fn();

    class DormantIntersectionObserver {
      readonly root = null;
      readonly rootMargin = "700px 0px";
      readonly thresholds = [0];
      constructor(_callback: IntersectionObserverCallback) {}
      disconnect = disconnect;
      observe = vi.fn();
      takeRecords = vi.fn(() => []);
      unobserve = vi.fn();
    }

    vi.stubGlobal("IntersectionObserver", DormantIntersectionObserver);
    vi.mocked(BillingApiClient.listPlans).mockClear();

    render(<MemoryRouter><LandingPage /></MemoryRouter>);
    expect(BillingApiClient.listPlans).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });

    expect(BillingApiClient.listPlans).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalled();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("renders the updated hero copy and the official Sofia mascot", async () => {
    const { container } = render(
      <MemoryRouter>
        <LandingPage />
      </MemoryRouter>,
    );

    expect(
      screen.getByRole("heading", { name: /atenda, venda e cobre sem esforço/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/uma plataforma para CRM, WhatsApp, PDV e financeiro/i),
    ).toBeInTheDocument();

    const sofiaMedia = document.querySelectorAll(
      'img[src*="/assets/sofia/"], video[src*="/assets/sofia/"]',
    );
    expect(sofiaMedia.length).toBeGreaterThan(0);
    expect(container.querySelector("#sofia-headset")).not.toBeInTheDocument();
    expect(screen.getByText("Exemplo visual. No painel autenticado, a decisão real fica registrada na trilha de auditoria.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Aprovar" })).not.toBeInTheDocument();
    expect(await screen.findByText("2 usuários")).toBeInTheDocument();
  });

  it("exposes the mobile navigation state to assistive technology", async () => {
    render(<MemoryRouter><LandingPage /></MemoryRouter>);

    const user = userEvent.setup();
    const openButton = screen.getByRole("button", { name: "Abrir menu" });
    expect(openButton).toHaveAttribute("aria-expanded", "false");
    expect(openButton).toHaveAttribute("aria-controls", "landing-mobile-menu");

    await user.click(openButton);

    expect(screen.getByRole("button", { name: "Fechar menu" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("navigation", { name: "Navegação móvel" })).toBeInTheDocument();
  });

  it("offers a real assisted sales path when Enterprise has no automatic price", async () => {
    render(<MemoryRouter><LandingPage /></MemoryRouter>);

    const enterpriseCta = await screen.findByRole("link", { name: "Agendar demonstração" });
    expect(enterpriseCta).toHaveAttribute("href", expect.stringContaining("wa.me/5561981003000"));
    // Sem o Enterprise na resposta da API não há preço dele na tela (A01):
    // o valor vem só de GET /api/billing/plans, nunca do catálogo.
    expect(screen.queryByText("R$ 219,90")).not.toBeInTheDocument();
    expect(screen.getAllByText("Preço indisponível").length).toBeGreaterThan(0);
    expect(screen.getByText(/implantação, limites e SLA definidos com sua empresa/i)).toBeInTheDocument();
  });

  it("gives each paid checkout link a destination-specific accessible name", async () => {
    const professional = PLANS_CATALOG.find((plan) => plan.id === "professional");
    const business = PLANS_CATALOG.find((plan) => plan.id === "business");

    expect(planCtaAccessibleLabel(professional!)).toBe("Assinar plano Profissional");
    expect(planCtaAccessibleLabel(business!)).toBe("Assinar plano Business");
  });

  it("apresenta o ERP para serviços e comércio, sem vitrine de nichos", async () => {
    render(<MemoryRouter><LandingPage /></MemoryRouter>);

    expect(screen.getByRole("heading", { name: "ERP para empresas de serviços e comércio" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Serviços e comércio" })).toBeInTheDocument();
    for (const niche of ["Academia", "Clínica", "Oficina", "Imobiliária", "Crédito / Factoring", "Loja de Celulares"]) {
      expect(screen.queryByRole("heading", { name: niche })).not.toBeInTheDocument();
    }
    // F0-D9 (A26): a seção de preços carrega os planos depois do primeiro render; o teste espera
    // a carga terminar em vez de deixar a atualização pendente (aviso de act).
    expect(await screen.findByText("2 usuários")).toBeInTheDocument();
  });

  it("publishes the verified company identity and official channels", async () => {
    render(<MemoryRouter><LandingPage /></MemoryRouter>);

    expect(screen.getByText("LEANDRO MARCOS PRADO LTDA")).toBeInTheDocument();
    expect(screen.getByText("CNPJ: 64.339.333/0001-22")).toBeInTheDocument();
    expect(screen.getByText(/Águas Lindas de Goiás/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Instagram" })).toHaveAttribute("href", "https://www.instagram.com/dz23_oficial/");
    expect(await screen.findByText("2 usuários")).toBeInTheDocument();
  });

  it("lets visitors get guidance from Sofia and continue with context on WhatsApp", async () => {
    render(<MemoryRouter><LandingPage /></MemoryRouter>);
    const user = userEvent.setup();

    const trigger = screen.getByRole("button", { name: "Fale com a Sofia" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger);

    expect(screen.getByRole("dialog", { name: "Atendimento comercial da Sofia" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Serve para meu negócio?" }));
    expect(screen.getByText(/ERP para empresas de serviços e comércio. Todos os módulos já vêm ativos/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /continuar no WhatsApp/i })).toHaveAttribute("href", expect.stringContaining("wa.me/5561981003000"));
  });

  it("answers a free-form commercial question through the server-side Sofia endpoint", async () => {
    render(<MemoryRouter><LandingPage /></MemoryRouter>);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Fale com a Sofia" }));
    await user.type(screen.getByLabelText("Digite sua dúvida para a Sofia"), "Serve para uma oficina?");
    await user.click(screen.getByRole("button", { name: "Enviar dúvida para a Sofia" }));

    expect(apiRequest).toHaveBeenCalledWith("/api/public/marketing/sofia", expect.objectContaining({
      method: "POST",
      skipAuth: true,
      body: { message: "Serve para uma oficina?", history: [] },
    }));
    expect(await screen.findByText(/módulo de oficina reúne clientes/i)).toBeInTheDocument();
  });
});
