import { useId, useMemo, type ReactNode } from "react";
import { AlertTriangle, ArrowRight, CheckCircle2, Info } from "lucide-react";
import { Link } from "react-router";

import { useCompanyZone } from "@/contexts/company-zone";
import { CURRENT_PHASE, type Phase } from "@/app/modules/types";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { MetricValue } from "@/components/ds/MetricValue";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAccess } from "@/features/access/useAccess";
import type { BalancesResult } from "@/features/banking/api";
import { formatCents, formatDateBR } from "@/features/banking/format";
import type { CashFlowReport } from "@/features/finance-reports/api";
import { financeLink } from "@/features/finance-reports/links";
import { monthLabel } from "@/features/finance-reports/format";
import type { TitlesPage } from "@/features/finance/api";
import { useBusinessDay } from "@/hooks/useBusinessDay";
import { useTenant } from "@/hooks/useTenant";

import { homeErrorInfo } from "./api";
import {
  MONTH_WINDOW_DAYS,
  SOON_WINDOW_DAYS,
  forecastWindow,
  lateText,
  monthOutcome,
  overdueRows,
  type Forecast,
} from "./finance-answers";
import { FINANCE_ANSWERS, visibleFinanceAnswers, type FinanceAnswerId } from "./homeCards";
import { homeToday, useHomeBalances, useHomeMonth, useHomeOverdue, useHomeSoon } from "./hooks";

const BANKING_ANSWERS: readonly FinanceAnswerId[] = ["saldo_hoje", "entra_e_sai", "mes_no_azul"];
const LINK_CLASS = "inline-flex min-h-11 items-center gap-1 text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/* ------------------------------------------------------------------------------------------------
 * Peças
 * ---------------------------------------------------------------------------------------------- */

interface SourceLink { label: string; to: string }

/** Um cartão: a pergunta, a resposta, e embaixo "de onde veio" (texto da fonte e os links para o filtro que gerou o número). */
function AnswerCard({ id, busy, links, children }: { id: FinanceAnswerId; busy: boolean; links: readonly SourceLink[]; children: ReactNode }) {
  const titleId = useId();
  const answer = FINANCE_ANSWERS[id];
  return (
    <article aria-labelledby={titleId} aria-busy={busy} className="flex h-full min-w-0 flex-col gap-3 rounded-xl border bg-card p-4 shadow-sm">
      <h3 id={titleId} className="text-sm font-medium text-muted-foreground">{answer.title}</h3>
      <div className="flex flex-1 flex-col gap-2">{children}</div>
      <div className="mt-auto space-y-1 border-t pt-3">
        <p className="text-xs text-muted-foreground">De onde veio: {answer.source}</p>
        {links.length > 0 ? (
          <ul className="flex flex-wrap gap-x-4">
            {links.map((link) => (
              <li key={link.to}>
                <Link to={link.to} className={LINK_CLASS}>{link.label}<ArrowRight className="h-4 w-4" aria-hidden="true" /></Link>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </article>
  );
}

function Loading() {
  // `aria-label` em div solta é proibido (axe: aria-prohibited-attr); `role="status"` aceita nome e avisa o leitor de tela.
  return <div role="status" aria-label="Carregando valor"><Skeleton className="h-8 w-32" /></div>;
}

/** Erro do cartão: a mensagem do servidor e "Tentar de novo" (só neste cartão). Sem acesso (403), só a explicação. */
function ErrorBlock({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const info = homeErrorInfo(error);
  if (info.forbidden) return <p className="text-sm text-muted-foreground">{info.message}</p>;
  return (
    <div role="alert" className="space-y-2">
      <p className="text-sm">{info.message}</p>
      <Button type="button" variant="outline" size="sm" className="min-h-11" onClick={onRetry}>Tentar de novo</Button>
    </div>
  );
}

function PartialNote({ children }: { children: string }) {
  return (
    <p className="flex items-start gap-2 text-sm">
      <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

/* ------------------------------------------------------------------------------------------------
 * Os quatro cartões
 * ---------------------------------------------------------------------------------------------- */

type Query<T> = { isPending: boolean; isError: boolean; error: unknown; data: T | undefined; refetch: () => unknown };

function BalanceCard({ query, canCreateAccount }: { query: Query<BalancesResult>; canCreateAccount: boolean }) {
  const companyZone = useCompanyZone();
  const data = query.data;
  const empty = data !== undefined && data.accounts.length === 0;
  let body: ReactNode;
  if (query.isError) body = <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />;
  else if (!data) body = <Loading />;
  else if (empty) {
    body = (
      <>
        <p className="text-sm">Nenhuma conta bancária cadastrada.</p>
        {canCreateAccount ? <Link to="/dashboard/bancos?novo=conta" className={LINK_CLASS}>Cadastrar conta bancária</Link> : null}
      </>
    );
  } else {
    const asOf = data.accounts[0]?.asOf;
    body = (
      <>
        <MetricValue status="ok" value={data.totalCents / 100} format="brl" source={FINANCE_ANSWERS.saldo_hoje.source} />
        <p className="text-xs text-muted-foreground">
          {asOf ? `Até hoje, ${formatDateBR(asOf, companyZone)} · ` : ""}soma de {data.accounts.length} {plural(data.accounts.length, "conta", "contas")}
        </p>
        {data.totalCents < 0 ? <p className="text-sm font-medium">No vermelho: a soma das contas está negativa.</p> : null}
        {data.partial ? <PartialNote>Você vê só parte das contas</PartialNote> : null}
      </>
    );
  }
  return <AnswerCard id="saldo_hoje" busy={!data && !query.isError} links={[{ label: "Ver contas bancárias", to: "/dashboard/bancos" }]}>{body}</AnswerCard>;
}

function ForecastLine({ label, forecast }: { label: string; forecast: Forecast }) {
  const id = useId();
  const net = forecast.netCents;
  return (
    <li aria-labelledby={id} className="space-y-0.5">
      <p id={id} className="text-sm font-medium">{label}</p>
      <p className="text-sm">
        Entra <strong className="font-semibold tabular-nums">{formatCents(forecast.inCents)}</strong>
        {" · "}
        Sai <strong className="font-semibold tabular-nums">{formatCents(forecast.outCents)}</strong>
      </p>
      <p className="text-xs text-muted-foreground">{net >= 0 ? `Sobram ${formatCents(net)}` : `Faltam ${formatCents(-net)}`}</p>
    </li>
  );
}

function SoonCard({ query, today, links }: { query: Query<CashFlowReport>; today: string | null; links: readonly SourceLink[] }) {
  let body: ReactNode;
  if (query.isError) body = <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />;
  else if (!query.data || !today) body = <Loading />;
  else {
    const report = query.data;
    body = (
      <>
        <ul className="space-y-3">
          <ForecastLine label={`Em ${SOON_WINDOW_DAYS} dias`} forecast={forecastWindow(report, today, SOON_WINDOW_DAYS)} />
          <ForecastLine label={`Em ${MONTH_WINDOW_DAYS} dias`} forecast={forecastWindow(report, today, MONTH_WINDOW_DAYS)} />
        </ul>
        {report.partial ? <PartialNote>Você vê só parte da empresa</PartialNote> : null}
      </>
    );
  }
  return <AnswerCard id="entra_e_sai" busy={!query.data && !query.isError} links={links}>{body}</AnswerCard>;
}

function OverdueCard({ query, today }: { query: Query<TitlesPage>; today: string | null }) {
  let body: ReactNode;
  if (query.isError) body = <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />;
  else if (!query.data || !today) body = <Loading />;
  else {
    const page = query.data;
    const rows = overdueRows(page, today);
    const hidden = Math.max(0, page.total - rows.length);
    body = rows.length === 0 ? (
      <p className="text-sm">Ninguém está atrasado.</p>
    ) : (
      <>
        <ol aria-label="Maiores atrasos a receber" className="divide-y">
          {rows.map((row) => (
            <li key={row.installmentId}>
              <Link
                to={`/dashboard/financeiro?aba=receber&registro=${encodeURIComponent(row.documentId)}`}
                className="flex min-h-11 items-center justify-between gap-3 py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">{row.name}</span>
                  <span className="block text-xs text-muted-foreground">{lateText(row.days)}</span>
                </span>
                <span className="shrink-0 text-sm font-semibold tabular-nums">{formatCents(row.openCents)}</span>
              </Link>
            </li>
          ))}
        </ol>
        {hidden > 0 ? <p className="text-xs text-muted-foreground">e mais {hidden} {plural(hidden, "atrasado", "atrasados")}</p> : null}
        <p className="text-sm font-medium">Total atrasado: {formatCents(page.totals.overdueCents)}</p>
      </>
    );
    if (page.partial) body = <>{body}<PartialNote>Você vê só parte dos lançamentos</PartialNote></>;
  }
  return (
    <AnswerCard id="atrasados" busy={!query.data && !query.isError} links={[{ label: "Ver todos os atrasados", to: financeLink({ aba: "receber", situacao: "vencida" }) }]}>
      {body}
    </AnswerCard>
  );
}

function MonthCard({ query, today, links }: { query: Query<CashFlowReport>; today: string | null; links: readonly SourceLink[] }) {
  let body: ReactNode;
  if (query.isError) body = <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />;
  else if (!query.data || !today) body = <Loading />;
  else {
    const month = today.slice(0, 7);
    const outcome = monthOutcome(query.data, month);
    if (!outcome) {
      body = <p className="text-sm">Ainda não há lançamentos neste mês para responder.</p>;
    } else {
      const sides = `entra ${formatCents(outcome.inCents)}, sai ${formatCents(outcome.outCents)}`;
      const sentence = outcome.resultCents > 0
        ? `Sobram ${formatCents(outcome.resultCents)} no mês (${sides}).`
        : outcome.resultCents === 0
          ? `O mês fecha zerado (${sides}).`
          : `Faltam ${formatCents(-outcome.resultCents)} no mês (${sides}).`;
      const outside = [
        outcome.overdueInCents > 0 ? `${formatCents(outcome.overdueInCents)} vencidos a receber` : null,
        outcome.overdueOutCents > 0 ? `${formatCents(outcome.overdueOutCents)} vencidos a pagar` : null,
      ].filter((part): part is string => part !== null);
      const Icon = outcome.blue ? CheckCircle2 : AlertTriangle;
      body = (
        <>
          <p className="flex items-center gap-2 text-2xl font-semibold">
            <Icon className="size-6 shrink-0" aria-hidden="true" />
            <span>{outcome.blue ? "Sim" : "Não"}</span>
          </p>
          <p className="text-sm">{sentence}</p>
          <p className="text-xs text-muted-foreground">Saldo previsto no fim do mês: {formatCents(outcome.projectedBalanceCents)}</p>
          <p className="text-xs text-muted-foreground">Mês de {monthLabel(month)}</p>
          {outside.length > 0 ? <p className="text-xs text-muted-foreground">Fora desta conta: {outside.join(" e ")}.</p> : null}
          {query.data.partial ? <PartialNote>Você vê só parte da empresa</PartialNote> : null}
        </>
      );
    }
  }
  return <AnswerCard id="mes_no_azul" busy={!query.data && !query.isError} links={links}>{body}</AnswerCard>;
}

/* ------------------------------------------------------------------------------------------------
 * Seção
 * ---------------------------------------------------------------------------------------------- */

export interface FinanceAnswersProps {
  /** Fase atual; só os testes mudam (a seção nasce na F3, junto com as telas de destino). */
  phase?: Phase;
}

/**
 * F3-I8 — as quatro respostas do dono no Início (PROPOSTA §3/§4): "Saldo de hoje", "Entra e sai em 7 e 30 dias", "Quem está
 * atrasado" (top 5 com valor e dias) e "O mês fecha no azul?". Cada número diz de onde veio e leva ao filtro que o gerou.
 *
 * Cartão só para quem vê a fonte (o servidor confere de novo); nada é pedido sem acesso. Antes da F3 não aparece. Cada cartão
 * carrega e falha sozinho, nunca troca falha por zero, e nada da empresa anterior aparece ao trocar de empresa.
 */
export function FinanceAnswers({ phase = CURRENT_PHASE }: FinanceAnswersProps) {
  const { can } = useAccess();
  const { tenant } = useTenant();
  const companyId = tenant?.company?.id ?? "";
  const visible = useMemo(() => visibleFinanceAnswers((resource) => can(resource, "view"), phase), [can, phase]);
  const shows = (id: FinanceAnswerId) => visible.some((answer) => answer.id === id);
  const needsBanking = BANKING_ANSWERS.some(shows);

  const balances = useHomeBalances(companyId, shows("saldo_hoje") || needsBanking);
  // FUSO-TELAS: sem saldos, o "hoje" é o dia da empresa; fuso com erro mostra o aviso com "Tentar de novo" (os cartões esperam).
  const businessDay = useBusinessDay();
  const today = homeToday(needsBanking, balances, businessDay.today);
  const soon = useHomeSoon(companyId, today, shows("entra_e_sai"));
  const month = useHomeMonth(companyId, today, shows("mes_no_azul"));
  const overdue = useHomeOverdue(companyId, shows("atrasados"));

  if (visible.length === 0) return null;

  const soonLinks: SourceLink[] = [
    ...(can("finance_receivables", "view") ? [{ label: "Ver o que entra", to: financeLink({ aba: "receber", situacao: "aberta" }) }] : []),
    ...(can("finance_payables", "view") ? [{ label: "Ver o que sai", to: financeLink({ aba: "pagar", situacao: "aberta" }) }] : []),
  ];
  const monthLinks: SourceLink[] = can("reports", "view") ? [{ label: "Ver o fluxo de caixa", to: "/dashboard/fluxo-e-dre?aba=fluxo" }] : [];

  return (
    <section aria-labelledby="finance-answers-title">
      <div className="mb-3">
        <h2 id="finance-answers-title" className="text-lg font-semibold">O financeiro hoje</h2>
        <p className="text-sm text-muted-foreground">As quatro perguntas do dia. Cada número diz de onde veio.</p>
      </div>
      {businessDay.state === "error" ? <BusinessDayNotice day={businessDay} className="mb-3" /> : null}
      <div data-answers-grid className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {shows("saldo_hoje") ? <BalanceCard query={balances} canCreateAccount={can("bank_accounts", "create")} /> : null}
        {shows("entra_e_sai") ? <SoonCard query={soon} today={today} links={soonLinks} /> : null}
        {shows("atrasados") ? <OverdueCard query={overdue} today={today} /> : null}
        {shows("mes_no_azul") ? <MonthCard query={month} today={today} links={monthLinks} /> : null}
      </div>
    </section>
  );
}
