import { Navigate, useLocation } from "react-router";
import { RefreshCcw, ServerCrash } from "lucide-react";
import { StateShell } from "@/components/common/states/StateShell";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/useAuth";
import { useAuthStore } from "@/stores/authStore";
import { requiresTenantOnboarding } from "@/services/auth/onboarding-policy";

export function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, loading, serverUnavailable } = useAuth();
  const hasPersistedSession = useAuthStore((s) => s.isAuthenticated());
  const savedSession = useAuthStore((s) => Boolean(s.sessionId));
  const onboardingRequired = useAuthStore((s) => s.onboardingRequired);
  const backendRole = useAuthStore((s) => s.user?.backendRole);
  const location = useLocation();
  const authenticated = isAuthenticated || hasPersistedSession;
  if (loading && !authenticated) return null;
  // Só quem ainda não entrou: a sessão renovada sem os dados da pessoa abriria um painel vazio.
  if (!isAuthenticated && serverUnavailable && savedSession) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-4">
        <StateShell
          icon={ServerCrash}
          tone="warning"
          title="O sistema não respondeu"
          description="Você continua conectado e não precisa entrar de novo. Confira a internet e tente outra vez em instantes."
          action={
            <Button size="sm" onClick={() => window.location.reload()}>
              <RefreshCcw className="mr-1.5 h-3.5 w-3.5" /> Tentar de novo
            </Button>
          }
        />
      </div>
    );
  }
  if (!authenticated) {
    const redirect = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/auth/login?redirect=${redirect}`} replace />;
  }
  if (requiresTenantOnboarding({ onboardingRequired, backendRole }) && location.pathname !== "/onboarding") {
    return <Navigate to="/onboarding" replace />;
  }
  return <>{children}</>;
}
