import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/sonner";
import { AuthProvider } from "@/contexts/AuthContext";
import { TenantProvider } from "@/contexts/TenantContext";
import { ThemeApplier } from "@/components/system/ThemeApplier";
import { HttpAuthBridge } from "@/components/system/HttpAuthBridge";
import { WorkspaceProvider } from "@/providers/WorkspaceProvider";
import { SubscriptionProvider } from "@/features/billing/SubscriptionProvider";
import { queryClient } from "@/lib/query-client";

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
              {children}
              <Toaster richColors />
            </WorkspaceProvider>
          </SubscriptionProvider>
        </TenantProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}
