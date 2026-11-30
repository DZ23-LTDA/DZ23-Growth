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

export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <TenantProvider>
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
