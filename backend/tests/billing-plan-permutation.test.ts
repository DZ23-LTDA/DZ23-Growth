import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StripeNodeBillingGateway } from '../api/src/billing/stripe-node.gateway.js';
import { subscriptionGrantsAccess } from '../api/src/billing/licenses/subscription-selection.js';
import { PLAN_PRICES_CENTS } from '../shared/src/plan-matrix.js';
import { DIA, STRIPE_TEST_SECRET, segBilling } from './helpers/billing-stripe-events.js';
import { PRECOS_ENV, StripePlanFake } from './helpers/stripe-plan-fake.js';

/**
 * R-SEG-22: o plano, o acesso e o valor da próxima cobrança dependem só dos fatos, e não da ordem, da repetição ou da queda no meio.
 * O resultado esperado sai da `conta` abaixo, escrita à parte: nenhuma linha dela usa o código do produto. Stripe simulada.
 */
const lugar = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('stripe', () => ({ default: vi.fn(function StripeMock() { return lugar.client; }) }));

type Plano = keyof typeof PLAN_PRICES_CENTS;
type Ciclo = 'monthly' | 'sixMonth' | 'yearly';
type Escolha = `${Plano}_${Ciclo}`;
type Passo =
  | { faz: 'subir' | 'descer'; para: Escolha }
  /** `virar`: o período acaba. Renova e cobra, muda para o plano marcado ou termina, como estiver na Stripe. */
  | { faz: 'desistir' | 'cancelar' | 'conferir' | 'virar' }
  /** No portal da Stripe, depois de pedir o término. */
  | { faz: 'retomar' }
  /** A descida marcada direto na Stripe: aqui não há pedido gravado. */
  | { faz: 'descerNaStripe'; para: Escolha }
  | { faz: 'largarTermino'; quando: 'antes' | 'depois' }
  /** Pediu, a Stripe não respondeu, e a pessoa fechou a tela sem repetir. */
  | { faz: 'largarSubida' | 'largarDescida'; para: Escolha; quando: 'antes' | 'depois' }
  /** `qual`: 0 = mensalidade, 1 = primeira diferença, 2 = segunda. Fatura que não existe: o passo não faz nada. */
  | { faz: 'devolver' | 'devolverParte' | 'contestar' | 'ganhar' | 'perder'; qual: number };
type Modo = { quedaNa?: { chamada: number; quando: 'antes' | 'depois' }; aoVivo?: boolean; ordem?: (avisos: Aviso[]) => Aviso[] };
type Aviso = Record<string, unknown>;

const subir = (para: Escolha): Passo => ({ faz: 'subir', para });
const descer = (para: Escolha): Passo => ({ faz: 'descer', para });
const devolver = (qual: number): Passo => ({ faz: 'devolver', qual });
const cents = (escolha: Escolha) => { const [plano, ciclo] = escolha.split('_') as [Plano, Ciclo]; return PLAN_PRICES_CENTS[plano][ciclo]; };

const AGORA = Date.parse('2026-06-20T12:00:00.000Z');
const INICIO = Math.floor((AGORA - 10 * DIA) / 1000);

/** O caderno de quem confere de fora: o que foi pago, o que voltou e o que a pessoa pediu. */
type Lancamento = { tipo: 'mensalidade' | 'troca'; escolha: Escolha; valor: number; pagaEm: number; de: number; ate: number; ateAntes: number; credito: number; cheio: number; devolvidaEm?: number; contestacao?: 'aberta' | 'ganha' | 'perdida'; contestadaEm?: number; abertaEm?: number };
type Caderno = { lancamentos: Lancamento[]; marcada?: Escolha; cancelou: boolean };
/** Em centavos: `entrou`, o que foi pago e vale; `gastou`, o tempo já usado dele; `resta`, o que falta usar. As taxas são por segundo. */
type Conta = { plano: Escolha | undefined; acesso: boolean; proxima: number; ate: number; trechos: number; entrou: number; gastou: number; resta: number; taxa: number; maiorTaxa: number };

/**
 * A conta à parte. O tempo pago é uma pilha de horas, uma por plano, cada hora com o preço dela: o relógio gasta a de cima. A mensalidade cobrada com
 * a pilha cheia soma pelo valor; a troca leva embora o que abateu e põe o que comprou, menos o crédito que voltou para o cliente; o melhor plano fica
 * em cima. Pagamento devolvido, ou contestado e não ganho, não entra. O que foi pago enquanto a pilha estava suspensa (contestação que depois foi
 * ganha) corre numa pilha própria: as horas usadas lá param o relógio desta, e as que sobram somam nela pelo valor. Quem ficou sem plano nenhum
 * por uma contestação que depois ganhou não perde essas horas: o relógio também para nelas.
 */
type Trecho = { escolha: Escolha; resta: number; taxa: number; volta: number };
const nivel = (escolha: Escolha) => Object.keys(PLAN_PRICES_CENTS).indexOf(escolha.split('_')[0]!);
/** `cheio`: o preço do período comprado, antes de abater. */
const UM_DIA = 86_400;
/** Do mesmo plano e ciclo, hora por hora (os meses não têm o mesmo tamanho, então a hora fica no preço médio); de outro, pelo valor. */
function juntarEm(fica: Trecho, vai: Trecho): void {
  const valor = fica.resta * fica.taxa + vai.resta * vai.taxa;
  fica.resta += fica.escolha === vai.escolha ? vai.resta : vai.resta * vai.taxa / fica.taxa;
  fica.taxa = fica.resta > 0 ? valor / fica.resta : fica.taxa;
  fica.volta = Math.max(fica.volta, vai.volta);
}
const fora = (item: Lancamento, em: number) => (item.devolvidaEm !== undefined && item.devolvidaEm / 1000 <= em)
  || (item.abertaEm !== undefined && Math.floor(item.abertaEm / 1000) <= em && !(item.contestacao === 'ganha' && Math.floor(item.contestadaEm! / 1000) <= em));
type Parada = [number, number];
/** Hora a hora marcada (compra, contestação, vitória, devolução): a pilha do que valia ali acaba antes da próxima? O resto foi sem plano nenhum. */
function paradas(todos: readonly Lancamento[], em: number): Parada[] {
  const ganhas = todos.filter((item) => item.contestacao === 'ganha' && item.contestadaEm! / 1000 <= em);
  if (!ganhas.length) return [];
  const marcos = [...new Set(todos.flatMap((item) => [item.de, item.devolvidaEm, item.abertaEm, item.contestadaEm].flatMap((quando, i) => (quando === undefined ? [] : [i ? Math.floor(quando / 1000) : quando]))))].filter((marco) => marco <= em).sort((a, b) => a - b);
  return marcos.slice(0, -1).flatMap((marco, i): Parada[] => {
    if (!ganhas.some((item) => Math.floor(item.abertaEm! / 1000) <= marco && item.contestadaEm! / 1000 > marco)) return [];
    const havia = empilhar(todos.filter((item) => item.de <= marco && !fora(item, marco)), marco, paradas(todos, marco), marco).pilha.reduce((soma, trecho) => soma + trecho.resta, 0);
    return marco + havia < marcos[i + 1]! ? [[marco + havia, marcos[i + 1]!]] : [];
  });
}
/** `sabe`: até quando se conhece o que aconteceu. */
function empilhar(pagos: readonly Lancamento[], ate: number, semPlano: readonly Parada[], sabe = ate) {
  const andou = (de: number, para: number) => para - de - semPlano.reduce((soma, [a, b]) => soma + Math.max(0, Math.min(b, para) - Math.max(a, de)), 0);
  let pilha: Trecho[] = [];
  let relogio = pagos[0]?.de ?? ate;
  let [usou, gastou] = [0, 0];
  let aparte: Lancamento[] = [];
  let volta = 0;
  const tirar = (segundos: number) => {
    const saiu: Trecho[] = [];
    while (segundos > 0 && pilha[0]) {
      const resta = Math.min(segundos, pilha[0].resta);
      saiu.push({ ...pilha[0], resta });
      segundos -= resta;
      pilha = pilha[0].resta > resta ? [{ ...pilha[0], resta: pilha[0].resta - resta }, ...pilha.slice(1)] : pilha.slice(1);
    }
    return saiu;
  };
  const gastar = (segundos: number) => { for (const { resta, taxa } of tirar(segundos)) { usou += resta; gastou += resta * taxa; } };
  const somar = (novo: Trecho) => {
    const anfitriao = pilha.filter((trecho) => nivel(trecho.escolha) >= nivel(novo.escolha)).at(-1);
    if (!anfitriao) { pilha.unshift(novo); return; }
    juntarEm(anfitriao, novo);
  };
  const juntar = () => {
    if (!aparte.length) return;
    const outra = empilhar(aparte, volta, semPlano, sabe);
    gastar(andou(relogio, volta) - outra.usou);
    relogio = volta;
    [usou, gastou, aparte] = [usou + outra.usou, gastou + outra.gastou, []];
    // Fica quem tem o ciclo mais longo, que paga menos por dia; no mesmo ciclo, o que está em uso, se for mensal ou de plano melhor.
    const [emUso, longo] = [outra.pilha, pilha].map((trechos) => Math.max(0, ...trechos.map((trecho) => ({ monthly: 1, sixMonth: 6, yearly: 12 })[trecho.escolha.split('_')[1] as Ciclo] * 10))) as [number, number];
    const melhor = (trechos: Trecho[]) => Math.max(0, ...trechos.map((trecho) => nivel(trecho.escolha)));
    const espera = outra.pilha.length > 0 && (emUso > longo || (emUso === longo && (emUso === 10 || melhor(outra.pilha) > melhor(pilha)))) ? pilha : outra.pilha;
    if (espera === pilha) pilha = outra.pilha;
    for (const trecho of espera) somar(trecho);
  };
  for (const item of pagos) {
    if (aparte.length && item.de >= volta) juntar();
    const suspensaAte = Math.max(0, ...pilha.map((trecho) => trecho.volta));
    if (aparte.length || (item.tipo === 'mensalidade' && pilha.reduce((soma, trecho) => soma + trecho.resta, 0) > item.de - relogio && suspensaAte > item.de)) {
      if (!aparte.length) volta = suspensaAte;
      aparte.push(item);
      continue;
    }
    gastar(andou(relogio, item.de));
    relogio = item.de;
    // Sobra de arredondamento não é tempo.
    pilha = pilha.filter((trecho) => trecho.resta > 60);
    const preco = item.cheio;
    const novo: Trecho = { escolha: item.escolha, resta: item.ate - item.de, taxa: preco / (item.ate - item.de), volta: item.contestacao === 'ganha' && item.contestadaEm! / 1000 <= sabe ? Math.floor(item.contestadaEm! / 1000) : 0 };
    if (item.tipo === 'mensalidade') { somar(novo); continue; }
    const abatido = tirar(item.ateAntes - item.de);
    const valor = abatido.reduce((soma, trecho) => soma + trecho.resta * trecho.taxa, 0);
    const folga = abatido.length ? valor / abatido.reduce((soma, trecho) => soma + trecho.resta, 0) * UM_DIA : 0;
    novo.volta = Math.max(novo.volta, ...abatido.map((trecho) => trecho.volta));
    // O que foi abatido sem estar pago não compra; o que estava pago e não foi abatido continua.
    if (item.credito - valor > folga) novo.resta *= (preco - (item.credito - valor)) / preco;
    if (valor - item.credito > folga) pilha.unshift(...abatido.map((trecho) => ({ ...trecho, resta: trecho.resta * (1 - item.credito / valor) })));
    const igual = pilha.find((trecho) => nivel(trecho.escolha) === nivel(item.escolha));
    if (igual) { juntarEm(novo, igual); Object.assign(igual, novo); }
    else if (novo.resta > 0) pilha.splice(pilha.filter((trecho) => nivel(trecho.escolha) > nivel(item.escolha)).length, 0, novo);
  }
  juntar();
  gastar(andou(relogio, ate));
  return { pilha: pilha.filter((trecho) => trecho.resta > 60), usou, gastou };
}

function conta({ lancamentos, marcada, cancelou }: Caderno, encerrada: boolean, agora: number): Conta {
  // Devolvida e também contestada, é um dinheiro só: conta desde a primeira vez.
  const voltouEm = (item: Lancamento) => [item.devolvidaEm, item.contestacao === 'aberta' || item.contestacao === 'perdida' ? item.contestadaEm : undefined]
    .filter((em) => em !== undefined).sort((a, b) => a - b)[0];
  const valem = lancamentos.filter((item) => voltouEm(item) === undefined);
  // O dinheiro que voltou de vez para a renovação, a não ser que outro pagamento que vale segure: mensalidade, ou valor igual ou maior, feito depois, ou mensalidade de período mais longo.
  const tira = lancamentos.filter((item) => {
    const em = voltouEm(item);
    if (em === undefined || item.ate * 1000 <= em) return false;
    if (item.tipo === 'troca' && (item.ateAntes * 1000 > em || valem.some((outro) => outro.tipo === 'mensalidade' && outro.ate * 1000 > em))) return false;
    return !valem.some((outro) => (outro.pagaEm > em || (outro.tipo === 'mensalidade' && outro.ate > item.ate)) && ((outro.tipo === 'mensalidade' && outro !== lancamentos[0]) || outro.valor >= item.valor));
  });
  const pago = empilhar(valem, agora, paradas(lancamentos, agora));
  const mostra = pago.pilha[0] ? pago.pilha : empilhar(lancamentos.filter((item) => voltouEm(item) === undefined || item.tipo === 'mensalidade'), agora, paradas(lancamentos, agora)).pilha;
  const plano = mostra[0]?.escolha ?? lancamentos.filter((item) => item.ate > agora).at(-1)?.escolha;
  const parada = encerrada || cancelou || tira.some((item) => item.devolvidaEm !== undefined || item.contestacao === 'perdida');
  // Com contestação aberta não se vende semestral nem anual: a troca marcada para um deles espera.
  const espera = lancamentos.some((item) => item.contestacao === 'aberta') && marcada !== undefined && !marcada.endsWith('_monthly');
  const depois = mostra.at(-1)?.escolha ?? plano;
  return {
    plano, acesso: pago.pilha.length > 0, proxima: parada || !depois ? 0 : cents(marcada && !espera ? marcada : depois),
    ate: agora + mostra.reduce((soma, trecho) => soma + trecho.resta, 0), trechos: mostra.length,
    entrou: valem.reduce((soma, item) => soma + item.valor, 0), gastou: pago.gastou, resta: pago.pilha.reduce((soma, trecho) => soma + trecho.resta * trecho.taxa, 0),
    taxa: pago.pilha.at(-1)?.taxa ?? 0, maiorTaxa: Math.max(0, ...lancamentos.map((item) => item.cheio / (item.ate - item.de))),
  };
}let stripe: StripePlanFake;
beforeEach(() => { vi.useFakeTimers({ now: AGORA, toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function viver(inicial: Escolha, passos: readonly Passo[], modo: Modo = {}) {
  vi.setSystemTime(AGORA);
  stripe = new StripePlanFake();
  lugar.client = stripe.client;
  const S = stripe.criar({ id: 'sub_seg_1', price: `price_${inicial}`, inicio: INICIO });
  const item = () => S.items.data[0]!;
  const { billing, repository, subscription } = segBilling({
    precos: PRECOS_ENV, gateway: (repo) => new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: repo }),
    extra: { interval: inicial.split('_')[1] as Ciclo, currentPeriodStart: new Date(INICIO * 1000).toISOString(), currentPeriodEnd: new Date(item().current_period_end * 1000).toISOString() },
  });
  await repository.saveSubscription({ ...subscription, planId: (await repository.getPlanByCode(inicial.split('_')[0]!))!.id });
  const escopo = { tenantId: subscription.tenantId, companyId: subscription.companyId };
  const caderno: Caderno = { cancelou: false, lancamentos: [{ tipo: 'mensalidade', escolha: inicial, valor: cents(inicial), pagaEm: INICIO * 1000, de: INICIO, ate: item().current_period_end, ateAntes: 0, credito: 0, cheio: cents(inicial) }] };
  const faturas = [S.latest_invoice!];
  const guardados: Aviso[] = [];
  let largou = false;
  if (modo.quedaNa) stripe.falhaNa = modo.quedaNa;

  /** Como a Stripe: resposta 503 é reenviada depois. */
  const insistir = async <T>(pedir: () => Promise<T>): Promise<T> => {
    for (let vez = 0; ; vez += 1) {
      try { return await pedir(); } catch (error) {
        if ((error as { statusCode?: number }).statusCode !== 503 || vez > 3) throw error;
        vi.setSystemTime(Date.now() + 61_000);
      }
    }
  };
  const entregar = (aviso: Aviso) => insistir(async () => {
    const rawBody = JSON.stringify(aviso);
    const t = Math.floor(Date.now() / 1000);
    const signatureHeader = `t=${t},v1=${createHmac('sha256', STRIPE_TEST_SECRET).update(`${t}.${rawBody}`).digest('hex')}`;
    return billing.webhooks.process({ rawBody, signatureHeader });
  });
  const avisar = async (aviso: Aviso) => { if (modo.aoVivo) await entregar(aviso); else guardados.push(aviso); };
  const paga = (id: string) => stripe.evento('invoice.paid', { ...stripe.faturas.get(id)!, object: 'invoice', status_transitions: { paid_at: Math.floor(Date.now() / 1000) } });
  await avisar({ ...paga(faturas[0]!), created: INICIO });

  const pedirTroca = async (para: Escolha) => {
    const [planCode, interval] = para.split('_') as [Plano, Ciclo];
    const cotacao = await billing.planChanges.preview({ ...escopo, planCode, interval });
    return billing.planChanges.change({ ...escopo, planCode, interval, amountNowCents: cotacao.amountNowCents, ...(cotacao.prorationDate ? { prorationDate: cotacao.prorationDate } : {}) });
  };
  const trocar = (para: Escolha) => insistir(() => pedirTroca(para));
  /** Vale o que a Stripe cobrou, e não o nome do passo: depois de uma devolução, o plano pedido pode ter virado uma subida. */
  const cobrou = async (para: Escolha): Promise<boolean> => {
    if (item().price.id !== `price_${para}` || S.latest_invoice === faturas.at(-1)) return false;
    const fatura = stripe.faturas.get(S.latest_invoice!)!;
    faturas.push(fatura.id);
    const [credito, debito] = fatura.lines.data as [typeof fatura.lines.data[0], typeof fatura.lines.data[0]];
    caderno.lancamentos.push({ tipo: 'troca', escolha: para, valor: fatura.amount_paid, pagaEm: Date.now(), de: debito.period.start, ate: debito.period.end, ateAntes: credito.period.end, credito: -credito.amount, cheio: debito.amount });
    delete caderno.marcada;
    await avisar(paga(fatura.id));
    return true;
  };
  /** Recusa nossa (409): a pessoa não conseguiu, e nada muda no caderno. */
  const tentar = async (pedido: () => Promise<unknown>): Promise<boolean> => {
    try { await pedido(); return true; } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 409) return false;
      throw error;
    }
  };

  const virar = async () => {
    const virada = item().current_period_end;
    vi.setSystemTime(virada * 1000 + 60_000);
    stripe.virarPeriodo('sub_seg_1');
    if (S.status === 'canceled') return avisar(stripe.evento('customer.subscription.deleted', S));
    const fatura = stripe.faturas.get(S.latest_invoice!)!;
    const escolha = item().price.id.replace(/^price_/u, '') as Escolha;
    faturas.push(fatura.id);
    caderno.lancamentos.push({ tipo: 'mensalidade', escolha, valor: fatura.amount_paid, pagaEm: Date.now(), de: virada, ate: item().current_period_end, ateAntes: 0, credito: 0, cheio: cents(escolha) });
    if (caderno.marcada === escolha) delete caderno.marcada;
    await avisar(stripe.evento('customer.subscription.updated', S));
    await avisar(paga(fatura.id));
  };

  for (const passo of passos) {
    vi.setSystemTime(Date.now() + 120_000);
    // Encerrada, só o dinheiro ainda muda: devolução, contestação e conferência.
    if (S.status === 'canceled' && !('qual' in passo) && passo.faz !== 'conferir') continue;
    if (passo.faz === 'virar') { await virar(); continue; }
    if (passo.faz === 'subir' || passo.faz === 'descer') {
      const feito = await tentar(() => trocar(passo.para));
      if (!await cobrou(passo.para) && feito) caderno.marcada = passo.para;
    } else if (passo.faz === 'largarTermino') {
      stripe.falha = { metodo: 'subscriptions.update', quando: passo.quando };
      await expect(billing.subscriptions.cancelSubscription({ ...escopo, subscriptionId: subscription.id, cancelAtPeriodEnd: true })).rejects.toMatchObject({ statusCode: 503 });
      caderno.cancelou = S.cancel_at_period_end;
      largou = true;
    } else if (passo.faz === 'retomar') {
      Object.assign(S, { cancel_at_period_end: false, cancel_at: null, canceled_at: null });
      caderno.cancelou = false;
      await avisar(stripe.evento('customer.subscription.updated', S));
    } else if (passo.faz === 'descerNaStripe') {
      await trocar(passo.para);
      await repository.savePlanIntent({ stripeSubscriptionId: 'sub_seg_1', open: false });
      caderno.marcada = passo.para;
    } else if ('quando' in passo) {
      stripe.falha = { metodo: passo.faz === 'largarSubida' ? 'subscriptions.update' : 'subscriptionSchedules.update', quando: passo.quando };
      await expect(pedirTroca(passo.para)).rejects.toMatchObject({ statusCode: 503 });
      if (!await cobrou(passo.para) && passo.faz === 'largarDescida') caderno.marcada = passo.para;
      largou = true;
    } else if (passo.faz === 'desistir') {
      if (await tentar(() => insistir(() => billing.planChanges.undo(escopo)))) delete caderno.marcada;
    } else if (passo.faz === 'cancelar') {
      await insistir(() => billing.subscriptions.cancelSubscription({ ...escopo, subscriptionId: subscription.id, cancelAtPeriodEnd: true }));
      caderno.cancelou = true;
    } else if (passo.faz === 'conferir') {
      await insistir(() => billing.reconcilePayment(escopo));
    } else if ('qual' in passo) {
      const [id, lancamento] = [faturas[passo.qual], caderno.lancamentos[passo.qual]];
      if (!id || !lancamento) continue;
      const contestacao = async (situacao: NonNullable<Lancamento['contestacao']>, tipo: string, status: string) => {
        Object.assign(lancamento, { contestacao: situacao, contestadaEm: Date.now(), abertaEm: lancamento.abertaEm ?? Date.now() });
        await avisar(stripe.contestar(id, `charge.dispute.${tipo}`, status));
      };
      if (passo.faz === 'devolver') { lancamento.devolvidaEm = Date.now(); await avisar(stripe.devolver(id)); }
      if (passo.faz === 'devolverParte' && lancamento.devolvidaEm === undefined) await avisar(stripe.devolver(id, 1));
      if (passo.faz === 'contestar' && !lancamento.contestacao) await contestacao('aberta', 'created', 'needs_response');
      if (passo.faz === 'ganhar' && lancamento.contestacao === 'aberta') await contestacao('ganha', 'closed', 'won');
      if (passo.faz === 'perder' && lancamento.contestacao === 'aberta') await contestacao('perdida', 'closed', 'lost');
    }
  }
  for (const aviso of modo.ordem ? modo.ordem(guardados) : guardados) { vi.setSystemTime(Date.now() + 1_000); await entregar(aviso); }
  // Largou no meio e nenhum aviso vem: é a rotina do worker que passa pelas intenções em aberto.
  if (largou && (await repository.getPlanIntent?.('sub_seg_1'))?.open) { vi.setSystemTime(Date.now() + 3_600_000); await billing.reconcilePayment(escopo); }

  const local = (await repository.getActiveSubscription(escopo))!;
  const plano = `${(await repository.getPlanById(local.planId))!.code}_${local.interval}` as Escolha;
  const naStripe = item().price.id.replace(/^price_/u, '');
  const acesso = subscriptionGrantsAccess(local, new Date());
  const fim = Date.parse(local.paidUntil ?? local.currentPeriodEnd!) / 1000;
  const chamadas = stripe.chamadas.length;
  const encerrada = S.status === 'canceled';
  const esperado = conta(caderno, encerrada, Math.floor(Date.now() / 1000));
  let proxima = 0;
  if (!encerrada) {
    // A rotina passa todo dia: acerta o plano de cada trecho e o fim que passava do prazo que a Stripe aceita.
    for (let vez = 0; vez < 4 && (esperado.trechos > 1 || esperado.ate > item().current_period_end + 3_600) && Date.now() < esperado.ate * 1000 - 7_200_000; vez += 1) {
      vi.setSystemTime(item().current_period_end * 1000 - 3_600_000);
      await billing.reconcilePayment(escopo);
    }
    const cobradas = stripe.faturas.size;
    stripe.virarPeriodo('sub_seg_1');
    proxima = stripe.faturas.size > cobradas ? stripe.faturas.get(S.latest_invoice!)!.amount_paid : 0;
  }
  return { plano, naStripe, acesso, fim, proxima, chamadas, encerrada, avisos: guardados.length, esperado };
}

function conferir(nome: string, visto: Awaited<ReturnType<typeof viver>>): void {
  const { plano, naStripe, acesso, fim, proxima, encerrada, esperado } = visto;
  // Encerrada e sem tempo pago, o plano não quer dizer nada.
  const mostrado = encerrada && !esperado.acesso ? undefined : esperado.plano;
  expect({ nome, plano: mostrado && plano, naStripe: encerrada ? undefined : naStripe, acesso, proxima })
    .toEqual({ nome, plano: mostrado, naStripe: encerrada ? undefined : esperado.plano, acesso: esperado.acesso, proxima: esperado.proxima });
  if (!esperado.acesso) return;
  // Um centavo do plano mais barato são quase 3 minutos, e cada crédito é arredondado ao centavo.
  expect(Math.abs(fim - esperado.ate), `${nome}: fim ${new Date(fim * 1000).toISOString()}, conta ${new Date(esperado.ate * 1000).toISOString()}`).toBeLessThan(600);
  // R-SEG-25: o tempo dado vezes o preço por dia é o que foi pago e vale, com um dia de folga para cada lado (e centavos de arredondamento).
  const dado = esperado.gastou + esperado.resta + (fim - esperado.ate) * esperado.taxa;
  expect(Math.abs(dado - esperado.entrou), `${nome}: deu ${Math.round(dado)}, entrou ${esperado.entrou}`).toBeLessThan(UM_DIA * esperado.maiorTaxa + 5);
}
function* permutar<T>(itens: T[]): Generator<T[]> {
  if (itens.length <= 1) { yield itens; return; }
  for (const [i, item] of itens.entries()) for (const resto of permutar([...itens.slice(0, i), ...itens.slice(i + 1)])) yield [item, ...resto];
}

const CASOS: Array<[string, Escolha, Passo[]]> = [
  ['só a diferença devolvida', 'professional_monthly', [subir('business_monthly'), devolver(1)]],
  ['mensal para anual, devolvida', 'professional_monthly', [subir('professional_yearly'), devolver(1)]],
  ['descida marcada e a diferença devolvida depois', 'professional_monthly', [subir('business_monthly'), descer('starter_monthly'), devolver(1)]],
  ['descida marcada, subida e a subida devolvida', 'professional_monthly', [descer('starter_monthly'), subir('business_monthly'), devolver(1)]],
  ['descida marcada e término pedido', 'professional_monthly', [descer('starter_monthly'), { faz: 'cancelar' }]],
  ['descida marcada, término pedido e diferença devolvida', 'professional_monthly', [subir('business_monthly'), descer('starter_monthly'), { faz: 'cancelar' }, devolver(1)]],
  ['descida marcada, término pedido e retomado no portal', 'professional_monthly', [descer('starter_monthly'), { faz: 'cancelar' }, { faz: 'retomar' }]],
  ['descida marcada, término pedido e retomado, e a diferença devolvida', 'professional_monthly', [subir('business_monthly'), descer('starter_monthly'), { faz: 'cancelar' }, { faz: 'retomar' }, devolver(1)]],
  ['descida marcada direto na Stripe e a diferença devolvida', 'professional_monthly', [subir('business_monthly'), { faz: 'descerNaStripe', para: 'starter_monthly' }, devolver(1)]],
  ['devolvida e contestação ganha', 'professional_monthly', [subir('business_monthly'), devolver(1), { faz: 'contestar', qual: 1 }, { faz: 'ganhar', qual: 1 }]],
  ['anual devolvido e contestação ganha', 'professional_monthly', [subir('professional_yearly'), { faz: 'contestar', qual: 1 }, devolver(1), { faz: 'ganhar', qual: 1 }]],
  ['duas subidas, as duas devolvidas', 'starter_monthly', [subir('professional_monthly'), subir('business_monthly'), devolver(1), devolver(2)]],
  ['duas subidas, só a primeira devolvida', 'starter_monthly', [subir('professional_monthly'), subir('business_monthly'), devolver(1)]],
  ['duas subidas, só a segunda devolvida', 'starter_monthly', [subir('professional_monthly'), subir('business_monthly'), devolver(2)]],
  ['subida no mês, depois anual, a primeira devolvida', 'starter_monthly', [subir('professional_monthly'), subir('professional_yearly'), devolver(1)]],
  ['anual e plano maior dentro dele, o anual devolvido', 'starter_monthly', [subir('starter_yearly'), subir('business_yearly'), devolver(1)]],
  ['anual e plano maior dentro dele, os dois devolvidos', 'starter_monthly', [subir('starter_yearly'), subir('business_yearly'), devolver(1), devolver(2)]],
  ['contestação ganha sem devolução', 'professional_monthly', [subir('professional_yearly'), { faz: 'contestar', qual: 1 }, { faz: 'ganhar', qual: 1 }]],
  ['contestação perdida com descida marcada', 'professional_monthly', [subir('business_monthly'), descer('starter_monthly'), { faz: 'contestar', qual: 1 }, { faz: 'perder', qual: 1 }]],
  ['devolução de parte', 'professional_monthly', [subir('business_monthly'), { faz: 'devolverParte', qual: 1 }]],
  ['mensalidade e diferença devolvidas', 'professional_monthly', [subir('business_monthly'), devolver(1), devolver(0)]],
  ['mensalidade devolvida com descida marcada', 'professional_monthly', [subir('business_monthly'), descer('starter_monthly'), devolver(0)]],
  ['anual contestado e ganho, e outra subida depois', 'professional_monthly', [subir('professional_yearly'), { faz: 'contestar', qual: 1 }, { faz: 'ganhar', qual: 1 }, subir('business_yearly')]],
  ['mensalidade devolvida e anual contestado', 'starter_monthly', [subir('starter_yearly'), { faz: 'contestar', qual: 1 }, devolver(0)]],
  ['mensalidade e anual contestados, um perdido', 'starter_monthly', [subir('starter_yearly'), { faz: 'contestar', qual: 0 }, { faz: 'contestar', qual: 1 }, { faz: 'perder', qual: 1 }]],
  ['anual contestado, o mês vira e a contestação é ganha', 'professional_monthly', [subir('professional_yearly'), { faz: 'contestar', qual: 1 }, { faz: 'virar' }, { faz: 'ganhar', qual: 1 }]],
  ['anual contestado, o mês vira e a contestação é perdida', 'professional_monthly', [subir('professional_yearly'), { faz: 'contestar', qual: 1 }, { faz: 'virar' }, { faz: 'perder', qual: 1 }]],
  ['anual contestado, término pedido, a assinatura acaba e a contestação é ganha', 'professional_monthly', [subir('professional_yearly'), { faz: 'contestar', qual: 1 }, { faz: 'cancelar' }, { faz: 'virar' }, { faz: 'ganhar', qual: 1 }]],
  ['plano maior por seis meses contestado, o mês vira e a contestação é ganha', 'starter_monthly', [subir('business_sixMonth'), { faz: 'contestar', qual: 1 }, { faz: 'virar' }, { faz: 'ganhar', qual: 1 }]],
  ['contestação aberta e descida marcada para o anual', 'business_monthly', [descer('starter_yearly'), { faz: 'contestar', qual: 0 }]],
  ['troca marcada para o anual, contestação aberta, desistência e contestação ganha', 'business_monthly', [descer('starter_yearly'), { faz: 'contestar', qual: 0 }, { faz: 'desistir' }, { faz: 'ganhar', qual: 0 }]],
  ['mensalidade devolvida, troca paga depois e a mesma mensalidade contestada', 'starter_monthly', [devolver(0), subir('business_monthly'), { faz: 'contestar', qual: 0 }]],
  ['descida marcada e desistência', 'professional_monthly', [descer('starter_monthly'), { faz: 'desistir' }]],
];

describe('o resultado depende só dos fatos', () => {
  it.each(CASOS)('%s: qualquer ordem dos avisos, também repetidos', async (nome, inicial, passos) => {
    const { avisos } = await viver(inicial, passos);
    for (const indices of permutar([...Array(avisos).keys()])) {
      conferir(`${nome} [${indices.join()}]`, await viver(inicial, passos, { ordem: (todos) => indices.map((i) => todos[i]!) }));
    }
    conferir(`${nome} [tudo duas vezes, de trás para a frente]`, await viver(inicial, passos, {
      ordem: (todos) => [...todos, ...todos.map((aviso) => ({ ...aviso, id: `${String(aviso.id)}_2` })).reverse()],
    }));
  }, 60_000);

  it.each(CASOS)('%s: queda em cada chamada à Stripe', async (nome, inicial, passos) => {
    for (const aoVivo of [true, false]) {
      const { chamadas } = await viver(inicial, passos, { aoVivo });
      for (let chamada = 1; chamada <= chamadas; chamada += 1) {
        for (const quando of ['antes', 'depois'] as const) conferir(`${nome} [queda ${quando} da chamada ${chamada}, ao vivo ${aoVivo}]`, await viver(inicial, passos, { aoVivo, quedaNa: { chamada, quando } }));
      }
    }
  }, 60_000);

  it.each(['antes', 'depois'] as const)('sem resposta (%s de fazer) e a pessoa não repete: a renovação não cobra acima do que ela marcou', async (quando) => {
    for (const passos of [
      [descer('starter_monthly'), { faz: 'largarSubida', para: 'business_monthly', quando }],
      [{ faz: 'largarDescida', para: 'starter_monthly', quando }],
      [descer('starter_monthly'), { faz: 'largarTermino', quando }],
      [descer('starter_monthly'), { faz: 'largarTermino', quando }, { faz: 'retomar' }],
      [subir('business_monthly'), { faz: 'largarDescida', para: 'starter_monthly', quando }, devolver(1)],
      [subir('business_monthly'), devolver(1), { faz: 'largarDescida', para: 'starter_monthly', quando }],
    ] satisfies Passo[][]) {
      for (const aoVivo of [true, false]) conferir(`${JSON.stringify(passos)} [ao vivo ${aoVivo}]`, await viver('professional_monthly', passos, { aoVivo }));
    }
  });

  it('sequências sorteadas, com avisos embaralhados e quedas', async () => {
    // SORTEIO=<número> roda outras sequências.
    let semente = Number(process.env.SORTEIO ?? 20_261_226);
    const sortear = (ate: number) => { semente = (Math.imul(semente, 1_103_515_245) + 12_345) >>> 0; return (semente >>> 8) % ate; };
    const planos = Object.keys(PLAN_PRICES_CENTS) as Plano[];
    const ciclos: Ciclo[] = ['monthly', 'sixMonth', 'yearly'];
    const escolha = (): Escolha => `${planos[sortear(planos.length)]!}_${ciclos[sortear(3)]!}`;
    const maior = (de: Escolha, para: Escolha) => { const [a, b] = [de, para].map((e) => e.split('_') as [Plano, Ciclo]) as [[Plano, Ciclo], [Plano, Ciclo]];
      return de !== para && planos.indexOf(b[0]) >= planos.indexOf(a[0]) && ciclos.indexOf(b[1]) >= ciclos.indexOf(a[1]); };
    let conferidas = 0;
    for (let rodada = 0; rodada < 400; rodada += 1) {
      const inicial = `${planos[sortear(3)]!}_monthly` as Escolha;
      let atual = inicial;
      // Os passos miram faturas e contestações que existem: sem isso quase nenhuma sequência junta devolução e contestação.
      const passos: Passo[] = [];
      let faturas = 1;
      const abertas: number[] = [];
      const qual = () => (sortear(4) === 0 ? 0 : sortear(faturas));
      for (let i = 0, total = 3 + sortear(6); i < total; i += 1) {
        const tipo = i === 0 ? 0 : sortear(15);
        if (tipo <= 2) { const para = escolha(); if (maior(atual, para)) { passos.push(subir(para)); atual = para; faturas += 1; } }
        else if (tipo === 3) { const para = escolha(); if (para !== atual && !maior(atual, para)) passos.push(descer(para)); }
        else if (tipo <= 6) passos.push(devolver(qual()));
        else if (tipo <= 8) { const fatura = qual(); passos.push({ faz: 'contestar', qual: fatura }); abertas.push(fatura); }
        else if (tipo === 9 && abertas.length > 0) passos.push({ faz: sortear(3) ? 'ganhar' : 'perder', qual: abertas.splice(sortear(abertas.length), 1)[0]! });
        else if (tipo === 10) passos.push({ faz: sortear(2) ? 'desistir' : 'conferir' });
        else if (tipo === 11) passos.push({ faz: 'devolverParte', qual: qual() });
        else if (tipo > 11) { passos.push({ faz: 'virar' }); faturas += 1; }
      }
      if (sortear(6) === 0) passos.push({ faz: 'cancelar' });
      const nome = `rodada ${rodada}: ${inicial} ${JSON.stringify(passos)}`;
      const chave = () => sortear(1_000);
      const embaralhar = (todos: Aviso[]) => todos.map((aviso) => ({ aviso, ordem: chave() })).sort((a, b) => a.ordem - b.ordem).map(({ aviso }) => aviso);
      const natural = await viver(inicial, passos, { aoVivo: true });
      conferir(`${nome} [ao vivo]`, natural);
      conferir(`${nome} [ao vivo, com queda]`, await viver(inicial, passos, { aoVivo: true, quedaNa: { chamada: 1 + sortear(natural.chamadas), quando: sortear(2) ? 'antes' : 'depois' } }));
      conferir(`${nome} [embaralhados]`, await viver(inicial, passos, { ordem: embaralhar }));
      conferidas += 3;
    }
    expect(conferidas).toBe(1_200);
  }, 120_000);
});
