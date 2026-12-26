import { Loader2 } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { useBusinessDay } from "@/hooks/useBusinessDay";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import {
  WEEKDAY_NAMES,
  addDays,
  appointmentErrorInfo,
  brLocalToIso,
  dateBr,
  dayOf,
  minuteToTime,
  startOfDayIso,
  timeBr,
  timeToMinute,
  type TimeOff,
  type WorkingHours,
  type WorkingInterval,
} from "./api";
import { useAddTimeOff, useAgendaScope, useProfessionals, useRemoveTimeOff, useSaveWorkingHours, useTimeOff, useWorkingHours } from "./hooks";

const SELECT_CLASS = "h-11 w-full rounded-md border border-input bg-background px-3 text-sm disabled:cursor-not-allowed disabled:opacity-60";
/** Segunda a domingo (a semana de trabalho começa na segunda; o servidor usa 0 = domingo). */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
/** Janela das folgas mostradas: de hoje até 62 dias (o teto de uma consulta da agenda). */
const TIME_OFF_WINDOW_DAYS = 62;

interface IntervalDraft {
  key: number;
  weekday: number;
  start: string;
  end: string;
}

let nextKey = 1;
const draftOf = (interval: WorkingInterval): IntervalDraft => ({ key: nextKey++, weekday: interval.weekday, start: minuteToTime(interval.startMinute), end: minuteToTime(interval.endMinute) });

/**
 * F5-E6 — Configurações › Agenda: expediente semanal e folgas de cada profissional (`/api/appointments/professionals/:id/*`).
 * O expediente define os horários livres que a agenda oferece; folga conta como fora do expediente. "Só os seus" vê e muda só o
 * próprio. Quem valida intervalos e fuso é o servidor; a tela só lê "08:00" como minuto do dia.
 */
export function WorkingHoursSettings() {
  const { can } = useAccess();
  const canEdit = can("calendar", "edit");
  const { ownOnly, me, myName } = useAgendaScope();
  const professionals = useProfessionals(!ownOnly);
  const list = ownOnly ? (me ? [{ id: me, name: myName ?? "Você" }] : []) : professionals.data ?? [];
  const [chosen, setChosen] = useState("");
  const memberId = ownOnly ? me ?? "" : chosen || list[0]?.id || "";
  const selectId = useId();

  if (!ownOnly && professionals.isPending) return <ScreenState kind="loading" title="Carregando a equipe…" />;
  if (!ownOnly && professionals.isError) {
    const info = appointmentErrorInfo(professionals.error);
    return info.forbidden
      ? <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil não lista a equipe. Peça acesso a quem administra a empresa." />
      : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar a equipe" description={info.message} action={{ label: "Tentar de novo", onClick: () => void professionals.refetch() }} />;
  }
  if (memberId === "") {
    return <ScreenState kind="empty" headingLevel="h2" title="Nenhum profissional ainda" description="Convide a equipe para a empresa e depois volte aqui para cadastrar o expediente." action={{ label: "Abrir configurações da equipe", to: "/dashboard/configuracoes?section=equipe" }} />;
  }

  return (
    <div className="space-y-6">
      <div className="max-w-sm">
        <Field label="Profissional" id={selectId}>
          <select id={selectId} className={SELECT_CLASS} value={memberId} disabled={ownOnly} onChange={(event) => setChosen(event.target.value)}>
            {list.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </Field>
      </div>
      <WeekHours key={memberId} memberId={memberId} canEdit={canEdit} />
      <TimeOffSection key={`folgas-${memberId}`} memberId={memberId} canEdit={canEdit} />
    </div>
  );
}

function WeekHours({ memberId, canEdit }: { memberId: string; canEdit: boolean }) {
  const hours = useWorkingHours(memberId);
  if (hours.isPending) return <ScreenState kind="loading" title="Carregando o expediente…" />;
  if (hours.isError) {
    return <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar o expediente" description={appointmentErrorInfo(hours.error).message} action={{ label: "Tentar de novo", onClick: () => void hours.refetch() }} />;
  }
  return <WeekHoursForm key={JSON.stringify(hours.data)} memberId={memberId} hours={hours.data} canEdit={canEdit} />;
}

function WeekHoursForm({ memberId, hours, canEdit }: { memberId: string; hours: WorkingHours; canEdit: boolean }) {
  const save = useSaveWorkingHours(memberId);
  const [rows, setRows] = useState<IntervalDraft[]>(() => hours.intervals.map(draftOf));
  const [problem, setProblem] = useState<string | null>(null);

  const update = (key: number, patch: Partial<IntervalDraft>) => setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  const add = (weekday: number) => setRows((current) => [...current, { key: nextKey++, weekday, start: "08:00", end: "18:00" }]);
  const remove = (key: number) => setRows((current) => current.filter((row) => row.key !== key));

  const submit = async () => {
    setProblem(null);
    const intervals: WorkingInterval[] = [];
    for (const row of rows) {
      const startMinute = timeToMinute(row.start);
      const endMinute = timeToMinute(row.end);
      if (startMinute === null || endMinute === null) {
        setProblem(`Hora fora do formato em ${WEEKDAY_NAMES[row.weekday]}: use HH:MM, por exemplo 08:00.`);
        return;
      }
      intervals.push({ weekday: row.weekday, startMinute, endMinute });
    }
    try {
      await save.mutateAsync({ intervals });
      toast.success("Expediente salvo.");
    } catch (error) {
      setProblem(appointmentErrorInfo(error, "Não foi possível salvar o expediente. Tente de novo.").message);
    }
  };

  return (
    <section aria-labelledby="agenda-expediente-titulo" className="space-y-3">
      <div>
        <h2 id="agenda-expediente-titulo" className="text-lg font-semibold">Expediente</h2>
        <p className="text-sm text-muted-foreground">
          {hours.configured
            ? `Horário local do fuso ${hours.timeZone}. A agenda só oferece horários livres dentro do expediente.`
            : `Ainda sem expediente: a agenda oferece o dia inteiro (fuso ${hours.timeZone}). Cadastre os dias e horários de trabalho.`}
        </p>
      </div>
      <ul className="space-y-2">
        {WEEK_ORDER.map((weekday) => {
          const dayRows = rows.filter((row) => row.weekday === weekday);
          return (
            <li key={weekday} className="space-y-2 rounded-lg border border-border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">{WEEKDAY_NAMES[weekday]}</h3>
                {dayRows.length === 0 ? <span className="text-xs text-muted-foreground">Não trabalha</span> : null}
              </div>
              {dayRows.map((row, index) => (
                <div key={row.key} className="flex flex-wrap items-end gap-2">
                  <Field label={`Início ${index + 1} de ${WEEKDAY_NAMES[weekday]}`} labelClassName="text-xs">
                    <Input type="time" className="w-32" value={row.start} disabled={!canEdit} onChange={(event) => update(row.key, { start: event.target.value })} />
                  </Field>
                  <Field label={`Fim ${index + 1} de ${WEEKDAY_NAMES[weekday]}`} labelClassName="text-xs">
                    <Input type="time" className="w-32" value={row.end} disabled={!canEdit} onChange={(event) => update(row.key, { end: event.target.value })} />
                  </Field>
                  {canEdit ? <Button type="button" size="sm" variant="ghost" aria-label={`Remover intervalo ${index + 1} de ${WEEKDAY_NAMES[weekday]}`} onClick={() => remove(row.key)}>Remover</Button> : null}
                </div>
              ))}
              {canEdit ? <Button type="button" size="sm" variant="outline" aria-label={`Adicionar intervalo em ${WEEKDAY_NAMES[weekday]}`} onClick={() => add(weekday)}>Adicionar intervalo</Button> : null}
            </li>
          );
        })}
      </ul>
      {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-2 text-sm">{problem}</p> : null}
      {canEdit ? (
        <Button type="button" disabled={save.isPending} aria-busy={save.isPending} onClick={() => void submit()}>
          {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          Salvar expediente
        </Button>
      ) : <p className="text-sm text-muted-foreground">Você pode ver o expediente, mas não alterar.</p>}
    </section>
  );
}

function TimeOffSection({ memberId, canEdit }: { memberId: string; canEdit: boolean }) {
  const companyZone = useCompanyZone();
  const day = useBusinessDay();
  const today = day.today || "1970-01-01";
  const range = { from: startOfDayIso(today, companyZone), to: startOfDayIso(addDays(today, TIME_OFF_WINDOW_DAYS), companyZone) };
  const timeOff = useTimeOff(memberId, range, day.state === "ready");
  const add = useAddTimeOff(memberId);
  const remove = useRemoveTimeOff();
  const [keeper] = useState(() => createIdempotencyKeeper("agenda-folga"));
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const startIso = brLocalToIso(startsAt, companyZone);
  const endIso = brLocalToIso(endsAt, companyZone);
  const valid = startIso !== null && endIso !== null;

  const submit = async () => {
    if (!valid || add.isPending || startIso === null || endIso === null) return;
    setProblem(null);
    const body = { startsAt: startIso, endsAt: endIso, ...(reason.trim() ? { reason: reason.trim() } : {}) };
    try {
      await add.mutateAsync({ ...body, idempotencyKey: keeper.keyFor(JSON.stringify(body)) });
      keeper.reset();
      setStartsAt("");
      setEndsAt("");
      setReason("");
      toast.success("Folga incluída.");
    } catch (error) {
      setProblem(appointmentErrorInfo(error, "Não foi possível incluir a folga. Tente de novo.").message);
    }
  };

  const drop = async (item: TimeOff) => {
    setProblem(null);
    try {
      await remove.mutateAsync(item.id);
      toast.success("Folga removida.");
    } catch (error) {
      setProblem(appointmentErrorInfo(error, "Não foi possível remover a folga. Tente de novo.").message);
    }
  };

  const describe = (item: TimeOff) => `${dateBr(dayOf(item.startsAt, companyZone))} ${timeBr(item.startsAt, companyZone)} até ${dateBr(dayOf(item.endsAt, companyZone))} ${timeBr(item.endsAt, companyZone)}`;

  return (
    <section aria-labelledby="agenda-folgas-titulo" className="space-y-3">
      <div>
        <h2 id="agenda-folgas-titulo" className="text-lg font-semibold">Folgas</h2>
        <p className="text-sm text-muted-foreground">Dias e horários em que o profissional não atende (próximos 62 dias), no horário da empresa.</p>
      </div>
      {day.state === "error" ? (
        <div role="alert" className="space-y-2 text-sm">
          <p>Não consegui ler o fuso horário da empresa. Sem ele, as folgas não aparecem nem podem ser incluídas.</p>
          <Button type="button" size="sm" variant="outline" onClick={day.retry}>Tentar de novo</Button>
        </div>
      ) : null}
      {day.state !== "error" && timeOff.isPending ? <p role="status" className="text-sm text-muted-foreground">Carregando as folgas…</p> : null}
      {timeOff.isError ? (
        <div role="alert" className="space-y-2 text-sm">
          <p>{appointmentErrorInfo(timeOff.error, "Não foi possível carregar as folgas.").message}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void timeOff.refetch()}>Tentar de novo</Button>
        </div>
      ) : null}
      {timeOff.isSuccess && timeOff.data.length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma folga marcada.</p> : null}
      {timeOff.isSuccess && timeOff.data.length > 0 ? (
        <ul aria-label="Folgas marcadas" className="space-y-2">
          {timeOff.data.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2 text-sm">
              <span className="break-words">{describe(item)}{item.reason ? ` · ${item.reason}` : ""}</span>
              {canEdit ? <Button type="button" size="sm" variant="ghost" disabled={remove.isPending} aria-label={`Remover a folga de ${describe(item)}`} onClick={() => void drop(item)}>Remover</Button> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {canEdit ? (
        <div className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-3">
          <Field label="Início da folga">
            <Input type="datetime-local" value={startsAt} onChange={(event) => setStartsAt(event.target.value)} />
          </Field>
          <Field label="Fim da folga">
            <Input type="datetime-local" value={endsAt} onChange={(event) => setEndsAt(event.target.value)} />
          </Field>
          <Field label="Motivo (opcional)">
            <Input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
          </Field>
          <div className="sm:col-span-3">
            <Button type="button" variant="outline" disabled={!valid || add.isPending} aria-busy={add.isPending} onClick={() => void submit()}>Incluir folga</Button>
          </div>
        </div>
      ) : null}
      {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-2 text-sm">{problem}</p> : null}
    </section>
  );
}
