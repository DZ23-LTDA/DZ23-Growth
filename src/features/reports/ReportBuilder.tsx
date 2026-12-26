import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CalendarClock, Plus, Save } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError } from "@/lib/http/ApiError";
import { cn } from "@/lib/utils";

import {
  NO_DATA_ACCESS_TEXT, NO_SOURCE_TEXT, archiveDefinition, builderErrorMessage, useBuilderAccess, useDatasets, useDefinitionRun, useDefinitions, useRefreshBuilder,
  type BuilderAccess, type DatasetSummary, type DefinitionView, type ReportVisibility,
} from "./api-builder";
import { schedulesKeys } from "./api-schedules";
import { DefinitionEditor } from "./DefinitionEditor";
import { ExportButton } from "./ExportButton";
import { useReportsCompanyId } from "./hooks";
import { ReportResultBody } from "./ReportResultBody";
import { SaveViewPanel } from "./SaveViewPanel";
import { ScheduleForm } from "./ScheduleForm";
import { ShareConfirmDialog } from "./ShareConfirmDialog";

type Mode = { kind: "list" } | { kind: "new" } | { kind: "edit"; id: string } | { kind: "run"; id: string };

/** "Privado" / "Da empresa", como texto (nunca só cor). */
export function VisibilityBadge({ visibility, feminine = false }: { visibility: ReportVisibility; feminine?: boolean }) {
  const shared = visibility === "empresa";
  return (
    <span className={cn("inline-flex rounded-full border px-2 py-0.5 text-xs font-medium", shared ? "border-success/40 text-success" : "border-border text-muted-foreground")}>
      {shared ? "Da empresa" : feminine ? "Privada" : "Privado"}
    </span>
  );
}

function ListSkeleton() {
  return <div role="status" aria-busy="true" aria-label="Carregando os relatórios" className="space-y-2"><span className="sr-only">Carregando…</span><Skeleton className="h-12 w-full" /><Skeleton className="h-12 w-full" /></div>;
}

function RunView({ id, access, onBack, onEdit, onShare, onSaveView }: {
  id: string; access: BuilderAccess; onBack: () => void; onEdit: (definition: DefinitionView) => void; onShare: (definition: DefinitionView) => void; onSaveView: (definition: DefinitionView) => void;
}) {
  const [page, setPage] = useState(1);
  const [scheduling, setScheduling] = useState<DefinitionView | null>(null);
  const companyId = useReportsCompanyId();
  const queryClient = useQueryClient();
  const run = useDefinitionRun(id, page);
  const back = <Button type="button" variant="ghost" size="sm" className="-ml-2 h-11" onClick={onBack}><ArrowLeft aria-hidden="true" className="mr-1 h-4 w-4" />Voltar aos meus relatórios</Button>;

  if (run.isError && !run.data) {
    const status = run.error instanceof ApiError ? run.error.httpStatus : undefined;
    const message = builderErrorMessage(run.error);
    return (
      <div className="space-y-3">
        {back}
        {status === 403 ? <ScreenState kind="forbidden" headingLevel="h2" title="Sem acesso a este relatório" description={message} />
          : status === 404 ? <ScreenState kind="empty" headingLevel="h2" title="Relatório indisponível" description="Ele foi arquivado, é privado de outra pessoa ou o módulo dele está desligado. Volte e escolha outro." />
            : status === 400 || status === 422 ? <p role="alert" className="rounded-lg border border-danger/50 bg-danger/10 p-3 text-sm text-foreground">{message}</p>
              : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar o relatório" description={message} action={{ label: "Tentar de novo", onClick: () => void run.refetch() }} />}
      </div>
    );
  }
  if (!run.data) return <div className="space-y-3">{back}<ScreenState kind="loading" title="Carregando o relatório…" /></div>;

  const { definition, report } = run.data;
  return (
    <section aria-label={definition.name} className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-2">
          {back}
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold text-foreground">{definition.name}</h2>
            <VisibilityBadge visibility={definition.visibility} />
          </div>
          {definition.description ? <p className="text-sm text-muted-foreground">{definition.description}</p> : null}
        </div>
        <div className="flex flex-col gap-2 sm:items-end">
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:justify-end">
            {access.canSaveViews ? <Button type="button" variant="outline" className="h-11" onClick={() => onSaveView(definition)}><Save aria-hidden="true" className="mr-2 h-4 w-4" />Salvar visão</Button> : null}
            {definition.capabilities.edit ? <Button type="button" variant="outline" className="h-11" onClick={() => onEdit(definition)}>Editar</Button> : null}
            {definition.capabilities.share && definition.visibility === "privada" ? <Button type="button" variant="outline" className="h-11" onClick={() => onShare(definition)}>Compartilhar com a empresa</Button> : null}
            {access.canCreate && definition.capabilities.open ? <Button type="button" variant="outline" className="h-11" onClick={() => setScheduling(definition)}><CalendarClock aria-hidden="true" className="mr-2 h-4 w-4" />Agendar envio</Button> : null}
          </div>
          {definition.capabilities.open ? <ExportButton definition={{ id: definition.id, version: definition.version }} period={report.period} disabled={run.isPlaceholderData} /> : null}
        </div>
      </div>
      <ReportResultBody result={report} loading={run.isFetching} onPage={setPage} />
      {scheduling ? (
        <ScheduleForm schedule={null} definition={scheduling} onClose={() => setScheduling(null)} onSaved={() => void queryClient.invalidateQueries({ queryKey: schedulesKeys.list(companyId) })} />
      ) : null}
    </section>
  );
}

function DefinitionList({ definitions, datasets, access, onOpen, onEdit, onShare, onArchive }: {
  definitions: DefinitionView[]; datasets: DatasetSummary[] | undefined; access: BuilderAccess;
  onOpen: (definition: DefinitionView) => void; onEdit: (definition: DefinitionView) => void; onShare: (definition: DefinitionView) => void; onArchive: (definition: DefinitionView) => void;
}) {
  const columns: DataTableColumn<DefinitionView>[] = [
    {
      id: "nome", header: "Nome",
      cell: (item) => (
        <span className="block min-w-0">
          <span className="block font-medium text-foreground">{item.name}</span>
          {item.description ? <span className="block text-xs text-muted-foreground">{item.description}</span> : null}
        </span>
      ),
    },
    { id: "conjunto", header: "Conjunto de dados", cell: (item) => datasets?.find((dataset) => dataset.key === item.dataset)?.label ?? (item.capabilities.open ? "—" : "Dados sem acesso") },
    { id: "situacao", header: "Situação", cell: (item) => <VisibilityBadge visibility={item.visibility} /> },
    { id: "criador", header: "Criado por", cell: (item) => (item.isMine ? "Você" : "Outra pessoa") },
    {
      id: "acoes", header: "Ações",
      cell: (item) => (
        <span className="flex flex-wrap gap-2">
          {item.capabilities.open
            ? <Button type="button" size="sm" variant="outline" className="min-h-11" aria-label={`Abrir ${item.name}`} onClick={() => onOpen(item)}>Abrir</Button>
            : <span className="flex min-h-11 items-center text-sm text-muted-foreground">{NO_DATA_ACCESS_TEXT}</span>}
          {item.capabilities.edit ? <Button type="button" size="sm" variant="outline" className="min-h-11" aria-label={`Editar ${item.name}`} onClick={() => onEdit(item)}>Editar</Button> : null}
          {item.capabilities.share && item.visibility === "privada" ? <Button type="button" size="sm" variant="outline" className="min-h-11" aria-label={`Compartilhar com a empresa: ${item.name}`} onClick={() => onShare(item)}>Compartilhar com a empresa</Button> : null}
          {item.capabilities.archive ? <Button type="button" size="sm" variant="ghost" className="min-h-11" aria-label={`Arquivar ${item.name}`} onClick={() => onArchive(item)}>Arquivar</Button> : null}
        </span>
      ),
    },
  ];
  return (
    <DataTable<DefinitionView>
      label="Relatórios personalizados"
      columns={columns}
      rows={definitions}
      getRowId={(item) => item.id}
      state="ready"
      emptyState={(
        <ScreenState kind="empty" headingLevel="h2" title="Nenhum relatório personalizado ainda"
          description={access.canCreate ? "Crie um relatório escolhendo o conjunto de dados, como agrupar e o que somar. Ele fica privado até você compartilhar." : "Quando alguém da empresa compartilhar um relatório personalizado, ele aparece aqui."} />
      )}
    />
  );
}

/**
 * Aba "Meus relatórios" (REQ-F6-010, 011): os relatórios personalizados da pessoa e os que a empresa compartilhou, com o construtor. Só dono e
 * administrador veem "Compartilhar com a empresa" (R-F6-01); o perfil só-leitura abre e não vê nenhum botão de escrita. Tudo é calculado
 * no servidor com o acesso de quem abre; a tela só formata.
 */
export function ReportBuilder() {
  const access = useBuilderAccess();
  const refresh = useRefreshBuilder();
  const definitions = useDefinitions(access.canView);
  const datasets = useDatasets(access.canView);
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  const [sharing, setSharing] = useState<DefinitionView | null>(null);
  const [archiving, setArchiving] = useState<DefinitionView | null>(null);
  const [savingView, setSavingView] = useState<DefinitionView | null>(null);
  const list = () => setMode({ kind: "list" });

  if (access.status === "loading") return <ScreenState kind="loading" headingLevel="h2" />;
  if (!access.canView) return <ScreenState kind="forbidden" headingLevel="h2" />;

  const confirmArchive = async () => {
    const target = archiving;
    if (!target) return;
    try {
      await archiveDefinition(target.id);
      toast.success("Relatório arquivado.");
      void refresh();
    } catch (error) {
      toast.error(builderErrorMessage(error));
    } finally {
      setArchiving(null);
    }
  };

  let body;
  if (mode.kind === "run") {
    body = (
      <RunView id={mode.id} access={access} onBack={list} onEdit={(definition) => setMode({ kind: "edit", id: definition.id })} onShare={setSharing} onSaveView={setSavingView} />
    );
  } else if (mode.kind === "new" || mode.kind === "edit") {
    const editing = mode.kind === "edit" ? definitions.data?.find((item) => item.id === mode.id) : undefined;
    if (datasets.isPending || (mode.kind === "edit" && definitions.isPending)) {
      body = <ScreenState kind="loading" headingLevel="h2" title="Carregando o construtor…" />;
    } else if (datasets.isError) {
      body = <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os conjuntos de dados" description={builderErrorMessage(datasets.error)} action={{ label: "Tentar de novo", onClick: () => void datasets.refetch() }} />;
    } else if (mode.kind === "edit" && !editing) {
      body = <ScreenState kind="empty" headingLevel="h2" title="Relatório não encontrado" description="Ele foi arquivado ou deixou de ser visível para você. Volte à lista." action={{ label: "Voltar aos meus relatórios", onClick: list }} />;
    } else {
      body = <DefinitionEditor key={editing?.id ?? "novo"} datasets={datasets.data} definition={editing ?? null} onCancel={list} onSaved={list} />;
    }
  } else if (definitions.isPending) {
    body = <ListSkeleton />;
  } else if (definitions.isError) {
    const forbidden = definitions.error instanceof ApiError && definitions.error.httpStatus === 403;
    body = forbidden
      ? <ScreenState kind="forbidden" headingLevel="h2" />
      : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os relatórios" description={builderErrorMessage(definitions.error)} action={{ label: "Tentar de novo", onClick: () => void definitions.refetch() }} />;
  } else {
    body = (
      <DefinitionList definitions={definitions.data} datasets={datasets.data} access={access}
        onOpen={(item) => setMode({ kind: "run", id: item.id })} onEdit={(item) => setMode({ kind: "edit", id: item.id })} onShare={setSharing} onArchive={setArchiving} />
    );
  }

  return (
    <div className="space-y-4">
      {mode.kind === "list" ? (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1">
            <h2 className="text-lg font-semibold text-foreground">Meus relatórios</h2>
            <p className="text-sm text-muted-foreground">Relatórios que você montou e os que a empresa compartilhou. Cada pessoa vê os números com o próprio acesso.</p>
          </div>
          {access.canCreate ? <Button type="button" className="h-11 w-full sm:w-auto" onClick={() => setMode({ kind: "new" })}><Plus aria-hidden="true" className="mr-2 h-4 w-4" />Novo relatório</Button> : null}
        </div>
      ) : null}
      {mode.kind === "list" && access.withoutSource ? <p className="rounded-lg border bg-muted/40 p-3 text-sm text-foreground">{NO_SOURCE_TEXT}</p> : null}

      {body}

      {sharing ? <ShareConfirmDialog kind="definition" id={sharing.id} open onOpenChange={(open) => { if (!open) setSharing(null); }} /> : null}
      <SaveViewPanel open={savingView !== null} definition={savingView ? { id: savingView.id, name: savingView.name } : null} onOpenChange={(open) => { if (!open) setSavingView(null); }} />
      <AlertDialog open={archiving !== null} onOpenChange={(open) => { if (!open) setArchiving(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Arquivar este relatório?</AlertDialogTitle>
            <AlertDialogDescription>O relatório sai da lista. Nada é apagado e o histórico continua guardado, mas as visões salvas dele deixam de abrir.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmArchive()}>Arquivar</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
