import { create } from "zustand";
import { persist } from "zustand/middleware";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import type { InboxChannel, InboxPriority } from "@/stores/inboxStore";

/**
 * Configurações operacionais do módulo Inbox (Wave 5).
 * ─ Reutiliza useTeamStore para setores/equipes (referência por id).
 * ─ Reutiliza useInboxStore para macros (esta store não duplica cadastros).
 * ─ Não cria backend nem cadastros paralelos.
 */

export type WeekDay = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export interface DayHours {
  enabled: boolean;
  from: string; // HH:mm
  to: string;   // HH:mm
}
export type BusinessHours = Record<WeekDay, DayHours>;

export type AutoAssignStrategy = "off" | "round-robin" | "least-busy" | "sector";
export type QueueOrder = "recent" | "fifo" | "priority" | "sla";
export type ListDensity = "cozy" | "compact";

/** Um setor/equipe é apenas uma agregação lógica sobre membros do useTeamStore. */
export interface ServiceSector {
  id: string;
  name: string;
  memberIds: string[]; // -> useTeamStore.members[].id
  channels: InboxChannel[]; // canais que o setor cobre
}

export interface ChannelPolicy {
  channel: InboxChannel;
  enabled: boolean;
  sectorId: string | null; // fila padrão do canal (referência a ServiceSector)
}

export interface SlaMatrix {
  /** minutos até o SLA por canal x prioridade */
  [K: string]: number;
}

export interface ServiceSettingsState {
  hours: BusinessHours;
  /** Fuso do horário de atendimento; vazio = o da empresa (FUSO-3). */
  timezone: string;
  autoAssign: AutoAssignStrategy;
  queueOrder: QueueOrder;
  rrCursor: number; // ponteiro round-robin (persistido)

  sla: SlaMatrix; // key = `${channel}:${priority}` em minutos
  awayMessage: string;
  autoReplyOutside: boolean;
  autoReplyFirstContact: boolean;
  firstContactMessage: string;

  sectors: ServiceSector[];
  channels: ChannelPolicy[];

  // preferências visuais da Inbox
  density: ListDensity;
  showPreview: boolean;
  showSlaBadges: boolean;

  // actions
  setHours: (day: WeekDay, patch: Partial<DayHours>) => void;
  setTimezone: (tz: string) => void;
  setAutoAssign: (s: AutoAssignStrategy) => void;
  setQueueOrder: (o: QueueOrder) => void;
  bumpRrCursor: () => number;
  setSla: (channel: InboxChannel, priority: InboxPriority, minutes: number) => void;
  setAwayMessage: (m: string) => void;
  setFirstContactMessage: (m: string) => void;
  toggleAutoReply: (kind: "outside" | "firstContact", v: boolean) => void;
  addSector: (name: string) => string;
  updateSector: (id: string, patch: Partial<Omit<ServiceSector, "id">>) => void;
  removeSector: (id: string) => void;
  setChannel: (c: InboxChannel, patch: Partial<ChannelPolicy>) => void;
  setDensity: (d: ListDensity) => void;
  setShowPreview: (v: boolean) => void;
  setShowSlaBadges: (v: boolean) => void;
}

const uid = () => Math.random().toString(36).slice(2, 10);

const weekday = (from = "09:00", to = "18:00", enabled = true): DayHours => ({
  enabled,
  from,
  to,
});

const defaultHours: BusinessHours = {
  0: weekday("09:00", "13:00", false), // Dom
  1: weekday(),
  2: weekday(),
  3: weekday(),
  4: weekday(),
  5: weekday(),
  6: weekday("09:00", "13:00", true), // Sáb
};

const slaKey = (c: InboxChannel, p: InboxPriority) => `${c}:${p}`;

const defaultSla: SlaMatrix = {
  [slaKey("WhatsApp", "Alta")]: 15,
  [slaKey("WhatsApp", "Média")]: 60,
  [slaKey("WhatsApp", "Baixa")]: 240,
  [slaKey("Chat", "Alta")]: 10,
  [slaKey("Chat", "Média")]: 45,
  [slaKey("Chat", "Baixa")]: 180,
};

const defaultChannels: ChannelPolicy[] = [
  { channel: "WhatsApp", enabled: true, sectorId: null },
  { channel: "Chat", enabled: true, sectorId: null },
];

// F0-B6 (DEC-44): só WhatsApp e chat web são canais da caixa de entrada da v1. Configurações antigas
// (navegador ou servidor) podem trazer canais removidos; eles são descartados antes de chegar à tela
// ou à API, que recusa qualquer canal fora desta lista.
const SUPPORTED_CHANNELS: readonly InboxChannel[] = ["WhatsApp", "Chat"];
const isSupportedChannel = (value: unknown): value is InboxChannel =>
  SUPPORTED_CHANNELS.includes(value as InboxChannel);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function sanitizeServiceChannels<T extends object>(value: T): T {
  // F0-B7: configuração antiga ou corrompida (null, tipo errado, item nulo) não derruba a tela:
  // o que não tem a forma esperada é descartado.
  if (!isRecord(value)) return {} as T;
  const raw = value as Record<string, unknown>;
  // F0-E1: channels/sectors null não passam pelo `...value` (a reidratação gravaria null por cima
  // dos padrões): a chave sai do objeto e a tela fica com o padrão.
  const { channels: _channels, sectors: _sectors, ...rest } = raw;
  void _channels;
  void _sectors;
  return {
    ...(rest as T),
    ...(raw.channels !== undefined && raw.channels !== null
      ? {
          channels: (Array.isArray(raw.channels) ? raw.channels : []).filter(
            (item): item is ChannelPolicy => isRecord(item) && isSupportedChannel(item.channel),
          ),
        }
      : {}),
    ...(raw.sectors !== undefined && raw.sectors !== null
      ? {
          sectors: (Array.isArray(raw.sectors) ? raw.sectors : [])
            .filter(isRecord)
            .map((sector) => ({
              ...sector,
              // F0-B8: memberIds só como lista de textos (ids da equipe); o resto vira [].
              memberIds: (Array.isArray(sector.memberIds) ? sector.memberIds : []).filter(
                (id): id is string => typeof id === "string",
              ),
              channels: (Array.isArray(sector.channels) ? sector.channels : []).filter(isSupportedChannel),
            })) as ServiceSector[],
        }
      : {}),
  };
}

export const useServiceSettingsStore = create<ServiceSettingsState>()(
  persist(
    (set, get) => ({
      hours: defaultHours,
      timezone: "",
      autoAssign: "round-robin",
      queueOrder: "recent",
      rrCursor: 0,
      sla: defaultSla,
      awayMessage:
        "Estamos fora do horário de atendimento. Retornaremos assim que possível.",
      autoReplyOutside: true,
      autoReplyFirstContact: false,
      firstContactMessage:
        "Olá! Recebemos sua mensagem e já estamos direcionando ao time responsável.",
      sectors: [],
      channels: defaultChannels,
      density: "cozy",
      showPreview: true,
      showSlaBadges: true,

      setHours: (day, patch) =>
        set((s) => ({ hours: { ...s.hours, [day]: { ...s.hours[day], ...patch } } })),
      setTimezone: (tz) => set({ timezone: tz }),
      setAutoAssign: (autoAssign) => set({ autoAssign }),
      setQueueOrder: (queueOrder) => set({ queueOrder }),
      bumpRrCursor: () => {
        const next = get().rrCursor + 1;
        set({ rrCursor: next });
        return next;
      },
      setSla: (c, p, minutes) =>
        set((s) => ({ sla: { ...s.sla, [slaKey(c, p)]: Math.max(1, Math.round(minutes)) } })),
      setAwayMessage: (m) => set({ awayMessage: m }),
      setFirstContactMessage: (m) => set({ firstContactMessage: m }),
      toggleAutoReply: (kind, v) =>
        set(kind === "outside" ? { autoReplyOutside: v } : { autoReplyFirstContact: v }),
      addSector: (name) => {
        const id = uid();
        set((s) => ({
          sectors: [...s.sectors, { id, name: name.trim() || "Setor", memberIds: [], channels: [] }],
        }));
        return id;
      },
      updateSector: (id, patch) =>
        set((s) => ({
          sectors: s.sectors.map((x) => (x.id === id ? { ...x, ...patch } : x)),
        })),
      removeSector: (id) =>
        set((s) => ({
          sectors: s.sectors.filter((x) => x.id !== id),
          channels: s.channels.map((c) => (c.sectorId === id ? { ...c, sectorId: null } : c)),
        })),
      setChannel: (c, patch) =>
        set((s) => ({
          channels: s.channels.map((x) => (x.channel === c ? { ...x, ...patch } : x)),
        })),
      setDensity: (density) => set({ density }),
      setShowPreview: (showPreview) => set({ showPreview }),
      setShowSlaBadges: (showSlaBadges) => set({ showSlaBadges }),
    }),
    {
      name: "dz23.inbox.service",
      storage: tenantStorage,
      version: 2,
      migrate: (persisted) => sanitizeServiceChannels((persisted ?? {}) as Partial<ServiceSettingsState>) as ServiceSettingsState,
      // F0-B8: `migrate` só roda quando a versão muda; dado da versão atual salvo corrompido
      // também passa pela limpeza ao reidratar.
      merge: (persisted, current) => ({
        ...current,
        ...sanitizeServiceChannels((persisted ?? {}) as Partial<ServiceSettingsState>),
      }),
    },
  ),
);

registerTenantStore(useServiceSettingsStore);

export const serviceSlaKey = slaKey;

/** Regra salva antes de existir "Urgente" não tem esse prazo: vale o da alta, como era. */
export const slaMinutes = (matrix: SlaMatrix, channel: InboxChannel, priority: InboxPriority): number =>
  matrix[slaKey(channel, priority)] ?? (priority === "Urgente" ? matrix[slaKey(channel, "Alta")] : undefined) ?? 60;

export const WEEKDAY_LABELS: Record<WeekDay, string> = {
  0: "Domingo",
  1: "Segunda",
  2: "Terça",
  3: "Quarta",
  4: "Quinta",
  5: "Sexta",
  6: "Sábado",
};
