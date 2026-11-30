import { Link } from "react-router";
import { Check, Plus, Settings2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import type { IntegrationProvider } from "@/types/integrations";
import { useIntegrationConnection } from "@/services/integrations.service";
import { cn } from "@/lib/utils";
import { runtime } from "@/config/runtime";
import { CATEGORY_LABELS } from "@/types/integrations";
import { ProviderLogo } from "./ProviderLogo";
import {
  isSelfServiceProvider,
  useIntegrationConnectionState,
} from "@/services/integration-connections.service";
import {
  isOAuthProvider,
  useOAuthConnection,
} from "@/services/integration-oauth.service";
import { resolveIntegrationAvailability } from "@/services/integration-availability";

interface Props {
  provider: IntegrationProvider;
  connectionLookupState?: "loading" | "ready" | "error";
}

export function IntegrationCard({ provider, connectionLookupState = "ready" }: Props) {
  const conn = useIntegrationConnection(provider.id);
  const managedConnection = useIntegrationConnectionState(provider.id).connection;
  const selfService = isSelfServiceProvider(provider.id);
  const oauthSelfService = isOAuthProvider(provider.id);
  const oauthConnection = useOAuthConnection(provider.id).connection;
  const status = managedConnection?.status
    ?? oauthConnection?.status
    ?? conn?.status
    ?? "not_connected";
  const availability = resolveIntegrationAvailability(provider);
  const unavailable = availability === "catalog";
  const lookupUnavailable = connectionLookupState === "error" && (selfService || oauthSelfService);
  const lookupLoading = connectionLookupState === "loading" && (selfService || oauthSelfService);
  const target = provider.managementPath ?? `/dashboard/configuracoes/integracoes/${provider.id}`;
  const primaryLabel =
    provider.managementPath
      ? "Abrir integração"
      : selfService || oauthSelfService
        ? lookupUnavailable ? "Ver detalhes" : managedConnection || oauthConnection ? "Gerenciar" : "Conectar"
      : availability === "managed"
        ? "Como funciona"
        : status === "connected" || status === "advanced_mode"
      ? "Gerenciar"
      : runtime.USE_REST_API
        ? "Ver disponibilidade"
        : provider.primaryAuth === "oauth"
        ? `Conectar com ${provider.name}`
        : "Configurar";

  return (
    <Card className="group rounded-2xl border-border/80 bg-card shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/25 hover:shadow-md">
      <CardContent className="flex min-h-52 h-full flex-col gap-3 p-5">
        <div className="flex items-start justify-between gap-3">
          <ProviderLogo
            providerId={provider.id}
            providerName={provider.name}
            initials={provider.logoInitials}
            className={cn(provider.accent)}
          />
          {unavailable ? (
            <Badge variant="outline" className="rounded-full">Em preparação</Badge>
          ) : lookupUnavailable ? (
            <Badge variant="destructive" className="rounded-full px-2.5">Status indisponível</Badge>
          ) : lookupLoading ? (
            <Badge variant="outline" className="rounded-full px-2.5">Verificando…</Badge>
          ) : status === "connected" || status === "advanced_mode" ? (
            <Badge className="gap-1 rounded-full border-0 bg-emerald-100 px-2.5 text-emerald-700 hover:bg-emerald-100">
              <Check className="h-3 w-3" /> Conectado
            </Badge>
          ) : selfService || oauthSelfService ? (
            <Badge variant="secondary" className="rounded-full px-2.5">Desconectado</Badge>
          ) : availability === "operational" ? (
            // emerald-600 com texto branco media 3,56:1; o 700 leva a 5,0.
            <Badge className="rounded-full bg-emerald-700 hover:bg-emerald-700">Operacional</Badge>
          ) : availability === "managed" ? (
            <Badge variant="secondary" className="rounded-full">Gerenciada</Badge>
          ) : null}
        </div>
        <div className="min-w-0">
          <h3 className="text-base font-bold leading-tight tracking-tight">{provider.name}</h3>
        </div>
        <p className="text-sm leading-5 text-muted-foreground line-clamp-2">{provider.shortDescription}</p>
        {provider.availabilityNote ? (
          <p className="text-xs leading-5 text-muted-foreground">{provider.availabilityNote}</p>
        ) : null}
        {conn?.accountLabel ? (
          <p className="text-xs text-muted-foreground">
            Conectada como <span className="text-foreground font-medium">{conn.accountLabel}</span>
          </p>
        ) : null}
        <div className="mt-auto flex items-center justify-between gap-3 pt-2">
          <Badge variant="secondary" className="rounded-md font-normal">
            {CATEGORY_LABELS[provider.category]}
          </Badge>
          {unavailable ? (
            <Button size="sm" variant="outline" disabled title="Integração indisponível até existir contrato backend e validação ponta a ponta.">
              <Plus className="h-3.5 w-3.5" /> Em breve
            </Button>
          ) : (
            <Button asChild size="sm" variant="outline" className="rounded-xl bg-background px-3 shadow-none transition-colors group-hover:border-primary/40">
              <Link to={target}>
                {status === "connected" || status === "advanced_mode" ? <Settings2 className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
                {primaryLabel}
              </Link>
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
