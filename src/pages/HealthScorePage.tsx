import { useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useFinance, useTasks, useWhatsapp } from "@/services/hooks";
import { useAccess } from "@/features/access/useAccess";
import { useCompanyTimezone } from "@/features/finance-settings/hooks";
import { usePartyClients } from "@/features/parties/lookups";
import { opportunitiesToColumns, useOpportunityOptions } from "@/features/crm/lookups";
import {
  BAND_META,
  computeSnapshot,
  type ContactLike,
  type HealthBand,
  type HealthContext,
} from "@/stores/healthScoreStore";
import { AlertTriangle, Heart, Info, RefreshCcw, Search } from "lucide-react";
import type { Invoice } from "@/features/finance/invoice-view";
import type { InboxThread } from "@/stores/inboxStore";
import type { Task } from "@/types/sofia";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useHealthScoreSettings } from "@/features/health-score/healthScoreSettingsApi";
import { toast } from "sonner";

type RecordLike = Record<string, unknown> & { id: string };

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function lower(value: unknown): string {
  return asString(value).toLowerCase();
}

function normalizeContacts(rows: unknown[] | undefined): ContactLike[] {
  return ((rows ?? []) as RecordLike[]).map((row) => ({
    id: row.id,
    name: asString(row.name) || asString(row.customer) || asString(row.company) || "Cliente",
    status: asString(row.status),
    tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === "string") : [],
    createdAt: asString(row.createdAt),
  }));
}

function normalizeTasks(rows: unknown[] | undefined): Task[] {
  return ((rows ?? []) as RecordLike[]).map((row) => ({
    id: row.id,
    title: asString(row.title) || asString(row.name) || "Tarefa",
    status: asString(row.status) || "Aberta",
    dueAt: asString(row.dueAt) || asString(row.dueDate) || undefined,
    clientId: asString(row.clientId) || asString(row.contactId) || undefined,
  }) as Task);
}

function normalizeInvoices(rows: unknown[] | undefined): Invoice[] {
  return ((rows ?? []) as RecordLike[]).map((row) => ({
    id: row.id,
    customer: asString(row.customer) || asString(row.name) || "Cliente",
    description: asString(row.description) || asString(row.notes),
    amount: asNumber(row.amount) || asNumber(row.value) || asNumber(row.total),
    amountCents: asNumber(row.amountCents),
    openCents: asNumber(row.openCents),
    ...(row.direction === "pagar" || row.direction === "receber" ? { direction: row.direction } : {}),
    status: (lower(row.status) || "aberta") as Invoice["status"],
    dueAt: asString(row.dueAt) || asString(row.dueDate) || asString(row.createdAt) || new Date().toISOString(),
    createdAt: asString(row.createdAt) || new Date().toISOString(),
    clientId: asString(row.clientId) || asString(row.contactId) || undefined,
    paidAt: asString(row.paidAt) || undefined,
  }));
}

function normalizeThreads(rows: unknown[] | undefined): InboxThread[] {
  return ((rows ?? []) as RecordLike[]).map((row) => {
    const status = lower(row.status);
    const updatedAt =
      asString(row.updatedAt) ||
      asString(row.lastMessageAt) ||
      asString(row.createdAt) ||
      new Date().toISOString();
    return {
      id: row.id,
      customer: asString(row.customer) || asString(row.contactName) || asString(row.name) || "Cliente",
      channel: "WhatsApp",
      priority: "Media" as InboxThread["priority"],
      status: status.includes("resolv") || status.includes("closed") ? "Resolvida" : "Aberta",
      assignee: null,
      tags: [],
      unread: asNumber(row.unreadCount) > 0 || Boolean(row.unread),
      slaDueAt: asString(row.slaDueAt) || updatedAt,
      createdAt: asString(row.createdAt) || updatedAt,
      updatedAt,
      clientId: asString(row.clientId) || asString(row.contactId) || undefined,
      dealId: asString(row.dealId) || undefined,
      messages: [],
      notes: [],
    } as InboxThread;
  });
}

export function HealthScorePage() {
  usePageTitle("Health Score");

  // F2-I4: clientes e oportunidades vêm de pessoas (`/api/parties`) e do funil (`/api/crm`).
  const { can } = useAccess();
  const { data: contactsData } = usePartyClients("customer", { enabled: can("customers", "view") });
  const { data: tasksData } = useTasks();
  const { data: financeData } = useFinance();
  const { data: whatsappData } = useWhatsapp();
  const { data: opportunities } = useOpportunityOptions({ enabled: can("sales", "view") });

  const clients = useMemo(() => normalizeContacts(contactsData as unknown[] | undefined), [contactsData]);
  const tasks = useMemo(() => normalizeTasks(tasksData as unknown[] | undefined), [tasksData]);
  const invoices = useMemo(() => normalizeInvoices(financeData as unknown[] | undefined), [financeData]);
  const threads = useMemo(() => normalizeThreads(whatsappData as unknown[] | undefined), [whatsappData]);
  const columns = useMemo(() => opportunitiesToColumns(opportunities ?? []), [opportunities]);

  const settings = useHealthScoreSettings();
  const { config, overrides, setWeight, setOverride, resetConfig } = settings;
  const [draftWeights, setDraftWeights] = useState(config.weights);

  useEffect(() => setDraftWeights(config.weights), [config.weights]);

  const [query, setQuery] = useState("");
  const [bandFilter, setBandFilter] = useState<HealthBand | "all">("all");

  // T-O18-03: "tarefa atrasada" por data pura usa o dia da empresa. O fuso só é lido por quem tem `settings.view`
  // (mesmo guarda do hook em DunningPolicyEditor); sem a permissão, com erro ou sem fuso gravado vale Brasília;
  // enquanto carrega, tarefa de data pura não conta como atrasada.
  const companyTimezone = useCompanyTimezone(can("settings", "view"));
  const timeZone = companyTimezone.data ?? null;
  const timeZonePending = companyTimezone.isLoading;

  const ctx: HealthContext = useMemo(
    () => ({ tasks, invoices, threads, columns, timeZone, timeZonePending }),
    [tasks, invoices, threads, columns, timeZone, timeZonePending],
  );

  const snapshots = useMemo(
    () =>
      clients
        .map((contact) => computeSnapshot(contact, config, overrides[contact.id], ctx))
        .sort((a, b) => a.score - b.score),
    [clients, config, overrides, ctx],
  );

  const filtered = snapshots.filter((snapshot) => {
    if (bandFilter !== "all" && snapshot.band !== bandFilter) return false;
    if (query && !snapshot.contactName.toLowerCase().includes(query.toLowerCase())) return false;
    return true;
  });

  const counts: Record<HealthBand, number> = {
    critical: 0,
    "at-risk": 0,
    neutral: 0,
    healthy: 0,
    promoter: 0,
  };
  snapshots.forEach((snapshot) => {
    counts[snapshot.band]++;
  });

  const avg = snapshots.length
    ? Math.round(snapshots.reduce((acc, snapshot) => acc + snapshot.score, 0) / snapshots.length)
    : 0;

  return (
    <div className="space-y-6 p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
            <Heart className="h-6 w-6 text-rose-500" />
            Health Score
          </h1>
          <p className="text-sm text-muted-foreground">
            Saude de cada cliente a partir de engajamento, financeiro, suporte e recencia.
          </p>
        </div>
        <Button
          variant="outline"
          disabled={settings.isSaving}
          onClick={() => void Promise.resolve(resetConfig())
            .then(() => toast.success("Pesos restaurados para toda a empresa"))
            .catch(() => toast.error("Não foi possível restaurar os pesos"))}
        >
          <RefreshCcw className="mr-2 h-4 w-4" /> Restaurar pesos
        </Button>
      </header>

      <Alert>
        <Info className="h-4 w-4" />
        <AlertTitle>Como o score e calculado</AlertTitle>
        <AlertDescription className="text-sm">
          Score derivado dos dados reais da API: <b>faturas vencidas</b> (Financeiro),{" "}
          <b>SLA do atendimento</b>, <b>deals no pipeline</b>, <b>tarefas atrasadas</b> e{" "}
          <b>recencia</b> de interacao. NPS real, telemetria de produto e sinais de churn
          requerem backend dedicado.
        </AlertDescription>
      </Alert>

      {settings.error ? (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Configuração do Health Score indisponível</AlertTitle>
          <AlertDescription>Os dados operacionais continuam visíveis, mas pesos e sobrescritas não serão alterados até a conexão ser restabelecida.</AlertDescription>
        </Alert>
      ) : null}

      <div className="grid gap-3 md:grid-cols-6">
        <Card>
          <CardContent className="p-4">
            <p className="text-xs text-muted-foreground">Media geral</p>
            <p className="text-2xl font-semibold">{avg}</p>
            <Progress value={avg} aria-label={`Média geral: ${avg} de 100`} className="mt-2 h-1.5" />
          </CardContent>
        </Card>
        {(Object.keys(BAND_META) as HealthBand[]).map((band) => (
          <button
            key={band}
            onClick={() => setBandFilter((current) => (current === band ? "all" : band))}
            className="text-left"
          >
            <Card className={bandFilter === band ? "ring-2 ring-primary" : ""}>
              <CardContent className="p-4">
                <p className="text-xs text-muted-foreground">{BAND_META[band].label}</p>
                <p className="text-2xl font-semibold">{counts[band]}</p>
                <Badge variant="outline" className={`mt-2 ${BAND_META[band].color}`}>
                  {BAND_META[band].label}
                </Badge>
              </CardContent>
            </Card>
          </button>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
            <CardTitle>Clientes ({filtered.length})</CardTitle>
            <div className="relative w-72">
              <Search className="pointer-events-none absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Buscar..."
                className="pl-8"
              />
            </div>
          </CardHeader>
          <CardContent className="space-y-2">
            {filtered.length === 0 && (
              <p className="py-8 text-center text-sm text-muted-foreground">Nenhum cliente neste filtro.</p>
            )}
            {filtered.map((snapshot) => (
              <div key={snapshot.contactId} className="rounded-md border p-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="font-medium">{snapshot.contactName}</p>
                    <Badge variant="outline" className={BAND_META[snapshot.band].color}>
                      {BAND_META[snapshot.band].label}
                    </Badge>
                  </div>
                  <div className="text-right">
                    <p className="text-2xl font-semibold tabular-nums">{snapshot.score}</p>
                    <p className="text-[10px] text-muted-foreground">/ 100</p>
                  </div>
                </div>
                <Progress value={snapshot.score} aria-label={`Pontuação de ${snapshot.contactName}: ${snapshot.score} de 100`} className="mt-2 h-1.5" />
                <div className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-4">
                  {snapshot.factors.map((factor) => (
                    <div key={factor.key} className="rounded bg-muted/40 p-2">
                      <p className="text-[10px] uppercase tracking-wide text-muted-foreground">{factor.label}</p>
                      <p className="text-sm font-medium tabular-nums">{factor.score}</p>
                    </div>
                  ))}
                </div>
                <div className="mt-3 flex items-center gap-2">
                  <Input
                    type="number"
                    min={0}
                    max={100}
                    disabled={settings.isLoading || settings.isSaving}
                    placeholder="Sobrescrever"
                    className="h-8 w-32"
                    defaultValue={overrides[snapshot.contactId] ?? ""}
                    onBlur={(event) => {
                      const value = event.target.value === "" ? null : Number(event.target.value);
                      void Promise.resolve(setOverride(snapshot.contactId, value))
                        .then(() => toast.success("Score atualizado para toda a empresa"))
                        .catch(() => toast.error("Não foi possível atualizar o score"));
                    }}
                  />
                  {overrides[snapshot.contactId] != null && (
                    <Button size="sm" variant="ghost" disabled={settings.isSaving} onClick={() => void Promise.resolve(setOverride(snapshot.contactId, null)).catch(() => toast.error("Não foi possível remover a sobrescrita"))}>
                      Limpar
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card className="h-fit">
          <CardHeader>
            <CardTitle>Pesos do calculo</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {Object.entries(draftWeights).map(([key, value]) => (
              <div key={key} className="space-y-1">
                <div className="flex items-center justify-between text-sm">
                  <span className="capitalize">{key}</span>
                  <span className="tabular-nums text-muted-foreground">{Math.round(value * 100)}%</span>
                </div>
                <Slider
                  thumbAriaLabel={`Peso de ${key}`}
                  value={[Math.round(value * 100)]}
                  max={100}
                  step={5}
                  disabled={settings.isLoading || settings.isSaving}
                  onValueChange={([nextValue]) => setDraftWeights((current) => ({ ...current, [key]: nextValue / 100 }))}
                  onValueCommit={([nextValue]) => void Promise.resolve(setWeight(key, nextValue / 100))
                    .catch(() => {
                      setDraftWeights(config.weights);
                      toast.error("Não foi possível salvar o peso");
                    })}
                />
              </div>
            ))}
            <Separator />
            <p className="text-xs text-muted-foreground">
              Os pesos sao normalizados automaticamente no calculo final.
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

export default HealthScorePage;
