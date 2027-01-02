import { randomUUID } from 'node:crypto';

import { PLAN_CODES, PLAN_PRICES_CENTS } from '../../shared/src/plan-matrix.js';

/**
 * Stripe simulada para a troca de plano: assinaturas, faturas, prévias, agendamentos, checkout e chave de idempotência, com as regras
 * da documentação oficial (pending updates, prorations, subscription schedules). Nenhuma chamada externa. Dinheiro em centavos inteiros.
 */
const MESES = { monthly: 1, sixMonth: 6, yearly: 12 } as const;
type Ciclo = keyof typeof MESES;
type Preco = { cents: number; meses: number };
export const PRECOS: Record<string, Preco> = Object.fromEntries(PLAN_CODES.flatMap((plan) => (Object.keys(MESES) as Ciclo[])
  .map((ciclo) => [`price_${plan}_${ciclo}`, { cents: PLAN_PRICES_CENTS[plan][ciclo], meses: MESES[ciclo] }])));
/** As variáveis STRIPE_PRICE_* que ligam os planos a esses preços. */
export const PRECOS_ENV: NodeJS.ProcessEnv = Object.fromEntries(PLAN_CODES.flatMap((plan) => [['MONTHLY', 'monthly'], ['SIX_MONTH', 'sixMonth'], ['YEARLY', 'yearly']]
  .map(([variavel, ciclo]) => [`STRIPE_PRICE_${plan.toUpperCase()}_${variavel}`, `price_${plan}_${ciclo}`])));

type Item = { id: string; price: { id: string }; quantity: number; current_period_start: number; current_period_end: number };
type Linha = { amount: number; period: { start: number; end: number }; pricing: { price_details: { price: string } } };
type Fatura = { id: string; created: number; status: string; amount_due: number; amount_paid: number; hosted_invoice_url: string; billing_reason: string; assinatura: string; estornada?: boolean; devolucao?: { cents: number; created: number };
  parent: { subscription_details: { subscription: string } }; lines: { data: Linha[] } };
type Pendente = { expires_at: number; subscription_items: Array<{ id: string; price: { id: string } }>; trial_end?: number };
export type Assinatura = {
  id: string; object: 'subscription'; created: number; status: string; customer: string; collection_method: string; default_payment_method: string | null;
  items: { data: Item[] }; schedule: string | null; latest_invoice: string | null; pending_update: Pendente | null; trial_end: number | null;
  cancel_at_period_end: boolean; cancel_at: number | null; canceled_at: number | null; ended_at: number | null; cancellation_details: { reason: string | null }; metadata: Record<string, string>;
};
type Fase = { start_date: number; end_date: number; items: Array<{ price: string; quantity?: number }>; [campo: string]: unknown };
type Agenda = { id: string; object: 'subscription_schedule'; status: string; subscription: string; current_phase: { start_date: number; end_date: number }; phases: Fase[] };
type Opcoes = { idempotencyKey?: string; timeout?: number; maxNetworkRetries?: number };
type Chamada = { metodo: string; params: Record<string, unknown>; options: Opcoes | undefined };

const seg = (ms: number) => Math.floor(ms / 1000);
const agora = () => seg(Date.now());
const somarMeses = (inicio: number, meses: number) => { const d = new Date(inicio * 1000); d.setUTCMonth(d.getUTCMonth() + meses); return seg(d.getTime()); };
const linha = (amount: number, price: string, start: number, end: number): Linha => ({ amount, period: { start, end }, pricing: { price_details: { price } } });
const erro = (message: string, statusCode = 400) => Object.assign(new Error(message), { type: 'StripeInvalidRequestError', statusCode });

export class StripePlanFake {
  assinaturas = new Map<string, Assinatura>();
  agendas = new Map<string, Agenda>();
  faturas = new Map<string, Fatura>();
  eventos = new Map<string, Record<string, unknown>>();
  sessoes = new Map<string, Record<string, unknown>>();
  contestacoes = new Map<string, { id: string; charge: string; status: string; created: number; amount: number }>();
  chamadas: Chamada[] = [];
  /** O cliente das próximas assinaturas. Com banco, cada empresa precisa do seu. */
  cliente = 'cus_1';
  cartaoRecusado = false;
  /** Cupom criado no painel: a parte (0 a 1) que o cliente não paga. As linhas da fatura continuam com o preço cheio. */
  cupom = 0;
  /** O que o cliente tem a favor: fatura negativa vira saldo, e a próxima abate dele (docs.stripe.com/billing/customer/balance). */
  saldo = 0;
  /** O portal deixa trocar de plano (o certo é não deixar). */
  portalTroca = false;
  /** Lança antes ('antes') ou depois ('depois') de fazer, uma vez, no método dito. */
  falha: { metodo: string; quando: 'antes' | 'depois' } | undefined;
  /** O mesmo na chamada de número chamada (a partir de 1), seja qual for o método. */
  falhaNa: { chamada: number; quando: 'antes' | 'depois' } | undefined;
  private respostas = new Map<string, { pedido: string; em: number; resposta: unknown }>();

  /** `seq`: de onde começam os números das sessões e faturas; num banco que fica de um teste para o outro, cada um precisa dos seus. */
  constructor(private seq = 0) {}

  criar(input: { id: string; price: string; inicio: number; teste?: number; status?: string }): Assinatura {
    const fim = input.teste ?? somarMeses(input.inicio, PRECOS[input.price]!.meses);
    const sub: Assinatura = {
      id: input.id, object: 'subscription', created: input.inicio, status: input.status ?? (input.teste ? 'trialing' : 'active'), customer: this.cliente, collection_method: 'charge_automatically', default_payment_method: 'pm_1',
      items: { data: [{ id: `si_${input.id}`, price: { id: input.price }, quantity: 1, current_period_start: input.inicio, current_period_end: fim }] },
      schedule: null, latest_invoice: null, pending_update: null, trial_end: input.teste ?? null, cancel_at_period_end: false, cancel_at: null, canceled_at: null, ended_at: null, cancellation_details: { reason: null }, metadata: {},
    };
    this.assinaturas.set(sub.id, sub);
    if (!input.teste) this.faturar(sub, PRECOS[input.price]!.cents, 'subscription_create').created = input.inicio;
    return sub;
  }

  /** O que cada assinatura viva cobra por ciclo: duas aqui = o cliente paga duas vezes. */
  cobrando(): string[] {
    return [...this.assinaturas.values()].filter((s) => !['canceled', 'incomplete_expired'].includes(s.status) && !s.cancel_at_period_end).flatMap((s) => s.items.data.map((i) => i.price.id));
  }
  pagas(): Array<{ motivo: string; cents: number }> {
    return [...this.faturas.values()].filter((f) => f.status === 'paid').map((f) => ({ motivo: f.billing_reason, cents: f.amount_paid }));
  }
  de(metodo: string): Chamada[] { return this.chamadas.filter((c) => c.metodo === metodo); }

  private faturar(sub: Assinatura, cents: number, motivo: string, linhas?: Linha[]): Fatura {
    const pago = cents <= 0 || !this.cartaoRecusado;
    const abatido = Math.min(this.saldo, Math.max(0, Math.round(cents * (1 - this.cupom))));
    const cobrado = Math.max(0, Math.round(cents * (1 - this.cupom))) - abatido;
    this.saldo += Math.max(0, -cents) - abatido;
    const id = `in_${++this.seq}`;
    const fatura = { id, created: agora(), status: pago ? 'paid' : 'open', amount_due: cobrado, amount_paid: pago ? cobrado : 0, hosted_invoice_url: `https://invoice.stripe.com/i/${id}`, billing_reason: motivo, assinatura: sub.id,
      parent: { subscription_details: { subscription: sub.id } }, lines: { data: linhas ?? sub.items.data.map((i) => linha(cents, i.price.id, i.current_period_start, i.current_period_end)) } };
    this.faturas.set(id, fatura);
    sub.latest_invoice = id;
    return fatura;
  }

  private rateio(sub: Assinatura, novo: string, em: number): { cents: number; inicio: number; fim: number; linhas: Linha[] } {
    const item = sub.items.data[0]!;
    const [velho, alvo] = [PRECOS[item.price.id]!, PRECOS[novo]!];
    const parte = (item.current_period_end - em) / (item.current_period_end - item.current_period_start);
    const credito = Math.round(velho.cents * parte);
    const igual = velho.meses === alvo.meses;
    const [debito, fim] = igual ? [Math.round(alvo.cents * parte), item.current_period_end] : [alvo.cents, somarMeses(em, alvo.meses)];
    // A fatura traz o crédito do preço antigo (até o fim do período já pago) e o débito do novo.
    const linhas = [linha(-credito, item.price.id, em, item.current_period_end), linha(debito, novo, em, fim)];
    return { cents: debito - credito, inicio: igual ? item.current_period_start : em, fim, linhas };
  }

  /** `trial_end: 'now'`: o teste acaba e um período inteiro do preço novo começa agora; `credito` (negativo) entra na mesma fatura. */
  private periodoNovo(sub: Assinatura, novo: string, credito: { cents: number; fim: number }): { cents: number; inicio: number; fim: number; linhas: Linha[] } {
    if (credito.cents > 0) throw erro('o crédito precisa ser negativo');
    const [inicio, fim] = [agora(), somarMeses(agora(), PRECOS[novo]!.meses)];
    const linhas = [linha(credito.cents, 'price_avulso', inicio, credito.fim), linha(PRECOS[novo]!.cents, novo, inicio, fim)];
    return { cents: PRECOS[novo]!.cents + credito.cents, inicio, fim, linhas };
  }

  private trocar(sub: Assinatura, price: string, periodo?: { inicio: number; fim: number }): void {
    const item = sub.items.data[0]!;
    item.price = { id: price };
    if (periodo) { item.current_period_start = periodo.inicio; item.current_period_end = periodo.fim; }
  }

  /** Passou o prazo: a Stripe anula a fatura e desfaz a troca pendente. */
  vencerPendente(id: string): Record<string, unknown> {
    const sub = this.assinaturas.get(id)!;
    this.faturas.get(sub.latest_invoice!)!.status = 'void';
    sub.pending_update = null;
    return this.evento('customer.subscription.pending_update_expired', sub);
  }

  /** O aviso de devolução da cobrança de uma fatura. `cents`: total já devolvido (sem ele, tudo). */
  devolver(faturaId: string, cents?: number): Record<string, unknown> {
    const fatura = this.faturas.get(faturaId)!;
    const devolvido = cents ?? fatura.amount_paid;
    fatura.estornada = devolvido >= fatura.amount_paid;
    fatura.devolucao = { cents: devolvido, created: agora() };
    return this.evento('charge.refunded', { id: `ch_${faturaId}`, object: 'charge', amount: fatura.amount_paid, amount_refunded: devolvido, refunded: fatura.estornada, currency: 'brl', payment_intent: `pi_${faturaId}`, metadata: {} });
  }
  contestar(faturaId: string, type: string, status: string, at?: number): Record<string, unknown> {
    const id = `dp_${faturaId}`;
    this.contestacoes.set(id, { id, charge: `ch_${faturaId}`, status, created: this.contestacoes.get(id)?.created ?? seg(at ?? Date.now()), amount: this.faturas.get(faturaId)!.amount_paid });
    return this.evento(type, { id: `dp_${faturaId}`, object: 'dispute', created: this.contestacoes.get(id)!.created, amount: this.faturas.get(faturaId)!.amount_paid, currency: 'brl', charge: `ch_${faturaId}`, payment_intent: `pi_${faturaId}`, status, metadata: {} }, at);
  }

  /** A pessoa paga a fatura pelo link: a troca pendente é aplicada. */
  pagarFatura(id: string): void {
    const fatura = this.faturas.get(id)!;
    if (fatura.status !== 'open') throw erro('invoice not open');
    fatura.status = 'paid'; fatura.amount_paid = fatura.amount_due;
    const sub = this.assinaturas.get(fatura.assinatura)!;
    if (fatura.billing_reason === 'subscription_cycle' && sub.status === 'past_due') sub.status = 'active';
    if (!sub.pending_update) return;
    const price = sub.pending_update.subscription_items[0]!.price.id;
    const outroPeriodo = sub.pending_update.trial_end !== undefined;
    sub.pending_update = null;
    if (outroPeriodo) {
      const { start, end } = fatura.lines.data.find((l) => l.amount > 0)!.period;
      Object.assign(sub, { status: 'active', trial_end: null });
      this.trocar(sub, price, { inicio: start, fim: end });
      return;
    }
    const { inicio, fim } = this.rateio(sub, price, agora());
    this.trocar(sub, price, { inicio, fim });
  }

  /**
   * Vira o período: fase nova do agendamento, término marcado ou renovação comum, com a cobrança do ciclo. A Stripe deixa a fatura em rascunho por
   * cerca de uma hora antes de cobrar: com `rascunho`, para aí, e `cobrarRenovacao` faz o resto. Recusada, a assinatura fica em atraso.
   */
  virarPeriodo(id: string, { rascunho = false } = {}): void {
    const sub = this.assinaturas.get(id)!;
    const item = sub.items.data[0]!;
    const virada = item.current_period_end;
    if (sub.cancel_at_period_end) { Object.assign(sub, { status: 'canceled', ended_at: virada, cancellation_details: { reason: 'cancellation_requested' } }); return; }
    const agenda = sub.schedule ? this.agendas.get(sub.schedule) : undefined;
    const fase = agenda?.phases.find((f) => f.start_date === virada);
    if (agenda && fase) { agenda.current_phase = { start_date: fase.start_date, end_date: fase.end_date }; item.price = { id: fase.items[0]!.price }; }
    // Acabou a última fase: a Stripe solta a assinatura do agendamento (end_behavior: release).
    else if (agenda) { agenda.status = 'released'; sub.schedule = null; }
    sub.status = 'active'; sub.trial_end = null;
    item.current_period_start = virada; item.current_period_end = somarMeses(virada, PRECOS[item.price.id]!.meses);
    const fatura = this.faturar(sub, PRECOS[item.price.id]!.cents, 'subscription_cycle');
    Object.assign(fatura, { created: virada, status: 'draft', amount_paid: 0 });
    if (!rascunho) this.cobrarRenovacao(id);
  }

  /** Passou a hora do rascunho: a fatura do ciclo é fechada e cobrada. Anulada antes disso, não há o que cobrar. */
  cobrarRenovacao(id: string): void {
    const sub = this.assinaturas.get(id)!;
    const fatura = [...this.faturas.values()].findLast((f) => f.assinatura === id && f.billing_reason === 'subscription_cycle')!;
    if (fatura.status !== 'draft') return;
    fatura.status = 'open';
    if (fatura.amount_due > 0 && this.cartaoRecusado) { sub.status = 'past_due'; return; }
    this.pagarFatura(fatura.id);
  }

  evento(type: string, object: unknown, at = Date.now(), id = `evt_${randomUUID()}`): Record<string, unknown> {
    const event = { id, type, created: seg(at), livemode: false, data: { object: structuredClone(object) } };
    this.eventos.set(id, event);
    return event;
  }

  /** O checkout pago: nasce outra assinatura na Stripe, como hoje. */
  pagarCheckout(sessionId: string): Record<string, unknown> {
    const sessao = this.sessoes.get(sessionId) as { status: string; price: string; metadata: Record<string, string> };
    if (sessao.status !== 'open') throw erro('This Checkout Session is not open');
    const sub = this.criar({ id: `sub_${sessionId}`, price: sessao.price, inicio: agora() });
    Object.assign(sessao, { status: 'complete', payment_status: 'paid', subscription: sub.id, invoice: sub.latest_invoice, customer: this.cliente });
    return this.evento('checkout.session.completed', { ...sessao, id: sessionId, object: 'checkout.session', customer: this.cliente });
  }

  private async fazer<T>(metodo: string, params: Record<string, unknown>, options: Opcoes | undefined, corpo: () => T): Promise<T> {
    this.chamadas.push({ metodo, params: structuredClone(params), options });
    const porNumero = this.falhaNa?.chamada === this.chamadas.length ? this.falhaNa : undefined;
    if (porNumero) this.falhaNa = undefined;
    const falha = porNumero ?? (this.falha?.metodo === metodo ? this.falha : undefined);
    if (falha && !porNumero) this.falha = undefined;
    const semResposta = () => Object.assign(new Error('tempo esgotado'), { type: 'StripeConnectionError' });
    if (falha?.quando === 'antes') throw semResposta();
    const chave = options?.idempotencyKey ? `${metodo}:${options.idempotencyKey}` : undefined;
    // A chave vale 24 horas; repetida com outros dados, a Stripe recusa em vez de responder o de antes.
    const pedido = JSON.stringify(params);
    const guardada = chave ? this.respostas.get(chave) : undefined;
    if (guardada && Date.now() - guardada.em < 86_400_000) {
      if (guardada.pedido !== pedido) throw Object.assign(erro('Keys for idempotent requests can only be used with the same parameters'), { type: 'StripeIdempotencyError' });
      return structuredClone(guardada.resposta) as T;
    }
    const resposta = structuredClone(corpo());
    if (chave) this.respostas.set(chave, { pedido, em: Date.now(), resposta });
    if (falha?.quando === 'depois') throw semResposta();
    return structuredClone(resposta);
  }

  private cobranca(fatura: Fatura) {
    const [devolvido, disputa] = [fatura.devolucao?.cents ?? 0, this.contestacoes.has(`dp_${fatura.id}`)];
    return { id: `ch_${fatura.id}`, object: 'charge', amount: fatura.amount_paid, amount_refunded: devolvido, refunded: devolvido > 0 && devolvido >= fatura.amount_paid, disputed: disputa, currency: 'brl', payment_intent: `pi_${fatura.id}`, metadata: {}, created: fatura.created };
  }

  private ler(id: string, expand: string[] = []) {
    const sub = this.assinaturas.get(id);
    if (!sub) throw erro('No such subscription', 404);
    if (sub.pending_update && sub.pending_update.expires_at <= agora()) this.vencerPendente(id);
    return {
      ...sub, currency: 'brl', items: { data: sub.items.data.map((i) => ({ ...i, price: { ...i.price, product: 'prod_dz23' } })) },
      ...(expand.includes('schedule') && sub.schedule ? { schedule: this.agendas.get(sub.schedule)! } : {}),
      ...(expand.includes('latest_invoice') && sub.latest_invoice ? { latest_invoice: this.faturas.get(sub.latest_invoice)! } : {}),
    };
  }

  private atualizar(id: string, change: Record<string, unknown>) {
    const sub = this.assinaturas.get(id)!;
    if (typeof change.cancel_at_period_end === 'boolean') {
      if (sub.schedule) throw erro('The subscription is managed by a subscription schedule');
      sub.cancel_at_period_end = change.cancel_at_period_end;
      sub.canceled_at = change.cancel_at_period_end ? agora() : null;
      sub.cancel_at = change.cancel_at_period_end ? sub.items.data[0]!.current_period_end : null;
    }
    for (const [key, value] of Object.entries((change.metadata ?? {}) as Record<string, string>)) { if (value === '') delete sub.metadata[key]; else sub.metadata[key] = value; }
    const [item] = (change.items ?? []) as Array<{ id?: string; price: string }>;
    if (item) {
      // Sem o id do item, a Stripe ACRESCENTA o preço.
      if (!item.id) { sub.items.data.push({ ...structuredClone(sub.items.data[0]!), id: `si_${++this.seq}`, price: { id: item.price } }); return; }
      if (change.payment_behavior === 'pending_if_incomplete' && (change.metadata || sub.collection_method !== 'charge_automatically')) throw erro('unsupported with pending_if_incomplete');
      if (change.trial_end === 'now') {
        const [avulso] = change.add_invoice_items as Array<{ price_data: { unit_amount: number; product: string; currency: string }; period: { end: { timestamp: number } } }>;
        if (sub.status !== 'trialing' || !avulso?.price_data.product || !avulso.price_data.currency) throw erro('pedido incompleto');
        const troca = this.periodoNovo(sub, item.price, { cents: avulso.price_data.unit_amount, fim: avulso.period.end.timestamp });
        const fatura = this.faturar(sub, troca.cents, 'subscription_update', troca.linhas);
        if (fatura.status !== 'paid') { sub.pending_update = { expires_at: agora() + 23 * 3600, subscription_items: [{ id: item.id, price: { id: item.price } }], trial_end: agora() }; return; }
        Object.assign(sub, { status: 'active', trial_end: null });
        this.trocar(sub, item.price, troca);
        return;
      }
      if (change.proration_behavior === 'none') {
        const fimTeste = change.trial_end as number | undefined;
        if (fimTeste && (fimTeste <= agora() || fimTeste > agora() + 731 * 86_400)) throw erro('Invalid timestamp: must be in the future and at most two years ahead');
        if (fimTeste) { sub.status = 'trialing'; sub.trial_end = fimTeste; if (sub.cancel_at_period_end) sub.cancel_at = fimTeste; this.trocar(sub, item.price, { inicio: agora(), fim: fimTeste }); return; }
        const outroCiclo = PRECOS[sub.items.data[0]!.price.id]!.meses !== PRECOS[item.price]!.meses;
        this.trocar(sub, item.price, outroCiclo ? { inicio: agora(), fim: somarMeses(agora(), PRECOS[item.price]!.meses) } : undefined);
        // Mudar o ciclo começa outro período, cobrado inteiro; no teste nada é cobrado.
        if (outroCiclo && sub.status !== 'trialing') this.faturar(sub, PRECOS[item.price]!.cents, 'subscription_update');
        return;
      }
      if (sub.status === 'trialing') { this.trocar(sub, item.price); return; }
      const troca = this.rateio(sub, item.price, Number(change.proration_date ?? agora()));
      const fatura = this.faturar(sub, troca.cents, 'subscription_update', troca.linhas);
      if (fatura.status === 'paid') { sub.pending_update = null; this.trocar(sub, item.price, troca); }
      else if (change.payment_behavior === 'pending_if_incomplete') sub.pending_update = { expires_at: agora() + 23 * 3600, subscription_items: [{ id: item.id, price: { id: item.price } }] };
      else { this.trocar(sub, item.price, troca); sub.status = 'past_due'; }
    }
  }

  readonly client = {
    subscriptions: {
      retrieve: (id: string, params: { expand?: string[] } = {}, options?: Opcoes) => this.fazer('subscriptions.retrieve', { id, ...params }, options, () => this.ler(id, params.expand)),
      update: (id: string, change: Record<string, unknown>, options?: Opcoes) => this.fazer('subscriptions.update', { id, ...change }, options, () => { this.atualizar(id, change); return this.ler(id, change.expand as string[] | undefined); }),
      cancel: (id: string, _params: unknown, options?: Opcoes) => this.fazer('subscriptions.cancel', { id }, options, () => { Object.assign(this.assinaturas.get(id)!, { status: 'canceled', canceled_at: agora(), ended_at: agora(), cancellation_details: { reason: 'cancellation_requested' } }); return this.ler(id); }),
    },
    subscriptionSchedules: {
      retrieve: (id: string, _params?: unknown, options?: Opcoes) => this.fazer('subscriptionSchedules.retrieve', { id }, options, () => this.agendas.get(id)!),
      create: (params: { from_subscription: string }, options?: Opcoes) => this.fazer('subscriptionSchedules.create', params, options, () => {
        if (Object.keys(params).length !== 1) throw erro('from_subscription não aceita outros campos');
        const sub = this.assinaturas.get(params.from_subscription)!;
        if (sub.schedule || sub.cancel_at_period_end) throw erro('subscription already has a schedule or is ending');
        const item = sub.items.data[0]!;
        const fase = { start_date: item.current_period_start, end_date: item.current_period_end, items: [{ price: item.price.id, quantity: 1 }], default_payment_method: null, discounts: [], default_tax_rates: null, collection_method: null };
        const agenda: Agenda = { id: `sub_sched_${++this.seq}`, object: 'subscription_schedule', status: 'active', subscription: sub.id, current_phase: { start_date: fase.start_date, end_date: fase.end_date }, phases: [fase] };
        this.agendas.set(agenda.id, agenda);
        sub.schedule = agenda.id;
        return agenda;
      }),
      update: (id: string, params: { phases: Array<Record<string, unknown>>; end_behavior: string }, options?: Opcoes) => this.fazer('subscriptionSchedules.update', { id, ...params }, options, () => {
        const agenda = this.agendas.get(id)!;
        let inicio = agenda.current_phase.start_date;
        agenda.phases = params.phases.map((fase) => {
          const items = fase.items as Fase['items'];
          const duracao = fase.duration as { interval: string; interval_count: number } | undefined;
          const fim = (fase.end_date as number | undefined) ?? somarMeses(inicio, duracao!.interval_count * (duracao!.interval === 'year' ? 12 : 1));
          // A leitura traz sempre todos os campos da fase, mesmo os que ninguém informou.
          const pronta = { default_payment_method: null, discounts: [], default_tax_rates: null, collection_method: null, ...fase, items, start_date: inicio, end_date: fim } as Fase;
          inicio = fim;
          return pronta;
        });
        return agenda;
      }),
      release: (id: string, _params?: unknown, options?: Opcoes) => this.fazer('subscriptionSchedules.release', { id }, options, () => {
        const agenda = this.agendas.get(id)!;
        if (agenda.status !== 'active') throw erro('schedule is not active');
        agenda.status = 'released';
        this.assinaturas.get(agenda.subscription)!.schedule = null;
        return agenda;
      }),
    },
    invoices: {
      retrieve: (id: string, _params?: unknown, options?: Opcoes) => this.fazer('invoices.retrieve', { id }, options, () => this.faturas.get(id)!),
      voidInvoice: (id: string, _params?: unknown, options?: Opcoes) => this.fazer('invoices.voidInvoice', { id }, options, () => {
        const fatura = this.faturas.get(id)!;
        if (fatura.status !== 'open') throw erro('invoice not open');
        fatura.status = 'void';
        const sub = this.assinaturas.get(fatura.assinatura)!;
        if (sub.latest_invoice === id && sub.status === 'past_due') sub.status = 'active';
        sub.pending_update = null;
        return fatura;
      }),
      finalizeInvoice: (id: string, _params?: unknown, options?: Opcoes) => this.fazer('invoices.finalizeInvoice', { id }, options, () => {
        const fatura = this.faturas.get(id)!;
        if (fatura.status !== 'draft') throw erro('invoice is not a draft');
        fatura.status = 'open';
        return fatura;
      }),
      list: (params: { subscription: string; status: string; limit: number }, options?: Opcoes) => this.fazer('invoices.list', params, options, () => ({
        data: [...this.faturas.values()].filter((f) => f.assinatura === params.subscription && f.status === params.status).reverse().slice(0, params.limit),
      })),
      createPreview: (params: Record<string, unknown>, options?: Opcoes) => this.fazer('invoices.createPreview', params, options, () => {
        const details = params.subscription_details as { items: Array<{ id?: string; price: string }>; proration_date?: number };
        const price = details.items[0]!.price;
        const preco = PRECOS[price]!;
        if (params.preview_mode === 'recurring') {
          const sub = params.subscription ? this.assinaturas.get(params.subscription as string)! : undefined;
          if (sub && (sub.trial_end || sub.cancel_at_period_end || details.proration_date)) throw erro('not supported in recurring mode');
          return { amount_due: preco.cents, total: preco.cents, currency: 'brl', lines: { data: [{ period: { start: agora(), end: somarMeses(agora(), preco.meses) } }] } };
        }
        const sub = this.assinaturas.get(params.subscription as string)!;
        const [credito] = (params.invoice_items ?? []) as Array<{ amount: number; period: { end: number } }>;
        const troca = credito ? this.periodoNovo(sub, price, { cents: credito.amount, fim: credito.period.end }) : this.rateio(sub, price, details.proration_date!);
        return { amount_due: Math.max(0, troca.cents), total: troca.cents, currency: 'brl', lines: { data: [{ period: { start: troca.inicio, end: troca.fim } }] } };
      }),
    },
    checkout: { sessions: {
      create: (params: { line_items: Array<{ price: string }>; metadata: Record<string, string> }, options?: Opcoes) => this.fazer('checkout.sessions.create', params, options, () => {
        const id = `cs_${++this.seq}`;
        this.sessoes.set(id, { id, object: 'checkout.session', status: 'open', payment_status: 'unpaid', subscription: null, invoice: null, price: params.line_items[0]!.price, metadata: params.metadata });
        return { id, url: `https://checkout.stripe.com/${id}` };
      }),
      expire: (id: string, _params?: unknown, options?: Opcoes) => this.fazer('checkout.sessions.expire', { id }, options, () => {
        const sessao = this.sessoes.get(id);
        if (sessao?.status !== 'open') throw erro('Only open Checkout Sessions can be expired');
        return Object.assign(sessao, { status: 'expired' });
      }),
      retrieve: (id: string, _params?: unknown, options?: Opcoes) => this.fazer('checkout.sessions.retrieve', { id }, options, () => {
        if (!this.sessoes.has(id)) throw erro('No such checkout.session', 404);
        return this.sessoes.get(id)!;
      }),
    } },
    invoicePayments: { list: (params: { invoice?: string; payment?: { payment_intent?: string } }, options?: Opcoes) => this.fazer('invoicePayments.list', params, options, () => {
      const fatura = this.faturas.get(params.invoice ?? String(params.payment?.payment_intent).replace(/^pi_/u, ''));
      if (!fatura || fatura.amount_paid <= 0) return { data: [] };
      return { data: [{ id: `inpay_${fatura.id}`, status: 'paid', invoice: fatura, payment: { type: 'payment_intent', payment_intent: { id: `pi_${fatura.id}`, latest_charge: { id: `ch_${fatura.id}`, refunded: Boolean(fatura.estornada) } } } }] };
    }) },
    charges: {
      retrieve: (id: string, _params?: unknown, options?: Opcoes) => this.fazer('charges.retrieve', { id }, options, () => this.cobranca(this.faturas.get(id.replace(/^ch_/u, ''))!)),
      list: (params: { customer: string; limit: number }, options?: Opcoes) => this.fazer('charges.list', params, options, () => ({
        data: [...this.faturas.values()].filter((f) => f.amount_paid > 0 && this.assinaturas.get(f.assinatura)?.customer === params.customer).reverse().slice(0, params.limit).map((f) => this.cobranca(f)),
      })),
    },
    refunds: { create: (params: { payment_intent: string }, options?: Opcoes) => this.fazer('refunds.create', params, options, () => {
      const id = params.payment_intent.replace(/^pi_/u, '');
      if (this.faturas.get(id)!.estornada) throw Object.assign(erro('Charge has already been refunded.'), { code: 'charge_already_refunded' });
      this.devolver(id);
      return { id: `re_ch_${id}`, status: 'succeeded' };
    }), list: (params: { charge: string }, options?: Opcoes) => this.fazer('refunds.list', params, options, () => {
      const devolucao = this.faturas.get(params.charge.replace(/^ch_/u, ''))?.devolucao;
      return { data: devolucao ? [{ id: `re_${params.charge}`, amount: devolucao.cents, created: devolucao.created }] : [] };
    }) },
    disputes: { list: (params: { charge: string }, options?: Opcoes) => this.fazer('disputes.list', params, options, () => ({
      data: [...this.contestacoes.values()].filter((d) => d.charge === params.charge).map((d) => ({ ...d, object: 'dispute', payment_intent: d.charge.replace(/^ch_/u, 'pi_'), currency: 'brl', metadata: {} })),
    })) },
    billingPortal: { configurations: { list: (params: unknown, options?: Opcoes) => this.fazer('billingPortal.configurations.list', params as Record<string, unknown>, options, () => ({
      data: [{ id: 'bpc_1', is_default: true, active: true, features: { subscription_update: { enabled: this.portalTroca } } }],
    })) } },
    events: { retrieve: (id: string, _params?: unknown, options?: Opcoes) => this.fazer('events.retrieve', { id }, options, () => {
      if (!this.eventos.has(id)) throw erro('No such event', 404);
      return this.eventos.get(id)!;
    }) },
  };
}