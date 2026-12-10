import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Download, FileSpreadsheet, Info, Loader2, Upload } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { createIdempotencyKeeper } from "@/lib/idempotency";
import { cn } from "@/lib/utils";

import {
  IMPORT_ROWS_PAGE_SIZE,
  IMPORT_TARGETS,
  checkImportFile,
  commitImport,
  downloadImportErrors,
  downloadImportTemplate,
  getImportBatch,
  importErrorMessage,
  listImportRows,
  previewFromBatch,
  saveBlob,
  updateImportMapping,
  uploadImport,
  type ColumnMapEntry,
  type DuplicateMode,
  type ImportBatch,
  type ImportCommitResult,
  type ImportPreview,
  type ImportRow,
  type ImportTarget,
  type ImportUndoResult,
  type SourceChoice,
} from "./api";
import { ColumnMapper } from "./ColumnMapper";
import { SOURCE_LABELS, TARGET_INFO, canOnTarget, fieldOptions, sourcesFor } from "./fields";
import { Counter, ImportResult } from "./ImportResult";
import { importKeys } from "./keys";
import { LegacyMigrationNotice } from "./LegacyMigrationNotice";
import { duplicatedFields } from "./mapping";

type Step = "escolher" | "enviar" | "conferir" | "importar" | "resultado";
const STEPS: ReadonlyArray<{ id: Step; label: string }> = [
  { id: "escolher", label: "O que importar" },
  { id: "enviar", label: "Enviar o arquivo" },
  { id: "conferir", label: "Conferir" },
  { id: "importar", label: "Importar" },
  { id: "resultado", label: "Resultado" },
];

const ACCEPT = ".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const number = new Intl.NumberFormat("pt-BR");

export interface ImportWizardProps {
  /** Destino já escolhido (vindo da lista de Clientes, Fornecedores ou Catálogo). */
  initialTarget?: ImportTarget;
  /** Lote para retomar (recarregar a página não perde a prévia nem o resultado). */
  initialBatchId?: string;
  /** Avisa o lote atual (ou `null` ao recomeçar), para a página guardar no endereço. */
  onBatchChange?: (batchId: string | null) => void;
}

function stepOfBatch(batch: ImportBatch): Step {
  if (batch.status === "previa") return "conferir";
  if (batch.status === "processando") return "importar";
  return "resultado";
}

function commitOfBatch(batch: ImportBatch): ImportCommitResult {
  return batch.commitResult ?? {
    status: batch.status,
    created: batch.createdCount,
    updated: batch.updatedCount,
    skipped: 0,
    failed: 0,
    duplicateMode: batch.duplicateMode ?? "pular",
  };
}

function sameMap(a: readonly ColumnMapEntry[], b: readonly ColumnMapEntry[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry.column === b[index]!.column && entry.field === b[index]!.field);
}

function rowProblem(row: ImportRow): string {
  if (row.errors.length === 0) return `Linha ${row.rowNumber}`;
  const parts = row.errors.map((error) => (error.column ? `coluna ${error.column}: ${error.message}` : error.message));
  return `Linha ${row.rowNumber} · ${parts.join("; ")}`;
}

/**
 * F2-G7 — assistente de importação e migração (E1/E2): Escolher o que importar → Enviar o arquivo
 * (com o modelo para baixar) → Conferir (origem detectada, colunas editáveis, contagens, linhas com
 * erro e "Baixar erros") → Importar (pular ou atualizar o que já existe) → Resultado com "Desfazer
 * esta importação". Nada entra no cadastro antes do "Importar agora": o envio só gera a prévia.
 * O servidor decide o acesso (`data_imports` + destino); a tela só esconde o que o perfil não pode.
 */
export function ImportWizard({ initialTarget, initialBatchId, onBatchChange }: ImportWizardProps) {
  const { can } = useAccess();
  const queryClient = useQueryClient();
  const ids = { source: useId(), file: useId(), fileHelp: useId(), filter: useId(), live: useId() };

  const allowedTarget = (target: ImportTarget) => can("data_imports", "create") && canOnTarget(can, target, "create");
  const firstAllowed = IMPORT_TARGETS.find(allowedTarget) ?? "clientes";

  const [step, setStep] = useState<Step>(initialBatchId ? "conferir" : "escolher");
  const [target, setTarget] = useState<ImportTarget>(initialTarget && allowedTarget(initialTarget) ? initialTarget : firstAllowed);
  const [source, setSource] = useState<SourceChoice>("detectar");
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string>("");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [draft, setDraft] = useState<ColumnMapEntry[]>([]);
  const [rowsFilter, setRowsFilter] = useState<"invalida" | "duplicada">("invalida");
  const [rowsPage, setRowsPage] = useState(1);
  const [duplicateMode, setDuplicateMode] = useState<DuplicateMode>("pular");
  const [commitResult, setCommitResult] = useState<ImportCommitResult | null>(null);
  const [undoResult, setUndoResult] = useState<ImportUndoResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const keeper = useRef(createIdempotencyKeeper("importacao"));
  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstRender = useRef(true);

  // Retomar o lote do endereço (só o da abertura; os lotes novos já estão na memória da tela).
  const [restoreId, setRestoreId] = useState<string | undefined>(initialBatchId);
  const restore = useQuery({
    queryKey: importKeys.batch(restoreId ?? "-"),
    queryFn: () => getImportBatch(restoreId!),
    enabled: Boolean(restoreId),
    retry: false,
  });
  useEffect(() => {
    const batch = restore.data;
    if (!batch || !restoreId) return;
    setRestoreId(undefined);
    setTarget(batch.target);
    setFileName(batch.fileName);
    const restored = previewFromBatch(batch);
    setPreview(restored);
    setDraft(restored.columnMap);
    setRowsFilter(batch.counts.invalid === 0 && batch.counts.duplicates > 0 ? "duplicada" : "invalida");
    if (batch.duplicateMode) setDuplicateMode(batch.duplicateMode);
    const next = stepOfBatch(batch);
    if (next === "resultado") {
      setCommitResult(commitOfBatch(batch));
      setUndoResult(batch.undoResult);
    }
    setStep(next);
  }, [restore.data, restoreId]);

  // Foco no título da etapa nova (teclado e leitor de tela sabem onde estão).
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    headingRef.current?.focus();
  }, [step]);

  const sourceOptions = useMemo(() => sourcesFor(target), [target]);
  const effectiveSource = preview?.detectedSource ?? (source === "detectar" ? "planilha" : source);
  const options = useMemo(() => fieldOptions(target, effectiveSource), [target, effectiveSource]);
  const repeated = duplicatedFields(draft);
  const dirty = preview !== null && !sameMap(draft, preview.columnMap);
  const counts = preview?.counts;
  const problems = counts ? counts.invalid + counts.duplicates : 0;
  const info = TARGET_INFO[target];
  const canUpdate = !info.neverUpdates && canOnTarget(can, target, "edit");
  const canUndo = can("data_imports", "delete") && canOnTarget(can, target, "delete");

  const rows = useQuery({
    queryKey: importKeys.rows(preview?.batchId ?? "-", rowsFilter, rowsPage),
    queryFn: () => listImportRows(preview!.batchId, { status: rowsFilter, page: rowsPage, pageSize: IMPORT_ROWS_PAGE_SIZE }),
    enabled: step === "conferir" && preview !== null,
  });

  const applyPreview = (next: ImportPreview) => {
    setPreview(next);
    setDraft(next.columnMap);
    setRowsPage(1);
    setRowsFilter(next.counts.invalid === 0 && next.counts.duplicates > 0 ? "duplicada" : "invalida");
  };

  const upload = useMutation({
    mutationFn: (chosen: File) => uploadImport({ file: chosen, target, source }),
    onSuccess: (next, chosen) => {
      applyPreview(next);
      setFileName(chosen.name);
      setActionError(null);
      keeper.current.reset();
      setAnnouncement(`Planilha enviada: ${next.counts.total} linhas, ${next.counts.valid} prontas para importar.`);
      onBatchChange?.(next.batchId);
      setStep("conferir");
    },
    onError: (error) => setActionError(importErrorMessage(error)),
  });

  const saveMapping = useMutation({
    mutationFn: () => updateImportMapping(preview!.batchId, draft),
    onSuccess: (next) => {
      applyPreview(next);
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: importKeys.rowsOf(next.batchId) });
      setAnnouncement(`Colunas salvas: ${next.counts.valid} linhas prontas para importar, ${next.counts.invalid} com erro.`);
    },
    onError: (error) => setActionError(importErrorMessage(error)),
  });

  const commit = useMutation({
    mutationFn: (mode: DuplicateMode) => commitImport(preview!.batchId, {
      duplicateMode: mode,
      idempotencyKey: keeper.current.keyFor(`${preview!.batchId}:${mode}`),
    }),
    onSuccess: (result) => {
      keeper.current.reset();
      setCommitResult(result);
      setUndoResult(null);
      setActionError(null);
      setStep("resultado");
    },
    onError: (error) => setActionError(importErrorMessage(error)),
  });

  const download = useMutation({
    mutationFn: async (kind: "modelo" | "erros") => {
      if (kind === "modelo") saveBlob(await downloadImportTemplate(target), `modelo-dz23-${target}.csv`);
      else saveBlob(await downloadImportErrors(preview!.batchId), `erros-importacao-${target}.csv`);
    },
    onError: (error) => setActionError(importErrorMessage(error, "Não foi possível baixar o arquivo. Tente de novo.")),
  });

  const goTo = (next: Step) => {
    setActionError(null);
    setStep(next);
  };

  const restart = () => {
    setPreview(null);
    setDraft([]);
    setFile(null);
    setFileError(null);
    setFileName("");
    setCommitResult(null);
    setUndoResult(null);
    setDuplicateMode("pular");
    setActionError(null);
    setRestoreId(undefined);
    keeper.current.reset();
    onBatchChange?.(null);
    setStep("escolher");
  };

  const chooseTarget = (next: ImportTarget) => {
    setTarget(next);
    if (source !== "detectar" && source !== "dz23" && source !== "planilha" && !sourcesFor(next).includes(source)) setSource("detectar");
  };

  if (restoreId && restore.isPending) return <ScreenState kind="loading" headingLevel="h2" />;
  if (restoreId && restore.isError) {
    return (
      <ScreenState
        kind="error"
        headingLevel="h2"
        title="Não foi possível abrir esta importação"
        description={importErrorMessage(restore.error, "Ela pode ser de outra empresa ou ter sido removida. Comece outra importação.")}
        action={{ label: "Começar outra importação", onClick: restart }}
      />
    );
  }

  const stepIndex = STEPS.findIndex((item) => item.id === step);
  const current = STEPS[stepIndex]!;
  const errorBanner = actionError ? (
    <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-foreground">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
      <span>{actionError}</span>
    </div>
  ) : null;

  return (
    <div className="space-y-5">
      <LegacyMigrationNotice />
      <ol aria-label="Etapas da importação" className="flex flex-wrap items-center gap-x-1 gap-y-2 text-sm">
        {STEPS.map((item, index) => {
          const isCurrent = item.id === step;
          const done = index < stepIndex;
          return (
            <li key={item.id} aria-current={isCurrent ? "step" : undefined} className="flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={cn(
                  "inline-flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold tabular-nums",
                  isCurrent ? "border-primary bg-primary text-primary-foreground" : done ? "border-primary text-primary" : "border-border text-muted-foreground",
                )}
              >
                {done ? <CheckCircle2 className="size-3.5" aria-hidden="true" /> : index + 1}
              </span>
              <span className={cn(isCurrent ? "font-medium text-foreground" : "sr-only text-muted-foreground sm:not-sr-only")}>{item.label}</span>
              {done ? <span className="sr-only"> (feito)</span> : null}
              {index < STEPS.length - 1 ? <span aria-hidden="true" className="mx-1 hidden h-px w-4 bg-border sm:inline-block" /> : null}
            </li>
          );
        })}
      </ol>

      <div id={ids.live} aria-live="polite" className="sr-only">{announcement}</div>

      <section aria-labelledby={`${ids.live}-h`} className="space-y-4">
        <h2 id={`${ids.live}-h`} ref={headingRef} tabIndex={-1} className="text-lg font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <span className="sr-only">Etapa {stepIndex + 1} de {STEPS.length}: </span>
          {current.label}
        </h2>

        {step === "escolher" ? (
          <>
            <fieldset className="space-y-2">
              <legend className="mb-2 text-sm font-medium text-foreground">O que você vai importar?</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {IMPORT_TARGETS.map((option) => {
                  const allowed = allowedTarget(option);
                  const optionId = `${ids.source}-${option}`;
                  const descriptionId = `${optionId}-d`;
                  return (
                    <div
                      key={option}
                      className={cn(
                        "flex items-start gap-3 rounded-md border p-3",
                        target === option ? "border-primary bg-primary/5" : "border-border",
                        !allowed && "opacity-70",
                      )}
                    >
                      <input
                        id={optionId}
                        type="radio"
                        name={`${ids.source}-destino`}
                        value={option}
                        checked={target === option}
                        disabled={!allowed}
                        aria-describedby={descriptionId}
                        onChange={() => chooseTarget(option)}
                        className="mt-1 size-4 shrink-0 cursor-pointer accent-primary disabled:cursor-not-allowed"
                      />
                      <div className="min-w-0">
                        <label htmlFor={optionId} className={cn("inline-block min-h-[24px] font-medium text-foreground", allowed ? "cursor-pointer" : "cursor-not-allowed")}>
                          {TARGET_INFO[option].label}
                        </label>
                        <p id={descriptionId} className="text-xs text-muted-foreground">
                          {allowed ? TARGET_INFO[option].description : `Seu perfil não pode cadastrar ${TARGET_INFO[option].plural}.`}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </fieldset>

            <Field label="De onde vem a planilha?" id={ids.source}>
              <NativeSelect value={source} onChange={(event) => setSource(event.target.value as SourceChoice)} aria-describedby={`${ids.source}-ajuda`}>
                <option value="detectar">Descobrir sozinho pelo cabeçalho</option>
                <option value="dz23">{SOURCE_LABELS.dz23}</option>
                {sourceOptions.map((option) => <option key={option} value={option}>{SOURCE_LABELS[option]}</option>)}
                <option value="planilha">{SOURCE_LABELS.planilha}</option>
              </NativeSelect>
            </Field>
            <p id={`${ids.source}-ajuda`} className="-mt-2 text-xs text-muted-foreground">
              Vindo de outro sistema? Exporte os cadastros em planilha
              {target === "servicos" ? " e use o modelo do DZ23 ou ligue as colunas na conferência" : sourceOptions.length > 0 ? ` (${sourceOptions.map((option) => SOURCE_LABELS[option]).join(", ")})` : ""}.
              O DZ23 reconhece o formato pelo cabeçalho e você confere tudo antes de gravar.
            </p>

            <div className="flex flex-col gap-2 sm:flex-row">
              <Button type="button" disabled={!allowedTarget(target)} onClick={() => goTo("enviar")}>Continuar</Button>
            </div>
          </>
        ) : null}

        {step === "enviar" ? (
          <>
            <p className="text-sm text-muted-foreground">
              Importando <strong className="text-foreground">{info.plural}</strong>
              {" · "}origem: <strong className="text-foreground">{source === "detectar" ? "descobrir sozinho" : SOURCE_LABELS[source]}</strong>.
              Nada é gravado agora: você confere antes.
            </p>
            <div className="flex flex-col gap-3 rounded-md border border-border p-3 sm:flex-row sm:items-center sm:justify-between">
              <p className="flex items-start gap-2 text-sm text-foreground">
                <FileSpreadsheet className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span>Sem planilha pronta? Baixe o modelo do DZ23, preencha no Excel ou no Google Planilhas e envie.</span>
              </p>
              <Button type="button" variant="outline" disabled={download.isPending} onClick={() => download.mutate("modelo")}>
                <Download className="mr-2 size-4" aria-hidden="true" />
                Baixar modelo de {info.plural}
              </Button>
            </div>

            <div className="space-y-1.5">
              <label htmlFor={ids.file} className="text-sm font-medium text-foreground">Arquivo da planilha (.xlsx ou .csv, até 10 MB)</label>
              <input
                id={ids.file}
                type="file"
                accept={ACCEPT}
                aria-describedby={ids.fileHelp}
                aria-invalid={fileError ? true : undefined}
                onChange={(event) => {
                  const chosen = event.target.files?.[0] ?? null;
                  setActionError(null);
                  setFile(chosen);
                  setFileError(chosen ? checkImportFile(chosen) : null);
                }}
                className="block w-full cursor-pointer rounded-md border border-input bg-background p-2 text-sm file:mr-3 file:cursor-pointer file:rounded file:border-0 file:bg-muted file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-foreground"
              />
              <p id={ids.fileHelp} className="text-xs text-muted-foreground">
                Até 20.000 linhas. No .xlsx vale só a primeira aba. Fórmulas não são calculadas: digite os valores.
              </p>
            </div>
            {fileError ? (
              <p role="alert" className="flex items-start gap-2 text-sm font-medium text-destructive">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                {fileError}
              </p>
            ) : null}
            {fileError ? null : errorBanner}

            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <Button type="button" variant="outline" onClick={() => goTo("escolher")}>Voltar</Button>
              <Button type="button" disabled={!file || Boolean(fileError) || upload.isPending} onClick={() => file && upload.mutate(file)}>
                {upload.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Upload className="mr-2 size-4" aria-hidden="true" />}
                {upload.isPending ? "Enviando…" : "Enviar e conferir"}
              </Button>
            </div>
          </>
        ) : null}

        {step === "conferir" && preview && counts ? (
          <>
            <div className="space-y-1 text-sm">
              {fileName ? <p className="break-words text-muted-foreground">Arquivo: <span className="text-foreground">{fileName}</span> · {info.label}</p> : null}
              {preview.detectedSource === "planilha" ? (
                <p className="flex items-start gap-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-foreground">
                  <Info className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
                  <span>Não reconhecemos o formato desta planilha. Diga abaixo qual coluna é cada campo e salve.</span>
                </p>
              ) : (
                <p className="flex items-start gap-2 text-foreground">
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
                  <span>Formato reconhecido: {SOURCE_LABELS[preview.detectedSource]}. As colunas já vieram ligadas; confira abaixo.</span>
                </p>
              )}
            </div>

            <div role="group" aria-label="Resumo da planilha">
              <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <Counter value={counts.total} label="linhas" />
                <Counter value={counts.valid} label="prontas para importar" tone="success" />
                <Counter value={counts.invalid} label="com erro" tone={counts.invalid > 0 ? "danger" : undefined} />
                <Counter value={counts.duplicates} label="já cadastradas" tone={counts.duplicates > 0 ? "warning" : undefined} />
              </ul>
            </div>

            <ColumnMapper
              columnMap={draft}
              options={options}
              disabled={saveMapping.isPending}
              onChange={(column, field) => setDraft((entries) => entries.map((entry) => (entry.column === column ? { ...entry, field } : entry)))}
            />
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Button type="button" variant={dirty ? "default" : "outline"} disabled={!dirty || repeated.size > 0 || saveMapping.isPending} onClick={() => saveMapping.mutate()}>
                {saveMapping.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                Salvar colunas
              </Button>
              {dirty ? (
                <>
                  <Button type="button" variant="ghost" onClick={() => setDraft(preview.columnMap)}>Desfazer mudanças</Button>
                  <p className="text-xs text-muted-foreground">Salve as colunas para conferir as linhas de novo.</p>
                </>
              ) : null}
            </div>

            <section aria-labelledby={`${ids.filter}-h`} className="space-y-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
                <h3 id={`${ids.filter}-h`} className="text-base font-semibold text-foreground">Linhas com problema</h3>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <Field label="Mostrar" id={ids.filter} className="sm:w-56">
                    <NativeSelect
                      value={rowsFilter}
                      onChange={(event) => {
                        setRowsFilter(event.target.value as "invalida" | "duplicada");
                        setRowsPage(1);
                      }}
                    >
                      <option value="invalida">Com erro ({number.format(counts.invalid)})</option>
                      <option value="duplicada">Já cadastradas ({number.format(counts.duplicates)})</option>
                    </NativeSelect>
                  </Field>
                  <Button type="button" variant="outline" disabled={problems === 0 || download.isPending} onClick={() => download.mutate("erros")}>
                    <Download className="mr-2 size-4" aria-hidden="true" />
                    Baixar erros (CSV)
                  </Button>
                </div>
              </div>
              {rows.isPending ? (
                <p className="text-sm text-muted-foreground">Carregando linhas…</p>
              ) : rows.isError ? (
                <p className="text-sm text-destructive">
                  Não foi possível carregar as linhas.{" "}
                  <Button type="button" variant="link" className="h-auto p-0" onClick={() => void rows.refetch()}>Tentar de novo</Button>
                </p>
              ) : rows.data.items.length === 0 ? (
                <p className="text-sm text-muted-foreground">{rowsFilter === "invalida" ? "Nenhuma linha com erro." : "Nenhuma linha já cadastrada."}</p>
              ) : (
                <>
                  <ul aria-label="Linhas com problema" className="divide-y divide-border rounded-md border border-border text-sm">
                    {rows.data.items.map((row) => (
                      <li key={row.rowNumber} className="break-words p-2.5 text-foreground">{rowProblem(row)}</li>
                    ))}
                  </ul>
                  {rows.data.total > IMPORT_ROWS_PAGE_SIZE ? (
                    <nav aria-label="Páginas das linhas" className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
                      <span>Página {rowsPage} de {Math.ceil(rows.data.total / IMPORT_ROWS_PAGE_SIZE)}</span>
                      <span className="flex gap-2">
                        <Button type="button" size="sm" variant="outline" disabled={rowsPage <= 1} onClick={() => setRowsPage((page) => page - 1)}>Anterior</Button>
                        <Button type="button" size="sm" variant="outline" disabled={rowsPage * IMPORT_ROWS_PAGE_SIZE >= rows.data.total} onClick={() => setRowsPage((page) => page + 1)}>Próxima</Button>
                      </span>
                    </nav>
                  ) : null}
                </>
              )}
              {counts.invalid > 0 ? (
                <p className="text-xs text-muted-foreground">
                  Linhas com erro não entram. Corrija na planilha (o CSV de erros traz os valores originais) e envie de novo, ou importe só as que estão prontas.
                </p>
              ) : null}
            </section>

            {errorBanner}

            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <Button type="button" variant="outline" onClick={() => goTo("enviar")}>Enviar outro arquivo</Button>
              <Button type="button" disabled={dirty || repeated.size > 0 || (counts.valid === 0 && counts.duplicates === 0)} onClick={() => goTo("importar")}>
                Continuar
              </Button>
            </div>
          </>
        ) : null}

        {step === "importar" && preview && counts ? (
          <>
            <p className="text-sm text-foreground">
              <strong>{number.format(counts.valid)}</strong> {counts.valid === 1 ? "linha pronta" : "linhas prontas"} para entrar em {info.label}.
              {counts.invalid > 0 ? ` ${number.format(counts.invalid)} com erro ficam de fora.` : ""}
            </p>
            <fieldset className="space-y-2">
              <legend className="mb-1 text-sm font-medium text-foreground">
                Cadastros que já existem no DZ23 ({number.format(counts.duplicates)})
              </legend>
              {([
                ["pular", "Pular: não mexer no que já existe", "Mantém o cadastro atual; a linha da planilha é ignorada.", true],
                ["atualizar", "Atualizar com os dados da planilha", canUpdate ? "Troca os dados do cadastro pelos da planilha. Isto não se desfaz depois (o histórico mostra o antes)." : `Seu perfil não pode alterar ${info.plural}.`, canUpdate],
              ] as const).map(([value, label, help, enabled]) => {
                const optionId = `${ids.filter}-${value}`;
                return (
                  <div key={value} className={cn("flex items-start gap-3 rounded-md border p-3", duplicateMode === value ? "border-primary bg-primary/5" : "border-border", !enabled && "opacity-70")}>
                    <input
                      id={optionId}
                      type="radio"
                      name={`${ids.filter}-duplicados`}
                      value={value}
                      checked={duplicateMode === value}
                      disabled={!enabled}
                      aria-describedby={`${optionId}-d`}
                      onChange={() => setDuplicateMode(value)}
                      className="mt-1 size-4 shrink-0 cursor-pointer accent-primary disabled:cursor-not-allowed"
                    />
                    <div className="min-w-0">
                      <label htmlFor={optionId} className="inline-block min-h-[24px] cursor-pointer font-medium text-foreground">{label}</label>
                      <p id={`${optionId}-d`} className="text-xs text-muted-foreground">{help}</p>
                    </div>
                  </div>
                );
              })}
            </fieldset>

            {errorBanner}

            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <Button type="button" variant="outline" disabled={commit.isPending} onClick={() => goTo("conferir")}>Voltar</Button>
              <Button type="button" disabled={commit.isPending} onClick={() => commit.mutate(duplicateMode)}>
                {commit.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                {commit.isPending ? "Importando…" : "Importar agora"}
              </Button>
            </div>
          </>
        ) : null}

        {step === "resultado" && preview && commitResult ? (
          <ImportResult
            batchId={preview.batchId}
            target={target}
            result={commitResult}
            undo={undoResult}
            canUndo={canUndo}
            onUndone={(result) => {
              setUndoResult(result);
              setAnnouncement(`Importação desfeita: ${result.removed} removidos, ${result.kept} mantidos.`);
            }}
            onRestart={restart}
            onRetry={() => commit.mutate(commitResult.duplicateMode)}
            retrying={commit.isPending}
          />
        ) : null}
        {step === "resultado" ? errorBanner : null}
      </section>
    </div>
  );
}
