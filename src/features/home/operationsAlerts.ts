/**
 * F5-H3 (REQ-F5-110) — avisos do sino para estoque, compras e caixa. Só o que o servidor já contou: o navegador escreve o texto,
 * não conta, não soma e não decide prazo (o limite de horas do turno e os dias da nota esperando entrada são do servidor/da regra
 * do aviso). Cada aviso tem id estável e aparece UMA vez; contagem zero, ausente ou de fonte sem acesso não gera aviso.
 */
import { STALE_NOTE_DAYS } from "./stale-note-days";

export interface OperationsAlert {
  /** Estável entre leituras: o mesmo aviso nunca aparece duas vezes. */
  id: string;
  kind: "estoque-minimo" | "lotes-vencendo" | "pedidos-aprovacao" | "notas-sem-entrada" | "custo-subiu" | "turno-longo" | "vendas-offline" | "vendas-offline-aprovacao" | "vendas-fora-do-normal" | "numero-mudou-de-dono";
  title: string;
  detail: string;
  to: string;
  /** O que o link faz ("Ver a reposição", "Abrir o caixa"). */
  actionLabel: string;
}

export interface OperationsAlertInput {
  /** Produtos abaixo do mínimo sem pedido que cubra (total do servidor); `null` = sem acesso ou sem resposta. */
  belowMinimum: number | null;
  /** Lotes com alerta de validade (`count` do servidor) e a mensagem do mais urgente. */
  expiringLots: { count: number; first: string | null } | null;
  /** Pedidos de compra aguardando aprovação (contador do servidor); só para quem pode aprovar. */
  pendingApproval: number | null;
  /** Notas recebidas esperando entrada há 3 dias ou mais (total do servidor). */
  staleNotes: number | null;
  /** Turnos abertos há mais de `thresholdHours` h (contados pelo servidor) e o mais antigo. */
  longShifts: { count: number; thresholdHours: number; oldest: { terminalName: string | null; operator: string; hoursOpen: number } | null } | null;
  offlinePending: number | null;
  /** Vendas offline abaixo da alçada de desconto (contador do servidor); só para quem pode aprovar vendas. */
  offlineApprovals?: number | null;
  /** Vendas offline fora do normal dos últimos 7 dias (contador do servidor); só para quem pode aprovar vendas. */
  offlineUnusual?: number | null;
  /** Números que mudaram de dono nos últimos 7 dias (contador do servidor); só para quem aprova no atendimento. */
  numberChanges?: number | null;
  /** Alertas de alta do custo de compra (lista do servidor) e a mensagem do mais novo. */
  costAlerts: { count: number; first: string | null } | null;
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** Os avisos que valem agora, na ordem: estoque, compras, custo, caixa. */
export function buildOperationsAlerts(input: OperationsAlertInput): OperationsAlert[] {
  const alerts: OperationsAlert[] = [];
  const { belowMinimum, expiringLots, pendingApproval, staleNotes, longShifts, offlinePending, offlineApprovals = null, offlineUnusual = null, numberChanges = null, costAlerts } = input;

  if (belowMinimum !== null && belowMinimum > 0) {
    alerts.push({
      id: "estoque-minimo", kind: "estoque-minimo",
      title: plural(belowMinimum, "produto abaixo do mínimo", "produtos abaixo do mínimo"),
      detail: "O disponível está no mínimo ou abaixo e nenhum pedido de compra cobre. Veja a sugestão de compra.",
      to: "/dashboard/estoque?aba=indicadores", actionLabel: "Ver a reposição",
    });
  }
  if (expiringLots && expiringLots.count > 0) {
    alerts.push({
      id: "lotes-vencendo", kind: "lotes-vencendo",
      title: plural(expiringLots.count, "lote vencendo", "lotes vencendo"),
      detail: expiringLots.first ?? "Há lote com saldo perto da validade. Venda, use ou dê baixa antes que perca.",
      to: "/dashboard/estoque?aba=lotes", actionLabel: "Ver os lotes",
    });
  }
  if (pendingApproval !== null && pendingApproval > 0) {
    alerts.push({
      id: "pedidos-aprovacao", kind: "pedidos-aprovacao",
      title: plural(pendingApproval, "pedido de compra aguardando aprovação", "pedidos de compra aguardando aprovação"),
      detail: "Confira o pedido e aprove ou recuse para a compra seguir.",
      to: "/dashboard/compras?aba=pedidos", actionLabel: "Ver os pedidos",
    });
  }
  if (staleNotes !== null && staleNotes > 0) {
    alerts.push({
      id: "notas-sem-entrada", kind: "notas-sem-entrada",
      title: plural(staleNotes, `nota recebida sem entrada há ${STALE_NOTE_DAYS} dias ou mais`, `notas recebidas sem entrada há ${STALE_NOTE_DAYS} dias ou mais`),
      detail: "A mercadoria da nota ainda não entrou no estoque. Dê a entrada pela nota.",
      to: "/dashboard/compras?aba=notas", actionLabel: "Dar entrada",
    });
  }
  if (costAlerts && costAlerts.count > 0) {
    alerts.push({
      id: "custo-subiu", kind: "custo-subiu",
      title: plural(costAlerts.count, "produto com o custo de compra em alta", "produtos com o custo de compra em alta"),
      detail: costAlerts.first ?? "O último recebimento custou mais de 10 % acima do anterior. Confira o fornecedor e o preço de venda.",
      to: "/dashboard/compras?aba=recebimentos", actionLabel: "Ver os recebimentos",
    });
  }
  if (longShifts && longShifts.count > 0) {
    const oldest = longShifts.oldest;
    const where = oldest ? `O mais antigo: ${oldest.terminalName ?? "Caixa"}, de ${oldest.operator}, aberto há ${oldest.hoursOpen} h. ` : "";
    alerts.push({
      id: "turno-longo", kind: "turno-longo",
      title: plural(longShifts.count, `turno aberto há mais de ${longShifts.thresholdHours} h`, `turnos abertos há mais de ${longShifts.thresholdHours} h`),
      detail: `${where}Feche o turno ou confirme que ainda está em uso.`,
      to: "/dashboard/caixa", actionLabel: "Abrir o caixa",
    });
  }
  if (offlinePending !== null && offlinePending > 0) {
    alerts.push({
      id: "vendas-offline", kind: "vendas-offline",
      title: plural(offlinePending, "venda offline com pendência", "vendas offline com pendência"),
      detail: "A venda chegou, mas falta resolver: dar a baixa do estoque agora ou estornar a venda.",
      to: "/dashboard/caixa", actionLabel: "Resolver pendências",
    });
  }
  if (offlineApprovals !== null && offlineApprovals > 0) {
    alerts.push({
      id: "vendas-offline-aprovacao", kind: "vendas-offline-aprovacao",
      title: plural(offlineApprovals, "venda offline precisa de aprovação do gerente", "vendas offline precisam de aprovação do gerente"),
      detail: "O preço ficou abaixo do desconto permitido. Confira e aprove ou conteste.",
      to: "/dashboard/caixa", actionLabel: "Ver as vendas",
    });
  }
  if (offlineUnusual !== null && offlineUnusual > 0) {
    alerts.push({
      id: "vendas-fora-do-normal", kind: "vendas-fora-do-normal",
      title: plural(offlineUnusual, "venda sem internet fora do normal", "vendas sem internet fora do normal"),
      detail: "Quantidade, valor, data ou aparelho diferente do costume nos últimos 7 dias. Confira com quem estava no caixa.",
      to: "/dashboard/caixa", actionLabel: "Conferir as vendas",
    });
  }
  if (numberChanges !== null && numberChanges > 0) {
    alerts.push({
      id: "numero-mudou-de-dono", kind: "numero-mudou-de-dono",
      title: plural(numberChanges, "número de telefone mudou de dono", "números de telefone mudaram de dono"),
      detail: "A equipe separou o histórico nos últimos 7 dias. Confira; se foi engano, abra a conversa antiga e desfaça em até 30 dias.",
      to: "/dashboard/mensagens", actionLabel: "Ver as conversas",
    });
  }
  return alerts;
}
