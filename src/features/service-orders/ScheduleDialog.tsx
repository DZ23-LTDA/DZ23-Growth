import { Loader2 } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { serviceOrderErrorInfo, type ServiceOrder, type ServiceOrderErrorInfo } from "./api";
import { dateTimeBr, localToIso } from "./format";
import { useScheduleServiceOrder } from "./hooks";
import { ErrorNote } from "./ErrorNote";
import { AGENDA_PATH } from "./labels";
import { TechnicianSelect } from "./TechnicianSelect";

export interface ScheduleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  order: Pick<ServiceOrder, "id" | "number" | "technicianMemberId" | "technicianName">;
}

/**
 * F5-E5 — agendar a OS na agenda do técnico. O servidor cria (ou remarca) o agendamento, põe o técnico na OS e passa a OS para
 * "agendada". Horário ocupado → 409 com o nome de quem já tem atendimento; fora do expediente → 422, e a pessoa decide se agenda
 * mesmo assim (`allowOutsideHours`). A chave de repetição nasce com o pedido.
 */
export function ScheduleDialog({ open, onOpenChange, order }: ScheduleDialogProps) {
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Agendar a OS</DialogTitle>
          <DialogDescription>{`Escolha o técnico, o dia e a hora da ${order.number}. O horário precisa estar livre na agenda dele.`}</DialogDescription>
        </DialogHeader>
        <ScheduleBody order={order} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function ScheduleBody({ order, onClose }: { order: ScheduleDialogProps["order"]; onClose: () => void }) {
  const companyZone = useCompanyZone();
  const schedule = useScheduleServiceOrder(order.id);
  const [keeper] = useState(() => createIdempotencyKeeper("agendar-os"));
  const [technician, setTechnician] = useState(order.technicianMemberId ?? "");
  const [startsAt, setStartsAt] = useState("");
  const [duration, setDuration] = useState("60");
  const [problem, setProblem] = useState<ServiceOrderErrorInfo | null>(null);
  const [scheduledAt, setScheduledAt] = useState<string | null>(null);

  const minutes = /^\d{1,4}$/u.test(duration.trim()) ? Number(duration.trim()) : null;
  const instant = localToIso(startsAt, companyZone);
  const valid = technician !== "" && instant !== null && minutes !== null && minutes >= 5 && minutes <= 1440;

  const submit = async (allowOutsideHours: boolean) => {
    if (!valid || schedule.isPending || instant === null || minutes === null) return;
    setProblem(null);
    try {
      const result = await schedule.mutateAsync({
        professionalMemberId: technician, startsAt: instant, durationMin: minutes,
        ...(allowOutsideHours ? { allowOutsideHours: true } : {}),
        idempotencyKey: keeper.keyFor(`${technician}|${instant}|${minutes}|${allowOutsideHours}`),
      });
      setScheduledAt(result.appointment?.startsAt ?? instant);
    } catch (error) {
      setProblem(serviceOrderErrorInfo(error, "Não foi possível agendar. Tente de novo."));
    }
  };

  if (scheduledAt) {
    return (
      <>
        <p role="status" className="rounded-md border border-border bg-muted/40 p-3 text-sm">{`OS agendada para ${dateTimeBr(scheduledAt, companyZone)}.`}</p>
        <DialogFooter>
          <Button asChild variant="outline"><Link to={AGENDA_PATH}>Abrir a agenda</Link></Button>
          <Button type="button" onClick={onClose}>Fechar</Button>
        </DialogFooter>
      </>
    );
  }

  const outside = problem?.serverCode === "APPOINTMENT_OUTSIDE_WORKING_HOURS";

  return (
    <>
      <div className="space-y-3">
        <TechnicianSelect value={technician} onChange={setTechnician} emptyLabel="Escolha o técnico" currentName={order.technicianName ?? null} />
        <Field label="Data e hora">
          <Input type="datetime-local" value={startsAt} onChange={(event) => setStartsAt(event.target.value)} />
        </Field>
        <Field label="Duração (minutos)">
          <Input inputMode="numeric" value={duration} maxLength={4} onChange={(event) => setDuration(event.target.value)} />
        </Field>
        {problem ? (
          <ErrorNote>
            <p>{problem.message}</p>
            {outside ? <Button type="button" size="sm" variant="outline" disabled={schedule.isPending} onClick={() => void submit(true)}>Agendar mesmo assim</Button> : null}
          </ErrorNote>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        <Button type="button" disabled={!valid || schedule.isPending} aria-busy={schedule.isPending} onClick={() => void submit(false)}>
          {schedule.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          Agendar
        </Button>
      </DialogFooter>
    </>
  );
}
