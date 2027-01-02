import { AlertTriangle, CheckCircle2, Download } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { toast } from "sonner";

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { MetricValue } from "@/components/ds/MetricValue";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useBusinessDay } from "@/hooks/useBusinessDay";
import { ApiError } from "@/lib/http/ApiError";
import { formatBRL, fromCents } from "@/lib/money";
import { cn } from "@/lib/utils";

import {
  FINANCE_PATH,
  GROUP_LABELS,
  GROUP_TITLES,
  SALES_PATH,
  SALES_REPORT_GROUPS,
  SALES_REPORT_SOURCE_LABEL,
  downloadSalesReportCsv,
  monthToDate,
  type SalesReport,
  type SalesReportGroup,
  type SalesReportGroupBy,
  type SalesReportParams,
} from "./api";
import { useSalesReportQuery } from "./hooks";
import { LateChargesList } from "./LateChargesList";

const brl = (cents: number) => formatBRL(fromCents(cents));
const INT = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
/** Hora do relatório no relógio da EMPRESA (FUSO-TELAS); sem o fuso lido a hora não é mostrada. */
function generatedAtText(iso: string, timeZone: string | null): string {
  if (timeZone === null) return "";
  const text = new Intl.DateTimeFormat("pt-BR", { timeZone, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
  return ` · gerado às ${text}`;
}

/** Até aqui o gráfico desenha tudo; acima disso (dia num período longo) a tabela fala sozinha. */
const CHART_TIME_LIMIT = 62;
/** Ranking (vendedor, cliente, item): só os maiores no gráfico; a tabela traz todos. */
const CHART_RANK_LIMIT = 12;

function validatePeriod(from: string, to: string): { from?: string; to?: string } {
  const errors: { from?: string; to?: string } = {};
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(from)) errors.from = "Informe a data inicial.";
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(to)) errors.to = "Informe a data final.";
  if (!errors.from && !errors.to && from > to) errors.from = "A data inicial vem depois da final.";
  return errors;
}

function MetricBox({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="min-w-0 rounded-lg border border-border bg-muted/30 p-3">
      <p id={id} className="text-xs font-medium text-muted-foreground">{label}</p>
      {children}
    </div>
  );
}

/** Coluna de recebíveis sem acesso: "—" restrito, nunca um zero que engana. */
function RestrictedValue() {
  return (
    <div className="space-y-1" title="O seu perfil não vê todas as contas a receber">
      <p className="text-2xl font-semibold text-foreground">
        <span aria-hidden="true">—</span>
        <span className="sr-only">Valor restrito.</span>
      </p>
      <p className="text-sm text-muted-foreground">Restrito ao seu perfil</p>
    </div>
  );
}

function Money({ cents }: { cents: number | null }) {
  if (cents === null) return <RestrictedValue />;
  return <MetricValue status="ok" value={fromCents(cents)} format="brl" source={SALES_REPORT_SOURCE_LABEL} />;
}

function Reconciliation({ report }: { report: SalesReport }) {
  const { salesNetCents, receivablesCents, differenceCents } = report.reconciliation;
  if (differenceCents === null || receivablesCents === null) {
    return (
      <p className="text-sm text-muted-foreground">
        A conferência com as contas a receber não aparece para o seu perfil.
      </p>
    );
  }
  if (differenceCents === 0) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0 text-success" />
        Vendas e contas a receber batem ao centavo.
      </p>
    );
  }
  return (
    <div role="alert" className="flex gap-3 rounded-lg border border-warning/60 bg-warning/10 p-3 text-sm text-foreground">
      <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
      <div className="space-y-1">
        <p className="font-semibold">As vendas e as contas a receber não batem</p>
        <p>
          As vendas confirmadas somam {brl(salesNetCents)} e as contas a receber ligadas a elas somam {brl(receivablesCents)}:
          diferença de {brl(Math.abs(differenceCents))}. Confira os títulos das vendas no{" "}
          <Link to={FINANCE_PATH} className="font-semibold text-foreground underline underline-offset-4 hover:no-underline">Financeiro</Link>
          {" "}antes de usar estes números.
        </p>
      </div>
    </div>
  );
}

/** Barras horizontais (uma série, um tom): magnitude por grupo. A tabela abaixo é o equivalente acessível. */
function GroupsChart({ groups, groupBy }: { groups: SalesReportGroup[]; groupBy: SalesReportGroupBy }) {
  const timeBased = groupBy === "dia" || groupBy === "mes";
  const shown = timeBased ? groups : [...groups].sort((a, b) => b.netCents - a.netCents).slice(0, CHART_RANK_LIMIT);
  if (timeBased && groups.length > CHART_TIME_LIMIT) {
    return <p className="text-sm text-muted-foreground">Período longo demais para o gráfico. Os números estão na tabela abaixo.</p>;
  }
  const max = Math.max(1, ...shown.map((group) => group.netCents));
  return (
    <div className="space-y-2">
      <div aria-hidden="true" className="space-y-1.5" data-testid="sales-report-chart">
        {shown.map((group) => {
          const pct = Math.max(0, Math.min(100, (group.netCents / max) * 100));
          return (
            <div
              key={group.key}
              className="grid grid-cols-[minmax(0,7.5rem)_minmax(0,1fr)_auto] items-center gap-2 text-xs sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto]"
              title={`${group.label}: ${brl(group.netCents)} em ${INT.format(group.count)} venda(s)`}
            >
              <span className="truncate text-muted-foreground">{group.label}</span>
              <span className="h-3 rounded-sm bg-muted">
                <span className="block h-3 rounded-r-[4px] bg-primary" style={{ width: `${pct}%` }} />
              </span>
              <span className="tabular-nums text-foreground">{brl(group.netCents)}</span>
            </div>
          );
        })}
      </div>
      {!timeBased && groups.length > CHART_RANK_LIMIT ? (
        <p className="text-xs text-muted-foreground">O gráfico mostra os {CHART_RANK_LIMIT} maiores. A tabela traz todos.</p>
      ) : null}
    </div>
  );
}

function GroupsTable({ report }: { report: SalesReport }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full table-fixed text-sm">
        <caption className="sr-only">{GROUP_TITLES[report.groupBy]}</caption>
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th scope="col" className="w-1/2 py-2 pr-2 font-medium">{GROUP_LABELS[report.groupBy]}</th>
            <th scope="col" className="py-2 pr-2 text-right font-medium">Vendas</th>
            <th scope="col" className="py-2 text-right font-medium">Valor líquido</th>
          </tr>
        </thead>
        <tbody>
          {report.groups.map((group) => (
            <tr key={group.key} className="border-b border-border last:border-0">
              <th scope="row" className="break-words py-2 pr-2 text-left font-normal">{group.label}</th>
              <td className="py-2 pr-2 text-right tabular-nums">{INT.format(group.count)}</td>
              <td className="py-2 text-right tabular-nums">{brl(group.netCents)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t-2 border-border font-semibold">
            <th scope="row" className="py-2 pr-2 text-left">Total</th>
            <td className="py-2 pr-2 text-right tabular-nums">{INT.format(report.totals.count)}</td>
            <td className="py-2 text-right tabular-nums">{brl(report.totals.netCents)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function ReportBody({ report }: { report: SalesReport }) {
  const { timeZone } = useBusinessDay();
  const titleId = useId();
  const { totals } = report;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <MetricBox label="Vendas"><MetricValue status="ok" value={totals.count} format="int" source={SALES_REPORT_SOURCE_LABEL} /></MetricBox>
        <MetricBox label="Valor líquido"><Money cents={totals.netCents} /></MetricBox>
        <MetricBox label="Ticket médio"><Money cents={totals.averageTicketCents} /></MetricBox>
        <MetricBox label="Descontos"><Money cents={totals.discountCents} /></MetricBox>
        <MetricBox label="A receber em aberto"><Money cents={totals.receivableOpenCents} /></MetricBox>
        <MetricBox label="Recebido"><Money cents={totals.receivedCents} /></MetricBox>
        {totals.taxesOnTopCents ? <MetricBox label={totals.taxesOnTopCents > 0 ? "Impostos cobrados à parte" : "Ajustes de centavo das notas"}><Money cents={totals.taxesOnTopCents} /></MetricBox> : null}
      </div>

      <Reconciliation report={report} />

      {totals.count === 0 || report.groups.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-4 text-sm">
          <p className="font-medium text-foreground">Nenhuma venda confirmada neste período</p>
          <p className="mt-1 text-muted-foreground">Só entram vendas confirmadas (orçamentos e canceladas ficam de fora). Mude o período ou registre uma venda.</p>
          <Link to={SALES_PATH} className="mt-2 inline-flex min-h-[24px] items-center text-sm font-medium text-primary underline underline-offset-4">Ir para Vendas</Link>
        </div>
      ) : (
        <div className="space-y-3">
          <h3 id={titleId} className="text-sm font-semibold text-foreground">{GROUP_TITLES[report.groupBy]}</h3>
          <GroupsChart groups={report.groups} groupBy={report.groupBy} />
          <GroupsTable report={report} />
        </div>
      )}
      <LateChargesList from={report.from} to={report.to} />
      <p className="text-xs text-muted-foreground">
        Período {report.from.split("-").reverse().join("/")} a {report.to.split("-").reverse().join("/")}{generatedAtText(report.generatedAt, timeZone)}
      </p>
    </div>
  );
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

/**
 * F2-G8 — seção "Vendas" do relatório, lida de `/api/sales/reports/summary` (F2-C8): período,
 * agrupamento (dia, mês, vendedor, cliente, item), totais com `MetricValue` e fonte, alerta visível
 * quando vendas e contas a receber não batem, gráfico com tabela equivalente e CSV do servidor.
 * Quem não vê todas as contas a receber recebe as colunas de recebíveis como "—" restrito.
 */
export function SalesReportSection({ initialPeriod }: { initialPeriod?: { from: string; to: string } }) {
  const headingId = useId();
  const fromId = useId();
  const toId = useId();
  const groupId = useId();
  // FUSO-TELAS: sem escolha da pessoa, o período é do dia 1 do mês até hoje NO DIA DA EMPRESA (segue a virada do dia e do mês).
  // Enquanto o fuso carrega ou se deu erro não há período sugerido: a pessoa escolhe as datas.
  const day = useBusinessDay();
  const suggested = day.timeZone === null ? null : monthToDate(new Date(), day.timeZone);
  const [fromChosen, setFromChosen] = useState<string | null>(initialPeriod?.from ?? null);
  const [toChosen, setToChosen] = useState<string | null>(initialPeriod?.to ?? null);
  const from = fromChosen ?? suggested?.from ?? "";
  const to = toChosen ?? suggested?.to ?? "";
  const waitingDay = (fromChosen === null || toChosen === null) && day.state === "loading";
  const [groupBy, setGroupBy] = useState<SalesReportGroupBy>("dia");
  const [downloading, setDownloading] = useState(false);

  const errors = waitingDay ? {} : validatePeriod(from, to);
  const valid = !waitingDay && !errors.from && !errors.to;
  const params = useMemo<SalesReportParams>(() => ({ from, to, groupBy }), [from, to, groupBy]);

  const query = useSalesReportQuery(params, valid);

  const exportCsv = async () => {
    setDownloading(true);
    try {
      triggerDownload(await downloadSalesReportCsv(params), `vendas-${params.from}-a-${params.to}.csv`);
      toast.success("Relatório de vendas exportado");
    } catch (error) {
      toast.error(error instanceof ApiError && error.message ? error.message : "Não foi possível exportar agora. Tente de novo.");
    } finally {
      setDownloading(false);
    }
  };

  let body: ReactNode;
  if (query.isError && !query.data) {
    const error = query.error;
    if (error instanceof ApiError && error.httpStatus === 403) {
      body = (
        <p className="text-sm text-muted-foreground">
          Seu perfil não inclui o relatório de vendas. Peça a quem administra a empresa para liberar.
        </p>
      );
    } else {
      const message = error instanceof ApiError && (error.httpStatus === 422 || error.httpStatus === 400) && error.message
        ? error.message
        : "Confira a internet e tente de novo.";
      body = (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as vendas" description={message}
          action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
      );
    }
  } else if (!query.data) {
    body = <ScreenState kind="loading" title="Carregando o relatório de vendas…" />;
  } else {
    body = (
      <div aria-busy={query.isFetching} className={cn("transition-opacity", query.isFetching && "opacity-70")}>
        <ReportBody report={query.data} />
      </div>
    );
  }

  return (
    <section aria-labelledby={headingId} className="space-y-4 rounded-xl border border-border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={headingId} className="text-base font-semibold text-foreground">Vendas</h2>
          <p className="text-xs text-muted-foreground">Fonte: {SALES_REPORT_SOURCE_LABEL}</p>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => void exportCsv()} disabled={!valid || downloading}>
          <Download aria-hidden="true" className="mr-1 h-4 w-4" />
          Exportar CSV
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-[repeat(3,minmax(0,12rem))]">
        <div className="space-y-1">
          <Label htmlFor={fromId} className="text-xs text-muted-foreground">De</Label>
          <Input id={fromId} type="date" value={from} max={to || undefined} onChange={(event) => setFromChosen(event.target.value)}
            aria-invalid={errors.from ? true : undefined} aria-describedby={errors.from ? `${fromId}-erro` : undefined} className="h-9" />
          {errors.from ? <p id={`${fromId}-erro`} className="text-xs text-danger">{errors.from}</p> : null}
        </div>
        <div className="space-y-1">
          <Label htmlFor={toId} className="text-xs text-muted-foreground">Até</Label>
          <Input id={toId} type="date" value={to} min={from || undefined} onChange={(event) => setToChosen(event.target.value)}
            aria-invalid={errors.to ? true : undefined} aria-describedby={errors.to ? `${toId}-erro` : undefined} className="h-9" />
          {errors.to ? <p id={`${toId}-erro`} className="text-xs text-danger">{errors.to}</p> : null}
        </div>
        <div className="col-span-2 space-y-1 sm:col-span-1">
          <Label htmlFor={groupId} className="text-xs text-muted-foreground">Agrupar por</Label>
          <select
            id={groupId}
            value={groupBy}
            onChange={(event) => setGroupBy(event.target.value as SalesReportGroupBy)}
            className="flex h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {SALES_REPORT_GROUPS.map((key) => <option key={key} value={key}>{GROUP_LABELS[key]}</option>)}
          </select>
        </div>
      </div>

      {fromChosen === null || toChosen === null ? <BusinessDayNotice day={day} /> : null}

      {body}
    </section>
  );
}
