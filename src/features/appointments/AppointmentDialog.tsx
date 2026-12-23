import { Loader2 } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { RestrictedField } from "@/features/access/Restricted";
import { RESTRICTED } from "@/features/access/restricted-text";
import { useAccess } from "@/features/access/useAccess";
import { createOpportunity } from "@/features/crm/api";
import { useEffectiveModuleActiveMap } from "@/features/modules/workspaceModulesApi";
import { getParty } from "@/features/parties/api";
import { useCreateTask } from "@/services/hooks";
import { useWhatsAppChannelPreferenceStore } from "@/stores/whatsappChannelPreferenceStore";
import { useWhatsappStore } from "@/stores/whatsappStore";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { DraftFormGuard, DraftRestoredNotice } from "@/features/drafts/DraftFormGuard";
import { useDraftForm } from "@/features/drafts/useDraftForm";
import { SearchPicker } from "@/features/sales/SearchPicker";
import { createIdempotencyKeeper } from "@/lib/idempotency";
import type { InstantZone } from "@/lib/instante";

import {
  APPOINTMENT_TYPES,
  BLOCKING_STATUSES,
  STATUS_LABELS,
  TEAM_SETTINGS_PATH,
  TYPE_LABELS,
  appointmentErrorInfo,
  brasiliaRange,
  conflictText,
  dayOf,
  longDayLabel,
  opportunityPath,
  serviceOrderPath,
  timeBr,
  type Appointment,
  type AppointmentErrorInfo,
  type AppointmentStatus,
  type AppointmentType,
  type AvailabilitySlot,
  type Professional,
} from "./api";
import { AvailabilityPicker } from "./AvailabilityPicker";
import {
  useAgendaCustomerOptions,
  useCreateAppointment,
  useCustomerNames,
  useLinkAppointmentOpportunity,
  useLinkedOpportunityTitle,
  useRescheduleAppointment,
  useSetAppointmentStatus,
} from "./hooks";

const SELECT_CLASS = "h-11 w-full rounded-md border border-input bg-background px-3 text-sm disabled:cursor-not-allowed disabled:opacity-60";

/** O que a tela já sabe ao abrir "Novo agendamento" (coluna, dia, OS). */
export interface NewAppointmentSeed {
  professionalMemberId?: string;
  date: string;
  serviceOrderId?: string | null;
}

export interface AppointmentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Sem `appointment`: cria. Com ele: remarca (o profissional não muda). */
  appointment?: Appointment | null;
  seed: NewAppointmentSeed;
  professionals: readonly Professional[];
  /** A lista de profissionais está carregando / falhou (a criação espera por ela, exceto "só os seus"). */
  professionalsLoading: boolean;
  professionalsError: boolean;
  /** "Só os seus": o profissional é sempre a própria pessoa. */
  ownOnly: boolean;
  me: string | null;
  nameOf: (memberId: string) => string;
}

interface DraftValues {
  title: string;
  professionalMemberId: string;
  type: AppointmentType;
  date: string;
  duration: string;
  notes: string;
}

function durationOf(text: string): number | null {
  return /^\d{1,4}$/u.test(text.trim()) ? Number(text.trim()) : null;
}

/** O problema que aparece no próprio horário escolhido (conflito com o nome; fora do expediente com "mesmo assim"). */
function slotProblem(info: AppointmentErrorInfo | null, name: string, retryOutside: (() => void) | null, busy: boolean, zone: InstantZone) {
  if (!info) return null;
  if (info.isConflict) return { message: `${conflictText(name, info.conflict, zone)} Escolha outro horário livre.` };
  if (info.outsideHours && retryOutside) return { message: info.message, action: { label: "Agendar mesmo assim", onClick: retryOutside, disabled: busy } };
  return null;
}

/**
 * F5-E6 — criar ou remarcar um agendamento. O horário só sai da lista de horários livres do servidor; a gravação manda a chave de
 * repetição (a mesma enquanto o pedido não muda). Horário recusado pelo servidor → o motivo aparece no próprio horário ("Lucas já
 * tem atendimento das 09:00 às 10:00"); fora do expediente → a pessoa decide ("Agendar mesmo assim").
 */
export function AppointmentDialog(props: AppointmentDialogProps) {
  if (!props.open) return null;
  return <AppointmentDialogBody {...props} />;
}

function AppointmentDialogBody({ onOpenChange, appointment = null, seed, professionals, professionalsLoading, professionalsError, ownOnly, me, nameOf }: AppointmentDialogProps) {
  const companyZone = useCompanyZone();
  const canPickCustomer = useAccess().can("customers");
  const rescheduling = appointment !== null;
  const create = useCreateAppointment();
  const reschedule = useRescheduleAppointment();
  const pending = create.isPending || reschedule.isPending;
  const [keeper] = useState(() => createIdempotencyKeeper(rescheduling ? "agenda-remarcar" : "agenda-criar"));

  const initial = useMemo<DraftValues>(() => ({
    title: appointment?.title ?? "",
    professionalMemberId: appointment?.professionalMemberId ?? (ownOnly ? me ?? "" : seed.professionalMemberId ?? ""),
    type: appointment?.type ?? (seed.serviceOrderId ? "servico" : "reuniao"),
    date: seed.date,
    duration: String(appointment?.durationMin ?? 60),
    notes: appointment?.notes ?? "",
  }), [appointment, ownOnly, me, seed]);
  // G-31: o rascunho do novo agendamento é por dia, profissional e OS — um rascunho esquecido não reabre por cima de outro horário.
  const newKey = `agenda:novo:${seed.date}:${ownOnly ? me ?? "" : seed.professionalMemberId ?? ""}:${seed.serviceOrderId ?? ""}`;
  const draft = useDraftForm<DraftValues>({ formKey: rescheduling ? `agenda:remarcar:${appointment.id}` : newKey, initial, active: true });
  const form = draft.values;
  const set = (patch: Partial<DraftValues>) => {
    draft.setValues({ ...form, ...patch });
    setSlot(null);
    setProblem(null);
  };

  const [slot, setSlot] = useState<AvailabilitySlot | null>(null);
  const [problem, setProblem] = useState<AppointmentErrorInfo | null>(null);
  const [customerId, setCustomerId] = useState<string | null>(appointment?.customerPartyId ?? null);
  const [customerText, setCustomerText] = useState("");

  const minutes = durationOf(form.duration);
  // Sem escolha ainda: o primeiro da lista do servidor (a lista pode chegar depois de o diálogo abrir).
  const professionalId = form.professionalMemberId || (ownOnly ? me ?? "" : professionals[0]?.id ?? "");
  const professionalName = nameOf(professionalId);
  const teamMissing = !rescheduling && !ownOnly && !professionalsLoading && professionals.length === 0;
  const valid = slot !== null && minutes !== null && minutes >= 5 && minutes <= 1440 && professionalId !== "" && (rescheduling || form.title.trim() !== "");

  const close = () => draft.requestClose(() => onOpenChange(false));

  const submit = async (allowOutsideHours: boolean) => {
    if (!valid || pending || slot === null || minutes === null) return;
    setProblem(null);
    try {
      if (appointment) {
        const fingerprint = `${appointment.id}|${slot.startsAt}|${minutes}|${appointment.version}|${allowOutsideHours}`;
        await reschedule.mutateAsync({
          id: appointment.id,
          body: {
            startsAt: slot.startsAt, durationMin: minutes, expectedVersion: appointment.version,
            ...(allowOutsideHours ? { allowOutsideHours: true } : {}), idempotencyKey: keeper.keyFor(fingerprint),
          },
        });
        toast.success(`Agendamento remarcado para ${timeBr(slot.startsAt, companyZone)}.`);
      } else {
        const body = {
          professionalMemberId: professionalId,
          startsAt: slot.startsAt,
          durationMin: minutes,
          type: form.type,
          title: form.title.trim(),
          ...(form.notes.trim() ? { notes: form.notes.trim() } : {}),
          ...(customerId ? { customerPartyId: customerId } : {}),
          ...(seed.serviceOrderId ? { serviceOrderId: seed.serviceOrderId } : {}),
          ...(allowOutsideHours ? { allowOutsideHours: true } : {}),
        };
        await create.mutateAsync({ body, idempotencyKey: keeper.keyFor(JSON.stringify(body)) });
        toast.success("Agendamento criado.");
      }
      keeper.reset();
      draft.clearOnSave();
      onOpenChange(false);
    } catch (error) {
      setProblem(appointmentErrorInfo(error, "Não foi possível gravar o agendamento. Tente de novo."));
    }
  };

  const onSlot = slotProblem(problem, professionalName, problem?.outsideHours ? () => void submit(true) : null, pending, companyZone);
  const generalProblem = problem && !onSlot ? problem : null;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{rescheduling ? "Remarcar agendamento" : "Novo agendamento"}</DialogTitle>
          <DialogDescription>
            {rescheduling
              ? `${appointment.title} — ${professionalName}. Escolha um dos horários livres.`
              : "Escolha o profissional, o dia e um dos horários livres. O horário precisa estar livre na agenda dele."}
          </DialogDescription>
        </DialogHeader>
        <DraftRestoredNotice form={draft} />

        <div className="space-y-4">
          {teamMissing ? (
            <Alert variant="destructive">
              <AlertTitle>{professionalsError ? "Não foi possível carregar a equipe" : "Cadastre um profissional primeiro"}</AlertTitle>
              <AlertDescription className="space-y-2">
                <p>{professionalsError ? "Atualize a página e tente de novo. Se continuar, confira a equipe da empresa." : "Todo agendamento precisa de uma pessoa ativa na empresa."}</p>
                <Button asChild size="sm" variant="outline"><Link to={TEAM_SETTINGS_PATH}>Abrir configurações da equipe</Link></Button>
              </AlertDescription>
            </Alert>
          ) : null}

          {!rescheduling ? (
            <Field label="Título">
              <Input value={form.title} maxLength={200} onChange={(event) => draft.setValues({ ...form, title: event.target.value })} />
            </Field>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Profissional" id="agenda-profissional">
              <select
                id="agenda-profissional"
                className={SELECT_CLASS}
                value={professionalId}
                disabled={rescheduling || ownOnly || professionalsLoading || professionals.length === 0}
                onChange={(event) => set({ professionalMemberId: event.target.value })}
              >
                {professionalId === "" ? <option value="">{professionalsLoading ? "Carregando a equipe…" : "Escolha o profissional"}</option> : null}
                {professionalId !== "" && !professionals.some((item) => item.id === professionalId) ? <option value={professionalId}>{professionalName}</option> : null}
                {professionals.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </Field>
            {!rescheduling ? (
              <Field label="Tipo" id="agenda-tipo">
                <select id="agenda-tipo" className={SELECT_CLASS} value={form.type} onChange={(event) => draft.setValues({ ...form, type: event.target.value as AppointmentType })}>
                  {APPOINTMENT_TYPES.map((type) => <option key={type} value={type}>{TYPE_LABELS[type]}</option>)}
                </select>
              </Field>
            ) : null}
            <Field label="Dia">
              <Input type="date" value={form.date} onChange={(event) => set({ date: event.target.value })} />
            </Field>
            <Field label="Duração (minutos)">
              <Input inputMode="numeric" maxLength={4} value={form.duration} onChange={(event) => set({ duration: event.target.value })} />
            </Field>
          </div>

          {rescheduling && appointment ? (
            <p className="text-sm text-muted-foreground">{`Hoje marcado para ${longDayLabel(dayOf(appointment.startsAt, companyZone))}, das ${timeBr(appointment.startsAt, companyZone)} às ${timeBr(appointment.endsAt, companyZone)}.`}</p>
          ) : null}

          <AvailabilityPicker
            professionalMemberId={professionalId}
            date={form.date}
            durationMin={minutes ?? 0}
            value={slot?.startsAt ?? null}
            onChange={(next) => { setSlot(next); setProblem(null); }}
            problem={onSlot}
            disabled={pending}
          />

          {!rescheduling ? (
            <>
              {canPickCustomer ? <SearchPicker
                label="Cliente (opcional)"
                value={customerText}
                chosen={customerId !== null}
                onChange={(text) => { setCustomerText(text); setCustomerId(null); }}
                useResults={useAgendaCustomerOptions}
                onPick={(option) => { setCustomerId(option.id); setCustomerText(option.label); }}
                listLabel="Clientes encontrados"
                placeholder="Digite o nome do cliente"
              /> : <RestrictedField label="Cliente (opcional)" what="você não vê os clientes; o agendamento pode ser salvo sem cliente" />}
              <Field label="Observações">
                <Textarea value={form.notes} maxLength={5000} onChange={(event) => draft.setValues({ ...form, notes: event.target.value })} />
              </Field>
            </>
          ) : null}

          {generalProblem ? (
            <div role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm">
              <p>{generalProblem.message}</p>
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={close}>Cancelar</Button>
          <Button type="button" disabled={!valid || pending || teamMissing} aria-busy={pending} onClick={() => void submit(false)}>
            {pending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            {rescheduling ? "Remarcar" : "Salvar"}
          </Button>
        </DialogFooter>
      </DialogContent>
      <DraftFormGuard form={draft} />
    </Dialog>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Detalhe do agendamento
 * ---------------------------------------------------------------------------------------------- */

export interface AppointmentDetailDialogProps {
  appointment: Appointment | null;
  onOpenChange: (open: boolean) => void;
  professionalName: string;
  canEdit: boolean;
  onReschedule: (appointment: Appointment) => void;
}

const NEXT_STATUSES: Record<AppointmentStatus, ReadonlyArray<{ status: AppointmentStatus; label: string }>> = {
  agendado: [{ status: "confirmado", label: "Marcar como confirmado" }, { status: "concluido", label: "Concluir" }, { status: "faltou", label: "Não compareceu" }, { status: "cancelado", label: "Cancelar agendamento" }],
  confirmado: [{ status: "concluido", label: "Concluir" }, { status: "faltou", label: "Não compareceu" }, { status: "cancelado", label: "Cancelar agendamento" }],
  concluido: [],
  cancelado: [],
  faltou: [],
};

/**
 * F5-E6 — o agendamento aberto: dia e hora (da empresa), profissional, cliente, a OS ligada (abre a OS), e as ações que o servidor
 * aceita — remarcar (só agendado/confirmado), mudar o estado (com a versão), confirmar pelo WhatsApp, criar tarefa e oportunidade.
 */
export function AppointmentDetailDialog({ appointment, onOpenChange, professionalName, canEdit, onReschedule }: AppointmentDetailDialogProps) {
  if (!appointment) return null;
  return <DetailBody appointment={appointment} onOpenChange={onOpenChange} professionalName={professionalName} canEdit={canEdit} onReschedule={onReschedule} />;
}

function DetailBody({ appointment, onOpenChange, professionalName, canEdit, onReschedule }: AppointmentDetailDialogProps & { appointment: Appointment }) {
  const companyZone = useCompanyZone();
  const setStatus = useSetAppointmentStatus();
  const createTask = useCreateTask();
  const linkOpportunity = useLinkAppointmentOpportunity();
  const { can } = useAccess();
  const canCreateTask = can("tasks", "create");
  // FIX-J2: o cadastro do cliente (nome e telefone) só é lido por quem vê clientes ou fornecedores.
  const canSeeCustomer = can("customers") || can("suppliers");
  const [keeper] = useState(() => createIdempotencyKeeper("agenda-estado"));
  const [dealKeeper] = useState(() => createIdempotencyKeeper("agenda-oportunidade"));
  const [problem, setProblem] = useState<string | null>(null);
  const [current, setCurrent] = useState(appointment);
  const [creatingDeal, setCreatingDeal] = useState(false);
  const [dealTitle, setDealTitle] = useState<string | null>(null);
  const modules = useEffectiveModuleActiveMap();
  const crmActive = modules.crm === true;
  const linkedTitle = useLinkedOpportunityTitle(current.opportunityId, crmActive && current.opportunityId !== null && dealTitle === null);
  const opportunityLabel = current.opportunityId ? `Oportunidade: ${dealTitle ?? linkedTitle.data ?? "ver no funil"}` : null;
  const inboxActive = modules.inbox === true || modules.whatsapp === true;
  const startConversation = useWhatsappStore((state) => state.startConversation);
  const sendMessage = useWhatsappStore((state) => state.sendMessage);
  const preferredProvider = useWhatsAppChannelPreferenceStore((state) => state.provider);
  const customerNames = useCustomerNames(useMemo(() => (current.customerPartyId ? [current.customerPartyId] : []), [current.customerPartyId]));
  const customerName = current.customerPartyId ? customerNames.get(current.customerPartyId) ?? (canSeeCustomer ? "Cliente" : RESTRICTED) : null;
  const when = `${longDayLabel(dayOf(current.startsAt, companyZone))}, das ${timeBr(current.startsAt, companyZone)} às ${timeBr(current.endsAt, companyZone)}`;

  const brasilia = brasiliaRange(current.startsAt, current.endsAt, companyZone);

  const changeStatus = async (status: AppointmentStatus): Promise<boolean> => {
    setProblem(null);
    try {
      const result = await setStatus.mutateAsync({
        id: current.id, status, expectedVersion: current.version,
        idempotencyKey: keeper.keyFor(`${current.id}|${status}|${current.version}`),
      });
      keeper.reset();
      setCurrent(result.appointment);
      toast.success(`Agendamento: ${STATUS_LABELS[result.appointment.status].toLowerCase()}.`);
      return true;
    } catch (error) {
      setProblem(appointmentErrorInfo(error, "Não foi possível mudar o estado. Tente de novo.").message);
      return false;
    }
  };

  const confirmByWhatsApp = async () => {
    setProblem(null);
    if (!current.customerPartyId) return;
    let phone: string | undefined;
    let name = customerName ?? "Cliente";
    try {
      const party = await getParty(current.customerPartyId);
      phone = party.phone ?? undefined;
      name = party.name;
    } catch (error) {
      // G-30: falha ao ler o cadastro (sem permissão, rede) não é "cliente sem telefone": mostra o motivo do servidor.
      setProblem(appointmentErrorInfo(error, "Não foi possível ler o cadastro do cliente. Tente de novo.").message);
      return;
    }
    if (!phone) {
      toast.error("Cliente sem telefone cadastrado para WhatsApp.");
      return;
    }
    const conversationId = preferredProvider ? await startConversation(phone, name, preferredProvider) : await startConversation(phone, name);
    if (!conversationId) {
      toast.error("Não foi possível abrir a conversa no WhatsApp.");
      return;
    }
    const sent = await sendMessage(conversationId, `Confirmando seu agendamento: ${current.title} em ${dateTimeLabel(current.startsAt, companyZone)}.`);
    if (!sent) {
      toast.error("A confirmação não foi enviada pelo WhatsApp.");
      return;
    }
    if (sent === "queued") {
      toast.info("Confirmação na fila de envio", { description: "O agendamento só fica confirmado depois que o provedor aceitar a mensagem." });
      return;
    }
    if (sent === "failed") {
      toast.error("O provedor recusou a confirmação do agendamento.");
      return;
    }
    if (current.status === "agendado") await changeStatus("confirmado");
  };

  // G-27: a tarefa só é dada como criada depois da resposta do servidor; erro (403, rede) mostra o motivo.
  const makeTask = async () => {
    if (createTask.isPending) return;
    setProblem(null);
    try {
      await createTask.mutateAsync({ title: `Preparar: ${current.title}`, owner: professionalName, priority: "Média", status: "Pendente", dueAt: current.startsAt, ...(current.customerPartyId ? { clientId: current.customerPartyId } : {}) });
      toast.success("Tarefa criada.");
    } catch (error) {
      setProblem(appointmentErrorInfo(error, "Não foi possível criar a tarefa. Tente de novo.").message);
    }
  };

  // P-E6-b: cria no funil (uma chave por agendamento: repetir não duplica) e grava o vínculo no agendamento (com a versão).
  const makeDeal = async () => {
    if (creatingDeal) return;
    setCreatingDeal(true);
    setProblem(null);
    try {
      const opportunity = await createOpportunity(
        { title: current.title, ...(current.customerPartyId ? { partyId: current.customerPartyId } : {}), ...(customerName && current.customerPartyId ? { contactName: customerName } : {}), notes: "Criada pela Agenda." },
        `agenda:${current.id}:oportunidade`,
      );
      const result = await linkOpportunity.mutateAsync({
        id: current.id, opportunityId: opportunity.id, expectedVersion: current.version,
        idempotencyKey: dealKeeper.keyFor(`${current.id}|${opportunity.id}|${current.version}`),
      });
      dealKeeper.reset();
      setCurrent(result.appointment);
      setDealTitle(opportunity.title || current.title);
      toast.success("Oportunidade criada no funil.");
    } catch (error) {
      setProblem(appointmentErrorInfo(error, "Não foi possível criar a oportunidade. Tente de novo.").message);
    } finally {
      setCreatingDeal(false);
    }
  };

  const blocking = BLOCKING_STATUSES.includes(current.status);
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{current.title}</DialogTitle>
          <DialogDescription>{when}</DialogDescription>
          {brasilia ? <p className="text-sm text-muted-foreground">{`No horário de Brasília: das ${brasilia}.`}</p> : null}
        </DialogHeader>
        <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-sm">
          <dt className="text-muted-foreground">Profissional</dt><dd>{professionalName}</dd>
          <dt className="text-muted-foreground">Estado</dt><dd>{STATUS_LABELS[current.status]}</dd>
          <dt className="text-muted-foreground">Tipo</dt><dd>{TYPE_LABELS[current.type]}</dd>
          {customerName ? (<><dt className="text-muted-foreground">Cliente</dt><dd>{customerName}</dd></>) : null}
          {current.outsideWorkingHours ? (<><dt className="text-muted-foreground">Expediente</dt><dd>Marcado fora do expediente</dd></>) : null}
        </dl>
        {current.notes ? <p className="whitespace-pre-wrap break-words text-sm">{current.notes}</p> : null}
        {current.serviceOrderId ? (
          <Button asChild variant="outline" size="sm"><Link to={serviceOrderPath(current.serviceOrderId)}>Abrir a ordem de serviço</Link></Button>
        ) : null}
        {current.opportunityId && opportunityLabel ? (
          <p className="text-sm"><Link className="text-primary underline-offset-4 hover:underline" to={opportunityPath(current.opportunityId)}>{opportunityLabel}</Link></p>
        ) : null}
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-2 text-sm">{problem}</p> : null}
        <div className="flex flex-wrap gap-2">
          {canEdit && blocking ? <Button type="button" size="sm" onClick={() => onReschedule(current)}>Remarcar</Button> : null}
          {canEdit && inboxActive && canSeeCustomer && can("inbox") && current.customerPartyId && blocking ? (
            <Button type="button" size="sm" variant="outline" onClick={() => void confirmByWhatsApp()}>Confirmar pelo WhatsApp</Button>
          ) : null}
          {canEdit ? NEXT_STATUSES[current.status].map((next) => (
            <Button key={next.status} type="button" size="sm" variant="outline" disabled={setStatus.isPending} onClick={() => void changeStatus(next.status)}>{next.label}</Button>
          )) : null}
          {canCreateTask ? (
            <Button type="button" size="sm" variant="ghost" disabled={createTask.isPending} aria-busy={createTask.isPending} onClick={() => void makeTask()}>Criar tarefa</Button>
          ) : null}
          {crmActive && current.opportunityId === null ? (
            <Button type="button" size="sm" variant="ghost" disabled={creatingDeal} aria-busy={creatingDeal} onClick={() => void makeDeal()}>Oportunidade</Button>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Fechar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function dateTimeLabel(iso: string, zone: InstantZone): string {
  const [year, month, day] = dayOf(iso, zone).split("-");
  return `${day}/${month}/${year} às ${timeBr(iso, zone)}`;
}
