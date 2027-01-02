import { Link, useNavigate } from "react-router";
import { LogIn, RefreshCcw, TimerOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StateShell } from "@/components/common/states/StateShell";
import { useAuthStore } from "@/stores/authStore";
import { useQueryClient } from "@tanstack/react-query";

/**
 * Public page for `/auth/session-expired`. Distinct from the inline
 * SessionExpiredState boundary so deep links (e.g. from an email that opened
 * after the token expired) land somewhere real without a redirect loop.
 */
export function SessionExpiredPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();

  const retry = async () => {
    // Clear any cached protected data before retrying so we don't render
    // stale content while the refresh happens.
    await qc.cancelQueries();
    qc.clear();
    navigate(-1);
  };

  const goLogin = () => {
    useAuthStore.getState().endedByServer();
    navigate("/auth/login", { replace: true });
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <StateShell
        icon={TimerOff}
        tone="info"
        title="Sessão expirada"
        description="Por segurança, sua sessão foi encerrada. Você pode tentar de novo ou entrar novamente."
        action={
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={retry}>
              <RefreshCcw className="mr-1.5 h-3.5 w-3.5" /> Tentar novamente
            </Button>
            <Button size="sm" onClick={goLogin} asChild>
              <Link to="/auth/login">
                <LogIn className="mr-1.5 h-3.5 w-3.5" /> Entrar novamente
              </Link>
            </Button>
          </div>
        }
      />
    </div>
  );
}

export default SessionExpiredPage;
