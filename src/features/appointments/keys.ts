/**
 * F5-E6 — chaves do React Query da agenda. A empresa fica na 2ª posição: trocar de empresa nunca mostra o cache da anterior.
 * Gravar (criar, remarcar, mudar o estado, expediente, folga) invalida o prefixo `appointments` inteiro — inclusive os horários
 * livres, que mudam com qualquer gravação.
 */
export const appointmentKeys = {
  all: (companyId: string) => ["appointments", companyId] as const,
  list: (companyId: string, params: { from: string; to: string; professionalMemberId?: string }) => ["appointments", companyId, "list", params] as const,
  availability: (companyId: string, professionalMemberId: string, date: string, durationMin: number) =>
    ["appointments", companyId, "availability", professionalMemberId, date, durationMin] as const,
  workingHours: (companyId: string, memberId: string) => ["appointments", companyId, "working-hours", memberId] as const,
  timeOff: (companyId: string, memberId: string, from: string, to: string) => ["appointments", companyId, "time-off", memberId, from, to] as const,
  /** Um agendamento pelo id (`?registro=` fora do período carregado). */
  detail: (companyId: string, id: string) => ["appointments", companyId, "detail", id] as const,
  /** Profissionais da agenda: fora do prefixo — gravar um agendamento não muda quem trabalha na empresa. */
  professionals: (companyId: string) => ["appointments-professionals", companyId] as const,
  /** Título da oportunidade ligada (vem do funil). */
  opportunity: (companyId: string, id: string) => ["appointments-opportunity", companyId, id] as const,
};
