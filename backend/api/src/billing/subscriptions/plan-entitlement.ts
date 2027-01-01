import { TERMINAL_SUBSCRIPTION_STATUSES } from '../subscription-marker.js';

import type { BillingInterval } from '../billing.types.js';
import type { PaymentMovement } from '../payment-movements.js';
import type { ProviderPlanState } from '../stripe-plan-change.js';
import type { PaidInvoice } from '../stripe-subscription-snapshot.js';

/**
 * R-SEG-22: o plano a que a empresa tem direito é CALCULADO, nunca montado pela ordem em que os avisos chegam. Aqui só há contas: a mesma
 * entrada dá sempre a mesma resposta. Quem lê os fatos e faz os passos na Stripe é o PlanChangeService.
 *
 * Os fatos: a assinatura lida na Stripe agora, as faturas pagas, a devolução e a contestação de cada uma, e o que a pessoa pediu.
 */

/** Um pedaço do tempo pago: o plano que vale nele e quanto foi pago por ele (centavos; só o valor final é arredondado). */
export type PaidStretch = { priceId: string; since: string; until: string; cents: number };
/**
 * O que está pago: o plano de agora e até quando. `source`: a mensalidade ou a diferença de uma troca. `valid`: há pagamento que vale cobrindo
 * agora; false é o plano da mensalidade que foi devolvida, já sem acesso. `owner`: a assinatura do último trecho, a única que segue cobrando.
 * `stretches`: o tempo pago, trecho a trecho, a começar do atual. `givenBack`: quando a pessoa ficou sem plano nenhum por uma contestação que
 * depois foi ganha; esses dias voltaram para o fim.
 */
export type PaidRight = { priceId: string; until: string; source: 'base' | 'difference'; valid: boolean; owner: string; stretches: PaidStretch[]; givenBack: Array<{ since: string; until: string }> };
/** Nível do plano de um preço (maior = melhor) e de quantos em quantos meses ele é cobrado; undefined: preço que não é de plano nenhum. */
export type PlanLookup = (priceId: string) => { level: number; months: number } | undefined;
/** O que a pessoa pediu, gravado antes de falar com a Stripe. Sai só quando a leitura mostra o efeito. */
export type PlanIntent = {
  stripeSubscriptionId: string;
  /** Descida marcada para o próximo período. */
  next?: { priceId: string; interval: BillingInterval; markedAt: string };
  /** Troca pedida para agora. */
  now?: { priceId: string; requestedAt: string };
  /** Ainda falta conferir ou terminar alguma coisa: a rotina passa por ela. */
  open: boolean;
};

export type PlanStep =
  | { do: 'release' }
  | { do: 'void' }
  /** Desiste da cobrança da renovação que ainda não foi paga: o tempo já está pago. */
  | { do: 'waive' }
  | { do: 'move'; priceId: string; until: string }
  | { do: 'schedule'; priceId: string; interval: BillingInterval };

/** Um pedido sem resposta pode ser feito pela Stripe pouco depois; passado isto, a leitura vale. */
const LATE_ANSWER_MS = 60_000;
const DAY_MS = 86_400_000;

const at = (instant: string) => Date.parse(instant);
const same = (left: string | undefined, right: string | undefined) => (left && right ? at(left) === at(right) : left === right);

/** Algum pagamento foi devolvido ou contestado, agora ou antes? Sem isto, vale o que a assinatura diz, e as faturas nem são lidas. */
export const hasReversal = (movements: readonly PaymentMovement[]): boolean => movements.some((item) => item.kind !== 'payment');

/** Há contestação em aberto? O dinheiro ainda pode voltar para qualquer um dos lados. */
export const hasOpenDispute = (movements: readonly PaymentMovement[]): boolean =>
  movements.some((item) => item.kind === 'dispute' && item.blocks && !item.settled);

/** `list`: o que o trecho vale no preço de tabela; `cents`: o dinheiro que entrou por ele (com cupom, menos). `resumed`: quando um pagamento dele voltou a valer. */
type Stretch = { priceId: string; since: number; until: number; list: number; cents: number; source: PaidRight['source']; owner: string; resumed: number };
type Charged = PaidInvoice & { owner?: string };
type Span = { since: number; until: number };
type Played = { line: Stretch[]; spent: Stretch[]; givenBack: Span[] };

/**
 * O tempo pago da empresa, com as faturas que valem de todas as assinaturas dela, na ordem em que foram cobradas (R-SEG-24 e R-SEG-25). Fatura
 * devolvida por inteiro, ou com contestação aberta ou perdida, não conta, e volta inteira se a contestação for ganha. A conta é uma só: dinheiro pago
 * e válido vale tempo, pelo preço por dia do plano que ele paga. undefined: nenhum pagamento, nem os que voltaram, cobre agora.
 *
 *  - ciclo: compra o período dele;
 *  - troca: leva o que abateu do tempo que havia e compra o plano novo com isso mais o que foi pago. Crédito que voltou para o cliente não compra;
 *  - pago enquanto o plano longo estava suspenso: os dias já usados adiam o fim dele; os outros viram tempo dele, pelo valor;
 *  - sem plano nenhum por uma contestação que depois foi ganha: o relógio para, e esses dias voltam para o fim. Perdida, nada volta.
 *
 * O melhor plano vem primeiro. `own`: sem nada que valha, o plano continua o da mensalidade desta assinatura, já sem acesso.
 */
export function planEntitlement(invoices: readonly Charged[], movements: readonly PaymentMovement[], now: Date, planOf: PlanLookup, own?: string): PaidRight | undefined {
  const reversed = new Set(movements.flatMap((item) => (item.kind !== 'payment' && item.blocks && item.invoiceId ? [item.invoiceId] : [])));
  const charged = invoices.map((invoice, index) => ({ invoice, index }))
    .sort((left, right) => at(left.invoice.createdAt) - at(right.invoice.createdAt) || left.index - right.index).map(({ invoice }) => invoice);
  const right = (from: readonly Charged[], valid: boolean): PaidRight | undefined => {
    const { line: whole, givenBack } = playedBy(from, { movements, planOf, forgiving: !valid })(FOREVER);
    const line = after(whole, now.getTime());
    return line[0] && {
      priceId: line[0].priceId, until: iso(line.at(-1)!.until), source: line[0].source, valid, owner: line.at(-1)!.owner,
      stretches: line.map((item) => ({ priceId: item.priceId, since: iso(item.since), until: iso(item.until), cents: item.cents })),
      givenBack: givenBack.map(({ since, until }) => ({ since: iso(since), until: iso(until) })),
    };
  };
  return right(charged, true) ?? right(charged.filter((invoice) => (own === undefined || invoice.owner === own) && (!reversed.has(invoice.id) || !invoice.previousEnd)), false);
}

/** `forgiving`: o que voltou de vez conta como se valesse. */
type Rules = { movements: readonly PaymentMovement[]; planOf: PlanLookup; forgiving: boolean };
const FOREVER = Infinity;

/** Quando o dinheiro da fatura não valeu: da devolução em diante, e da retirada pela contestação até ela ser ganha. */
const suspensionsOf = (invoiceId: string, { movements, forgiving }: Rules): Span[] => movements.flatMap((item) => {
  if (item.kind === 'payment' || item.invoiceId !== invoiceId || (item.blocks && forgiving) || !(item.blocks || item.openedAt)) return [];
  const span = { since: at(item.openedAt ?? item.occurredAt), until: item.blocks ? FOREVER : at(item.occurredAt) };
  return span.until > span.since ? [span] : [];
});

/**
 * O tempo pago como se sabia em cada instante: só com as faturas que valiam nele. É assim que se vê se, durante uma contestação que depois foi
 * ganha, a pessoa tinha algum plano pago (o relógio corre) ou nenhum (o relógio para). `FOREVER`: com tudo o que se sabe hoje.
 */
function playedBy(charged: readonly Charged[], rules: Rules): (instant: number) => Played {
  const off = new Map(charged.map((invoice) => [invoice.id, suspensionsOf(invoice.id, rules)]));
  const all = [...off.values()].flat();
  const known = new Map<number, Played>();
  const played = (instant: number): Played => {
    const counts = charged.filter(({ id }) => !off.get(id)!.some(({ since, until }) => since <= instant && (until > instant || until === FOREVER)));
    const result = known.get(instant) ?? play(counts, rules, idle(instant), instant);
    known.set(instant, result);
    return result;
  };
  /** Os pedaços de contestação já ganha em que nenhum pagamento valia. Cada pedaço olha só para o que se sabia no começo dele. */
  const idle = (instant: number): Span[] => {
    const won = all.filter(({ until }) => until !== FOREVER && until <= instant);
    const marks = [...new Set(won.length ? all.flatMap(({ since, until }) => [since, until]) : [])].filter((mark) => mark !== FOREVER && mark <= instant).sort((left, right) => left - right);
    return marks.slice(1).flatMap((until, index) => {
      const since = marks[index]!;
      if (!won.some((span) => span.since <= since && span.until >= until)) return [];
      const { spent, line } = played(since);
      return outside({ since, until }, [...spent, ...line]);
    });
  };
  return played;
}

/** `idle`: quando a pessoa ficou sem plano nenhum por contestação ganha, em ordem. `instant`: até quando se sabe. */
function play(charged: readonly Charged[], rules: Rules, idle: Span[], instant: number): Played {
  const { movements, planOf } = rules;
  let line: Stretch[] = [];
  const spent: Stretch[] = [];
  // O que foi pago com o plano longo suspenso, até o instante em que ele voltou.
  let meanwhile: Charged[] = [];
  let back = 0;
  const givenBack: Span[] = [];
  /** O relógio para em cada pedaço sem plano que começou até o instante dado. */
  const pause = (limit: number) => {
    for (const gap of idle.filter(({ since }) => since <= limit)) {
      idle = idle.filter((item) => item !== gap);
      const rest = after(line, gap.since);
      if (!rest.length) continue;
      line = [...before(line, gap.since), ...pack(rest, gap.until)];
      givenBack.push(gap);
    }
  };
  const rejoin = () => {
    if (!meanwhile.length) return;
    const other = playedBy(meanwhile, rules)(instant);
    const covered = before([...other.spent, ...other.line], back);
    const without = idle.filter(({ since }) => since < back);
    idle = idle.filter(({ since }) => since >= back);
    givenBack.push(...without);
    // Os dias usados no outro plano, e os que a contestação deixou sem plano nenhum, param o relógio do longo.
    const main = pack(after(line, back - length(covered) - length(without)), back);
    const left = after(other.line, back);
    spent.push(...before(line, at(meanwhile[0]!.start)), ...covered);
    const lead = leads(left, main, planOf) ? left : main;
    line = (lead === main ? left : main).reduce((all, item) => absorb(all, item, planOf), lead);
    meanwhile = [];
  };
  for (const invoice of charged) {
    const [since, until] = [at(invoice.start), at(invoice.end)];
    if (until <= since) continue;
    if (meanwhile.length && since >= back) rejoin();
    if (!meanwhile.length) pause(since);
    const left = after(line, since);
    const deal = invoice.previousEnd ? abate(before(left, at(invoice.previousEnd)), invoice, planOf) : undefined;
    const resumed = Math.max(0, ...left.map((item) => item.resumed));
    // A troca feita noutra assinatura só abate o que era dela, e não o plano longo que estava suspenso.
    const elsewhere = left.every((item) => item.owner !== (invoice.owner ?? ''));
    if (meanwhile.length || (left.length && resumed > since && (!deal || deal.kept.length || elsewhere))) {
      if (!meanwhile.length) back = resumed;
      meanwhile.push(invoice);
      continue;
    }
    spent.push(...before(line, since));
    const paid = Math.max(0, invoice.valueCents - returnedOf(invoice.id, movements));
    const bought: Stretch = { priceId: invoice.priceId, since, until, list: invoice.priceCents, cents: paid, source: deal ? 'difference' : 'base', owner: invoice.owner ?? '', resumed: resumedAt(invoice.id, movements, instant) };
    if (!deal) { line = absorb(left, bought, planOf); continue; }
    const rest = pack([...deal.kept, ...after(left, at(invoice.previousEnd!))], since);
    const time = seconds((until - since) * deal.share);
    line = time > 0 ? addPeriod(rest, {
      ...bought, until: since + time, list: invoice.priceCents * deal.share, cents: Math.min(invoice.priceCents, paid + deal.cents), resumed: Math.max(bought.resumed, deal.resumed),
    }, planOf) : rest;
  }
  rejoin();
  pause(FOREVER);
  return { line, spent, givenBack };
}

/** Quem recebe o tempo do outro: o ciclo mais longo, que tem o menor preço por dia; no mesmo ciclo, o que está em uso se for mensal ou melhor. */
function leads(inUse: readonly Stretch[], other: readonly Stretch[], planOf: PlanLookup): boolean {
  const best = (line: readonly Stretch[], measure: 'level' | 'months') => Math.max(0, ...line.map((item) => planOf(item.priceId)?.[measure] ?? 0));
  const [mine, others] = [best(inUse, 'months'), best(other, 'months')];
  return inUse.length > 0 && (mine > others || (mine === others && (mine <= 1 || best(inUse, 'level') > best(other, 'level'))));
}

/**
 * O que a troca abateu do tempo que havia. `share`: a parte do período novo que ficou paga (menos de 1: um pagamento abatido voltou para o
 * cliente). `kept`: o que havia além do abatido, que não se perde. Diferença de menos de um dia é arredondamento.
 */
function abate(used: Stretch[], { priceCents, creditCents = 0, creditPriceId }: Charged, planOf: PlanLookup): { share: number; cents: number; kept: Stretch[]; resumed: number } {
  // A Stripe abate pelo preço de tabela; o crédito que nós calculamos, sem preço de plano, é o dinheiro que entrou.
  const measure = planOf(creditPriceId ?? '') ? 'list' : 'cents';
  const [worth, cents] = [total(used, measure), total(used, 'cents')];
  const even = Math.abs(worth - creditCents) <= (worth / (length(used) || 1)) * DAY_MS;
  const taken = even ? 1 : Math.min(1, creditCents / (worth || 1));
  const backed = even ? creditCents : Math.min(creditCents, worth);
  return {
    share: priceCents > 0 ? Math.min(1, (Math.max(0, priceCents - creditCents) + backed) / priceCents) : 1,
    cents: Math.round(cents * taken),
    kept: taken < 1 ? used.map((item) => ({ ...item, until: item.since + seconds((item.until - item.since) * (1 - taken)), list: item.list * (1 - taken), cents: item.cents * (1 - taken) })).filter((item) => item.until > item.since) : [],
    resumed: Math.max(0, ...used.map((item) => item.resumed)),
  };
}

const returnedOf = (invoiceId: string, movements: readonly PaymentMovement[]): number =>
  movements.find((item) => item.kind === 'refund' && item.invoiceId === invoiceId)?.amountCents ?? 0;
/** Quando a fatura contestada ou devolvida voltou a valer, até o instante dado; 0: nunca deixou. */
const resumedAt = (invoiceId: string, movements: readonly PaymentMovement[], instant: number): number =>
  Math.max(0, ...movements.filter((item) => item.kind !== 'payment' && !item.blocks && item.invoiceId === invoiceId).map((item) => at(item.occurredAt)).filter((time) => time <= instant));

const iso = (instant: number) => new Date(instant).toISOString();
/** A Stripe conta em segundos inteiros. */
const seconds = (time: number) => Math.round(time / 1000) * 1000;
const total = (line: readonly Stretch[], measure: 'list' | 'cents') => line.reduce((sum, item) => sum + item[measure], 0);
const length = (line: readonly Span[]) => line.reduce((sum, item) => sum + item.until - item.since, 0);
const part = (item: Stretch, since: number, until: number): Stretch => {
  const size = (until - since) / (item.until - item.since);
  return { ...item, since, until, list: item.list * size, cents: item.cents * size };
};
const after = (line: readonly Stretch[], instant: number): Stretch[] => line.filter((item) => item.until > instant).map((item) => (item.since < instant ? part(item, instant, item.until) : item));
const before = (line: readonly Stretch[], instant: number): Stretch[] => line.filter((item) => item.since < instant).map((item) => (item.until > instant ? part(item, item.since, instant) : item));
/** O que sobra do intervalo, fora dos trechos dados. */
const outside = (span: Span, line: readonly Span[]): Span[] => line.reduce<Span[]>((free, item) => free.flatMap((gap) => (item.until <= gap.since || item.since >= gap.until ? [gap]
  : [{ since: gap.since, until: item.since }, { since: item.until, until: gap.until }].filter(({ since, until }) => until > since))), [span]);
/** Os trechos em seguida, a começar do instante dado. */
const pack = (line: readonly Stretch[], start: number): Stretch[] => {
  let since = start;
  return line.map((item) => { const placed = { ...item, since, until: since + item.until - item.since }; since = placed.until; return placed; });
};

/** Preço que não é de plano nenhum não é menor nem maior que outro. */
function lower(planOf: PlanLookup, priceId: string, than: string): boolean {
  const [left, right] = [planOf(priceId), planOf(than)];
  return left !== undefined && right !== undefined && left.level < right.level;
}

/** Vira tempo do plano igual ou melhor que já estava pago; sendo ele o melhor, vem antes dos outros. */
function absorb(line: Stretch[], added: Stretch, planOf: PlanLookup): Stretch[] {
  const host = line.map((item) => !lower(planOf, item.priceId, added.priceId)).lastIndexOf(true);
  return pack(host < 0 ? [added, ...line] : line.map((item, index) => (index === host ? join(item, added) : item)), line[0]?.since ?? added.since);
}

/** O período novo leva junto o tempo do plano de mesmo nível, com o preço que a pessoa escolheu por último; senão, o melhor vem primeiro. */
function addPeriod(line: Stretch[], period: Stretch, planOf: PlanLookup): Stretch[] {
  const equal = line.findIndex((item) => planOf(item.priceId)?.level === planOf(period.priceId)?.level);
  const place = line.findIndex((item) => lower(planOf, item.priceId, period.priceId));
  const placed = equal >= 0 ? line.map((item, index) => (index === equal ? join(period, item) : item))
    : [...line.slice(0, place < 0 ? line.length : place), period, ...(place < 0 ? [] : line.slice(place))];
  return pack(placed, period.since);
}

/** Do mesmo preço, dia por dia; de outro, o valor dele dividido pelo preço por dia de quem recebe. */
function join(host: Stretch, added: Stretch): Stretch {
  const time = added.until - added.since;
  const same = host.priceId === added.priceId || host.list <= 0 || added.list <= 0;
  const until = host.until + (same ? time : seconds((added.list / host.list) * (host.until - host.since)));
  return { ...host, until, list: host.list + added.list, cents: host.cents + added.cents, source: added.source === 'difference' ? 'difference' : host.source, resumed: Math.max(host.resumed, added.resumed) };
}

/** O que ainda vale, em centavos, do tempo pago a partir de um instante. */
export function paidValueAfter(stretches: readonly PaidStretch[], instant: string): number {
  return Math.round(stretches.reduce((sum, item) => {
    const [since, until] = [at(item.since), at(item.until)];
    return sum + item.cents * Math.min(1, Math.max(0, (until - at(instant)) / (until - since)));
  }, 0));
}

const ended = (state: ProviderPlanState) => state.status !== undefined && TERMINAL_SUBSCRIPTION_STATUSES.has(state.status);

/** Tira da intenção o que a leitura já mostra feito, ou que não vai mais acontecer. */
export function confirmedIntent(state: ProviderPlanState, intent: PlanIntent, now: Date): PlanIntent {
  const none: PlanIntent = { stripeSubscriptionId: intent.stripeSubscriptionId, open: false };
  if (ended(state)) return none;
  const late = (instant: string) => now.getTime() - at(instant) > LATE_ANSWER_MS;
  let { next, now: asked } = intent;
  if (asked && state.priceId === asked.priceId) {
    // Subiu: a descida que estava marcada era do plano antigo.
    asked = undefined;
    next = undefined;
  } else if (asked && state.pending?.priceId !== asked.priceId && late(asked.requestedAt)) asked = undefined;
  if (next && state.priceId === next.priceId && state.status === 'active' && !state.paidTerm && state.currentPeriodStart && at(state.currentPeriodStart) >= at(next.markedAt)) next = undefined;
  return { ...none, ...(next ? { next } : {}), ...(asked ? { now: asked } : {}), open: intent.open };
}

/** A Stripe aceita o fim do período até 2 anos à frente. O que passar disso é completado depois, pela rotina. */
const FAR_MS = 700 * 86_400_000;
const FAR_SLACK_MS = 60 * 86_400_000;

/** Até quando pôr o período na Stripe agora. O tempo pago que passa do limite dela vai em partes, sem mexer a cada leitura. */
function reachable(state: ProviderPlanState, right: PaidRight, now: Date): string {
  const limit = now.getTime() + FAR_MS;
  if (at(right.until) <= limit) return right.until;
  const current = state.currentPeriodEnd ? at(state.currentPeriodEnd) : 0;
  return current > limit - FAR_SLACK_MS ? state.currentPeriodEnd! : iso(limit);
}

/**
 * O próximo passo na Stripe para ela ficar como os fatos dizem; undefined: já está. `suspended`: preço que não pode ser vendido agora (semestral
 * ou anual com contestação aberta). A troca marcada para ele sai da Stripe e volta quando a contestação terminar; a que espera pagamento é anulada.
 */
export function nextPlanStep(state: ProviderPlanState, intent: PlanIntent | undefined, right: PaidRight | undefined, now: Date, suspended: (priceId: string) => boolean = () => false): PlanStep | undefined {
  if (ended(state) || !state.supported) return undefined;
  const until = right && reachable(state, right, now);
  if (right && until && (state.priceId !== right.priceId || !same(state.currentPeriodEnd, until))) {
    if (state.scheduleId) return { do: 'release' };
    if (state.pending) return { do: 'void' };
    return state.unpaidRenewal ? { do: 'waive' } : { do: 'move', priceId: right.priceId, until };
  }
  // Troca esperando pagamento: fica, a não ser que a pessoa tenha desistido dela ou escolhido descer.
  if (state.pending) return suspended(state.pending.priceId) || (intent?.open && intent.now?.priceId !== state.pending.priceId) ? { do: 'void' } : undefined;
  if (state.ending) return undefined;
  const next = intent?.next;
  if (next && suspended(next.priceId)) return state.scheduleId ? { do: 'release' } : undefined;
  if (next) return state.priceId === next.priceId || state.scheduled?.priceId === next.priceId ? undefined : { do: 'schedule', priceId: next.priceId, interval: next.interval };
  return intent?.open && state.scheduleId ? { do: 'release' } : undefined;
}

/** Falta terminar: a descida que ainda não está na Stripe (a renovação foi parada, pelo servidor ou pela pessoa, e pode ser retomada) ou uma troca sem desfecho. */
export const intentUnsettled = (state: ProviderPlanState, intent: PlanIntent): boolean =>
  Boolean(intent.now) || Boolean(intent.next && state.priceId !== intent.next.priceId && state.scheduled?.priceId !== intent.next.priceId);
