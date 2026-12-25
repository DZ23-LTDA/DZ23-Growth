import { ArrowLeft } from "lucide-react";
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

import {
  NO_DATA_ACCESS_TEXT, archiveView, builderErrorMessage, builderKeys, useBuilderAccess, useDefinitions, useRefreshBuilder, useViewRun, useViews, type SavedView,
} from "./api-builder";
import { libraryTitle } from "./api-exports";
import { ListChangedNotice } from "./ListChangedNotice";
import { ReportResultBody } from "./ReportResultBody";
import { useForgetReads, useReportLibrary, useReportsCompanyId } from "./hooks";
import { isStaleCursor, useListTrail } from "./useListTrail";
import { VisibilityBadge } from "./ReportBuilder";
import { SaveViewPanel } from "./SaveViewPanel";
import { ShareConfirmDialog } from "./ShareConfirmDialog";

function ViewRunView({ id, targetTitle, onBack, onEdit, onShare }: {
  id: string; targetTitle: (view: SavedView) => string; onBack: () => void; onEdit: (view: SavedView) => void; onShare: (view: SavedView) => void;
}) {
  const { page, cursor, toFirstPage, goTo, listChanged } = useListTrail();
  const run = useViewRun(id, page, cursor);
  const companyId = useReportsCompanyId();
  const forgetReads = useForgetReads();
  const restartList = () => { forgetReads(builderKeys.viewRuns(companyId, id)); toFirstPage(); };
  const back = <Button type="button" variant="ghost" size="sm" className="-ml-2 h-11" onClick={onBack}><ArrowLeft aria-hidden="true" className="mr-1 h-4 w-4" />Voltar às visões</Button>;

  if (run.isError && !run.data) {
    const status = run.error instanceof ApiError ? run.error.httpStatus : undefined;
    const message = builderErrorMessage(run.error);
    return (
      <div className="space-y-3">
        {back}
        {status === 403 ? <ScreenState kind="forbidden" headingLevel="h2" title="Sem acesso a esta visão" description={message} />
          : status === 404 ? <ScreenState kind="empty" headingLevel="h2" title="Esta visão não abre mais para você" description={`${message} Ela pode ter sido arquivada, o relatório pode estar desligado ou o seu acesso a ele mudou.`} />
            : isStaleCursor(run.error) ? <ScreenState kind="error" headingLevel="h2" title="A lista mudou desde a última página" description={message} action={{ label: "Voltar à primeira página", onClick: restartList }} />
            : status === 400 || status === 422 ? <p role="alert" className="rounded-lg border border-danger/50 bg-danger/10 p-3 text-sm text-foreground">{message}</p>
              : <ScreenState kind="error" headingLevel="h2" title="Não foi possível abrir a visão" description={message} action={{ label: "Tentar de novo", onClick: () => void run.refetch() }} />}
      </div>
    );
  }
  if (!run.data) return <div className="space-y-3">{back}<ScreenState kind="loading" title="Abrindo a visão…" /></div>;

  const { view, report } = run.data;
  const sharedByOthers = view.visibility === "empresa" && !view.isMine;
  return (
    <section aria-label={view.name} className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-2">
          {back}
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold text-foreground">{view.name}</h2>
            <VisibilityBadge visibility={view.visibility} feminine />
          </div>
          <p className="text-sm text-muted-foreground">Relatório: {targetTitle(view)}</p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          {view.capabilities.edit ? <Button type="button" variant="outline" className="h-11" onClick={() => onEdit(view)}>Editar</Button> : null}
          {view.capabilities.share && view.visibility === "privada" ? <Button type="button" variant="outline" className="h-11" onClick={() => onShare(view)}>Compartilhar com a empresa</Button> : null}
        </div>
      </div>
      <ReportResultBody
        result={report}
        loading={run.isFetching}
        onPage={(next) => goTo(next, run.isPlaceholderData ? null : report.page)}
        notice={(
          <>
            {sharedByOthers ? (
              <p role="status" aria-label="Visão compartilhada" className="rounded-lg border bg-muted/40 p-3 text-sm text-foreground">
                Visão compartilhada pela empresa: mostrando só o que o seu acesso permite. A visão leva o período, os filtros e a comparação; os números são calculados com o acesso de quem abre.
              </p>
            ) : null}
            {listChanged(report.page) ? <ListChangedNotice onRestart={restartList} /> : null}
          </>
        )}
      />
    </section>
  );
}

function SavedViewsBody() {
  const refresh = useRefreshBuilder();
  const views = useViews();
  const library = useReportLibrary();
  const definitions = useDefinitions();
  const [opened, setOpened] = useState<string | null>(null);
  const [editing, setEditing] = useState<SavedView | null>(null);
  const [sharing, setSharing] = useState<SavedView | null>(null);
  const [archiving, setArchiving] = useState<SavedView | null>(null);

  const targetTitle = (view: SavedView): string => (view.target.kind === "biblioteca"
    ? libraryTitle(library.data, view.target.reportKey)
    : (definitions.data?.find((item) => item.id === (view.target as { definitionId: string }).definitionId)?.name ?? "Relatório personalizado"));

  /** Por que a visão não abre: o relatório personalizado dela saiu da lista (arquivado ou privado de outra pessoa) ou a pessoa não vê os dados. */
  const closedReason = (view: SavedView): string => {
    const target = view.target;
    const gone = target.kind === "personalizado" && definitions.data !== undefined && !definitions.data.some((item) => item.id === target.definitionId);
    return gone ? "Este relatório não está mais disponível para você" : NO_DATA_ACCESS_TEXT;
  };

  const confirmArchive = async () => {
    const target = archiving;
    if (!target) return;
    try {
      await archiveView(target.id);
      toast.success("Visão arquivada.");
      void refresh();
    } catch (error) {
      toast.error(builderErrorMessage(error));
    } finally {
      setArchiving(null);
    }
  };

  const columns: DataTableColumn<SavedView>[] = [
    { id: "nome", header: "Nome", cell: (view) => <span className="block min-w-0 font-medium text-foreground">{view.name}</span> },
    { id: "relatorio", header: "Relatório", cell: targetTitle },
    { id: "situacao", header: "Situação", cell: (view) => <VisibilityBadge visibility={view.visibility} feminine /> },
    { id: "criador", header: "Criada por", cell: (view) => (view.isMine ? "Você" : "Outra pessoa") },
    {
      id: "acoes", header: "Ações",
      cell: (view) => (
        <span className="flex flex-wrap gap-2">
          {view.capabilities.open
            ? <Button type="button" size="sm" variant="outline" className="min-h-11" aria-label={`Abrir ${view.name}`} onClick={() => setOpened(view.id)}>Abrir</Button>
            : <span className="flex min-h-11 items-center text-sm text-muted-foreground">{closedReason(view)}</span>}
          {view.capabilities.edit ? <Button type="button" size="sm" variant="outline" className="min-h-11" aria-label={`Editar ${view.name}`} onClick={() => setEditing(view)}>Editar</Button> : null}
          {view.capabilities.share && view.visibility === "privada" ? <Button type="button" size="sm" variant="outline" className="min-h-11" aria-label={`Compartilhar com a empresa: ${view.name}`} onClick={() => setSharing(view)}>Compartilhar com a empresa</Button> : null}
          {view.capabilities.archive ? <Button type="button" size="sm" variant="ghost" className="min-h-11" aria-label={`Arquivar ${view.name}`} onClick={() => setArchiving(view)}>Arquivar</Button> : null}
        </span>
      ),
    },
  ];

  let body;
  if (opened !== null) {
    body = <ViewRunView id={opened} targetTitle={targetTitle} onBack={() => setOpened(null)} onEdit={setEditing} onShare={setSharing} />;
  } else if (views.isPending) {
    body = <div role="status" aria-busy="true" aria-label="Carregando as visões" className="space-y-2"><span className="sr-only">Carregando…</span><Skeleton className="h-12 w-full" /><Skeleton className="h-12 w-full" /></div>;
  } else if (views.isError) {
    const forbidden = views.error instanceof ApiError && views.error.httpStatus === 403;
    body = forbidden
      ? <ScreenState kind="forbidden" headingLevel="h2" />
      : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as visões" description={builderErrorMessage(views.error)} action={{ label: "Tentar de novo", onClick: () => void views.refetch() }} />;
  } else {
    body = (
      <DataTable<SavedView>
        label="Visões salvas"
        columns={columns}
        rows={views.data}
        getRowId={(view) => view.id}
        state="ready"
        emptyState={<ScreenState kind="empty" headingLevel="h2" title="Nenhuma visão salva ainda" description={'Abra um relatório na Biblioteca, escolha o período e os filtros e use "Salvar visão". Ela volta aqui para abrir de novo com um clique.'} />}
      />
    );
  }

  return (
    <div className="space-y-4">
      {opened === null ? (
        <div className="space-y-1">
          <h2 className="text-lg font-semibold text-foreground">Visões salvas</h2>
          <p className="text-sm text-muted-foreground">Período, filtros e comparação de um relatório guardados. Cada pessoa abre a visão com o próprio acesso.</p>
        </div>
      ) : null}

      {body}

      <SaveViewPanel open={editing !== null} view={editing} onOpenChange={(open) => { if (!open) setEditing(null); }} />
      {sharing ? <ShareConfirmDialog kind="view" id={sharing.id} targetTitle={targetTitle(sharing)} open onOpenChange={(open) => { if (!open) setSharing(null); }} /> : null}
      <AlertDialog open={archiving !== null} onOpenChange={(open) => { if (!open) setArchiving(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Arquivar esta visão?</AlertDialogTitle>
            <AlertDialogDescription>A visão sai da lista. Nada é apagado e o relatório dela continua como está.</AlertDialogDescription>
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

/**
 * Aba "Visões salvas" (REQ-F6-013): as visões da pessoa e as que a empresa compartilhou. Abrir uma visão roda o relatório no servidor com o
 * acesso de QUEM ABRE: a vendedora que abre a visão do dono vê só o que o acesso dela permite, e a tela avisa. Só dono e administrador veem
 * "Compartilhar com a empresa" (R-F6-01); o perfil só-leitura abre e não vê botão de escrita.
 */
export function SavedViews() {
  const access = useBuilderAccess();
  if (access.status === "loading") return <ScreenState kind="loading" headingLevel="h2" />;
  if (!access.canView) return <ScreenState kind="forbidden" headingLevel="h2" />;
  return <SavedViewsBody />;
}
