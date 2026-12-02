import { lazy, Suspense, type ComponentType, type ReactElement } from "react";
import { createBrowserRouter, Navigate } from "react-router";
import { AppShell } from "@/layouts/AppShell";
import { AppErrorBoundary } from "@/components/common/AppErrorBoundary";
import { RouteErrorElement } from "@/components/common/RouteErrorElement";
import { LoadingSkeleton } from "@/components/common/LoadingSkeleton";
import { ProtectedRoute } from "@/components/common/ProtectedRoute";
import { SuperAdminGuard } from "@/components/auth/SuperAdminGuard";
import { AccessGate } from "@/features/access/AccessGate";
import type { AccessAction, AccessResource } from "@/features/access/useAccess";
import { LegacyAdminRedirect, LegacyPathRedirect, LegacyPlatformAdminRedirect } from "@/components/routing/LegacyRouteRedirects";
import { loadLazyModule } from "@/lib/lazy-module-recovery";
import { MODULE_REGISTRY } from "@/app/modules/registry";
import { buildModuleRoutes } from "@/app/modules/routes";

/** Convert a named export into a default-export lazy component. */
function lazyNamed<T extends string>(
  loader: () => Promise<Record<T, ComponentType<unknown>>>,
  name: T,
) {
  return lazy(() => loadLazyModule(loader).then((m) => ({ default: m[name] })));
}

// --- Public auth pages (own chunks) ---------------------------------------
const LandingPage = lazyNamed(() => import("@/pages/LandingPage"), "LandingPage");
const PricingPage = lazyNamed(() => import("@/pages/PricingPage"), "PricingPage");
const LegalPage = lazyNamed(() => import("@/pages/LegalPage"), "LegalPage");
const LoginPage = lazyNamed(() => import("@/pages/auth/LoginPage"), "LoginPage");
const RegisterPage = lazyNamed(() => import("@/pages/auth/RegisterPage"), "RegisterPage");
const ForgotPasswordPage = lazyNamed(() => import("@/pages/auth/ForgotPasswordPage"), "ForgotPasswordPage");
const ResetPasswordPage = lazyNamed(() => import("@/pages/auth/ResetPasswordPage"), "ResetPasswordPage");
const FirstLoginPage = lazyNamed(() => import("@/pages/auth/FirstLoginPage"), "FirstLoginPage");
const InvitePage = lazyNamed(() => import("@/pages/auth/InvitePage"), "InvitePage");
const AcceptInvitePage = lazyNamed(() => import("@/pages/auth/AcceptInvitePage"), "AcceptInvitePage");
const SessionExpiredPage = lazyNamed(() => import("@/pages/auth/SessionExpiredPage"), "SessionExpiredPage");
const SelectCompanyPage = lazyNamed(() => import("@/pages/SelectCompanyPage"), "SelectCompanyPage");
const OnboardingPage = lazyNamed(() => import("@/pages/OnboardingPage"), "OnboardingPage");

// --- App pages (one chunk per route) --------------------------------------
const WhatsappPage = lazyNamed(() => import("@/pages/WhatsappPage"), "WhatsappPage");
const OperationalIntelligencePage = lazyNamed(() => import("@/pages/OperationalIntelligencePage"), "OperationalIntelligencePage");

const IntegrationsIndexPage = lazyNamed(() => import("@/pages/settings/IntegrationsIndexPage"), "IntegrationsIndexPage");
const IntegrationDetailPage = lazyNamed(() => import("@/pages/settings/IntegrationDetailPage"), "IntegrationDetailPage");
const IntegrationOAuthCallbackPage = lazyNamed(() => import("@/pages/settings/IntegrationOAuthCallbackPage"), "IntegrationOAuthCallbackPage");
const ContractTemplatesPage = lazyNamed(() => import("@/pages/ContractTemplatesPage"), "ContractTemplatesPage");
const KnowledgeBasePage = lazyNamed(() => import("@/pages/KnowledgeBasePage"), "KnowledgeBasePage");
const AgentsPage = lazyNamed(() => import("@/pages/AgentsPage"), "AgentsPage");
const FinancialDocumentsPage = lazyNamed(() => import("@/pages/FinancialDocumentsPage"), "FinancialDocumentsPage");
const DevelopersPage = lazyNamed(() => import("@/pages/DevelopersPage"), "DevelopersPage");
const HealthScorePage = lazyNamed(() => import("@/pages/HealthScorePage"), "HealthScorePage");
const MonitoringPage = lazyNamed(() => import("@/pages/MonitoringPage"), "MonitoringPage");
const AccessProfilesPage = lazyNamed(() => import("@/pages/settings/AccessProfilesPage"), "AccessProfilesPage");
const AuditPage = lazyNamed(() => import("@/pages/settings/AuditPage"), "AuditPage");
const SalesFormScreen = lazyNamed(() => import("@/features/sales/SalesFormScreen"), "SalesFormScreen");
const SalesSettingsPage = lazyNamed(() => import("@/pages/settings/SalesSettingsPage"), "SalesSettingsPage");
const PrivacyRequestsPage = lazyNamed(() => import("@/pages/settings/PrivacyRequestsPage"), "PrivacyRequestsPage");
const ImportDataPage = lazyNamed(() => import("@/pages/settings/ImportDataPage"), "ImportDataPage");

const PlansPage = lazyNamed(() => import("@/pages/PlansPage"), "PlansPage");
const NotFoundPage = lazyNamed(() => import("@/pages/errors/NotFoundPage"), "NotFoundPage");
const CheckoutPage = lazyNamed(() => import("@/pages/CheckoutPage"), "CheckoutPage");
const CheckoutSuccessPage = lazyNamed(() => import("@/pages/CheckoutSuccessPage"), "CheckoutSuccessPage");
const CheckoutCancelPage = lazyNamed(() => import("@/pages/CheckoutCancelPage"), "CheckoutCancelPage");
// --- Admin Master (dono da plataforma) — chunk único lazy ------------------
// Todas as sub-rotas /admin-master/* compartilham o mesmo chunk e só carregam
// quando o dono da plataforma navegar até essa área. Nenhuma dessas páginas
// pesa no bundle inicial.
const PlatformShell = lazyNamed(
  () => import("@/components/platform-admin/PlatformShell"),
  "PlatformShell",
);
const AdminMasterOverviewPage = lazyNamed(() => import("@/pages/admin-master/pages"), "OverviewPage");
const AdminMasterProductsPage = lazyNamed(() => import("@/pages/admin-master/pages"), "ProductsPage");
const AdminMasterTenantsPage = lazyNamed(() => import("@/pages/admin-master/pages"), "TenantsPage");
const AdminMasterCompaniesPage = lazyNamed(() => import("@/pages/admin-master/pages"), "CompaniesPage");
const AdminMasterUsersPage = lazyNamed(() => import("@/pages/admin-master/pages"), "UsersPage");
const AdminMasterPlansPage = lazyNamed(() => import("@/pages/admin-master/pages"), "PlansPage");
const AdminMasterBillingPage = lazyNamed(() => import("@/pages/admin-master/pages"), "BillingPage");
const AdminMasterIntegrationsPage = lazyNamed(() => import("@/pages/admin-master/pages"), "IntegrationsPage");
const AdminMasterApiKeysPage = lazyNamed(() => import("@/pages/admin-master/pages"), "ApiKeysPage");
const AdminMasterWebhooksPage = lazyNamed(() => import("@/pages/admin-master/pages"), "WebhooksPage");
const AdminMasterServicesPage = lazyNamed(() => import("@/pages/admin-master/pages"), "ServicesPage");
const AdminMasterAuditPage = lazyNamed(() => import("@/pages/admin-master/pages"), "AuditPage");
const AdminMasterLogsPage = lazyNamed(() => import("@/pages/admin-master/pages"), "LogsPage");
const AdminMasterHealthPage = lazyNamed(() => import("@/pages/admin-master/pages"), "HealthPage");
const AdminMasterSofiaPage = lazyNamed(() => import("@/pages/admin-master/pages"), "SofiaPage");
const AdminMasterStoragePage = lazyNamed(() => import("@/pages/admin-master/pages"), "StoragePage");
const AdminMasterAiMemoryPage = lazyNamed(() => import("@/pages/admin-master/pages"), "AiMemoryPage");
const AdminMasterAutomationPage = lazyNamed(() => import("@/pages/admin-master/pages"), "AutomationPage");
const AdminMasterSecurityPage = lazyNamed(() => import("@/pages/admin-master/pages"), "SecurityPage");
const AdminMasterSettingsPage = lazyNamed(() => import("@/pages/admin-master/pages"), "SettingsPage");

function withBoundary(scope: string, element: ReactElement) {
  return (
    <AppErrorBoundary scope={scope}>
      <Suspense fallback={<LoadingSkeleton />}>{element}</Suspense>
    </AppErrorBoundary>
  );
}

const guard = (path: string, element: ReactElement) => ({
  path,
  element: withBoundary(path, element),
  errorElement: <RouteErrorElement />,
});

const publicRoute = (path: string, element: ReactElement) => ({
  path,
  element: (
    <Suspense fallback={<LoadingSkeleton />}>{element}</Suspense>
  ),
  errorElement: <RouteErrorElement />,
});

const authenticatedStandaloneRoute = (path: string, element: ReactElement) => ({
  path,
  element: (
    <ProtectedRoute>
      <Suspense fallback={<LoadingSkeleton />}>{element}</Suspense>
    </ProtectedRoute>
  ),
  errorElement: <RouteErrorElement />,
});

interface GuardOpts {
  /** F1-C5: recurso e ação que o servidor exige (acesso efetivo do /me, lido pelo AccessGate). */
  access?: { resource: AccessResource; action?: AccessAction };
  superAdmin?: boolean;
}

function wrapGuards(element: ReactElement, opts: GuardOpts): ReactElement {
  let node = element;
  if (opts.access) node = <AccessGate resource={opts.access.resource} action={opts.access.action}>{node}</AccessGate>;
  if (opts.superAdmin) node = <SuperAdminGuard>{node}</SuperAdminGuard>;
  return node;
}

const protectedRoute = (path: string, element: ReactElement, opts: GuardOpts = {}) => ({
  path,
  element: withBoundary(path, wrapGuards(element, opts)),
  errorElement: <RouteErrorElement />,
});

const migratedProtectedRoute = (
  legacyPath: string,
  canonicalPath: string,
  element: ReactElement,
  opts: GuardOpts = {},
) => [
  protectedRoute(canonicalPath, element, opts),
  {
    path: legacyPath,
    element: <LegacyPathRedirect from={`/${legacyPath}`} to={`/${canonicalPath}`} />,
    errorElement: <RouteErrorElement />,
  },
];

const legacyAdminPaths = [
  "admin",
  "admin/tenants",
  "admin/users",
  "admin/plans",
  "admin/billing",
  "admin/marketplace",
  "admin/templates",
  "admin/flags",
  "admin/logs",
  "admin/audit",
  "admin/monitoring",
  "admin/providers",
  "admin/health",
];

export const router = createBrowserRouter([
  publicRoute("/", <LandingPage />),
  publicRoute("/privacidade", <LegalPage />),
  // Endereço próprio para os Termos de Uso, que o checkout pede que o cliente
  // aceite e que só existiam num diálogo da tela de login.
  publicRoute("/termos", <LegalPage />),
  publicRoute("/excluir-conta", <LegalPage />),
  publicRoute("/auth/login", <LoginPage />),
  publicRoute("/auth/register", <RegisterPage />),
  publicRoute("/auth/forgot", <ForgotPasswordPage />),
  publicRoute("/auth/forgot-password", <ForgotPasswordPage />),
  publicRoute("/auth/reset", <ResetPasswordPage />),
  publicRoute("/onboarding/first-login", <FirstLoginPage />),
  publicRoute("/auth/invite", <InvitePage />),
  publicRoute("/auth/accept", <AcceptInvitePage />),
  publicRoute("/auth/accept-invite", <AcceptInvitePage />),
  publicRoute("/auth/session-expired", <SessionExpiredPage />),
  authenticatedStandaloneRoute("/select-company", <SelectCompanyPage />),
  authenticatedStandaloneRoute("/onboarding", <OnboardingPage />),
  publicRoute("/pricing", <Navigate to="/precos" replace />),
  publicRoute("/precos", <PricingPage />),
  publicRoute("/checkout", <CheckoutPage />),
  publicRoute("/pricing/checkout", <CheckoutPage />),
  publicRoute("/checkout/success", <CheckoutSuccessPage />),
  publicRoute("/checkout/cancel", <CheckoutCancelPage />),
  {
    path: "/",
    element: (
      <ProtectedRoute>
        <AppShell />
      </ProtectedRoute>
    ),
    errorElement: <RouteErrorElement />,
    children: [
      { path: "app", element: <Navigate to="/dashboard" replace /> },
      // F1-A1: rotas do app de empresa geradas pelo registro único (menu = rotas).
      ...buildModuleRoutes(MODULE_REGISTRY),
      // F2-G3: formulário único (orçamento, venda e venda recorrente).
      protectedRoute("dashboard/vendas/novo", <SalesFormScreen />, { access: { resource: "sales", action: "create" } }),
      ...migratedProtectedRoute("whatsapp", "dashboard/whatsapp", <WhatsappPage />, { access: { resource: "inbox" } }),
      // F0-B5: the duplicated WhatsApp providers page left; old links land on the WhatsApp page.
      { path: "whatsapp/provedores", element: <Navigate to="/dashboard/whatsapp" replace /> },
      { path: "dashboard/whatsapp/provedores", element: <Navigate to="/dashboard/whatsapp" replace /> },
      { path: "telefone", element: <Navigate to="/dashboard/sofia" replace /> },
      { path: "dashboard/telefone", element: <Navigate to="/dashboard/sofia" replace /> },
      { path: "integrations", element: <Navigate to="/dashboard/configuracoes/integracoes" replace /> },
      { path: "integrations/legacy", element: <Navigate to="/dashboard/configuracoes/integracoes" replace /> },
      ...migratedProtectedRoute("settings/integrations", "dashboard/configuracoes/integracoes", <IntegrationsIndexPage />, { access: { resource: "settings" } }),
      ...migratedProtectedRoute("settings/integrations/oauth/callback", "dashboard/configuracoes/integracoes/oauth/retorno", <IntegrationOAuthCallbackPage />, { access: { resource: "settings" } }),
      protectedRoute("dashboard/configuracoes/integracoes/:provider", <IntegrationDetailPage />, { access: { resource: "settings" } }),
      // F1-C5: perfis de acesso e perfil de cada pessoa (as rotas do servidor exigem users.edit).
      protectedRoute("dashboard/configuracoes/usuarios-e-perfis", <AccessProfilesPage />, { access: { resource: "users", action: "edit" } }),
      // F1-D4: auditoria da empresa (GET /api/audit e /api/audit/export.csv exigem audit.view).
      protectedRoute("dashboard/configuracoes/auditoria", <AuditPage />, { access: { resource: "audit", action: "view" } }),
      // F2-G4: Configurações › Vendas (ler: settings.view; gravar: settings.edit, conferido pela C3).
      protectedRoute("dashboard/configuracoes/vendas", <SalesSettingsPage />, { access: { resource: "settings", action: "view" } }),
      // F2-H4: fila de pedidos de titulares (LGPD).
      protectedRoute("dashboard/configuracoes/privacidade-titulares", <PrivacyRequestsPage />, { access: { resource: "privacy_requests", action: "view" } }),
      // F2-G7: importar dados (planilha e migração de outro ERP); o servidor também exige create no destino.
      protectedRoute("dashboard/configuracoes/importar-dados", <ImportDataPage />, { access: { resource: "data_imports", action: "create" } }),
      { path: "settings/integrations/telnyx", element: <Navigate to="/dashboard/configuracoes/integracoes" replace /> },
      { path: "settings/integrations/sofia-telephony", element: <Navigate to="/dashboard/configuracoes/integracoes" replace /> },
      { path: "settings/integrations/:provider", element: <LegacyPathRedirect from="/settings/integrations" to="/dashboard/configuracoes/integracoes" /> },
      ...migratedProtectedRoute("contratos/modelos", "dashboard/contratos/modelos", <ContractTemplatesPage />, { access: { resource: "contracts" } }),
      ...migratedProtectedRoute("base-conhecimento", "dashboard/base-conhecimento", <KnowledgeBasePage />, { access: { resource: "sofia" } }),
      ...migratedProtectedRoute("agentes", "dashboard/agentes", <AgentsPage />, { access: { resource: "sofia" } }),
      ...migratedProtectedRoute("documentos-financeiros", "dashboard/documentos-financeiros", <FinancialDocumentsPage />, { access: { resource: "documents" } }),
      ...migratedProtectedRoute("developers", "dashboard/desenvolvedores", <DevelopersPage />, { access: { resource: "settings" } }),
      ...migratedProtectedRoute("health-score", "dashboard/saude-negocio", <HealthScorePage />, { access: { resource: "reports" } }),
      ...migratedProtectedRoute("monitoring", "dashboard/monitoramento", <MonitoringPage />, { access: { resource: "settings" } }),
      ...migratedProtectedRoute("operational-intelligence", "dashboard/inteligencia", <OperationalIntelligencePage />, { access: { resource: "reports" } }),
      guard("dashboard/planos", <PlansPage />),
      { path: "planos", element: <LegacyPathRedirect from="/planos" to="/dashboard/planos" /> },
      { path: "plans", element: <LegacyPathRedirect from="/plans" to="/dashboard/planos" /> },
      // Super Admin DZ23 — área restrita
      ...legacyAdminPaths.map((path) => (
        protectedRoute(path, <LegacyPlatformAdminRedirect />, { superAdmin: true })
      )),
      // Admin Master — Dono da Plataforma. Gate visual em PlatformShell
      // (checa role/effectiveRole/permissions). Todas as sub-rotas lazy.
      {
        path: "dashboard/administracao",
        element: withBoundary("/dashboard/administracao", <PlatformShell />),
        errorElement: <RouteErrorElement />,
        children: [
          { index: true, element: <Navigate to="visao-geral" replace /> },
          { path: "visao-geral", element: withBoundary("/dashboard/administracao/visao-geral", <AdminMasterOverviewPage />) },
          { path: "produtos", element: withBoundary("/dashboard/administracao/produtos", <AdminMasterProductsPage />) },
          { path: "organizacoes", element: withBoundary("/dashboard/administracao/organizacoes", <AdminMasterTenantsPage />) },
          { path: "empresas", element: withBoundary("/dashboard/administracao/empresas", <AdminMasterCompaniesPage />) },
          { path: "usuarios", element: withBoundary("/dashboard/administracao/usuarios", <AdminMasterUsersPage />) },
          { path: "planos", element: withBoundary("/dashboard/administracao/planos", <AdminMasterPlansPage />) },
          { path: "cobranca", element: withBoundary("/dashboard/administracao/cobranca", <AdminMasterBillingPage />) },
          { path: "integracoes", element: withBoundary("/dashboard/administracao/integracoes", <AdminMasterIntegrationsPage />) },
          { path: "chaves-api", element: withBoundary("/dashboard/administracao/chaves-api", <AdminMasterApiKeysPage />) },
          { path: "avisos-automaticos", element: withBoundary("/dashboard/administracao/avisos-automaticos", <AdminMasterWebhooksPage />) },
          { path: "servicos", element: withBoundary("/dashboard/administracao/servicos", <AdminMasterServicesPage />) },
          { path: "auditoria", element: withBoundary("/dashboard/administracao/auditoria", <AdminMasterAuditPage />) },
          { path: "registros", element: withBoundary("/dashboard/administracao/registros", <AdminMasterLogsPage />) },
          { path: "saude", element: withBoundary("/dashboard/administracao/saude", <AdminMasterHealthPage />) },
          { path: "sofia", element: withBoundary("/dashboard/administracao/sofia", <AdminMasterSofiaPage />) },
          { path: "arquivos", element: withBoundary("/dashboard/administracao/arquivos", <AdminMasterStoragePage />) },
          { path: "memoria-ia", element: withBoundary("/dashboard/administracao/memoria-ia", <AdminMasterAiMemoryPage />) },
          { path: "automacao", element: withBoundary("/dashboard/administracao/automacao", <AdminMasterAutomationPage />) },
          { path: "seguranca", element: withBoundary("/dashboard/administracao/seguranca", <AdminMasterSecurityPage />) },
          { path: "configuracoes", element: withBoundary("/dashboard/administracao/configuracoes", <AdminMasterSettingsPage />) },
        ],
      },
      { path: "admin-master/*", element: <LegacyAdminRedirect /> },
    ],
  },
  // Curinga PÚBLICO, fora do ProtectedRoute.
  //
  // Ele vivia dentro do bloco autenticado e mandava para `/dashboard`, então um
  // visitante que errasse o endereço caía no formulário de login sem entender o
  // porquê — e o rastreador via a mesma tela, com HTTP 200. Uma página de erro
  // não pode exigir autenticação para dizer que a página não existe.
  publicRoute("*", <NotFoundPage />),
]);
