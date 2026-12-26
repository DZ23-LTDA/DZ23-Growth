import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { useMemo, useState, type KeyboardEvent } from "react";
import { Link, useSearchParams } from "react-router";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { AgendaList, WeekGrid } from "@/features/appointments/AgendaGrid";
import {
  AGENDA_SETTINGS_PATH,
  addDays,
  appointmentErrorInfo,
  dayOf,
  longDayLabel,
  startOfDayIso,
  weekOf,
  type Appointment,
  type Professional,
} from "@/features/appointments/api";
import { AgendaZoneNotice } from "@/features/appointments/AgendaZoneNotice";
import { AppointmentDetailDialog, AppointmentDialog, type NewAppointmentSeed } from "@/features/appointments/AppointmentDialog";
import { useAgendaScope, useAppointment, useAppointments, useProfessionals } from "@/features/appointments/hooks";
import { ProfessionalColumns } from "@/features/appointments/ProfessionalColumns";
import { RECORD_PARAM, useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import { useBusinessDay } from "@/hooks/useBusinessDay";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useHolidays } from "@/services/hooks/useHolidays";
import { isHoliday } from "@/services/public-apis/holidays.service";

type View = "dia" | "semana";
const NO_APPOINTMENTS: readonly Appointment[] = [];
const NO_PROFESSIONALS: readonly Professional[] = [];
const SELECT_CLASS = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";
const FORBIDDEN = "O seu perfil de acesso não inclui a agenda. Peça acesso a quem administra a empresa.";

/**
 * F5-E6 — Agenda sobre a agenda tipada (`/api/appointments`, F5-E2):
 * - dia: uma coluna por profissional; semana: os 7 dias de UM profissional; celular (abaixo de 640 px): lista por dia;
 * - criar e arrastar (remarcar) só oferecem os horários livres do servidor; conflito do servidor aparece no próprio horário, com o
 *   nome de quem já tem atendimento;
 * - "só os seus" (técnico, vendedor) vê só a própria coluna;
 * - agendamento ligado à OS abre a OS; expediente e folgas ficam em Configurações › Agenda;
 * - teclado: na área da agenda, ← e → mudam o dia (na semana, a semana inteira);
 * - FUSO-3: o dia, o período pedido e as horas são os da EMPRESA; sem o fuso lido a agenda não abre num dia chutado;
 * - `?registro=<id>` de fora do período carregado busca o agendamento pelo id e vai ao dia dele (F5-O8, P-E6-c).
 */
export function CalendarPage() {
  usePageTitle("Agenda");
  const { can, status: accessStatus } = useAccess();
  const canView = can("calendar", "view");
  const canCreate = can("calendar", "create");
  const canEdit = can("calendar", "edit");
  const wide = useWideLayout();
  const { ownOnly, me, myName } = useAgendaScope();

  const businessDay = useBusinessDay();
  const companyZone = businessDay.timeZone;
  const zoneReady = businessDay.state === "ready";
  const today = businessDay.today;
  // Sem escolha, a agenda acompanha o dia da empresa (vira sozinha à meia-noite). A data de reserva nunca é pedida nem mostrada.
  const [chosenDate, setDate] = useState<string | null>(null);
  const date = chosenDate ?? (today || "1970-01-01");
  const [view, setView] = useState<View>("dia");
  const [weekChoice, setWeekChoice] = useState("");
  const [creating, setCreating] = useState<NewAppointmentSeed | null>(null);
  const [opened, setOpened] = useState<Appointment | null>(null);
  const [moving, setMoving] = useState<{ appointment: Appointment; date: string } | null>(null);

  const professionalsQuery = useProfessionals(canView && !ownOnly);
  const fromServer = professionalsQuery.data ?? NO_PROFESSIONALS;
  const team: readonly Professional[] = useMemo(
    () => (ownOnly ? (me ? [{ id: me, name: myName?.trim() || "Você" }] : NO_PROFESSIONALS) : fromServer),
    [ownOnly, me, myName, fromServer],
  );
  const weekMember = ownOnly ? me ?? "" : weekChoice || team[0]?.id || "";

  const days = view === "semana" ? weekOf(date) : [date];
  const first = days[0]!;
  const last = days[days.length - 1]!;
  const params = {
    from: startOfDayIso(first, companyZone),
    to: startOfDayIso(addDays(last, 1), companyZone),
    ...(view === "semana" && weekMember ? { professionalMemberId: weekMember } : ownOnly && me ? { professionalMemberId: me } : {}),
  };
  const query = useAppointments(params, canView && zoneReady);
  const appointments = query.data ?? NO_APPOINTMENTS;

  const names = useMemo(() => new Map(team.map((item) => [item.id, item.name])), [team]);
  const nameOf = (memberId: string): string => names.get(memberId) ?? (memberId === me ? myName?.trim() || "Você" : "Profissional");
  // Colunas do dia: a equipe do servidor e, se faltar alguém (lista falhou), quem tem agendamento no dia.
  const columns: Professional[] = [...team];
  if (!ownOnly) {
    for (const item of appointments) {
      if (!columns.some((member) => member.id === item.professionalMemberId)) columns.push({ id: item.professionalMemberId, name: nameOf(item.professionalMemberId) });
    }
  }

  const holidays = useHolidays(chosenDate ?? today ? Number(date.slice(0, 4)) : null);
  const holiday = isHoliday(date, holidays.data ?? []);

  const openNew = (seed?: Partial<NewAppointmentSeed>) => setCreating({ date, ...seed });

  // P-E6-c: `?registro=` fora do período carregado — busca pelo id; achado, a agenda vai ao dia dele e abre o detalhe. Erro
  // (404 inexistente/de outra empresa/alheio, 403) vira o mesmo "Não encontramos" de sempre, sem revelar nada.
  const [searchParams] = useSearchParams();
  const wantedId = searchParams.get(RECORD_PARAM);
  const wantedInList = wantedId !== null && appointments.some((item) => item.id === wantedId);
  const lookupNeeded = wantedId !== null && query.isSuccess && !query.isPlaceholderData && !wantedInList;
  const lookup = useAppointment(wantedId, canView && lookupNeeded);
  const recordsForUrl = useMemo(
    () => (lookup.data && !appointments.some((item) => item.id === lookup.data.id) ? [...appointments, lookup.data] : appointments),
    [appointments, lookup.data],
  );
  useRecordFromUrl({
    records: recordsForUrl,
    ready: query.isSuccess && !query.isPlaceholderData && (!lookupNeeded || lookup.isSuccess || lookup.isError),
    onOpen: (appointment) => {
      const day = dayOf(appointment.startsAt, companyZone);
      if (!days.includes(day)) setDate(day);
      if (view === "semana" && !ownOnly) setWeekChoice(appointment.professionalMemberId);
      setOpened(appointment);
    },
    onCreate: () => openNew(),
    createResource: "calendar",
  });

  // G-26: na semana, as setas (botões e teclado) andam uma semana inteira.
  const step = view === "semana" ? 7 : 1;
  const move = (direction: 1 | -1) => setDate(addDays(date, direction * step));
  const onKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "ArrowLeft") { event.preventDefault(); move(-1); }
    if (event.key === "ArrowRight") { event.preventDefault(); move(1); }
  };

  const findAppointment = (id: string) => appointments.find((item) => item.id === id) ?? null;
  const startMove = (appointment: Appointment | null, targetDate: string) => {
    if (!appointment) return;
    setOpened(null);
    setMoving({ appointment, date: targetDate });
  };
  const dropOnProfessional = (id: string, professionalMemberId: string) => {
    const appointment = findAppointment(id);
    if (!appointment) return;
    if (appointment.professionalMemberId !== professionalMemberId) {
      toast.error("O agendamento continua com o mesmo profissional.", { description: "Para trocar o profissional, cancele este e crie um novo na coluna certa." });
      return;
    }
    startMove(appointment, date);
  };

  const header = (
    <PageHeader
      title="Agenda"
      description="Agenda da equipe por profissional, com os horários livres de cada um e as ordens de serviço agendadas."
      actions={(
        <>
          <Button asChild variant="outline"><Link to={AGENDA_SETTINGS_PATH}>Expediente e folgas</Link></Button>
          {canCreate ? <Button type="button" onClick={() => openNew()}><Plus className="mr-1 size-4" aria-hidden="true" />Novo agendamento</Button> : null}
        </>
      )}
    />
  );

  if (accessStatus === "loading") return <div className="space-y-4">{header}<ScreenState kind="loading" title="Conferindo o seu acesso…" /></div>;
  if (!canView) return <div className="space-y-4">{header}<ScreenState kind="forbidden" headingLevel="h2" description={FORBIDDEN} /></div>;

  if (businessDay.state === "loading") return <div className="space-y-4">{header}<ScreenState kind="loading" title="Carregando a agenda…" /></div>;
  if (companyZone === null) {
    return (
      <div className="space-y-4">
        {header}
        <ScreenState
          kind="error"
          headingLevel="h2"
          title="Não foi possível ler o fuso horário da empresa"
          description="Sem ele, a agenda mostraria os compromissos na hora errada."
          action={{ label: "Tentar de novo", onClick: businessDay.retry }}
        />
      </div>
    );
  }

  const body = () => {
    const teamLoading = !ownOnly && professionalsQuery.isPending && professionalsQuery.fetchStatus === "fetching";
    if (query.isPending || (teamLoading && !query.isError)) return <ScreenState kind="loading" title="Carregando a agenda…" />;
    if (query.isError) {
      const info = appointmentErrorInfo(query.error);
      return info.forbidden
        ? <ScreenState kind="forbidden" headingLevel="h2" description={FORBIDDEN} />
        : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar a agenda" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
    }
    if (appointments.length === 0 && columns.length === 0 && !ownOnly && professionalsQuery.isError) {
      // G-29: sem agendamento e sem a equipe (erro de rede ou do servidor) não é "agenda vazia".
      return (
        <ScreenState
          kind="error"
          headingLevel="h2"
          title="Não foi possível carregar a equipe"
          description={appointmentErrorInfo(professionalsQuery.error, "Não foi possível carregar a equipe da agenda.").message}
          action={{ label: "Tentar de novo", onClick: () => void professionalsQuery.refetch() }}
        />
      );
    }
    if (appointments.length === 0 && columns.length === 0) {
      return (
        <ScreenState
          kind="empty"
          headingLevel="h2"
          title="Nenhum agendamento ainda"
          description="Marque o primeiro atendimento da equipe. Cadastre o expediente de cada profissional para a agenda oferecer só os horários livres."
          action={canCreate ? { label: "Novo agendamento", onClick: () => openNew() } : { label: "Ver expediente e folgas", to: AGENDA_SETTINGS_PATH }}
        />
      );
    }
    if (!wide) return <AgendaList days={days} appointments={appointments} nameOf={nameOf} onOpen={setOpened} />;
    if (view === "semana") {
      return (
        <WeekGrid
          days={days}
          today={today}
          appointments={appointments}
          onOpen={setOpened}
          onCreate={canCreate ? (day) => openNew({ date: day, professionalMemberId: weekMember }) : null}
          onDropOnDay={canEdit ? (id, day) => startMove(findAppointment(id), day) : null}
        />
      );
    }
    return (
      <ProfessionalColumns
        date={date}
        professionals={columns}
        appointments={appointments}
        onOpen={setOpened}
        onCreate={canCreate ? (memberId) => openNew({ professionalMemberId: memberId }) : null}
        onDropOnProfessional={canEdit ? dropOnProfessional : null}
      />
    );
  };

  const pressed = (on: boolean) => (on ? "default" : "outline");
  const period = view === "semana" ? `Semana de ${longDayLabel(first)} a ${longDayLabel(last)}` : longDayLabel(date);

  return (
    <div className="space-y-4">
      {header}
      <AgendaZoneNotice timeZone={companyZone} />

      <div role="toolbar" aria-label="Período da agenda" className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Visão" className="flex gap-1">
          <Button type="button" size="sm" variant={pressed(view === "dia")} aria-pressed={view === "dia"} onClick={() => setView("dia")}>Dia</Button>
          <Button type="button" size="sm" variant={pressed(view === "semana")} aria-pressed={view === "semana"} onClick={() => setView("semana")}>Semana</Button>
        </div>
        <Button type="button" size="sm" variant="outline" aria-label={view === "semana" ? "Semana anterior" : "Dia anterior"} onClick={() => move(-1)}><ChevronLeft className="size-4" aria-hidden="true" /></Button>
        <Button type="button" size="sm" variant="outline" onClick={() => setDate(null)}>Hoje</Button>
        <Button type="button" size="sm" variant="outline" aria-label={view === "semana" ? "Próxima semana" : "Próximo dia"} onClick={() => move(1)}><ChevronRight className="size-4" aria-hidden="true" /></Button>
        {view === "semana" && !ownOnly && team.length > 0 ? (
          <div className="w-full sm:w-56">
            <Field label="Profissional da semana" id="agenda-semana-profissional" labelClassName="sr-only">
              <select id="agenda-semana-profissional" className={SELECT_CLASS} value={weekMember} onChange={(event) => setWeekChoice(event.target.value)}>
                {team.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </Field>
          </div>
        ) : null}
      </div>

      <section
        aria-label="Agenda"
        aria-describedby="agenda-teclado"
        tabIndex={0}
        onKeyDown={onKey}
        className="space-y-3 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 aria-live="polite" className="text-lg font-semibold">{period}</h2>
          {holiday ? <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-900">{`Feriado: ${holiday.name}`}</span> : null}
        </div>
        <p id="agenda-teclado" className="sr-only">{view === "semana" ? "Use as setas para a esquerda e para a direita para mudar a semana." : "Use as setas para a esquerda e para a direita para mudar o dia."}</p>
        {!ownOnly && professionalsQuery.isError ? (
          <p role="status" className="text-sm text-muted-foreground">Não foi possível carregar os nomes da equipe; a agenda mostra os agendamentos mesmo assim.</p>
        ) : null}
        {body()}
      </section>

      <AppointmentDialog
        open={creating !== null}
        onOpenChange={(open) => { if (!open) setCreating(null); }}
        seed={creating ?? { date }}
        professionals={team}
        professionalsLoading={!ownOnly && professionalsQuery.isPending}
        professionalsError={!ownOnly && professionalsQuery.isError}
        ownOnly={ownOnly}
        me={me}
        nameOf={nameOf}
      />
      <AppointmentDialog
        open={moving !== null}
        onOpenChange={(open) => { if (!open) setMoving(null); }}
        appointment={moving?.appointment ?? null}
        seed={{ date: moving?.date ?? date }}
        professionals={team}
        professionalsLoading={false}
        professionalsError={false}
        ownOnly={ownOnly}
        me={me}
        nameOf={nameOf}
      />
      <AppointmentDetailDialog
        appointment={opened}
        onOpenChange={(open) => { if (!open) setOpened(null); }}
        professionalName={opened ? nameOf(opened.professionalMemberId) : ""}
        canEdit={canEdit}
        onReschedule={(appointment) => startMove(appointment, dayOf(appointment.startsAt, companyZone))}
      />
    </div>
  );
}
