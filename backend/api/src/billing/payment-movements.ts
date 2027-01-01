/**
 * Pagamentos, estornos e contestações das faturas do PRÓPRIO DZ23.
 *
 * Fica fora da linha da assinatura de propósito: a Stripe não garante a ordem dos avisos e o status da assinatura continua
 * `active` depois de um estorno. Aqui cada fatura paga, cobrança estornada ou contestação guarda o último fato conhecido, com o
 * instante em que ele aconteceu na Stripe; o acesso é calculado desses fatos, então a ordem de chegada não muda o resultado.
 */
export type PaymentMovementKind = 'payment' | 'refund' | 'dispute';

export type PaymentMovement = {
  stripeSubscriptionId: string;
  kind: PaymentMovementKind;
  /** Fatura (payment), cobrança (refund) ou contestação (dispute). Única com o tipo. */
  reference: string;
  /** Estorno total ou contestação não resolvida a favor do DZ23. Pagamento nunca bloqueia. */
  blocks: boolean;
  /** Contestação encerrada (ganha, perdida ou desfeita): é o último capítulo e vence outro aviso do mesmo segundo. */
  settled?: boolean;
  /** Centavos: valor pago, total já estornado da cobrança ou valor contestado. */
  amountCents: number;
  /** Centavos da cobrança inteira (estorno e contestação); no pagamento, o mesmo valor pago. */
  chargeAmountCents: number;
  /** Fatura a que o estorno ou a contestação se refere. */
  invoiceId?: string;
  /** Fim do período da fatura. */
  periodEnd?: string;
  /** Motivo da fatura na Stripe. Na devolução e na contestação, só quando o pagamento era a diferença de uma troca (`PLAN_DIFFERENCE`). */
  billingReason?: string;
  /** Diferença de uma troca devolvida ou contestada: até quando ia o período que já estava pago antes dela. */
  previousPeriodEnd?: string;
  /** Contestação: quando o banco tirou o dinheiro. O tempo entre isto e a vitória é o que a pessoa pode ter ficado sem plano. */
  openedAt?: string;
  /** Instante do fato na Stripe (pagamento: paid_at; demais: event.created). */
  occurredAt: string;
  stripeEventId: string;
};

/** Motivo que a Stripe dá à fatura da diferença de uma troca de plano. */
export const PLAN_DIFFERENCE = 'subscription_update';

/**
 * O fato novo substitui o guardado? Só o mais recente; no mesmo segundo (resolução da Stripe) vence o encerramento da
 * contestação, depois o que bloqueia e, entre iguais, o maior valor. Contestação já encerrada guarda o instante em que terminou: outro aviso
 * dela, com o mesmo desfecho, não o adia. Achada já encerrada pela conferência, ela entra com a data da abertura até chegar o aviso de verdade. A mesma regra está no SQL de billing.database-client.ts (recordPaymentMovement).
 */
export function movementReplaces(existing: PaymentMovement | undefined, incoming: PaymentMovement): boolean {
  if (!existing) return true;
  const left = Date.parse(existing.occurredAt);
  const right = Date.parse(incoming.occurredAt);
  if (left !== right && existing.settled && incoming.settled && existing.blocks === incoming.blocks) {
    const opened = incoming.openedAt ? Date.parse(incoming.openedAt) : Infinity;
    return right > opened && (left <= opened || right < left);
  }
  if (left !== right) return right > left;
  if (Boolean(existing.settled) !== Boolean(incoming.settled)) return Boolean(incoming.settled);
  if (existing.blocks !== incoming.blocks) return incoming.blocks;
  return incoming.amountCents >= existing.amountCents;
}

/**
 * Instante do estorno ou da contestação que tira o acesso agora; undefined = nada tira.
 *
 *  - estorno parcial não bloqueia (abatimento combinado); total ou contestação aberta/perdida, sim;
 *  - estorno de um período que já tinha acabado quando ele aconteceu é acerto do passado: não tira o mês pago em curso;
 *  - um pagamento de OUTRA fatura sustenta o acesso se foi feito DEPOIS do estorno ou se cobre um período que termina depois
 *    (a fatura estornada já tinha sido substituída; a diferença de uma troca não, porque abateu o próprio dinheiro estornado). Ele tem de ser
 *    a mensalidade do ciclo ou cobrir o valor devolvido (uma fatura avulsa de centavos não sustenta) e não pode estar, ele mesmo, estornado ou
 *    contestado;
 *  - a mesma fatura devolvida e também contestada é um dinheiro só: vale o primeiro instante em que ele voltou;
 *  - devolvida só a diferença de uma troca, a mensalidade continua paga: o plano volta ao que ela paga (planEntitlement), e o acesso fica
 *    enquanto houver período pago sem ela.
 */
export function paymentReversedAt(movements: readonly PaymentMovement[]): string | undefined {
  return standingReversals(movements).map((item) => item.occurredAt).sort().at(-1);
}

/**
 * O dinheiro que sustentava o acesso saiu de vez (estorno total ou contestação perdida): a renovação para. Contestação ainda aberta não basta.
 * Sai de todos os fatos, e não do último aviso: assim a ordem de chegada não muda se a próxima renovação cobra.
 */
export function paymentLostForGood(movements: readonly PaymentMovement[]): boolean {
  return standingReversals(movements).some((item) => item.kind === 'refund' || item.settled === true);
}

function standingReversals(movements: readonly PaymentMovement[]): PaymentMovement[] {
  const payments = movements.filter((item) => item.kind === 'payment' && item.amountCents > 0);
  const reversed = (invoiceId: string) => movements.some((other) => other.kind !== 'payment' && other.blocks && other.invoiceId === invoiceId);
  return movements.filter((item) => {
    if (item.kind === 'payment' || !item.blocks) return false;
    const at = Math.min(...movements.flatMap((other) => (other === item || (other.kind !== 'payment' && other.blocks && other.invoiceId && other.invoiceId === item.invoiceId)
      ? [Date.parse(other.occurredAt)] : [])));
    const later = (instant: string | undefined) => instant !== undefined && Date.parse(instant) > at;
    if (item.periodEnd && !later(item.periodEnd)) return false;
    if (item.billingReason === PLAN_DIFFERENCE && (later(item.previousPeriodEnd)
      || payments.some((payment) => payment.billingReason !== PLAN_DIFFERENCE && later(payment.periodEnd) && !reversed(payment.reference)))) return false;
    return !payments.some((payment) =>
      payment.reference !== item.invoiceId
      && (Date.parse(payment.occurredAt) > at || (payment.billingReason !== PLAN_DIFFERENCE && coversLaterPeriod(payment, item)))
      && (payment.billingReason === 'subscription_cycle' || payment.amountCents >= item.chargeAmountCents)
      && !reversed(payment.reference));
  });
}

function coversLaterPeriod(payment: PaymentMovement, reversed: PaymentMovement): boolean {
  return Boolean(payment.periodEnd && reversed.periodEnd && Date.parse(payment.periodEnd) > Date.parse(reversed.periodEnd));
}

/** Contestação que não muda mais de situação. */
export function disputeSettled(status: string | undefined): boolean {
  return status === 'won' || status === 'lost' || status === 'warning_closed' || status === 'prevented';
}

/** Contestação que não tira o acesso: ganha, só um aviso prévio do banco ou resolvida antes de virar contestação. */
export function disputeBlocks(status: string | undefined): boolean {
  return !(status === 'won' || status === 'prevented' || status?.startsWith('warning_'));
}
