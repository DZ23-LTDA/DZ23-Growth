import { Download, Pencil } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { MetricValue } from "@/components/ds/MetricValue";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useAccess } from "@/features/access/useAccess";
import { useCategories, useCostCenters } from "@/features/finance/hooks";
import { NativeSelect } from "@/features/reconciliation/fields";
import { cn } from "@/lib/utils";

import { reportsErrorInfo, type DreBasis, type DreLayout, type DreLine, type DreLineResult, type DreParams, type DreReport } from "./api";
import { csvFileName, downloadCsv, toCsv, type CsvCell } from "./csv";
import { DreLayoutEditor } from "./DreLayoutEditor";
import { formatBp, formatCents, monthLabel, monthOf, shiftMonth } from "./format";
import { useCompanyToday, useDre, useDreLayouts } from "./hooks";
import { financeLink } from "./links";
import { PartialNotice } from "./PartialNotice";
import { ReconcileBadge } from "./ReconcileBadge";
import { STICKY_CELL, STICKY_HEAD } from "./table-styles";

const MONTH_RE = /^\d{4}-\d{2}$/u;
const SOURCE = "Razão financeiro, por competência ou por caixa, conferido com os lançamentos";
const TABLE_NAME = "DRE gerencial por mês, em reais";

const BASIS: ReadonlyArray<{ value: DreBasis; label: string; explanation: string }> = [
  { value: "competencia", label: "Competência", explanation: "Conta cada valor no mês em que a venda ou a despesa aconteceu, mesmo sem ter sido paga." },
  { value: "caixa", label: "Caixa", explanation: "Conta cada valor no mês em que o dinheiro entrou ou saiu da conta." },
];

const RECEIVE_GROUPS = new Set(["receita_bruta", "receitas_financeiras", "outras_receitas"]);
const PAY_GROUPS = new Set(["deducoes", "custos", "despesas_operacionais", "despesas_financeiras", "outras_despesas", "impostos_sobre_lucro"]);

function monthsBetween(from: string, to: string): string[] {
  const months: string[] = [];
  for (let month = from, guard = 0; month <= to && guard < 24; month = shiftMonth(month, 1), guard += 1) months.push(month);
  return months;
}

/** Texto da linha sem o "= ", "(−) " e afins, para virar título de cartão. */
const cleanLabel = (label: string) => label.replace(/^[=+\-−/()\s]+/u, "");

interface CategoryInfo { id: string; kind: "receita" | "despesa" }

/**
 * "De onde veio": a conta a receber ou a pagar do mês, já filtrada. Só por competência (no caixa o Financeiro não filtra
 * pela data do pagamento). Linha de uma categoria só leva à categoria; linha de grupo leva a todas as contas do mês do lado
 * certo (a tela diz isso no nome do link). Linha mista, fórmula e título não têm link.
 */
function sourceLink(line: DreLine | undefined, month: string, categories: readonly CategoryInfo[]): { href: string; scope: string } | null {
  if (!line) return null;
  if (line.kind === "categorias" && line.categoryIds?.length === 1) {
    const category = categories.find((item) => item.id === line.categoryIds![0]);
    if (!category) return null;
    const aba = category.kind === "receita" ? "receber" : "pagar";
    return { href: financeLink({ aba, competencia: month, categoria: category.id }), scope: `contas ${aba === "receber" ? "a receber" : "a pagar"} desta categoria em ${monthLabel(month)}` };
  }
  if (line.kind === "grupos" && line.dreGroups && line.dreGroups.length > 0) {
    const side = line.dreGroups.every((group) => RECEIVE_GROUPS.has(group)) ? "receber" : line.dreGroups.every((group) => PAY_GROUPS.has(group)) ? "pagar" : null;
    if (!side) return null;
    return { href: financeLink({ aba: side, competencia: month }), scope: `todas as contas ${side === "receber" ? "a receber" : "a pagar"} de ${monthLabel(month)}` };
  }
  return null;
}

/** O que a DRE tirou da receita pelas notas de venda, e o que ficou sem descontar. */
function saleTaxesText({ saleTaxes }: DreReport): string[] {
  if (!saleTaxes) return [];
  if (!saleTaxes.included) return ["Com filtro por centro de custo, o ICMS, o PIS e a Cofins das notas de venda não são descontados: a nota não se divide por centro."];
  const { addedCents, notesCents, purchaseCreditCents, reformCreditCents = 0, postedCents, salesWithoutNote, salesWithoutNoteByUnit } = saleTaxes;
  const source = `${formatCents(notesCents)} de ICMS, PIS e Cofins das notas de venda${purchaseCreditCents === 0 ? "" : `, menos ${formatCents(purchaseCreditCents)} de crédito das compras`}`;
  return [
    ...(addedCents === 0 || postedCents !== 0 ? [] : [`As deduções incluem ${source}. Quando pagar a guia, lance em Impostos sobre vendas: ela entra no lugar desse valor e não é descontada de novo.`]),
    ...(postedCents === 0 ? [] : [`Confira as deduções: foram lançados ${formatCents(postedCents)} de imposto sobre vendas. Pelas notas, o período tem ${source}. O lançado vale como esse imposto, e a DRE acertou ${formatCents(addedCents)}. Se no lançado há outra dedução, como o ISS, o imposto das notas ficou menor do que é.`]),
    ...(reformCreditCents === 0 ? [] : [`CBS e IBS a recuperar das compras: ${formatCents(reformCreditCents)} saíram da despesa e abatem os impostos cobrados do cliente, fora do resultado.`]),
    ...(salesWithoutNote === 0 ? [] : [`${salesWithoutNote} ${salesWithoutNote === 1 ? "venda do período está" : "vendas do período estão"} sem nota autorizada: o imposto ${salesWithoutNote === 1 ? "dela" : "delas"} não foi descontado.`]),
    ...(salesWithoutNoteByUnit ? ["O aviso de venda sem nota autorizada conta só as vendas das unidades que o seu acesso alcança."] : []),
  ];
}

function exportCsv(report: DreReport, months: string[]) {
  const header: CsvCell[] = ["Linha", ...months.map(monthLabel), "Total", "% da receita"];
  const toRow = (line: DreLineResult): CsvCell[] => line.kind === "titulo"
    ? [line.label]
    : [line.label, ...months.map((month) => line.months[month] ?? 0), line.totalCents, formatBp(line.percentOfRevenueBp)];
  const rows: CsvCell[][] = [header, ...report.lines.map(toRow), toRow(report.unclassified)];
  downloadCsv(csvFileName("dre-gerencial", report.from, report.to), toCsv(rows));
}

/**
 * F3-I5 — aba "DRE gerencial": competência ou caixa (com uma linha de explicação de cada), meses lado a lado, % da receita,
 * linha "Não classificado" com caminho para classificar, selo de conferência com o razão e editor do modelo. É um relatório de
 * gestão, não a demonstração contábil.
 */
export function DreView() {
  const { can } = useAccess();
  const today = useCompanyToday();
  const layouts = useDreLayouts();
  const categories = useCategories();
  const costCenters = useCostCenters();
  const canEditLayout = can("finance_setup", "edit");

  const [basis, setBasis] = useState<DreBasis>("competencia");
  const [custom, setCustom] = useState<{ from?: string; to?: string }>({});
  const [layoutId, setLayoutId] = useState<string | null>(null);
  const [costCenterId, setCostCenterId] = useState("");
  const [editor, setEditor] = useState<{ open: boolean; key: number }>({ open: false, key: 0 });
  const [pending, setPending] = useState<DreLayout | null>(null);

  const todayMonth = today.data ? monthOf(today.data) : null;
  const from = custom.from ?? (todayMonth ? `${todayMonth.slice(0, 4)}-01` : "");
  const to = custom.to ?? todayMonth ?? "";
  const valid = MONTH_RE.test(from) && MONTH_RE.test(to);
  const params: DreParams | null = valid
    ? { from, to, basis, ...(layoutId ? { layoutId } : {}), ...(costCenterId ? { costCenterIds: [costCenterId] } : {}) }
    : null;

  const query = useDre(params);
  const kind = useScreenState(query, { isEmpty: () => false });
  const report = query.data;

  const all = useMemo(() => layouts.data ?? [], [layouts.data]);
  const chosen = (layoutId ? all.find((item) => item.id === layoutId) ?? (pending?.id === layoutId ? pending : undefined) : undefined) ?? all.find((item) => item.isDefault) ?? all[0];
  const reportLayout = report ? all.find((item) => item.id === report.layoutId) : undefined;
  const categoryInfo = useMemo<CategoryInfo[]>(() => (categories.data ?? []).map((item) => ({ id: item.id, kind: item.kind })), [categories.data]);
  const activeCenters = (costCenters.data ?? []).filter((item) => item.active);
  const basisInfo = BASIS.find((item) => item.value === basis)!;
  const info = query.isError ? reportsErrorInfo(query.error) : null;

  const openEditor = () => setEditor((current) => ({ open: true, key: current.key + 1 }));

  let content;
  if (today.isPending || (params !== null && kind === "loading")) {
    content = (
      <div role="status" aria-busy="true" aria-label="Carregando o DRE" className="space-y-3">
        <span className="sr-only">Carregando o DRE…</span>
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-72 w-full" />
      </div>
    );
  } else if (!valid) {
    content = <p className="text-sm text-muted-foreground">Escolha o mês inicial e o final para ver o DRE.</p>;
  } else if (kind === "forbidden") {
    content = <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil não vê o DRE. Ele soma a empresa inteira e pede acesso a relatórios e às contas a receber e a pagar. Peça acesso a quem administra a empresa." />;
  } else if ((kind === "error" || kind === "offline") && !report) {
    const serverMessage = info && info.serverCode ? info.message : undefined;
    content = <ScreenState kind={kind} headingLevel="h2" {...(serverMessage ? { description: serverMessage } : {})} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  } else if (report) {
    const months = monthsBetween(report.from, report.to);
    const revenue = report.lines.find((line) => line.key === "receita_bruta");
    const result = report.lines.find((line) => line.key === "lucro_liquido") ?? [...report.lines].reverse().find((line) => line.kind === "formula");
    const lineDefs = new Map((reportLayout?.lines ?? []).map((line) => [line.key, line]));
    const check = report.ledgerCheck;
    const unclassified = report.unclassified;
    const hasUnclassified = unclassified.totalCents !== 0 || Object.values(unclassified.months).some((value) => value !== 0);
    const cols = months.length + 3;
    const olderLayout = new Set(report.closedLayoutMonths ?? []);

    const renderValues = (line: DreLineResult, linkable: boolean) => (
      <>
        {months.map((month) => {
          const value = line.months[month] ?? 0;
          const link = linkable && basis === "competencia" && value !== 0 && !olderLayout.has(month) ? sourceLink(lineDefs.get(line.key), month, categoryInfo) : null;
          return (
            <td key={month} className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
              {link ? (
                <Link to={link.href} aria-label={`${line.label}, ${monthLabel(month)}: ${formatCents(value)}. Ver ${link.scope}`} className="underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  {formatCents(value)}
                </Link>
              ) : formatCents(value)}
            </td>
          );
        })}
        <td className="whitespace-nowrap px-3 py-2 text-right font-medium tabular-nums">{formatCents(line.totalCents)}</td>
        <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-muted-foreground">{formatBp(line.percentOfRevenueBp)}</td>
      </>
    );

    content = (
      <div className="space-y-4">
        {kind === "stale" ? <ScreenState kind="stale" action={{ label: "Atualizar", onClick: () => void query.refetch() }} /> : null}
        <div className="flex flex-col gap-2">
          <ReconcileBadge
            differenceCents={check.differenceCents}
            {...(check.differenceCents !== 0 ? { detail: `Razão ${formatCents(check.ledgerResultCents)} · Relatório ${formatCents(check.reportResultCents)}` } : {})}
          />
          {report.partial ? <PartialNotice /> : null}
          {saleTaxesText(report).map((text) => <p key={text} className="text-sm text-muted-foreground">{text}</p>)}
          {olderLayout.size > 0 ? (
            <p className="text-sm text-muted-foreground">{`Com o modelo de DRE de antes da última mudança, porque o mês já estava fechado: ${[...olderLayout].map(monthLabel).join(", ")}.`}</p>
          ) : null}
        </div>

        <section aria-label="Resumo do DRE" className="grid gap-3 sm:grid-cols-2">
          {([revenue, result].filter(Boolean) as DreLineResult[]).map((line) => (
            <div key={line.key} className="min-w-0 space-y-1 rounded-lg border border-border bg-card p-4">
              <p className="text-sm text-muted-foreground">{`${cleanLabel(line.label)} no período`}</p>
              <MetricValue status="ok" value={line.totalCents / 100} format="brl" source={SOURCE} />
            </div>
          ))}
        </section>

        <div data-scroll-x tabIndex={0} role="region" aria-label="Tabela do DRE gerencial: role para os lados para ver todos os meses" className="overflow-x-auto rounded-lg border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <table className="w-full min-w-[640px] border-collapse text-sm">
            <caption className="sr-only">{`${TABLE_NAME}, de ${monthLabel(report.from)} a ${monthLabel(report.to)}, ${basis === "caixa" ? "por caixa" : "por competência"}. Despesas aparecem com sinal de menos.`}</caption>
            <thead>
              <tr className="border-b border-border bg-muted text-muted-foreground">
                <th scope="col" className={cn(STICKY_HEAD, "px-3 py-2 font-medium")}>Linha</th>
                {months.map((month) => <th key={month} scope="col" className="px-3 py-2 text-right font-medium">{monthLabel(month)}</th>)}
                <th scope="col" className="px-3 py-2 text-right font-medium">Total</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">% da receita</th>
              </tr>
            </thead>
            <tbody>
              {report.lines.map((line) => line.kind === "titulo" ? (
                <tr key={line.key} className="border-b border-border bg-muted/40">
                  <th scope="row" colSpan={cols} className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">{line.label}</th>
                </tr>
              ) : (
                <tr key={line.key} className={cn("border-b border-border", line.kind === "formula" && "bg-muted font-semibold")}>
                  <th scope="row" className={cn(STICKY_CELL, "px-3 py-2", line.kind === "formula" && "bg-muted font-semibold")}>{line.label}</th>
                  {renderValues(line, true)}
                </tr>
              ))}
              <tr className="border-b border-border last:border-0">
                <th scope="row" className={cn(STICKY_CELL, "px-3 py-2")}>
                  <span>{unclassified.label}</span>
                  {hasUnclassified ? (
                    canEditLayout ? (
                      <Button type="button" variant="link" size="sm" className="ml-2 h-auto p-0" onClick={openEditor}>Classificar</Button>
                    ) : (
                      <span className="mt-1 block text-xs font-normal text-muted-foreground">Peça a quem administra a empresa para classificar.</span>
                    )
                  ) : null}
                </th>
                {renderValues(unclassified, false)}
              </tr>
            </tbody>
          </table>
        </div>
        {hasUnclassified ? (
          <p className="text-sm text-muted-foreground">Há valores em categorias que ainda não estão em nenhuma linha do modelo. Eles entram no resultado, mas ficam fora das linhas até você classificar.</p>
        ) : null}
      </div>
    );
  } else {
    content = null;
  }

  const exportMonths = report ? monthsBetween(report.from, report.to) : [];

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold text-foreground">DRE gerencial</h2>
        <p className="text-sm text-muted-foreground">Relatório de gestão para decidir no dia a dia. Não substitui a demonstração contábil feita pelo contador.</p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:flex sm:flex-wrap sm:items-end">
        <Field label="De" className="min-w-0">
          <Input type="month" value={from} onChange={(event) => setCustom((current) => ({ ...current, from: event.target.value }))} />
        </Field>
        <Field label="Até" className="min-w-0">
          <Input type="month" value={to} onChange={(event) => setCustom((current) => ({ ...current, to: event.target.value }))} />
        </Field>
        <div className="col-span-2 space-y-1.5 sm:col-auto">
          <p className="text-sm font-medium leading-none text-foreground">Base</p>
          <div role="group" aria-label="Base do DRE" className="inline-flex rounded-md border border-input p-0.5">
            {BASIS.map((item) => (
              <Button key={item.value} type="button" size="sm" variant={basis === item.value ? "default" : "ghost"} aria-pressed={basis === item.value} onClick={() => setBasis(item.value)}>
                {item.label}
              </Button>
            ))}
          </div>
        </div>
        {all.length > 0 ? (
          <Field label="Modelo de DRE" className="col-span-2 min-w-0 sm:col-auto sm:w-56">
            <NativeSelect value={chosen?.id ?? ""} onChange={(event) => setLayoutId(event.target.value === all.find((item) => item.isDefault)?.id ? null : event.target.value)}>
              {all.map((item) => <option key={item.id} value={item.id}>{item.isDefault ? `${item.name} (padrão)` : item.name}</option>)}
            </NativeSelect>
          </Field>
        ) : null}
        {activeCenters.length > 0 ? (
          <Field label="Centro de custo" className="col-span-2 min-w-0 sm:col-auto sm:w-48">
            <NativeSelect value={costCenterId} onChange={(event) => setCostCenterId(event.target.value)}>
              <option value="">Todos</option>
              {activeCenters.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </NativeSelect>
          </Field>
        ) : null}
        <div className="col-span-2 flex flex-wrap gap-2 sm:col-auto sm:ml-auto">
          {canEditLayout && chosen ? (
            <Button type="button" variant="outline" onClick={openEditor}>
              <Pencil aria-hidden="true" />
              Editar modelo
            </Button>
          ) : null}
          <Button type="button" variant="outline" disabled={!report} onClick={() => report && exportCsv(report, exportMonths)}>
            <Download aria-hidden="true" />
            Exportar CSV
          </Button>
        </div>
      </div>
      <p className="text-sm text-muted-foreground" aria-live="polite">{basisInfo.explanation}</p>

      {content}

      {chosen ? (
        <DreLayoutEditor
          key={`${chosen.id}-${editor.key}`}
          open={editor.open}
          onOpenChange={(open) => setEditor((current) => ({ ...current, open }))}
          layout={chosen}
          onSaved={(saved) => { setPending(saved); setLayoutId(saved.isDefault ? null : saved.id); }}
          onDeleted={() => setLayoutId(null)}
        />
      ) : null}
    </div>
  );
}
