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
  billingReason?: string;
  /** Instante do fato na Stripe (pagamento: paid_at; demais: event.created). */
  occurredAt: string;
  stripeEventId: string;
};

/**
 * O fato novo substitui o guardado? Só o mais recente; no mesmo segundo (resolução da Stripe) vence o encerramento da
 * contestação, depois o que bloqueia e, entre iguais, o maior valor. A mesma regra está no SQL de billing.database-client.ts (recordPaymentMovement).
 */
export function movementReplaces(existing: PaymentMovement | undefined, incoming: PaymentMovement): boolean {
  if (!existing) return true;
  const left = Date.parse(existing.occurredAt);
  const right = Date.parse(incoming.occurredAt);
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
 *    (a fatura estornada já tinha sido substituída). Ele tem de ser a mensalidade do ciclo ou cobrir o valor devolvido (uma
 *    fatura avulsa de centavos não sustenta) e não pode estar, ele mesmo, estornado ou contestado.
 */
export function paymentReversedAt(movements: readonly PaymentMovement[]): string | undefined {
  const payments = movements.filter((item) => item.kind === 'payment' && item.amountCents > 0);
  const standing = movements.filter((item) => {
    if (item.kind === 'payment' || !item.blocks) return false;
    const at = Date.parse(item.occurredAt);
    if (item.periodEnd && Date.parse(item.periodEnd) <= at) return false;
    return !payments.some((payment) =>
      payment.reference !== item.invoiceId
      && (Date.parse(payment.occurredAt) > at || coversLaterPeriod(payment, item))
      && (payment.billingReason === 'subscription_cycle' || payment.amountCents >= item.chargeAmountCents)
      && !movements.some((other) => other.kind !== 'payment' && other.blocks && other.invoiceId === payment.reference));
  });
  return standing.map((item) => item.occurredAt).sort().at(-1);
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
