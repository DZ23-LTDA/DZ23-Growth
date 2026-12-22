import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Info, RefreshCcw, Search } from "lucide-react";
import { toast } from "sonner";

import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Slider } from "@/components/ui/slider";
import { useAccess } from "@/features/access/useAccess";
import {
  useCustomerHealth,
  useHealthScoreSettings,
  type CustomerHealth,
  type CustomerHealthItem,
  type HealthFactorKey,
} from "@/features/health-score/healthScoreSettingsApi";
import { useDebounced } from "@/hooks/useDebounced";
import { usePageTitle } from "@/hooks/usePageTitle";
import { BAND_META, useHealthScoreStore, type HealthBand } from "@/stores/healthScoreStore";

/**
 * F6-I2 (REQ-F6-039, REQ-F6-041): saúde do cliente. O servidor calcula tudo (pontuação, faixa, média, contagens, filtro e
 * página) e a tela só mostra, sempre com o selo "Estimativa" e as limitações. Pesos e ajustes manuais são da empresa.
 */
const BANDS = Object.keys(BAND_META) as HealthBand[];
const WEIGHT_LABELS: Record<HealthFactorKey, string> = {
  engajamento: "Engajamento",
  financeiro: "Financeiro",
  atendimento: "Atendimento",
  recencia: "Recência",
};

function EstimateBadge() {
  return <Badge variant="outline">Estimativa</Badge>;
}

/** Grava e avisa; a recusa mostra a mensagem do servidor. */
async function save(action: Promise<void>, messages: { done: string; failed: string }): Promise<boolean> {
  try {
    await action;
    toast.success(messages.done);
    return true;
  } catch (error) {
    toast.error(messages.failed, error instanceof Error ? { description: error.message } : undefined);
    return false;
  }
}

function CustomerCard({ item, disabled, onOverride }: { item: CustomerHealthItem; disabled: boolean; onOverride: (score: number | null) => void }) {
  const saved = item.manualOverride === null ? "" : String(item.manualOverride);
  const [draft, setDraft] = useState(saved);
  const [savedInDraft, setSavedInDraft] = useState(saved);
  // Ajuste gravado (aqui ou por outra pessoa) entra no campo sem remontar o cartão.
  if (savedInDraft !== saved) {
    setSavedInDraft(saved);
    setDraft(saved);
  }
  const commit = () => {
    const text = draft.trim();
    if (text === saved) return;
    if (text === "") return onOverride(null);
    const score = Number(text);
    if (!Number.isInteger(score) || score < 0 || score > 100) {
      setDraft(saved);
      toast.error("Digite um número inteiro de 0 a 100");
      return;
    }
    onOverride(score);
  };
  return (
    <li className="rounded-md border p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="break-words font-medium">{item.customerName}</p>
          <div className="flex flex-wrap gap-1">
            <Badge variant="outline" className={BAND_META[item.faixa].color}>{BAND_META[item.faixa].label}</Badge>
            <EstimateBadge />
          </div>
        </div>
        <div className="text-right">
          <p className="text-2xl font-semibold tabular-nums">{item.score}</p>
          <p className="text-xs text-muted-foreground">de 100</p>
        </div>
      </div>
      <Progress value={item.score} aria-label={`Pontuação estimada de ${item.customerName}: ${item.score} de 100`} className="mt-2 h-1.5" />
      <dl className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-4">
        {item.factors.map((factor) => (
          <div key={factor.key} className="rounded bg-muted/40 p-2">
            <dt className="text-xs text-muted-foreground">{factor.label}</dt>
            <dd className="text-sm font-medium tabular-nums">{factor.value}</dd>
            <dd className="text-xs text-muted-foreground">{`Peso ${factor.weight}. ${factor.detail}`}</dd>
          </div>
        ))}
      </dl>
      {item.limitations.length > 0 ? (
        <ul className="mt-2 space-y-0.5 text-xs text-muted-foreground">
          {item.limitations.map((text) => <li key={text}>{text}</li>)}
        </ul>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Input
          type="number"
          min={0}
          max={100}
          step={1}
          aria-label={`Ajustar pontuação de ${item.customerName}`}
          placeholder="Ajustar à mão"
          className="h-8 w-36"
          disabled={disabled}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
        />
        {item.manualOverride !== null ? (
          <Button size="sm" variant="ghost" disabled={disabled} aria-label={`Limpar ajuste de ${item.customerName}`} onClick={() => onOverride(null)}>
            Limpar
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function WeightsCard({ weights, disabled, canEdit, onCommit }: {
  weights: CustomerHealth["config"]["weights"];
  disabled: boolean;
  canEdit: boolean;
  onCommit: (key: HealthFactorKey, percent: number) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(weights);
  useEffect(() => setDraft(weights), [weights]);
  return (
    <Card className="h-fit">
      <CardHeader>
        <CardTitle>Pesos do cálculo</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {(Object.keys(WEIGHT_LABELS) as HealthFactorKey[]).map((key) => (
          <div key={key} className="space-y-1">
            <div className="flex items-center justify-between text-sm">
              <span>{WEIGHT_LABELS[key]}</span>
              <span className="tabular-nums text-muted-foreground">{draft[key]}%</span>
            </div>
            <Slider
              thumbAriaLabel={`Peso de ${WEIGHT_LABELS[key]}`}
              value={[draft[key]]}
              max={100}
              step={5}
              disabled={disabled}
              onValueChange={([next]) => { if (next !== undefined) setDraft((current) => ({ ...current, [key]: next })); }}
              onValueCommit={([next]) => {
                if (next === undefined) return;
                void onCommit(key, next).then((ok) => { if (!ok) setDraft(weights); });
              }}
            />
          </div>
        ))}
        <Separator />
        <p className="text-xs text-muted-foreground">
          Os pesos valem para toda a empresa. Se a soma não der 100%, o servidor ajusta a proporção.
        </p>
        {canEdit ? null : (
          <p className="text-xs text-muted-foreground">Só quem edita relatórios muda os pesos e ajusta pontuações. Peça a quem administra a empresa.</p>
        )}
      </CardContent>
    </Card>
  );
}

export function HealthScorePage() {
  usePageTitle("Saúde do cliente");

  const { can, status } = useAccess();
  const canView = can("customers", "view") && can("reports", "view");
  const [page, setPage] = useState(1);
  const [band, setBand] = useState<HealthBand | null>(null);
  const [search, setSearch] = useState("");
  const busca = useDebounced(search.trim(), 300);

  const health = useCustomerHealth({ page, ...(band ? { faixa: band } : {}), ...(busca ? { busca } : {}) }, { enabled: canView });
  const settings = useHealthScoreSettings({ enabled: canView });
  const legacy = useHealthScoreStore((state) => state.legacySettings);
  const clearLegacy = useHealthScoreStore((state) => state.clearLegacySettings);
  const kind = useScreenState(health, { isEmpty: (data) => (data as CustomerHealth).summary.customerCount === 0 });

  const canEdit = can("reports", settings.exists ? "edit" : "create");
  const locked = !canEdit || !settings.ready || settings.isSaving;
  const data = health.data;

  // Um ajuste pode tirar o último cliente da página do filtro: volta para a última que existe.
  const lastPage = data && !health.isPlaceholderData ? data.pageCount : null;
  useEffect(() => {
    if (lastPage !== null && page > lastPage) setPage(lastPage);
  }, [lastPage, page]);

  const shell = (children: ReactNode, actions?: ReactNode) => (
    <div className="space-y-6 p-4 sm:p-6">
      <PageHeader
        title="Saúde do cliente"
        description="Uma estimativa de 0 a 100 para cada cliente, a partir de engajamento, financeiro, atendimento e recência."
        actions={<><EstimateBadge />{actions}</>}
      />
      {children}
    </div>
  );

  if (status === "loading") return shell(<ScreenState kind="loading" />);
  if (!canView || kind === "forbidden") {
    return shell(<ScreenState kind="forbidden" description="A saúde do cliente precisa de acesso a Clientes e a Relatórios. Peça a quem administra a empresa." />);
  }
  if (kind === "empty") {
    return shell(
      <ScreenState
        kind="empty"
        title="Nenhum cliente para avaliar"
        description="Cadastre o primeiro cliente para ver a saúde da carteira."
        action={{ label: "Cadastrar cliente", to: "/dashboard/contatos?novo=1" }}
      />,
    );
  }
  if (!data) {
    return shell(<ScreenState kind={kind} {...(kind === "error" ? { action: { label: "Tentar de novo", onClick: () => void health.refetch() } } : {})} />);
  }

  const { summary } = data;
  const setOverride = (customerId: string, score: number | null) =>
    void save(settings.setOverride(customerId, score), { done: "Pontuação atualizada para toda a empresa", failed: "Não foi possível atualizar a pontuação" });

  return shell(
    <>
      {kind === "stale" ? <ScreenState kind="stale" action={{ label: "Atualizar", onClick: () => void health.refetch() }} /> : null}

      {legacy && canEdit ? (
        <Alert>
          <Info className="h-4 w-4" />
          <AlertTitle>Você tinha pesos guardados neste navegador</AlertTitle>
          <AlertDescription className="space-y-2">
            <p>Agora os pesos são da empresa. Você pode trazer os seus para todos; os ajustes que a empresa já gravou continuam.</p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={locked}
                onClick={() => void save(settings.importLegacy(legacy), { done: "Pesos trazidos para toda a empresa", failed: "Não foi possível trazer os pesos" })
                  .then((ok) => { if (ok) clearLegacy(); })}
              >
                Trazer meus pesos
              </Button>
              <Button size="sm" variant="ghost" onClick={clearLegacy}>Dispensar</Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      <section aria-labelledby="saude-limitacoes" className="rounded-md border p-4">
        <h2 id="saude-limitacoes" className="flex items-center gap-2 text-sm font-medium">
          <Info className="h-4 w-4" aria-hidden="true" /> Limitações desta estimativa
        </h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          {data.limitations.map((text) => <li key={text}>{text}</li>)}
        </ul>
      </section>

      {settings.loadError ? (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Configuração da empresa indisponível</AlertTitle>
          <AlertDescription>As pontuações continuam visíveis, mas pesos e ajustes só mudam quando a conexão voltar.</AlertDescription>
        </Alert>
      ) : null}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <Card>
          <CardContent className="p-4">
            <p className="text-xs text-muted-foreground">Média geral</p>
            <p className="text-2xl font-semibold tabular-nums">{summary.averageScore ?? "Sem base"}</p>
            {summary.averageScore === null ? null : (
              <Progress value={summary.averageScore} aria-label={`Média geral estimada: ${summary.averageScore} de 100`} className="mt-2 h-1.5" />
            )}
          </CardContent>
        </Card>
        {BANDS.map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={band === key}
            aria-label={`${BAND_META[key].label}: ${summary.faixas[key]} clientes`}
            onClick={() => { setBand((current) => (current === key ? null : key)); setPage(1); }}
            className="rounded-xl text-left"
          >
            <Card className={band === key ? "ring-2 ring-primary" : ""}>
              <CardContent className="p-4">
                <p className="text-2xl font-semibold tabular-nums">{summary.faixas[key]}</p>
                <Badge variant="outline" className={`mt-2 ${BAND_META[key].color}`}>{BAND_META[key].label}</Badge>
              </CardContent>
            </Card>
          </button>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Card>
          <CardHeader className="flex flex-col gap-2 space-y-0 sm:flex-row sm:items-center sm:justify-between">
            <CardTitle>{`Clientes (${data.total})`}</CardTitle>
            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden="true" />
              <Input
                type="search"
                aria-label="Buscar cliente pelo nome"
                placeholder="Buscar pelo nome"
                maxLength={120}
                className="pl-8"
                value={search}
                onChange={(event) => { setSearch(event.target.value); setPage(1); }}
              />
            </div>
          </CardHeader>
          <CardContent className="space-y-3" aria-busy={health.isPlaceholderData}>
            {data.items.length === 0 ? (
              <p className="py-8 text-center text-sm text-muted-foreground">Nenhum cliente neste filtro.</p>
            ) : (
              <ul className="space-y-2">
                {data.items.map((item) => (
                  <CustomerCard key={item.customerId} item={item} disabled={locked} onOverride={(score) => setOverride(item.customerId, score)} />
                ))}
              </ul>
            )}
            {data.pageCount > 1 ? (
              <nav aria-label="Páginas de clientes" className="flex items-center justify-between gap-2">
                <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>Anterior</Button>
                <span className="text-sm text-muted-foreground">{`Página ${data.page} de ${data.pageCount}`}</span>
                <Button size="sm" variant="outline" disabled={page >= data.pageCount} onClick={() => setPage((current) => current + 1)}>Próxima</Button>
              </nav>
            ) : null}
          </CardContent>
        </Card>

        <WeightsCard
          weights={data.config.weights}
          disabled={locked}
          canEdit={canEdit}
          onCommit={(key, percent) => save(settings.setWeight(key, percent), { done: "Peso atualizado para toda a empresa", failed: "Não foi possível salvar o peso" })}
        />
      </div>
    </>,
    <Button
      variant="outline"
      disabled={locked}
      onClick={() => void save(settings.resetConfig(), { done: "Pesos restaurados para toda a empresa", failed: "Não foi possível restaurar os pesos" })}
    >
      <RefreshCcw className="mr-2 h-4 w-4" aria-hidden="true" /> Restaurar pesos
    </Button>,
  );
}

export default HealthScorePage;
