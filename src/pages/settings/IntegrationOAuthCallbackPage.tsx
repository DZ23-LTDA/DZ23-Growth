import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";

import { OAuthCallbackState, type OAuthCallbackPhase } from "@/components/integrations/OAuthCallbackState";
import { Button } from "@/components/ui/button";
import { usePageTitle } from "@/hooks/usePageTitle";
import { completeOAuth, isOAuthProvider } from "@/services/integration-oauth.service";

export function IntegrationOAuthCallbackPage() {
  usePageTitle("Conectando integração");
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [phase, setPhase] = useState<OAuthCallbackPhase>("pending");
  const [message, setMessage] = useState("Validando a autorização com segurança.");

  useEffect(() => {
    const providerError = params.get("error");
    const providerDescription = params.get("error_description");
    const code = params.get("code");
    const state = params.get("state");

    if (providerError) {
      setPhase("error");
      setMessage(providerDescription ?? "A autorização foi cancelada ou recusada pelo provedor.");
      return;
    }
    if (!code || !state) {
      setPhase("error");
      setMessage("O provedor não devolveu os dados necessários para concluir a conexão.");
      return;
    }
    const providerId = window.sessionStorage.getItem(`dz23:oauth:${state}`);
    if (!providerId || !isOAuthProvider(providerId)) {
      setPhase("error");
      setMessage("Esta autorização não corresponde a uma conexão iniciada neste navegador.");
      return;
    }

    let active = true;
    void completeOAuth({ providerId, code, state })
      .then((connection) => {
        if (!active) return;
        window.sessionStorage.removeItem(`dz23:oauth:${state}`);
        setPhase("success");
        setMessage("Conta conectada. Você será redirecionado para a integração.");
        window.setTimeout(() => {
          navigate(`/dashboard/configuracoes/integracoes/${connection.providerId}`, { replace: true });
        }, 800);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setPhase("error");
        setMessage(cause instanceof Error ? cause.message : "Não foi possível concluir a conexão.");
      });

    return () => {
      active = false;
    };
  }, [navigate, params]);

  return (
    <div className="mx-auto max-w-md space-y-6 py-10">
      <OAuthCallbackState
        phase={phase}
        message={message}
      />
      {phase === "error" ? (
        <Button asChild variant="outline" className="w-full">
          <Link to="/dashboard/configuracoes/integracoes">Voltar às integrações</Link>
        </Button>
      ) : null}
    </div>
  );
}
