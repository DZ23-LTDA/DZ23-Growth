/**
 * Sofia — motor de sugestões LOCAIS (heurístico, sem LLM).
 * Fonte: stores reais (contatos, CRM, tarefas, contratos, financeiro, KB).
 * Nunca dispara ação. Toda sugestão precisa de confirmação humana.
 */
import type { InboxThread } from "@/stores/inboxStore";
import type { Client, Task } from "@/types/sofia";
import type { Invoice, KnowledgeArticle } from "@/types/entities";

export type RiskLevel = "baixo" | "médio" | "alto";

export interface SofiaSuggestions {
  /** Rótulo obrigatório: “sugestão local”. */
  origin: "sugestão local";
  /** Resposta sugerida (texto pronto para colar/enviar). */
  suggestedReply?: string;
  /** Artigo de KB que embasou a resposta. */
  kbArticle?: KnowledgeArticle;
  /** Próxima ação sugerida (texto humano). */
  nextAction: string;
  /** Tarefa recomendada. */
  recommendedTask: { title: string; priority: "Alta" | "Média" | "Baixa" };
  /** Risco comercial detectado. */
  commercialRisk: { level: RiskLevel; reason: string };
}

/**
 * F2-I4: oportunidade do funil novo (`/api/crm`, C7). A probabilidade é a da etapa, em pontos-base
 * (5000 = 50%); `updatedAt` é a última mudança da oportunidade.
 */
export interface SuggestionDeal {
  title: string;
  notes?: string;
  updatedAt?: string;
  probabilityBp: number;
}

export interface SuggestionContext {
  thread?: InboxThread;
  client?: Client;
  deal?: SuggestionDeal;
  tasks: Task[];
  invoices: Invoice[];
  articles: KnowledgeArticle[];
}

const H = 3_600_000;
const D = 24 * H;

function keywords(s: string): string[] {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4);
}

function matchArticle(query: string, articles: KnowledgeArticle[]): KnowledgeArticle | undefined {
  const published = articles.filter((a) => a.status === "Publicado");
  if (published.length === 0) return undefined;
  const words = new Set(keywords(query));
  if (words.size === 0) return undefined;
  let best: { a: KnowledgeArticle; score: number } | undefined;
  for (const a of published) {
    const hay = `${a.title} ${a.tags.join(" ")} ${a.category} ${a.content}`;
    const hayWords = keywords(hay);
    let score = 0;
    for (const w of hayWords) if (words.has(w)) score++;
    if (!best || score > best.score) best = { a, score };
  }
  return best && best.score > 0 ? best.a : undefined;
}

export function buildSofiaSuggestions(ctx: SuggestionContext): SofiaSuggestions {
  const { thread, client, deal, tasks, invoices, articles } = ctx;
  const lastCustomerMsg = [...(thread?.messages ?? [])]
    .reverse()
    .find((m) => m.author === "customer")?.body ?? "";

  const kbArticle = matchArticle(
    `${lastCustomerMsg} ${deal?.title ?? ""} ${deal?.notes ?? ""}`,
    articles,
  );

  const firstName = (client?.name ?? thread?.customer ?? "").split(" ")[0] || "";
  const suggestedReply = kbArticle
    ? `Olá ${firstName || "tudo bem"}! ${kbArticle.content.slice(0, 240)}${kbArticle.content.length > 240 ? "..." : ""}`
    : lastCustomerMsg
      ? `Olá ${firstName || ""}, recebi sua mensagem sobre "${lastCustomerMsg.slice(0, 60)}". Posso te ajudar com mais detalhes?`
      : undefined;

  // Risco comercial
  let risk: SofiaSuggestions["commercialRisk"] = { level: "baixo", reason: "Sem sinais de risco." };
  const clientId = client?.id ?? thread?.clientId;
  const overdue = invoices.filter(
    (i) => i.direction !== "pagar" && (i.status === "vencida" || (i.status === "aberta" && new Date(i.dueAt).getTime() < Date.now())) &&
      (clientId ? i.clientId === clientId : i.customer === client?.name),
  );
  if (overdue.length > 0) {
    risk = { level: "alto", reason: `${overdue.length} fatura(s) vencida(s) para este cliente.` };
  } else if (deal) {
    const probability = Math.round(deal.probabilityBp / 100);
    const stale = deal.updatedAt ? Date.now() - new Date(deal.updatedAt).getTime() > 7 * D : false;
    if (stale) risk = { level: "médio", reason: "Oportunidade sem movimento há mais de 7 dias." };
    else if (probability < 30) risk = { level: "médio", reason: `Probabilidade baixa (${probability}%).` };
  } else if (thread && thread.status !== "Resolvida" && new Date(thread.slaDueAt).getTime() < Date.now()) {
    risk = { level: "alto", reason: "SLA da conversa está atrasado." };
  }

  // Próxima ação
  let nextAction = "Responder ao cliente com material da KB.";
  if (risk.level === "alto") nextAction = "Priorizar contato imediato — há risco comercial alto.";
  else if (deal && deal.probabilityBp >= 6000) nextAction = "Enviar proposta comercial para fechar oportunidade.";
  else if (!client) nextAction = "Vincular contato para enriquecer o contexto.";
  else if (!deal) nextAction = "Registrar oportunidade no funil.";

  // Tarefa recomendada
  const openTasks = tasks.filter((t) => t.status !== "Concluída");
  const alreadyPlanned = openTasks.some(
    (t) => client && t.title.toLowerCase().includes((client.name.split(" ")[0] ?? "").toLowerCase()),
  );
  const recommendedTask: SofiaSuggestions["recommendedTask"] = alreadyPlanned
    ? { title: `Follow-up com ${client?.name ?? thread?.customer ?? "cliente"} (revisão)`, priority: "Média" }
    : {
        title: `Retornar contato com ${client?.name ?? thread?.customer ?? "cliente"}`,
        priority: risk.level === "alto" ? "Alta" : "Média",
      };

  return {
    origin: "sugestão local",
    suggestedReply,
    kbArticle,
    nextAction,
    recommendedTask,
    commercialRisk: risk,
  };
}
