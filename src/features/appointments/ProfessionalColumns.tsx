import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { dayOf, type Appointment, type Professional } from "./api";
import { AppointmentCard } from "./AgendaGrid";
import { useDropTarget } from "./hooks";

export interface ProfessionalColumnsProps {
  date: string;
  /** Colunas, na ordem do servidor ("só os seus": só a da própria pessoa). */
  professionals: readonly Professional[];
  appointments: readonly Appointment[];
  onOpen: (appointment: Appointment) => void;
  onCreate: ((professionalMemberId: string) => void) | null;
  /** Soltar um agendamento na coluna do MESMO profissional → remarcar neste dia (o servidor não troca o profissional). */
  onDropOnProfessional: ((appointmentId: string, professionalMemberId: string) => void) | null;
}

const byStart = (a: Appointment, b: Appointment) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id);

/** F5-E6 — visão do dia: uma coluna por profissional, com os agendamentos dele em ordem de horário (fuso da empresa). */
export function ProfessionalColumns({ date, professionals, appointments, onOpen, onCreate, onDropOnProfessional }: ProfessionalColumnsProps) {
  const companyZone = useCompanyZone();
  return (
    <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${Math.max(1, Math.min(professionals.length, 6))}, minmax(0, 1fr))` }}>
      {professionals.map((professional) => (
        <Column
          key={professional.id}
          professional={professional}
          appointments={appointments.filter((item) => item.professionalMemberId === professional.id && dayOf(item.startsAt, companyZone) === date).sort(byStart)}
          onOpen={onOpen}
          onCreate={onCreate}
          onDropOnProfessional={onDropOnProfessional}
        />
      ))}
    </div>
  );
}

function Column({ professional, appointments, onOpen, onCreate, onDropOnProfessional }: Omit<ProfessionalColumnsProps, "date" | "professionals" | "appointments"> & { professional: Professional; appointments: Appointment[] }) {
  const drop = useDropTarget((id) => onDropOnProfessional?.(id, professional.id), onDropOnProfessional !== null);
  return (
    <section aria-label={`Agenda de ${professional.name}`} {...drop.handlers} className={cn("min-h-40 min-w-0 space-y-2 rounded-lg border border-border p-2", drop.over && "bg-primary/5")}>
      <h3 className="truncate text-sm font-semibold" title={professional.name}>{professional.name}</h3>
      {appointments.length === 0 ? <p className="text-xs text-muted-foreground">Nenhum agendamento neste dia.</p> : null}
      <ul className="space-y-2">
        {appointments.map((item) => <li key={item.id}><AppointmentCard appointment={item} onOpen={onOpen} draggable={onDropOnProfessional !== null} /></li>)}
      </ul>
      {onCreate ? (
        <Button type="button" size="sm" variant="ghost" className="w-full" aria-label={`Agendar para ${professional.name}`} onClick={() => onCreate(professional.id)}>+ Agendar</Button>
      ) : null}
    </section>
  );
}
