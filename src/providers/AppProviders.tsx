import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/sonner";
import { AuthProvider } from "@/contexts/AuthContext";
import { TenantProvider } from "@/contexts/TenantContext";
import { StepUpDialog } from "@/components/auth/StepUpDialog";
import { ThemeApplier } from "@/components/system/ThemeApplier";
import { HttpAuthBridge } from "@/components/system/HttpAuthBridge";
import { CompanyZoneProvider } from "@/providers/CompanyZoneProvider";
import { WorkspaceProvider } from "@/providers/WorkspaceProvider";
import { SubscriptionProvider } from "@/features/billing/SubscriptionProvider";
import { queryClient } from "@/lib/query-client";
import { installSessionCacheGuard } from "@/lib/session-cache-guard";

// F02-FIX4 item 1: fim de sessão (saída, 401, renovação recusada, troca de usuário) esvazia o
// cache do React Query e os rascunhos. Ligado uma vez, junto do cliente que o app usa.
installSessionCacheGuard(queryClient);

export interface AppProvidersProps {
  children: ReactNode;
  /**
   * F1-E2: o `TenantProvider` fica fora do router; na troca de empresa ele usa esta função para
   * ir ao Início (a raiz passa `router.navigate`).
   */
  navigateAfterCompanySwitch?: (path: string) => unknown;
}

export function AppProviders({ children, navigateAfterCompanySwitch }: AppProvidersProps) {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <TenantProvider navigateAfterSwitch={navigateAfterCompanySwitch}>
          <SubscriptionProvider>
            <WorkspaceProvider>
              <ThemeApplier />
              <HttpAuthBridge />
              <CompanyZoneProvider>{children}</CompanyZoneProvider>
              <StepUpDialog />
              <Toaster richColors />
            </WorkspaceProvider>
          </SubscriptionProvider>
        </TenantProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}
