import { useState } from "react";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Select, SelectTrigger, SelectValue, SelectContent, SelectItem,
} from "@/components/ui/select";
import {
  useMonitoringStore,
  OBSERVABILITY_PRESETS,
  type ServiceStatus,
  type ObservabilityProvider,
} from "@/stores/monitoringStore";
import { runtime } from "@/config/runtime";
import { EmptyState } from "@/components/common/EmptyState";
import {
  Activity, AlertTriangle, CheckCircle2, RefreshCcw, ServerOff, Plug, Trash2, Zap,
} from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { ptBR } from "date-fns/locale";
import { toast } from "sonner";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useAccess } from "@/features/access/useAccess";
import { useCreateObservabilityIntegration, useIncidents, useObservabilityIntegrations, useObservabilityMetrics, useRemoveObservabilityIntegration, useResolveIncident, useToggleObservabilityIntegration } from "@/services/hooks/useObservability";
import { useSofiaObservability } from "@/services/hooks/useObservability";
import { SofiaObservabilityPanel } from "@/components/monitoring/SofiaObservabilityPanel";
import { OperationalPolicyPanel } from "@/components/monitoring/OperationalPolicyPanel";

const STATUS_META: Record<ServiceStatus, { label: string; cls: string; icon: typeof CheckCircle2 }> = {
  operational: { label: "Operacional", cls: "bg-emerald-500/15 text-emerald-600 border-emerald-500/30", icon: CheckCircle2 },
  degraded: { label: "Degradado", cls: "bg-amber-500/15 text-amber-600 border-amber-500/30", icon: AlertTriangle },
  down: { label: "Indisponível", cls: "bg-red-500/15 text-red-600 border-red-500/30", icon: AlertTriangle },
  maintenance: { label: "Manutenção", cls: "bg-sky-500/15 text-sky-600 border-sky-500/30", icon: Activity },
  unknown: { label: "Desconhecido", cls: "bg-slate-500/15 text-slate-600 border-slate-500/30", icon: Activity },
};

export function MonitoringPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Monitoramento");
  // F1-FIX17 item 4: conectar, ligar/desligar e excluir integração e resolver incidente são
  // configuração (o servidor exige settings.edit). Sem a ação, "Validar e conectar", "Excluir" e
  // "Resolver" não aparecem; o interruptor continua visível (mostra o estado) e fica desativado.
  const { can } = useAccess();
  const canConfigure = can("settings", "edit");

  const localServices = useMonitoringStore((s) => s.services);
  const localQueues = useMonitoringStore((s) => s.queues);
  const localJobs = useMonitoringStore((s) => s.jobs);
  const localIntegrations = useMonitoringStore((s) => s.integrations);
  const refreshing = useMonitoringStore((s) => s.refreshing);
  const lastRefreshAt = useMonitoringStore((s) => s.lastRefreshAt);
  const refresh = useMonitoringStore((s) => s.refresh);
  const acknowledgeAll = useMonitoringStore((s) => s.acknowledgeAll);
  const addIntegration = useMonitoringStore((s) => s.addIntegration);
  const removeIntegration = useMonitoringStore((s) => s.removeIntegration);
  const toggleIntegration = useMonitoringStore((s) => s.toggleIntegration);
  const backendRequired = runtime.USE_REST_API;
  const incidentsQuery = useIncidents();
  const integrationsQuery = useObservabilityIntegrations();
  const metricsQuery = useObservabilityMetrics();
  const sofiaQuery = useSofiaObservability();
  const createIntegration = useCreateObservabilityIntegration();
  const toggleIntegrationMutation = useToggleObservabilityIntegration();
  const removeIntegrationMutation = useRemoveObservabilityIntegration();
  const resolveIncident = useResolveIncident();
  const incidents = incidentsQuery.data ?? [];
  const integrations = backendRequired ? integrationsQuery.data ?? [] : localIntegrations;
  const services = backendRequired ? metricsQuery.data?.services ?? [] : localServices;
  const queues = backendRequired ? metricsQuery.data?.queues ?? [] : localQueues;
  const jobs = backendRequired ? metricsQuery.data?.jobs ?? [] : localJobs;
  const metricsAreFresh = metricsQuery.data?.freshness === "fresh";

  const [form, setForm] = useState<{ provider: ObservabilityProvider; label: string; endpoint: string; apiKey: string }>(
    { provider: "uptime-kuma", label: "", endpoint: "", apiKey: "" },
  );

  const opCount = services.filter((s) => s.status === "operational").length;
  const overallHealth = services.length === 0 || !metricsAreFresh ? null : Math.round((opCount / services.length) * 100);
  const openIncidents = incidents.filter((i) => !i.resolvedAt);
  const enabledIntegrations = integrations.filter((i) => i.enabled).length;

  const handleAdd = () => {
    if (!form.label.trim() || !form.endpoint.trim()) {
      toast.error("Informe o nome e o endereço da integração.");
      return;
    }
    if (!backendRequired) {
      addIntegration({ provider: form.provider, label: form.label.trim(), endpoint: form.endpoint.trim(), credentialConfigured: Boolean(form.apiKey.trim()), enabled: true });
      setForm({ provider: form.provider, label: "", endpoint: "", apiKey: "" });
      toast.success("Integração registrada localmente.");
      return;
    }
    createIntegration.mutate({ provider: form.provider, label: form.label.trim(), endpoint: form.endpoint.trim(), ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}) }, {
      onSuccess: () => { setForm({ provider: form.provider, label: "", endpoint: "", apiKey: "" }); toast.success("Integração validada e conectada."); },
      onError: () => toast.error("O provedor não confirmou a conexão. Verifique endpoint e credencial."),
    });
  };

  const preset = OBSERVABILITY_PRESETS.find((p) => p.provider === form.provider);

  return (
    <div className="space-y-6 p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
            <Activity className="h-6 w-6 text-emerald-500" />
            Central de Monitoramento
          </h1>
          <p className="text-sm text-muted-foreground">
            Status de integrações, filas, jobs e incidentes — alimentado por observabilidade externa.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {openIncidents.length > 0 && !backendRequired && (
            <Button variant="outline" onClick={acknowledgeAll}>
              Reconhecer todos
            </Button>
          )}
          <Button onClick={() => { if (!backendRequired) refresh(); void incidentsQuery.refetch(); void integrationsQuery.refetch(); void metricsQuery.refetch(); void sofiaQuery.refetch(); }} disabled={refreshing || incidentsQuery.isFetching || integrationsQuery.isFetching || metricsQuery.isFetching || sofiaQuery.isFetching}>
            <RefreshCcw className={`mr-2 h-4 w-4 ${refreshing || incidentsQuery.isFetching || integrationsQuery.isFetching ? "animate-spin" : ""}`} />
            Atualizar
          </Button>
        </div>
      </header>

      <Alert>
        <ServerOff className="h-4 w-4" />
        <AlertTitle>{backendRequired ? (metricsQuery.data ? (metricsAreFresh ? "Métricas recebidas recentemente" : "Métricas desatualizadas") : "Aguardando a primeira coleta") : "Aguardando backend de observabilidade"}</AlertTitle>
        <AlertDescription>
          {backendRequired
            ? metricsQuery.data
              ? `${metricsAreFresh ? "Snapshot administrativo" : "Último snapshot administrativo, sem uso no indicador de saúde,"} declarado como ${metricsQuery.data.source} em ${formatInstant(metricsQuery.data.observedAt, companyZone, "completo")}.`
              : "Nenhuma coleta foi recebida para esta empresa. Os painéis permanecem vazios, sem números fabricados."
            : "Nenhuma coleta está disponível no modo local; nenhum valor é fabricado no navegador."}
          {lastRefreshAt && (
            <span className="mt-1 block text-xs opacity-70">
              Última tentativa: {formatDistanceToNow(new Date(lastRefreshAt), { addSuffix: true, locale: ptBR })}
            </span>
          )}
        </AlertDescription>
      </Alert>

      <div className="grid gap-3 md:grid-cols-4">
        <Card><CardContent className="p-4">
          <p className="text-xs text-muted-foreground">Saúde geral</p>
          <p className="text-2xl font-semibold">{overallHealth === null ? "—" : `${overallHealth}%`}</p>
          <Progress value={overallHealth ?? 0} className="mt-2 h-1.5" />
        </CardContent></Card>
        <Card><CardContent className="p-4">
          <p className="text-xs text-muted-foreground">Serviços operacionais</p>
          <p className="text-2xl font-semibold">{services.length === 0 || !metricsAreFresh ? "—" : `${opCount}/${services.length}`}</p>
        </CardContent></Card>
        <Card><CardContent className="p-4">
          <p className="text-xs text-muted-foreground">Incidentes abertos</p>
          <p className="text-2xl font-semibold">{openIncidents.length}</p>
        </CardContent></Card>
        <Card><CardContent className="p-4">
          <p className="text-xs text-muted-foreground">Integrações ativas</p>
          <p className="text-2xl font-semibold">{enabledIntegrations}/{integrations.length}</p>
        </CardContent></Card>
      </div>

      <Tabs defaultValue="integrations">
        <TabsList>
          <TabsTrigger value="integrations">
            Integrações {integrations.length > 0 && <Badge variant="secondary" className="ml-2">{integrations.length}</Badge>}
          </TabsTrigger>
          <TabsTrigger value="services">Serviços</TabsTrigger>
          <TabsTrigger value="queues">Filas</TabsTrigger>
          <TabsTrigger value="jobs">Jobs</TabsTrigger>
          <TabsTrigger value="policy">SLO e sinais</TabsTrigger>
          <TabsTrigger value="sofia">Sofia IA</TabsTrigger>
          <TabsTrigger value="incidents">
            Incidentes {openIncidents.length > 0 && (
              <Badge variant="destructive" className="ml-2">{openIncidents.length}</Badge>
            )}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="integrations" className="space-y-4">
          {canConfigure && <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <Plug className="h-4 w-4" /> Conectar provedor de observabilidade
              </CardTitle>
              <CardDescription>
                O backend usará estes contratos para consumir métricas quando estiver disponível.
              </CardDescription>
            </CardHeader>
            <CardContent className="grid gap-3 md:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Provedor</Label>
                <Select
                  value={form.provider}
                  onValueChange={(v) => setForm({ ...form, provider: v as ObservabilityProvider })}
                >
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {OBSERVABILITY_PRESETS.map((p) => (
                      <SelectItem key={p.provider} value={p.provider}>
                        {p.label} — {p.hint}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="monitoringpage-campo-1">Nome</Label>
                <Input id="monitoringpage-campo-1"
                  placeholder="Ex.: Uptime Kuma produção"
                  value={form.label}
                  onChange={(e) => setForm({ ...form, label: e.target.value })}
                />
              </div>
              <div className="space-y-1.5 md:col-span-2">
                <Label htmlFor="monitoringpage-campo-2">Endpoint</Label>
                <Input id="monitoringpage-campo-2"
                  placeholder={preset?.endpointExample}
                  value={form.endpoint}
                  onChange={(e) => setForm({ ...form, endpoint: e.target.value })}
                />
              </div>
              <div className="space-y-1.5 md:col-span-2">
                <Label htmlFor="monitoringpage-campo-3">API key (opcional)</Label>
                <Input id="monitoringpage-campo-3"
                  type="password"
                  autoComplete="new-password"
                  placeholder="A chave será cifrada no backend"
                  value={form.apiKey}
                  onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                />
                <p className="text-xs text-muted-foreground">
                  O DZ23 não armazena segredos no frontend. Guarde a chave no seu backend/secret manager.
                </p>
              </div>
              <div className="md:col-span-2">
                <Button onClick={handleAdd} disabled={createIntegration.isPending}>{createIntegration.isPending ? "Validando..." : "Validar e conectar"}</Button>
              </div>
            </CardContent>
          </Card>}

          {integrations.length === 0 ? (
            <EmptyState
              icon={Plug}
              title="Nenhum provedor conectado"
              description="Adicione uma integração para receber status real quando o backend for ativado."
            />
          ) : (
            <div className="space-y-2">
              {integrations.map((i) => {
                const meta = OBSERVABILITY_PRESETS.find((p) => p.provider === i.provider);
                return (
                  <Card key={i.id}>
                    <CardContent className="flex items-center justify-between gap-4 p-4">
                      <div>
                        <div className="flex items-center gap-2">
                          <p className="font-medium">{i.label}</p>
                          <Badge variant="outline">{meta?.label ?? i.provider}</Badge>
                          {!i.enabled && <Badge variant="secondary">desativada</Badge>}
                        </div>
                        <p className="text-xs text-muted-foreground break-all">{i.endpoint}</p>
                        {i.credentialConfigured && (
                          <p className="text-[11px] text-muted-foreground">Credencial: configurada e protegida</p>
                        )}
                      </div>
                      <div className="flex items-center gap-3">
                        <Switch checked={i.enabled} onCheckedChange={(enabled) => backendRequired ? toggleIntegrationMutation.mutate({ id: i.id, enabled }, { onError: () => toast.error("Não foi possível alterar a integração.") }) : toggleIntegration(i.id)} disabled={!canConfigure || toggleIntegrationMutation.isPending} aria-label={`${i.enabled ? "Desativar" : "Ativar"} integração ${i.label}`} />
                        {canConfigure && <Button size="icon" variant="ghost" aria-label="Excluir" onClick={() => backendRequired ? removeIntegrationMutation.mutate(i.id, { onSuccess: () => toast.success("Integração removida."), onError: () => toast.error("Não foi possível remover a integração.") }) : removeIntegration(i.id)} disabled={removeIntegrationMutation.isPending}>
                          <Trash2 className="h-4 w-4" />
                        </Button>}
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </TabsContent>

        <TabsContent value="services" className="space-y-2">
          {services.length === 0 ? (
            <EmptyState
              icon={ServerOff}
              title="Sem dados de serviços"
              description="Conecte um provedor na aba Integrações para popular esta visão."
            />
          ) : (
            services.map((svc) => {
              const meta = STATUS_META[svc.status];
              const Icon = meta.icon;
              return (
                <Card key={svc.id}>
                  <CardContent className="flex items-center justify-between gap-4 p-4">
                    <div className="flex items-center gap-3">
                      <Icon className="h-5 w-5" />
                      <div>
                        <p className="font-medium">{svc.name}</p>
                        <p className="text-xs text-muted-foreground capitalize">{svc.category}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-6 text-sm">
                      <div className="text-right">
                        <p className="text-[10px] text-muted-foreground">Uptime 30d</p>
                        <p className="font-medium tabular-nums">
                          {svc.uptime30d == null ? "—" : `${svc.uptime30d.toFixed(2)}%`}
                        </p>
                      </div>
                      <div className="text-right">
                        <p className="text-[10px] text-muted-foreground">Latência</p>
                        <p className="font-medium tabular-nums">
                          {svc.latencyMs == null ? "—" : `${svc.latencyMs} ms`}
                        </p>
                      </div>
                      <Badge variant="outline" className={meta.cls}>{meta.label}</Badge>
                    </div>
                  </CardContent>
                </Card>
              );
            })
          )}
        </TabsContent>

        <TabsContent value="queues" className="space-y-2">
          {queues.length === 0 ? (
            <EmptyState
              icon={Zap}
              title="Sem filas monitoradas"
              description="Ingestão via backend (BullMQ, RabbitMQ, SQS, etc)."
            />
          ) : (
            queues.map((q) => (
              <Card key={q.id}>
                <CardContent className="p-4">
                  <div className="flex items-center justify-between">
                    <p className="font-medium">{q.name}</p>
                    <Badge variant="outline"><Zap className="mr-1 h-3 w-3" /> {q.rate}/min</Badge>
                  </div>
                  <Separator className="my-3" />
                  <div className="grid grid-cols-3 gap-3 text-sm">
                    <div><p className="text-xs text-muted-foreground">Pendentes</p><p className="text-lg font-semibold tabular-nums">{q.pending}</p></div>
                    <div><p className="text-xs text-muted-foreground">Processando</p><p className="text-lg font-semibold tabular-nums">{q.processing}</p></div>
                    <div><p className="text-xs text-muted-foreground">Falhas</p><p className="text-lg font-semibold tabular-nums text-red-600">{q.failed}</p></div>
                  </div>
                </CardContent>
              </Card>
            ))
          )}
        </TabsContent>

        <TabsContent value="jobs">
          <Card>
            <CardHeader><CardTitle>Últimos jobs</CardTitle></CardHeader>
            <CardContent className="space-y-1">
              {jobs.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  Nenhum job recebido do backend ainda.
                </p>
              ) : (
                jobs.map((j) => (
                  <div key={j.id} className="flex items-center justify-between rounded-md border px-3 py-2 text-sm">
                    <div className="flex items-center gap-3">
                      <Badge
                        variant="outline"
                        className={
                          j.status === "success" ? "bg-emerald-500/15 text-emerald-600"
                          : j.status === "failed" ? "bg-red-500/15 text-red-600"
                          : "bg-amber-500/15 text-amber-600"
                        }
                      >{j.status}</Badge>
                      <span className="font-medium">{j.service}</span>
                      <span className="text-muted-foreground">{j.action}</span>
                    </div>
                    <div className="flex items-center gap-4 text-xs text-muted-foreground">
                      <span className="tabular-nums">{j.durationMs}ms</span>
                      <span>{formatDistanceToNow(new Date(j.createdAt), { addSuffix: true, locale: ptBR })}</span>
                    </div>
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="policy" className="space-y-4">
          <OperationalPolicyPanel policy={metricsQuery.data?.policy} />
        </TabsContent>

        <TabsContent value="sofia" className="space-y-4"><SofiaObservabilityPanel snapshot={sofiaQuery.data} loading={sofiaQuery.isLoading} /></TabsContent>

        <TabsContent value="incidents" className="space-y-2">
          {incidentsQuery.isError && (
            <Alert variant="destructive"><AlertTriangle className="h-4 w-4" /><AlertTitle>Incidentes indisponíveis</AlertTitle><AlertDescription>O backend de observabilidade não respondeu. Nenhum dado local foi usado como fallback.</AlertDescription></Alert>
          )}
          {incidents.length === 0 && (
            <p className="py-8 text-center text-sm text-muted-foreground">Nenhum incidente registrado.</p>
          )}
          {incidents.map((i) => (
            <Card key={i.id}>
              <CardContent className="flex items-center justify-between gap-4 p-4">
                <div>
                  <div className="flex items-center gap-2">
                    <Badge
                      variant="outline"
                      className={
                        i.severity === "critical" ? "bg-red-500/15 text-red-600"
                        : i.severity === "warning" ? "bg-amber-500/15 text-amber-600"
                        : "bg-sky-500/15 text-sky-600"
                      }
                    >{i.severity}</Badge>
                    <p className="font-medium">{i.service}</p>
                    {i.resolvedAt && <Badge variant="outline">resolvido</Badge>}
                  </div>
                  <p className="mt-1 text-sm text-muted-foreground">{i.message}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Aberto {formatDistanceToNow(new Date(i.openedAt), { addSuffix: true, locale: ptBR })}
                  </p>
                </div>
                {!i.resolvedAt && canConfigure && (
                  <Button size="sm" variant="outline" onClick={() => resolveIncident.mutate(i.id, {
                    onSuccess: () => toast.success("Incidente resolvido"),
                    onError: () => toast.error("Não foi possível resolver o incidente."),
                  })} disabled={resolveIncident.isPending || incidentsQuery.isError}>
                    Resolver
                  </Button>
                )}
              </CardContent>
            </Card>
          ))}
        </TabsContent>
      </Tabs>
    </div>
  );
}

export default MonitoringPage;
