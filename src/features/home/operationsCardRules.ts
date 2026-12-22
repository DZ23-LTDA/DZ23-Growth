import type { BranchProfileKey } from "@/app/modules/branch-profiles";
import { CURRENT_PHASE, isAvailable, type Phase } from "@/app/modules/types";
import type { AccessResource } from "@/features/access/useAccess";

/**
 * F5-H3 (REQ-F5-110) — os quatro cartões do Início da F5: Estoque, Compras, Caixa e Ordens de serviço. Como as respostas do
 * financeiro (F3) e o cartão das notas (F4), não leem `/api/dashboard/summary`: cada linha lê o servidor da própria tela e mostra o
 * número que ele contou; o navegador não soma, não conta dia e não decide prazo.
 *
 * DEC-63 (menu enxuto por ramo): cada cartão só aparece para o ramo que usa a tela e para quem pode VER a tela (a regra do servidor
 * continua valendo em cada leitura). Nenhum cartão cria item de menu: todos levam a telas que já existem.
 * "Nada anunciado sem funcionar": só a partir da F5 (a virada de fase é da J1).
 */
export const OPERATIONS_CARD_IDS = ["estoque", "compras", "caixa", "ordens_servico"] as const;
export type OperationsCardId = (typeof OPERATIONS_CARD_IDS)[number];

export interface OperationsCardDefinition {
  id: OperationsCardId;
  title: string;
  /** Texto "De onde veio: …" mostrado no cartão. */
  source: string;
  href: string;
  /** Todos exigidos (`view`) para o cartão existir. */
  access: readonly AccessResource[];
  availableFrom: Phase;
}

export const OPERATIONS_CARDS: Readonly<Record<OperationsCardId, OperationsCardDefinition>> = {
  estoque: {
    id: "estoque",
    title: "Estoque",
    source: "Estoque — produtos com o disponível no mínimo ou abaixo e sem pedido que cubra (indicadores do estoque) e lotes com alerta de validade.",
    href: "/dashboard/estoque",
    access: ["inventory"],
    availableFrom: "F5",
  },
  compras: {
    id: "compras",
    title: "Compras",
    source: "Compras — pedidos por situação e notas de compra recebidas que ainda não deram entrada, contados pelo servidor.",
    href: "/dashboard/compras",
    access: ["purchases"],
    availableFrom: "F5",
  },
  caixa: {
    id: "caixa",
    title: "Caixa",
    source: "Caixa — turnos abertos e vendas offline com pendência, contados pelo servidor com o que o seu perfil vê.",
    href: "/dashboard/caixa",
    access: ["pos"],
    availableFrom: "F5",
  },
  ordens_servico: {
    id: "ordens_servico",
    title: "Ordens de serviço",
    source: "Ordens de serviço — as abertas hoje e as que esperam o aceite do cliente, contadas pelo servidor.",
    href: "/dashboard/ordens-de-servico",
    access: ["service_orders"],
    availableFrom: "F5",
  },
};

/**
 * Os cartões de cada ramo, na ordem em que o ramo trabalha. Comércio vende no caixa e repõe estoque; serviços só abre OS; indústria
 * cuida de estoque e compras; misto tem os quatro; sem ramo confirmado, todos (como o menu: nada some sem o ramo dizer).
 */
const BRANCH_CARDS: Readonly<Record<BranchProfileKey, readonly OperationsCardId[]>> = {
  comercio: ["caixa", "estoque", "compras"],
  servicos: ["ordens_servico"],
  industria: ["estoque", "compras"],
  misto: ["caixa", "ordens_servico", "estoque", "compras"],
  nao_definido: [...OPERATIONS_CARD_IDS],
};

export function operationsCardsForBranch(branch: BranchProfileKey): readonly OperationsCardId[] {
  return BRANCH_CARDS[branch];
}

export type CanView = (resource: AccessResource) => boolean;

/** Cartões do ramo, na ordem do ramo, só os que a pessoa pode ver e que já funcionam nesta fase. */
export function visibleOperationsCards(branch: BranchProfileKey, can: CanView, phase: Phase = CURRENT_PHASE): OperationsCardDefinition[] {
  return BRANCH_CARDS[branch]
    .map((id) => OPERATIONS_CARDS[id])
    .filter((card) => isAvailable(card.availableFrom, phase) && card.access.every((resource) => can(resource)));
}
