/** F3-I7 — palavras da tela: o grupo do DRE em português do dia a dia e o porquê de cada cadeado. */
import type { DreGroup } from "./api";

export const DRE_GROUP_LABELS: Record<DreGroup, string> = {
  receita_bruta: "Vendas e serviços",
  deducoes: "Impostos sobre vendas e devoluções",
  custos: "Custo do que você vende",
  despesas_operacionais: "Despesas do dia a dia",
  receitas_financeiras: "Receitas financeiras (juros recebidos)",
  despesas_financeiras: "Despesas financeiras (juros e tarifas)",
  outras_receitas: "Outras receitas",
  outras_despesas: "Outras despesas",
  impostos_sobre_lucro: "Impostos sobre o lucro",
  investimentos: "Investimentos (compra de equipamentos)",
  retiradas: "Retirada dos sócios",
};

export const DRE_GROUP_ORDER = Object.keys(DRE_GROUP_LABELS) as DreGroup[];

/** Grupos que fazem sentido para cada tipo (o servidor aceita qualquer um; a tela guia). */
export const GROUPS_BY_KIND: Record<"receita" | "despesa", readonly DreGroup[]> = {
  receita: ["receita_bruta", "receitas_financeiras", "outras_receitas"],
  despesa: ["deducoes", "custos", "despesas_operacionais", "despesas_financeiras", "outras_despesas", "impostos_sobre_lucro", "investimentos", "retiradas"],
};

const LOCK_REASONS: Record<string, string> = {
  tarifas: "O DZ23 lança aqui, sozinho, a tarifa que o provedor de cobrança ou o banco cobra de você. Sem esta categoria, a tarifa não teria onde cair.",
  juros_recebidos: "O DZ23 lança aqui os juros e a multa que seus clientes pagam em atraso.",
  juros_pagos: "O DZ23 lança aqui os juros e a multa que você paga em atraso.",
  descontos_obtidos: "O DZ23 lança aqui o desconto que você ganha ao pagar uma conta.",
  descontos_concedidos: "O DZ23 lança aqui o desconto que você dá ao receber uma conta.",
  comissoes: "O DZ23 lança aqui as comissões de vendas quando elas são pagas.",
  vendas_produtos: "O DZ23 lança aqui as vendas de produtos e do caixa (PDV).",
  servicos: "O DZ23 lança aqui as vendas de serviços e os contratos.",
  retiradas: "O DZ23 lança aqui a retirada dos sócios, para ela não entrar como despesa do negócio.",
};

/** Por que a categoria tem cadeado (e o que ainda dá para mudar). */
export function lockReason(systemKey: string): string {
  const why = LOCK_REASONS[systemKey] ?? "O DZ23 lança sozinho nesta categoria e a procura pelo nome interno.";
  return `${why} Por isso ela não pode ser desativada nem mudar de tipo ou de grupo. O nome e a ordem você pode mudar.`;
}
