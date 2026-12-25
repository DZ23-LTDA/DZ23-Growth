import { Loader2 } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DraftFormGuard } from "@/features/drafts/DraftFormGuard";
import { useDraftForm } from "@/features/drafts/useDraftForm";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import type { ComparisonMode } from "./api";
import {
  COMPARISON_LABELS, builderErrorMessage, customViewFilters, createView, libraryViewFilters, listViews, readCustomViewPeriod, readLibraryViewFilters, serverCodeOf,
  updateView, useBuilderAccess, useDefinitions, useRefreshBuilder, type SavedView, type ViewTarget,
} from "./api-builder";
import { libraryTitle } from "./api-exports";
import { useReportLibrary } from "./hooks";
import { PeriodPicker, WHOLE_MONTH_PRESETS, isPeriodValid, type PeriodValue } from "./PeriodPicker";
import { ReportFilters, defaultFiltersFor, requiresWholeMonths } from "./ReportFilters";
import { ReportViewer, type SaveViewRequest } from "./ReportViewer";

const SELECT_CLASS = "flex h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const COMPARISONS: readonly ComparisonMode[] = ["nenhuma", "periodo_anterior", "ano_anterior"];

/** Aviso fixo de "editar volta a privado" (R-F6-19): aparece ANTES de salvar, não depois. */
export function SharedEditWarning({ children }: { children: ReactNode }) {
  return <p role="status" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">{children}</p>;
}

/**
 * Conflito de versão (409 `REPORT_CONCURRENT_UPDATE`): diz o que aconteceu, que o texto digitado continua na tela e as duas saídas. Nada se
 * perde sozinho: manter = salvar por cima da versão atual (a pessoa decide); descartar = abrir a versão do servidor.
 */
export function ConflictNotice({ what, busy, onKeep, onDiscard }: { what: "relatório" | "visão"; busy: boolean; onKeep: () => void; onDiscard: () => void }) {
  return (
    <div role="alert" className="space-y-2 rounded-md border border-danger/50 bg-danger/10 p-3 text-sm text-foreground">
      <p className="font-semibold">{what === "visão" ? "Outra pessoa mudou esta visão depois que você abriu." : "Outra pessoa mudou este relatório depois que você abriu."}</p>
      <p>O que você digitou continua aqui. Escolha o que fazer: manter o que digitei, que substitui a mudança da outra pessoa quando você salvar, ou descartar o que digitei e abrir a versão atual.</p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button type="button" variant="outline" className="h-11" disabled={busy} onClick={onKeep}>Manter o que digitei e atualizar a versão</Button>
        <Button type="button" variant="outline" className="h-11" disabled={busy} onClick={onDiscard}>Descartar o que digitei e abrir a versão atual</Button>
      </div>
    </div>
  );
}

export interface SaveViewPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Do botão "Salvar visão" do visualizador da biblioteca (F1): o que está na tela agora. */
  request?: SaveViewRequest | null;
  /** Visão de um relatório personalizado (construtor): o relatório e, se quiser, o período inicial. */
  definition?: { id: string; name: string } | null;
  /** Edição de uma visão que já existe. */
  view?: SavedView | null;
  onSaved?: (view: SavedView) => void;
}

interface ViewFormValues { name: string; period: PeriodValue; comparison: ComparisonMode; filters: Record<string, string> }

const DEFAULT_PERIOD: PeriodValue = { preset: "mes_atual", from: "", to: "" };

function targetOf(props: SaveViewPanelProps): ViewTarget | null {
  if (props.view) return props.view.target;
  if (props.request) return { kind: "biblioteca", reportKey: props.request.reportKey };
  if (props.definition) return { kind: "personalizado", definitionId: props.definition.id };
  return null;
}

function formFromView(view: SavedView): ViewFormValues {
  if (view.target.kind === "biblioteca") {
    const { period, reportFilters } = readLibraryViewFilters(view.filters);
    return { name: view.name, period, comparison: view.comparison, filters: { ...defaultFiltersFor(view.target.reportKey), ...reportFilters } };
  }
  return { name: view.name, period: readCustomViewPeriod(view.filters), comparison: view.comparison, filters: {} };
}

function initialValues(props: SaveViewPanelProps): ViewFormValues {
  if (props.view) return formFromView(props.view);
  if (props.request) {
    const { query } = props.request;
    return { name: "", period: { preset: query.preset, from: query.from, to: query.to }, comparison: query.comparison, filters: { ...query.filters } };
  }
  return { name: "", period: DEFAULT_PERIOD, comparison: "nenhuma", filters: {} };
}

/**
 * Salvar visão e editar visão (REQ-F6-013). A visão guarda só o período, os filtros e a comparação de um relatório da biblioteca ou de um
 * relatório personalizado; quem abrir vê com o PRÓPRIO acesso. Criar aceita chave de idempotência (a nova tentativa depois de uma falha
 * leva a mesma chave); editar leva a versão que a pessoa viu (409 → `ConflictNotice`, sem perder o que foi digitado). Visão compartilhada
 * volta a ser privada ao editar (R-F6-19): o aviso aparece antes e há uma confirmação antes de gravar.
 */
export function SaveViewPanel(props: SaveViewPanelProps) {
  const { open, onOpenChange, view, onSaved } = props;
  const target = targetOf(props);
  const editing = view !== undefined && view !== null;
  const nameId = useId();
  const comparisonId = useId();
  const keeper = useRef(createIdempotencyKeeper("visao")).current;
  const refresh = useRefreshBuilder();
  const library = useReportLibrary();
  const definitions = useDefinitions(open && target?.kind === "personalizado" && props.definition == null);

  const form = useDraftForm<ViewFormValues>({
    formKey: `relatorios:visao:${view?.id ?? (props.request ? `nova:${props.request.reportKey}` : `nova:${props.definition?.id ?? "-"}`)}`,
    initial: initialValues(props),
    active: open,
  });
  const { values, setValues } = form;
  const [version, setVersion] = useState(view?.version ?? 1);
  const [versionSource, setVersionSource] = useState(view?.id ?? "");
  if (versionSource !== (view?.id ?? "")) {
    setVersionSource(view?.id ?? "");
    setVersion(view?.version ?? 1);
  }
  const [errors, setErrors] = useState<{ name?: string; period?: string }>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);

  if (target === null) return null;

  const reportKey = target.kind === "biblioteca" ? target.reportKey : null;
  const targetTitle = target.kind === "biblioteca"
    ? libraryTitle(library.data, target.reportKey)
    : (props.definition?.name ?? definitions.data?.find((item) => item.id === target.definitionId)?.name ?? "Relatório personalizado");
  const wholeMonths = reportKey !== null && requiresWholeMonths(reportKey, values.filters);
  const shared = editing && view.visibility === "empresa";

  const setPeriod = (period: PeriodValue) => setValues((current) => ({ ...current, period }));
  const changeFilter = (name: string, value: string) => setValues((current) => {
    const filters = { ...current.filters, [name]: value };
    const mustBeMonths = reportKey !== null && requiresWholeMonths(reportKey, filters) && !WHOLE_MONTH_PRESETS.includes(current.period.preset);
    return { ...current, filters, period: mustBeMonths ? { preset: "mes_anterior", from: "", to: "" } : current.period };
  });

  const validate = (): boolean => {
    const next: { name?: string; period?: string } = {};
    if (values.name.trim() === "") next.name = "Informe o nome da visão.";
    if (!isPeriodValid(values.period)) {
      next.period = values.period.from === "" || values.period.to === "" ? "Escolha as duas datas do período." : "A data inicial vem depois da final.";
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const filtersOut = (): Record<string, unknown> => (target.kind === "biblioteca"
    ? libraryViewFilters({ preset: values.period.preset, from: values.period.from, to: values.period.to, comparison: values.comparison, page: 1, pageSize: 1, filters: values.filters })
    : customViewFilters(values.period));

  const persist = async () => {
    setSaving(true);
    setFailure(null);
    setConflict(false);
    try {
      const name = values.name.trim();
      const filters = filtersOut();
      let saved: SavedView;
      if (editing) {
        saved = await updateView(view.id, { expectedVersion: version, name, filters, comparison: values.comparison });
      } else {
        saved = (await createView({ name, target, filters, comparison: values.comparison, idempotencyKey: keeper.keyFor(JSON.stringify({ name, target, filters, comparison: values.comparison })) })).view;
        keeper.reset();
      }
      toast.success(editing ? "Visão atualizada." : "Visão salva.");
      form.clearOnSave();
      void refresh();
      onSaved?.(saved);
      onOpenChange(false);
    } catch (error) {
      if (serverCodeOf(error) === "REPORT_CONCURRENT_UPDATE") setConflict(true);
      else setFailure(builderErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const submit = () => {
    if (!validate()) return;
    if (shared) setConfirming(true);
    else void persist();
  };

  /** A versão que o servidor tem agora (a lista é a única leitura de visões: não há rota de uma só). */
  const latest = async (): Promise<SavedView | null> => {
    if (!editing) return null;
    try {
      const found = (await listViews()).items.find((item) => item.id === view.id) ?? null;
      if (!found) setFailure("Esta visão não existe mais ou deixou de aparecer para você. Feche este painel e abra a lista de novo.");
      return found;
    } catch (error) {
      setFailure(builderErrorMessage(error));
      return null;
    }
  };

  const keepMine = async () => {
    setSaving(true);
    const current = await latest();
    setSaving(false);
    if (!current) return;
    setVersion(current.version);
    setConflict(false);
  };

  const discardMine = async () => {
    setSaving(true);
    const current = await latest();
    setSaving(false);
    if (!current) return;
    setVersion(current.version);
    setValues(formFromView(current));
    setConflict(false);
  };

  return (
    <>
      <SidePanel
        open={open}
        onOpenChange={(next) => { if (next) onOpenChange(true); else form.requestClose(() => onOpenChange(false)); }}
        title={editing ? "Editar visão" : "Salvar visão"}
        initialFocusId={nameId}
        footer={(
          <>
            <Button type="button" variant="outline" className="h-11" onClick={() => form.requestClose(() => onOpenChange(false))}>Cancelar</Button>
            <Button type="button" className="h-11" disabled={saving} aria-busy={saving} onClick={submit}>
              {saving ? <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" /> : null}{editing ? "Salvar alterações" : "Salvar visão"}
            </Button>
          </>
        )}
      >
        <div className="space-y-4">
          <div className="space-y-1 text-sm">
            <p className="text-xs text-muted-foreground">Relatório</p>
            <p className="font-medium text-foreground">{targetTitle}</p>
            <p className="text-muted-foreground">A visão guarda só o período, os filtros e a comparação. Quem abrir vê o relatório com o próprio acesso.</p>
          </div>

          {shared ? <SharedEditWarning>Esta visão é compartilhada com a empresa. Ao salvar, ela volta a ser privada e precisa ser compartilhada de novo.</SharedEditWarning> : null}
          {conflict ? <ConflictNotice what="visão" busy={saving} onKeep={() => void keepMine()} onDiscard={() => void discardMine()} /> : null}
          {failure ? <p role="alert" className="rounded-md border border-danger/50 bg-danger/10 p-3 text-sm text-foreground">{failure}</p> : null}

          <Field label="Nome da visão" id={nameId}>
            <Input id={nameId} value={values.name} maxLength={120} aria-invalid={errors.name ? true : undefined} aria-describedby={errors.name ? `${nameId}-erro` : undefined}
              onChange={(event) => setValues((current) => ({ ...current, name: event.target.value }))} />
          </Field>
          {errors.name ? <p id={`${nameId}-erro`} className="-mt-2 text-xs text-danger">{errors.name}</p> : null}

          <PeriodPicker value={values.period} onChange={setPeriod} wholeMonths={wholeMonths} />
          {errors.period ? <p className="-mt-2 text-xs text-danger">{errors.period}</p> : null}

          <div className="space-y-1">
            <label htmlFor={comparisonId} className="text-xs text-muted-foreground">Comparar com</label>
            <select id={comparisonId} value={values.comparison} className={SELECT_CLASS} onChange={(event) => setValues((current) => ({ ...current, comparison: event.target.value as ComparisonMode }))}>
              {COMPARISONS.map((mode) => <option key={mode} value={mode}>{COMPARISON_LABELS[mode]}</option>)}
            </select>
          </div>

          {reportKey !== null ? <div className="grid grid-cols-1 gap-3"><ReportFilters reportKey={reportKey} values={values.filters} onChange={changeFilter} /></div> : null}
        </div>
      </SidePanel>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Salvar e voltar a privada?</AlertDialogTitle>
            <AlertDialogDescription>Esta visão deixa de aparecer para a empresa até alguém com permissão compartilhar de novo.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Voltar e revisar</AlertDialogCancel>
            <AlertDialogAction onClick={() => void persist()}>Salvar e deixar privada</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <DraftFormGuard form={form} />
    </>
  );
}

/**
 * O visualizador da biblioteca (F1) com o "Salvar visão" ligado. Só passa o `onSaveView` a quem pode salvar visão (relatórios: ver e papel
 * que grava): o perfil só-leitura não recebe a função, então o botão nunca abre um painel que terminaria em erro 403.
 */
export function ReportViewerWithViews({ reportKey, onBack }: { reportKey: string; onBack: () => void }) {
  const { canSaveViews } = useBuilderAccess();
  const [request, setRequest] = useState<SaveViewRequest | null>(null);
  return (
    <>
      <ReportViewer reportKey={reportKey} onBack={onBack} {...(canSaveViews ? { onSaveView: setRequest } : {})} />
      <SaveViewPanel open={request !== null} request={request} onOpenChange={(next) => { if (!next) setRequest(null); }} />
    </>
  );
}
