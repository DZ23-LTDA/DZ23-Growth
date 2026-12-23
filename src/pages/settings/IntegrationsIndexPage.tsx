import { useMemo, useState } from "react";
import { useCompanyZone } from "@/contexts/company-zone";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { combineQueries } from "@/components/ds/combineQueries";
import { AlertCircle, Plus, RefreshCw, Search, Settings2 } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { IntegrationCard } from "@/components/integrations/IntegrationCard";
import { ProviderHealthSection } from "@/features/integrations/ProviderHealthSection";
import { listProviders } from "@/services/integrations.service";
import {
  CATEGORY_LABELS,
  type IntegrationCategory,
  type IntegrationProvider,
} from "@/types/integrations";
import { usePageTitle } from "@/hooks/usePageTitle";
import { isSelfServiceProvider, useIntegrationConnections } from "@/services/integration-connections.service";
import {
  isOAuthProvider,
  useOAuthConnections,
} from "@/services/integration-oauth.service";
import { cn } from "@/lib/utils";
import {
  INTEGRATION_STATE_DESCRIPTIONS,
  INTEGRATION_STATE_LABELS,
  describeConnectedBy,
  describeLastTest,
  describeScope,
  integrationState,
  isIntegrationInUse,
  oauthSnapshot,
  selfServiceSnapshot,
  type IntegrationConnectionSnapshot,
  type IntegrationState,
} from "./integration-status";

const ORDER: IntegrationCategory[] = [
  "productivity",
  "communication",
  "payments",
  "documents",
  "automation",
  "ai",
  "voice",
  "crm",
  "ecommerce",
  "fiscal",
  "marketing",
  "developer",
];

type ProviderEntry = {
  provider: IntegrationProvider;
  snapshot: IntegrationConnectionSnapshot | undefined;
  state: IntegrationState;
};

// Quem precisa de atenção vem primeiro.
const STATE_ORDER: IntegrationState[] = ["com_erro", "sandbox", "conectada", "saudavel", "homologada", "catalogo"];

const STATE_BADGE_CLASS: Record<IntegrationState, string> = {
  catalogo: "border-border bg-background text-muted-foreground",
  sandbox: "border-amber-300 bg-amber-50 text-amber-900",
  conectada: "border-border bg-secondary text-foreground",
  // emerald-700 com texto branco tem contraste 5,0:1.
  saudavel: "border-transparent bg-emerald-700 text-white",
  com_erro: "border-transparent bg-destructive text-destructive-foreground",
  homologada: "border-transparent bg-emerald-700 text-white",
};

const WHATSAPP_CONNECT_PATH = "/dashboard/configuracoes/integracoes/evolution";

function integrationPath(provider: IntegrationProvider): string {
  return provider.managementPath ?? `/dashboard/configuracoes/integracoes/${provider.id}`;
}

export function IntegrationStateBadge({ state }: { state: IntegrationState }) {
  return (
    <Badge variant="outline" className={cn("shrink-0 rounded-full px-2.5 font-medium", STATE_BADGE_CLASS[state])}>
      {INTEGRATION_STATE_LABELS[state]}
    </Badge>
  );
}

export function IntegrationStateFacts({
  state,
  snapshot,
  scope,
  connectedBy,
  showState = true,
}: {
  state: IntegrationState;
  snapshot: IntegrationConnectionSnapshot | undefined;
  scope: IntegrationProvider["scope"];
  connectedBy?: string;
  /** O cartão já mostra o estado no selo; aqui só quando não há selo ao lado. */
  showState?: boolean;
}) {
  const companyZone = useCompanyZone();
  const rows: Array<[string, string]> = [
    ...(showState ? [["Estado", INTEGRATION_STATE_LABELS[state]] as [string, string]] : []),
    ["Último teste", describeLastTest(snapshot, companyZone)],
    ["Escopo", describeScope(scope)],
    ["Quem conectou", describeConnectedBy(connectedBy)],
  ];
  return (
    <dl className="space-y-2 text-sm text-muted-foreground">
      {rows.map(([label, value]) => (
        <div key={label} className="flex justify-between gap-3">
          <dt>{label}</dt>
          <dd className="text-right text-foreground">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function ConnectedIntegrationCard({ entry }: { entry: ProviderEntry }) {
  const { provider, snapshot, state } = entry;
  const titleId = `integracao-${provider.id}`;
  return (
    <article aria-labelledby={titleId}>
      <Card className="h-full rounded-2xl border-border/80 bg-card shadow-sm">
        <CardContent className="flex h-full flex-col gap-3 p-5">
          <div className="flex items-start justify-between gap-3">
            <h3 id={titleId} className="text-base font-bold leading-tight tracking-tight">{provider.name}</h3>
            <IntegrationStateBadge state={state} />
          </div>
          <p className="text-xs leading-5 text-muted-foreground">{INTEGRATION_STATE_DESCRIPTIONS[state]}</p>
          <IntegrationStateFacts state={state} snapshot={snapshot} scope={provider.scope} showState={false} />
          <div className="mt-auto pt-2">
            <Button asChild size="sm" variant="outline" className="rounded-xl">
              <Link to={integrationPath(provider)}>
                <Settings2 className="h-3.5 w-3.5" /> {state === "com_erro" ? "Resolver" : "Gerenciar"}
              </Link>
            </Button>
          </div>
        </CardContent>
      </Card>
    </article>
  );
}

export function IntegrationsIndexPage() {
  usePageTitle("Integrações");
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const providers = useMemo(() => listProviders(), []);
  const connections = useIntegrationConnections();
  const oauthConnections = useOAuthConnections();
  const entries = useMemo<ProviderEntry[]>(() => {
    const now = new Date();
    return providers.map((provider) => {
      let snapshot: IntegrationConnectionSnapshot | undefined;
      if (isSelfServiceProvider(provider.id)) {
        const dto = connections.data?.find((item) => item.providerId === provider.id);
        snapshot = dto ? selfServiceSnapshot(dto) : undefined;
      } else if (isOAuthProvider(provider.id)) {
        const dto = oauthConnections.data?.find((item) => item.providerId === provider.id);
        snapshot = dto ? oauthSnapshot(dto) : undefined;
      }
      return { provider, snapshot, state: integrationState(snapshot, now) };
    });
  }, [connections.data, oauthConnections.data, providers]);
  const inUse = useMemo(
    () => entries
      .filter((entry) => isIntegrationInUse(entry.state))
      .sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state)),
    [entries],
  );
  const available = useMemo(
    () => entries.filter((entry) => !isIntegrationInUse(entry.state)).map((entry) => entry.provider),
    [entries],
  );
  const connectionLookupFailed = connections.isError || oauthConnections.isError;
  // F1-B7: as conexões da empresa (as duas consultas juntas) decidem o estado de "Suas integrações".
  const connectionsQuery = combineQueries([{ query: connections, enabled: true }, { query: oauthConnections, enabled: true }]);
  const connectionLookupState = (provider: IntegrationProvider): "loading" | "ready" | "error" => {
    const lookup = isSelfServiceProvider(provider.id)
      ? connections
      : isOAuthProvider(provider.id)
        ? oauthConnections
        : undefined;
    if (lookup?.isError) return "error";
    if (lookup?.isLoading) return "loading";
    return "ready";
  };
  const providerCard = (provider: IntegrationProvider) => (
    <IntegrationCard
      key={provider.id}
      provider={provider}
      connectionLookupState={connectionLookupState(provider)}
    />
  );
  const grouped = useMemo(() => {
    const result = {} as Record<IntegrationCategory, IntegrationProvider[]>;
    available.forEach((provider) => {
      (result[provider.category] ??= []).push(provider);
    });
    return result;
  }, [available]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    return available.filter(
      (p) =>
        p.name.toLowerCase().includes(q)
        || p.vendor.toLowerCase().includes(q)
        || p.shortDescription.toLowerCase().includes(q)
        || CATEGORY_LABELS[p.category].toLowerCase().includes(q),
    );
  }, [query, available]);
  const activeCategory = normalizeCategory(searchParams.get("category"));
  const selectCategory = (category: string) => {
    const next = new URLSearchParams(searchParams);
    if (category === "all") next.delete("category");
    else next.set("category", category);
    setSearchParams(next, { replace: true });
  };

  return (
    <div className="space-y-8">
      <PageHeader
        title="Integrador"
        description="Conecte o DZ23 às ferramentas que sua empresa já usa. Só aparece como funcionando o que passou num teste recente."
      />

      {connectionLookupFailed ? (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>Não foi possível confirmar todas as conexões</AlertTitle>
          <AlertDescription className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <span>Os cartões afetados mostram “Status indisponível”. Nenhuma integração foi considerada desconectada sem resposta do servidor.</span>
            <Button type="button" size="sm" variant="outline" onClick={() => { void connections.refetch(); void oauthConnections.refetch(); }}>
              <RefreshCw className="h-3.5 w-3.5" /> Tentar novamente
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <section aria-labelledby="suas-integracoes" className="space-y-4">
        <h2 id="suas-integracoes" className="text-lg font-semibold">Suas integrações</h2>
        <ScreenBody
          query={connectionsQuery}
          loadingTitle="Carregando: verificando conexões…"
          errorTitle="Não foi possível confirmar as conexões"
          isEmpty={() => inUse.length === 0}
          empty={{
            title: "Nenhuma integração conectada ainda",
            description: "Comece pelo WhatsApp para receber e responder clientes pelo DZ23.",
            action: { label: "Conectar WhatsApp", to: WHATSAPP_CONNECT_PATH },
          }}
        >
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {inUse.map((entry) => <ConnectedIntegrationCard key={entry.provider.id} entry={entry} />)}
          </div>
        </ScreenBody>
      </section>

      {/* F3-F1 (item 27 da F2): provedores do financeiro e da cobrança, com o estado que o servidor informa. */}
      <ProviderHealthSection />

      <section aria-labelledby="disponiveis-para-conectar" className="space-y-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <h2 id="disponiveis-para-conectar" className="text-lg font-semibold">Disponíveis para conectar</h2>
          <div className="relative w-full lg:w-80">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar integração…"
              aria-label="Buscar integração"
              className="h-10 rounded-xl border-border/80 bg-card pl-9 shadow-sm"
            />
          </div>
        </div>

        {filtered ? (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {filtered.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nada encontrado para “{query}”.</p>
            ) : (
              filtered.map(providerCard)
            )}
          </div>
        ) : (
          <Tabs value={activeCategory} onValueChange={selectCategory}>
            <TabsList className="h-auto max-w-full flex-wrap justify-start gap-2 overflow-visible bg-transparent p-0">
              <TabsTrigger value="all" className="rounded-full border border-border bg-card px-4 data-[state=active]:border-primary data-[state=active]:bg-primary data-[state=active]:text-primary-foreground">
                Todas
              </TabsTrigger>
              {ORDER.map((cat) => (
                <TabsTrigger key={cat} value={cat} className="rounded-full border border-border bg-card px-4 data-[state=active]:border-primary data-[state=active]:bg-primary data-[state=active]:text-primary-foreground">
                  {CATEGORY_LABELS[cat]}
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value="all" className="mt-6">
              {available.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
                  Todas as integrações disponíveis já estão em uso.
                </p>
              ) : (
                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {available.map(providerCard)}
                </div>
              )}
            </TabsContent>
            {ORDER.map((cat) => (
              <TabsContent key={cat} value={cat} className="mt-4">
                {(grouped[cat] ?? []).length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
                    Nenhuma integração disponível nesta categoria.
                  </p>
                ) : (
                  <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                    {grouped[cat].map(providerCard)}
                  </div>
                )}
              </TabsContent>
            ))}
          </Tabs>
        )}
      </section>
    </div>
  );
}

function normalizeCategory(value: string | null): IntegrationCategory | "all" {
  return value && ORDER.includes(value as IntegrationCategory)
    ? value as IntegrationCategory
    : "all";
}
