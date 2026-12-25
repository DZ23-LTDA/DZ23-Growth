import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState, type DragEvent } from "react";

import { useAccess } from "@/features/access/useAccess";
import { getOpportunity } from "@/features/crm/api";
import { keepWithinCompany } from "@/features/keep-within-company";
import { useCustomerSearch, usePartyNames, useSalesCompanyId } from "@/features/sales/hooks";
import type { SearchPickerOption } from "@/features/sales/SearchPicker";
import { useAuthStore } from "@/stores/authStore";

import {
  addTimeOff,
  createAppointment,
  getAppointment,
  getAvailability,
  getWorkingHours,
  linkAppointmentOpportunity,
  listAppointments,
  listProfessionals,
  listTimeOff,
  removeTimeOff,
  rescheduleAppointment,
  setAppointmentStatus,
  setWorkingHours,
  type AppointmentStatus,
  type CreateAppointmentBody,
  type RescheduleBody,
  type WorkingInterval,
} from "./api";
import { appointmentKeys } from "./keys";

/** Id da empresa ativa (o mesmo de Vendas, do catálogo e das ordens de serviço). */
export const useAgendaCompanyId = useSalesCompanyId;
/** Nome do cliente pelo id (o agendamento guarda só o id). FIX-J2: sem ver clientes nem fornecedores, nenhum nome é pedido. */
export function useCustomerNames(ids: readonly string[]): Map<string, string> {
  const { can } = useAccess();
  return usePartyNames(can("customers") || can("suppliers") ? ids : []);
}

export function useAppointments(params: { from: string; to: string; professionalMemberId?: string }, enabled: boolean) {
  const companyId = useAgendaCompanyId();
  return useQuery({
    queryKey: appointmentKeys.list(companyId, params),
    queryFn: () => listAppointments(params),
    placeholderData: keepWithinCompany(companyId),
    retry: false,
    enabled,
  });
}

/** Um agendamento pelo id (o `?registro=` que não está no período carregado). Erro (404/403) = não achado, sem detalhe. */
export function useAppointment(id: string | null, enabled: boolean) {
  const companyId = useAgendaCompanyId();
  return useQuery({
    queryKey: appointmentKeys.detail(companyId, id ?? ""),
    queryFn: () => getAppointment(id ?? ""),
    retry: false,
    enabled: enabled && id !== null && id !== "",
  });
}

/** Título da oportunidade ligada ao agendamento (do funil). Sem acesso ao funil, a tela mostra só o vínculo. */
export function useLinkedOpportunityTitle(opportunityId: string | null, enabled: boolean) {
  const companyId = useAgendaCompanyId();
  const { can } = useAccess();
  return useQuery({
    queryKey: appointmentKeys.opportunity(companyId, opportunityId ?? ""),
    queryFn: async () => (await getOpportunity(opportunityId ?? "")).opportunity.title,
    staleTime: 60_000,
    retry: false,
    enabled: enabled && can("sales") && opportunityId !== null,
  });
}

/** Horários livres do servidor (sugestão; quem decide é o banco ao gravar). */
export function useAvailability(professionalMemberId: string, date: string, durationMin: number, enabled = true) {
  const companyId = useAgendaCompanyId();
  return useQuery({
    queryKey: appointmentKeys.availability(companyId, professionalMemberId, date, durationMin),
    queryFn: () => getAvailability({ professionalMemberId, date, durationMin }),
    retry: false,
    enabled: enabled && professionalMemberId !== "" && date !== "",
  });
}

export function useProfessionals(enabled = true) {
  const companyId = useAgendaCompanyId();
  return useQuery({ queryKey: appointmentKeys.professionals(companyId), queryFn: listProfessionals, staleTime: 60_000, retry: false, enabled });
}

export function useWorkingHours(memberId: string, enabled = true) {
  const companyId = useAgendaCompanyId();
  return useQuery({ queryKey: appointmentKeys.workingHours(companyId, memberId), queryFn: () => getWorkingHours(memberId), retry: false, enabled: enabled && memberId !== "" });
}

export function useTimeOff(memberId: string, range: { from: string; to: string }, enabled = true) {
  const companyId = useAgendaCompanyId();
  return useQuery({
    queryKey: appointmentKeys.timeOff(companyId, memberId, range.from, range.to),
    queryFn: () => listTimeOff(memberId, range),
    retry: false,
    enabled: enabled && memberId !== "",
  });
}

/**
 * "Só os seus" na agenda (técnico, vendedor): o servidor só devolve e só aceita a agenda da própria pessoa. A tela mostra só a
 * coluna dela e não oferece escolher outro profissional — esconde o que o servidor já recusa.
 */
export function useAgendaScope(): { ownOnly: boolean; me: string | null; myName: string | null } {
  const { access } = useAccess();
  const me = useAuthStore((state) => state.user?.id ?? null);
  const myName = useAuthStore((state) => state.user?.name ?? null);
  const ownOnly = Boolean(access && !access.isOwner && access.grants.find((grant) => grant.resource === "calendar")?.ownOnly);
  return { ownOnly, me, myName };
}

export function useAgendaCustomerOptions(term: string) {
  const { can } = useAccess();
  const query = useCustomerSearch(can("customers") ? term : "");
  const data = useMemo(
    () => query.data?.map((customer): SearchPickerOption => ({ id: customer.id, label: customer.tradeName || customer.name })),
    [query.data],
  );
  return { ...query, data };
}

function useAgendaMutation<TInput, TResult>(mutationFn: (input: TInput) => Promise<TResult>) {
  const queryClient = useQueryClient();
  const companyId = useAgendaCompanyId();
  return useMutation({ mutationFn, onSuccess: () => queryClient.invalidateQueries({ queryKey: appointmentKeys.all(companyId) }) });
}

export const useCreateAppointment = () =>
  useAgendaMutation((input: { body: CreateAppointmentBody; idempotencyKey: string }) => createAppointment(input.body, input.idempotencyKey));

export const useRescheduleAppointment = () =>
  useAgendaMutation((input: { id: string; body: RescheduleBody }) => rescheduleAppointment(input.id, input.body));

export const useSetAppointmentStatus = () =>
  useAgendaMutation((input: { id: string; status: AppointmentStatus; expectedVersion: number; idempotencyKey: string }) =>
    setAppointmentStatus(input.id, { status: input.status, expectedVersion: input.expectedVersion, idempotencyKey: input.idempotencyKey }));

export const useLinkAppointmentOpportunity = () =>
  useAgendaMutation((input: { id: string; opportunityId: string; expectedVersion: number; idempotencyKey: string }) =>
    linkAppointmentOpportunity(input.id, { opportunityId: input.opportunityId, expectedVersion: input.expectedVersion, idempotencyKey: input.idempotencyKey }));

export const useSaveWorkingHours = (memberId: string) =>
  useAgendaMutation((input: { timeZone?: string | null; intervals: WorkingInterval[] }) => setWorkingHours(memberId, input));

export const useAddTimeOff = (memberId: string) =>
  useAgendaMutation((input: { startsAt: string; endsAt: string; reason?: string | null; idempotencyKey: string }) => addTimeOff(memberId, input));

export const useRemoveTimeOff = () => useAgendaMutation((id: string) => removeTimeOff(id));

/* ------------------------------------------------------------------------------------------------
 * Arrastar e soltar (remarcar): o que cai na coluna é só o id; os horários vêm do servidor no diálogo.
 * ---------------------------------------------------------------------------------------------- */

export const DRAG_TYPE = "application/x-dz23-agendamento";

function droppedAppointmentId(event: DragEvent<HTMLElement>): string | null {
  const id = event.dataTransfer.getData(DRAG_TYPE) || event.dataTransfer.getData("text/plain");
  return id ? id : null;
}

/** Área que aceita soltar um agendamento (coluna do dia ou do profissional). */
export function useDropTarget(onDropAppointment: (id: string) => void, enabled: boolean) {
  const [over, setOver] = useState(false);
  if (!enabled) return { over: false, handlers: {} };
  return {
    over,
    handlers: {
      onDragOver: (event: DragEvent<HTMLElement>) => { event.preventDefault(); event.dataTransfer.dropEffect = "move"; setOver(true); },
      onDragLeave: () => setOver(false),
      onDrop: (event: DragEvent<HTMLElement>) => {
        event.preventDefault();
        setOver(false);
        const id = droppedAppointmentId(event);
        if (id) onDropAppointment(id);
      },
    },
  };
}
