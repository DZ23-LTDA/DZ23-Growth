import type { DragEvent } from "react";
import { Link } from "react-router";

import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { BLOCKING_STATUSES, STATUS_LABELS, brasiliaRange, dayLabel, dayOf, longDayLabel, serviceOrderPath, timeBr, type Appointment } from "./api";
import { DRAG_TYPE, useDropTarget } from "./hooks";

const STATUS_CLASS: Record<Appointment["status"], string> = {
  agendado: "border-l-primary",
  confirmado: "border-l-emerald-600",
  concluido: "border-l-sky-600 opacity-80",
  cancelado: "border-l-muted-foreground opacity-70 line-through",
  faltou: "border-l-amber-600 opacity-80",
};

export interface CardProps {
  appointment: Appointment;
  /** Mostrar o nome do profissional (lista do celular e visão semanal não precisam; a lista sim). */
  professionalName?: string;
  onOpen: (appointment: Appointment) => void;
  /** Arrastar para outro dia/horário (só agendado/confirmado e com permissão de editar). */
  draggable: boolean;
}

/** Um agendamento: hora da empresa (fora de Brasília, também a de Brasília), título, estado e, se houver, a OS ligada. */
export function AppointmentCard({ appointment, professionalName, onOpen, draggable }: CardProps) {
  const companyZone = useCompanyZone();
  const canDrag = draggable && BLOCKING_STATUSES.includes(appointment.status);
  const onDragStart = (event: DragEvent<HTMLElement>) => {
    event.dataTransfer.setData(DRAG_TYPE, appointment.id);
    event.dataTransfer.setData("text/plain", appointment.id);
    event.dataTransfer.effectAllowed = "move";
  };
  const time = `${timeBr(appointment.startsAt, companyZone)} às ${timeBr(appointment.endsAt, companyZone)}`;
  const brasilia = brasiliaRange(appointment.startsAt, appointment.endsAt, companyZone);
  return (
    <article
      aria-label={`${time} — ${appointment.title}`}
      draggable={canDrag}
      onDragStart={canDrag ? onDragStart : undefined}
      data-appointment-id={appointment.id}
      className={cn("space-y-1 rounded-md border border-border border-l-4 bg-card p-2 text-sm", STATUS_CLASS[appointment.status])}
    >
      <button
        type="button"
        className="block w-full rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => onOpen(appointment)}
      >
        <span className="block text-xs font-medium tabular-nums text-muted-foreground">{time}</span>
        {brasilia ? <span className="block text-xs tabular-nums text-muted-foreground">{`${brasilia} em Brasília`}</span> : null}
        <span className="block break-words font-medium">{appointment.title}</span>
        {professionalName ? <span className="block text-xs text-muted-foreground">{professionalName}</span> : null}
        <span className="block text-xs text-muted-foreground">{STATUS_LABELS[appointment.status]}</span>
      </button>
      {appointment.serviceOrderId ? (
        <Link
          to={serviceOrderPath(appointment.serviceOrderId)}
          className="inline-flex min-h-9 items-center text-xs font-medium text-primary underline underline-offset-4 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {`Abrir a OS de ${appointment.title}`}
        </Link>
      ) : null}
    </article>
  );
}

const byStart = (a: Appointment, b: Appointment) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id);

export interface WeekGridProps {
  days: readonly string[];
  today: string;
  appointments: readonly Appointment[];
  onOpen: (appointment: Appointment) => void;
  onCreate: ((date: string) => void) | null;
  /** Soltar um agendamento num dia → remarcar (abre os horários livres daquele dia). */
  onDropOnDay: ((appointmentId: string, date: string) => void) | null;
}

/** F5-E6 — visão semanal de UM profissional: um dia por coluna. */
export function WeekGrid({ days, today, appointments, onOpen, onCreate, onDropOnDay }: WeekGridProps) {
  const companyZone = useCompanyZone();
  return (
    <div className="grid gap-2 md:grid-cols-7">
      {days.map((date) => (
        <DayColumn
          key={date}
          date={date}
          today={date === today}
          appointments={appointments.filter((item) => dayOf(item.startsAt, companyZone) === date).sort(byStart)}
          onOpen={onOpen}
          onCreate={onCreate}
          onDropOnDay={onDropOnDay}
        />
      ))}
    </div>
  );
}

function DayColumn({ date, today, appointments, onOpen, onCreate, onDropOnDay }: Omit<WeekGridProps, "days" | "today" | "appointments"> & { date: string; today: boolean; appointments: Appointment[] }) {
  const drop = useDropTarget((id) => onDropOnDay?.(id, date), onDropOnDay !== null);
  return (
    <section
      aria-label={longDayLabel(date)}
      {...drop.handlers}
      className={cn("min-h-32 space-y-2 rounded-lg border border-border p-2", today && "border-primary", drop.over && "bg-primary/5")}
    >
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{dayLabel(date)}{today ? " · hoje" : ""}</h3>
      {appointments.length === 0 ? <p className="text-xs text-muted-foreground">Livre</p> : null}
      <ul className="space-y-2">
        {appointments.map((item) => <li key={item.id}><AppointmentCard appointment={item} onOpen={onOpen} draggable={onDropOnDay !== null} /></li>)}
      </ul>
      {onCreate ? <Button type="button" size="sm" variant="ghost" className="w-full" aria-label={`Agendar em ${longDayLabel(date)}`} onClick={() => onCreate(date)}>+ Agendar</Button> : null}
    </section>
  );
}

export interface AgendaListProps {
  days: readonly string[];
  appointments: readonly Appointment[];
  nameOf: (memberId: string) => string;
  onOpen: (appointment: Appointment) => void;
}

/** F5-E6 — celular (abaixo de 640 px): a mesma agenda em lista, por dia, sem rolagem lateral. */
export function AgendaList({ days, appointments, nameOf, onOpen }: AgendaListProps) {
  const companyZone = useCompanyZone();
  return (
    <ul aria-label="Agenda" className="space-y-4">
      {days.map((date) => {
        const items = appointments.filter((item) => dayOf(item.startsAt, companyZone) === date).sort(byStart);
        return (
          <li key={date} className="space-y-2">
            <h3 className="text-sm font-semibold">{longDayLabel(date)}</h3>
            {items.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nenhum agendamento neste dia.</p>
            ) : (
              <ul className="space-y-2">
                {items.map((item) => (
                  <li key={item.id}><AppointmentCard appointment={item} professionalName={nameOf(item.professionalMemberId)} onOpen={onOpen} draggable={false} /></li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}
