import { Navigate, useLocation } from "react-router";
import { useAuth } from "@/hooks/useAuth";
import { useAuthStore } from "@/stores/authStore";
import { requiresTenantOnboarding } from "@/services/auth/onboarding-policy";

export function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, loading } = useAuth();
  const hasPersistedSession = useAuthStore((s) => s.isAuthenticated());
  const onboardingRequired = useAuthStore((s) => s.onboardingRequired);
  const backendRole = useAuthStore((s) => s.user?.backendRole);
  const location = useLocation();
  const authenticated = isAuthenticated || hasPersistedSession;
  if (loading && !authenticated) return null;
  if (!authenticated) {
    const redirect = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/auth/login?redirect=${redirect}`} replace />;
  }
  if (requiresTenantOnboarding({ onboardingRequired, backendRole }) && location.pathname !== "/onboarding") {
    return <Navigate to="/onboarding" replace />;
  }
  return <>{children}</>;
}
