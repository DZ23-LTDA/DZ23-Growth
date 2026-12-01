import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BillingApiClient, type BillingPlanDto } from "@/services/billing/billing-api-client";
import { LandingPage } from "./LandingPage";
import { LegalPage } from "./LegalPage";
import { PricingPage } from "./PricingPage";

/**
 * F1-B5 (A22): o canônico de preços é /precos, uma página própria; /#precos só
 * rola dentro da landing. Toda página pública começa com um skip-link que leva
 * ao conteúdo principal (WCAG 2.4.1).
 */

vi.mock("@/services/billing/billing-api-client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/billing/billing-api-client")>();
  return { ...original, BillingApiClient: { ...original.BillingApiClient, listPlans: vi.fn() } };
});

vi.mock("@/lib/api", () => ({ apiRequest: vi.fn() }));

function backendPlan(code: BillingPlanDto["code"], monthly: number): BillingPlanDto {
  return {
    id: `plan-${code}`,
    code,
    name: code,
    status: "active",
    checkout: { provider: "stripe", monthly: true, sixMonth: true, yearly: true },
    prices: { monthly, sixMonth: monthly * 5, yearly: monthly * 9 },
    limits: {},
    permissions: [],
    createdAt: "2026-11-28T00:00:00.000Z",
    updatedAt: "2026-11-28T00:00:00.000Z",
  };
}

function expectSkipLinkToMain(container: HTMLElement) {
  const skip = container.querySelector<HTMLAnchorElement>('a[href="#conteudo"]');
  expect(skip, "skip-link ausente").not.toBeNull();
  expect(skip!.textContent).toMatch(/pular para o conteúdo/iu);
  // É o primeiro elemento focável da página: o primeiro Tab cai nele.
  expect(container.querySelector("a[href], button")).toBe(skip);
  const alvo = container.querySelector("#conteudo");
  expect(alvo?.tagName).toBe("MAIN");
  expect(alvo).toHaveAttribute("tabindex", "-1");
}

describe("site público (F1-B5)", () => {
  beforeEach(() => {
    vi.mocked(BillingApiClient.listPlans).mockResolvedValue([
      backendPlan("starter", 1234),
      backendPlan("professional", 2345),
      backendPlan("business", 3456),
      backendPlan("enterprise", 4567),
    ]);
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a landing tem skip-link para o conteúdo", async () => {
    const { container } = render(<MemoryRouter><LandingPage /></MemoryRouter>);
    expectSkipLinkToMain(container);
    await screen.findAllByText("R$ 12,34");
  });

  it("o link 'Preços' do topo aponta para /precos", async () => {
    render(<MemoryRouter><LandingPage /></MemoryRouter>);
    const banner = screen.getByRole("banner");
    const links = within(banner).getAllByRole("link", { name: "Preços" });
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(link).toHaveAttribute("href", "/precos");
    await screen.findAllByText("R$ 12,34");
  });

  it("a landing mantém a seção #precos para rolar dentro da própria página", async () => {
    render(<MemoryRouter><LandingPage /></MemoryRouter>);
    expect(document.getElementById("precos")).not.toBeNull();
    await screen.findAllByText("R$ 12,34");
  });

  it("/precos é uma página própria com título, skip-link e o preço publicado pela API", async () => {
    const { container } = render(<MemoryRouter initialEntries={["/precos"]}><PricingPage /></MemoryRouter>);

    expectSkipLinkToMain(container);
    const main = screen.getByRole("main");
    expect(within(main).getByRole("heading", { level: 1 })).toHaveTextContent(/planos/iu);
    expect(await within(main).findByText("R$ 12,34")).toBeInTheDocument();
    expect(within(main).getByText("R$ 45,67")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /voltar ao início|página inicial/iu })).toHaveAttribute("href", "/");
    expect(document.title).toBe("Planos e preços — DZ23");
  });

  it("/precos não repete preço escrito à mão quando a API falha", async () => {
    vi.mocked(BillingApiClient.listPlans).mockRejectedValue(new Error("network"));
    render(<MemoryRouter initialEntries={["/precos"]}><PricingPage /></MemoryRouter>);

    const main = screen.getByRole("main");
    expect((await within(main).findAllByText("Preços indisponíveis no momento")).length).toBeGreaterThan(0);
    // DEC-67: a faixa de faturamento ("até R$ 81 mil/ano") é metadado da matriz, não preço.
    expect(main.querySelectorAll("[data-plan-revenue-band]")).toHaveLength(4);
    const semFaixa = main.cloneNode(true) as HTMLElement;
    semFaixa.querySelectorAll("[data-plan-revenue-band]").forEach((node) => node.remove());
    expect(semFaixa.textContent ?? "").not.toMatch(/R\$\s*\d/u);
  });

  it("/precos guarda o estado neutro dos quatro planos durante a captura do pré-render", () => {
    vi.stubGlobal("__DZ23_PRERENDER_CAPTURE__", true);
    vi.mocked(BillingApiClient.listPlans).mockClear();

    render(<MemoryRouter initialEntries={["/precos"]}><PricingPage /></MemoryRouter>);

    expect(BillingApiClient.listPlans).not.toHaveBeenCalled();
    expect(screen.getAllByText("Carregando planos")).toHaveLength(4);
    expect(screen.queryByText("Pagamento indisponível")).not.toBeInTheDocument();
  });

  it.each(["/termos", "/privacidade", "/excluir-conta"])("%s tem skip-link para o conteúdo", (rota) => {
    const { container } = render(<MemoryRouter initialEntries={[rota]}><LegalPage /></MemoryRouter>);
    expectSkipLinkToMain(container);
  });
});
