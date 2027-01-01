/**
 * F1-F1 — cadastro com CNPJ e ramo sugerido pelo CNAE.
 *
 * O campo de CNPJ é o real (`CnpjLookupField`); só a chamada ao backend (`lookupCnpj`) é falsa.
 * Risco 4 do plano: CNPJ que a base pública não conhece (404, alfanumérico novo, recém-aberto),
 * empresa baixada e provedor fora do ar ou lento. Em todos esses casos o cadastro segue em modo
 * manual, com mensagem clara e ramo escolhido na mão — a tela nunca trava.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "@/stores/authStore";
import { expectNoAxeViolations } from "@/test/axe";
import type { CnpjLookupResult } from "@/types/publicApis";

const navigate = vi.fn();
const completeOperationalOnboarding = vi.fn();
const createDeploymentPlan = vi.fn();
const reviewDeploymentPlan = vi.fn();
const updateSettings = vi.fn();
const lookupCnpj = vi.fn();
const createAdditionalCompany = vi.fn();
const switchTenant = vi.fn<(companyId: string) => Promise<void>>();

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
    switchTenant: (companyId: string) => switchTenant(companyId),
  }),
}));

vi.mock("@/services/operational-onboarding.service", () => ({
  OperationalOnboardingApiClient: {
    plan: (...args: unknown[]) => createDeploymentPlan(...args),
    review: (...args: unknown[]) => reviewDeploymentPlan(...args),
    complete: (...args: unknown[]) => completeOperationalOnboarding(...args),
  },
}));

vi.mock("@/services/company-settings.service", () => ({
  CompanySettingsApiClient: {
    update: (...args: unknown[]) => updateSettings(...args),
  },
}));

vi.mock("@/services/additional-company.service", () => ({
  AdditionalCompanyApiClient: {
    create: (...args: unknown[]) => createAdditionalCompany(...args),
  },
}));

vi.mock("@/services/public-apis/cnpj.service", () => ({
  lookupCnpj: (...args: unknown[]) => lookupCnpj(...args),
}));

vi.mock("@/hooks/usePageTitle", () => ({
  usePageTitle: vi.fn(),
}));

vi.mock("@/components/forms/CepLookupField", () => ({
  CepLookupField: ({ id, value, onChange }: { id?: string; value?: string; onChange?: (value: string) => void }) => (
    <input id={id} value={value} onChange={(event) => onChange?.(event.target.value)} />
  ),
}));

import { OnboardingPage } from "./OnboardingPage";

const DEPLOYMENT_PLAN = {
  id: "dp_1234567890abcdef12345678",
  rulesVersion: "2026-09-05.1",
  status: "DRAFT",
  inputHash: "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
  industryPack: { id: "comercio", version: "1.0.0", familyName: "Comércio", variationName: "Comércio" },
  recommendedModules: ["contacts", "products"],
  requiredModules: ["contacts"], optionalModules: [], dependencies: {},
  defaultRoles: ["owner"], menuComposition: ["contacts"], dashboardComposition: ["contacts"],
  automations: [], recommendedIntegrations: [], configurationSteps: ["company-profile"],
  sofiaKnowledge: [], sofiaTools: [],
};

const COMPLETION = {
  completed: true,
  completedAt: "2026-12-01T12:00:00.000Z",
  onboardingRequired: false,
  nextRoute: null,
  activationStatus: "profile_complete",
  activatedModules: ["contacts", "products"],
  unavailableModules: [],
  nichePackage: { id: "comercio", version: 1, familyName: "Comércio", variationName: "Comércio" },
};

function minimercado(overrides: Partial<CnpjLookupResult> = {}): CnpjLookupResult {
  return {
    cnpj: "11222333000181",
    razaoSocial: "Mercadinho Bom Preço Ltda",
    nomeFantasia: "Mercadinho Bom Preço",
    situacao: "ATIVA",
    telefone: "1133334444",
    logradouro: "Rua das Flores",
    numero: "100",
    bairro: "Centro",
    municipio: "São Paulo",
    codigoMunicipioIbge: "3550308",
    uf: "SP",
    cep: "01001000",
    cnaePrimary: { code: "4712100", description: "Comércio varejista de mercadorias em geral - minimercados" },
    cnaeSecondary: [{ code: "4721102", description: "Padaria e confeitaria com predominância de revenda" }],
    legalNature: "Sociedade Empresária Limitada",
    naturezaJuridica: "Sociedade Empresária Limitada",
    taxRegimeHint: "simples",
    branchSuggestion: {
      branch: "comercio",
      subtype: "alimentacao_varejo",
      confidence: "alta",
      reason: "CNAE 4712-1/00 — comércio varejista de alimentos",
    },
    provider: "dz23",
    ...overrides,
  };
}

function renderPage(initialEntry = "/onboarding") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <OnboardingPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function typeCnpj(value: string) {
  fireEvent.change(screen.getByLabelText("CNPJ"), { target: { value } });
}

function searchCnpj() {
  fireEvent.click(screen.getByRole("button", { name: "Buscar dados pelo CNPJ" }));
}

function continueStep() {
  fireEvent.click(screen.getByRole("button", { name: "Continuar" }));
}

async function finish() {
  const button = await screen.findByRole("button", { name: "Concluir e ir para o Início" });
  await act(async () => {
    fireEvent.click(button);
  });
}

function chooseManualBranch(branch: RegExp, subtype?: RegExp) {
  fireEvent.click(screen.getByRole("radio", { name: branch }));
  if (subtype) fireEvent.click(screen.getByRole("radio", { name: subtype }));
}

describe("OnboardingPage (F1-F1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createDeploymentPlan.mockResolvedValue(DEPLOYMENT_PLAN);
    reviewDeploymentPlan.mockResolvedValue(DEPLOYMENT_PLAN);
    completeOperationalOnboarding.mockResolvedValue(COMPLETION);
    updateSettings.mockResolvedValue({ tenantId: "tenant-1", companyId: "company-1" });
    lookupCnpj.mockResolvedValue(minimercado());
    act(() => {
      useAuthStore.getState().clear();
    });
  });

  it("CNPJ com CNAE 4712 preenche o cadastro e sugere Comércio · Minimercado com o motivo", async () => {
    renderPage();
    typeCnpj("11.222.333/0001-81");
    searchCnpj();

    await waitFor(() => expect(screen.getByLabelText("Razão social")).toHaveValue("Mercadinho Bom Preço Ltda"));
    expect(screen.getByLabelText("Nome da empresa *")).toHaveValue("Mercadinho Bom Preço");
    expect(screen.getByLabelText("Endereço")).toHaveValue("Rua das Flores, 100 · Centro · São Paulo · SP");
    expect(screen.getByText(/4712-1\/00 — Comércio varejista de mercadorias em geral/)).toBeInTheDocument();
    expect(screen.getByText(/Sociedade Empresária Limitada/)).toBeInTheDocument();
    expect(screen.getByText("Regime sugerido: Simples Nacional — confirme com seu contador")).toBeInTheDocument();
    expect(lookupCnpj).toHaveBeenCalledWith("11222333000181");

    continueStep();

    expect(await screen.findByRole("heading", { name: "Seu ramo" })).toBeInTheDocument();
    const suggestion = screen.getByRole("region", { name: /Sugestão para a sua empresa/ });
    expect(suggestion).toHaveTextContent("Sugerimos Comércio · Minimercado porque o CNAE principal é 4712-1/00");
    expect(suggestion).toHaveTextContent("CNAE 4712-1/00 — comércio varejista de alimentos");
    expect(screen.getByRole("heading", { name: "Como fica para Comércio" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Confirmar" }));
    await finish();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/dashboard"));
    expect(updateSettings).toHaveBeenCalledWith("company-1", expect.objectContaining({
      cnpj: "11.222.333/0001-81",
      legalName: "Mercadinho Bom Preço Ltda",
      tradeName: "Mercadinho Bom Preço",
      cnae: "4712100",
      legalNature: "Sociedade Empresária Limitada",
      businessBranch: "comercio",
      businessSubtype: "alimentacao_varejo",
      branchSource: "cnae",
      postalCode: "01001000",
      city: "São Paulo",
      state: "SP",
      municipalityCode: "3550308",
    }));
    expect(createDeploymentPlan).toHaveBeenCalledWith(expect.objectContaining({ companyName: "Mercadinho Bom Preço", businessType: "comercio" }));
    expect(completeOperationalOnboarding).toHaveBeenCalledWith(expect.objectContaining({
      businessType: "comercio",
      deploymentPlanId: DEPLOYMENT_PLAN.id,
      settings: expect.objectContaining({ cnpj: "11.222.333/0001-81" }),
    }));
    expect(useAuthStore.getState().onboardingRequired).toBe(false);
  });

  it("'Escolher outro ramo' e salvar grava branchSource manual", async () => {
    renderPage();
    typeCnpj("11222333000181");
    searchCnpj();
    await screen.findByText(/Dados encontrados/);
    continueStep();

    fireEvent.click(await screen.findByRole("button", { name: "Escolher outro ramo" }));
    chooseManualBranch(/^Serviços/, /^Assistência técnica/);
    expect(screen.getByRole("heading", { name: "Como fica para Serviços" })).toBeInTheDocument();
    continueStep();
    await finish();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/dashboard"));
    expect(updateSettings).toHaveBeenCalledWith("company-1", expect.objectContaining({
      businessBranch: "servicos",
      businessSubtype: "assistencia_tecnica",
      branchSource: "manual",
    }));
    expect(createDeploymentPlan).toHaveBeenCalledWith(expect.objectContaining({ businessType: "servicos" }));
  });

  it("consulta 404 mostra 'Preencha os dados', mantém o formulário editável e segue no modo manual", async () => {
    lookupCnpj.mockRejectedValue(new Error("Não encontramos este CNPJ na base pública. Preencha os dados."));
    renderPage();
    typeCnpj("11222333000181");
    searchCnpj();

    const alert = await screen.findByRole("status", { name: "Situação da consulta do CNPJ" });
    await waitFor(() => expect(alert).toHaveTextContent(/Preencha os dados/));
    expect(alert).toHaveTextContent(/escolha o ramo na próxima etapa/);
    const cnpjInput = screen.getByLabelText("CNPJ");
    expect(cnpjInput).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Nome da empresa *"), { target: { value: "Loja Nova" } });
    expect(screen.getByLabelText("Nome da empresa *")).toHaveValue("Loja Nova");
    fireEvent.change(screen.getByLabelText("Razão social"), { target: { value: "Loja Nova Ltda" } });

    continueStep();
    expect(await screen.findByText(/Não conseguimos sugerir um ramo/)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /Sugestão para a sua empresa/ })).not.toBeInTheDocument();
    chooseManualBranch(/^Comércio$/, /^Loja \/ varejo/);
    continueStep();
    await finish();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/dashboard"));
    expect(updateSettings).toHaveBeenCalledWith("company-1", expect.objectContaining({
      cnpj: "11.222.333/0001-81",
      legalName: "Loja Nova Ltda",
      businessBranch: "comercio",
      businessSubtype: "varejo",
      branchSource: "manual",
    }));
  });

  it("CNPJ alfanumérico chega normalizado à consulta e, desconhecido da base, segue em modo manual", async () => {
    lookupCnpj.mockRejectedValue(new Error("Não encontramos este CNPJ na base pública. Preencha os dados."));
    renderPage();
    typeCnpj("12.abc.345/01de-35");
    searchCnpj();

    await waitFor(() => expect(lookupCnpj).toHaveBeenCalledWith("12ABC34501DE35"));
    expect(await screen.findByText(/Preencha os dados/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Nome da empresa *"), { target: { value: "Startup Alfa" } });
    continueStep();
    chooseManualBranch(/^Serviços/, /^Serviços profissionais/);
    continueStep();
    await finish();

    await waitFor(() => expect(updateSettings).toHaveBeenCalledWith("company-1", expect.objectContaining({
      cnpj: "12.ABC.345/01DE-35",
      businessBranch: "servicos",
      branchSource: "manual",
    })));
    expect(completeOperationalOnboarding).toHaveBeenCalledWith(expect.objectContaining({
      settings: expect.objectContaining({ cnpj: "12.ABC.345/01DE-35" }),
    }));
  });

  it("provedor fora do ar (504) mostra a mensagem do servidor e não trava o cadastro", async () => {
    lookupCnpj.mockRejectedValue(new Error("A base pública de CNPJ demorou para responder. Preencha os dados."));
    renderPage();
    typeCnpj("11222333000181");
    searchCnpj();

    expect(await screen.findByText(/demorou para responder/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Buscar dados pelo CNPJ" })).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Nome da empresa *"), { target: { value: "Oficina do Zé" } });
    continueStep();
    expect(await screen.findByRole("heading", { name: "Seu ramo" })).toBeInTheDocument();
    expect(screen.getByText(/Não conseguimos sugerir um ramo/)).toBeInTheDocument();
  });

  it("provedor lento: com a consulta ainda em andamento, dá para continuar e escolher o ramo na mão", async () => {
    lookupCnpj.mockImplementation(() => new Promise(() => undefined));
    renderPage();
    typeCnpj("11222333000181");
    searchCnpj();

    expect(await screen.findByText(/Consultando a base pública/)).toBeInTheDocument();
    expect(screen.getByText(/pode continuar preenchendo/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Nome da empresa *"), { target: { value: "Mercado Lento" } });
    expect(screen.getByLabelText("Nome da empresa *")).toHaveValue("Mercado Lento");
    expect(screen.getByRole("button", { name: "Continuar" })).toBeEnabled();

    continueStep();
    expect(await screen.findByRole("heading", { name: "Seu ramo" })).toBeInTheDocument();
    chooseManualBranch(/^Indústria/, /^Fabricação/);
    continueStep();
    await finish();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/dashboard"));
    expect(updateSettings).toHaveBeenCalledWith("company-1", expect.objectContaining({
      businessBranch: "industria",
      businessSubtype: "fabricacao_leve",
      branchSource: "manual",
    }));
  });

  it("empresa baixada: avisa a situação e o cadastro continua normalmente", async () => {
    lookupCnpj.mockResolvedValue(minimercado({ situacao: "BAIXADA" }));
    renderPage();
    typeCnpj("11222333000181");
    searchCnpj();

    expect(await screen.findByText(/A base pública mostra este CNPJ como BAIXADA/)).toBeInTheDocument();
    continueStep();
    expect(await screen.findByRole("region", { name: /Sugestão para a sua empresa/ })).toBeInTheDocument();
  });

  it("CNAE sem sugestão (agro) leva à escolha manual com a mesma prévia", async () => {
    lookupCnpj.mockResolvedValue(minimercado({
      cnaePrimary: { code: "0111301", description: "Cultivo de arroz" },
      cnaeSecondary: [],
      branchSuggestion: null,
    }));
    renderPage();
    typeCnpj("11222333000181");
    searchCnpj();
    await screen.findByText(/0111-3\/01 — Cultivo de arroz/);
    continueStep();

    expect(await screen.findByText(/Não conseguimos sugerir um ramo/)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Como fica para/ })).not.toBeInTheDocument();
    chooseManualBranch(/^Comércio e serviços/);
    expect(screen.getByRole("heading", { name: "Como fica para Comércio e serviços" })).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Tipo de negócio" })).not.toBeInTheDocument();
    continueStep();
    await finish();

    await waitFor(() => expect(updateSettings).toHaveBeenCalledWith("company-1", expect.objectContaining({
      businessBranch: "misto",
      businessSubtype: null,
      branchSource: "manual",
    })));
    expect(createDeploymentPlan).toHaveBeenCalledWith(expect.objectContaining({ businessType: "servicos_e_comercio" }));
  });

  it("sem CNPJ não chama a consulta e segue com escolha manual", async () => {
    renderPage();
    fireEvent.click(screen.getByRole("checkbox", { name: "Ainda não tenho CNPJ / sou pessoa física" }));
    expect(screen.queryByLabelText("CNPJ")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Razão social")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Nome da empresa *"), { target: { value: "Maria Doces" } });
    continueStep();

    expect(await screen.findByText(/Escolha o ramo que mais parece/)).toBeInTheDocument();
    chooseManualBranch(/^Comércio$/, /^Minimercado/);
    continueStep();
    await finish();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/dashboard"));
    expect(lookupCnpj).not.toHaveBeenCalled();
    const patch = updateSettings.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(patch).not.toHaveProperty("cnpj");
    expect(patch).toMatchObject({ businessBranch: "comercio", businessSubtype: "alimentacao_varejo", branchSource: "manual" });
    const payload = completeOperationalOnboarding.mock.calls[0]?.[0] as { settings: Record<string, unknown>; companyName: string };
    expect(payload.companyName).toBe("Maria Doces");
    expect(payload.settings).not.toHaveProperty("cnpj");
  });

  it.each([
    [/^Comércio$/, "comercio"],
    [/^Serviços$/, "servicos"],
    [/^Indústria$/, "comercio"],
    [/^Comércio e serviços$/, "servicos_e_comercio"],
  ])("envia ao plano operacional o businessType que sai do ramo (%s → %s)", async (branch, businessType) => {
    renderPage();
    fireEvent.click(screen.getByRole("checkbox", { name: "Ainda não tenho CNPJ / sou pessoa física" }));
    fireEvent.change(screen.getByLabelText("Nome da empresa *"), { target: { value: "Empresa Teste" } });
    continueStep();
    chooseManualBranch(branch);
    continueStep();
    await finish();

    await waitFor(() => expect(createDeploymentPlan).toHaveBeenCalledWith(expect.objectContaining({ businessType })));
    expect(completeOperationalOnboarding).toHaveBeenCalledWith(expect.objectContaining({ businessType }));
    // F0-B7 (DEC-44): nenhum canal fora da v1 (WhatsApp e Chat) é enviado.
    const payload = completeOperationalOnboarding.mock.calls[0]?.[0] as { channels: string[] };
    expect(payload.channels.every((channel) => channel === "WhatsApp" || channel === "Chat")).toBe(true);
  });

  it("não avança sem nome, sem CNPJ (ou a marcação) e com CNPJ inválido", () => {
    renderPage();
    fireEvent.change(screen.getByLabelText("Nome da empresa *"), { target: { value: " " } });
    continueStep();
    expect(screen.getByRole("alert")).toHaveTextContent("Informe o nome da empresa");

    fireEvent.change(screen.getByLabelText("Nome da empresa *"), { target: { value: "Empresa X" } });
    continueStep();
    expect(screen.getByRole("alert")).toHaveTextContent("Informe o CNPJ ou marque");

    typeCnpj("11222333000182");
    continueStep();
    expect(screen.getByRole("alert")).toHaveTextContent("CNPJ inválido");
    expect(screen.getByRole("heading", { name: "Sua empresa" })).toBeInTheDocument();
    expect(createDeploymentPlan).not.toHaveBeenCalled();
  });

  it("não avança da etapa do ramo sem escolher um", async () => {
    renderPage();
    fireEvent.click(screen.getByRole("checkbox", { name: "Ainda não tenho CNPJ / sou pessoa física" }));
    fireEvent.change(screen.getByLabelText("Nome da empresa *"), { target: { value: "Empresa X" } });
    continueStep();
    await screen.findByRole("heading", { name: "Seu ramo" });
    continueStep();
    expect(screen.getByRole("alert")).toHaveTextContent("Escolha o ramo");
    expect(screen.queryByRole("button", { name: "Concluir e ir para o Início" })).not.toBeInTheDocument();
  });

  it("falha ao salvar mostra o erro com a próxima ação e deixa tentar de novo", async () => {
    updateSettings.mockRejectedValueOnce(new Error("rede"));
    renderPage();
    fireEvent.click(screen.getByRole("checkbox", { name: "Ainda não tenho CNPJ / sou pessoa física" }));
    fireEvent.change(screen.getByLabelText("Nome da empresa *"), { target: { value: "Empresa X" } });
    continueStep();
    chooseManualBranch(/^Serviços$/);
    continueStep();
    await finish();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Não foi possível salvar o cadastro");
    expect(alert).toHaveTextContent("Tente de novo");
    expect(completeOperationalOnboarding).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    await finish();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/dashboard"));
    expect(completeOperationalOnboarding).toHaveBeenCalledTimes(1);
  });

  it("envia a conclusão só uma vez mesmo com cliques repetidos", async () => {
    let release: (() => void) | undefined;
    completeOperationalOnboarding.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve(COMPLETION);
    }));
    renderPage();
    fireEvent.click(screen.getByRole("checkbox", { name: "Ainda não tenho CNPJ / sou pessoa física" }));
    fireEvent.change(screen.getByLabelText("Nome da empresa *"), { target: { value: "Empresa X" } });
    continueStep();
    chooseManualBranch(/^Serviços$/);
    continueStep();
    const button = await screen.findByRole("button", { name: "Concluir e ir para o Início" });
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => expect(completeOperationalOnboarding).toHaveBeenCalledTimes(1));
    expect(updateSettings).toHaveBeenCalledTimes(1);
    release?.();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/dashboard"));
  });

  it("não oferece 'Pular configuração' enquanto o primeiro acesso é obrigatório", () => {
    act(() => {
      useAuthStore.getState().setOnboardingState({ onboardingRequired: true, nextRoute: "/onboarding" });
    });
    renderPage();
    expect(screen.queryByRole("button", { name: "Pular configuração" })).not.toBeInTheDocument();
    expect(screen.getByText("Configuração obrigatória do primeiro acesso")).toBeInTheDocument();
  });

  async function finishWithSupport(onboardingRequired: boolean) {
    vi.stubGlobal("PublicKeyCredential", function PublicKeyCredential() {});
    useAuthStore.getState().setOnboardingState({ onboardingRequired, nextRoute: "/onboarding" });
    renderPage();
    fireEvent.change(screen.getByLabelText(/Nome da empresa/), { target: { value: "Loja Teste" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /não tenho CNPJ/i }));
    continueStep();
    chooseManualBranch(/^Comércio$/, /^Minimercado/);
    continueStep();
    await finish();
  }

  it("conta nova: depois de salvar, convida a criar a chave de acesso e Agora não leva ao Início", async () => {
    await finishWithSupport(true);
    expect(await screen.findByRole("heading", { name: "Criar chave de acesso" })).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Agora não" }));
    expect(navigate).toHaveBeenCalledWith("/dashboard");
    vi.unstubAllGlobals();
  });

  it("quem já tinha conta e revê a configuração não recebe o convite", async () => {
    await finishWithSupport(false);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/dashboard"));
    expect(screen.queryByRole("heading", { name: "Criar chave de acesso" })).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("teclado: o fluxo inteiro dá para fazer só com Tab, Enter e Espaço", async () => {
    const user = userEvent.setup();
    renderPage();

    async function tabTo(element: HTMLElement) {
      for (let i = 0; i < 40 && document.activeElement !== element; i += 1) await user.tab();
      expect(document.activeElement).toBe(element);
    }

    await tabTo(screen.getByRole("checkbox", { name: "Ainda não tenho CNPJ / sou pessoa física" }));
    await user.keyboard(" ");
    await tabTo(screen.getByLabelText("Nome da empresa *"));
    await user.keyboard("Padaria Teclado");
    await tabTo(screen.getByRole("button", { name: "Continuar" }));
    await user.keyboard("{Enter}");

    await screen.findByRole("heading", { name: "Seu ramo" });
    await tabTo(screen.getByRole("radio", { name: /^Comércio$/ }));
    await user.keyboard(" ");
    expect(screen.getByRole("radio", { name: /^Comércio$/ })).toBeChecked();
    await tabTo(screen.getByRole("radio", { name: /^Loja \/ varejo/ }));
    await user.keyboard(" ");
    await tabTo(screen.getByRole("button", { name: "Continuar" }));
    await user.keyboard("{Enter}");

    const done = await screen.findByRole("button", { name: "Concluir e ir para o Início" });
    await tabTo(done);
    await user.keyboard("{Enter}");

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/dashboard"));
    expect(updateSettings).toHaveBeenCalledWith("company-1", expect.objectContaining({
      businessBranch: "comercio",
      businessSubtype: "varejo",
      branchSource: "manual",
    }));
  });

  it("axe: nenhuma violação WCAG A/AA nas três etapas", async () => {
    const { container } = renderPage();
    typeCnpj("11222333000181");
    searchCnpj();
    await screen.findByText(/Dados encontrados/);
    await expectNoAxeViolations(container);

    continueStep();
    await screen.findByRole("heading", { name: "Seu ramo" });
    await expectNoAxeViolations(container);

    fireEvent.click(screen.getByRole("button", { name: "Escolher outro ramo" }));
    chooseManualBranch(/^Serviços$/);
    await expectNoAxeViolations(container);

    continueStep();
    const summary = await screen.findByRole("heading", { name: "Pronto" });
    expect(within(summary.closest("section") as HTMLElement).getByText(/Serviços/)).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});

describe("OnboardingPage em modo nova empresa (F2-H1)", () => {
  const NEW_COMPANY = "/onboarding?modo=nova-empresa";

  async function createCompany() {
    const button = await screen.findByRole("button", { name: "Criar empresa e ir para o Início" });
    await act(async () => {
      fireEvent.click(button);
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    lookupCnpj.mockResolvedValue(minimercado());
    createAdditionalCompany.mockResolvedValue({ companyId: "company-nova" });
    switchTenant.mockResolvedValue();
    act(() => {
      useAuthStore.getState().clear();
    });
  });

  it("cria a empresa nova no mesmo login, troca a sessão para ela e termina no Início dela", async () => {
    vi.stubGlobal("PublicKeyCredential", function PublicKeyCredential() {});
    useAuthStore.getState().setOnboardingState({ onboardingRequired: true, nextRoute: "/onboarding" });
    renderPage(NEW_COMPANY);
    expect(screen.getByRole("heading", { name: "Adicionar empresa", level: 1 })).toBeInTheDocument();
    // O nome da empresa atual não vem preenchido: é outra empresa.
    expect(screen.getByLabelText("Nome da empresa *")).toHaveValue("");
    typeCnpj("11.222.333/0001-81");
    searchCnpj();
    await waitFor(() => expect(screen.getByLabelText("Razão social")).toHaveValue("Mercadinho Bom Preço Ltda"));
    continueStep();
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar" }));
    await createCompany();

    await waitFor(() => expect(switchTenant).toHaveBeenCalledWith("company-nova"));
    expect(createAdditionalCompany).toHaveBeenCalledTimes(1);
    const payload = createAdditionalCompany.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      legalName: "Mercadinho Bom Preço Ltda",
      tradeName: "Mercadinho Bom Preço",
      cnpj: "11.222.333/0001-81",
      businessBranch: "comercio",
      businessSubtype: "alimentacao_varejo",
      branchSource: "cnae",
      cnae: "4712100",
      postalCode: "01001000",
      city: "São Paulo",
      state: "SP",
      municipalityCode: "3550308",
    });
    expect(String(payload.idempotencyKey)).toMatch(/^nova-empresa-[\w-]{8,}$/u);
    // Nada da empresa ATUAL é alterado: nem configurações nem plano operacional dela.
    expect(updateSettings).not.toHaveBeenCalled();
    expect(createDeploymentPlan).not.toHaveBeenCalled();
    expect(completeOperationalOnboarding).not.toHaveBeenCalled();
    // A troca (switchTenant) já leva ao Início da empresa nova; a tela não navega por conta própria.
    expect(navigate).not.toHaveBeenCalled();
    // Quem já tem conta e adiciona uma empresa não recebe o convite da chave de acesso.
    expect(screen.queryByRole("heading", { name: "Criar chave de acesso" })).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("sem CNPJ: a razão social vem do nome, e repetir depois de uma falha usa a MESMA chave", async () => {
    createAdditionalCompany.mockRejectedValueOnce(new Error("rede caiu"));
    renderPage(NEW_COMPANY);
    fireEvent.click(screen.getByLabelText(/Ainda não tenho CNPJ/u));
    fireEvent.change(screen.getByLabelText("Nome da empresa *"), { target: { value: "Ateliê da Ana" } });
    continueStep();
    chooseManualBranch(/^Serviços$/);
    continueStep();
    await createCompany();
    expect(await screen.findByText(/Não foi possível criar a empresa/u)).toBeInTheDocument();
    expect(switchTenant).not.toHaveBeenCalled();

    await createCompany();
    await waitFor(() => expect(switchTenant).toHaveBeenCalledWith("company-nova"));
    const [first, second] = createAdditionalCompany.mock.calls.map((call) => call[0] as Record<string, unknown>);
    expect(first).toMatchObject({ legalName: "Ateliê da Ana", businessBranch: "servicos", branchSource: "manual" });
    expect(first).not.toHaveProperty("cnpj");
    expect(second!.idempotencyKey).toBe(first!.idempotencyKey);
  });

  it("CNPJ já cadastrado: mostra a mensagem do servidor e não troca de empresa", async () => {
    createAdditionalCompany.mockRejectedValue(new Error("Este CNPJ já está cadastrado em outra empresa desta conta. Troque para ela no seletor de empresas ou confira o número."));
    renderPage(NEW_COMPANY);
    typeCnpj("11222333000181");
    searchCnpj();
    await screen.findByText(/Dados encontrados/);
    continueStep();
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar" }));
    await createCompany();
    expect(await screen.findByText(/já está cadastrado em outra empresa desta conta/u)).toBeInTheDocument();
    expect(switchTenant).not.toHaveBeenCalled();
  });

  it("dá para desistir e voltar, e não há violações de acessibilidade", async () => {
    const { container } = renderPage(NEW_COMPANY);
    await expectNoAxeViolations(container);
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(navigate).toHaveBeenCalledWith("/dashboard");
    expect(createAdditionalCompany).not.toHaveBeenCalled();
  });
});
