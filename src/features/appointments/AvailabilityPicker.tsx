import { Loader2 } from "lucide-react";
import { useId } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";
import { timezoneOptionLabel } from "@/pages/settings/business-timezones";

import { appointmentErrorInfo, timeBr, type AvailabilitySlot } from "./api";
import { useAvailability } from "./hooks";

export interface AvailabilityPickerProps {
  professionalMemberId: string;
  /** AAAA-MM-DD (dia no fuso do expediente do profissional). */
  date: string;
  durationMin: number;
  /** Início do horário escolhido (instante ISO) ou `null`. */
  value: string | null;
  onChange: (slot: AvailabilitySlot) => void;
  /** Recusa do servidor para o horário escolhido (conflito, fora do expediente): aparece acima dos horários enquanto valer. */
  problem?: { message: string; action?: { label: string; onClick: () => void; disabled?: boolean } } | null;
  disabled?: boolean;
}

/**
 * F5-E6 — horários livres do profissional no dia, do servidor (`GET /api/appointments/availability`). A tela não tem campo de hora
 * livre: só dá para escolher um dos horários que o servidor devolveu. É sugestão — quem decide é o banco ao gravar; se ele
 * recusar, o motivo aparece acima dos horários (com o nome de quem já tem atendimento) e continua lá mesmo que, numa recarga, o
 * horário recusado saia da lista (G-32).
 */
export function AvailabilityPicker({ professionalMemberId, date, durationMin, value, onChange, problem = null, disabled = false }: AvailabilityPickerProps) {
  const companyZone = useCompanyZone();
  const titleId = useId();
  const ready = professionalMemberId !== "" && date !== "" && durationMin >= 5 && durationMin <= 1440;
  const availability = useAvailability(professionalMemberId, date, durationMin, ready);

  const reload = () => void availability.refetch();

  // G-32: o motivo da recusa fica acima da lista enquanto existir — o horário recusado pode sumir na recarga (outra pessoa o ocupou).
  const problemBox = problem ? (
    <div role="alert" className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-2 text-sm">
      <p>{problem.message}</p>
      <div className="flex flex-wrap gap-2">
        {problem.action ? (
          <Button type="button" size="sm" variant="outline" disabled={problem.action.disabled} onClick={problem.action.onClick}>{problem.action.label}</Button>
        ) : null}
        {ready ? <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={reload}>Ver os horários livres de novo</Button> : null}
      </div>
    </div>
  ) : null;

  const body = () => {
    if (!ready) return <p className="text-sm text-muted-foreground">Escolha o profissional, o dia e a duração para ver os horários livres.</p>;
    if (availability.isPending) {
      return (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          Carregando os horários livres…
        </p>
      );
    }
    if (availability.isError) {
      return (
        <div role="alert" className="space-y-2 text-sm">
          <p>{appointmentErrorInfo(availability.error, "Não foi possível carregar os horários livres.").message}</p>
          <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={reload}>Tentar de novo</Button>
        </div>
      );
    }
    const slots = availability.data.slots;
    if (slots.length === 0) {
      return <p className="text-sm text-muted-foreground">Nenhum horário livre neste dia para esta duração. Escolha outro dia, outra duração ou outro profissional.</p>;
    }
    return (
      <>
        {!availability.data.workingHoursConfigured ? (
          <p className="text-xs text-muted-foreground">Este profissional ainda não tem expediente cadastrado: aparecem os horários livres do dia inteiro.</p>
        ) : null}
        {availability.data.timeZone !== null && slots[0] && timeBr(slots[0].startsAt, availability.data.timeZone) !== timeBr(slots[0].startsAt, companyZone) ? (
          <p className="text-xs text-muted-foreground">{`O expediente deste profissional está no fuso ${timezoneOptionLabel(availability.data.timeZone)}. As horas abaixo são as da empresa.`}</p>
        ) : null}
        <ul aria-labelledby={titleId} className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {slots.map((slot) => {
            const selected = slot.startsAt === value;
            const label = `${timeBr(slot.startsAt, companyZone)} às ${timeBr(slot.endsAt, companyZone)}`;
            return (
              <li key={slot.startsAt}>
                <Button
                  type="button"
                  size="sm"
                  variant={selected ? "default" : "outline"}
                  aria-pressed={selected}
                  disabled={disabled}
                  className="min-h-11 w-full tabular-nums"
                  onClick={() => onChange(slot)}
                >
                  {label}
                </Button>
              </li>
            );
          })}
        </ul>
      </>
    );
  };

  return (
    <section aria-labelledby={titleId} className="space-y-2">
      <h3 id={titleId} className="text-sm font-medium">Horários livres</h3>
      {problemBox}
      {body()}
    </section>
  );
}
