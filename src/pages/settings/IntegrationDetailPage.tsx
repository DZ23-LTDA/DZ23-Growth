import { useMemo } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ArrowLeft, ExternalLink, Info } from "lucide-react";
import { toast } from "sonner";
import { formatInstant, type InstantZone } from "@/lib/instante";
import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { SectionHeader } from "@/components/common/SectionHeader";
import { ConnectOAuthButton } from "@/components/integrations/ConnectOAuthButton";
import { DisconnectIntegrationDialog } from "@/components/integrations/DisconnectIntegrationDialog";
import { ReconnectButton } from "@/components/integrations/ReconnectButton";
import { AdvancedApiKeyPanel } from "@/components/integrations/AdvancedApiKeyPanel";
import { IntegrationPermissionsPreview } from "@/components/integrations/IntegrationPermissionsPreview";
import { IntegrationAuditTrail } from "@/components/integrations/IntegrationAuditTrail";
import {
  getProvider,
  useIntegrationActions,
  useIntegrationAudit,
  useIntegrationConnection,
} from "@/services/integrations.service";
import { usePageTitle } from "@/hooks/usePageTitle";
import { runtime } from "@/config/runtime";
import { SelfServiceIntegrationPanel } from "@/components/integrations/SelfServiceIntegrationPanel";
import { OAuthConnectionPanel } from "@/components/integrations/OAuthConnectionPanel";
import { OAuthOperationsPanel } from "@/components/integrations/OAuthOperationsPanel";
import { isOAuthProvider, useOAuthConnection } from "@/services/integration-oauth.service";
import {
  INTEGRATION_STATE_DESCRIPTIONS,
  integrationState,
  localSnapshot,
  oauthSnapshot,
  resolveIntegrationDetailStatus,
  selfServiceSnapshot,
} from "./integration-status";
import { IntegrationStateBadge, IntegrationStateFacts } from "./IntegrationsIndexPage";
import {
  isSelfServiceProvider,
  useIntegrationConnectionState,
  type SelfServiceProviderId,
} from "@/services/integration-connections.service";
import { resolveIntegrationAvailability } from "@/services/integration-availability";

function formatDate(iso: string | undefined, zone: InstantZone) {
  return formatInstant(iso, zone, "completo");
}

export function IntegrationDetailPage() {
  const companyZone = useCompanyZone();
  const { provider: providerId = "" } = useParams();
  const navigate = useNavigate();
  const provider = useMemo(() => getProvider(providerId), [providerId]);
  const conn = useIntegrationConnection(providerId);
  const audit = useIntegrationAudit(providerId);
  const actions = useIntegrationActions(providerId);
  const backendMode = runtime.USE_REST_API;
  const selfService = provider ? isSelfServiceProvider(provider.id) : false;
  const oauthSelfService = provider ? isOAuthProvider(provider.id) : false;
  const managedConnectionQuery = useIntegrationConnectionState(providerId);
  const oauthConnectionQuery = useOAuthConnection(providerId);
  const managedConnection = managedConnectionQuery.connection;
  const oauthConnection = oauthConnectionQuery.connection;
  usePageTitle(provider ? `${provider.name} • Integrações` : "Integração");

  if (!provider) {
    return (
      <div className="space-y-4">
        <Button asChild variant="ghost"><Link to="/dashboard/configuracoes/integracoes"><ArrowLeft className="h-4 w-4" /> Voltar</Link></Button>
        <p className="text-sm text-muted-foreground">Integração não encontrada.</p>
      </div>
    );
  }

  const status = resolveIntegrationDetailStatus({
    selfService,
    oauthSelfService,
    managedStatus: managedConnection?.status,
    oauthStatus: oauthConnection?.status,
    legacyStatus: conn?.status,
  });
  // F1-B6: o estado exibido vem só do que o servidor confirmou; o armazenamento
  // local do navegador nunca faz uma integração aparecer como conectada.
  const snapshot = selfService
    ? managedConnection ? selfServiceSnapshot(managedConnection) : undefined
    : oauthSelfService
      ? oauthConnection ? oauthSnapshot(oauthConnection) : undefined
      : localSnapshot(conn);
  const state = integrationState(snapshot);
  const availability = resolveIntegrationAvailability(provider);
  const isCatalog = availability === "catalog";
  const isManaged = availability === "managed";
  const lookupUnavailable = (selfService && managedConnectionQuery.isError)
    || (oauthSelfService && oauthConnectionQuery.isError);
  const canOAuth = provider.authKinds.includes("oauth");
  const hasAdvanced = !!provider.advancedApiKey;
  const isConnected = status === "connected" || status === "advanced_mode";
  const developersProvider = provider.id === "api_keys" || provider.id === "webhooks";

  const handleOAuth = () => {
    if (!canOAuth) return;
    if (backendMode) {
      toast.error("Conexao de integracao requer backend seguro com criptografia e auditoria.");
      return;
    }
    actions.connectOAuth({ accountLabel: "voce@empresa.com", scopes: provider.oauth?.scopes });
    toast.success(`Conectando com ${provider.name}...`);
  };

  return (
    <div className="space-y-6">
      <Button asChild variant="ghost" className="w-fit">
        <Link to="/dashboard/configuracoes/integracoes"><ArrowLeft className="h-4 w-4" /> Todas as integrações</Link>
      </Button>

      <SectionHeader
        eyebrow={`Integração · ${provider.vendor}`}
        title={provider.name}
        description={provider.shortDescription}
        action={
          lookupUnavailable ? (
            <Badge variant="destructive">Status indisponível</Badge>
          ) : isCatalog ? (
            <Badge variant="outline">Catálogo</Badge>
          ) : isManaged ? (
            <Badge variant="secondary">Gerenciada pelo DZ23</Badge>
          ) : (
            <IntegrationStateBadge state={state} />
          )
        }
      />

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          {selfService && !isCatalog ? (
            <Card className="sofia-surface">
              <CardContent className="p-5">
                <SelfServiceIntegrationPanel
                  provider={{ ...provider, id: provider.id as SelfServiceProviderId }}
                />
              </CardContent>
            </Card>
          ) : null}

          {isOAuthProvider(provider.id) && !isCatalog ? (
            <>
              <OAuthConnectionPanel
                provider={provider}
                providerId={provider.id}
              />
              <OAuthOperationsPanel
                providerId={provider.id}
                connected={oauthConnection?.status === "connected"}
              />
            </>
          ) : null}

          {provider.id === "focus_nfe" ? (
            <Card className="sofia-surface">
              <CardContent className="space-y-3 p-5">
                <h3 className="text-sm font-semibold">
                  Operação fiscal nativa
                </h3>
                <p className="text-sm text-muted-foreground">
                  {`A credencial ${provider.name} é usada pelo módulo Fiscal para emitir, consultar, baixar XML/DANFE e cancelar documentos compatíveis. O módulo precisa estar instalado para liberar as rotas operacionais.`}
                </p>
                <Button asChild variant="outline">
                  <Link to="/dashboard/fiscal">
                    Abrir módulo Fiscal
                  </Link>
                </Button>
              </CardContent>
            </Card>
          ) : null}

          <Card className="sofia-surface">
            <CardContent className="space-y-4 p-5">
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Info className="h-4 w-4" /> O que o DZ23 poderá acessar
              </div>
              <IntegrationPermissionsPreview permissions={provider.permissions} />
              <p className="text-xs text-muted-foreground">
                Você pode revogar o acesso a qualquer momento. Nenhum dado é compartilhado antes da sua confirmação.
              </p>
            </CardContent>
          </Card>

          {isCatalog || (!selfService && !oauthSelfService) ? <Card className="sofia-surface">
            <CardContent className="space-y-4 p-5">
              <h3 className="text-sm font-semibold">Ações</h3>
              {isCatalog ? (
                <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                  Este conector está no catálogo técnico, mas ainda não está liberado para conexão nesta empresa.
                  O DZ23 não solicitará nem armazenará credenciais enquanto o fluxo operacional não estiver disponível.
                </p>
              ) : isManaged ? (
                <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
                  Esta integração é operada e protegida pelo DZ23. A disponibilidade depende do plano e da
                  configuração comercial da empresa; nenhuma chave do provedor precisa ser informada aqui.
                </p>
              ) : backendMode ? (
                <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
                  {developersProvider
                    ? "Esta integração possui operação real no painel API & Desenvolvedores, com criação, teste, auditoria e revogação."
                    : "Esta integração possui um fluxo operacional próprio no DZ23. Use o painel indicado para conectar, consultar o estado e revogar o acesso com segurança."}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {isManaged ? (
                  <Button asChild>
                    <Link to="/planos">Ver planos e disponibilidade</Link>
                  </Button>
                ) : null}

                {!isCatalog && !isManaged && backendMode && developersProvider ? (
                  <Button asChild>
                    <Link to="/developers">
                      Abrir API & Desenvolvedores
                    </Link>
                  </Button>
                ) : null}

                {!isCatalog && !isManaged && !isConnected && canOAuth ? (
                  <ConnectOAuthButton
                    provider={provider}
                    loading={status === "connecting"}
                    disabled={backendMode}
                    label={backendMode ? "Conexao via Admin Master" : undefined}
                    onClick={handleOAuth}
                  />
                ) : null}

                {!isCatalog && !isManaged && isConnected ? (
                  <>
                    <Button
                      variant="outline"
                      disabled={backendMode}
                      onClick={() => {
                        actions.markExpired();
                        toast.message("Token marcado como expirado localmente.");
                      }}
                    >
                      Marcar expirado
                    </Button>
                    <DisconnectIntegrationDialog
                      provider={provider}
                      disabled={backendMode}
                      onConfirm={() => {
                        actions.disconnect();
                        toast.success(`${provider.name} desconectada.`);
                      }}
                    />
                  </>
                ) : null}

                {!isCatalog && !isManaged && (status === "requires_reconnect" || status === "expired") ? (
                  <ReconnectButton providerName={provider.name} disabled={backendMode} onClick={() => actions.reconnect()} />
                ) : null}

                {provider.oauth?.docsUrl ? (
                  <Button asChild variant="ghost">
                    <a href={provider.oauth.docsUrl} target="_blank" rel="noreferrer">
                      Docs do provedor <ExternalLink className="h-4 w-4" />
                    </a>
                  </Button>
                ) : null}
              </div>

              {!isCatalog && !isManaged && !canOAuth ? (
                <p className="text-xs text-muted-foreground">
                  Este provedor nao oferece login OAuth. A configuracao segura deve ser feita pelo fluxo backend correspondente.
                </p>
              ) : null}

              {!isCatalog && !isManaged && hasAdvanced ? (
                <>
                  <Separator />
                  <AdvancedApiKeyPanel
                    provider={provider}
                    disabled={backendMode}
                    onSubmit={(label) => {
                      if (backendMode) return;
                      actions.connectApiKey(label);
                      toast.success("Chave manual registrada (modo avançado).");
                    }}
                  />
                </>
              ) : null}
            </CardContent>
          </Card> : null}

          <Card className="sofia-surface">
            <CardContent className="space-y-3 p-5">
              <h3 className="text-sm font-semibold">Histórico</h3>
              <IntegrationAuditTrail events={audit} />
            </CardContent>
          </Card>
        </div>

        <aside className="space-y-4">
          <Card className="sofia-surface">
            <CardContent className="space-y-3 p-5 text-sm">
              <h3 className="font-semibold">Status</h3>
              {isCatalog || isManaged ? (
                <p className="text-muted-foreground">
                  {provider.availabilityNote
                    ?? (isManaged
                      ? "Serviço gerenciado pelo DZ23 conforme o plano contratado."
                      : "Conector visível para consulta, ainda sem vínculo de conta disponível.")}
                </p>
              ) : lookupUnavailable ? (
                <p className="text-muted-foreground">
                  O servidor não confirmou o estado desta integração. Nada foi alterado; consulte novamente em instantes.
                </p>
              ) : (
                <>
                  <p className="text-xs text-muted-foreground">{INTEGRATION_STATE_DESCRIPTIONS[state]}</p>
                  <IntegrationStateFacts
                    state={state}
                    snapshot={snapshot}
                    scope={provider.scope}
                    connectedBy={!selfService && !oauthSelfService ? conn?.connectedBy : undefined}
                  />
                </>
              )}
              {isCatalog || isManaged || selfService || lookupUnavailable ? null : oauthSelfService ? (
                <dl className="space-y-2 text-muted-foreground">
                  <div className="flex justify-between gap-3"><dt>Conta</dt><dd className="text-foreground">{oauthConnection?.accountLabel ?? "Conta autorizada"}</dd></div>
                  <div className="flex justify-between gap-3"><dt>Conectado em</dt><dd className="text-foreground">{formatDate(oauthConnection?.connectedAt, companyZone)}</dd></div>
                  <div className="flex justify-between gap-3"><dt>Última atualização</dt><dd className="text-foreground">{formatDate(oauthConnection?.updatedAt, companyZone)}</dd></div>
                  <div className="flex justify-between gap-3"><dt>Token válido até</dt><dd className="text-foreground">{formatDate(oauthConnection?.expiresAt, companyZone)}</dd></div>
                  <div className="flex justify-between gap-3"><dt>Modo</dt><dd className="text-foreground">oauth</dd></div>
                </dl>
              ) : (
                <dl className="space-y-2 text-muted-foreground">
                  <div className="flex justify-between gap-3"><dt>Conta</dt><dd className="text-foreground">{conn?.accountLabel ?? "—"}</dd></div>
                  <div className="flex justify-between gap-3"><dt>Conectado em</dt><dd className="text-foreground">{formatDate(conn?.connectedAt, companyZone)}</dd></div>
                  <div className="flex justify-between gap-3"><dt>Última sincronização</dt><dd className="text-foreground">{formatDate(conn?.lastSyncAt, companyZone)}</dd></div>
                  <div className="flex justify-between gap-3"><dt>Expira em</dt><dd className="text-foreground">{formatDate(conn?.expiresAt, companyZone)}</dd></div>
                  <div className="flex justify-between gap-3"><dt>Modo</dt><dd className="text-foreground">{conn?.mode ?? provider.primaryAuth}</dd></div>
                </dl>
              )}
              <Button variant="ghost" size="sm" className="w-full" onClick={() => navigate(-1)}>
                Voltar
              </Button>
            </CardContent>
          </Card>

          <Card className="sofia-surface">
            <CardContent className="space-y-2 p-5 text-xs text-muted-foreground">
              <h3 className="text-sm font-semibold text-foreground">Segurança</h3>
              <p>
                {isCatalog
                  ? "Nenhuma credencial é coletada para conectores de catálogo."
                  : isManaged
                    ? "As credenciais operacionais são mantidas no ambiente seguro do DZ23 e não são expostas ao navegador."
                    : "Credenciais e tokens são processados pelo backend e não são expostos ao navegador."}
              </p>
            </CardContent>
          </Card>
        </aside>
      </div>
    </div>
  );
}
