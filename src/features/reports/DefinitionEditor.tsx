import { useMutation } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DraftFormGuard, DraftRestoredNotice } from "@/features/drafts/DraftFormGuard";
import { useDraftForm } from "@/features/drafts/useDraftForm";
import { createIdempotencyKeeper } from "@/lib/idempotency";
import { cn } from "@/lib/utils";

import type { ColumnKind, ComparisonMode, ReportResult, ReportRow } from "./api";
import {
  BUILDER_LIMITS, COMPARISON_LABELS, builderErrorMessage, createDefinition, getDefinition, previewDefinition, serverCodeOf, updateDefinition, useRefreshBuilder,
  type DatasetFilterInfo, type DatasetSummary, type DefinitionFilter, type DefinitionPeriod, type DefinitionView, type ReportDefinitionBody,
} from "./api-builder";
import { ComparisonBadge } from "./ComparisonBadge";
import { DatasetPicker } from "./DatasetPicker";
import { formatBp, formatCell, formatCents, formatDateBR, formatInstant, formatInteger } from "./format";
import { MetricInfoButton, MetricInfoPanel } from "./MetricInfoPanel";
import { PeriodPicker, isPeriodValid, type PeriodValue } from "./PeriodPicker";
import { ReconciliationNotice } from "./ReconciliationNotice";
import { ConflictNotice, SharedEditWarning } from "./SaveViewPanel";

const SELECT_CLASS = "flex h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const NUMERIC_KINDS: readonly ColumnKind[] = ["centavos", "milesimos", "inteiro", "pontos_base", "dias"];
const COMPARISONS: readonly ComparisonMode[] = ["nenhuma", "periodo_anterior", "ano_anterior"];
const VALUE_LABELS: Readonly<Record<string, string>> = { vendas: "Vendas", pdv: "Caixa (PDV)" };
const valueLabel = (value: string) => VALUE_LABELS[value] ?? (value.charAt(0).toUpperCase() + value.slice(1)).replaceAll("_", " ");

/* ------------------------------------------------------------------------------------------------
 * O relatório que o servidor devolveu (prévia, execução, visão): só formatado, nada recalculado
 * ---------------------------------------------------------------------------------------------- */

/** Diferença do comparativo já escrita pelo tipo do total ("+R$ 220,00", "+3"); só o que tem leitura clara. */
function deltaTextOf(kind: ColumnKind, delta: number): string | undefined {
  const sign = delta > 0 ? "+" : "";
  if (kind === "centavos") return `${sign}${formatCents(delta)}`;
  if (kind === "inteiro") return `${sign}${formatInteger(delta)}`;
  if (kind === "pontos_base") return `${sign}${formatBp(delta)}`;
  return undefined;
}

/**
 * Totais, conferência, tabela paginada pelo servidor (cartões em 390 px), "Sobre esta métrica", parcial, limitações e "atualizado em". É a
 * mesma leitura do visualizador da biblioteca (F1); aqui não há catálogo de métricas na tela, então o rótulo e o tipo vêm das colunas.
 */
export function ReportResultView({ result, loading = false, onPage, notice }: { result: ReportResult; loading?: boolean; onPage?: ((page: number) => void) | undefined; notice?: ReactNode }) {
  const [infoKey, setInfoKey] = useState<string | null>(null);
  const columnByKey = new Map(result.columns.map((column) => [column.key, column] as const));
  const totals = Object.entries(result.totals);
  const columns: DataTableColumn<{ id: string; row: ReportRow }>[] = result.columns.map((column) => ({
    id: column.key,
    header: column.label,
    cell: ({ row }) => formatCell(row[column.key], column.kind),
    ...(NUMERIC_KINDS.includes(column.kind) ? { className: "text-right tabular-nums" } : {}),
  }));
  const rows = result.rows.map((row, index) => ({ id: `${result.page?.page ?? 1}-${index}`, row }));
  const paging = result.page;
  const pages = paging ? Math.max(1, Math.ceil(paging.total / paging.pageSize)) : 1;

  return (
    <div aria-busy={loading} className={cn("space-y-4 transition-opacity", loading && "opacity-70")}>
      {notice}
      {result.partial ? (
        <div role="status" className="rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm">
          <p className="font-medium text-foreground">Parte dos dados não aparece pelo seu acesso.</p>
          <p className="text-muted-foreground">O relatório soma só o que o seu perfil pode ver. Para ver tudo, peça acesso a quem administra a empresa.</p>
        </div>
      ) : null}

      {totals.length > 0 ? (
        <div data-testid="relatorio-totais" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {totals.map(([key, value]) => {
            const column = columnByKey.get(key);
            const kind: ColumnKind = column?.kind ?? "inteiro";
            const label = column?.label ?? key;
            const comparison = value === null ? undefined : result.totalsComparison?.[key];
            const metricKey = column?.metricKey ?? (result.metrics.includes(key) ? key : null);
            return (
              <div key={key} role="group" aria-label={label} className="min-w-0 space-y-1 rounded-lg border bg-muted/30 p-3">
                <div className="flex items-start justify-between gap-2">
                  <p aria-hidden="true" className="text-xs font-medium text-muted-foreground">{label}</p>
                  {metricKey ? <MetricInfoButton metricKey={metricKey} label={label} onOpen={setInfoKey} /> : null}
                </div>
                <p className="text-lg font-semibold tabular-nums text-foreground">{value === null ? (result.restricted.includes(key) ? "Restrito ao seu perfil" : "sem base") : formatCell(value, kind)}</p>
                {comparison ? <ComparisonBadge percentBp={comparison.percentBp} deltaText={deltaTextOf(kind, comparison.deltaCents)} /> : null}
              </div>
            );
          })}
        </div>
      ) : null}

      <ReconciliationNotice lines={result.reconciliation} />

      <DataTable
        label={result.title}
        columns={columns}
        rows={rows}
        getRowId={(entry) => entry.id}
        state="ready"
        emptyState={<ScreenState kind="empty" headingLevel="h2" title="Nenhuma linha neste período" description="Mude o período ou os filtros. O relatório só mostra o que existe nos dias escolhidos." />}
      />

      {paging ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-muted-foreground">{formatInteger(paging.total)} {paging.total === 1 ? "linha" : "linhas"}</p>
          {pages > 1 && onPage ? (
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" className="h-11" aria-label="Página anterior" disabled={paging.page <= 1} onClick={() => onPage(paging.page - 1)}><ChevronLeft aria-hidden="true" className="h-4 w-4" /></Button>
              <span className="text-sm tabular-nums">Página {paging.page} de {pages}</span>
              <Button type="button" variant="outline" className="h-11" aria-label="Próxima página" disabled={paging.page >= pages} onClick={() => onPage(paging.page + 1)}><ChevronRight aria-hidden="true" className="h-4 w-4" /></Button>
            </div>
          ) : null}
        </div>
      ) : null}

      <p data-testid="relatorio-meta" className="text-xs text-muted-foreground">
        Período {formatDateBR(result.period.from)} a {formatDateBR(result.period.to)}
        {result.comparison.period ? ` · comparado com ${formatDateBR(result.comparison.period.from)} a ${formatDateBR(result.comparison.period.to)}` : ""}
        {` · fuso ${result.timeZone} · Atualizado em ${formatInstant(result.generatedAt, result.timeZone)} · dados até ${formatInstant(result.dataAsOf, result.timeZone)}`}
      </p>

      {result.limitations.length > 0 ? (
        <details className="rounded-lg border p-3 text-sm">
          <summary className="cursor-pointer font-medium text-foreground">Limitações deste relatório</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-muted-foreground">
            {result.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}
          </ul>
        </details>
      ) : null}
      <MetricInfoPanel metricKey={infoKey} open={infoKey !== null} onOpenChange={(open) => { if (!open) setInfoKey(null); }} />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * O formulário
 * ---------------------------------------------------------------------------------------------- */

/** O que a pessoa preencheu num filtro (cada tipo usa o seu pedaço). */
interface FilterDraft { values: string[]; text: string; from: string; to: string }
const EMPTY_FILTER: FilterDraft = { values: [], text: "", from: "", to: "" };

interface EditorValues {
  name: string;
  description: string;
  dataset: string;
  dimensions: string[];
  measures: string[];
  filters: Record<string, FilterDraft>;
  period: PeriodValue;
  comparison: ComparisonMode;
}

/** Os filtros que esta tela sabe montar: lista fechada, texto, igual (texto) e intervalo de datas. Filtro por cadastro (uuid) fica de fora. */
function isEditableFilter(filter: DatasetFilterInfo): boolean {
  if (filter.kind === "em_lista") return filter.valueType === "lista_fechada" && (filter.allowedValues?.length ?? 0) > 0;
  if (filter.kind === "igual") return filter.valueType === "texto";
  if (filter.kind === "texto_contem") return true;
  return filter.valueType === "data";
}

const periodOf = (period: DefinitionPeriod): PeriodValue => ("preset" in period ? { preset: period.preset, from: "", to: "" } : { preset: "personalizado", from: period.from, to: period.to });
const definitionPeriodOf = (period: PeriodValue): DefinitionPeriod => (period.preset === "personalizado"
  ? { from: period.from, to: period.to }
  : { preset: period.preset });

function valuesFromDefinition(definition: DefinitionView | null, datasets: readonly DatasetSummary[]): EditorValues {
  if (!definition) return { name: "", description: "", dataset: "", dimensions: [], measures: [], filters: {}, period: { preset: "mes_atual", from: "", to: "" }, comparison: "nenhuma" };
  const body = definition.definition;
  const dataset = datasets.find((candidate) => candidate.key === body.dataset);
  const filters: Record<string, FilterDraft> = {};
  for (const filter of body.filters) {
    const info = dataset?.filters.find((candidate) => candidate.key === filter.key);
    if (!info || !isEditableFilter(info)) continue;
    filters[filter.key] = {
      values: filter.op === "em_lista" ? filter.values : [],
      text: filter.op === "texto_contem" ? filter.text : filter.op === "igual" ? filter.value : "",
      from: filter.op === "intervalo_data" ? filter.from : "",
      to: filter.op === "intervalo_data" ? filter.to : "",
    };
  }
  return {
    name: definition.name, description: definition.description ?? "", dataset: body.dataset,
    dimensions: body.dimensions.filter((key) => dataset?.dimensions.some((item) => item.key === key)),
    measures: body.measures.filter((key) => dataset?.measures.some((item) => item.key === key)),
    filters, period: periodOf(body.period), comparison: body.comparison,
  };
}

/** Filtros da definição que esta tela não edita: continuam valendo e voltam no corpo ao salvar (nada se perde em silêncio). */
function keptFilters(definition: DefinitionView | null, dataset: DatasetSummary | undefined, current: string): DefinitionFilter[] {
  if (!definition || !dataset || definition.definition.dataset !== current) return [];
  return definition.definition.filters.filter((filter) => {
    const info = dataset.filters.find((candidate) => candidate.key === filter.key);
    return !info || !isEditableFilter(info);
  });
}

function definitionFromValues(values: EditorValues, dataset: DatasetSummary, base: DefinitionView | null): ReportDefinitionBody {
  const filters: DefinitionFilter[] = dataset.filters.flatMap((info): DefinitionFilter[] => {
    const draft = values.filters[info.key];
    if (!draft || !isEditableFilter(info)) return [];
    if (info.kind === "em_lista") return draft.values.length > 0 ? [{ key: info.key, op: "em_lista", values: draft.values }] : [];
    if (info.kind === "texto_contem") return draft.text.trim() === "" ? [] : [{ key: info.key, op: "texto_contem", text: draft.text.trim() }];
    if (info.kind === "igual") return draft.text.trim() === "" ? [] : [{ key: info.key, op: "igual", value: draft.text.trim() }];
    return draft.from !== "" && draft.to !== "" ? [{ key: info.key, op: "intervalo_data", from: draft.from, to: draft.to }] : [];
  });
  const columns = [...values.dimensions, ...values.measures];
  const sort = base && base.definition.dataset === values.dataset ? base.definition.sort.filter((entry) => columns.includes(entry.key)) : [];
  return {
    dataset: values.dataset, dimensions: values.dimensions, measures: values.measures,
    filters: [...filters, ...keptFilters(base, dataset, values.dataset)], sort, period: definitionPeriodOf(values.period), comparison: values.comparison,
  };
}

function CheckList({ legend, hint, options, selected, max, onToggle }: {
  legend: string; hint?: string; options: ReadonlyArray<{ value: string; label: string }>; selected: readonly string[]; max?: number; onToggle: (value: string) => void;
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium text-foreground">{legend}</legend>
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
        {options.map((option) => {
          const checked = selected.includes(option.value);
          const blocked = !checked && max !== undefined && selected.length >= max;
          return (
            <label key={option.value} className={cn("flex min-h-11 items-center gap-3 rounded-md border px-3 text-sm", blocked ? "cursor-not-allowed opacity-60" : "cursor-pointer", checked && "border-primary bg-primary/5")}>
              <input type="checkbox" value={option.value} checked={checked} disabled={blocked} className="h-4 w-4 shrink-0" onChange={() => onToggle(option.value)} />
              <span className="min-w-0">{option.label}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function toggle(list: readonly string[], value: string): string[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

export interface DefinitionEditorProps {
  datasets: readonly DatasetSummary[];
  definition?: DefinitionView | null;
  onCancel: () => void;
  onSaved: (definition: DefinitionView) => void;
}

/**
 * Construtor de relatório personalizado (REQ-F6-010, 011): o conjunto, as dimensões, as medidas e os filtros vêm da lista do SERVIDOR (nada
 * desconhecido é oferecido); a prévia roda no servidor com o acesso de quem pede e a tela só formata o que volta. Salvar cria (privado,
 * versão 1, chave de idempotência) ou grava a versão nova (com a versão que a pessoa viu: 409 → `ConflictNotice`). Relatório compartilhado
 * volta a ser privado ao editar (R-F6-19): o aviso aparece assim que o editor abre e há uma confirmação antes de gravar.
 */
export function DefinitionEditor({ datasets, definition = null, onCancel, onSaved }: DefinitionEditorProps) {
  const headingId = useId();
  const nameId = useId();
  const descriptionId = useId();
  const comparisonId = useId();
  const keeper = useRef(createIdempotencyKeeper("relatorio")).current;
  const refresh = useRefreshBuilder();
  const [base, setBase] = useState<DefinitionView | null>(definition);
  const editing = base !== null;
  const initial = useMemo(() => valuesFromDefinition(base, datasets), [base, datasets]);
  const form = useDraftForm<EditorValues>({ formKey: base ? `relatorios:definicao:${base.id}` : "relatorios:definicao:nova", initial });
  const { values, setValues } = form;

  const [errors, setErrors] = useState<{ name?: string; dataset?: string; measures?: string; period?: string }>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const dataset = datasets.find((candidate) => candidate.key === values.dataset);
  const editableFilters = dataset?.filters.filter(isEditableFilter) ?? [];
  const hasCadastroFilters = (dataset?.filters.length ?? 0) > editableFilters.length;
  const shared = editing && base.visibility === "empresa";
  const periodOk = isPeriodValid(values.period);
  const canPreview = dataset !== undefined && values.measures.length > 0 && periodOk;
  const currentBody = () => (dataset ? definitionFromValues(values, dataset, base) : null);

  const previewer = useMutation({
    mutationFn: ({ body, page }: { body: ReportDefinitionBody; page: number }) => previewDefinition(body, page),
  });
  const runPreview = (page: number) => {
    const body = currentBody();
    if (!body) return;
    previewer.mutate({ body, page });
  };

  const patch = (change: Partial<EditorValues>) => setValues((current) => ({ ...current, ...change }));
  const changeDataset = (key: string) => {
    setErrors({});
    previewer.reset();
    patch({ dataset: key, dimensions: [], measures: [], filters: {} });
  };
  const changeFilter = (key: string, change: Partial<FilterDraft>) => setValues((current) => ({
    ...current, filters: { ...current.filters, [key]: { ...(current.filters[key] ?? EMPTY_FILTER), ...change } },
  }));

  const validate = (): boolean => {
    const next: typeof errors = {};
    if (values.name.trim() === "") next.name = "Informe o nome do relatório.";
    if (!dataset) next.dataset = "Escolha o conjunto de dados.";
    else if (values.measures.length === 0) next.measures = "Escolha pelo menos uma medida.";
    if (!periodOk) next.period = values.period.from === "" || values.period.to === "" ? "Escolha as duas datas do período." : "A data inicial vem depois da final.";
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const persist = async () => {
    const body = currentBody();
    if (!body) return;
    setBusy(true);
    setFailure(null);
    setConflict(false);
    setErrors({});
    try {
      const name = values.name.trim();
      const description = values.description.trim() === "" ? null : values.description.trim();
      let saved: DefinitionView;
      if (base) {
        saved = await updateDefinition(base.id, { expectedVersion: base.version, name, description, definition: body });
      } else {
        saved = (await createDefinition({ name, description, definition: body, idempotencyKey: keeper.keyFor(JSON.stringify({ name, description, body })) })).definition;
        keeper.reset();
      }
      toast.success(base ? "Relatório atualizado." : "Relatório salvo.");
      form.clearOnSave();
      void refresh();
      onSaved(saved);
    } catch (error) {
      const code = serverCodeOf(error);
      if (code === "REPORT_CONCURRENT_UPDATE") setConflict(true);
      else if (code === "REPORT_NAME_TAKEN") setErrors({ name: builderErrorMessage(error) });
      else setFailure(builderErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    if (!validate()) return;
    if (shared) setConfirming(true);
    else void persist();
  };

  /** A versão que o servidor tem agora (para "manter o que digitei" e "descartar"). */
  const latest = async (): Promise<DefinitionView | null> => {
    if (!base) return null;
    setBusy(true);
    try {
      return await getDefinition(base.id);
    } catch (error) {
      setFailure(builderErrorMessage(error));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const keepMine = async () => {
    const current = await latest();
    if (!current) return;
    setBase((previous) => (previous ? { ...previous, version: current.version, visibility: current.visibility } : current));
    setConflict(false);
  };

  const discardMine = async () => {
    const current = await latest();
    if (!current) return;
    setBase(current);
    setValues(valuesFromDefinition(current, datasets));
    setConflict(false);
    previewer.reset();
  };

  return (
    <section aria-labelledby={headingId} className="space-y-6">
      <div className="space-y-1">
        <h2 id={headingId} className="text-lg font-semibold text-foreground">{editing ? "Editar relatório personalizado" : "Novo relatório personalizado"}</h2>
        <p className="text-sm text-muted-foreground">Escolha o conjunto de dados, como agrupar e o que somar. O servidor calcula tudo com o seu acesso; esta tela só mostra.</p>
      </div>

      <DraftRestoredNotice form={form} />
      {shared ? <SharedEditWarning>Este relatório é compartilhado com a empresa. Ao salvar, ele volta a ser privado e precisa ser compartilhado de novo.</SharedEditWarning> : null}
      {conflict ? <ConflictNotice what="relatório" busy={busy} onKeep={() => void keepMine()} onDiscard={() => void discardMine()} /> : null}
      {failure ? <p role="alert" className="rounded-md border border-danger/50 bg-danger/10 p-3 text-sm text-foreground">{failure}</p> : null}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-1">
          <Field label="Nome do relatório" id={nameId}>
            <Input id={nameId} value={values.name} maxLength={120} aria-invalid={errors.name ? true : undefined} aria-describedby={errors.name ? `${nameId}-erro` : undefined}
              onChange={(event) => patch({ name: event.target.value })} />
          </Field>
          {errors.name ? <p id={`${nameId}-erro`} className="text-xs text-danger">{errors.name}</p> : null}
        </div>
        <Field label="Descrição (opcional)" id={descriptionId}>
          <Input id={descriptionId} value={values.description} maxLength={2000} onChange={(event) => patch({ description: event.target.value })} />
        </Field>
      </div>

      <div className="space-y-1">
        <DatasetPicker datasets={datasets} value={values.dataset} onChange={changeDataset} />
        {errors.dataset ? <p className="text-xs text-danger">{errors.dataset}</p> : null}
      </div>

      {dataset ? (
        <>
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <CheckList legend={`Agrupar por (até ${BUILDER_LIMITS.maxDimensions})`} hint="Cada grupo vira uma linha do relatório. Sem agrupar, o relatório mostra só os totais."
              options={dataset.dimensions.map((item) => ({ value: item.key, label: item.label }))} selected={values.dimensions} max={BUILDER_LIMITS.maxDimensions}
              onToggle={(key) => patch({ dimensions: toggle(values.dimensions, key) })} />
            <div className="space-y-1">
              <CheckList legend={`Medidas (de 1 a ${BUILDER_LIMITS.maxMeasures})`} hint="O que o servidor soma ou conta em cada grupo."
                options={dataset.measures.map((item) => ({ value: item.key, label: item.label }))} selected={values.measures} max={BUILDER_LIMITS.maxMeasures}
                onToggle={(key) => patch({ measures: toggle(values.measures, key) })} />
              {errors.measures ? <p className="text-xs text-danger">{errors.measures}</p> : null}
            </div>
          </div>

          {editableFilters.length > 0 || hasCadastroFilters ? (
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-foreground">Filtros</h3>
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {editableFilters.map((info) => <FilterControl key={info.key} info={info} draft={values.filters[info.key] ?? EMPTY_FILTER} onChange={(change) => changeFilter(info.key, change)} />)}
              </div>
              {hasCadastroFilters ? <p className="text-xs text-muted-foreground">Os filtros por cadastro (cliente, produto, vendedor) ainda não estão nesta tela. Os que já estiverem no relatório continuam valendo.</p> : null}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-4">
            <PeriodPicker value={values.period} onChange={(period) => patch({ period })} />
            {errors.period ? <p className="text-xs text-danger">{errors.period}</p> : null}
            <div className="max-w-sm space-y-1">
              <label htmlFor={comparisonId} className="text-xs text-muted-foreground">Comparar com</label>
              <select id={comparisonId} value={values.comparison} className={SELECT_CLASS} onChange={(event) => patch({ comparison: event.target.value as ComparisonMode })}>
                {COMPARISONS.map((mode) => <option key={mode} value={mode}>{COMPARISON_LABELS[mode]}</option>)}
              </select>
            </div>
          </div>

          {dataset.limitations.length > 0 ? (
            <details className="rounded-lg border p-3 text-sm">
              <summary className="cursor-pointer font-medium text-foreground">Limitações deste conjunto de dados</summary>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-muted-foreground">{dataset.limitations.map((item) => <li key={item}>{item}</li>)}</ul>
            </details>
          ) : null}
        </>
      ) : <p className="text-sm text-muted-foreground">Escolha um conjunto para ver as dimensões e as medidas dele.</p>}

      <div className="flex flex-col gap-2 sm:flex-row">
        <Button type="button" variant="outline" className="h-11" disabled={!canPreview || previewer.isPending} aria-busy={previewer.isPending} onClick={() => runPreview(1)}>
          {previewer.isPending ? <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" /> : null}Pré-visualizar
        </Button>
        <Button type="button" className="h-11" disabled={busy} aria-busy={busy} onClick={submit}>
          {busy ? <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" /> : null}{editing ? "Salvar alterações" : "Salvar relatório"}
        </Button>
        <Button type="button" variant="ghost" className="h-11" onClick={() => form.requestClose(onCancel)}>Cancelar</Button>
      </div>

      {previewer.isError ? <p role="alert" className="rounded-md border border-danger/50 bg-danger/10 p-3 text-sm text-foreground">{builderErrorMessage(previewer.error)}</p> : null}
      {previewer.data ? (
        <section aria-label="Prévia" className="space-y-2">
          <h3 className="text-sm font-semibold text-foreground">Prévia</h3>
          <p className="text-xs text-muted-foreground">Calculada agora pelo servidor, com o seu acesso. Nada foi salvo.</p>
          <ReportResultView result={previewer.data} loading={previewer.isPending} onPage={(page) => runPreview(page)} />
        </section>
      ) : null}

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Salvar e voltar a privado?</AlertDialogTitle>
            <AlertDialogDescription>Este relatório deixa de aparecer para a empresa até alguém com permissão compartilhar de novo. As visões salvas dele deixam de abrir para os outros até lá.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Voltar e revisar</AlertDialogCancel>
            <AlertDialogAction onClick={() => void persist()}>Salvar e deixar privado</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <DraftFormGuard form={form} />
    </section>
  );
}

function FilterControl({ info, draft, onChange }: { info: DatasetFilterInfo; draft: FilterDraft; onChange: (change: Partial<FilterDraft>) => void }) {
  const id = useId();
  if (info.kind === "em_lista") {
    return (
      <CheckList legend={info.label} options={(info.allowedValues ?? []).map((value) => ({ value, label: valueLabel(value) }))} selected={draft.values}
        onToggle={(value) => onChange({ values: toggle(draft.values, value) })} />
    );
  }
  if (info.kind === "intervalo_data") {
    return (
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-foreground">{info.label}</legend>
        <div className="grid grid-cols-2 gap-2">
          <div className="space-y-1"><label htmlFor={`${id}-de`} className="text-xs text-muted-foreground">De</label><Input id={`${id}-de`} type="date" className="h-11" value={draft.from} onChange={(event) => onChange({ from: event.target.value })} /></div>
          <div className="space-y-1"><label htmlFor={`${id}-ate`} className="text-xs text-muted-foreground">Até</label><Input id={`${id}-ate`} type="date" className="h-11" value={draft.to} onChange={(event) => onChange({ to: event.target.value })} /></div>
        </div>
      </fieldset>
    );
  }
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium text-foreground">{info.label}</label>
      <Input id={id} className="h-11" maxLength={info.kind === "texto_contem" ? 80 : 120} value={draft.text} onChange={(event) => onChange({ text: event.target.value })} />
    </div>
  );
}
