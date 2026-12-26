import { useId, useState, type ReactNode } from "react";

import { ScreenState } from "@/components/ds/ScreenState";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useAccess } from "@/features/access/useAccess";
import { useEffectiveModuleActiveMap } from "@/features/modules/workspaceModulesApi";
import { SalesReportSection } from "@/features/sales-reports/SalesReportSection";
import { ApiError } from "@/lib/http/ApiError";

import type { OperationalBlockKey, OperationalSummary as OperationalSummaryData, SummaryPreset } from "./api";
import { formatBp, formatCents, formatDateBR, formatInstant, formatInteger } from "./format";
import { useOperationalSummary } from "./hooks";
import { MetricInfoButton, MetricInfoPanel } from "./MetricInfoPanel";
import { SUMMARY_PERIOD_LABELS } from "./PeriodPicker";
import { BLOCK_REPORT, SUMMARY_REPORT, SummaryActions } from "./SummaryActions";

const SELECT_CLASS = "flex h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const DEFAULT_PRESET: SummaryPreset = "ultimos_30_dias";

interface Card { label: string; metricKey: string; text: string }
interface ShownBlock { key: OperationalBlockKey; title: string; /** `null` = a pessoa não vê a fonte (restrito). */ cards: Card[] | null }

const money = (cents: number) => formatCents(cents);

/**
 * Cada número do resumo: o rótulo que a pessoa lê, a métrica do catálogo (para "Sobre esta métrica") e o valor que o servidor mandou,
 * só escrito. "Recebido" (caixa) não é "Receita"; o funil mostra só oportunidades abertas (R-F6-17, GOAL §9). Bloco ausente = módulo
 * desligado (não aparece); bloco `null` = sem acesso à fonte.
 */
function shownBlocks(blocks: OperationalSummaryData["blocks"]): ShownBlock[] {
  const out: ShownBlock[] = [];
  const add = <T,>(key: OperationalBlockKey, title: string, value: T | null | undefined, build: (block: T) => Card[]) => {
    if (key in blocks) out.push({ key, title, cards: value ? build(value) : null });
  };
  add("financeiro", "Financeiro", blocks.financeiro, (b) => [
    { label: "Recebido no período", metricKey: "operacional_recebido", text: money(b.receivedCents) },
    { label: "Contas a receber em aberto", metricKey: "operacional_contas_a_receber_em_aberto", text: money(b.openCents) },
    { label: "Contas a receber vencidas", metricKey: "operacional_contas_a_receber_vencidas", text: money(b.overdueCents) },
    { label: "Faturas no período", metricKey: "operacional_faturas_periodo", text: formatInteger(b.periodTitlesCount) },
  ]);
  add("crm", "Funil de vendas", blocks.crm, (b) => [
    { label: "Oportunidades abertas", metricKey: "operacional_oportunidades_abertas", text: formatInteger(b.openCount) },
    { label: "Valor do funil aberto", metricKey: "operacional_funil_aberto", text: money(b.openValueCents) },
    { label: "Oportunidades ganhas no período", metricKey: "operacional_oportunidades_ganhas", text: formatInteger(b.wonCount) },
    { label: "Oportunidades perdidas no período", metricKey: "operacional_oportunidades_perdidas", text: formatInteger(b.lostCount) },
    { label: "Conversão do funil no período", metricKey: "operacional_conversao_crm_bp", text: formatBp(b.conversionBp) },
  ]);
  add("caixa", "Caixa (PDV)", blocks.caixa, (b) => [
    { label: "Vendas do caixa no período", metricKey: "operacional_caixa_vendas", text: money(b.salesCents) },
    { label: "Quantidade de vendas do caixa no período", metricKey: "operacional_caixa_vendas_quantidade", text: formatInteger(b.salesCount) },
  ]);
  add("clientes", "Clientes", blocks.clientes, (b) => [
    { label: "Clientes cadastrados", metricKey: "operacional_clientes_cadastrados", text: formatInteger(b.totalCount) },
    { label: "Clientes novos no período", metricKey: "operacional_clientes_novos", text: formatInteger(b.newCount) },
  ]);
  add("tarefas", "Tarefas", blocks.tarefas, (b) => [
    { label: "Total de tarefas", metricKey: "operacional_tarefas_total", text: formatInteger(b.totalCount) },
    { label: "Tarefas abertas", metricKey: "operacional_tarefas_abertas", text: formatInteger(b.openCount) },
    { label: "Tarefas concluídas", metricKey: "operacional_tarefas_concluidas", text: formatInteger(b.doneCount) },
    { label: "Tarefas atrasadas", metricKey: "operacional_tarefas_atrasadas", text: formatInteger(b.overdueCount) },
    { label: "Tarefas de alta prioridade", metricKey: "operacional_tarefas_alta_prioridade", text: formatInteger(b.highPriorityCount) },
  ]);
  add("produtos", "Produtos e serviços", blocks.produtos, (b) => [
    { label: "Itens no catálogo", metricKey: "operacional_catalogo_itens", text: formatInteger(b.totalCount) },
    { label: "Itens ativos (produtos, serviços e kits)", metricKey: "operacional_produtos_ativos", text: formatInteger(b.activeCount) },
    { label: "Produtos no catálogo", metricKey: "operacional_catalogo_produtos", text: formatInteger(b.productsCount) },
    { label: "Serviços no catálogo", metricKey: "operacional_catalogo_servicos", text: formatInteger(b.servicesCount) },
  ]);
  add("conversas", "Atendimentos", blocks.conversas, (b) => [
    { label: "Total de atendimentos", metricKey: "operacional_conversas_total", text: formatInteger(b.totalCount) },
    { label: "Atendimentos pendentes", metricKey: "operacional_conversas_pendentes", text: formatInteger(b.pendingCount) },
    { label: "Atendimentos com SLA estourado", metricKey: "operacional_conversas_atrasadas", text: formatInteger(b.overdueCount) },
    { label: "Atendimentos resolvidos", metricKey: "operacional_conversas_resolvidas", text: formatInteger(b.resolvedCount) },
  ]);
  return out;
}
function SummaryCard({ label, children, info }: { label: string; children: ReactNode; info: ReactNode }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="min-w-0 space-y-1 rounded-lg border bg-muted/30 p-3">
      <div className="flex items-start justify-between gap-2">
        <p id={id} className="text-xs font-medium text-muted-foreground">{label}</p>
        {info}
      </div>
      <p className="text-lg font-semibold tabular-nums text-foreground">{children}</p>
    </div>
  );
}

function Block({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4">
        <h3 id={id} className="text-sm font-semibold text-foreground">{title}</h3>
        {actions}
      </div>
      {children}
    </section>
  );
}

function SummaryBody({ summary, stale, onInfo }: { summary: OperationalSummaryData; stale: boolean; onInfo: (key: string) => void }) {
  const shown = shownBlocks(summary.blocks);
  if (shown.length === 0) {
    return (
      <ScreenState kind="empty" headingLevel="h2" title="Ainda não há dados para os relatórios"
        description="Os indicadores aparecem quando houver clientes, vendas ou lançamentos cadastrados."
        action={{ label: "Cadastrar um cliente", to: "/dashboard/contatos?novo=1" }} />
    );
  }
  return (
    <div className="space-y-4">
      <SummaryActions reportKey={SUMMARY_REPORT} name="Resumo da empresa" period={summary.period} disabled={stale}
        filters={{ blocos: shown.flatMap((block) => (block.cards === null ? [] : [block.key])).join(",") }} />
      {summary.partial ? (
        <div role="status" className="rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm">
          <p className="font-medium text-foreground">Parte dos dados não aparece pelo seu acesso.</p>
          <p className="text-muted-foreground">O resumo soma só o que o seu perfil pode ver.</p>
        </div>
      ) : null}
      {shown.map((block) => {
        if (block.cards === null) {
          return (
            <Block key={block.key} title={block.title}>
              <p className="rounded-lg border border-dashed p-3 text-sm text-muted-foreground">
                Restrito ao seu perfil. Peça acesso a quem administra a empresa para ver estes números.
              </p>
            </Block>
          );
        }
        const reportKey = BLOCK_REPORT[block.key];
        return (
          <Block key={block.key} title={block.title}
            actions={reportKey ? <SummaryActions list reportKey={reportKey} name={block.title} period={summary.period} disabled={stale} /> : null}>
            <div data-testid="resumo-grade" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {block.cards.map((card) => (
                <SummaryCard key={card.metricKey} label={card.label} info={<MetricInfoButton metricKey={card.metricKey} label={card.label} onOpen={onInfo} />}>
                  {card.text}
                </SummaryCard>
              ))}
            </div>
          </Block>
        );
      })}
      <p data-testid="resumo-meta" className="text-xs text-muted-foreground">
        {summary.allTime ? "Todo o período, de" : "Período"} {formatDateBR(summary.period.from)} a {formatDateBR(summary.period.to)} · fuso {summary.timeZone} · Atualizado em {formatInstant(summary.generatedAt, summary.timeZone)} · dados até {formatInstant(summary.dataAsOf, summary.timeZone)}
      </p>
      {summary.limitations.length > 0 ? (
        <details className="rounded-lg border p-3 text-sm">
          <summary className="cursor-pointer font-medium text-foreground">Limitações deste resumo</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-muted-foreground">
            {summary.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/**
 * Resumo operacional (REQ-F6-009, 038, 041): vem pronto da rota `/api/reports/indicators/operational-summary`, calculado no
 * servidor com o acesso de quem vê. Bloco ausente = módulo desligado; bloco restrito = a pessoa não vê a fonte (o motivo, nunca
 * zero). Cada área traz CSV, Imprimir e a lista, e o cabeçalho exporta o resumo inteiro (R-F6-33). Sem nenhuma das sete fontes o servidor responde 403 e só ESTE bloco mostra "sem permissão": a biblioteca segue útil.
 */
export function OperationalSummary() {
  const headingId = useId();
  const periodId = useId();
  const [preset, setPreset] = useState<SummaryPreset>(DEFAULT_PRESET);
  const [infoKey, setInfoKey] = useState<string | null>(null);
  const query = useOperationalSummary(preset);

  let body: ReactNode;
  if (query.isError && !query.data) {
    const status = query.error instanceof ApiError ? query.error.httpStatus : undefined;
    body = status === 403
      ? <ScreenState kind="forbidden" headingLevel="h2" />
      : status === 503 && preset !== DEFAULT_PRESET
      // Muito dado para o período: o servidor para no limite de tempo e a pessoa volta para um período que cabe.
      ? <ScreenState kind="error" headingLevel="h2" title="Este período tem dados demais para somar agora" description={query.error.message} action={{ label: "Ver os últimos 30 dias", onClick: () => setPreset(DEFAULT_PRESET) }} />
      : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar o resumo" description="Confira a internet e tente de novo." action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  } else if (!query.data) {
    body = <div role="status" aria-busy="true" aria-label="Carregando o resumo" className="space-y-2"><span className="sr-only">Carregando…</span><Skeleton className="h-20 w-full" /><Skeleton className="h-20 w-full" /></div>;
  } else {
    body = <div aria-busy={query.isPlaceholderData} className={query.isPlaceholderData ? "opacity-70" : undefined}><SummaryBody summary={query.data} stale={query.isPlaceholderData} onInfo={setInfoKey} /></div>;
  }

  return (
    <section aria-labelledby={headingId} className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h2 id={headingId} className="text-base font-semibold text-foreground">Resumo da empresa</h2>
          <p className="text-xs text-muted-foreground">Números calculados pelo servidor, só com o que o seu perfil pode ver.</p>
        </div>
        <div className="w-full space-y-1 sm:w-56">
          <Label htmlFor={periodId} className="text-xs text-muted-foreground">Período</Label>
          <select id={periodId} value={preset} className={SELECT_CLASS} onChange={(event) => setPreset(event.target.value as SummaryPreset)}>
            {SUMMARY_PERIOD_LABELS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
      </div>
      {body}
      <MetricInfoPanel metricKey={infoKey} open={infoKey !== null} onOpenChange={(open) => { if (!open) setInfoKey(null); }} />
    </section>
  );
}

/**
 * Aba "Visão geral": o resumo operacional e, como antes, a seção "Vendas" do servidor (F2-G8) para quem tem o módulo CRM ligado e
 * vê vendas. O atalho do Caixa (`PosReportsShortcut`) leva a esta seção.
 */
export function ReportsOverview() {
  const { can } = useAccess();
  const modules = useEffectiveModuleActiveMap();
  const salesSection = modules.crm === true && can("sales");
  return (
    <div className="space-y-6">
      <OperationalSummary />
      {salesSection ? <SalesReportSection /> : null}
    </div>
  );
}
