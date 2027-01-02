import { Navigate, createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import "@/styles.css";

import { AppErrorBoundary } from "@/components/common/AppErrorBoundary";
import { ProtectedRoute } from "@/components/common/ProtectedRoute";
import { AdminMasterPlatformShell } from "@/components/platform-admin/PlatformShell";
import { AppProviders } from "@/providers/AppProviders";
import { LoginPage } from "@/pages/auth/LoginPage";
import { ForgotPasswordPage } from "@/pages/auth/ForgotPasswordPage";
import { NotFoundPage } from "@/pages/errors/NotFoundPage";
import {
  AiMemoryPage,
  ApiKeysPage,
  AuditPage,
  AutomationPage,
  BillingPage,
  CompaniesPage,
  HealthPage,
  IntegrationsPage,
  LogsPage,
  OverviewPage,
  ProductsPage,
  PlansPage,
  SecurityPage,
  ServicesPage,
  SettingsPage,
  SofiaPage,
  StoragePage,
  TenantsPage,
  UsersPage,
  WebhooksPage,
} from "@/pages/admin-master/pages";
import { StoppedWorkPage } from "@/pages/admin-master/StoppedWorkPage";

const router = createBrowserRouter([
  { path: "/auth/login", element: <LoginPage /> },
  { path: "/login", element: <Navigate to="/auth/login" replace /> },
  { path: "/auth/forgot", element: <ForgotPasswordPage /> },
  { path: "/auth/forgot-password", element: <ForgotPasswordPage /> },
  {
    path: "/",
    element: <ProtectedRoute><AdminMasterPlatformShell /></ProtectedRoute>,
    children: [
      { index: true, element: <Navigate to="/visao-geral" replace /> },
      { path: "visao-geral", element: <OverviewPage /> },
      { path: "produtos", element: <ProductsPage /> },
      { path: "organizacoes", element: <TenantsPage /> },
      { path: "empresas", element: <CompaniesPage /> },
      { path: "usuarios", element: <UsersPage /> },
      { path: "planos", element: <PlansPage /> },
      { path: "cobranca", element: <BillingPage /> },
      { path: "integracoes", element: <IntegrationsPage /> },
      { path: "chaves-api", element: <ApiKeysPage /> },
      { path: "avisos-automaticos", element: <WebhooksPage /> },
      { path: "o-que-parou", element: <StoppedWorkPage /> },
      { path: "servicos", element: <ServicesPage /> },
      { path: "auditoria", element: <AuditPage /> },
      { path: "registros", element: <LogsPage /> },
      { path: "saude", element: <HealthPage /> },
      { path: "sofia", element: <SofiaPage /> },
      { path: "arquivos", element: <StoragePage /> },
      { path: "memoria-ia", element: <AiMemoryPage /> },
      { path: "automacao", element: <AutomationPage /> },
      { path: "seguranca", element: <SecurityPage /> },
      { path: "configuracoes", element: <SettingsPage /> },
    ],
  },
  { path: "*", element: <NotFoundPage /> },
]);

export default function AdminMasterRoot() {
  return <AppErrorBoundary scope="admin-master"><AppProviders><RouterProvider router={router} /></AppProviders></AppErrorBoundary>;
}
