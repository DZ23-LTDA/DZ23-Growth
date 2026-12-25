import { ExternalLink, Loader2, ShieldCheck } from "lucide-react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  useOAuthConnection,
  useOAuthMutations,
  type OAuthProviderId,
} from "@/services/integration-oauth.service";
import type { IntegrationProvider } from "@/types/integrations";

interface Props {
  provider: IntegrationProvider;
  providerId: OAuthProviderId;
}

export function OAuthConnectionPanel({ provider, providerId }: Props) {
  const companyZone = useCompanyZone();
  const { connection, isLoading, error } = useOAuthConnection(providerId);
  const { start, disconnect } = useOAuthMutations(providerId);

  const connect = async () => {
    try {
      const result = await start.mutateAsync();
      const state = new URL(result.authorizationUrl).searchParams.get("state");
      if (!state) throw new Error("O provedor não devolveu um estado OAuth válido.");
      window.sessionStorage.setItem(`dz23:oauth:${state}`, providerId);
      window.location.assign(result.authorizationUrl);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Não foi possível iniciar a conexão.");
    }
  };

  const revoke = async () => {
    try {
      await disconnect.mutateAsync();
      toast.success(`${provider.name} foi desconectado com segurança.`);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Não foi possível revogar a conexão.");
    }
  };

  return (
    <Card className="sofia-surface">
      <CardContent className="space-y-4 p-5">
        <div className="flex items-start gap-3">
          <span className="rounded-xl bg-emerald-50 p-2 text-emerald-700">
            <ShieldCheck className="h-5 w-5" />
          </span>
          <div>
            <h3 className="font-semibold">Conexão segura com {provider.name}</h3>
            <p className="text-sm text-muted-foreground">
              Autorize no provedor. O DZ23 protege os tokens no servidor e você pode revogar o acesso aqui.
            </p>
          </div>
        </div>

        {isLoading ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Consultando conexão…
          </p>
        ) : error ? (
          <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
            Não foi possível consultar o estado da conexão.
          </p>
        ) : connection?.status === "connected" ? (
          <div className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50/60 p-4">
            <div>
              <p className="font-medium text-emerald-900">Conectado</p>
              <p className="text-sm text-emerald-800">
                {connection.accountLabel ?? "Conta autorizada"}
                {connection.expiresAt
                  ? ` · acesso renovável até ${formatInstant(connection.expiresAt, companyZone, "completo")}`
                  : ""}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={connect} disabled={start.isPending}>
                Reautorizar <ExternalLink className="h-4 w-4" />
              </Button>
              <Button variant="destructive" onClick={revoke} disabled={disconnect.isPending}>
                {disconnect.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                Desconectar
              </Button>
            </div>
          </div>
        ) : (
          <Button onClick={connect} disabled={start.isPending}>
            {start.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            Conectar com {provider.name}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
