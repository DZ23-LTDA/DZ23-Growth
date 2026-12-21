import { create } from "zustand";
import { persist } from "zustand/middleware";
import { hojeLocal, hojeNoFuso, instanteDoPrazo, isDateOnly } from "@/lib/date-br";
import { registerTenantStore, tenantStorage } from "@/lib/tenantStorage";
import type { Task } from "@/types/sofia";
import type { Invoice } from "@/features/finance/invoice-view";
import type { InboxThread } from "@/stores/inboxStore";
import type { PipelineColumn } from "@/types/domain";

export type HealthBand = "critical" | "at-risk" | "neutral" | "healthy" | "promoter";

export interface HealthFactor {
  key: string;
  label: string;
  weight: number;
  score: number;
  detail?: string;
}

export interface HealthSnapshot {
  contactId: string;
  contactName: string;
  score: number;
  band: HealthBand;
  factors: HealthFactor[];
  updatedAt: string;
}

export interface HealthScoreConfig {
  weights: Record<string, number>;
  thresholds: { critical: number; atRisk: number; neutral: number; healthy: number };
}

interface State {
  config: HealthScoreConfig;
  overrides: Record<string, number>;
  notes: Record<string, string>;
  setWeight: (key: string, value: number) => void;
  setThresholds: (t: HealthScoreConfig["thresholds"]) => void;
  setOverride: (contactId: string, score: number | null) => void;
  setNote: (contactId: string, note: string) => void;
  resetConfig: () => void;
}

export const DEFAULT_HEALTH_CONFIG: HealthScoreConfig = {
  weights: { engajamento: 0.3, financeiro: 0.3, suporte: 0.2, recencia: 0.2 },
  thresholds: { critical: 25, atRisk: 50, neutral: 70, healthy: 85 },
};

export function bandOf(score: number, t = DEFAULT_HEALTH_CONFIG.thresholds): HealthBand {
  if (score < t.critical) return "critical";
  if (score < t.atRisk) return "at-risk";
  if (score < t.neutral) return "neutral";
  if (score < t.healthy) return "healthy";
  return "promoter";
}

export const BAND_META: Record<HealthBand, { label: string; color: string }> = {
  critical: { label: "Crítico", color: "bg-red-500/15 text-red-800 dark:text-red-200 border-red-500/30" },
  "at-risk": { label: "Em risco", color: "bg-amber-500/15 text-amber-800 dark:text-amber-200 border-amber-500/30" },
  neutral: { label: "Neutro", color: "bg-slate-500/15 text-slate-800 dark:text-slate-200 border-slate-500/30" },
  healthy: { label: "Saudável", color: "bg-emerald-500/15 text-emerald-800 dark:text-emerald-200 border-emerald-500/30" },
  promoter: { label: "Promotor", color: "bg-sky-500/15 text-sky-800 dark:text-sky-200 border-sky-500/30" },
};

export const useHealthScoreStore = create<State>()(
  persist(
    (set) => ({
      config: DEFAULT_HEALTH_CONFIG,
      overrides: {},
      notes: {},
      setWeight: (key, value) =>
        set((s) => ({ config: { ...s.config, weights: { ...s.config.weights, [key]: value } } })),
      setThresholds: (t) => set((s) => ({ config: { ...s.config, thresholds: t } })),
      setOverride: (contactId, score) =>
        set((s) => {
          const next = { ...s.overrides };
          if (score == null) delete next[contactId];
          else next[contactId] = Math.max(0, Math.min(100, score));
          return { overrides: next };
        }),
      setNote: (contactId, note) => set((s) => ({ notes: { ...s.notes, [contactId]: note } })),
      resetConfig: () => set({ config: DEFAULT_HEALTH_CONFIG }),
    }),
    { name: "dz23.health_score", storage: tenantStorage },
  ),
);

registerTenantStore(useHealthScoreStore);

export interface ContactLike {
  id: string;
  name: string;
  status?: string;
  tags?: string[];
  createdAt?: string;
}

export interface HealthContext {
  tasks: Task[];
  invoices: Invoice[];
  threads: InboxThread[];
  columns: PipelineColumn[];
  /**
   * T-O18-03: fuso da empresa (IANA). Vazio, inválido ou ausente (quem não tem `settings.view` não lê o fuso) cai em
   * Brasília, o mesmo padrão do servidor quando a empresa não tem fuso.
   */
  timeZone?: string | null;
  /** O fuso da empresa ainda está sendo lido: tarefa de data pura não conta como atrasada até saber o dia. */
  timeZonePending?: boolean;
}

const DAY = 86_400_000;
const clamp = (n: number, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, n));

/**
 * Cálculo do Health Score a partir de dados REAIS dos stores Core.
 * Sem randomização. Fatores neutros (50) quando não há dados suficientes.
 * Suporte/NPS é aproximado por SLA do Inbox — NPS real requer backend.
 */
export function computeSnapshot(
  contact: ContactLike,
  cfg: HealthScoreConfig = DEFAULT_HEALTH_CONFIG,
  override?: number,
  ctx?: HealthContext,
): HealthSnapshot {
  const now = Date.now();
  const clientId = contact.id;

  // --- financeiro ---
  // F3-FIX12: saúde do CLIENTE olha só contas a receber dele (conta a pagar ao mesmo cadastro não conta).
  const clientInvoices = ctx?.invoices.filter((i) => i.clientId === clientId && i.direction !== "pagar") ?? [];
  // FIX-O17D (T-O16-05): "vencida" é decisão do servidor (dia útil); o navegador não compara o instante UTC do vencimento.
  const overdue = clientInvoices.filter((i) => i.status === "vencida").length;
  const paid = clientInvoices.filter((i) => i.status === "paga").length;
  const hasFin = clientInvoices.length > 0;
  const financeiro = hasFin
    ? clamp(80 - overdue * 25 + Math.min(20, paid * 5))
    : 50;

  // --- engajamento (pipeline + inbox recente) ---
  const clientDeals = (ctx?.columns ?? []).flatMap((c) =>
    c.deals.filter((d) => d.clientId === clientId).map((d) => ({ deal: d, column: c })),
  );
  // F2-I4: a coluna da etapa ganha do funil novo tem id `ganha:<nome>` (nome livre da etapa).
  const hasWonColumn = clientDeals.some((d) => d.column.id.startsWith("ganha:") || /ganho|fechad|won/i.test(d.column.title));
  const clientThreads = ctx?.threads.filter((t) => t.clientId === clientId) ?? [];
  const recentThread = clientThreads.some(
    (t) => now - new Date(t.updatedAt).getTime() < 30 * DAY,
  );
  const hasEng = clientDeals.length > 0 || clientThreads.length > 0;
  const engajamento = hasEng
    ? clamp(40 + (recentThread ? 25 : 0) + (clientDeals.length > 0 ? 20 : 0) + (hasWonColumn ? 15 : 0))
    : 40;

  // --- suporte (SLA Inbox aproxima; NPS real depende de backend) ---
  const openThreads = clientThreads.filter((t) => t.status !== "Resolvida");
  const slaBreached = openThreads.filter((t) => new Date(t.slaDueAt).getTime() < now).length;
  const hasSup = clientThreads.length > 0;
  const suporte = hasSup
    ? clamp(85 - slaBreached * 30 - Math.max(0, openThreads.length - 2) * 5)
    : 60;

  // --- recência ---
  const lastThreadAt = clientThreads
    .map((t) => new Date(t.updatedAt).getTime())
    .sort((a, b) => b - a)[0];
  // T-O18-03: dia da empresa (fuso lido de Dados da empresa); sem fuso, Brasília; fuso carregando: sem dia (null).
  const today = ctx?.timeZonePending ? null : ctx?.timeZone ? hojeNoFuso(ctx.timeZone, new Date(now)) : hojeLocal(new Date(now));
  const overdueTasks = (ctx?.tasks ?? []).filter(
    (t) =>
      t.clientId === clientId &&
      t.status !== "Concluída" &&
      t.dueAt &&
      // Data pura (AAAA-MM-DD) compara por dia da empresa (nunca atrasa sem saber o dia); com horário, pelo instante.
      (isDateOnly(t.dueAt) ? today !== null && t.dueAt < today : instanteDoPrazo(t.dueAt) < now),
  ).length;
  let recencia = 50;
  if (lastThreadAt) {
    const days = (now - lastThreadAt) / DAY;
    recencia = clamp(100 - days * 2);
  } else if (contact.createdAt) {
    const days = (now - new Date(contact.createdAt).getTime()) / DAY;
    recencia = clamp(90 - days * 0.5);
  }
  recencia = clamp(recencia - overdueTasks * 10);

  const factors: HealthFactor[] = [
    {
      key: "engajamento",
      label: "Engajamento",
      weight: cfg.weights.engajamento ?? 0.25,
      score: engajamento,
      detail: hasEng ? `${clientDeals.length} deal(s), ${clientThreads.length} conversa(s)` : "Sem dados",
    },
    {
      key: "financeiro",
      label: "Financeiro",
      weight: cfg.weights.financeiro ?? 0.25,
      score: financeiro,
      detail: hasFin ? `${overdue} vencida(s), ${paid} paga(s)` : "Sem faturas",
    },
    {
      key: "suporte",
      label: "Suporte (SLA)",
      weight: cfg.weights.suporte ?? 0.25,
      score: suporte,
      detail: hasSup ? `${slaBreached} SLA estourado(s)` : "Sem tickets · NPS requer backend",
    },
    {
      key: "recencia",
      label: "Recência",
      weight: cfg.weights.recencia ?? 0.25,
      score: recencia,
      detail: lastThreadAt
        ? `Última interação há ${Math.round((now - lastThreadAt) / DAY)}d`
        : "Sem interações registradas",
    },
  ];

  const totalW = factors.reduce((a, f) => a + f.weight, 0) || 1;
  const raw = factors.reduce((a, f) => a + (f.score * f.weight) / totalW, 0);
  const score = override ?? Math.round(raw);

  return {
    contactId: contact.id,
    contactName: contact.name,
    score,
    band: bandOf(score, cfg.thresholds),
    factors,
    updatedAt: new Date().toISOString(),
  };
}
