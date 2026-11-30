import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "@/stores/authStore";

const navigate = vi.fn();
const completeOperationalOnboarding = vi.fn();
const createDeploymentPlan = vi.fn();
const reviewDeploymentPlan = vi.fn();

vi.mock("react-router", async () => {
  const actual = await vi.importActual<typeof import("react-router")>("react-router");
  return { ...actual, useNavigate: () => navigate };
});

vi.mock("@/config/runtime", () => ({
  runtime: { USE_REST_API: true },
}));

vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({
    tenant: {
      company: { id: "company-1", name: "Empresa Original" },
    },
  }),
}));

vi.mock("@/services/operational-onboarding.service", () => ({
  OperationalOnboardingApiClient: {
    plan: (...args: unknown[]) => createDeploymentPlan(...args),
    review: (...args: unknown[]) => reviewDeploymentPlan(...args),
    complete: (...args: unknown[]) => completeOperationalOnboarding(...args),
  },
}));

vi.mock("@/hooks/usePageTitle", () => ({
  usePageTitle: vi.fn(),
}));

vi.mock("@/components/forms/CnpjLookupField", () => ({
  CnpjLookupField: ({ id, value, onChange, onResolved }: { id?: string; value?: string; onChange?: (value: string) => void; onResolved?: (value: Record<string, string>) => void }) => <div><input id={id} value={value} onChange={(event) => onChange?.(event.target.value)} /><button type="button" onClick={() => onResolved?.({ cnpj: "12345678000190", razaoSocial: "Empresa Razão Social", nomeFantasia: "Empresa Consultada", telefone: "1133334444", cep: "01310100", logradouro: "Avenida Paulista", numero: "1000", bairro: "Bela Vista", municipio: "São Paulo", uf: "SP" })}>Consultar CNPJ</button></div>,
}));

vi.mock("@/components/forms/CepLookupField", () => ({
  CepLookupField: ({ id, value, onChange, onResolved }: { id?: string; value?: string; onChange?: (value: string) => void; onResolved?: (value: Record<string, string>) => void }) => <div><input id={id} value={value} onChange={(event) => onChange?.(event.target.value)} /><button type="button" onClick={() => onResolved?.({ cep: "01001000", street: "Praça da Sé", neighborhood: "Sé", city: "São Paulo", state: "SP" })}>Consultar CEP</button></div>,
}));

import { OnboardingPage } from "./OnboardingPage";

describe("OnboardingPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    completeOperationalOnboarding.mockResolvedValue({
      completed: true,
      completedAt: "2026-07-25T12:00:00.000Z",
      onboardingRequired: false,
      nextRoute: null,
      activatedModules: ["crm", "whatsapp", "calendar"],
      unavailableModules: [],
      nichePackage: { id: "servicos", version: 1, familyName: "Serviços", variationName: "Serviços" },
    });
    createDeploymentPlan.mockResolvedValue({
      id: "dp_1234567890abcdef12345678",
      rulesVersion: "2026-09-05.1",
      status: "DRAFT",
      inputHash: "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
      industryPack: { id: "servicos", version: "1.0.0", familyName: "Serviços", variationName: "Serviços" },
      recommendedModules: ["contacts", "crm", "calendar", "contracts"],
      requiredModules: ["contacts"], optionalModules: [], dependencies: { calendar: ["contacts"] },
      defaultRoles: ["owner", "manager", "operator"], menuComposition: ["contacts", "crm", "calendar"],
      dashboardComposition: ["crm", "calendar"], automations: ["customer-follow-up"],
      recommendedIntegrations: ["whatsapp-provider", "payment-provider"],
      configurationSteps: ["company-profile", "connect:whatsapp-provider", "configure:crm"],
      sofiaKnowledge: [], sofiaTools: [],
    });
    reviewDeploymentPlan.mockResolvedValue({ id: "dp_1234567890abcdef12345678", status: "DRAFT" });
    act(() => {
      useAuthStore.getState().clear();
    });
  });

  it("persists the actual company profile, settings and workspace preferences", async () => {
    render(<MemoryRouter><OnboardingPage /></MemoryRouter>);

    const companyName = screen.getByLabelText("Nome da empresa *");
    fireEvent.change(companyName, { target: { value: "Empresa Real" } });
    fireEvent.change(screen.getByLabelText("Telefone"), { target: { value: "11999999999" } });
    fireEvent.change(screen.getByLabelText("Site"), { target: { value: "https://empresa.example" } });
    fireEvent.change(screen.getByLabelText("CNPJ"), { target: { value: "12345678000190" } });
    fireEvent.change(screen.getByLabelText("CEP"), { target: { value: "01001000" } });

    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    fireEvent.click(screen.getByRole("button", { name: /^Serviços Atende/ }));
    fireEvent.change(screen.getByLabelText("O que sua empresa vende ou faz?"), { target: { value: "Manutenção de equipamentos" } });
    fireEvent.click(screen.getByText("2 a 5 pessoas"));
    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    fireEvent.click(await screen.findByRole("button", { name: "Salvar e conectar WhatsApp" }));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/dashboard/whatsapp"));
    expect(completeOperationalOnboarding).toHaveBeenCalledWith({ companyName: "Empresa Real", businessType: "servicos", settings: { cnpj: "12345678000190", segment: "Serviços", phone: "11999999999", website: "https://empresa.example", address: "CEP 01001000", businessHours: "Seg-Sex 09h-18h" }, requestedModules: [], wantsSofia: true, offeringDescription: "Manutenção de equipamentos", teamSize: "2-5", channels: ["WhatsApp"], billingMethods: ["PIX"], attendance: "hibrido", hours: "Seg-Sex 09h-18h", deploymentPlanId: "dp_1234567890abcdef12345678" });
    expect(completeOperationalOnboarding).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().onboardingRequired).toBe(false);
  });

  it("preenche o cadastro automaticamente a partir do CNPJ e mantém os dados editáveis", () => {
    render(<MemoryRouter><OnboardingPage /></MemoryRouter>);

    fireEvent.click(screen.getByRole("button", { name: "Consultar CNPJ" }));

    expect(screen.getByLabelText("Nome da empresa *")).toHaveValue("Empresa Consultada");
    expect(screen.getByLabelText("Telefone")).toHaveValue("1133334444");
    expect(screen.getByLabelText("CEP")).toHaveValue("01310100");
    expect(screen.getByLabelText("Endereço")).toHaveValue("Avenida Paulista, 1000 · Bela Vista · São Paulo · SP");

    fireEvent.change(screen.getByLabelText("Endereço"), { target: { value: "Endereço corrigido pelo usuário" } });
    expect(screen.getByLabelText("Endereço")).toHaveValue("Endereço corrigido pelo usuário");
  });

  it("does not claim that Sofia is active before the backend confirms the channel", async () => {
    render(<MemoryRouter><OnboardingPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    fireEvent.click(screen.getByRole("button", { name: /^Comércio Vende/ }));
    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    expect(await screen.findByText(/não ativa a Sofia automaticamente/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Salvar e conectar WhatsApp" })).toBeInTheDocument();
  });

  it("does not advance while the company name is empty", () => {
    render(<MemoryRouter><OnboardingPage /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText("Nome da empresa *"), { target: { value: " " } });
    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    expect(screen.getByText("Dados da empresa")).toBeInTheDocument();
    expect(completeOperationalOnboarding).not.toHaveBeenCalled();
  });

  it("does not offer a skip action while onboarding is mandatory", () => {
    act(() => {
      useAuthStore.getState().setOnboardingState({
        onboardingRequired: true,
        nextRoute: "/onboarding",
      });
    });

    render(<MemoryRouter><OnboardingPage /></MemoryRouter>);

    expect(screen.queryByRole("button", { name: "Pular configuração" })).not.toBeInTheDocument();
    expect(screen.getByText("Configuração obrigatória do primeiro acesso")).toBeInTheDocument();
  });

  it("submits the idempotent completion only once during repeated finish clicks", async () => {
    let releaseCompletion: (() => void) | undefined;
    completeOperationalOnboarding.mockImplementation(() => new Promise((resolve) => {
      releaseCompletion = () => resolve({
        completed: true,
        completedAt: "2026-07-25T12:00:00.000Z",
        onboardingRequired: false,
        nextRoute: null,
        activatedModules: ["crm", "whatsapp", "calendar"],
        unavailableModules: [],
      });
    }));

    render(<MemoryRouter><OnboardingPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    fireEvent.click(screen.getByRole("button", { name: /^Comércio Vende/ }));
    for (let index = 0; index < 3; index += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    }
    const finish = await screen.findByRole("button", { name: "Salvar e conectar WhatsApp" });
    fireEvent.click(finish);
    fireEvent.click(finish);

    await waitFor(() => expect(completeOperationalOnboarding).toHaveBeenCalledTimes(1));
    releaseCompletion?.();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/dashboard/whatsapp"));
  });

  it("oferece só os três perfis neutros do ERP", () => {
    render(<MemoryRouter><OnboardingPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));

    const niches = screen.getAllByRole("button", { pressed: false }).map((button) => button.querySelector("span")?.textContent);
    expect(niches).toEqual(["Serviços", "Comércio", "Serviços e comércio"]);
    expect(screen.queryByText("Qual opção descreve melhor seu negócio?")).not.toBeInTheDocument();
  });

  it.each([
    [/^Serviços Atende/, "servicos", "Serviços"],
    [/^Comércio Vende/, "comercio", "Comércio"],
    [/^Serviços e comércio Presta/, "servicos_e_comercio", "Serviços e comércio"],
  ])("envia o businessType do perfil escolhido", async (niche, businessType, segment) => {
    render(<MemoryRouter><OnboardingPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    fireEvent.click(screen.getByRole("button", { name: niche }));
    for (let index = 0; index < 3; index += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    }

    await waitFor(() => expect(createDeploymentPlan).toHaveBeenCalledTimes(1));
    expect(createDeploymentPlan).toHaveBeenCalledWith(expect.objectContaining({ businessType, settings: expect.objectContaining({ segment }) }));
  });

  it("não avança sem escolher o perfil do negócio", () => {
    render(<MemoryRouter><OnboardingPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));
    fireEvent.click(screen.getByRole("button", { name: "Próximo" }));

    expect(screen.getByText("Conte como sua empresa trabalha")).toBeInTheDocument();
    expect(createDeploymentPlan).not.toHaveBeenCalled();
  });

  // F0-B7 (DEC-44): os canais de atendimento oferecidos são só os da v1 (WhatsApp e Chat).
  it("F0-B7: não oferece Telefone como canal de atendimento", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const source = readFileSync(resolve(__dirname, "OnboardingPage.tsx"), "utf8");
    expect(source).toMatch(/const CHANNELS = \["WhatsApp", "Chat"\] as const;/u);
  });
});
