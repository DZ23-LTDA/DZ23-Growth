import { Download } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { MetricValue } from "@/components/ds/MetricValue";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { useBankAccounts } from "@/features/banking/hooks";
import { cn } from "@/lib/utils";

import { reportsErrorInfo, type CashFlowParams, type CashFlowReport, type CashGranularity } from "./api";
import { CashFlowChart } from "./CashFlowChart";
import { csvFileName, downloadCsv, toCsv, type CsvCell } from "./csv";
import { formatCents, lastDayOfMonth, monthOf, periodLabel, shiftMonth } from "./format";
import { useCashFlow, useCompanyToday } from "./hooks";
import { PartialNotice } from "./PartialNotice";
import { ReconcileBadge } from "./ReconcileBadge";
import { financeLink } from "./links";
import { STICKY_CELL, STICKY_HEAD } from "./table-styles";

const MONTH_RE = /^\d{4}-\d{2}$/u;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/u;
const SOURCE = "Razão financeiro (caixa) e parcelas em aberto, conferidos entre si";

type Range = { from: string; to: string };

/** Período inicial: 2 meses para trás e 3 para frente (por mês) ou o mês de hoje inteiro (por dia). */
function defaultRange(granularity: CashGranularity, today: string): Range {
  const month = monthOf(today);
  return granularity === "mes"
    ? { from: shiftMonth(month, -2), to: shiftMonth(month, 3) }
    : { from: `${month}-01`, to: lastDayOfMonth(month) };
}

/** "Vazio" só se nada foi lançado E não há o que avisar: parcial e diferença do razão nunca somem. */
const isBlank = (report: CashFlowReport) =>
  !report.partial && report.ledgerCheck.differenceCents === 0
  && report.overdue.inCents === 0 && report.overdue.outCents === 0
  && report.rows.every((row) => [row.openingCents, row.realizedInCents, row.realizedOutCents, row.plannedInCents, row.plannedOutCents, row.closingRealizedCents, row.closingProjectedCents].every((value) => value === 0));

const HEADERS = ["Saldo inicial", "Entradas realizadas", "Saídas realizadas", "Entradas previstas", "Saídas previstas", "Saldo realizado", "Saldo projetado"] as const;

function rowValues(row: CashFlowReport["rows"][number]): number[] {
  return [row.openingCents, row.realizedInCents, row.realizedOutCents, row.plannedInCents, row.plannedOutCents, row.closingRealizedCents, row.closingProjectedCents];
}

/** Última linha da tabela: saldo do começo, soma dos movimentos e saldos do fim. */
function totals(rows: CashFlowReport["rows"]): number[] {
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (!first || !last) return [0, 0, 0, 0, 0, 0, 0];
  const sum = (pick: (row: CashFlowReport["rows"][number]) => number) => rows.reduce((total, row) => total + pick(row), 0);
  return [first.openingCents, sum((r) => r.realizedInCents), sum((r) => r.realizedOutCents), sum((r) => r.plannedInCents), sum((r) => r.plannedOutCents), last.closingRealizedCents, last.closingProjectedCents];
}

function exportCsv(report: CashFlowReport) {
  const rows: CsvCell[][] = [["Período", ...HEADERS]];
  for (const row of report.rows) rows.push([periodLabel(row.period, report.granularity), ...rowValues(row)]);
  rows.push(["Total", ...totals(report.rows)]);
  rows.push([]);
  rows.push(["Atrasado a receber", report.overdue.inCents], ["Atrasado a pagar", report.overdue.outCents]);
  downloadCsv(csvFileName("fluxo-de-caixa", report.from, report.to), toCsv(rows));
}

/**
 * F3-I5 — aba "Fluxo de caixa": período, por dia ou por mês, contas; gráfico de entradas e saídas (realizadas e previstas) e
 * saldo (realizado e projetado) com a tabela equivalente; bloco "Atrasados" à parte; selo de conferência com o razão.
 * O "hoje" e a conferência vêm do servidor (fuso da empresa); a tela só mostra.
 */
export function CashFlowView() {
  const today = useCompanyToday();
  const { can, status: accessStatus } = useAccess();
  const canAccounts = can("bank_accounts");
  // A rota do fluxo aceita qualquer um dos três; sem nenhum, a tela explica e não pede (FIX-J2).
  const canSeeFlow = canAccounts || can("finance_receivables") || can("finance_payables");
  const accounts = useBankAccounts(canAccounts);
  const tableId = useId();
  const [granularity, setGranularity] = useState<CashGranularity>("mes");
  const [custom, setCustom] = useState<Partial<Record<CashGranularity, Range>>>({});
  const [picked, setPicked] = useState<string[] | null>(null);

  const activeAccounts = useMemo(() => (accounts.data ?? []).filter((account) => account.active), [accounts.data]);
  const allIds = activeAccounts.map((account) => account.id);

  const range: Range | null = custom[granularity] ?? (today.data ? defaultRange(granularity, today.data) : null);
  const valid = range !== null && (granularity === "mes" ? MONTH_RE : DAY_RE).test(range.from) && (granularity === "mes" ? MONTH_RE : DAY_RE).test(range.to);
  const params: CashFlowParams | null = canSeeFlow && range && valid
    ? { from: range.from, to: range.to, granularity, ...(picked && picked.length > 0 ? { bankAccountIds: picked } : {}) }
    : null;

  const query = useCashFlow(params);
  const kind = useScreenState(query, { isEmpty: (data) => isBlank(data as CashFlowReport) });
  const report = query.data;

  const setRange = (patch: Partial<Range>) => {
    if (!range) return;
    setCustom((current) => ({ ...current, [granularity]: { ...range, ...patch } }));
  };
  const toggleAccount = (id: string) => {
    const current = picked ?? allIds;
    const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
    if (next.length === 0) return;
    setPicked(next.length === allIds.length ? null : next);
  };
  const checked = (id: string) => picked === null || picked.includes(id);
  const onlyOneChecked = (picked ?? allIds).length <= 1;

  const info = query.isError ? reportsErrorInfo(query.error) : null;
  const showFiltersHint = range !== null && !valid;

  let content;
  if (!canSeeFlow && accessStatus !== "loading") {
    content = <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil não vê o fluxo de caixa. Peça acesso a quem administra a empresa." />;
  } else if (today.isPending || (params !== null && kind === "loading")) {
    content = (
      <div role="status" aria-busy="true" aria-label="Carregando o fluxo de caixa" className="space-y-3">
        <span className="sr-only">Carregando o fluxo de caixa…</span>
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-72 w-full" />
      </div>
    );
  } else if (today.isError && range === null) {
    // Sem o "hoje" da empresa não há período padrão: estado de erro padrão, com nova tentativa (nunca a tela vazia).
    content = <ScreenState kind="error" headingLevel="h2" description="Não deu para saber a data de hoje da empresa. Tente de novo em instantes." action={{ label: "Tentar de novo", onClick: () => void today.refetch() }} />;
  } else if (showFiltersHint) {
    content = <p className="text-sm text-muted-foreground">Escolha o começo e o fim do período para ver o fluxo de caixa.</p>;
  } else if (kind === "forbidden") {
    content = <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil não vê o fluxo de caixa. Peça acesso a quem administra a empresa." />;
  } else if ((kind === "error" || kind === "offline") && !report) {
    const serverMessage = info && info.serverCode ? info.message : undefined;
    content = <ScreenState kind={kind} headingLevel="h2" {...(serverMessage ? { description: serverMessage } : {})} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  } else if (kind === "empty") {
    content = (
      <ScreenState
        kind="empty"
        headingLevel="h2"
        title="Nada lançado neste período"
        description="Quando houver contas a receber, a pagar ou movimento nas contas, o fluxo aparece aqui. Mude o período ou lance uma conta."
        action={{ label: "Lançar uma conta", to: "/dashboard/financeiro" }}
      />
    );
  } else if (report) {
    const first = report.rows[0];
    const last = report.rows[report.rows.length - 1];
    const sums = totals(report.rows);
    const wrap = report.granularity === "dia" ? "max-h-[32rem]" : "";
    content = (
      <div className="space-y-4">
        {kind === "stale" ? <ScreenState kind="stale" action={{ label: "Atualizar", onClick: () => void query.refetch() }} /> : null}
        <div className="flex flex-col gap-2">
          <ReconcileBadge differenceCents={report.ledgerCheck.differenceCents} />
          {report.partial ? <PartialNotice /> : null}
        </div>

        <section aria-label="Resumo do fluxo de caixa" className="grid gap-3 sm:grid-cols-3">
          {([
            ["Saldo no começo do período", first?.openingCents ?? 0],
            ["Saldo realizado no fim", last?.closingRealizedCents ?? 0],
            ["Saldo projetado no fim", last?.closingProjectedCents ?? 0],
          ] as const).map(([label, cents]) => (
            <div key={label} className="min-w-0 space-y-1 rounded-lg border border-border bg-card p-4">
              <p className="text-sm text-muted-foreground">{label}</p>
              <MetricValue status="ok" value={cents / 100} format="brl" source={SOURCE} />
            </div>
          ))}
        </section>

        <OverdueBlock overdue={report.overdue} />

        <figure className="space-y-3">
          <figcaption className="text-sm text-muted-foreground">
            Entradas e saídas já feitas (realizado) e as que ainda vão acontecer (previsto), com o saldo de cada {report.granularity === "mes" ? "mês" : "dia"}.
          </figcaption>
          <CashFlowChart rows={report.rows} granularity={report.granularity} tableId={tableId} />
          <div data-scroll-x tabIndex={0} role="region" aria-label="Tabela do fluxo de caixa: role para os lados para ver todas as colunas" className={cn("overflow-x-auto overflow-y-auto rounded-lg border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", wrap)}>
            <table id={tableId} className="w-full min-w-[720px] border-collapse text-sm">
              <caption className="sr-only">
                {`Fluxo de caixa por ${report.granularity === "mes" ? "mês" : "dia"}, de ${periodLabel(report.from, report.granularity)} a ${periodLabel(report.to, report.granularity)}, em reais. Saídas aparecem como valor positivo na coluna de saídas.`}
              </caption>
              <thead>
                <tr className="border-b border-border bg-muted text-muted-foreground">
                  <th scope="col" className={cn(STICKY_HEAD, "px-3 py-2 font-medium")}>Período</th>
                  {HEADERS.map((header) => <th key={header} scope="col" className="px-3 py-2 text-right font-medium">{header}</th>)}
                </tr>
              </thead>
              <tbody>
                {report.rows.map((row) => (
                  <tr key={row.period} className="border-b border-border last:border-0">
                    <th scope="row" className={cn(STICKY_CELL, "px-3 py-2")}>{periodLabel(row.period, report.granularity)}</th>
                    {rowValues(row).map((value, index) => <td key={HEADERS[index]} className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{formatCents(value)}</td>)}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-border bg-muted font-semibold">
                  <th scope="row" className={cn(STICKY_CELL, "bg-muted px-3 py-2")}>Total</th>
                  {sums.map((value, index) => <td key={HEADERS[index]} className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{formatCents(value)}</td>)}
                </tr>
              </tfoot>
            </table>
          </div>
        </figure>
      </div>
    );
  } else {
    content = null;
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:flex sm:flex-wrap sm:items-end">
        <Field label="De" className="min-w-0">
          <Input type={granularity === "mes" ? "month" : "date"} value={range?.from ?? ""} disabled={range === null} onChange={(event) => setRange({ from: event.target.value })} />
        </Field>
        <Field label="Até" className="min-w-0">
          <Input type={granularity === "mes" ? "month" : "date"} value={range?.to ?? ""} disabled={range === null} onChange={(event) => setRange({ to: event.target.value })} />
        </Field>
        <div className="col-span-2 space-y-1.5 sm:col-auto">
          <p className="text-sm font-medium leading-none text-foreground">Ver por</p>
          <div role="group" aria-label="Ver por" className="inline-flex rounded-md border border-input p-0.5">
            {([["mes", "Mês"], ["dia", "Dia"]] as const).map(([value, label]) => (
              <Button key={value} type="button" size="sm" variant={granularity === value ? "default" : "ghost"} aria-pressed={granularity === value} onClick={() => setGranularity(value)}>
                {label}
              </Button>
            ))}
          </div>
        </div>
        {activeAccounts.length > 1 ? (
          <details className="relative col-span-2 sm:col-auto">
            <summary className="flex h-9 cursor-pointer list-none items-center rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              {`Contas: ${picked === null ? "todas" : `${picked.length} de ${allIds.length}`}`}
            </summary>
            <div className="mt-1 w-full space-y-2 rounded-md border border-border bg-background p-3 shadow-md sm:absolute sm:z-20 sm:w-64">
              {activeAccounts.map((account) => (
                <label key={account.id} className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    checked={checked(account.id)}
                    disabled={checked(account.id) && onlyOneChecked}
                    onChange={() => toggleAccount(account.id)}
                  />
                  <span className="min-w-0 break-words">{account.name}</span>
                </label>
              ))}
            </div>
          </details>
        ) : null}
        {canSeeFlow && !canAccounts ? <RestrictedNote what="você não vê as contas bancárias, então não dá para filtrar por conta" className="col-span-2 sm:max-w-xs" /> : null}
        <Button type="button" variant="outline" className="col-span-2 sm:col-auto sm:ml-auto" disabled={!report || report.rows.length === 0} onClick={() => report && exportCsv(report)}>
          <Download aria-hidden="true" />
          Exportar CSV
        </Button>
      </div>
      {content}
    </div>
  );
}

function OverdueBlock({ overdue }: { overdue: CashFlowReport["overdue"] }) {
  const id = useId();
  const none = overdue.inCents === 0 && overdue.outCents === 0;
  return (
    <section aria-labelledby={id} className="space-y-2 rounded-lg border border-border bg-card p-4">
      <h3 id={id} className="text-base font-semibold text-foreground">Atrasados</h3>
      {none ? (
        <p className="text-sm text-muted-foreground">Nada atrasado.</p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">O que venceu antes de hoje e ainda não foi pago fica aqui, e não nos meses passados da tabela.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <p className="text-sm text-muted-foreground">A receber</p>
              <p className="text-lg font-semibold tabular-nums text-foreground">{formatCents(overdue.inCents)}</p>
              {overdue.inCents > 0 ? <Link className="text-sm font-medium text-primary underline underline-offset-4" to={financeLink({ aba: "receber", situacao: "vencida" })}>Ver contas a receber atrasadas</Link> : null}
            </div>
            <div className="space-y-1">
              <p className="text-sm text-muted-foreground">A pagar</p>
              <p className="text-lg font-semibold tabular-nums text-foreground">{formatCents(overdue.outCents)}</p>
              {overdue.outCents > 0 ? <Link className="text-sm font-medium text-primary underline underline-offset-4" to={financeLink({ aba: "pagar", situacao: "vencida" })}>Ver contas a pagar atrasadas</Link> : null}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
