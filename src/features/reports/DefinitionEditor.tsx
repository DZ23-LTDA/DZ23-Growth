import { useMutation } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DraftFormGuard, DraftRestoredNotice } from "@/features/drafts/DraftFormGuard";
import { useDraftForm } from "@/features/drafts/useDraftForm";
import { createIdempotencyKeeper } from "@/lib/idempotency";
import { cn } from "@/lib/utils";

import { reportValueLabel } from "../../../backend/shared/src/report-value-labels";

import type { ComparisonMode } from "./api";
import {
  BUILDER_LIMITS, COMPARISON_LABELS, builderErrorMessage, createDefinition, getDefinition, previewDefinition, serverCodeOf, updateDefinition, useDefinitionSends, useRefreshBuilder,
  type DatasetFilterInfo, type DatasetSummary, type DefinitionFilter, type DefinitionPeriod, type DefinitionView, type ReportDefinitionBody,
} from "./api-builder";
import { CadastroFilterField, cadastroSourceOf } from "./CadastroFilter";
import { DatasetPicker } from "./DatasetPicker";
import { PeriodPicker, isPeriodValid, type PeriodValue } from "./PeriodPicker";
import { ReportResultBody } from "./ReportResultBody";
import { ConflictNotice, SharedEditWarning } from "./SaveViewPanel";

const SELECT_CLASS = "flex h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const SENDS_UNKNOWN = "Não foi possível conferir se este relatório tem envios agendados. Se tiver, parte dos destinatários pode deixar de receber.";
const COMPARISONS: readonly ComparisonMode[] = ["nenhuma", "periodo_anterior", "ano_anterior"];
const CHANNEL_LABELS: Readonly<Record<string, string>> = { vendas: "Vendas", pdv: "Caixa (PDV)" };
/** Nome do valor de uma lista (a tabela é do servidor, a mesma da coluna e do arquivo). Valor sem nome aparece sem o traço baixo. */
const valueLabel = (key: string, value: string) => (key === "canal" ? CHANNEL_LABELS[value] : reportValueLabel(key, value)) ?? (value.charAt(0).toUpperCase() + value.slice(1)).replaceAll("_", " ");

/* ------------------------------------------------------------------------------------------------
 * O formulário
 * ---------------------------------------------------------------------------------------------- */

/** O que a pessoa preencheu num filtro (cada tipo usa o seu pedaço). */
/** `labels` guarda o nome dos cadastros escolhidos (filtro por cadastro); rascunho antigo não tem. */
interface FilterDraft { values: string[]; text: string; from: string; to: string; labels?: Record<string, string> }
const EMPTY_FILTER: FilterDraft = { values: [], text: "", from: "", to: "" };

interface SortEntry { key: string; direction: "asc" | "desc" }
const MAX_SORTS = 3;

interface EditorValues {
  name: string;
  description: string;
  dataset: string;
  dimensions: string[];
  measures: string[];
  filters: Record<string, FilterDraft>;
  /** Ordenação do relatório (até 3, só colunas do resultado); rascunho antigo não tem. */
  sort?: SortEntry[];
  period: PeriodValue;
  comparison: ComparisonMode;
}

/** Os filtros que esta tela sabe montar: lista fechada, cadastro (uuid de cliente, fornecedor, produto, vendedor...), texto, igual (texto) e intervalo de datas. */
function isEditableFilter(filter: DatasetFilterInfo): boolean {
  if (filter.kind === "em_lista" && filter.valueType === "uuid") return cadastroSourceOf(filter.key) !== undefined;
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
  if (!definition) return { name: "", description: "", dataset: "", dimensions: [], measures: [], filters: {}, sort: [], period: { preset: "mes_atual", from: "", to: "" }, comparison: "nenhuma" };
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
  const dimensions = body.dimensions.filter((key) => dataset?.dimensions.some((item) => item.key === key));
  const measures = body.measures.filter((key) => dataset?.measures.some((item) => item.key === key));
  return {
    name: definition.name, description: definition.description ?? "", dataset: body.dataset,
    dimensions, measures, filters, sort: body.sort.filter((entry) => [...dimensions, ...measures].includes(entry.key)).slice(0, MAX_SORTS),
    period: periodOf(body.period), comparison: body.comparison,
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
  const sort = (values.sort ?? []).filter((entry) => columns.includes(entry.key)).slice(0, MAX_SORTS);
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
  const sends = useDefinitionSends(shared ? base.id : null);
  const sendsWarning = sends.isError ? SENDS_UNKNOWN : sends.data?.message ?? null;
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
    patch({ dataset: key, dimensions: [], measures: [], filters: {}, sort: [] });
  };
  /** Trocar dimensões ou medidas: a ordenação por uma coluna que saiu do resultado sai junto (o servidor a recusaria). */
  const changeColumns = (change: Partial<Pick<EditorValues, "dimensions" | "measures">>) => setValues((current) => {
    const next = { ...current, ...change };
    const columns = [...next.dimensions, ...next.measures];
    return { ...next, sort: (current.sort ?? []).filter((entry) => columns.includes(entry.key)) };
  });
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

  const submit = async () => {
    if (!validate()) return;
    if (!shared) return persist();
    // Os envios podem ter mudado desde que o editor abriu: a confirmação mostra a conta de agora.
    setBusy(true);
    await sends.refetch();
    setBusy(false);
    setConfirming(true);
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
      {shared ? <SharedEditWarning>Este relatório é compartilhado com a empresa. Ao salvar, ele volta a ser privado e precisa ser compartilhado de novo.{sendsWarning ? <span className="mt-1 block font-medium">{sendsWarning}</span> : null}</SharedEditWarning> : null}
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
              onToggle={(key) => changeColumns({ dimensions: toggle(values.dimensions, key) })} />
            <div className="space-y-1">
              <CheckList legend={`Medidas (de 1 a ${BUILDER_LIMITS.maxMeasures})`} hint="O que o servidor soma ou conta em cada grupo."
                options={dataset.measures.map((item) => ({ value: item.key, label: item.label }))} selected={values.measures} max={BUILDER_LIMITS.maxMeasures}
                onToggle={(key) => changeColumns({ measures: toggle(values.measures, key) })} />
              {errors.measures ? <p className="text-xs text-danger">{errors.measures}</p> : null}
            </div>
          </div>

          {editableFilters.length > 0 || hasCadastroFilters ? (
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-foreground">Filtros</h3>
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {editableFilters.map((info) => <FilterControl key={info.key} info={info} draft={values.filters[info.key] ?? EMPTY_FILTER} onChange={(change) => changeFilter(info.key, change)} />)}
              </div>
              {hasCadastroFilters ? <p className="text-xs text-muted-foreground">Alguns filtros por cadastro ainda não podem ser editados aqui. Os que já estiverem no relatório continuam valendo.</p> : null}
            </div>
          ) : null}

          <SortEditor
            columns={[...values.dimensions.map((key) => ({ key, label: dataset.dimensions.find((item) => item.key === key)?.label ?? key })), ...values.measures.map((key) => ({ key, label: dataset.measures.find((item) => item.key === key)?.label ?? key }))]}
            sort={values.sort ?? []} onChange={(sort) => patch({ sort })} />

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
        <Button type="button" className="h-11" disabled={busy} aria-busy={busy} onClick={() => void submit()}>
          {busy ? <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" /> : null}{editing ? "Salvar alterações" : "Salvar relatório"}
        </Button>
        <Button type="button" variant="ghost" className="h-11" onClick={() => form.requestClose(onCancel)}>Cancelar</Button>
      </div>

      {previewer.isError ? <p role="alert" className="rounded-md border border-danger/50 bg-danger/10 p-3 text-sm text-foreground">{builderErrorMessage(previewer.error)}</p> : null}
      {previewer.data ? (
        <section aria-label="Prévia" className="space-y-2">
          <h3 className="text-sm font-semibold text-foreground">Prévia</h3>
          <p className="text-xs text-muted-foreground">Calculada agora pelo servidor, com o seu acesso. Nada foi salvo.</p>
          <ReportResultBody result={previewer.data} loading={previewer.isPending} onPage={(page) => runPreview(page)} />
        </section>
      ) : null}

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Salvar e voltar a privado?</AlertDialogTitle>
            <AlertDialogDescription>Este relatório deixa de aparecer para a empresa até alguém com permissão compartilhar de novo. As visões salvas dele deixam de abrir para os outros até lá.{sendsWarning ? <span className="mt-2 block font-medium text-foreground">{sendsWarning}</span> : null}</AlertDialogDescription>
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

/** Ordenação (até 3 colunas do próprio relatório). A ordem final é completada pelo servidor, que sempre desempata pelo id. */
function SortEditor({ columns, sort, onChange }: { columns: ReadonlyArray<{ key: string; label: string }>; sort: readonly SortEntry[]; onChange: (sort: SortEntry[]) => void }) {
  const baseId = useId();
  const rows = sort.filter((entry) => columns.some((column) => column.key === entry.key));
  const free = columns.filter((column) => !rows.some((entry) => entry.key === column.key));
  const update = (index: number, change: Partial<SortEntry>) => onChange(rows.map((entry, position) => (position === index ? { ...entry, ...change } : entry)));
  if (columns.length === 0) return null;
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-semibold text-foreground">Ordenar por</legend>
      <p className="text-xs text-muted-foreground">Até {MAX_SORTS} colunas do relatório. Sem escolher, o servidor ordena pelo que for mais estável.</p>
      {rows.map((entry, index) => {
        const options = columns.filter((column) => column.key === entry.key || !rows.some((other) => other.key === column.key));
        return (
          <div key={entry.key} className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_12rem_auto] sm:items-end">
            <div className="space-y-1">
              <label htmlFor={`${baseId}-${index}-col`} className="text-xs text-muted-foreground">Ordenar por {index + 1}</label>
              <select id={`${baseId}-${index}-col`} className={SELECT_CLASS} value={entry.key} onChange={(event) => update(index, { key: event.target.value })}>
                {options.map((column) => <option key={column.key} value={column.key}>{column.label}</option>)}
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor={`${baseId}-${index}-dir`} className="text-xs text-muted-foreground">Direção da ordenação {index + 1}</label>
              <select id={`${baseId}-${index}-dir`} className={SELECT_CLASS} value={entry.direction} onChange={(event) => update(index, { direction: event.target.value === "desc" ? "desc" : "asc" })}>
                <option value="asc">Crescente</option>
                <option value="desc">Decrescente</option>
              </select>
            </div>
            <Button type="button" variant="outline" className="h-11" aria-label={`Remover ordenação ${index + 1}`} onClick={() => onChange(rows.filter((_, position) => position !== index))}>Remover</Button>
          </div>
        );
      })}
      <Button type="button" variant="outline" className="h-11" disabled={rows.length >= MAX_SORTS || free.length === 0} onClick={() => { const next = free[0]; if (next) onChange([...rows, { key: next.key, direction: "asc" }]); }}>Adicionar ordenação</Button>
    </fieldset>
  );
}

function FilterControl({ info, draft, onChange }: { info: DatasetFilterInfo; draft: FilterDraft; onChange: (change: Partial<FilterDraft>) => void }) {
  const id = useId();
  if (info.kind === "em_lista" && info.valueType === "uuid") {
    return <CadastroFilterField info={info} selected={draft.values} labels={draft.labels ?? {}} onChange={(next) => onChange({ values: next.values, labels: next.labels })} />;
  }
  if (info.kind === "em_lista") {
    return (
      <CheckList legend={info.label} options={(info.allowedValues ?? []).map((value) => ({ value, label: valueLabel(info.key, value) }))} selected={draft.values}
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
