import type { PipelineDeal } from "@/types/domain";
import type { Task } from "@/types/sofia";

export interface LeadScoreBreakdown {
  score: number; // 0-100
  label: "Frio" | "Morno" | "Quente" | "Pronto";
  reasons: string[];
}

/**
 * Calcula um lead score a partir de dados já existentes no frontend:
 * probability, value, priority, canal WhatsApp, tarefas vinculadas
 * e recência da última interação.
 */
export function calcLeadScore(
  deal: PipelineDeal,
  linkedTasks: Task[] = [],
): LeadScoreBreakdown {
  const reasons: string[] = [];
  let score = 0;

  // Probabilidade (0..40)
  const prob = Math.max(0, Math.min(100, deal.probability ?? 0));
  const probPts = Math.round((prob / 100) * 40);
  score += probPts;
  if (probPts) reasons.push(`Probabilidade ${prob}% (+${probPts})`);

  // Valor (0..20) — escala logarítmica até 100k
  if (deal.value > 0) {
    const v = Math.min(1, Math.log10(deal.value + 1) / 5);
    const pts = Math.round(v * 20);
    score += pts;
    if (pts) reasons.push(`Ticket relevante (+${pts})`);
  }

  // Prioridade (0..15)
  const prioPts = deal.priority === "Alta" ? 15 : deal.priority === "Média" ? 8 : 3;
  score += prioPts;
  reasons.push(`Prioridade ${deal.priority} (+${prioPts})`);

  // WhatsApp (0..10)
  if (deal.hasWhatsapp) {
    score += 10;
    reasons.push("Canal WhatsApp ativo (+10)");
  }

  // Tarefas vinculadas em aberto (0..10)
  const openTasks = linkedTasks.filter((t) => t.status !== "Concluída").length;
  if (openTasks > 0) {
    const pts = Math.min(10, openTasks * 4);
    score += pts;
    reasons.push(`${openTasks} tarefa(s) em aberto (+${pts})`);
  }

  // Recência da última interação (0..5)
  const iso = tryParseDate(deal.lastInteraction);
  if (iso) {
    const days = Math.floor((Date.now() - iso.getTime()) / 86_400_000);
    if (days <= 2) {
      score += 5;
      reasons.push("Interação nas últimas 48h (+5)");
    } else if (days <= 7) {
      score += 3;
      reasons.push("Interação na última semana (+3)");
    } else if (days > 30) {
      score -= 5;
      reasons.push("Sem interação há +30 dias (-5)");
    }
  }

  score = Math.max(0, Math.min(100, score));
  const label: LeadScoreBreakdown["label"] =
    score >= 75 ? "Pronto" : score >= 55 ? "Quente" : score >= 30 ? "Morno" : "Frio";

  return { score, label, reasons };
}

function tryParseDate(v?: string): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function scoreBadgeClass(label: LeadScoreBreakdown["label"]): string {
  switch (label) {
    case "Pronto":
      return "bg-emerald-50 text-emerald-700 border-emerald-200";
    case "Quente":
      return "bg-orange-50 text-orange-700 border-orange-200";
    case "Morno":
      return "bg-amber-50 text-amber-700 border-amber-200";
    default:
      return "bg-slate-50 text-slate-600 border-slate-200";
  }
}
