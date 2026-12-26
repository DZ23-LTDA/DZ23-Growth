import type { HomeCardId } from "@/app/modules/branch-profiles";
import { CURRENT_PHASE, isAvailable, type Phase } from "@/app/modules/types";
import type { MetricFormat, MetricStatus } from "@/components/ds/MetricValue";
import type { AccessResource } from "@/features/access/useAccess";
import { FISCAL_PATH } from "@/features/fiscal/paths";
import type { DashboardResource, DashboardSummaryDto } from "@/services/dashboard.service";

/**
 * Cartões do Início por ramo (F1-F4).
 *
 * Cada cartão diz de onde vem o número (`source`) e se conta o período escolhido ou a situação de
 * agora (`basis`). Os números são os agregados atuais de `/api/dashboard/summary`, que o servidor
 * já soma só com o que o perfil vê (F1-C3); a conciliação com o razão vem nas F3/F6.
 *
 * Quem decide o acesso é o servidor: o cartão só aparece quando o acesso efetivo tem `view` em
 * todos os recursos que ele soma e o servidor não marcou o dataset como `PERMISSION_DENIED`.
 */
export interface HomeCardDefinition {
  id: HomeCardId;
  title: string;
  basis: "period" | "current";
  format: MetricFormat;
  /** Texto "Fonte: …" mostrado no cartão. */
  source: string;
  href: string;
  /** Todos exigidos (`view`). */
  access: readonly AccessResource[];
  /** Dataset do resumo que alimenta o cartão. */
  dataset: DashboardResource;
  /** Nada anunciado sem funcionar: sem fonte de dados na fase atual, o cartão não aparece. */
  availableFrom: Phase;
  /** F3-I8: a partir desta fase outro cartão responde melhor e este sai (sem dois números do mesmo assunto no Início). */
  supersededFrom?: Phase;
  /** Valor do agregado; `null` quando a fonte não respondeu. */
  read: (summary: DashboardSummaryDto) => number | null;
}

function journeyValue(summary: DashboardSummaryDto, key: DashboardSummaryDto["commercialJourney"][number]["key"]): number | null {
  const stage = summary.commercialJourney.find((item) => item.key === key);
  return stage && stage.status === "available" ? stage.value : null;
}

function financeValue(summary: DashboardSummaryDto, field: "netCashFlow" | "payablesOpen"): number | null {
  return summary.financeOverview.status === "available" ? summary.financeOverview[field] : null;
}

export const HOME_CARDS: Readonly<Record<HomeCardId, HomeCardDefinition>> = {
  caixa_hoje: {
    id: "caixa_hoje",
    title: "Caixa",
    basis: "period",
    format: "brl",
    source: "Financeiro — recebido menos pago no período, sem conciliação bancária.",
    href: "/dashboard/financeiro",
    // Com só um dos lados, o saldo sairia pela metade.
    access: ["finance_receivables", "finance_payables"],
    dataset: "finance",
    availableFrom: "F1",
    // F3-I8: "Saldo de hoje" (saldo real das contas, conferido com o razão) substitui o "recebido menos pago no período".
    supersededFrom: "F3",
    read: (summary) => financeValue(summary, "netCashFlow"),
  },
  a_receber: {
    id: "a_receber",
    title: "A receber",
    basis: "current",
    format: "brl",
    source: "Financeiro — contas a receber em aberto ou vencidas hoje.",
    href: "/dashboard/financeiro",
    access: ["finance_receivables"],
    dataset: "finance",
    availableFrom: "F1",
    read: (summary) => {
      const metric = summary.metrics.find((item) => item.key === "receivables_open");
      return metric && metric.status === "available" ? metric.value : null;
    },
  },
  a_pagar: {
    id: "a_pagar",
    title: "A pagar",
    basis: "current",
    format: "brl",
    source: "Financeiro — contas a pagar em aberto hoje.",
    href: "/dashboard/financeiro",
    access: ["finance_payables"],
    dataset: "finance",
    availableFrom: "F1",
    read: (summary) => financeValue(summary, "payablesOpen"),
  },
  vendas_mes: {
    id: "vendas_mes",
    title: "Vendas",
    basis: "period",
    format: "brl",
    source: "Vendas — vendas confirmadas no período.",
    href: "/dashboard/vendas",
    access: ["sales"],
    dataset: "sales",
    availableFrom: "F1",
    read: (summary) => journeyValue(summary, "sales"),
  },
  estoque_baixo: {
    id: "estoque_baixo",
    title: "Estoque baixo",
    basis: "current",
    format: "int",
    source: "Estoque — produtos abaixo do mínimo.",
    href: "/dashboard/estoque",
    access: ["inventory"],
    dataset: "modules",
    // O resumo do Início ainda não conta estoque; o cartão entra quando a fonte existir. F2-J1: a
    // virada para F2 o anunciaria sem número (read devolve null); a fonte é do estoque (F5).
    availableFrom: "F5",
    // F5-H3: a partir da F5 o cartão "Estoque" (`OperationsCards`) responde com os números do servidor do estoque (abaixo do mínimo e
    // lotes vencendo) e este sai: nunca dois números do mesmo assunto no Início.
    supersededFrom: "F5",
    read: () => null,
  },
  agenda_hoje: {
    id: "agenda_hoje",
    title: "Para fazer hoje",
    basis: "current",
    format: "int",
    source: "Tarefas com prazo para hoje. Os compromissos da agenda ainda não entram nesta conta.",
    href: "/dashboard/tarefas",
    access: ["tasks"],
    dataset: "tasks",
    availableFrom: "F1",
    read: (summary) => (summary.operationOverview.tasks.status === "available" ? summary.operationOverview.tasks.dueToday : null),
  },
  atendimentos_abertos: {
    id: "atendimentos_abertos",
    title: "Atendimentos abertos",
    basis: "current",
    format: "int",
    source: "Atendimento — conversas aguardando resposta ou em atendimento.",
    href: "/dashboard/mensagens",
    access: ["inbox"],
    dataset: "whatsapp",
    availableFrom: "F1",
    read: (summary) => {
      const service = summary.serviceOverview;
      if (service.status !== "available" || service.awaitingTeamResponse == null || service.inProgress == null) return null;
      return service.awaitingTeamResponse + service.inProgress;
    },
  },
};

export type CanView = (resource: AccessResource) => boolean;

/**
 * F3-I8 — as quatro respostas do dono (PROPOSTA §3/§4): quanto tenho, o que entra e sai, quem me deve e se o mês fecha no
 * azul. Cada uma diz de onde vem o número. Diferente dos cartões acima, estas não leem `/api/dashboard/summary`: leem os
 * saldos e o fluxo de caixa do razão (B6) e os títulos atrasados (B5), as mesmas fontes das telas de destino.
 *
 * O acesso é o do servidor para a fonte: saldos e fluxo pedem "Contas bancárias: ver"; atrasados, "Contas a receber: ver".
 */
export const FINANCE_ANSWER_IDS = ["saldo_hoje", "entra_e_sai", "atrasados", "mes_no_azul"] as const;
export type FinanceAnswerId = (typeof FINANCE_ANSWER_IDS)[number];

export interface FinanceAnswerDefinition {
  id: FinanceAnswerId;
  /** A pergunta do dono, com as palavras dele. */
  title: string;
  /** Texto "Fonte: …" mostrado no cartão. */
  source: string;
  /** Todos exigidos (`view`), como a API da fonte exige. */
  access: readonly AccessResource[];
  availableFrom: Phase;
}

export const FINANCE_ANSWERS: Readonly<Record<FinanceAnswerId, FinanceAnswerDefinition>> = {
  saldo_hoje: {
    id: "saldo_hoje",
    title: "Saldo de hoje",
    source: "Contas bancárias — saldo de cada conta até hoje, calculado com os lançamentos pagos e recebidos.",
    access: ["bank_accounts"],
    availableFrom: "F3",
  },
  entra_e_sai: {
    id: "entra_e_sai",
    title: "Entra e sai em 7 e 30 dias",
    source: "Fluxo de caixa — contas a receber e a pagar em aberto, pelo vencimento (dia útil do banco). O atrasado fica de fora.",
    access: ["bank_accounts"],
    availableFrom: "F3",
  },
  atrasados: {
    id: "atrasados",
    title: "Quem está atrasado",
    source: "Contas a receber — parcelas vencidas e ainda não recebidas, das mais antigas para as mais novas.",
    access: ["finance_receivables"],
    availableFrom: "F3",
  },
  mes_no_azul: {
    id: "mes_no_azul",
    title: "O mês fecha no azul?",
    source: "Fluxo de caixa — o que entrou e saiu neste mês mais o que ainda está previsto até o último dia.",
    access: ["bank_accounts"],
    availableFrom: "F3",
  },
};

/** As respostas que a pessoa pode ver e que já funcionam nesta fase, na ordem das perguntas. */
export function visibleFinanceAnswers(can: CanView, phase: Phase = CURRENT_PHASE): FinanceAnswerDefinition[] {
  return FINANCE_ANSWER_IDS
    .map((id) => FINANCE_ANSWERS[id])
    .filter((answer) => isAvailable(answer.availableFrom, phase) && answer.access.every((resource) => can(resource)));
}

/**
 * F4-I7 — cartão "Notas fiscais" do Início: pendentes, rejeitadas e NF-e recebidas a manifestar. Como as quatro respostas
 * financeiras, não lê `/api/dashboard/summary`: lê os contadores do servidor das notas (`/api/fiscal/v2/documents`) e das
 * recebidas (`/api/fiscal/v2/received`). Vale para todo ramo (DEC-63: o ramo muda a ordem, não o que existe).
 */
export const FISCAL_NOTES_CARD = {
  title: "Notas fiscais",
  /** Texto "De onde veio: …" mostrado no cartão. */
  source: "Notas fiscais — notas pendentes e rejeitadas contadas pelo servidor, e NF-e recebidas que esperam a sua manifestação.",
  href: FISCAL_PATH,
  /** Todos exigidos (`view`) para o cartão existir; a linha "A manifestar" pede também `fiscal_received`. */
  access: ["fiscal"] as readonly AccessResource[],
  receivedAccess: "fiscal_received" as AccessResource,
  availableFrom: "F4" as Phase,
} as const;

/** Cartões do ramo, na ordem do ramo, só os que a pessoa pode ver e que funcionam nesta fase. */
export function visibleHomeCards(
  ids: readonly HomeCardId[],
  can: CanView,
  deniedDatasets: ReadonlySet<DashboardResource>,
  phase: Phase = CURRENT_PHASE,
): HomeCardDefinition[] {
  return ids
    .map((id) => HOME_CARDS[id])
    .filter((card) => isAvailable(card.availableFrom, phase)
      && !(card.supersededFrom && isAvailable(card.supersededFrom, phase))
      && card.access.every((resource) => can(resource))
      && !deniedDatasets.has(card.dataset));
}

export type HomeCardState =
  | { status: "carregando" }
  | { status: Extract<MetricStatus, "indisponivel"> }
  | { status: Extract<MetricStatus, "ok" | "zero">; value: number };

export interface SummaryQueryState {
  isError: boolean;
  isLoading: boolean;
  data: DashboardSummaryDto | undefined;
}

/** Estado do número: falha nunca vira zero; zero só quando a fonte respondeu zero. */
export function homeCardState(card: HomeCardDefinition, query: SummaryQueryState): HomeCardState {
  if (query.isError) return { status: "indisponivel" };
  if (!query.data) return query.isLoading ? { status: "carregando" } : { status: "indisponivel" };
  if (query.data.availability === "unavailable") return { status: "indisponivel" };
  const value = card.read(query.data);
  if (value == null || !Number.isFinite(value)) return { status: "indisponivel" };
  return value === 0 ? { status: "zero", value: 0 } : { status: "ok", value };
}
