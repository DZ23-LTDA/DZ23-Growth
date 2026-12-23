import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { Download, Info } from "lucide-react";

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { Field } from "@/components/ds/Field";
import { MetricValue, type MetricStatus } from "@/components/ds/MetricValue";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import {
  commissionRuleLabel,
  defaultPeriod,
  ENTRY_STATUS_LABELS,
  ENTRY_STATUSES,
  getCommissionSummary,
  listCommissions,
  seesOnlyOwnCommissions,
  type CommissionEntry,
  type CommissionEntryStatus,
  type CommissionSummary,
  type CommissionSummaryRow,
} from "@/features/commissions/api";
import { CommissionsTable } from "@/features/commissions/CommissionsTable";
import { commissionKeys } from "@/features/commissions/keys";
import { keepWithinCompany } from "@/features/keep-within-company";
import { PayoutDialog } from "@/features/commissions/PayoutDialog";
import { formatMoneyCents, listCommissionRules } from "@/features/pricing/api";
import { pricingKeys } from "@/features/pricing/keys";
import { formatDateBR, usePricingCompanyId } from "@/features/pricing/pricing-hooks";
import { useBusinessDay } from "@/hooks/useBusinessDay";
import { usePageTitle } from "@/hooks/usePageTitle";
import { exportCsv } from "@/lib/csv";

const PAGE_SIZE = 20;
const RULES_PATH = "/dashboard/configuracoes/vendas?aba=comissoes";
const SOURCE = "Comissões calculadas nas vendas confirmadas (regras de Configurações › Vendas)";

/** "12550" → "125,50" (planilha brasileira, sem símbolo). */
function centsToCsv(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.trunc(abs / 100)},${String(abs % 100).padStart(2, "0")}`;
}

/** Com dado em cache e nova leitura com erro, o número fica marcado como desatualizado. */
function metricStatus(query: UseQueryResult<CommissionSummary>): MetricStatus {
  if (query.isError) return query.data ? "desatualizado" : "indisponivel";
  return "ok";
}

interface MetricProps {
  label: string;
  cents: number | undefined;
  status: MetricStatus;
  onRetry: () => void;
}

function Metric({ label, cents, status, onRetry }: MetricProps) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-sm text-muted-foreground">{label}</p>
      <MetricValue
        status={status}
        value={cents === undefined ? undefined : cents / 100}
        format="brl"
        source={SOURCE}
        action={status === "indisponivel" ? { label: "Tentar de novo", onClick: onRetry } : undefined}
      />
    </div>
  );
}

interface SalespersonCardProps {
  row: CommissionSummaryRow;
  canPay: boolean;
  onPay: (row: CommissionSummaryRow) => void;
}

/** Cartão do vendedor: prevista, liberada e paga, com o "a pagar" e o botão de pagar. */
function SalespersonCard({ row, canPay, onPay }: SalespersonCardProps) {
  const headingId = useId();
  const noteId = useId();
  const nothing = row.payableCents <= 0;
  return (
    <section aria-labelledby={headingId} className="@container space-y-3 rounded-lg border border-border bg-background p-4">
      <h3 id={headingId} className="truncate text-base font-semibold text-foreground">{row.salespersonName}</h3>
      <div className="grid grid-cols-1 gap-3 @md:grid-cols-3">
        <Metric label="Prevista" cents={row.expectedCents} status="ok" onRetry={() => undefined} />
        <Metric label="Liberada" cents={row.releasedCents} status="ok" onRetry={() => undefined} />
        <Metric label="Paga" cents={row.paidCents} status="ok" onRetry={() => undefined} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <p className="text-sm text-muted-foreground">
          A pagar: <span className="font-semibold tabular-nums text-foreground">{formatMoneyCents(Math.max(0, row.payableCents))}</span>
        </p>
        {canPay ? (
          <Button
            type="button"
            size="sm"
            disabled={nothing}
            aria-label={`Pagar comissões de ${row.salespersonName}`}
            aria-describedby={nothing ? noteId : undefined}
            onClick={() => onPay(row)}
          >
            Pagar comissões
          </Button>
        ) : null}
      </div>
      {canPay && nothing ? <p id={noteId} className="text-xs text-muted-foreground">Nada liberado a pagar no período.</p> : null}
    </section>
  );
}

/**
 * F2-G6 — Comissões (Vender). Consome a API da C6: resumo por vendedor (prevista, liberada, paga)
 * e a lista por venda com a regra aplicada. Quem vê "só as suas" (vendedor) recebe do servidor só
 * as próprias, inclusive no resumo e nos totais; a tela avisa e esconde o seletor de vendedor.
 * "Pagar comissões" exige `commissions.approve` e cria o título a pagar no Financeiro.
 */
export function CommissionsPage() {
  usePageTitle("Comissões");
  const companyId = usePricingCompanyId();
  const queryClient = useQueryClient();
  const { can, access } = useAccess();
  const ownOnly = seesOnlyOwnCommissions(access);
  const canPay = can("commissions", "approve");
  const canOpenRules = can("settings", "view");

  const ids = { from: useId(), to: useId(), seller: useId(), status: useId() };
  // FUSO-TELAS: o período padrão (1º do mês até hoje) é o do dia da EMPRESA e vira com ele; a data que a pessoa escolhe fica.
  const day = useBusinessDay();
  const [chosenPeriod, setChosenPeriod] = useState<{ from?: string; to?: string }>({});
  const defaults = defaultPeriod(day.today);
  const period = { from: chosenPeriod.from ?? defaults.from, to: chosenPeriod.to ?? defaults.to };
  const [salespersonId, setSalespersonId] = useState("");
  const [status, setStatus] = useState<CommissionEntryStatus | "">("");
  const [page, setPage] = useState(1);
  const [paying, setPaying] = useState<CommissionSummaryRow | null>(null);

  const periodError = period.from && period.to && period.to < period.from ? "O fim do período vem antes do início." : null;
  const missingDate = !period.from || !period.to;
  const validPeriod = !periodError && !missingDate;

  // Filtro novo volta para a primeira página.
  useEffect(() => setPage(1), [period.from, period.to, salespersonId, status]);

  const summary = useQuery({
    queryKey: commissionKeys.summary(companyId, period),
    queryFn: () => getCommissionSummary(period),
    enabled: validPeriod,
  });
  const listParams = { from: period.from, to: period.to, salespersonId: ownOnly ? "" : salespersonId, status, page, pageSize: PAGE_SIZE };
  const list = useQuery({
    queryKey: commissionKeys.list(companyId, listParams),
    queryFn: () => listCommissions(listParams),
    enabled: validPeriod,
    placeholderData: keepWithinCompany(companyId),
  });
  const rules = useQuery({ queryKey: pricingKeys.commissionRules(companyId), queryFn: listCommissionRules, retry: false, staleTime: 60_000 });
  const ruleList = useMemo(() => rules.data ?? [], [rules.data]);

  const names = useMemo(() => new Map((summary.data?.items ?? []).map((row) => [row.salespersonId, row.salespersonName])), [summary.data]);
  const salespersonName = (id: string) => names.get(id) ?? "Vendedor";
  // Vendedor escolhido que não tem comissão no período novo sai do filtro (a opção sumiu da lista).
  useEffect(() => {
    if (summary.data && salespersonId && !names.has(salespersonId)) setSalespersonId("");
  }, [summary.data, salespersonId, names]);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: commissionKeys.all(companyId) });

  const listKind = useScreenState(list, { isEmpty: (data) => (data as { items: CommissionEntry[] }).items.length === 0 });
  const summaryRows = summary.data?.items ?? [];
  const filtered = Boolean(salespersonId || status);

  const downloadCsv = () => {
    const rows = (list.data?.items ?? []).map((entry) => ({
      Venda: entry.saleNumber,
      "Data da venda": formatDateBR(entry.saleIssueDate),
      Vendedor: salespersonName(entry.salespersonId),
      Regra: commissionRuleLabel(entry, ruleList),
      Base: entry.baseMode === "recebimento" ? "Recebimento" : "Faturamento",
      "Base de cálculo (R$)": centsToCsv(entry.baseCents),
      "Comissão (R$)": centsToCsv(entry.amountCents),
      "Liberada (R$)": centsToCsv(entry.releasedCents),
      "Paga (R$)": centsToCsv(entry.paidCents),
      Situação: ENTRY_STATUS_LABELS[entry.status],
    }));
    if (rows.length > 0) exportCsv(`comissoes-${period.from}-a-${period.to}`, rows);
  };

  let listContent: ReactNode;
  if (!validPeriod) {
    listContent = <p className="text-sm text-muted-foreground">Escolha um período válido para ver as comissões.</p>;
  } else if (listKind === "empty") {
    listContent = filtered ? (
      <ScreenState kind="empty" headingLevel="h2" title="Nenhuma comissão com estes filtros"
        description="Troque o vendedor ou a situação, ou limpe os filtros."
        action={{ label: "Limpar filtros", onClick: () => { setSalespersonId(""); setStatus(""); } }} />
    ) : (
      // F2-J1: a ação mora dentro do estado vazio (mesma região anunciada); sem acesso às
      // configurações não há link morto.
      <ScreenState kind="empty" headingLevel="h2" title="Nenhuma comissão no período"
        description="A comissão nasce sozinha quando uma venda com vendedor é confirmada, pelas regras de comissão."
        action={canOpenRules ? { label: "Ver regras de comissão", to: RULES_PATH } : undefined} />
    );
  } else if (listKind === "loading" || listKind === "ready" || (listKind === "stale" && list.data)) {
    const total = list.data?.total ?? 0;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    listContent = (
      <div className="space-y-3">
        {listKind === "stale" ? <ScreenState kind="stale" action={{ label: "Atualizar", onClick: () => void list.refetch() }} /> : null}
        <CommissionsTable
          rows={list.data?.items ?? []}
          state={listKind === "loading" ? "loading" : "ready"}
          rules={ruleList}
          salespersonName={salespersonName}
          showSalesperson={!ownOnly}
        />
        {list.data && total > 0 ? (
          <nav aria-label="Páginas das comissões" className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
            <span>{total === 1 ? "1 comissão" : `${total} comissões`} · página {page} de {pages}</span>
            <span className="flex gap-2">
              <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>Anterior</Button>
              <Button type="button" variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage((current) => current + 1)}>Próxima</Button>
            </span>
          </nav>
        ) : null}
      </div>
    );
  } else {
    listContent = (
      <ScreenState kind={listKind} headingLevel="h2"
        action={listKind === "error" ? { label: "Tentar de novo", onClick: () => void list.refetch() } : undefined} />
    );
  }

  const totalsStatus = metricStatus(summary);
  const showTotals = !ownOnly && summaryRows.length !== 1;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Comissões"
        description="Comissão de cada venda, calculada pelas regras de comissão. O que já foi liberado pode ser pago: o título vai para o Financeiro."
        actions={(
          <Button type="button" variant="outline" disabled={!list.data || list.data.items.length === 0} onClick={downloadCsv}>
            <Download className="mr-1.5 size-4" aria-hidden="true" />
            Baixar CSV
          </Button>
        )}
      />

      {ownOnly ? (
        <p className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground">
          <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span>Você vê só as suas comissões.</span>
        </p>
      ) : null}

      <form aria-label="Filtros das comissões" className={`grid gap-3 ${ownOnly ? "sm:grid-cols-3" : "sm:grid-cols-2 lg:grid-cols-4"}`} onSubmit={(event) => event.preventDefault()}>
        <Field label="De" id={ids.from}>
          <Input id={ids.from} type="date" value={period.from} aria-invalid={missingDate && !period.from ? true : undefined}
            onChange={(event) => setChosenPeriod((current) => ({ ...current, from: event.target.value }))} />
        </Field>
        <div className="space-y-1">
          <Field label="Até" id={ids.to}>
            <Input id={ids.to} type="date" value={period.to}
              aria-invalid={periodError || (missingDate && !period.to) ? true : undefined}
              aria-describedby={describedBy(periodError && `${ids.to}-erro`)}
              onChange={(event) => setChosenPeriod((current) => ({ ...current, to: event.target.value }))} />
          </Field>
          <FieldError id={`${ids.to}-erro`} message={periodError ?? undefined} />
        </div>
        {!ownOnly ? (
          <Field label="Vendedor" id={ids.seller}>
            <NativeSelect id={ids.seller} value={salespersonId} onChange={(event) => setSalespersonId(event.target.value)}>
              <option value="">Todos os vendedores</option>
              {summaryRows.map((row) => <option key={row.salespersonId} value={row.salespersonId}>{row.salespersonName}</option>)}
            </NativeSelect>
          </Field>
        ) : null}
        <Field label="Situação" id={ids.status}>
          <NativeSelect id={ids.status} value={status} onChange={(event) => setStatus(event.target.value as CommissionEntryStatus | "")}>
            <option value="">Todas</option>
            {ENTRY_STATUSES.map((value) => <option key={value} value={value}>{ENTRY_STATUS_LABELS[value]}</option>)}
          </NativeSelect>
        </Field>
      </form>
      <BusinessDayNotice day={day} />

      {validPeriod ? (
        <section aria-labelledby="comissoes-resumo" className="space-y-3">
          <h2 id="comissoes-resumo" className="text-lg font-semibold text-foreground">
            Resumo de {formatDateBR(period.from)} a {formatDateBR(period.to)}
          </h2>
          {summary.isError && !summary.data ? (
            // F2-J1: nome próprio; a lista abaixo tem o seu "Tentar de novo" (dois iguais confundem).
            <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar o resumo"
              action={{ label: "Recarregar o resumo", onClick: () => void summary.refetch() }} />
          ) : (
            <>
              {showTotals && summary.data ? (
                <div className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/30 p-4 md:grid-cols-4">
                  <Metric label="Prevista (todos)" cents={summary.data?.totals.expectedCents} status={totalsStatus} onRetry={() => void summary.refetch()} />
                  <Metric label="Liberada (todos)" cents={summary.data?.totals.releasedCents} status={totalsStatus} onRetry={() => void summary.refetch()} />
                  <Metric label="Paga (todos)" cents={summary.data?.totals.paidCents} status={totalsStatus} onRetry={() => void summary.refetch()} />
                  <Metric label="A pagar (todos)" cents={summary.data ? Math.max(0, summary.data.totals.payableCents) : undefined} status={totalsStatus} onRetry={() => void summary.refetch()} />
                </div>
              ) : null}
              {summary.isPending ? (
                <p role="status" className="text-sm text-muted-foreground">Carregando o resumo…</p>
              ) : summaryRows.length > 0 ? (
                <div className="grid gap-3 lg:grid-cols-2">
                  {summaryRows.map((row) => <SalespersonCard key={row.salespersonId} row={row} canPay={canPay} onPay={setPaying} />)}
                </div>
              ) : null}
            </>
          )}
        </section>
      ) : null}

      <section aria-labelledby="comissoes-lista" className="space-y-3">
        <h2 id="comissoes-lista" className="text-lg font-semibold text-foreground">Comissões por venda</h2>
        <div aria-live="polite" className="sr-only">
          {listKind === "ready" && list.data ? `${list.data.total} ${list.data.total === 1 ? "comissão encontrada" : "comissões encontradas"}` : ""}
        </div>
        {listContent}
      </section>

      <PayoutDialog
        open={paying !== null}
        row={paying}
        period={period}
        onOpenChange={(open) => { if (!open) setPaying(null); }}
        onChanged={refresh}
      />
    </div>
  );
}

export default CommissionsPage;
