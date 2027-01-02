import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { AiMemoryPage, ApiKeysPage, BillingPage, HealthPage, IntegrationsPage, OverviewPage, WebhooksPage } from "./pages";
import { parseRotationAttestationForm } from "./rotation-attestation-form";

const repoMock = vi.hoisted(() => ({
  getOverview: vi.fn(),
  listIntegrations: vi.fn(),
  listEvolutionInstances: vi.fn(),
  listWebhooks: vi.fn(),
  retryWebhook: vi.fn(),
  listUnreleasedPayments: vi.fn(),
  closeUnreleasedPayment: vi.fn(),
  listUnknownRefunds: vi.fn(),
  closeUnknownRefund: vi.fn(),
  rotateIntegrationSecret: vi.fn(),
  testIntegration: vi.fn(),
  listServices: vi.fn(),
  getSystemHealth: vi.fn(),
  getAiMemoryStatus: vi.fn(),
  getBilling: vi.fn(),
  getSecretRotationPlan: vi.fn().mockResolvedValue({
    checkedAt: "2026-07-30T00:00:00.000Z",
    rotationGateOk: true,
    attestation: { attestedScopes: [], missingScopes: [] },
    summary: { requiredScopes: 0, missingAttestationScopes: 0, requiredMissingEnvKeys: 0 },
    scopes: [],
    attestations: [],
    providerVerification: { required: true, receiptValidationConfigured: true, verifiedScopes: 0, operatorAttestedScopes: 0 },
    nextSteps: [],
  }),
  attestSecretRotation: vi.fn(),
}));

vi.mock("@/features/platform-admin/PlatformAdminRepository", () => ({
  getPlatformAdminRepository: () => repoMock,
}));

function renderWithQuery(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

// As datas do formulario de atestacao precisam estar dentro das janelas de
// 90 dias que parseRotationAttestationForm valida: a rotacao nao pode estar no
// futuro nem ter mais de 90 dias, e a validade nao pode passar de 90 dias a
// partir de agora. Datas absolutas viram bomba-relogio.
function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 16);
}
describe("Admin Master pages", () => {
  it.each([
    ["restaurado", /Crítico: o banco veio de uma cópia/u], ["conferindo", /Crítico: o banco veio de uma cópia/u], [null, /Não foi possível ver se o banco/u], ["liberado", null],
  ])("mostra o alerta do banco enquanto ele não está liberado (%s)", async (databaseRecovery, text) => {
    repoMock.getOverview.mockResolvedValueOnce({
      activeTenants: 1, activeCompanies: 1, activeUsers: 1, monthlyRevenue: 0, monthlyRevenueAvailable: false, criticalErrors: 0, webhooksFailing: 0,
      servicesOffline: 0, sofiaUsage: 0, storageUsageMb: 0, automationsRun: 0, topPlan: "—", recentAudit: [], databaseRecovery,
    });
    renderWithQuery(<OverviewPage />);
    expect(await screen.findByText("Visão geral da plataforma")).toBeInTheDocument();
    expect(screen.queryAllByRole("alert")).toHaveLength(text === null ? 0 : 1);
    if (text) expect(screen.getByRole("alert")).toHaveTextContent(text);
    expect(screen.queryByRole("button", { name: /fechar|dispensar/iu })).not.toBeInTheDocument();
  });

  it.each([
    [true, /Há contas de administração sem conferência/u],
    [null, /Não foi possível ver se há contas/u],
    [false, null],
  ])("avisa na visão geral sobre contas sem conferência (%s)", async (accessReviewPending, text) => {
    repoMock.getOverview.mockResolvedValueOnce({
      activeTenants: 1, activeCompanies: 1, activeUsers: 1, monthlyRevenue: 0, monthlyRevenueAvailable: false, criticalErrors: 0, webhooksFailing: 0,
      servicesOffline: 0, sofiaUsage: 0, storageUsageMb: 0, automationsRun: 0, topPlan: "—", recentAudit: [], accessReviewPending,
    });
    renderWithQuery(<OverviewPage />);
    expect(await screen.findByText("Visão geral da plataforma")).toBeInTheDocument();
    if (text) expect(screen.getByRole("alert")).toHaveTextContent(text);
    else expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("mostra na visão geral os avisos de cobrança sem conclusão, ou que não deu para consultar", async () => {
    const overview = (pendingBillingNotices: unknown) => ({
      activeTenants: 1, activeCompanies: 1, activeUsers: 1, monthlyRevenue: 0, monthlyRevenueAvailable: false, criticalErrors: 0, webhooksFailing: 0,
      servicesOffline: 0, sofiaUsage: 0, storageUsageMb: 0, automationsRun: 0, topPlan: "—", recentAudit: [], accessReviewPending: false, pendingBillingNotices,
    });
    repoMock.getOverview.mockResolvedValueOnce(overview([
      { id: "evt_1", type: "charge.refunded", reason: "STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION", receivedAt: "2026-12-20T10:00:00.000Z" },
      { id: "evt_2", type: "charge.dispute.created", reason: null, receivedAt: "2026-12-20T10:00:00.000Z" },
    ]));
    const first = renderWithQuery(<OverviewPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/Estorno.*Não foi possível ligar a uma assinatura.*evt_1.*Contestação.*não terminou.*evt_2/u);
    expect(screen.getByRole("alert")).toHaveTextContent(/a Stripe não envia de novo sozinha.*evt_1/u);
    expect(screen.getByRole("alert")).toHaveTextContent(/Repita cada um em O que parou.*Se for de outro produto, não há o que fazer.*Se continuar na lista/u);
    first.unmount();
    repoMock.getOverview.mockResolvedValueOnce(overview([]));
    const second = renderWithQuery(<OverviewPage />);
    expect(await screen.findByText("Visão geral da plataforma")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    second.unmount();
    repoMock.getOverview.mockResolvedValueOnce(overview(null));
    renderWithQuery(<OverviewPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível ver se há avisos de cobrança pendentes");
  });

  describe("pagamentos sem acesso", () => {
    const overview = (extra: object) => ({
      activeTenants: 1, activeCompanies: 1, activeUsers: 1, monthlyRevenue: 0, monthlyRevenueAvailable: false, criticalErrors: 0, webhooksFailing: 0,
      servicesOffline: 0, sofiaUsage: 0, storageUsageMb: 0, automationsRun: 0, topPlan: "—", recentAudit: [], accessReviewPending: false,
      pendingBillingNotices: [], duplicateSubscriptions: [], unreleasedPayments: 0, ...extra,
    });
    const pagamento = (id: string) => ({ id, reason: "FALHA", receivedAt: "2026-10-01T10:00:00.000Z" });

    it("mostra quantos são, página por página, e libera de novo", async () => {
      repoMock.getOverview.mockResolvedValue(overview({ unreleasedPayments: 21 }));
      repoMock.listUnreleasedPayments.mockImplementation(async (page: number) => ({ items: [pagamento(`evt_p${page}`)], total: 21, page, pageSize: 20 }));
      repoMock.retryWebhook.mockResolvedValue({ ok: false, reason: "FALHA" });
      renderWithQuery(<OverviewPage />);
      expect(await screen.findByText("Pagamentos sem acesso liberado: 21")).toBeInTheDocument();
      expect(await screen.findByText("evt_p1")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Próxima página" }));
      expect(await screen.findByText("evt_p2")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Próxima página" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Liberar de novo" }));
      await waitFor(() => expect(repoMock.retryWebhook).toHaveBeenCalledWith("evt_p2"));
    });

    it("pagamento de uma página substituída: diz que já foi devolvido, e só dá para encerrar", async () => {
      repoMock.getOverview.mockResolvedValue(overview({ unreleasedPayments: 1 }));
      repoMock.listUnreleasedPayments.mockResolvedValue({ items: [{ ...pagamento("evt_1"), reason: "BILLING_CHECKOUT_NOT_CURRENT" }], total: 1, page: 1, pageSize: 20 });
      renderWithQuery(<OverviewPage />);
      expect(await screen.findByText(/o dinheiro devolvido ao cliente/u)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Liberar de novo" })).toBeNull();
      expect(screen.getByRole("button", { name: "Encerrar" })).toBeEnabled();
    });

    it("encerra só com desfecho e motivo escrito", async () => {
      repoMock.getOverview.mockResolvedValue(overview({ unreleasedPayments: 1 }));
      repoMock.listUnreleasedPayments.mockResolvedValue({ items: [pagamento("evt_1")], total: 1, page: 1, pageSize: 20 });
      repoMock.closeUnreleasedPayment.mockResolvedValue({ id: "evt_1", outcome: "refunded" });
      renderWithQuery(<OverviewPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Encerrar" }));
      const confirmar = await screen.findByRole("button", { name: "Encerrar caso" });
      expect(confirmar).toBeDisabled();
      fireEvent.click(screen.getByRole("radio", { name: "O dinheiro foi devolvido" }));
      expect(confirmar).toBeDisabled();
      fireEvent.change(screen.getByLabelText("Motivo"), { target: { value: " cliente desistiu " } });
      fireEvent.click(confirmar);
      await waitFor(() => expect(repoMock.closeUnreleasedPayment).toHaveBeenCalledExactlyOnceWith("evt_1", { outcome: "refunded", reason: "cliente desistiu" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Encerrar caso" })).toBeNull());
    });

    it("nenhum: nada aparece; sem resposta: avisa", async () => {
      repoMock.getOverview.mockResolvedValueOnce(overview({}));
      const first = renderWithQuery(<OverviewPage />);
      expect(await screen.findByText("Visão geral da plataforma")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      first.unmount();
      repoMock.getOverview.mockResolvedValueOnce(overview({ unreleasedPayments: null }));
      renderWithQuery(<OverviewPage />);
      expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível ver se há pagamentos sem acesso liberado");
    });
  });

  describe("estornos de cobrança desconhecida", () => {
    const overview = (unknownRefunds: number | null) => ({
      activeTenants: 1, activeCompanies: 1, activeUsers: 1, monthlyRevenue: 0, monthlyRevenueAvailable: false, criticalErrors: 0, webhooksFailing: 0,
      servicesOffline: 0, sofiaUsage: 0, storageUsageMb: 0, automationsRun: 0, topPlan: "—", recentAudit: [], accessReviewPending: false,
      pendingBillingNotices: [], duplicateSubscriptions: [], unreleasedPayments: 0, unknownRefunds,
    });

    it("mostra o código da cobrança, o valor e quantos faltam; encerra só com o que foi feito escrito", async () => {
      repoMock.getOverview.mockResolvedValue(overview(3));
      const item = { provider: "parceiro_asaas", eventId: "evt_1", receivedAt: "2026-10-01T10:00:00.000Z" };
      repoMock.listUnknownRefunds.mockResolvedValue({ total: 3, items: [{ ...item, id: "r1", providerChargeId: "pay_1", refundTotalCents: 5_000 }, { ...item, id: "r2", providerChargeId: "pay_2", refundTotalCents: null }] });
      repoMock.closeUnknownRefund.mockResolvedValue({ id: "r1" });
      renderWithQuery(<OverviewPage />);
      expect(await screen.findByText("Estornos de cobrança desconhecida: 3")).toBeInTheDocument();
      expect((await screen.findByText("pay_1")).closest("li")).toHaveTextContent(/Asaas, R\$\s*50,00, avisado em/u);
      expect(screen.getByText("pay_2").closest("li")).toHaveTextContent("valor não informado");
      expect(screen.getByText("Mais 1 aparece quando estes forem encerrados.")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Encerrar o estorno da cobrança pay_1" }));
      const confirmar = await screen.findByRole("button", { name: "Encerrar estorno" });
      expect(confirmar).toBeDisabled();
      fireEvent.change(screen.getByLabelText("O que foi feito"), { target: { value: " empresa avisada " } });
      fireEvent.click(confirmar);
      await waitFor(() => expect(repoMock.closeUnknownRefund).toHaveBeenCalledExactlyOnceWith("r1", "empresa avisada"));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Encerrar estorno" })).toBeNull());
    });

    it("nenhum: nada aparece; sem resposta: avisa", async () => {
      repoMock.getOverview.mockResolvedValueOnce(overview(0));
      const first = renderWithQuery(<OverviewPage />);
      expect(await screen.findByText("Visão geral da plataforma")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      first.unmount();
      repoMock.getOverview.mockResolvedValueOnce(overview(null));
      renderWithQuery(<OverviewPage />);
      expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível ver se há estornos de cobrança desconhecida");
    });
  });

  it("empresa com duas assinaturas aparece para resolver, ou que não deu para consultar", async () => {
    const overview = (duplicateSubscriptions: unknown) => ({
      activeTenants: 1, activeCompanies: 1, activeUsers: 1, monthlyRevenue: 0, monthlyRevenueAvailable: false, criticalErrors: 0, webhooksFailing: 0,
      servicesOffline: 0, sofiaUsage: 0, storageUsageMb: 0, automationsRun: 0, topPlan: "—", recentAudit: [], accessReviewPending: false, pendingBillingNotices: [], duplicateSubscriptions,
    });
    repoMock.getOverview.mockResolvedValueOnce(overview([{ companyId: "c-1", companyName: "Padaria Teste", stripeSubscriptionIds: ["sub_1", "sub_2"] }]));
    const first = renderWithQuery(<OverviewPage />);
    expect((await screen.findByText("Padaria Teste")).closest("li")).toHaveTextContent("Padaria Teste: sub_1, sub_2");
    first.unmount();
    repoMock.getOverview.mockResolvedValueOnce(overview(null));
    renderWithQuery(<OverviewPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível ver se há empresas pagando duas assinaturas");
  });
  it("empresa com tempo pago e assinatura parada aparece com a data, ou que não deu para consultar", async () => {
    const overview = (paidTimeLeft: unknown) => ({
      activeTenants: 1, activeCompanies: 1, activeUsers: 1, monthlyRevenue: 0, monthlyRevenueAvailable: false, criticalErrors: 0, webhooksFailing: 0,
      servicesOffline: 0, sofiaUsage: 0, storageUsageMb: 0, automationsRun: 0, topPlan: "—", recentAudit: [], accessReviewPending: false, pendingBillingNotices: [], duplicateSubscriptions: [], paidTimeLeft,
    });
    repoMock.getOverview.mockResolvedValueOnce(overview([{ companyId: "c-1", companyName: "Padaria Teste", stripeSubscriptionId: "sub_1", status: "canceled", paidUntil: "2027-03-10T15:00:00.000Z" }]));
    const first = renderWithQuery(<OverviewPage />);
    expect((await screen.findByText("Padaria Teste")).closest("li")).toHaveTextContent("Padaria Teste: acesso até 10/03/2027 (sub_1)");
    first.unmount();
    repoMock.getOverview.mockResolvedValueOnce(overview(null));
    renderWithQuery(<OverviewPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível ver se há empresas com tempo pago e assinatura parada");
  });

  it("conferência diária dos pagamentos parada aparece com desde quando; em dia, não aparece; sem resposta, diz que não deu para ver", async () => {
    const overview = (paymentCheckDelay: unknown) => ({
      activeTenants: 1, activeCompanies: 1, activeUsers: 1, monthlyRevenue: 0, monthlyRevenueAvailable: false, criticalErrors: 0, webhooksFailing: 0,
      servicesOffline: 0, sofiaUsage: 0, storageUsageMb: 0, automationsRun: 0, topPlan: "—", recentAudit: [], accessReviewPending: false, pendingBillingNotices: [], duplicateSubscriptions: [], paidTimeLeft: [], paymentCheckDelay,
    });
    const abrir = (atraso: unknown) => { repoMock.getOverview.mockResolvedValueOnce(overview(atraso)); return renderWithQuery(<OverviewPage />); };
    const parada = abrir({ companies: 3, since: "2027-03-10T15:00:00.000Z" });
    const alerta = await screen.findByRole("alert");
    expect(alerta).toHaveTextContent("A conferência diária dos pagamentos está parada");
    expect(alerta).toHaveTextContent(/3 empresas estão há mais de 2 dias sem conferência, a mais antiga desde 10\/03\/2027/u);
    parada.unmount();
    const emDia = abrir({ companies: 0, since: null });
    await screen.findByText("Últimos eventos de auditoria");
    expect(screen.queryByRole("alert")).toBeNull();
    emDia.unmount();
    abrir(null);
    expect(await screen.findByRole("alert")).toHaveTextContent("Não foi possível ver se a conferência diária dos pagamentos está em dia");
  });

  it("does not render zero financial metrics when reconciliation is unavailable", async () => {
    repoMock.getBilling.mockResolvedValueOnce({
      metricsAvailable: false,
      source: "billing-plans-without-subscription-aggregation",
      mrr: 0,
      arr: 0,
      activeSubscriptions: 0,
      churnRate: 0,
      planDistribution: {},
      invoicesOverdue: 0,
    });

    renderWithQuery(<BillingPage />);

    expect(await screen.findByText("Métricas financeiras indisponíveis")).toBeInTheDocument();
    expect(screen.getByText(/não exibe zeros como se fossem resultados reais/i)).toBeInTheDocument();
    expect(screen.queryByText("Receita recorrente mensal (MRR)")).not.toBeInTheDocument();
  });

  it("renders missing webhook telemetry as unavailable rather than healthy delivery", async () => {
    repoMock.listWebhooks.mockResolvedValueOnce([{
      id: "stripe",
      provider: "stripe",
      endpoint: "/api/webhooks/stripe",
      env: "live",
      status: "degraded",
      signatureVerified: null,
      successRate: null,
      lastEventAt: null,
      recentFailures: null,
    }]);
    renderWithQuery(<WebhooksPage />);

    expect(await screen.findByText("stripe")).toBeInTheDocument();
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(4);
    expect(screen.queryByText("100%")).not.toBeInTheDocument();
  });

  it("rejects unsafe, duplicated and stale rotation evidence before calling the backend", () => {
    const now = Date.now();
    const base = {
      rotatedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 60_000).toISOString(),
      evidenceRef: "audit://rotation/deepseek", evidenceSha256: "a".repeat(64),
      revocationEvidenceRef: "audit://revocation/deepseek", revocationEvidenceSha256: "b".repeat(64),
      validationState: "operator_attested" as const,
      validationEvidenceRef: "audit://validation/deepseek", validationEvidenceSha256: "c".repeat(64),
    };
    expect(parseRotationAttestationForm({ ...base, evidenceRef: "https://user:password@example.com/proof" }).ok).toBe(false);
    expect(parseRotationAttestationForm({ ...base, revocationEvidenceSha256: base.evidenceSha256 }).ok).toBe(false);
    expect(parseRotationAttestationForm({ ...base, rotatedAt: new Date(now - 91 * 24 * 60 * 60 * 1_000).toISOString() }).ok).toBe(false);
  });

  it("records sanitized rotation evidence without claiming to rotate at the provider", async () => {
    repoMock.listIntegrations.mockResolvedValueOnce([]);
    repoMock.listEvolutionInstances.mockResolvedValueOnce([]);
    repoMock.getSecretRotationPlan.mockResolvedValueOnce({
      checkedAt: "2026-08-03T10:00:00.000Z",
      rotationGateOk: false,
      attestation: { attestedScopes: [], missingScopes: ["ai-providers"] },
      summary: { requiredScopes: 1, missingAttestationScopes: 1, requiredMissingEnvKeys: 0 },
      scopes: [{ scope: "ai-providers", description: "IA", rotateIn: "Provedor", restart: "API", validation: "Smoke", status: "pending-attestation", env: [] }],
      attestations: [],
      providerVerification: { required: true, receiptValidationConfigured: false, verifiedScopes: 0, operatorAttestedScopes: 0 },
      nextSteps: [],
    });
    repoMock.attestSecretRotation.mockResolvedValueOnce({ scope: "ai-providers", status: "operator_attested" });

    renderWithQuery(<IntegrationsPage />);

    expect(await screen.findByText("A atestação não rotaciona a credencial")).toBeInTheDocument();
    expect(screen.getByText("Verificador automático indisponível")).toBeInTheDocument();
    expect(screen.getByText(/não liberam o gate de produção/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Registrar atestação" }));
    expect(screen.getByText(/não cria uma nova chave/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Rotacionada em"), { target: { value: daysFromNow(-1) } });
    fireEvent.change(screen.getByLabelText("Evidência válida até"), { target: { value: daysFromNow(30) } });
    fireEvent.change(screen.getByLabelText("Referência da troca"), { target: { value: "audit://rotation/deepseek" } });
    fireEvent.change(screen.getByLabelText("SHA-256 da evidência da troca"), { target: { value: "A".repeat(64) } });
    fireEvent.change(screen.getByLabelText("Referência da revogação"), { target: { value: "audit://revocation/deepseek" } });
    fireEvent.change(screen.getByLabelText("SHA-256 da evidência da revogação"), { target: { value: "b".repeat(64) } });
    fireEvent.change(screen.getByLabelText("Referência da validação"), { target: { value: "audit://validation/deepseek" } });
    fireEvent.change(screen.getByLabelText("SHA-256 da evidência da validação"), { target: { value: "c".repeat(64) } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Registrar evidências" }));
      await vi.waitFor(() => expect(repoMock.attestSecretRotation).toHaveBeenCalledTimes(1));
    });

    expect(repoMock.attestSecretRotation).toHaveBeenCalledWith("ai-providers", expect.objectContaining({
      evidenceRef: "audit://rotation/deepseek",
      evidenceSha256: "a".repeat(64),
      revocationEvidenceSha256: "b".repeat(64),
      validationState: "operator_attested",
      validationEvidenceSha256: "c".repeat(64),
    }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Registrando..." })).not.toBeInTheDocument());
    expect(await screen.findByText("Rotações atestadas")).toBeInTheDocument();
    expect(JSON.stringify(repoMock.attestSecretRotation.mock.calls)).not.toMatch(/secret|fingerprint/iu);
  });

  it("labels connectivity and manual rotation actions without claiming provider success", async () => {
    repoMock.listIntegrations.mockResolvedValueOnce([
      {
        id: "deepseek",
        name: "DeepSeek (IA da Sofia)",
        env: "live",
        status: "connected",
        lastUpdatedAt: "2026-08-03T10:00:00.000Z",
        secret: {
          fingerprint: "sha256:safe-fingerprint",
          maskedValue: "configured",
          lastRotatedAt: "2026-08-01T10:00:00.000Z",
          createdBy: "runtime",
        },
        requirements: [
          { key: "DEEPSEEK_API_KEY", label: "API key", configured: true, required: false, secret: true },
        ],
      },
    ]);
    repoMock.listEvolutionInstances.mockResolvedValueOnce([]);
    repoMock.rotateIntegrationSecret.mockResolvedValueOnce({
      ok: false,
      manualRotationRequired: true,
      reason: "Rotação externa obrigatória.",
      plan: {
        scope: "ai-providers",
        description: "Providers de IA",
        rotateIn: "Painel do provedor ativo",
        restart: "API",
        validation: "Smoke da Sofia",
        status: "pending-attestation",
        env: [{ key: "DEEPSEEK_API_KEY", present: true, requiredForActiveRuntime: false }],
      },
    });

    renderWithQuery(<IntegrationsPage />);

    expect(await screen.findByRole("button", { name: "Verificar conexão" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ver instruções" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rotacionar" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Testar" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Ver instruções" }));
    expect(await screen.findByRole("heading", { name: "Rotação segura: ai-providers" })).toBeInTheDocument();
    expect(screen.getByText("Painel do provedor ativo")).toBeInTheDocument();
    expect(screen.getByText("Smoke da Sofia")).toBeInTheDocument();
  });

  it("shows claimed and unclaimed Evolution instances without mutation controls", async () => {
    repoMock.listIntegrations.mockResolvedValueOnce([]);
    repoMock.listEvolutionInstances.mockResolvedValueOnce([
      {
        instanceName: "legacy-unclaimed-instance",
        providerState: "connecting",
        ownership: "unclaimed",
        tenantId: null,
        companyId: null,
        lifecycleStatus: null,
        updatedAt: null,
        observedAt: "2026-07-26T09:00:00.000Z",
      },
    ]);

    renderWithQuery(<IntegrationsPage />);

    expect(await screen.findByText("legacy-unclaimed-instance")).toBeInTheDocument();
    expect(screen.getByText("Não reivindicada")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /excluir|recriar|reivindicar/iu })).not.toBeInTheDocument();
  });

  it("avisa quando a API não consegue mandar e-mail e a verificação em duas etapas já é exigida", async () => {
    const health = {
      collectedAt: "2027-01-02T12:00:00.000Z", uptimeSeconds: 100, cpu: { cores: 4, loadPercent: 10, loadAverage: [0.4] },
      memory: { totalBytes: 1_000, usedBytes: 500, usedPercent: 50 }, disk: { totalBytes: 1_000, usedBytes: 250, usedPercent: 25, status: "available" },
      process: { uptimeSeconds: 50, residentMemoryBytes: 100, heapUsedBytes: 50, cpuPercent: 2 }, containers: { status: "unavailable", reason: "x" },
      providerEgress: { status: "healthy", checkedAt: "2027-01-02T12:00:00.000Z", probes: [] },
    };
    for (const [email, shown] of [
      [{ status: "error", reasonCode: "EMAIL_PROVIDER_NOT_CONFIGURED" }, /RESEND_API_KEY/u], [{ status: "error", reasonCode: "EMAIL_SENDER_NOT_ALLOWED" }, /SMTP_FROM/u],
      [{ status: "not_configured", reasonCode: "EMAIL_PROVIDER_NOT_CONFIGURED" }, null],
    ] as const) {
      repoMock.listServices.mockResolvedValueOnce([]);
      repoMock.getSystemHealth.mockResolvedValueOnce({ ...health, email });
      const view = renderWithQuery(<HealthPage />);
      expect(await screen.findByText("Coleta do runtime")).toBeInTheDocument();
      const title = screen.queryByText("A API não consegue mandar e-mail");
      if (shown) expect(title?.parentElement).toHaveTextContent(shown);
      else expect(title).toBeNull();
      view.unmount();
    }
  });

  it("shows credential-free provider egress diagnostics", async () => {
    repoMock.listServices.mockResolvedValueOnce([]);
    repoMock.getSystemHealth.mockResolvedValueOnce({
      collectedAt: "2026-07-25T21:30:00.000Z",
      uptimeSeconds: 100,
      cpu: { cores: 4, loadPercent: 10, loadAverage: [0.4, 0.3, 0.2] },
      memory: { totalBytes: 1_000, usedBytes: 500, usedPercent: 50 },
      disk: { totalBytes: 1_000, usedBytes: 250, usedPercent: 25, status: "available" },
      process: { uptimeSeconds: 50, residentMemoryBytes: 100, heapUsedBytes: 50, cpuPercent: 2 },
      containers: { status: "unavailable", reason: "Collector disabled." },
      providerEgress: {
        status: "degraded",
        checkedAt: "2026-07-25T21:30:00.000Z",
        probes: [
          { providerIds: ["ollama_cloud"], hostname: "ollama.com", port: 443, status: "dns_error", latencyMs: 12 },
          { providerIds: ["deepseek"], hostname: "api.deepseek.com", port: 443, status: "reachable", latencyMs: 30 },
        ],
      },
    });

    renderWithQuery(<HealthPage />);

    expect(await screen.findByText("Conectividade externa dos providers")).toBeInTheDocument();
    expect(screen.getByText("ollama.com:443")).toBeInTheDocument();
    expect(screen.getByText("Falha DNS · 12 ms")).toBeInTheDocument();
    expect(screen.getByText("Alcançável · 30 ms")).toBeInTheDocument();
  });

  it("shows provider integrations as multi-field operational credentials", async () => {
    repoMock.listIntegrations.mockResolvedValueOnce([
      {
        id: "stripe",
        name: "Stripe",
        env: "live",
        status: "degraded",
        lastUpdatedAt: "2026-07-15T10:00:00.000Z",
        secret: null,
        requirements: [
          { key: "STRIPE_SECRET_KEY", label: "Secret key", configured: true, required: true, secret: true },
          { key: "STRIPE_WEBHOOK_SECRET", label: "Webhook signing secret", configured: false, required: true, secret: true },
          { key: "STRIPE_PRICE_PROFESSIONAL_MONTHLY", label: "Professional mensal", configured: true, required: true, secret: false, group: "Catalogo" },
        ],
      },
      {
        id: "meta_whatsapp",
        name: "Meta WhatsApp",
        env: "live",
        status: "connected",
        lastUpdatedAt: "2026-07-15T10:00:00.000Z",
        secret: null,
        requirements: [
          { key: "WHATSAPP_ACCESS_TOKEN", label: "Access token", configured: true, required: true, secret: true },
          { key: "WHATSAPP_PHONE_NUMBER_ID", label: "Phone number ID", configured: true, required: true, secret: false },
        ],
      },
      {
        id: "ollama_cloud",
        name: "Ollama Cloud",
        env: "live",
        status: "connected",
        lastUpdatedAt: "2026-07-15T10:00:00.000Z",
        secret: null,
        requirements: [
          { key: "OLLAMA_BASE_URL", label: "Base URL local/self-hosted", configured: true, required: true, secret: false },
          { key: "OLLAMA_MODEL", label: "Modelo padrão", configured: true, required: true, secret: false },
        ],
      },
      {
        id: "minio",
        name: "MinIO",
        env: "live",
        status: "connected",
        lastUpdatedAt: "2026-07-15T10:00:00.000Z",
        secret: null,
        requirements: [
          { key: "MINIO_ENDPOINT", label: "Endpoint S3", configured: true, required: true, secret: false },
          { key: "MINIO_SECRET_KEY", label: "Secret key", configured: true, required: true, secret: true },
        ],
      },
      {
        id: "grafana",
        name: "Grafana",
        env: "live",
        status: "connected",
        lastUpdatedAt: "2026-07-15T10:00:00.000Z",
        secret: null,
        requirements: [
          { key: "GRAFANA_URL", label: "URL do painel", configured: true, required: true, secret: false },
          { key: "GRAFANA_SERVICE_ACCOUNT_TOKEN", label: "Service account token", configured: true, required: false, secret: true },
        ],
      },
    ]);

    renderWithQuery(<ApiKeysPage />);

    expect(await screen.findByText("Pagamentos")).toBeInTheDocument();
    expect(screen.getByText("WhatsApp")).toBeInTheDocument();
    expect(screen.getByText("IA e memoria")).toBeInTheDocument();
    expect(screen.getByText("Storage")).toBeInTheDocument();
    expect(screen.getByText("Observabilidade")).toBeInTheDocument();
    expect(screen.getByText(/Esta tela audita credenciais de providers/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir API Keys de tenant" })).toHaveAttribute("href", "/developers?tab=keys");
    expect(screen.getByText("STRIPE_SECRET_KEY · secret mascarado")).toBeInTheDocument();
    expect(screen.getByText("STRIPE_WEBHOOK_SECRET · secret mascarado")).toBeInTheDocument();
    expect(screen.getByText("WHATSAPP_ACCESS_TOKEN · secret mascarado")).toBeInTheDocument();
    expect(screen.getByText("OLLAMA_BASE_URL")).toBeInTheDocument();
    expect(screen.getByText("MINIO_SECRET_KEY · secret mascarado")).toBeInTheDocument();
    expect(screen.getByText("GRAFANA_SERVICE_ACCOUNT_TOKEN · secret mascarado")).toBeInTheDocument();
    expect(screen.getByText("Catalogo")).toBeInTheDocument();
    expect(screen.queryByText("Sem secret configurado.")).not.toBeInTheDocument();
  });

  it("points platform webhooks users to tenant webhooks instead of implying tenant CRUD here", async () => {
    repoMock.listWebhooks.mockResolvedValueOnce([]);

    renderWithQuery(<WebhooksPage />);

    expect(await screen.findByText("Webhooks operacionais e webhooks de tenant")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir Webhooks de tenant" })).toHaveAttribute("href", "/developers?tab=webhooks");
    expect(screen.getByText("Sem webhooks")).toBeInTheDocument();
  });

  it("shows a controlled integration error instead of a false empty state", async () => {
    repoMock.listWebhooks.mockRejectedValueOnce(new Error("PLATFORM_CONTRACT_UNAVAILABLE"));

    renderWithQuery(<WebhooksPage />);

    expect(await screen.findByText("Falha ao carregar webhooks.")).toBeInTheDocument();
    expect(screen.queryByText("Sem webhooks")).not.toBeInTheDocument();
  });

  it("shows privacy-safe operational AI memory status without exposing content", async () => {
    repoMock.getAiMemoryStatus.mockResolvedValueOnce({
      collectedAt: "2026-07-29T12:00:00.000Z",
      health: { memory: { status: "connected", adapter: "qdrant", collectionPrefix: "dz23", vectorSize: 1536 }, audit: { status: "connected", repository: "postgres", databaseStatus: "connected" } },
      summary: { totalEvents: 12, successful: 10, denied: 1, failed: 1, indexedDocuments: 3, completedSearches: 4, returnedResults: 8, uniqueTenants: 2, lastEventAt: "2026-07-29T11:59:00.000Z" },
      modules: [{ module: "knowledge", events: 7, failed: 1, lastEventAt: "2026-07-29T11:59:00.000Z" }],
      recentEvents: [{ id: "event-1", tenantId: "tenant-secret-id", companyId: null, action: "memory_search_completed", status: "success", module: "knowledge", sensitivity: "internal", resultCount: 2, errorCode: null, occurredAt: "2026-07-29T11:59:00.000Z" }],
    });
    renderWithQuery(<AiMemoryPage />);

    expect(await screen.findByText("Memória e auditoria operacionais")).toBeInTheDocument();
    expect(screen.getByText("Documentos indexados")).toBeInTheDocument();
    expect(screen.getByText("memory_search_completed")).toBeInTheDocument();
    expect(screen.getByText(/organização tenant-s/i)).toBeInTheDocument();
    expect(screen.queryByText("tenant-secret-id")).not.toBeInTheDocument();
    expect(screen.queryByText(/contentPreview|queryHash/i)).not.toBeInTheDocument();
  });
});
