import type { BusinessHours, WeekDay, SlaMatrix, AutoAssignStrategy, ServiceSector } from "@/stores/serviceSettingsStore";
import { serviceSlaKey } from "@/stores/serviceSettingsStore";
import type { InboxChannel, InboxPriority, InboxThread } from "@/stores/inboxStore";
import type { TeamMember } from "@/stores/teamStore";

import { localTimeOf } from "../../backend/shared/src/business-date";

/** hh:mm -> minutos desde 00:00 */
function toMin(hhmm: string) {
  const [h, m] = hhmm.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

/** Dia da semana e hora no fuso da FILA (FUSO-3), não no do computador de quem atende. */
export function isWithinBusinessHours(hours: BusinessHours, timeZone: string, ref = new Date()): boolean {
  const local = localTimeOf(ref, timeZone);
  const cfg = hours[new Date(`${local.date}T12:00:00Z`).getUTCDay() as WeekDay];
  if (!cfg?.enabled) return false;
  const cur = local.hour * 60 + local.minute;
  return cur >= toMin(cfg.from) && cur <= toMin(cfg.to);
}

export function computeSlaDueAt(
  channel: InboxChannel,
  priority: InboxPriority,
  matrix: SlaMatrix,
  createdAt: Date = new Date(),
): string {
  const minutes = matrix[serviceSlaKey(channel, priority)] ?? 60;
  return new Date(createdAt.getTime() + minutes * 60_000).toISOString();
}

interface PickArgs {
  strategy: AutoAssignStrategy;
  members: TeamMember[];
  threads: InboxThread[];
  channel: InboxChannel;
  rrCursor: number;
  sectors: ServiceSector[];
  sectorId: string | null;
}

/** Retorna nome do agente (ou null) usando a estratégia. */
export function pickAssignee({
  strategy,
  members,
  threads,
  channel,
  rrCursor,
  sectors,
  sectorId,
}: PickArgs): string | null {
  if (strategy === "off") return null;

  const activeAgents = members.filter(
    (m) => m.status === "Ativo" && (m.role === "Atendente" || m.role === "Gerente" || m.role === "Administrador" || m.role === "Dono"),
  );
  if (activeAgents.length === 0) return null;

  let pool = activeAgents;

  if (strategy === "sector") {
    const sec = sectors.find((s) => s.id === sectorId);
    // F0-B8: setor de configuração antiga pode chegar sem memberIds válido; aí vale a equipe toda.
    const memberIds = Array.isArray(sec?.memberIds) ? sec.memberIds : [];
    if (memberIds.length) {
      pool = activeAgents.filter((m) => memberIds.includes(m.id));
    }
    if (pool.length === 0) pool = activeAgents;
  }

  if (strategy === "least-busy") {
    const load = new Map<string, number>();
    for (const t of threads) {
      if (!t.assignee || t.status === "Resolvida") continue;
      load.set(t.assignee, (load.get(t.assignee) ?? 0) + 1);
    }
    pool = [...pool].sort((a, b) => (load.get(a.name) ?? 0) - (load.get(b.name) ?? 0));
    return pool[0]?.name ?? null;
  }

  // round-robin (também usado como fallback do 'sector')
  const idx = ((rrCursor % pool.length) + pool.length) % pool.length;
  // preferir agentes do canal se informação existir na equipe (não temos; ignorado)
  void channel;
  return pool[idx]?.name ?? null;
}
