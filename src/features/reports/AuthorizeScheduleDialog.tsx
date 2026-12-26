import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";

import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/http/ApiError";

import {
  authorizeSchedule, frequencyText, previewAuthorization, schedulesKeys, type AuthorizationPreview, type ReportSchedule,
} from "./api-schedules";
import { formatNameOf } from "./api-exports";
import { formatDateBR, formatInstant } from "./format";
import { useReportsCompanyId } from "./hooks";
import { PERIOD_PRESET_LABELS } from "./PeriodPicker";
import { REPORT_FILTER_FIELDS } from "./ReportFilters";

export interface AuthorizeScheduleDialogProps {
  schedule: ReportSchedule;
  onClose: () => void;
  /** O servidor autorizou: a lista precisa ser lida de novo. */
  onAuthorized: () => void;
}

const STALE_MESSAGE = "O envio mudou. Confira de novo.";
const NOBODY = "Pessoa da empresa";

/** Os filtros da prévia escritos como a pessoa os escolheu: "Período: Mês anterior · Canal: Todos os canais". */
function filtersSummary(reportKey: string | null, filters: Record<string, unknown>): string {
  const fields = reportKey === null ? [] : REPORT_FILTER_FIELDS[reportKey] ?? [];
  const parts: string[] = [];
  const preset = typeof filters.preset === "string" ? filters.preset : null;
  if (preset === "personalizado" && typeof filters.from === "string" && typeof filters.to === "string") {
    parts.push(`Período: ${formatDateBR(filters.from)} a ${formatDateBR(filters.to)}`);
  } else if (preset !== null) {
    parts.push(`Período: ${PERIOD_PRESET_LABELS.find(([value]) => value === preset)?.[1] ?? preset}`);
  }
  for (const [key, raw] of Object.entries(filters)) {
    if (key === "preset" || key === "from" || key === "to") continue;
    const field = fields.find((entry) => entry.name === key);
    // `granularity` o servidor grava sempre; só interessa quando o relatório a oferece como filtro.
    if (!field && key === "granularity") continue;
    const value = String(raw);
    if (field?.kind === "select") parts.push(`${field.label}: ${field.options.find((option) => option.value === value)?.label ?? value}`);
    else parts.push(`${field?.label ?? key}: ${value}`);
  }
  return parts.join(" · ");
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-0.5">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="text-sm text-foreground">{children}</dd>
    </div>
  );
}

/** O nome e, se for o caso, por que a pessoa não vai receber. */
function recipientText({ name, temEmail, semAcesso }: AuthorizationPreview["resumo"]["destinatarios"][number]): string {
  if (semAcesso) return `${name ?? NOBODY} — sem acesso a este relatório, não vai receber`;
  return temEmail ? name ?? NOBODY : `${name ?? NOBODY} — sem e-mail cadastrado, não vai receber`;
}

function PreviewBody({ preview }: { preview: AuthorizationPreview }) {
  const { resumo } = preview;
  const reportKey = resumo.fonte.kind === "biblioteca" ? resumo.fonte.reportKey : null;
  const timeZone = resumo.frequencia.fuso;
  return (
    <dl className="space-y-4">
      <Fact label="Nome">{resumo.nome}</Fact>
      <Fact label="Relatório">{resumo.fonte.titulo}</Fact>
      <Fact label="Formato">{formatNameOf(resumo.formato)}</Fact>
      <Fact label="Quando">{frequencyText({ frequency: resumo.frequencia.tipo, weekday: resumo.frequencia.diaSemana, monthDay: resumo.frequencia.diaMes, localTime: resumo.frequencia.hora })}</Fact>
      <Fact label="Período e filtros">{filtersSummary(reportKey, resumo.filtros) || "Sem filtros"}</Fact>
      <Fact label="Próximos envios">
        <ul aria-label="Próximos envios" className="list-disc space-y-0.5 pl-5 tabular-nums">
          {resumo.proximasOcorrencias.map((item) => <li key={item.key}>{formatInstant(item.at, timeZone)}</li>)}
        </ul>
        <span className="text-xs text-muted-foreground">Horários no fuso {timeZone}.</span>
      </Fact>
      <Fact label="Quem recebe">
        <ul aria-label="Quem recebe" className="list-disc space-y-0.5 pl-5">
          {resumo.destinatarios.map((person) => (
            <li key={person.userId}>{recipientText(person)}</li>
          ))}
        </ul>
      </Fact>
      <p className="rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground">{resumo.aviso}</p>
    </dl>
  );
}

/**
 * F6-F3 (REQ-F6-019) — autorizar o envio com a confirmação VINCULADA: o painel mostra a prévia do servidor (o que vai, para quem,
 * com que filtros e frequência, as próximas 3 datas no fuso da empresa) e o botão manda de volta o hash dessa prévia. Se o envio
 * mudou depois (409 `REPORT_PREVIEW_STALE`), a tela diz "Confira de novo", refaz a prévia e só autoriza o que a pessoa viu.
 * Só aparece para quem pode autorizar (dono e administrador); o servidor confere de novo. Nenhuma rotina autoriza nada.
 */
export function AuthorizeScheduleDialog({ schedule, onClose, onAuthorized }: AuthorizeScheduleDialogProps) {
  const companyId = useReportsCompanyId();
  const [problem, setProblem] = useState<string | null>(null);
  const preview = useQuery({ queryKey: schedulesKeys.preview(companyId, schedule.id), queryFn: () => previewAuthorization(schedule.id), retry: false, staleTime: 0, gcTime: 0, refetchOnWindowFocus: false });
  const authorize = useMutation({ mutationFn: (previewHash: string) => authorizeSchedule(schedule.id, previewHash) });

  const submit = async () => {
    if (!preview.data) return;
    setProblem(null);
    try {
      await authorize.mutateAsync(preview.data.previewHash);
      toast.success("Envio autorizado. Ele sai nos dias e horários combinados, só para as pessoas da lista.");
      onAuthorized();
      onClose();
    } catch (error) {
      if (error instanceof ApiError && error.details?.serverCode === "REPORT_PREVIEW_STALE") {
        setProblem(STALE_MESSAGE);
        void preview.refetch();
      } else {
        setProblem(error instanceof ApiError && error.message ? error.message : "Não foi possível autorizar agora. Tente de novo.");
      }
    }
  };

  const busy = authorize.isPending || preview.isFetching;
  let body;
  if (preview.isPending) {
    body = <ScreenState kind="loading" title="Montando o resumo…" />;
  } else if (preview.isError && !preview.data) {
    const status = preview.error instanceof ApiError ? preview.error.httpStatus : undefined;
    body = status === 403 || status === 404
      ? <ScreenState kind="forbidden" headingLevel="h2" {...(preview.error instanceof ApiError && preview.error.message ? { description: preview.error.message } : {})} />
      : <ScreenState kind="error" headingLevel="h2" title="Não foi possível montar o resumo" action={{ label: "Tentar de novo", onClick: () => void preview.refetch() }} />;
  } else if (preview.data) {
    body = (
      <div className="space-y-4">
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-foreground">{problem}</p> : null}
        {preview.data.resumo.semAcesso ? <p role="alert" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">{preview.data.resumo.semAcesso.mensagem}</p> : null}
        <PreviewBody preview={preview.data} />
      </div>
    );
  }

  const footer = preview.data ? (
    <>
      <Button type="button" variant="ghost" className="h-11" disabled={authorize.isPending} onClick={onClose}>Cancelar</Button>
      <Button type="button" className="h-11" disabled={busy} onClick={() => void submit()}>
        {authorize.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Autorizar envio
      </Button>
    </>
  ) : undefined;

  return (
    <SidePanel open onOpenChange={(next) => (next ? undefined : onClose())} title="Autorizar envio agendado" {...(footer ? { footer } : {})}>
      {body}
    </SidePanel>
  );
}
