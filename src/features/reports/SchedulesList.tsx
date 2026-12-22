import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/http/ApiError";

import { listReportLibrary } from "./api";
import { FALLBACK_TIME_ZONE } from "./api-exports";
import {
  closeSchedule, frequencyText, listSchedules, pauseSchedule, resumeSchedule, scheduleStatusText, schedulesKeys, useReportMembers, useReportsPermissions,
  type ReportSchedule,
} from "./api-schedules";
import { AuthorizeScheduleDialog } from "./AuthorizeScheduleDialog";
import { DeliveriesList } from "./DeliveriesList";
import { formatInstant } from "./format";
import { useReportsCompanyId } from "./hooks";
import { reportsKeys } from "./keys";
import { ScheduleForm } from "./ScheduleForm";

type Panel =
  | { kind: "new" }
  | { kind: "edit"; schedule: ReportSchedule }
  | { kind: "authorize"; schedule: ReportSchedule }
  | { kind: "deliveries"; schedule: ReportSchedule };

const UNKNOWN_SUSPENSION = "O sistema suspendeu este envio. Abra “Autorizar” para conferir a prévia e liberar de novo.";
const messageOf = (error: unknown): string => (error instanceof ApiError && error.message ? error.message : "Não foi possível concluir agora. Tente de novo.");

function StatusCell({ schedule }: { schedule: ReportSchedule }) {
  return (
    <div className="space-y-0.5">
      <p className="font-medium text-foreground">{scheduleStatusText(schedule.status)}</p>
      {schedule.status === "suspenso" ? <p className="text-xs text-muted-foreground">{schedule.suspendedMessage ?? UNKNOWN_SUSPENSION}</p> : null}
    </div>
  );
}

/**
 * F6-F3 (REQ-F6-018, 019, 022) — aba "Envios agendados": os relatórios que saem por e-mail em dias e horas combinados. Cada envio
 * mostra a situação do servidor (Aguardando autorização, Ativo, Pausado, Suspenso, Encerrado) e, se foi suspenso, o motivo e o que
 * fazer. "Autorizar" só aparece para quem pode autorizar (dono e administrador); criar, editar, pausar e encerrar seguem o perfil
 * (o servidor confere de novo). O dono do envio suspenso é avisado no alto desta aba e no sino. Nada é calculado aqui: as datas e
 * horas vêm prontas e só são escritas no fuso da empresa, com o fuso indicado.
 */
export function SchedulesList() {
  const permissions = useReportsPermissions();
  const companyId = useReportsCompanyId();
  const queryClient = useQueryClient();
  const headingId = useId();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [toClose, setToClose] = useState<ReportSchedule | null>(null);

  const list = useQuery({ queryKey: schedulesKeys.list(companyId), queryFn: listSchedules, enabled: permissions.view, retry: false });
  const library = useQuery({ queryKey: reportsKeys.library(companyId), queryFn: listReportLibrary, enabled: permissions.view, retry: false });
  const members = useReportMembers();
  const refresh = () => queryClient.invalidateQueries({ queryKey: schedulesKeys.list(companyId) });

  const act = useMutation({
    mutationFn: async (input: { run: () => Promise<unknown>; success: string }) => {
      await input.run();
      return input.success;
    },
  });
  const run = async (action: () => Promise<unknown>, success: string) => {
    try {
      toast.success(await act.mutateAsync({ run: action, success }));
    } catch (error) {
      toast.error(messageOf(error));
    } finally {
      void refresh();
    }
  };

  if (!permissions.view) {
    return <ScreenState kind="forbidden" headingLevel="h2" description="Para ver os envios agendados é preciso ter acesso a Relatórios. Peça acesso a quem administra a empresa." />;
  }

  const titles = new Map((library.data ?? []).map((report) => [report.key, report.title] as const));
  const reportOf = (schedule: ReportSchedule): string => (schedule.source.kind === "biblioteca" ? titles.get(schedule.source.reportKey) ?? schedule.source.reportKey : "Relatório personalizado");
  const recipientsOf = (schedule: ReportSchedule): string => {
    if (!members.ready || members.failed) return `${schedule.recipients.length} ${schedule.recipients.length === 1 ? "pessoa" : "pessoas"}`;
    return schedule.recipients.map((id) => members.nameOf(id) ?? "Pessoa da empresa").join(", ");
  };

  const items = list.data ?? [];
  const suspendedMine = items.filter((schedule) => schedule.status === "suspenso" && schedule.isMine);
  const zones = [...new Set(items.map((schedule) => schedule.timeZone))];

  const actions = (schedule: ReportSchedule) => {
    const open = schedule.status !== "encerrado";
    const buttons: Array<{ key: string; label: string; onClick: () => void }> = [];
    if (permissions.authorize && (schedule.status === "aguardando_autorizacao" || schedule.status === "suspenso")) {
      buttons.push({ key: "autorizar", label: "Autorizar", onClick: () => setPanel({ kind: "authorize", schedule }) });
    }
    if (open && permissions.canEdit(schedule)) buttons.push({ key: "editar", label: "Editar", onClick: () => setPanel({ kind: "edit", schedule }) });
    if (schedule.status === "ativo" && permissions.canOperate(schedule)) {
      buttons.push({ key: "pausar", label: "Pausar", onClick: () => void run(() => pauseSchedule(schedule.id), "Envio pausado. Nada sai até você retomar.") });
    }
    if (schedule.status === "pausado" && permissions.canOperate(schedule)) {
      buttons.push({ key: "retomar", label: "Retomar", onClick: () => void run(() => resumeSchedule(schedule.id), "Envio retomado. O que venceu durante a pausa não é enviado.") });
    }
    if (open && permissions.canClose(schedule)) buttons.push({ key: "encerrar", label: "Encerrar", onClick: () => setToClose(schedule) });
    buttons.push({ key: "entregas", label: "Entregas", onClick: () => setPanel({ kind: "deliveries", schedule }) });
    return (
      <div className="flex flex-wrap gap-2">
        {buttons.map((button) => (
          <Button key={button.key} type="button" variant="outline" size="sm" className="h-11" aria-label={button.key === "entregas" ? `Entregas de ${schedule.name}` : `${button.label} ${schedule.name}`}
            disabled={act.isPending} onClick={button.onClick}>
            {button.label}
          </Button>
        ))}
      </div>
    );
  };

  const columns: DataTableColumn<ReportSchedule>[] = [
    { id: "nome", header: "Nome", cell: (schedule) => <span className="font-medium text-foreground">{schedule.name}</span> },
    { id: "relatorio", header: "Relatório", cell: reportOf },
    { id: "quando", header: "Quando", cell: (schedule) => frequencyText(schedule) },
    { id: "situacao", header: "Situação", cell: (schedule) => <StatusCell schedule={schedule} /> },
    { id: "proximo", header: "Próximo envio", cell: (schedule) => (schedule.nextOccurrenceAt ? formatInstant(schedule.nextOccurrenceAt, schedule.timeZone) : "—") },
    { id: "quem", header: "Quem recebe", cell: recipientsOf },
    { id: "acoes", header: "Ações", cell: actions },
  ];

  let body;
  if (list.isPending) {
    body = <ScreenState kind="loading" title="Carregando os envios agendados…" />;
  } else if (list.isError) {
    const message = list.error instanceof ApiError && list.error.code === "network" ? "Confira a internet e tente de novo." : undefined;
    body = <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os envios agendados" {...(message ? { description: message } : {})} action={{ label: "Tentar de novo", onClick: () => void list.refetch() }} />;
  } else {
    body = (
      <>
        <DataTable<ReportSchedule>
          label="Envios agendados"
          columns={columns}
          rows={items}
          getRowId={(schedule) => schedule.id}
          state="ready"
          emptyState={(
            <ScreenState
              kind="empty"
              headingLevel="h2"
              title="Nenhum envio agendado"
              description={permissions.create
                ? "Escolha um relatório, o dia e a hora e quem recebe. O envio só começa depois de autorizado pelo dono ou por um administrador."
                : "Quando alguém agendar um relatório para você, ele aparece aqui."}
            />
          )}
        />
        {items.length > 0 ? <p className="text-xs text-muted-foreground">Horários no fuso {zones.length > 0 ? zones.join(" e ") : FALLBACK_TIME_ZONE}.</p> : null}
      </>
    );
  }

  return (
    <section aria-labelledby={headingId} className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <h2 id={headingId} className="text-lg font-semibold text-foreground">Envios agendados</h2>
          <p className="text-sm text-muted-foreground">
            Relatórios enviados por e-mail em dias e horas combinados. Ninguém recebe nada antes de o dono ou um administrador autorizar. O e-mail leva só o link; o arquivo é gerado com o acesso de cada pessoa.
          </p>
        </div>
        {permissions.create ? (
          <Button type="button" className="h-11 w-full sm:w-auto" onClick={() => setPanel({ kind: "new" })}>
            <Plus aria-hidden="true" className="mr-2 h-4 w-4" />Novo envio
          </Button>
        ) : null}
      </div>

      {suspendedMine.length > 0 ? (
        <div role="alert" className="space-y-2 rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm">
          {suspendedMine.map((schedule) => (
            <p key={schedule.id} className="text-foreground">
              <span className="font-medium">{`O envio “${schedule.name}” foi suspenso.`}</span>{" "}
              <span className="text-muted-foreground">{schedule.suspendedMessage ?? UNKNOWN_SUSPENSION}</span>
            </p>
          ))}
        </div>
      ) : null}

      {body}

      {panel?.kind === "new" ? <ScheduleForm key="novo" schedule={null} onClose={() => setPanel(null)} onSaved={() => void refresh()} /> : null}
      {panel?.kind === "edit" ? <ScheduleForm key={panel.schedule.id} schedule={panel.schedule} onClose={() => setPanel(null)} onSaved={() => void refresh()} /> : null}
      {panel?.kind === "authorize" ? <AuthorizeScheduleDialog schedule={panel.schedule} onClose={() => setPanel(null)} onAuthorized={() => void refresh()} /> : null}
      {panel?.kind === "deliveries" ? (
        <SidePanel open onOpenChange={(next) => (next ? undefined : setPanel(null))} title={`Entregas de ${panel.schedule.name}`}>
          <DeliveriesList schedule={panel.schedule} />
        </SidePanel>
      ) : null}

      <AlertDialog open={toClose !== null} onOpenChange={(next) => !next && setToClose(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Encerrar o envio “${toClose?.name ?? ""}”?`}</AlertDialogTitle>
            <AlertDialogDescription>
              Encerrar é definitivo: nenhum e-mail sai mais por este envio e ele não volta a funcionar. Para pausar por um tempo, use “Pausar”. As entregas já feitas continuam no histórico.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={act.isPending}>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              disabled={act.isPending}
              onClick={(event) => {
                event.preventDefault();
                const target = toClose;
                setToClose(null);
                if (target) void run(() => closeSchedule(target.id), "Envio encerrado.");
              }}
            >
              Encerrar envio
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
