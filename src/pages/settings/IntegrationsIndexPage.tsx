import { useMemo, useState } from "react";
import { AlertCircle, RefreshCw, Search } from "lucide-react";
import { useSearchParams } from "react-router";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { IntegrationCard } from "@/components/integrations/IntegrationCard";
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
import { resolveIntegrationAvailability } from "@/services/integration-availability";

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

type StatusFilter = "all" | "available" | "connected" | "managed" | "coming";

function isAvailable(provider: IntegrationProvider): boolean {
  return resolveIntegrationAvailability(provider) !== "catalog";
}

export function IntegrationsIndexPage() {
  usePageTitle("Integrações");
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("available");
  const providers = useMemo(() => listProviders(), []);
  const connections = useIntegrationConnections();
  const oauthConnections = useOAuthConnections();
  const connectedIds = useMemo(() => new Set<string>([
    ...(connections.data ?? [])
      .filter((connection) => connection.status === "connected")
      .map((connection) => connection.providerId),
    ...(oauthConnections.data ?? [])
      .filter((connection) => connection.status === "connected")
      .map((connection) => connection.providerId),
  ]), [connections.data, oauthConnections.data]);
  const connectionLookupFailed = connections.isError || oauthConnections.isError;
  const connectionLookupState = (provider: IntegrationProvider): "loading" | "ready" | "error" => {
    const query = isSelfServiceProvider(provider.id)
      ? connections
      : isOAuthProvider(provider.id)
        ? oauthConnections
        : undefined;
    if (query?.isError) return "error";
    if (query?.isLoading) return "loading";
    return "ready";
  };
  const providerCard = (provider: IntegrationProvider) => (
    <IntegrationCard
      key={provider.id}
      provider={provider}
      connectionLookupState={connectionLookupState(provider)}
    />
  );
  const visibleProviders = useMemo(() => providers.filter((provider) => {
    if (statusFilter === "all") return true;
    if (statusFilter === "connected") return connectedIds.has(provider.id);
    if (statusFilter === "managed") return resolveIntegrationAvailability(provider) === "managed";
    if (statusFilter === "coming") {
      return resolveIntegrationAvailability(provider) === "catalog";
    }
    return isAvailable(provider);
  }), [connectedIds, providers, statusFilter]);
  const grouped = useMemo(() => {
    const result = {} as Record<IntegrationCategory, typeof providers>;
    visibleProviders.forEach((provider) => {
      (result[provider.category] ??= []).push(provider);
    });
    return result;
  }, [visibleProviders]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    return visibleProviders.filter(
      (p) =>
        p.name.toLowerCase().includes(q)
        || p.vendor.toLowerCase().includes(q)
        || p.shortDescription.toLowerCase().includes(q)
        || CATEGORY_LABELS[p.category].toLowerCase().includes(q),
    );
  }, [query, visibleProviders]);
  const configurableCount = providers.filter(isAvailable).length;
  const managedCount = providers.filter(
    (provider) => resolveIntegrationAvailability(provider) === "managed",
  ).length;
  const comingCount = providers.filter(
    (provider) => resolveIntegrationAvailability(provider) === "catalog",
  ).length;
  const statusOptions: Array<{ id: StatusFilter; label: string; count: number }> = [
    { id: "available", label: "Disponíveis agora", count: configurableCount },
    { id: "connected", label: "Conectadas", count: connectedIds.size },
    { id: "managed", label: "Gerenciadas", count: managedCount },
    { id: "coming", label: "Em breve", count: comingCount },
    { id: "all", label: "Todas", count: providers.length },
  ];
  const activeCategory = normalizeCategory(searchParams.get("category"));
  const selectCategory = (category: string) => {
    const next = new URLSearchParams(searchParams);
    if (category === "all") next.delete("category");
    else next.set("category", category);
    setSearchParams(next, { replace: true });
  };

  return (
    <div className="space-y-7">
      <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Integrador</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {configurableCount} disponíveis agora · {managedCount} gerenciadas · {comingCount} em breve
          </p>
        </div>
        <div className="relative w-full lg:w-80">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar integração…"
            className="h-10 rounded-xl border-border/80 bg-card pl-9 shadow-sm"
          />
        </div>
      </div>

      <div className="flex flex-wrap gap-2" aria-label="Filtrar integrações por disponibilidade">
        {statusOptions.map((option) => (
          <Button
            key={option.id}
            type="button"
            size="sm"
            variant={statusFilter === option.id ? "default" : "outline"}
            className="rounded-full"
            aria-pressed={statusFilter === option.id}
            onClick={() => setStatusFilter(option.id)}
          >
            {option.label}
            <span className="rounded bg-background/70 px-1.5 text-[10px] text-foreground">
              {option.count}
            </span>
          </Button>
        ))}
      </div>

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

      {filtered ? (
        <section className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {filtered.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nada encontrado para “{query}”.</p>
          ) : (
            filtered.map(providerCard)
          )}
        </section>
      ) : (
        <Tabs value={activeCategory} onValueChange={selectCategory}>
          <TabsList className="h-auto max-w-full flex-wrap justify-start gap-2 overflow-visible bg-transparent p-0">
            <TabsTrigger value="all" className="rounded-full border border-border bg-card px-4 data-[state=active]:border-primary data-[state=active]:bg-primary data-[state=active]:text-primary-foreground">
              Todas
              <span className="ml-2 rounded bg-secondary px-1.5 text-[10px] text-muted-foreground">
                {visibleProviders.length}
              </span>
            </TabsTrigger>
            {ORDER.map((cat) => (
              <TabsTrigger key={cat} value={cat} className="rounded-full border border-border bg-card px-4 data-[state=active]:border-primary data-[state=active]:bg-primary data-[state=active]:text-primary-foreground">
                {CATEGORY_LABELS[cat]}
                <span className="ml-2 rounded bg-secondary px-1.5 text-[10px] text-muted-foreground">
                  {(grouped[cat] ?? []).length}
                </span>
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="all" className="mt-6">
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {visibleProviders.map(providerCard)}
            </div>
          </TabsContent>
          {ORDER.map((cat) => (
            <TabsContent key={cat} value={cat} className="mt-4">
              {(grouped[cat] ?? []).length === 0 ? (
                <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
                  Nenhuma integração nesta categoria ainda.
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
    </div>
  );
}

function normalizeCategory(value: string | null): IntegrationCategory | "all" {
  return value && ORDER.includes(value as IntegrationCategory)
    ? value as IntegrationCategory
    : "all";
}
