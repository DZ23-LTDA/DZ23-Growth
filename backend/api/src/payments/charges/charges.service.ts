import { createHash, randomUUID } from 'node:crypto';

import { nextBankingDay } from '../../../../shared/src/banking-calendar.js';
import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { MAX_CONSUMER_FINE_BP, businessToday, computeAmountDue } from '../../../../shared/src/finance.js';
import { DEFAULT_BUSINESS_TIME_ZONE } from '../../../../shared/src/business-date.js';
import { currentRecordGuard } from '../../audit-trail/audit-origin.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { applyChargesCredit, chargesCredit } from '../../finance/ledger/settlement-imputation.js';
import { IntegrationCredentialCrypto } from '../../integration-connections/integration-credential.crypto.js';
import { CHARGE_SEND_KINDS } from '../../outside-sends/outside-sends.js';
import { PaymentProviderError } from '../payment-provider.port.js';
import { chargePublicToken, chargePublicUrl, chargeTokenHash, CHARGE_PUBLIC_TOKEN_PATTERN, toPublicChargeView } from './public-charge.js';
import { leavingRouter } from '../payment-router.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { ChargeTerms } from '../../../../shared/src/finance.js';
import type { OutsideOutcome, OutsideSend, OutsideSendKind, OutsideSendState, OutsideTurn } from '../../outside-sends/outside-sends.js';
import type { ChargeKind, ChargePayer, CreateChargeInput, ProviderCharge } from '../payment-provider.port.js';
import type { PaymentProviderRouter, ResolvedPaymentProvider } from '../payment-router.js';
import type {
  ChargeInstallmentContext,
  ChargeListFilter,
  ChargeListRow,
  ChargePatch,
  ChargePublicScopeResolver,
  ChargeRecord,
  ChargeStatus,
  ChargesRepository,
  ChargeVisibility,
  InsertOutcome,
  NewCharge,
  PaidReview,
} from './charges.repository.js';
import type { PublicChargeView } from './public-charge.js';

/**
 * F3-E1: cobranças de uma parcela a receber — criar, cancelar, reemitir, atualizar e a página pública.
 *
 * FLUXO DE CRIAÇÃO (o provedor fica FORA da transação do banco):
 *   tx1 grava a tentativa 'criando' com o RETRATO do pedido (valor, vencimento, validade, condições,
 *   descrição, pagador) + trilha `charge.create`; chamada ao provedor com o id da cobrança (chave de
 *   idempotência no provedor); tx2 grava 'ativa' com o id do provedor e os dados (linha, Pix, link) — ou
 *   'falhou' com a mensagem em português + trilha `charge.fail`.
 *
 * IDEMPOTÊNCIA DURÁVEL (Asaas e createMandate do Pix não têm chave de idempotência): toda nova tentativa
 * reusa o MESMO id e o MESMO retrato (o Asaas procura pelo externalReference antes de criar; o Pix usa o
 * txid derivado do id; o Stripe recebe a mesma Idempotency-Key com o corpo idêntico, inclusive o
 * `expiresAt` gravado). O id do provedor é gravado assim que ele responde. Falha sem certeza (prazo,
 * fora do ar, resposta estranha) vira 'falhou' com `outcomeUncertain`: antes de QUALQUER outra cobrança da
 * parcela, a tentativa duvidosa é reconsultada (o mesmo pedido de novo) e, se existir no provedor, é
 * cancelada lá e o id fica gravado nela; se o provedor continuar sem responder, nada novo é criado (503).
 * Cobrança 'criando' há mais de 2 min (processo caiu no meio) é reconsultada antes de outra tentativa.
 *
 * A FILA DE ENVIO (F7-FILA-EXTERNA, R-F7-88): gerar, cancelar e reemitir gravam o pedido em `outside_sends` na mesma
 * transação da cobrança, e só quem tem a VEZ dele (2 min) chama o provedor. A tela pega a vez ao gravar e espera a
 * resposta; a ação de uma IA só grava, e a rotina `envios-para-fora` manda. Quem caiu no meio perde a vez e a rotina
 * repete o MESMO pedido: gerar usa o mesmo id; cancelar pergunta antes ao provedor se já está cancelada. O resultado e
 * o fim do envio entram juntos; com a vez vencida, nada é gravado (quem a tomou grava).
 * R-F7-89: o que PODE ter saído uma vez só vira "não saiu" quando o provedor, perguntado pela referência, diz que não
 * existe. A parcela é relida, travada, com a vez na mão, e de novo ao gravar o resultado: paga, cancelada ou com outro
 * valor, a cobrança não sai; se já tinha saído, é cancelada pela mesma fila.
 *
 * A SOBRA: um pedido atrasado pode deixar no provedor uma segunda cobrança da mesma parcela, com a nossa referência e outro id. A conferência da tela e a
 * rotina `cobranca-reconsulta-pagamento` procuram por ela (`sweepLeftovers`) e guardam o achado na própria fila: consulta com a chave `sobra:<id no provedor>`,
 * em que a última diz a situação (`enviado`: já não existe lá, ou virou pagamento sem título; aberta: o cancelamento está a caminho; o resto: ainda está lá).
 * Quem cancela é uma pessoa, e só a sobra (`cancelLeftover`): nunca a que está gravada na cobrança, nem a que já foi paga.
 *
 * SÓ UM PROCESSO CHAMA O PROVEDOR (F3-FIX2, ALTO da auditoria Codex da onda 3: dois POST no Asaas, que não
 * tem chave de idempotência): a reserva é atômica no banco ANTES da chamada. Tentativa 'criando' → a vez da
 * fila (e `attempted_at`); tentativa incerta → marca "em envio" (`sending_at`, vence em
 * 2 min se o processo cair). Quem não reserva não chama o provedor: recebe 409
 * `CHARGE_CREATION_IN_PROGRESS` ou o estado atual. O banco ainda recusa outra tentativa viva enquanto
 * houver uma incerta na parcela.
 *
 * Valor: o aberto da parcela (valor − pago). Em dia: vencimento no próximo dia útil, multa e juros do
 * título e o desconto vigente como condição (o provedor aplica até a data). Vencida: o devido hoje
 * (`computeAmountDue`: aberto + multa + juros) com novo vencimento no próximo dia útil e só juros dali em
 * diante (a multa já está no valor). Pessoa física: multa limitada a 2 % (CDC art. 52 § 1º). Pix sem
 * CPF/CNPJ e cartão: o devido hoje, sem condições. Só parcela 'aberta'/'parcial' de título a receber ativo.
 */
export type ChargeAction = 'view' | 'create' | 'edit' | 'delete';

export interface ChargeContext {
  actorId: string;
  /** Grava o evento da trilha na transação (falhou → nada fica gravado). */
  audit: (event: Omit<AuditEvent, 'scope'>, transaction: unknown) => Promise<void>;
  /** Decide o acesso à parcela (dono "só os seus", escopo de centro de custo e conta); lança se negar. */
  authorize: (installment: ChargeInstallmentContext, action: ChargeAction) => void;
}

/**
 * F3-FIX11: tarifa do provedor registrada para (provedor, id do pagamento) — o título a pagar da F3-TARIFA (origem
 * `cobranca`). `refunded`: o provedor devolveu a tarifa (a baixa dela foi estornada). Sem registro → null.
 */
export interface ChargeProviderFeeReader<Tx = unknown> {
  find(tx: Tx, scope: FinanceScope, provider: string, providerChargeId: string): Promise<{ feeCents: number; refunded: boolean } | null>;
}

export interface ChargesBackend<Tx = unknown> {
  repository: ChargesRepository<Tx>;
  publicScope: ChargePublicScopeResolver;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** F3-FIX11: leitura da tarifa do provedor (padrão Postgres: o razão). Sem ela, `providerFeeCents`/`netCents` saem null. */
  providerFees?: ChargeProviderFeeReader<Tx>;
}

/** F3-FIX11: tipos de cobrança sob demanda que o provedor da empresa atende agora (sem nome de provedor nem credencial). */
export type ChargeAvailability = Record<'boleto_pix' | 'pix' | 'cartao_link', boolean>;

/** F7-FILA-EXTERNA: o que foi pedido ao provedor por último. `nao_saiu` e `incerto` são pendência de `responsibleId`. */
export interface ChargeSending {
  action: 'gerar' | 'cancelar' | 'reemitir';
  state: 'enviando' | 'enviado' | 'nao_saiu' | 'incerto';
  code: string | null;
  since: string;
  responsibleId: string;
  /** Ficou sem resposta e a rotina volta a ele: a hora da próxima conferência. */
  nextCheckAt?: string;
}

/** Uma segunda cobrança da mesma parcela, viva ou paga no provedor. */
export interface ChargeLeftover {
  /** De qual cobrança é a referência: é por ela que se pede o cancelamento. */
  chargeId: string;
  providerChargeId: string;
  /** `paga`: o dinheiro vai para "pagamentos sem título"; não se cancela. */
  state: 'viva' | 'cancelando' | 'paga';
  /** Por que o último cancelamento não deu certo, se houve um. */
  code: string | null;
  since: string;
}

export interface ChargeView {
  id: string;
  installmentId: string;
  kind: ChargeKind;
  provider: string;
  simulated: boolean;
  status: ChargeStatus;
  amountCents: number;
  dueDate: string | null;
  expiresAt: string | null;
  description: string;
  terms: ChargeTerms;
  maxInstallments: number | null;
  payer: { name: string; documentKind: 'cpf' | 'cnpj' | null };
  providerChargeId: string | null;
  txid: string | null;
  pixCopiaECola: string | null;
  linhaDigitavel: string | null;
  barcode: string | null;
  checkoutUrl: string | null;
  publicUrl: string;
  paidAt: string | null;
  paidCents: number | null;
  failureCode: string | null;
  failureMessage: string | null;
  outcomeUncertain: boolean;
  cancelReason: string | null;
  cancelledAt: string | null;
  replacesChargeId: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  /** F3-FIX11: primeira abertura da página pública por um navegador (null: ainda não aberta). */
  viewedAt: string | null;
  /**
   * F3-FIX11: só em cobrança PAGA, na lista e no detalhe. Tarifa que o provedor descontou (título da F3-TARIFA; devolvida
   * → 0) e o líquido (`paidCents − tarifa`). null: não paga, ou o provedor não informou tarifa (a tela mostra só o pago).
   */
  providerFeeCents: number | null;
  netCents: number | null;
  /** null: cobrança de antes da fila, ou agendada pelo Pix Automático. */
  sending: ChargeSending | null;
  /** Na lista, as desta cobrança; no detalhe e no "Atualizar", as de toda a parcela. */
  leftovers: ChargeLeftover[];
  /** Só no "Atualizar": o que o provedor disse agora (a baixa de 'paga' é da E5). */
  providerStatus?: ProviderCharge['status'];
  providerPaidCents?: number;
  providerPaidAt?: string;
}

export type ChargeListItem = ChargeView & Pick<ChargeListRow, 'installmentNumber' | 'installmentsCount' | 'documentId' | 'partyId' | 'ownerId'>
  /** O último envio não saiu (ou ninguém sabe), e ninguém resolveu ainda: a parcela segue em aberto e sem cobrança mais nova. Ou há uma sobra no provedor. */
  & { needsAction: boolean };

export type ChargeErrorCode =
  | 'CHARGE_NOT_FOUND'
  | 'FINANCE_INSTALLMENT_NOT_FOUND'
  | 'INSTALLMENT_NOT_CHARGEABLE'
  | 'CHARGE_ALREADY_ACTIVE'
  | 'CHARGE_CREATION_IN_PROGRESS'
  | 'CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED'
  | 'CHARGE_PAID_IN_REVIEW'
  | 'CHARGE_KIND_NOT_SUPPORTED'
  | 'CHARGE_MAX_INSTALLMENTS_INVALID'
  | 'CHARGE_PAYER_DATA_REQUIRED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'CHARGE_ALREADY_PAID'
  | 'CHARGE_NOT_CANCELLABLE'
  | 'CHARGE_NOT_REISSUABLE'
  | 'CHARGE_REISSUE_DATE_INVALID'
  | 'CHARGE_SEND_IN_PROGRESS'
  | 'CHARGE_LEFTOVER_NOT_FOUND'
  | 'CHARGE_LEFTOVER_PAID'
  | 'CHARGE_PROVIDER_ERROR';

const ERRORS: Record<Exclude<ChargeErrorCode, 'CHARGE_PROVIDER_ERROR'>, { status: number; message: string }> = {
  CHARGE_NOT_FOUND: { status: 404, message: 'Cobrança não encontrada nesta empresa.' },
  FINANCE_INSTALLMENT_NOT_FOUND: { status: 404, message: 'Parcela não encontrada nesta empresa.' },
  INSTALLMENT_NOT_CHARGEABLE: { status: 409, message: 'Esta parcela não pode ser cobrada: só parcela a receber em aberto (ou paga em parte) de título ativo. Confira se ela já foi paga, cancelada ou renegociada.' },
  CHARGE_ALREADY_ACTIVE: { status: 409, message: 'Esta parcela já tem uma cobrança ativa. Use a cobrança existente ou cancele-a antes de gerar outra.' },
  CHARGE_CREATION_IN_PROGRESS: { status: 409, message: 'A cobrança desta parcela está sendo gerada agora. Aguarde alguns segundos e atualize.' },
  CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED: { status: 503, message: 'Ainda não sabemos se a cobrança foi criada. Confira de novo em 2 minutos.' },
  CHARGE_PAID_IN_REVIEW: { status: 409, message: 'O cliente já pagou a cobrança anterior desta parcela. Não gere outra: resolva o pagamento em Cobranças > Pagamentos sem título (pode levar até 15 minutos para aparecer lá).' },
  CHARGE_KIND_NOT_SUPPORTED: { status: 422, message: 'Tipo de cobrança inválido: use boleto_pix, pix ou cartao_link. O Pix Automático é ligado pelo contrato recorrente.' },
  CHARGE_MAX_INSTALLMENTS_INVALID: { status: 422, message: 'Parcelas no cartão: de 1 a 12, só no link de cartão.' },
  CHARGE_PAYER_DATA_REQUIRED: { status: 422, message: 'Faltam dados do pagador para esta cobrança. Complete o cadastro da pessoa e gere de novo.' },
  IDEMPOTENCY_KEY_REUSED: { status: 422, message: 'Esta chave de idempotência já foi usada com outro pedido. Gere uma chave nova.' },
  CHARGE_ALREADY_PAID: { status: 409, message: 'Esta cobrança já foi paga: não dá para cancelar. Para devolver, estorne a baixa no Financeiro.' },
  CHARGE_NOT_CANCELLABLE: { status: 409, message: 'Esta cobrança não está ativa (já foi cancelada, expirou ou falhou).' },
  CHARGE_NOT_REISSUABLE: { status: 409, message: 'Esta cobrança não pode ser reemitida: link de cartão gera-se de novo; cobrança paga ou em geração não se reemite.' },
  CHARGE_REISSUE_DATE_INVALID: { status: 422, message: 'O novo vencimento precisa ser hoje ou depois (AAAA-MM-DD).' },
  CHARGE_SEND_IN_PROGRESS: { status: 409, message: 'Já há um pedido desta cobrança a caminho do provedor. Aguarde alguns instantes e atualize.' },
  CHARGE_LEFTOVER_NOT_FOUND: { status: 409, message: 'Esta segunda cobrança já não está no banco. Atualize a lista.' },
  CHARGE_LEFTOVER_PAID: { status: 409, message: 'O cliente já pagou esta segunda cobrança: ela não pode ser cancelada. O pagamento aparece em Cobranças > Pagamentos sem título (pode levar até 15 minutos).' },
};

export class ChargeError extends Error {
  readonly statusCode: number;
  /** Mensagens feitas para a pessoa (inclusive nas 5xx do provedor). */
  readonly expose = true;

  constructor(readonly code: ChargeErrorCode, readonly details: Record<string, unknown> = {}, override?: { status: number; message: string }) {
    const known = code === 'CHARGE_PROVIDER_ERROR' ? undefined : ERRORS[code];
    super(override?.message ?? known?.message ?? code);
    this.statusCode = override?.status ?? known?.status ?? 502;
    this.name = 'ChargeError';
  }
}

export const CHARGE_KINDS_ON_DEMAND = ['boleto_pix', 'pix', 'cartao_link'] as const;
const STALE_MS = 2 * 60_000;
/**
 * Um pedido que pode ter saído e ficou sem resposta ainda pode chegar ao provedor. Antes disto, contado da saída, "não existe" não prova nada: quem só sabe
 * procurar pela referência (o provedor não reconhece o pedido repetido) confere, e só manda outra vez depois. A espera é daquele pedido, e não da empresa.
 */
const UNANSWERED_MS = 10 * 60_000;
const AWAITING_CHECK = 'CHARGE_AWAITING_CHECK';
const CARD_LINK_TTL_MS = 23 * 3600_000;
/** Janela que o Stripe aceita para o link (o adaptador confere de novo, antes da chamada). */
const CARD_LINK_MIN_MS = 30 * 60_000;
const CARD_LINK_MAX_MS = 24 * 3600_000;
const PIX_IMMEDIATE_TTL_SECONDS = 24 * 3600;
const SYSTEM_ACTOR = 'sistema:cobranca';
/** Recusa definitiva do provedor (nada ficou lá): as outras são dúvida e pedem reconsulta. */
const DEFINITIVE_CODES = new Set(['PAYMENT_PROVIDER_REJECTED', 'PAYMENT_PROVIDER_AUTH', 'PAYMENT_PROVIDER_NOT_CONFIGURED', 'PIX_AUTOMATICO_WINDOW']);

type Draft = { amountCents: number; dueDate: string | null; expiresAt: string | null; terms: ChargeTerms; payer: ChargePayer; description: string };

type AttemptInput = { installmentId: string; kind: ChargeKind; maxInstallments: number | null; idempotencyKey: string; replacesChargeId: string | null;
  dueDateOverride: string | null; auditAction: 'charge.create' | 'charge.reissue' };
/** O pedido guardado cifrado na fila. `reissue`: depois de cancelar, gerar a nova. */
type CancelRequest = { reason: string; reissue?: { dueDate: string; idempotencyKey: string } };
type Turn = OutsideTurn & { /** Relógio do processo quando a vez foi pedida. */ askedAt: number };
/** Por que a cobrança pedida não pode mais sair: a parcela mudou desde então. */
type StopCode = 'INSTALLMENT_NOT_CHARGEABLE' | 'INSTALLMENT_CHANGED';
type CreateTurn = Turn & { /** Este pedido pode ter chegado ao provedor antes. */ mayHaveLeft: boolean; /** Hora dessa vez anterior; `null`: ninguém sabe. */ leftAt: string | null;
  /** Hora em que esta vez começou. As duas são do banco: a espera não depende do relógio de cada programa. */ startedAt: Date; stopped: StopCode | null };
type Failure = { code: string; message: string; uncertain: boolean; /** Existe no provedor, mas não é a que foi pedida. */ providerChargeId?: string };

const STOPPED: Record<StopCode, string> = {
  INSTALLMENT_NOT_CHARGEABLE: 'A parcela foi paga, cancelada ou renegociada antes do envio.',
  INSTALLMENT_CHANGED: 'O valor ou o vencimento da parcela mudou antes do envio. Confira e gere de novo.',
};

/** A vez dura 2 minutos no banco. Passado isto sem ter chamado o provedor, este processo ficou parado: desiste, e a rotina repete. */
const SEND_WITHIN_MS = 60_000;
/** Espera antes de cada nova tentativa de cancelar ou consultar sem resposta; acabou, vira pendência. */
const RETRY_SECONDS = [60, 300, 900, 3600, 10_800] as const;
/** A sobra na fila: consulta com esta chave e o id dela no provedor. */
const LEFTOVER_KEY = 'sobra:';
const LEFTOVER_FOUND = 'CHARGE_LEFT_OVER';
const LEFTOVER_PAID = 'CHARGE_LEFT_OVER_PAID';
/** Por quanto tempo a rotina procura sobra de quem teve dúvida ao gerar, quantas por rodada, e de quanto em quanto tempo o achado é gravado de novo (a limpeza da fila apaga em 90 dias). */
const LEFTOVER_SEARCH_MS = 3 * 24 * 3600_000;
const LEFTOVER_BATCH = 50;
const LEFTOVER_RENEW_MS = 30 * 24 * 3600_000;
const SEND_ACTION: Partial<Record<OutsideSendKind, ChargeSending['action']>> = { cobranca_gerar: 'gerar', cobranca_cancelar: 'cancelar', cobranca_reemitir: 'reemitir' };
const SEND_STATE: Record<OutsideSendState, ChargeSending['state']> = { aguardando: 'enviando', enviando: 'enviando', enviado: 'enviado', nao_saiu: 'nao_saiu', incerto: 'incerto' };

/** Já houve uma vez, e ela terminou sem resposta: a hora da próxima. O pedido que acabou de entrar na fila não tem código, e não espera nada. */
const nextCheckOf = (send: OutsideSend | undefined): string | null => (send?.state === 'aguardando' && send.code !== null ? send.nextAttemptAt : null);

const sendingOf = (send: OutsideSend | undefined, charge: ChargeRecord, review?: PaidReview): ChargeSending | null => {
  const action = send && SEND_ACTION[send.kind];
  if (!send || !action) return null;
  // Paga no provedor durante a dúvida: a cobrança saiu. Falta dar destino ao dinheiro, ou já foi dado.
  if (review && action === 'gerar' && charge.status === 'falhou') {
    return { action, state: review === 'pendente' ? 'incerto' : 'enviado', code: review === 'pendente' ? 'CHARGE_PAID_IN_REVIEW' : null, since: send.updatedAt, responsibleId: send.requestedBy };
  }
  // Reemitir "enviado" com código: a antiga foi cancelada, e a nova não saiu. Gerar "incerto" com a dúvida já desfeita: não há cobrança lá.
  const settled = (action === 'reemitir' && send.state === 'enviado' && send.code !== null) || (action === 'gerar' && send.state === 'incerto' && charge.status === 'falhou' && !charge.outcomeUncertain);
  const nextCheckAt = nextCheckOf(send);
  return { action, state: settled ? 'nao_saiu' : SEND_STATE[send.state], code: send.code, since: send.updatedAt, responsibleId: send.requestedBy, ...(nextCheckAt !== null ? { nextCheckAt } : {}) };
};

/** "às 14:35", com o dia quando não é hoje; já passou: "em instantes". */
function checkTimeText(at: Date, now: Date, timeZone: string): string {
  if (at <= now) return 'em instantes';
  const [when, today] = [at, now].map((instant) => ({ day: new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeZone }).format(instant), hour: new Intl.DateTimeFormat('pt-BR', { timeStyle: 'short', timeZone }).format(instant) })) as [{ day: string; hour: string }, { day: string }];
  return when.day === today.day ? `às ${when.hour}` : `em ${when.day} às ${when.hour}`;
}

const leftoverOf = (look: OutsideSend): ChargeLeftover | null => (look.state === 'enviado' ? null : { chargeId: look.recordId, providerChargeId: look.sendKey.slice(LEFTOVER_KEY.length),
  state: look.state === 'aguardando' || look.state === 'enviando' ? 'cancelando' : look.code === LEFTOVER_PAID ? 'paga' : 'viva',
  code: look.code === LEFTOVER_FOUND || look.code === LEFTOVER_PAID ? null : look.code, since: look.updatedAt });

/** Como terminou o envio de quem gera, pelo que ficou gravado na cobrança. */
const outcomeOf = (charge: ChargeRecord): Extract<OutsideOutcome, { state: 'enviado' | 'nao_saiu' | 'incerto' }> => (charge.status !== 'falhou' ? { state: 'enviado' }
  : { state: charge.outcomeUncertain ? 'incerto' : 'nao_saiu', ...(charge.failureCode ? { code: charge.failureCode } : {}) });

const stillPending = (charge: ChargeRecord, sending: ChargeSending | null): boolean => sending !== null && (sending.state === 'nao_saiu' || sending.state === 'incerto')
  && (sending.action === 'cancelar' ? charge.status === 'ativa' : sending.action === 'gerar' ? charge.status === 'falhou' || charge.status === 'criando' : true);

/** O pedido saiu há pouco (ou ninguém sabe quando): "não existe" ainda não prova nada, ele pode estar chegando ao provedor. */
const tooSoon = (leftAt: string | null, now: Date): boolean => leftAt === null || now.getTime() - Date.parse(leftAt) < UNANSWERED_MS;

const brl = (cents: number): string => `R$ ${(cents / 100).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/gu, '.')}`;

/** Os dois valores, quando a cobrança em aberto no provedor não tem o valor pedido. */
const otherAmount = (charge: ChargeRecord, found: ProviderCharge): string | null => (found.status !== 'ativa' || found.amountCents === undefined || found.amountCents === charge.amountCents
  ? null : `no banco ela está com ${brl(found.amountCents)}, e aqui com ${brl(charge.amountCents)}`);

/** Continua a dúvida, com a hora em que vale conferir de novo. */
function unresolved(chargeId: string, now: Date, retryAt: Date = new Date(now.getTime() + STALE_MS)): ChargeError {
  const minutes = Math.max(1, Math.ceil((retryAt.getTime() - now.getTime()) / 60_000));
  const wait = minutes >= 120 ? `${Math.ceil(minutes / 60)} horas` : minutes === 1 ? '1 minuto' : `${minutes} minutos`;
  return new ChargeError('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED', { chargeId, retryAt: retryAt.toISOString() },
    { status: 503, message: `Ainda não sabemos se a cobrança foi criada. Confira de novo em ${wait}.` });
}

const NO_TERMS: ChargeTerms = Object.freeze({ fineBp: 0, interestMonthlyBp: 0, discountCents: 0, discountUntil: null, graceDays: 0 });

/** O código que a rotina mostra: o do provedor, quando há. */
function reportedCode(error: unknown): string {
  const { code, details } = error as { code?: unknown; details?: { providerCode?: unknown } };
  const shown = details?.providerCode ?? code;
  return typeof shown === 'string' && /^[A-Z0-9_]{2,80}$/u.test(shown) ? shown : 'OUTSIDE_SEND_FAILED';
}

function providerMessage(error: unknown): Failure {
  if (error instanceof PaymentProviderError) {
    return { code: error.code, message: (error.message || 'O provedor recusou a cobrança.').slice(0, 500), uncertain: !DEFINITIVE_CODES.has(error.code) };
  }
  return { code: 'PAYMENT_PROVIDER_UNAVAILABLE', message: 'O provedor não respondeu como esperado. Nada foi confirmado; tente de novo em alguns minutos.', uncertain: true };
}

function wrapProviderError(error: unknown): unknown {
  if (error instanceof ChargeError) return error;
  if (error instanceof PaymentProviderError) {
    return new ChargeError('CHARGE_PROVIDER_ERROR', { providerCode: error.code }, { status: error.statusCode, message: error.message });
  }
  return error;
}

export class ChargesService<Tx = unknown> {
  private readonly now: () => Date;
  private readonly seal: IntegrationCredentialCrypto;

  constructor(private readonly options: {
    backend: ChargesBackend<Tx>;
    router: PaymentProviderRouter;
    /** Raiz pública do app (`APP_PUBLIC_URL`): a página é `{raiz}/cobranca/<token>`. */
    publicBaseUrl: string;
    /** Segredo do servidor (≥ 32 bytes) de onde o token público é derivado. */
    tokenSecret: string;
    now?: () => Date;
  }) {
    if (Buffer.byteLength(options.tokenSecret, 'utf8') < 32) throw new Error('CHARGE_PUBLIC_TOKEN_SECRET_WEAK');
    this.options = { ...options, router: leavingRouter(options.router) };
    this.now = options.now ?? (() => new Date());
    this.seal = new IntegrationCredentialCrypto({ secret: options.tokenSecret, keyId: 'outside-sends-v1' });
  }

  private get repo(): ChargesRepository<Tx> {
    return this.options.backend.repository;
  }

  private tx<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.options.backend.transaction(scope, work);
  }

  private tokenOf(chargeId: string): string {
    return chargePublicToken(this.options.tokenSecret, chargeId);
  }

  private publicUrlOf(chargeId: string): string {
    return chargePublicUrl(this.options.publicBaseUrl, this.tokenOf(chargeId));
  }

  /** Sem `sending`, vale o que a própria cobrança diz: é a resposta de quem acabou de gerar. */
  view(charge: ChargeRecord, sending: ChargeSending | null = charge.kind === 'pix_automatico' ? null : {
    action: 'gerar', state: charge.status === 'criando' ? 'enviando' : outcomeOf(charge).state, code: charge.failureCode, since: charge.updatedAt, responsibleId: charge.createdBy,
  }): ChargeView {
    return {
      id: charge.id, installmentId: charge.installmentId, kind: charge.kind, provider: charge.provider, simulated: charge.simulated, status: charge.status,
      amountCents: charge.amountCents, dueDate: charge.dueDate, expiresAt: charge.expiresAt, description: charge.description, terms: charge.terms,
      maxInstallments: charge.maxInstallments, payer: { name: charge.payer.name, documentKind: charge.payer.document?.kind ?? null },
      providerChargeId: charge.providerChargeId, txid: charge.txid, pixCopiaECola: charge.pixCopiaECola, linhaDigitavel: charge.linhaDigitavel,
      barcode: charge.barcode, checkoutUrl: charge.checkoutUrl, publicUrl: this.publicUrlOf(charge.id), paidAt: charge.paidAt, paidCents: charge.paidCents,
      failureCode: charge.failureCode, failureMessage: charge.failureMessage, outcomeUncertain: charge.outcomeUncertain, cancelReason: charge.cancelReason,
      cancelledAt: charge.cancelledAt, replacesChargeId: charge.replacesChargeId, createdAt: charge.createdAt, updatedAt: charge.updatedAt,
      createdBy: charge.createdBy, viewedAt: charge.viewedAt, providerFeeCents: null, netCents: null, sending, leftovers: [],
    };
  }

  /** F3-FIX11: tarifa e líquido da cobrança paga (na transação de quem chama). */
  private async withFee<V extends ChargeView>(tx: Tx, scope: FinanceScope, view: V): Promise<V> {
    const reader = this.options.backend.providerFees;
    if (!reader || view.status !== 'paga' || view.paidCents === null || view.providerChargeId === null) return view;
    const fee = await reader.find(tx, scope, view.provider, view.providerChargeId);
    if (!fee) return view;
    const providerFeeCents = fee.refunded ? 0 : fee.feeCents;
    return { ...view, providerFeeCents, netCents: view.paidCents - providerFeeCents };
  }

  /* ---------------------------------------------------------------------------------- leitura */

  async list(scope: FinanceScope, filter: ChargeListFilter, visibility: ChargeVisibility): Promise<{ items: ChargeListItem[]; total: number; page: number; pageSize: number }> {
    return this.tx(scope, async (tx) => {
      const result = await this.repo.list(tx, scope, filter, visibility);
      const sends = await this.repo.sends.latest(tx, scope, result.items.map((row) => row.id));
      const reviews = await this.repo.paidReviews(tx, scope, result.items.filter((row) => row.status === 'falhou').map((row) => row.id));
      const unsettled = result.items.filter((row) => stillPending(row, sendingOf(sends.get(row.id), row, reviews.get(row.id))));
      // Pode haver cobrança viva no provedor: é pendência mesmo com a parcela já paga. Sem nada lá, só enquanto a parcela pede outra.
      const pending = new Set(unsettled.filter((row) => row.status === 'ativa' || row.status === 'criando' || row.outcomeUncertain).map((row) => row.id));
      const gone = unsettled.filter((row) => !pending.has(row.id)).map((row) => row.id);
      for (const id of gone.length > 0 ? await this.repo.currentOf(tx, scope, gone) : []) pending.add(id);
      const leftovers = await this.leftoversOf(tx, scope, result.items.map((row) => row.id));
      for (const { chargeId } of leftovers) pending.add(chargeId);
      const items: ChargeListItem[] = [];
      for (const row of result.items) {
        const sending = sendingOf(sends.get(row.id), row, reviews.get(row.id));
        items.push(await this.withFee(tx, scope, { ...this.view(row, sending), installmentNumber: row.installmentNumber, installmentsCount: row.installmentsCount,
          documentId: row.documentId, partyId: row.partyId, ownerId: row.ownerId, needsAction: pending.has(row.id), leftovers: leftovers.filter((leftover) => leftover.chargeId === row.id) }));
      }
      return { items, total: result.total, page: filter.page, pageSize: filter.pageSize };
    });
  }

  async get(context: ChargeContext, scope: FinanceScope, chargeId: string): Promise<ChargeView> {
    return (await this.loadAuthorized(context, scope, chargeId, 'view', async (tx, charge) =>
      this.withFee(tx, scope, { ...this.view(charge, sendingOf((await this.repo.sends.latest(tx, scope, [charge.id])).get(charge.id), charge,
        charge.status === 'falhou' ? (await this.repo.paidReviews(tx, scope, [charge.id])).get(charge.id) : undefined)), leftovers: await this.leftoversOfInstallment(tx, scope, charge.installmentId) }))).done;
  }

  private async leftoversOf(tx: Tx, scope: FinanceScope, chargeIds: readonly string[]): Promise<ChargeLeftover[]> {
    const known = (await this.repo.sends.lastLooks(tx, scope, chargeIds, LEFTOVER_KEY)).flatMap((look) => leftoverOf(look) ?? []);
    if (known.length === 0) return known;
    // O dinheiro que já está em "pagamentos sem título" é tratado lá.
    const received = await this.repo.receivedPayments(tx, scope, known.map((leftover) => leftover.providerChargeId));
    return known.filter((leftover) => !received.has(leftover.providerChargeId));
  }

  private async leftoversOfInstallment(tx: Tx, scope: FinanceScope, installmentId: string): Promise<ChargeLeftover[]> {
    return this.leftoversOf(tx, scope, await this.repo.idsOfInstallment(tx, scope, installmentId));
  }

  /**
   * F3-FIX11: o que dá para cobrar agora, por tipo, sem expor provedor nem credencial (para a tela já desabilitar
   * "Boleto com Pix", "Pix" ou "Cartão" antes de tentar). Só confere a configuração (não chama o provedor).
   */
  async availability(scope: FinanceScope): Promise<ChargeAvailability> {
    const result: ChargeAvailability = { boleto_pix: false, pix: false, cartao_link: false };
    for (const kind of Object.keys(result) as Array<keyof ChargeAvailability>) {
      try {
        const resolved = await this.options.router.resolve(scope, kind);
        await resolved.release().catch(() => undefined);
        result[kind] = true;
      } catch (error) {
        if (!(error instanceof PaymentProviderError && error.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED')) throw error;
      }
    }
    return result;
  }

  /** `then`: o que ainda cabe na mesma transação, já com o acesso conferido (uma ida a menos ao banco). */
  private loadAuthorized(context: ChargeContext, scope: FinanceScope, chargeId: string, action: ChargeAction): Promise<{ charge: ChargeRecord; installment: ChargeInstallmentContext }>;
  private loadAuthorized<T>(context: ChargeContext, scope: FinanceScope, chargeId: string, action: ChargeAction, then: (tx: Tx, charge: ChargeRecord) => Promise<T>): Promise<{ charge: ChargeRecord; installment: ChargeInstallmentContext; done: T }>;
  private loadAuthorized<T>(context: ChargeContext, scope: FinanceScope, chargeId: string, action: ChargeAction, then?: (tx: Tx, charge: ChargeRecord) => Promise<T>): Promise<{ charge: ChargeRecord; installment: ChargeInstallmentContext; done?: T }> {
    return this.tx(scope, async (tx) => {
      const charge = await this.repo.findById(tx, scope, chargeId);
      const installment = charge && await this.repo.installmentContext(tx, scope, charge.installmentId);
      if (!installment) throw new ChargeError('CHARGE_NOT_FOUND');
      context.authorize(installment, action);
      return { charge, installment, ...(then ? { done: await then(tx, charge) } : {}) };
    });
  }

  /* ---------------------------------------------------------------------------------- criar */

  async create(context: ChargeContext, scope: FinanceScope, input: { installmentId: string; kind: ChargeKind; maxInstallments?: number; idempotencyKey: string }): Promise<{ charge: ChargeView; replayed: boolean }> {
    if (!(CHARGE_KINDS_ON_DEMAND as readonly string[]).includes(input.kind)) throw new ChargeError('CHARGE_KIND_NOT_SUPPORTED');
    const maxInstallments = input.kind === 'cartao_link' ? input.maxInstallments ?? 1 : null;
    if (input.kind !== 'cartao_link' && input.maxInstallments !== undefined) throw new ChargeError('CHARGE_MAX_INSTALLMENTS_INVALID');
    if (maxInstallments !== null && (!Number.isInteger(maxInstallments) || maxInstallments < 1 || maxInstallments > 12)) throw new ChargeError('CHARGE_MAX_INSTALLMENTS_INVALID');
    return this.createAttempt(context, scope, { installmentId: input.installmentId, kind: input.kind, maxInstallments, idempotencyKey: input.idempotencyKey,
      replacesChargeId: null, dueDateOverride: null, auditAction: 'charge.create' });
  }

  private async createAttempt(context: ChargeContext, scope: FinanceScope, input: AttemptInput): Promise<{ charge: ChargeView; replayed: boolean }> {
    const replay = await this.replay(context, scope, input);
    if (replay) return replay;

    const installment = await this.tx(scope, (tx) => this.repo.installmentContext(tx, scope, input.installmentId));
    if (!installment) throw new ChargeError('FINANCE_INSTALLMENT_NOT_FOUND');
    context.authorize(installment, input.replacesChargeId ? 'edit' : 'create');
    assertChargeable(installment);

    await this.clearInstallment(context, scope, installment.installmentId);

    this.draft(installment, input.kind, input.dueDateOverride); // recusa o que falta no cadastro antes de falar com o provedor
    const chargeId = this.attemptId(context, scope, input.idempotencyKey);
    const resolved = await this.options.router.resolve(scope, input.kind, { chargePublicUrl: this.publicUrlOf(chargeId) });
    try {
      const askedAt = Date.now();
      const { outcome, begun } = await this.tx(scope, async (tx) => {
        const inserted = await this.insertAttempt(tx, context, scope, input, chargeId, resolved);
        return { outcome: inserted, begun: inserted === 'inserted' ? await this.queueCreate(tx, context, scope, chargeId, askedAt, { fresh: true }) : null };
      });
      if (outcome === 'duplicate') {
        const again = await this.replay(context, scope, input);
        if (again) return again;
        throw new ChargeError('IDEMPOTENCY_KEY_REUSED');
      }
      if (outcome === 'live_conflict') throw new ChargeError('CHARGE_CREATION_IN_PROGRESS');
      if (outcome === 'uncertain_conflict') throw new ChargeError('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED');
      return { charge: this.view(begun!.turn ? await this.deliver(context, scope, begun!.charge, begun!.turn, resolved) : begun!.charge), replayed: false };
    } finally {
      await resolved.release().catch(() => undefined);
    }
  }

  private attemptId(context: ChargeContext, scope: FinanceScope, idempotencyKey: string): string {
    return deterministicUuid('dz23:fin-charge:v1', [scope.tenantId, scope.companyId, context.actorId, idempotencyKey]);
  }

  /** Grava a tentativa e a trilha dela, na transação de quem chama. */
  private async insertAttempt(tx: Tx, context: ChargeContext, scope: FinanceScope, input: AttemptInput, chargeId: string, provider: Pick<ResolvedPaymentProvider, 'key' | 'simulated'>): Promise<InsertOutcome> {
    // FIX-F6-RISCO: o valor cobrado sai da parcela TRAVADA. Uma baixa entre a primeira leitura e esta gravação fazia o
    // cliente ser cobrado de novo pelo que já tinha pago.
    const current = await this.repo.installmentContext(tx, scope, input.installmentId, { lock: true });
    if (!current) throw new ChargeError('FINANCE_INSTALLMENT_NOT_FOUND');
    assertChargeable(current);
    const draft = this.draft(current, input.kind, input.dueDateOverride);
    const row: NewCharge = {
      id: chargeId, installmentId: current.installmentId, kind: input.kind, provider: provider.key, simulated: provider.simulated,
      amountCents: draft.amountCents, dueDate: draft.dueDate, expiresAt: draft.expiresAt, description: draft.description, terms: draft.terms,
      maxInstallments: input.maxInstallments, payer: draft.payer, publicTokenHash: chargeTokenHash(this.tokenOf(chargeId)),
      replacesChargeId: input.replacesChargeId, idempotencyKey: input.idempotencyKey, createdBy: context.actorId,
    };
    const inserted = await this.repo.insert(tx, scope, row);
    if (inserted === 'inserted') {
      await context.audit({ action: input.auditAction, resource: 'charges', recordId: chargeId,
        summary: `Cobrança ${input.kind} gerada para a parcela ${current.number}/${current.installmentsCount}`,
        after: { installmentId: current.installmentId, kind: input.kind, provider: provider.key, amountCents: draft.amountCents, dueDate: draft.dueDate,
          ...(input.replacesChargeId ? { replacesChargeId: input.replacesChargeId } : {}) } }, tx);
    }
    return inserted;
  }

  /* ---------------------------------------------------------------------------------- a fila de envio */

  /** Põe o pedido na fila e, na tela, já pega a vez na mesma transação. A ação de uma IA só grava: quem manda é a rotina. */
  private async queue(tx: Tx, context: ChargeContext, scope: FinanceScope, send: { kind: OutsideSendKind; recordId: string; sendKey: string; request?: CancelRequest }, askedAt: number): Promise<Turn | null> {
    const id = randomUUID();
    const entry = await this.repo.sends.enqueue(tx, scope, { id, kind: send.kind, recordId: send.recordId, sendKey: send.sendKey, requestedBy: context.actorId,
      ...(send.request ? { request: this.seal.encrypt(JSON.stringify(send.request), this.sealOf(scope, send.kind, id)) } : {}) });
    if (entry.kind !== send.kind || entry.sendKey !== send.sendKey) throw await this.busy(tx, scope, 'CHARGE_SEND_IN_PROGRESS', send.recordId);
    if (currentRecordGuard()) return null;
    const turn = await this.repo.sends.claim(tx, scope, entry.id, [entry.kind]);
    return turn && { ...turn, askedAt };
  }

  /** Há um pedido em andamento. Esperando a próxima conferência, a recusa diz a hora dela. */
  private async busy(tx: Tx, scope: FinanceScope, code: 'CHARGE_CREATION_IN_PROGRESS' | 'CHARGE_SEND_IN_PROGRESS', chargeId: string): Promise<ChargeError> {
    const nextCheckAt = nextCheckOf((await this.repo.sends.latest(tx, scope, [chargeId])).get(chargeId));
    if (nextCheckAt === null) return new ChargeError(code, { chargeId });
    const when = checkTimeText(new Date(nextCheckAt), await this.repo.currentTime(tx), await businessTimeZoneOf(this.repo, tx, scope));
    return new ChargeError(code, { chargeId, nextCheckAt }, { status: 409, message: code === 'CHARGE_CREATION_IN_PROGRESS'
      ? `Ainda não sabemos se o banco gerou esta cobrança. Vamos conferir de novo ${when}. Até lá, não dá para gerar outra nem cancelar.`
      : `Ainda não sabemos se o banco atendeu ao pedido anterior desta cobrança. Vamos tentar de novo ${when}. Até lá, não dá para fazer outro.` });
  }

  private sealOf(scope: FinanceScope, kind: OutsideSendKind, id: string) {
    return { tenantId: scope.tenantId, companyId: scope.companyId, providerId: `envio:${kind}`, connectionId: id };
  }

  /** `fresh`: a parcela acabou de ser lida, travada, nesta transação. `withdraw`: é para não sair, mesmo que a parcela ainda aceite. */
  private async queueCreate(tx: Tx, context: ChargeContext, scope: FinanceScope, chargeId: string, askedAt: number, how: { fresh?: true; withdraw?: true } = {}): Promise<{ charge: ChargeRecord; turn: CreateTurn | null }> {
    const turn = await this.queue(tx, context, scope, { kind: 'cobranca_gerar', recordId: chargeId, sendKey: chargeId }, askedAt);
    return turn ? this.beginCreate(tx, context, scope, turn, how) : { charge: (await this.repo.findById(tx, scope, chargeId))!, turn: null };
  }

  /**
   * Com a vez, a cobrança e a parcela lidas de novo. Já não está 'criando': alguém terminou, e o envio só fecha. A parcela foi paga, cancelada ou mudou de
   * valor: não sai nada. Se um envio anterior pode ter chegado, quem tem a vez pergunta ao provedor antes de dizer isso (`stopped`).
   */
  private async beginCreate(tx: Tx, context: ChargeContext, scope: FinanceScope, turn: Turn, how: { fresh?: true; withdraw?: true } = {}): Promise<{ charge: ChargeRecord; turn: CreateTurn | null }> {
    const charge = await this.repo.findById(tx, scope, turn.recordId);
    if (!charge) throw new ChargeError('CHARGE_NOT_FOUND');
    if (charge.status === 'criando') {
      const mayHaveLeft = turn.attempts > 1 || charge.attemptedAt !== null;
      const startedAt = await this.repo.currentTime(tx);
      const marked = await this.repo.update(tx, scope, charge.id, 'criando', { attemptedAt: startedAt.toISOString(), updatedBy: context.actorId }, { attemptedAt: charge.attemptedAt });
      if (marked) {
        // Primeiro a cobrança, depois a parcela: a mesma ordem de quem recebe o aviso de pagamento.
        const stopped = how.fresh ? null : (await this.stopFor(tx, scope, charge)) ?? (how.withdraw ? 'INSTALLMENT_CHANGED' : null);
        if (!stopped || mayHaveLeft) return { charge: marked, turn: { ...turn, mayHaveLeft, leftAt: charge.attemptedAt, startedAt, stopped } };
        return { charge: await this.recordFailure(tx, context, scope, marked, turn, { code: stopped, message: STOPPED[stopped], uncertain: false }), turn: null };
      }
    }
    await this.repo.sends.finish(tx, scope, turn, outcomeOf(charge));
    return { charge, turn: null };
  }

  /** A parcela, travada: ainda aceita esta cobrança, com este valor e este vencimento? `null` = aceita. */
  private async stopFor(tx: Tx, scope: FinanceScope, charge: ChargeRecord): Promise<StopCode | null> {
    const installment = await this.repo.installmentContext(tx, scope, charge.installmentId, { lock: true });
    if (!installment || !isChargeable(installment)) return 'INSTALLMENT_NOT_CHARGEABLE';
    // Os juros correm sozinhos: vale o retrato do dia do pedido, ou o de hoje.
    const same = [new Date(charge.createdAt), this.now()].some((at) => {
      try {
        const draft = this.draft(installment, charge.kind, charge.replacesChargeId === null ? null : charge.dueDate, at);
        return draft.amountCents === charge.amountCents && draft.dueDate === charge.dueDate;
      } catch (error) {
        if (error instanceof ChargeError) return false; // o cadastro do pagador já não serve
        throw error;
      }
    });
    return same ? null : 'INSTALLMENT_CHANGED';
  }

  /** A cobrança que não foi gerada, com o fim do envio e a trilha. Com a vez perdida, nada muda. */
  private async recordFailure(tx: Tx, context: ChargeContext, scope: FinanceScope, charge: ChargeRecord, turn: Turn, fail: Failure): Promise<ChargeRecord> {
    const mine = await this.repo.sends.finish(tx, scope, turn, { state: fail.uncertain ? 'incerto' : 'nao_saiu', code: fail.code });
    const updated = !mine ? null : await this.repo.update(tx, scope, charge.id, 'criando', { status: 'falhou', failureCode: fail.code, failureMessage: fail.message,
      outcomeUncertain: fail.uncertain, updatedBy: context.actorId, ...(fail.providerChargeId ? { providerChargeId: fail.providerChargeId } : {}) });
    if (updated) {
      await context.audit({ action: 'charge.fail', resource: 'charges', recordId: charge.id, summary: 'A cobrança não foi gerada pelo provedor',
        after: { failureCode: fail.code, outcomeUncertain: fail.uncertain } }, tx);
    }
    return updated ?? (await this.repo.findById(tx, scope, charge.id)) ?? charge;
  }

  /** Pergunta ao provedor pela nossa referência. `null`: ele diz que não existe. `undefined`: não deu para saber. */
  private async lookUp(resolved: ResolvedPaymentProvider, charge: ChargeRecord): Promise<ProviderCharge | null | undefined> {
    return resolved.provider.findCharge?.(charge.id).catch(() => undefined);
  }

  /**
   * F7-FILA-EXTERNA: a rotina manda o que ficou na fila (as ações das IAs, o que caiu no meio e o cancelamento sem resposta). Falha de um não para os
   * outros: ele volta para a fila, ou vira pendência de quem pediu.
   */
  async sendDue(scope: FinanceScope, worker: { audit: ChargeContext['audit']; checkpoint: () => Promise<void>; limit: number }): Promise<{ processed: number; failed: number; errors: string[] }> {
    const report = { processed: 0, failed: 0, errors: [] as string[] };
    for (let count = 0; count < worker.limit; count += 1) {
      await worker.checkpoint();
      const askedAt = Date.now();
      // Quem mandou foi a rotina; quem pediu continua na trilha e na cobrança. O acesso foi conferido no pedido.
      const contextOf = (turn: OutsideTurn): ChargeContext => ({ actorId: turn.requestedBy, authorize: () => undefined,
        audit: (event, tx) => worker.audit({ ...event, after: { ...event.after, requestedBy: turn.requestedBy } }, tx) });
      const taken: Turn[] = [];
      try {
        const next = await this.tx(scope, async (tx) => {
          const claimed = await this.repo.sends.claim(tx, scope, null, CHARGE_SEND_KINDS);
          if (!claimed) return null;
          const turn: Turn = { ...claimed, askedAt };
          taken.push(turn);
          return turn.kind === 'cobranca_gerar' ? { begun: await this.beginCreate(tx, contextOf(turn), scope, turn) } : { begun: null };
        }).catch(async (error: unknown) => {
          // Falhou ao começar, e a vez se desfez junto: sem adiar, este pedido voltaria sempre em primeiro e pararia os outros.
          if (taken[0]) await this.putOff(scope, taken[0], reportedCode(error));
          throw error;
        });
        if (!next) break;
        const claimed = taken[0]!;
        const context = contextOf(claimed);
        if (next.begun) {
          const sent = next.begun.turn ? await this.deliver(context, scope, next.begun.charge, next.begun.turn) : next.begun.charge;
          if (sent.status === 'falhou') throw new ChargeError('CHARGE_PROVIDER_ERROR', { providerCode: sent.failureCode });
        } else if (claimed.kind === 'cobranca_consultar') await (claimed.sendKey.startsWith(LEFTOVER_KEY) ? this.deliverLeftover(context, scope, claimed) : this.deliverLook(context, scope, claimed));
        else await this.deliverCancel(context, scope, claimed);
        report.processed += 1;
      } catch (error) {
        // Nem a vez deu para pegar: é o banco, e a rodada para.
        if (taken.length === 0) throw error;
        report.failed += 1;
        report.errors.push(reportedCode(error));
      }
    }
    return report;
  }

  private async putOff(scope: FinanceScope, { id, kind, askedAt }: Turn, code: string): Promise<void> {
    await this.tx(scope, async (tx) => {
      const turn = await this.repo.sends.claim(tx, scope, id, [kind]);
      if (turn) await this.repo.sends.finish(tx, scope, turn, this.again({ ...turn, askedAt }, code));
    });
  }

  /** O processo ficou parado entre pegar a vez e mandar: não manda. A vez vence e a rotina repete. */
  private late(turn: Turn): boolean {
    return Date.now() - turn.askedAt > SEND_WITHIN_MS;
  }

  /** Sem resposta: tenta de novo mais tarde, e depois da última vira pendência. */
  private again(turn: Turn, code: string): OutsideOutcome {
    const retryInSeconds = RETRY_SECONDS[turn.attempts - 1];
    return retryInSeconds === undefined ? { state: 'incerto', code } : { state: 'de_novo', code, retryInSeconds };
  }

  private async replay(context: ChargeContext, scope: FinanceScope, input: { installmentId: string; kind: ChargeKind; maxInstallments: number | null;
    idempotencyKey: string; replacesChargeId: string | null }): Promise<{ charge: ChargeView; replayed: boolean } | null> {
    const existing = await this.tx(scope, (tx) => this.repo.findByIdempotency(tx, scope, context.actorId, input.idempotencyKey));
    if (!existing) return null;
    if (existing.installmentId !== input.installmentId.toLowerCase() || existing.kind !== input.kind
      || existing.maxInstallments !== input.maxInstallments || existing.replacesChargeId !== input.replacesChargeId) {
      throw new ChargeError('IDEMPOTENCY_KEY_REUSED');
    }
    const installment = await this.tx(scope, (tx) => this.repo.installmentContext(tx, scope, existing.installmentId));
    if (!installment) throw new ChargeError('FINANCE_INSTALLMENT_NOT_FOUND');
    context.authorize(installment, 'view');
    // Mesma chave numa tentativa que ficou pela metade: tenta de novo a MESMA (mesmo id, mesmo corpo).
    if (existing.status === 'criando' && await this.isStale(scope, existing)) return { charge: this.view(await this.dispatch(context, scope, existing)), replayed: true };
    return { charge: this.view(existing), replayed: true };
  }

  private async isStale(scope: FinanceScope, charge: ChargeRecord): Promise<boolean> {
    const now = await this.tx(scope, (tx) => this.repo.currentTime(tx));
    return now.getTime() - Date.parse(charge.attemptedAt ?? charge.createdAt) >= STALE_MS;
  }

  /** Antes de outra cobrança: a viva bloqueia; a 'criando' parada e as duvidosas são reconsultadas. */
  private async clearInstallment(context: ChargeContext, scope: FinanceScope, installmentId: string): Promise<void> {
    const live = await this.tx(scope, (tx) => this.repo.liveForInstallment(tx, scope, installmentId));
    if (live) {
      if (live.status === 'ativa') throw new ChargeError('CHARGE_ALREADY_ACTIVE', { chargeId: live.id });
      // A ação de uma IA grava uma vez só: retomar a parada é da rotina, ou de quem está na tela.
      const inProgress = () => this.tx(scope, (tx) => this.busy(tx, scope, 'CHARGE_CREATION_IN_PROGRESS', live.id));
      if (currentRecordGuard() || !await this.isStale(scope, live)) throw await inProgress();
      const resumed = await this.dispatch(context, scope, live);
      if (resumed.status === 'ativa') throw new ChargeError('CHARGE_ALREADY_ACTIVE', { chargeId: resumed.id });
      if (resumed.status === 'criando') throw await inProgress();
    }
    const uncertain = await this.tx(scope, (tx) => this.repo.uncertainForInstallment(tx, scope, installmentId));
    for (const attempt of uncertain) await this.settleUncertain(context, scope, attempt);
  }

  /**
   * F4-H5 (F3 B1): o Pix sem vencimento vence no "hoje" da EMPRESA (o provedor usa o fuso dela); só ele precisa do fuso.
   */
  private async inputFor(scope: FinanceScope, charge: ChargeRecord): Promise<CreateChargeInput> {
    const input = this.inputOf(charge);
    if (charge.kind === 'pix' && charge.dueDate === null) input.timeZone = await this.tx(scope, (tx) => businessTimeZoneOf(this.repo, tx, scope));
    return input;
  }

  private inputOf(charge: ChargeRecord): CreateChargeInput {
    const input: CreateChargeInput = {
      chargeId: charge.id, kind: charge.kind, amountCents: charge.amountCents, dueDate: charge.dueDate, payer: charge.payer,
      description: charge.description, terms: charge.terms,
    };
    if (charge.kind === 'cartao_link' && charge.expiresAt) input.expiresAt = charge.expiresAt;
    if (charge.kind === 'pix' && charge.dueDate === null && charge.expiresAt) {
      input.expiresInSeconds = Math.max(1, Math.round((Date.parse(charge.expiresAt) - Date.parse(charge.createdAt)) / 1000));
    }
    if (charge.maxInstallments !== null) input.maxInstallments = charge.maxInstallments;
    return input;
  }

  private async resolveFor(scope: FinanceScope, charge: ChargeRecord): Promise<ResolvedPaymentProvider> {
    return this.options.router.resolveByKey(scope, charge.provider, { chargePublicUrl: this.publicUrlOf(charge.id) });
  }

  /** Retoma uma tentativa 'criando' parada, pela mesma fila (a de antes dela ganha a linha agora). Quem não pega a vez devolve o estado atual sem chamar. */
  private async dispatch(context: ChargeContext, scope: FinanceScope, charge: ChargeRecord): Promise<ChargeRecord> {
    // F3-FIX3 (E6): o Pix Automático é agendado só pela rotina do mandato (`scheduleMandateCharge`, mesmo txid). O
    // `createCharge` genérico recusa esse tipo (definitivo): retomar aqui viraria 'falhou' e liberaria um boleto/Pix
    // manual com o agendamento possivelmente vivo no PSP — cobrança em dobro. Fica 'criando' (quem chamou devolve 409).
    if (charge.kind === 'pix_automatico') return charge;
    const askedAt = Date.now();
    const begun = await this.tx(scope, async (tx) => {
      const current = await this.repo.findById(tx, scope, charge.id);
      return current?.status === 'criando' ? this.queueCreate(tx, context, scope, charge.id, askedAt) : { charge: current ?? charge, turn: null };
    });
    return begun.turn ? this.deliver(context, scope, begun.charge, begun.turn) : begun.charge;
  }

  /** Com a vez: chama o provedor e grava o resultado (o id do provedor primeiro) junto com o fim do envio. */
  private async deliver(context: ChargeContext, scope: FinanceScope, charge: ChargeRecord, turn: CreateTurn, given?: ResolvedPaymentProvider): Promise<ChargeRecord> {
    if (this.late(turn)) return charge;
    let resolved = given;
    let providerCharge: ProviderCharge | null = null;
    let failure: Failure | null = null;
    let checkAt: number | null = null;
    try {
      resolved ??= await this.resolveFor(scope, charge);
      // Só quem procura pela referência espera: nos outros, o pedido repetido leva a mesma chave e devolve a cobrança que já existe.
      if (turn.mayHaveLeft && !turn.stopped && resolved.provider.findCharges && tooSoon(turn.leftAt, turn.startedAt)) {
        providerCharge = await this.lookUp(resolved, charge) ?? null;
        if (!providerCharge) checkAt = Date.parse(turn.leftAt ?? charge.attemptedAt!) + UNANSWERED_MS;
      } else if (turn.stopped) failure = { code: turn.stopped, message: STOPPED[turn.stopped], uncertain: false };
      else providerCharge = await resolved.provider.createCharge(await this.inputFor(scope, charge));
    } catch (error) {
      failure = providerMessage(error);
      // Sem provedor, este processo não mandou nada; a dúvida, se há, é da tentativa anterior.
      if (!resolved) failure.uncertain = turn.mayHaveLeft;
    }
    try {
      // R-F7-89: se este pedido pode ter saído antes, a recusa de agora não prova nada. Só o provedor, perguntado pela referência, diz que não existe.
      if (failure && !failure.uncertain && turn.mayHaveLeft) {
        const found = resolved && await this.lookUp(resolved, charge);
        if (found) [providerCharge, failure] = [found, null];
        else if (found === undefined || tooSoon(turn.leftAt, turn.startedAt)) {
          failure = turn.stopped ? { code: 'CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED', message: 'O provedor não confirmou se a cobrança foi gerada.', uncertain: true } : { ...failure, uncertain: true };
        }
      }
    } finally {
      if (resolved && !given) await resolved.release().catch(() => undefined);
    }
    if (checkAt !== null) return this.waitForCheck(context, scope, charge, turn, checkAt);

    // Achada com outro valor: não vale como a que foi pedida. Fica em dúvida, com os dois valores, até alguém conferir.
    const differs = providerCharge && otherAmount(charge, providerCharge);
    if (providerCharge && differs) {
      failure = { code: 'CHARGE_AMOUNT_MISMATCH', message: `Achamos esta cobrança com outro valor: ${differs}. Ao conferir no banco, ela é cancelada lá e você pode gerar outra.`,
        uncertain: true, providerChargeId: providerCharge.providerChargeId };
      providerCharge = null;
    }

    if (providerCharge) {
      const patch = providerPatch(providerCharge, context.actorId);
      const target: ChargeStatus = providerCharge.status === 'cancelada' ? 'cancelada' : providerCharge.status === 'expirada' ? 'expirada' : 'ativa';
      const askedAt = Date.now();
      const { current, withdraw } = await this.tx(scope, async (tx) => {
        const mine = await this.repo.sends.finish(tx, scope, turn, { state: 'enviado' });
        const done = !mine ? null : await this.repo.update(tx, scope, charge.id, 'criando', { ...patch, status: target,
          ...(target === 'cancelada' ? { cancelReason: 'Cancelada no provedor.', cancelledAt: this.now().toISOString(), cancelledBy: SYSTEM_ACTOR } : {}) });
        if (!done) return { current: (await this.repo.findById(tx, scope, charge.id)) ?? charge, withdraw: null };
        // A baixa, ou o cancelamento da parcela, entrou enquanto o provedor respondia: a que acabou de sair é cancelada, pela mesma fila.
        const stopped = done.status !== 'ativa' ? null : turn.stopped ?? await this.stopFor(tx, scope, done);
        const reason = stopped === 'INSTALLMENT_CHANGED' ? 'O valor ou o vencimento da parcela mudou durante o envio. Confira e gere de novo.' : 'A parcela foi paga, cancelada ou renegociada durante o envio.';
        return { current: done, withdraw: stopped && await this.queueCancel(tx, context, scope, done, { reason }, askedAt) };
      });
      // Se o cancelamento falhar, ele já está na fila, ou é pendência de quem pediu.
      return withdraw ? this.deliverCancel(context, scope, withdraw, undefined, current).then((done) => done.charge, () => current) : current;
    }
    return this.tx(scope, (tx) => this.recordFailure(tx, context, scope, charge, turn, failure!));
  }

  /** Nada saiu nesta vez: a cobrança volta à fila, e a hora em que o pedido saiu continua a da vez anterior. */
  private async waitForCheck(context: ChargeContext, scope: FinanceScope, charge: ChargeRecord, turn: CreateTurn, checkAt: number): Promise<ChargeRecord> {
    const retryInSeconds = Math.max(1, Math.ceil((checkAt - turn.startedAt.getTime()) / 1000));
    return this.tx(scope, async (tx) => {
      const mine = await this.repo.sends.finish(tx, scope, turn, { state: 'de_novo', code: AWAITING_CHECK, retryInSeconds });
      const kept = mine && turn.leftAt !== null
        ? await this.repo.update(tx, scope, charge.id, 'criando', { attemptedAt: turn.leftAt, updatedBy: context.actorId }, { attemptedAt: charge.attemptedAt }) : null;
      return kept ?? (await this.repo.findById(tx, scope, charge.id)) ?? charge;
    });
  }

  /**
   * Tentativa que falhou sem certeza: procura no provedor pela referência, cancela lá e grava o id achado. Conferir não cria
   * cobrança: sem resposta, ou "não existe" cedo demais → 503 com a hora de conferir de novo. Só quem não sabe procurar recebe
   * o MESMO pedido outra vez (a chave de idempotência devolve a que já existe), e só com a parcela ainda pedindo esta cobrança.
   * Paga lá → o pagamento vai para a conferência; a dúvida só some quando alguém der destino a ele.
   * Antes de chamar o provedor, reserva a tentativa (marca "em envio"): outro processo na mesma hora
   * recebe 409 e não chama; a marca sai com o resultado (ou no `finally`) e vence em 2 min.
   */
  private async settleUncertain(context: ChargeContext, scope: FinanceScope, read: ChargeRecord): Promise<void> {
    // São vários passos com o provedor, um dependendo do outro: a ação de uma IA não os faz. Quem está na tela, sim.
    if (currentRecordGuard()) throw new ChargeError('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED', { chargeId: read.id });
    const now = await this.tx(scope, (tx) => this.repo.currentTime(tx));
    // O pagamento já está na conferência, ou já teve destino: não há o que perguntar ao provedor.
    const review = await this.tx(scope, async (tx) => {
      const state = (await this.repo.paidReviews(tx, scope, [read.id])).get(read.id);
      if (state === 'resolvido') await this.repo.update(tx, scope, read.id, 'falhou', { outcomeUncertain: false, sendingAt: null, updatedBy: context.actorId });
      return state;
    });
    if (review === 'resolvido') return;
    if (review === 'pendente') throw new ChargeError('CHARGE_PAID_IN_REVIEW', { chargeId: read.id });
    const attempt = await this.tx(scope, (tx) => this.repo.claimUncertain(tx, scope, read.id,
      { at: now.toISOString(), staleBefore: new Date(now.getTime() - STALE_MS).toISOString(), updatedBy: context.actorId }));
    if (!attempt) {
      const current = await this.tx(scope, (tx) => this.repo.findById(tx, scope, read.id));
      if (current && current.status === 'falhou' && !current.outcomeUncertain) return; // outro processo já tirou a dúvida
      throw new ChargeError('CHARGE_CREATION_IN_PROGRESS', { chargeId: read.id });
    }
    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      // F3-FIX3: só limpa a marca se ainda for a DESTE processo (compare-and-set): se a marca venceu e outro
      // processo a tomou, apagá-la deixaria um terceiro reconsultar junto com ele.
      await this.tx(scope, (tx) => this.repo.update(tx, scope, attempt.id, 'falhou', { sendingAt: null, updatedBy: context.actorId },
        { sendingAt: attempt.sendingAt! })).catch(() => undefined);
    };
    let resolved: ResolvedPaymentProvider;
    try {
      resolved = await this.resolveFor(scope, attempt);
    } catch {
      await release();
      throw unresolved(attempt.id, now);
    }
    try {
      let found: ProviderCharge | null | undefined;
      if (resolved.provider.findCharge) {
        found = await this.lookUp(resolved, attempt);
        // Sem a hora gravada, vale a última vez em que alguém mexeu nela.
        const leftAt = attempt.attemptedAt ?? read.updatedAt;
        if (found === undefined) throw unresolved(attempt.id, now);
        if (found === null && tooSoon(leftAt, now)) throw unresolved(attempt.id, now, new Date((attempt.attemptedAt === null ? now.getTime() : Date.parse(leftAt)) + UNANSWERED_MS));
      } else found = await this.repeat(scope, attempt, resolved, now);
      if (found === null) {
        await this.tx(scope, (tx) => this.repo.update(tx, scope, attempt.id, 'falhou', { outcomeUncertain: false, sendingAt: null, updatedBy: context.actorId,
          failureMessage: `${attempt.failureMessage ?? ''} Reconsultado: o provedor não tem esta cobrança.`.trim().slice(0, 500) }));
        released = true;
        return;
      }
      // Dois pedidos podem ter chegado: vale a paga, e as outras vivas são canceladas também.
      const all = await resolved.provider.findCharges?.(attempt.id).catch(() => { throw unresolved(attempt.id, now); }) ?? [];
      const existing = found.status === 'paga' ? found : all.find((other) => other.status === 'paga') ?? found;
      const alive = [found, ...all.filter((other) => other.providerChargeId !== found.providerChargeId)].filter((other) => other.status === 'ativa' && other.providerChargeId !== existing.providerChargeId);
      for (const other of alive) await resolved.provider.cancelCharge(other.providerChargeId).catch(() => { throw unresolved(attempt.id, now); });
      if (attempt.providerChargeId === null) {
        // O id do provedor fica gravado ANTES do cancelamento: uma nova tentativa já sabe qual é, e o aviso de pagamento acha a cobrança.
        await this.tx(scope, (tx) => this.repo.update(tx, scope, attempt.id, 'falhou', { providerChargeId: existing.providerChargeId, updatedBy: context.actorId }));
      }
      if (existing.status === 'paga') {
        await this.tx(scope, async (tx) => {
          await this.repo.update(tx, scope, attempt.id, 'falhou', { updatedBy: context.actorId,
            failureMessage: `O cliente já pagou esta cobrança${existing.paidCents === undefined ? '' : ` (${brl(existing.paidCents)})`}. Resolva o pagamento em Cobranças > Pagamentos sem título.` });
          await this.repo.reviewPaid(tx, scope, { chargeId: attempt.id, provider: attempt.provider, providerChargeId: existing.providerChargeId, at: now.toISOString(), actorId: context.actorId });
          await context.audit({ action: 'charge.paid_in_review', resource: 'charges', recordId: attempt.id, summary: 'Tentativa sem resposta já paga no provedor: pagamento levado à conferência',
            after: { providerChargeId: existing.providerChargeId, ...(existing.paidCents === undefined ? {} : { paidCents: existing.paidCents }) } }, tx);
        });
        throw new ChargeError('CHARGE_PAID_IN_REVIEW', { chargeId: attempt.id });
      }
      if (existing.status === 'ativa') {
        try {
          await resolved.provider.cancelCharge(existing.providerChargeId);
        } catch {
          throw unresolved(attempt.id, now);
        }
      }
      const differs = otherAmount(attempt, existing);
      await this.tx(scope, async (tx) => {
        await this.repo.update(tx, scope, attempt.id, 'falhou', { outcomeUncertain: false, sendingAt: null, updatedBy: context.actorId,
          failureMessage: `${attempt.failureMessage ?? ''} A tentativa existia no provedor${differs ? ` com outro valor (${differs})` : ''} e foi cancelada lá.`.trim().slice(0, 500) });
        await context.audit({ action: 'charge.cancel', resource: 'charges', recordId: attempt.id,
          summary: 'Tentativa sem resposta do provedor cancelada antes de gerar outra cobrança', after: { providerChargeId: existing.providerChargeId } }, tx);
      });
      released = true;
    } finally {
      await resolved.release().catch(() => undefined);
      await release();
    }
  }

  /**
   * Quem não sabe procurar: o mesmo pedido, com a mesma chave, devolve a que já existe. Se a primeira vez não tiver chegado, ele cria: por isso a
   * parcela é relida, travada, e paga, cancelada ou de outro valor não repete. O link de cartão vencido pode repetir: o provedor não o cria mais.
   */
  private async repeat(scope: FinanceScope, attempt: ChargeRecord, resolved: ResolvedPaymentProvider, now: Date): Promise<ProviderCharge | null> {
    const expiresAt = attempt.kind === 'cartao_link' && attempt.expiresAt !== null ? new Date(attempt.expiresAt) : null;
    const expired = expiresAt !== null && expiresAt <= now;
    if (!expired && await this.tx(scope, (tx) => this.stopFor(tx, scope, attempt))) throw unresolved(attempt.id, now, expiresAt ?? undefined);
    let same: ProviderCharge;
    try {
      same = await resolved.provider.createCharge(await this.inputFor(scope, attempt));
    } catch (error) {
      // A recusa não prova que a tentativa não existe (R-F7-89). O link já vencido não pode mais ser pago.
      if (expired && !providerMessage(error).uncertain) return null;
      throw unresolved(attempt.id, now);
    }
    // A repetição devolve a resposta da primeira vez: a situação de agora (paga, vencida) é outra pergunta.
    return resolved.provider.getCharge(same.providerChargeId).catch(() => { throw unresolved(attempt.id, now); });
  }

  /** Valor, vencimento, validade, condições, pagador e descrição do pedido (o retrato gravado). */
  private draft(installment: ChargeInstallmentContext, kind: ChargeKind, dueDateOverride: string | null, now: Date = this.now()): Draft {
    // F3-FUSO: "hoje" (atraso, multa e juros a partir do dia seguinte ao vencimento) no fuso da empresa.
    const today = businessToday(now, installment.timeZone ?? DEFAULT_BUSINESS_TIME_ZONE);
    const openCents = installment.amountCents - installment.paidCents;
    const consumer = installment.payer?.document?.kind === 'cpf' || installment.payer?.document === null || installment.payer === null;
    const fineBp = consumer ? Math.min(installment.fineBp, MAX_CONSUMER_FINE_BP) : installment.fineBp;
    const overdue = today > nextBankingDay(installment.dueDate);
    // F3-ARRED: menos a multa e os juros que baixas anteriores já pagaram adiantado (imputação juros → multa → principal).
    const dueToday = applyChargesCredit(computeAmountDue({ openCents, dueDate: installment.dueDate, payDate: today,
      terms: { fineBp, interestMonthlyBp: installment.interestMonthlyBp, discountCents: installment.discountCents, discountUntil: installment.discountUntil, graceDays: 0 } }),
    chargesCredit(installment.settlements ?? [], installment, { fineBp, interestMonthlyBp: installment.interestMonthlyBp }));
    const description = `${installment.description} — parcela ${installment.number}/${installment.installmentsCount}`.replace(/\s+/gu, ' ').trim().slice(0, 140);
    const payer: ChargePayer = installment.payer ?? { name: 'Cliente', document: null, email: null, phone: null, address: null };

    if (kind === 'boleto_pix') {
      const missing: string[] = [];
      if (!installment.payer) missing.push('pessoa');
      else {
        if (!installment.payer.document) missing.push('cpfCnpj');
        if (!installment.payer.address) missing.push('endereco');
      }
      if (missing.length > 0) throw new ChargeError('CHARGE_PAYER_DATA_REQUIRED', { missing });
    }

    const hasDocument = installment.payer?.document != null;
    if (kind === 'cartao_link' || (kind === 'pix' && !hasDocument)) {
      const ttl = kind === 'cartao_link' ? CARD_LINK_TTL_MS : PIX_IMMEDIATE_TTL_SECONDS * 1000;
      // Validade fixada aqui e gravada: a nova tentativa manda a mesma (o Stripe exige corpo idêntico).
      const expiresAtMs = Math.floor((now.getTime() + ttl) / 1000) * 1000;
      // Link de cartão: o Stripe só aceita de 30 min a 24 h (auditoria da onda 2); confere aqui, onde a E1 fixa o valor.
      if (kind === 'cartao_link' && (expiresAtMs - now.getTime() < CARD_LINK_MIN_MS || expiresAtMs - now.getTime() > CARD_LINK_MAX_MS)) {
        throw new Error('CHARGE_CARD_LINK_WINDOW');
      }
      const expiresAt = new Date(expiresAtMs).toISOString();
      return { amountCents: dueToday.totalCents, dueDate: null, expiresAt, terms: NO_TERMS, payer, description };
    }

    const requested = dueDateOverride ?? (overdue ? today : installment.dueDate);
    const dueDate = nextBankingDay(requested < today ? today : requested);
    if (overdue) {
      // A multa já está no valor; dali em diante só juros.
      return { amountCents: dueToday.totalCents, dueDate, expiresAt: null, payer, description,
        terms: { fineBp: 0, interestMonthlyBp: installment.interestMonthlyBp, discountCents: 0, discountUntil: null, graceDays: 0 } };
    }
    const discountValid = installment.discountUntil !== null && installment.discountUntil >= today && installment.discountCents > 0;
    const discountCents = discountValid ? Math.min(installment.discountCents, openCents - 1) : 0;
    return { amountCents: openCents, dueDate, expiresAt: null, payer, description,
      terms: { fineBp, interestMonthlyBp: installment.interestMonthlyBp, discountCents, discountUntil: discountCents > 0 ? installment.discountUntil : null, graceDays: 0 } };
  }

  /* ---------------------------------------------------------------------------------- cancelar */

  /** `leftoverId`: cancela só a sobra com este id no provedor (`ChargeView.leftovers`); a cobrança gravada fica como está. */
  async cancel(context: ChargeContext, scope: FinanceScope, input: { chargeId: string; reason: string; leftoverId?: string }): Promise<ChargeView> {
    if (input.leftoverId !== undefined) return this.cancelLeftover(context, scope, { ...input, leftoverId: input.leftoverId });
    const askedAt = Date.now();
    const { charge, done: turn } = await this.loadAuthorized(context, scope, input.chargeId, 'delete', (tx, found) => this.queueCancel(tx, context, scope, found, { reason: input.reason }, askedAt));
    return this.cancelView(context, await this.cancelQueued(context, scope, charge, turn), 'cancelar');
  }

  private cancelView(context: ChargeContext, { charge, queued }: { charge: ChargeRecord; queued?: true }, action: 'cancelar' | 'reemitir'): ChargeView {
    return this.view(charge, { action, state: queued ? 'enviando' : 'enviado', code: null, since: charge.updatedAt, responsibleId: context.actorId });
  }

  /** `queued`: ficou na fila (ação de uma IA). `created`: a nova cobrança, quando era para reemitir. */
  private async cancelLoaded(context: ChargeContext, scope: FinanceScope, charge: ChargeRecord, request: CancelRequest, given?: ResolvedPaymentProvider): Promise<{ charge: ChargeRecord; created?: ChargeRecord; queued?: true }> {
    const askedAt = Date.now();
    const { current, turn } = await this.tx(scope, async (tx) => {
      const found = (await this.repo.findById(tx, scope, charge.id)) ?? charge;
      return { current: found, turn: await this.queueCancel(tx, context, scope, found, request, askedAt) };
    });
    return this.cancelQueued(context, scope, current, turn, given);
  }

  /** `found`: a cobrança lida nesta transação. */
  private async queueCancel(tx: Tx, context: ChargeContext, scope: FinanceScope, found: ChargeRecord, request: CancelRequest, askedAt: number): Promise<Turn | null> {
    if (found.status === 'paga') throw new ChargeError('CHARGE_ALREADY_PAID');
    if (found.status === 'criando') throw await this.busy(tx, scope, 'CHARGE_CREATION_IN_PROGRESS', found.id);
    if (found.status !== 'ativa' || found.providerChargeId === null) throw new ChargeError('CHARGE_NOT_CANCELLABLE');
    const { reissue } = request;
    const sendKey = reissue ? createHash('sha256').update(JSON.stringify([context.actorId, reissue.idempotencyKey])).digest('hex') : 'cancelar';
    return this.queue(tx, context, scope, { kind: reissue ? 'cobranca_reemitir' : 'cobranca_cancelar', recordId: found.id, sendKey,
      request: { ...request, reason: request.reason.slice(0, 500) } }, askedAt);
  }

  private async cancelQueued(context: ChargeContext, scope: FinanceScope, current: ChargeRecord, turn: Turn | null, given?: ResolvedPaymentProvider): Promise<{ charge: ChargeRecord; created?: ChargeRecord; queued?: true }> {
    if (turn) return this.deliverCancel(context, scope, turn, given, current);
    if (currentRecordGuard()) return { charge: current, queued: true };
    throw new ChargeError('CHARGE_SEND_IN_PROGRESS', { chargeId: current.id });
  }

  /**
   * Com a vez: cancela no provedor e, se era para reemitir, põe a nova na fila, tudo numa transação. Da segunda vez em diante pergunta antes: quem caiu
   * pode ter cancelado.
   */
  private async deliverCancel(context: ChargeContext, scope: FinanceScope, turn: Turn, given?: ResolvedPaymentProvider, known?: ChargeRecord): Promise<{ charge: ChargeRecord; created?: ChargeRecord }> {
    // `known`: lida na mesma transação que pegou a vez.
    const charge = known ?? await this.tx(scope, (tx) => this.repo.findById(tx, scope, turn.recordId));
    if (!charge) throw new ChargeError('CHARGE_NOT_FOUND');
    if (this.late(turn)) throw new ChargeError('CHARGE_SEND_IN_PROGRESS', { chargeId: charge.id });
    const fail = async (outcome: OutsideOutcome, error: unknown): Promise<never> => {
      await this.tx(scope, (tx) => this.repo.sends.finish(tx, scope, turn, outcome));
      throw error;
    };
    let request: CancelRequest;
    try {
      request = JSON.parse(this.seal.decrypt(turn.request!, this.sealOf(scope, turn.kind, turn.id))) as CancelRequest;
    } catch (error) {
      // O segredo do servidor mudou com o pedido na fila: ninguém mais o lê.
      return fail({ state: turn.attempts === 1 ? 'nao_saiu' : 'incerto', code: 'OUTSIDE_SEND_UNREADABLE' }, error);
    }
    let left = turn.attempts > 1;
    if (charge.status === 'ativa' && charge.providerChargeId !== null) {
      const providerChargeId = charge.providerChargeId;
      let found: ProviderCharge['status'] | undefined;
      try {
        const resolved = await this.resolveFor(scope, charge);
        const ask = async () => (await resolved.provider.getCharge(providerChargeId)).status;
        try {
          if (left) found = await ask();
          if (found === undefined || found === 'ativa') {
            await resolved.provider.cancelCharge(providerChargeId).catch(async (error: unknown) => {
              // Recusa na primeira vez: pode já estar cancelada, ou paga. Quem sabe é o provedor.
              if (!providerMessage(error).uncertain && found === undefined) found = await ask().catch(() => undefined);
              if (found === undefined || found === 'ativa') throw error;
            });
            left = true;
          }
        } finally {
          await resolved.release().catch(() => undefined);
        }
      } catch (error) {
        const { code, uncertain } = providerMessage(error);
        // Recusa clara só vale como "não saiu" se o provedor acabou de dizer que ela segue viva, ou se nenhum pedido de antes ficou sem resposta.
        const clear = !uncertain && (found === 'ativa' || (!left && !await this.tx(scope, (tx) => this.repo.sends.doubted(tx, scope, charge.id, turn.id))));
        return fail(clear ? { state: 'nao_saiu', code } : uncertain ? this.again(turn, code) : { state: 'incerto', code }, wrapProviderError(error));
      }
      if (found === 'paga') return fail({ state: 'nao_saiu', code: 'CHARGE_ALREADY_PAID' }, new ChargeError('CHARGE_ALREADY_PAID'));
    }
    return this.recordCancel(context, scope, turn, charge, request, left, given);
  }

  /** `left`: o cancelamento chegou ao provedor. */
  private async recordCancel(context: ChargeContext, scope: FinanceScope, turn: Turn, charge: ChargeRecord, { reason, reissue }: CancelRequest, left: boolean, given?: ResolvedPaymentProvider): Promise<{ charge: ChargeRecord; created?: ChargeRecord }> {
    const attempt: AttemptInput | null = reissue ? { installmentId: charge.installmentId, kind: charge.kind, maxInstallments: null, idempotencyKey: reissue.idempotencyKey,
      replacesChargeId: charge.id, dueDateOverride: reissue.dueDate, auditAction: 'charge.reissue' } : null;
    const newId = attempt && this.attemptId(context, scope, attempt.idempotencyKey);
    let resolved = given;
    let refused: unknown;
    if (attempt && !resolved) resolved = await this.options.router.resolve(scope, attempt.kind, { chargePublicUrl: this.publicUrlOf(newId!) }).catch((error: unknown) => { refused = wrapProviderError(error); return undefined; });
    try {
      const askedAt = Date.now();
      const done = await this.tx(scope, async (tx) => {
        const updated = await this.repo.update(tx, scope, charge.id, 'ativa', { status: 'cancelada', cancelReason: reason, cancelledAt: this.now().toISOString(), cancelledBy: context.actorId, updatedBy: context.actorId });
        if (updated) {
          await context.audit({ action: 'charge.cancel', resource: 'charges', recordId: charge.id, summary: 'Cobrança cancelada',
            before: { status: 'ativa' }, after: { status: 'cancelada', reason } }, tx);
        }
        const current = updated ?? (await this.repo.findById(tx, scope, charge.id)) ?? charge;
        if (current.status === 'paga') refused = new ChargeError('CHARGE_ALREADY_PAID');
        let begun: { charge: ChargeRecord; turn: CreateTurn | null } | undefined;
        if (attempt && resolved && refused === undefined) {
          try {
            const inserted = await this.insertAttempt(tx, context, scope, attempt, newId!, resolved);
            if (inserted === 'inserted') begun = await this.queueCreate(tx, context, scope, newId!, askedAt, { fresh: true });
            else if (inserted !== 'duplicate') refused = new ChargeError(inserted === 'live_conflict' ? 'CHARGE_CREATION_IN_PROGRESS' : 'CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED');
          } catch (error) {
            // A antiga já não vale no provedor, e isso fica gravado; a nova é que não pode mais (a parcela foi paga, por exemplo).
            if (!(error instanceof ChargeError)) throw error;
            refused = error;
          }
        }
        const code = refused instanceof ChargeError ? String(refused.details.providerCode ?? refused.code) : 'OUTSIDE_SEND_FAILED';
        // A vez venceu no meio: desfaz, e quem a tomou grava. A nova não saiu, mas o cancelamento saiu: "enviado" com o motivo, e o limite não volta.
        if (!await this.repo.sends.finish(tx, scope, turn, refused === undefined ? { state: 'enviado' } : { state: left ? 'enviado' : 'nao_saiu', code })) throw new ChargeError('CHARGE_SEND_IN_PROGRESS', { chargeId: charge.id });
        return { current, begun };
      });
      if (refused !== undefined) throw refused;
      const { current, begun } = done;
      return { charge: current, ...(begun ? { created: begun.turn ? await this.deliver(context, scope, begun.charge, begun.turn, resolved) : begun.charge } : {}) };
    } finally {
      if (resolved && !given) await resolved.release().catch(() => undefined);
    }
  }

  /**
   * Para a reprogramação/cancelamento da parcela (B3/E5): cancela a cobrança ativa dela, com motivo.
   *
   * F3-FIX3: também resolve a tentativa INCERTA ('falhou' + dúvida) — ela pode existir viva no provedor e ser
   * paga sem aviso. É reconsultada com o MESMO pedido e cancelada lá (como antes de uma nova cobrança); se o
   * provedor continuar sem responder, lança (CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED) e a rotina de retentativa
   * (`listCancelPending` também lista a incerta de parcela encerrada) tenta de novo. O banco garante no máximo
   * uma tentativa aberta por parcela (ativa OU incerta: índice da FIX2).
   */
  async cancelForInstallment(context: ChargeContext, scope: FinanceScope, input: { installmentId: string; reason: string }): Promise<ChargeView | null> {
    const askedAt = Date.now();
    const { active, begun } = await this.tx(scope, async (tx) => {
      const live = await this.repo.liveForInstallment(tx, scope, input.installmentId);
      if (live?.status === 'ativa') return { active: { live, turn: await this.queueCancel(tx, context, scope, live, { reason: input.reason }, askedAt) }, begun: null };
      // Ainda na fila de envio: não sai mais. Se alguém está mandando agora, quem manda vê que a parcela mudou e cancela a que saiu.
      return { active: null, begun: live?.status === 'criando' && live.kind !== 'pix_automatico' ? await this.queueCreate(tx, context, scope, live.id, askedAt, { withdraw: true }) : null };
    });
    if (active) return this.cancelView(context, await this.cancelQueued(context, scope, active.live, active.turn), 'cancelar');
    if (begun) return this.view(begun.turn ? await this.deliver(context, scope, begun.charge, begun.turn) : begun.charge);
    const uncertain = await this.tx(scope, (tx) => this.repo.uncertainForInstallment(tx, scope, input.installmentId));
    let last: ChargeRecord | null = null;
    for (const attempt of uncertain) {
      await this.settleUncertain(context, scope, attempt);
      last = (await this.tx(scope, (tx) => this.repo.findById(tx, scope, attempt.id))) ?? attempt;
    }
    return last ? this.view(last) : null;
  }

  /* ---------------------------------------------------------------------------------- a sobra no provedor */

  /**
   * Procura no provedor a segunda cobrança de quem teve dúvida ao gerar, grava o achado e fecha o que já não está lá. Não cancela nada. Falha de uma não para as
   * outras. `paid`: as sobras já pagas que ainda não viraram pagamento sem título.
   */
  async sweepLeftovers(context: ChargeContext, scope: FinanceScope, options: { installmentId?: string; checkpoint?: () => Promise<void> } = {}): Promise<{ paid: Array<{ provider: string; chargeId: string; providerChargeId: string }>; errors: string[] }> {
    const candidates = await this.tx(scope, (tx) => this.repo.leftoverCandidates(tx, scope, { leftoverPrefix: LEFTOVER_KEY, limit: LEFTOVER_BATCH,
      ...(options.installmentId === undefined ? { since: new Date(this.now().getTime() - LEFTOVER_SEARCH_MS).toISOString() } : { installmentId: options.installmentId }) }));
    const report = { paid: [] as Array<{ provider: string; chargeId: string; providerChargeId: string }>, errors: [] as string[] };
    for (const charge of candidates) {
      await options.checkpoint?.();
      try {
        for (const providerChargeId of await this.sweepOne(context, scope, charge.id, charge)) report.paid.push({ provider: charge.provider, chargeId: charge.id, providerChargeId });
      } catch (error) {
        report.errors.push(reportedCode(error));
      }
    }
    return report;
  }

  private async sweepOne(context: ChargeContext, scope: FinanceScope, chargeId: string, read: ChargeRecord): Promise<string[]> {
    const resolved = await this.resolveFor(scope, read);
    let found: ProviderCharge[] | undefined;
    try {
      found = await resolved.provider.findCharges?.(chargeId);
    } finally {
      await resolved.release().catch(() => undefined);
    }
    if (!found) return [];
    return this.tx(scope, async (tx) => {
      const charge = await this.repo.findById(tx, scope, chargeId);
      if (!charge || charge.status === 'criando' || (charge.status === 'falhou' && charge.outcomeUncertain)) return [];
      // A que está gravada não é sobra. Numa tentativa que falhou, nenhuma devia estar viva: qualquer uma é.
      const there = found.filter((item) => (item.status === 'ativa' || item.status === 'paga') && (charge.status === 'falhou' || item.providerChargeId !== charge.providerChargeId));
      const received = await this.repo.receivedPayments(tx, scope, there.map((item) => item.providerChargeId));
      const left = new Map(there.filter((item) => !received.has(item.providerChargeId)).map((item) => [LEFTOVER_KEY + item.providerChargeId, item.status === 'paga' ? LEFTOVER_PAID : LEFTOVER_FOUND]));
      const looks = new Map((await this.repo.sends.lastLooks(tx, scope, [charge.id], LEFTOVER_KEY)).map((look) => [look.sendKey, look]));
      for (const [sendKey, code] of left) {
        const last = looks.get(sendKey);
        if (last && last.state !== 'enviado' && last.code === code && this.now().getTime() - Date.parse(last.updatedAt) < LEFTOVER_RENEW_MS) continue;
        if (await this.noteLeftover(tx, scope, charge, sendKey, { state: 'incerto', code }) && (!last || last.state === 'enviado')) {
          await context.audit({ action: 'charge.leftover_found', resource: 'charges', recordId: charge.id, summary: 'Achamos no provedor uma segunda cobrança da mesma parcela',
            after: { providerChargeId: sendKey.slice(LEFTOVER_KEY.length), paid: code === LEFTOVER_PAID } }, tx);
        }
      }
      for (const look of looks.values()) {
        if (!left.has(look.sendKey) && (look.state === 'incerto' || look.state === 'nao_saiu')) await this.noteLeftover(tx, scope, charge, look.sendKey, { state: 'enviado' });
      }
      return [...left].filter(([, code]) => code === LEFTOVER_PAID).map(([sendKey]) => sendKey.slice(LEFTOVER_KEY.length));
    });
  }

  /** O que se sabe da sobra, numa linha que já nasce terminada. `false`: há outra consulta aberta desta cobrança; fica para a próxima. */
  private async noteLeftover(tx: Tx, scope: FinanceScope, charge: ChargeRecord, sendKey: string, outcome: OutsideOutcome): Promise<boolean> {
    const entry = await this.repo.sends.enqueue(tx, scope, { id: randomUUID(), kind: 'cobranca_consultar', recordId: charge.id, sendKey, requestedBy: charge.createdBy });
    const turn = entry.created ? await this.repo.sends.claim(tx, scope, entry.id, [entry.kind]) : null;
    return turn !== null && this.repo.sends.finish(tx, scope, turn, outcome);
  }

  private async cancelLeftover(context: ChargeContext, scope: FinanceScope, input: { chargeId: string; reason: string; leftoverId: string }): Promise<ChargeView> {
    const askedAt = Date.now();
    const sendKey = LEFTOVER_KEY + input.leftoverId;
    const { done: turn } = await this.loadAuthorized(context, scope, input.chargeId, 'delete', async (tx, charge) => {
      // Só o que foi achado por nós, e nunca a que vale.
      const known = (await this.leftoversOf(tx, scope, [charge.id])).find((leftover) => leftover.providerChargeId === input.leftoverId);
      if (!known || isRecorded(charge, input.leftoverId)) throw new ChargeError('CHARGE_LEFTOVER_NOT_FOUND', { chargeId: charge.id });
      if (known.state === 'paga') throw new ChargeError('CHARGE_LEFTOVER_PAID', { chargeId: charge.id });
      return this.queue(tx, context, scope, { kind: 'cobranca_consultar', recordId: charge.id, sendKey, request: { reason: input.reason.slice(0, 500) } }, askedAt);
    });
    if (turn) await this.deliverLeftover(context, scope, turn);
    else if (!currentRecordGuard()) throw new ChargeError('CHARGE_SEND_IN_PROGRESS', { chargeId: input.chargeId });
    return this.get(context, scope, input.chargeId);
  }

  /** Com a vez: pergunta ao provedor o que ela é agora, e só então cancela. */
  private async deliverLeftover(context: ChargeContext, scope: FinanceScope, turn: Turn): Promise<void> {
    if (this.late(turn)) throw new ChargeError('CHARGE_SEND_IN_PROGRESS', { chargeId: turn.recordId });
    const providerChargeId = turn.sendKey.slice(LEFTOVER_KEY.length);
    const stop = async (outcome: OutsideOutcome, error: unknown): Promise<never> => {
      await this.tx(scope, (tx) => this.repo.sends.finish(tx, scope, turn, outcome));
      throw error;
    };
    let reason: string;
    try {
      reason = (JSON.parse(this.seal.decrypt(turn.request!, this.sealOf(scope, turn.kind, turn.id))) as CancelRequest).reason;
    } catch (error) {
      return stop({ state: 'incerto', code: 'OUTSIDE_SEND_UNREADABLE' }, error);
    }
    const charge = await this.tx(scope, (tx) => this.repo.findById(tx, scope, turn.recordId));
    if (!charge || isRecorded(charge, providerChargeId)) return stop({ state: 'enviado' }, new ChargeError('CHARGE_LEFTOVER_NOT_FOUND', { chargeId: turn.recordId }));
    let found: ProviderCharge;
    try {
      const resolved = await this.resolveFor(scope, charge);
      try {
        found = await resolved.provider.getCharge(providerChargeId);
        if (found.reference === charge.id && found.status === 'ativa') await resolved.provider.cancelCharge(providerChargeId);
      } finally {
        await resolved.release().catch(() => undefined);
      }
    } catch (error) {
      const { code, uncertain } = providerMessage(error);
      return stop(uncertain ? this.again(turn, code) : { state: 'nao_saiu', code }, wrapProviderError(error));
    }
    if (found.reference !== charge.id) return stop({ state: 'enviado' }, new ChargeError('CHARGE_LEFTOVER_NOT_FOUND', { chargeId: charge.id }));
    if (found.status === 'paga') return stop({ state: 'incerto', code: LEFTOVER_PAID }, new ChargeError('CHARGE_LEFTOVER_PAID', { chargeId: charge.id }));
    await this.tx(scope, async (tx) => {
      if (!await this.repo.sends.finish(tx, scope, turn, { state: 'enviado' })) throw new ChargeError('CHARGE_SEND_IN_PROGRESS', { chargeId: charge.id });
      await context.audit({ action: 'charge.leftover_cancelled', resource: 'charges', recordId: charge.id, summary: 'Segunda cobrança da mesma parcela cancelada no provedor',
        after: { providerChargeId, reason } }, tx);
    });
  }

  /* ---------------------------------------------------------------------------------- reemitir */

  async reissue(context: ChargeContext, scope: FinanceScope, input: { chargeId: string; dueDate: string; idempotencyKey: string }): Promise<{ charge: ChargeView; replayed: boolean }> {
    const { charge, installment } = await this.loadAuthorized(context, scope, input.chargeId, 'edit');
    const attempt = { installmentId: charge.installmentId, kind: charge.kind, maxInstallments: null, idempotencyKey: input.idempotencyKey,
      replacesChargeId: charge.id, dueDateOverride: input.dueDate, auditAction: 'charge.reissue' as const };
    const replay = await this.replay(context, scope, attempt);
    if (replay) return replay;
    if (charge.kind === 'cartao_link' || charge.kind === 'pix_automatico' || charge.status === 'paga' || charge.status === 'criando') {
      throw new ChargeError('CHARGE_NOT_REISSUABLE');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(input.dueDate) || input.dueDate < businessToday(this.now(), installment.timeZone ?? DEFAULT_BUSINESS_TIME_ZONE)) throw new ChargeError('CHARGE_REISSUE_DATE_INVALID');
    if (charge.status !== 'ativa') return this.createAttempt(context, scope, attempt);
    // O que impediria a nova é conferido antes de cancelar a antiga.
    assertChargeable(installment);
    this.draft(installment, charge.kind, input.dueDate);
    const resolved = await this.options.router.resolve(scope, charge.kind, { chargePublicUrl: this.publicUrlOf(this.attemptId(context, scope, input.idempotencyKey)) });
    try {
      const done = await this.cancelLoaded(context, scope, charge, { reason: `Reemitida com vencimento em ${input.dueDate}.`, reissue: { dueDate: input.dueDate, idempotencyKey: input.idempotencyKey } }, resolved);
      if (done.created) return { charge: this.view(done.created), replayed: false };
      if (done.queued) return { charge: this.cancelView(context, done, 'reemitir'), replayed: false };
      const again = await this.replay(context, scope, attempt);
      if (again) return again;
      throw new ChargeError('CHARGE_SEND_IN_PROGRESS', { chargeId: charge.id });
    } finally {
      await resolved.release().catch(() => undefined);
    }
  }

  /* ---------------------------------------------------------------------------------- atualizar */

  /**
   * Consulta o provedor. Expirada/cancelada lá → grava; 'paga' NÃO é gravada aqui (a baixa e a
   * cobrança paga vão juntas na E5): a resposta traz `providerStatus` para quem chamou decidir. A tela pergunta na hora
   * (perguntar de novo não muda nada no provedor); a ação de uma IA põe a pergunta na fila.
   */
  async refresh(context: ChargeContext, scope: FinanceScope, chargeId: string): Promise<ChargeView> {
    const view = await this.refreshOne(context, scope, chargeId);
    // A ação de uma IA não procura: a rotina procura por ela.
    if (!currentRecordGuard()) await this.sweepLeftovers(context, scope, { installmentId: view.installmentId });
    return { ...view, leftovers: await this.tx(scope, (tx) => this.leftoversOfInstallment(tx, scope, view.installmentId)) };
  }

  private async refreshOne(context: ChargeContext, scope: FinanceScope, chargeId: string): Promise<ChargeView> {
    const { charge, installment } = await this.loadAuthorized(context, scope, chargeId, 'view');
    if (charge.status === 'criando') {
      const current = await this.isStale(scope, charge) ? await this.dispatch(context, scope, charge) : charge;
      // Ainda em conferência: a resposta diz a hora da próxima.
      return current.status === 'criando' ? this.get(context, scope, chargeId) : this.view(current);
    }
    if (charge.status === 'falhou' && charge.outcomeUncertain && !currentRecordGuard()) {
      // "Conferir no banco": se a tentativa existe lá, é cancelada. Por isso pede a permissão de gerar.
      context.authorize(installment, 'create');
      const paid = await this.settleUncertain(context, scope, charge).then(() => false, (error: unknown) => {
        if (error instanceof ChargeError && error.code === 'CHARGE_PAID_IN_REVIEW') return true;
        throw error;
      });
      return { ...await this.get(context, scope, chargeId), ...(paid ? { providerStatus: 'paga' as const } : {}) };
    }
    if (charge.status === 'falhou') return this.get(context, scope, chargeId);
    if (charge.providerChargeId === null || charge.status !== 'ativa') return this.view(charge);
    if (currentRecordGuard()) {
      await this.tx(scope, (tx) => this.queue(tx, context, scope, { kind: 'cobranca_consultar', recordId: charge.id, sendKey: 'consultar' }, Date.now()));
      return this.view(charge);
    }
    return this.look(context, scope, charge);
  }

  /** Com a vez: pergunta e grava o que mudou. */
  private async deliverLook(context: ChargeContext, scope: FinanceScope, turn: Turn): Promise<ChargeRecord | null> {
    const charge = await this.tx(scope, (tx) => this.repo.findById(tx, scope, turn.recordId));
    let outcome: OutsideOutcome = { state: 'enviado' };
    let failure: unknown;
    if (charge?.status === 'ativa' && charge.providerChargeId !== null) {
      await this.look(context, scope, charge).catch((error: unknown) => {
        failure = error;
        const code = error instanceof ChargeError ? String(error.details.providerCode ?? error.code) : 'OUTSIDE_SEND_FAILED';
        outcome = DEFINITIVE_CODES.has(code) ? { state: 'nao_saiu', code } : this.again(turn, code);
      });
    }
    await this.tx(scope, (tx) => this.repo.sends.finish(tx, scope, turn, outcome));
    if (failure !== undefined) throw failure;
    return charge;
  }

  private async look(context: ChargeContext, scope: FinanceScope, charge: ChargeRecord): Promise<ChargeView> {
    const chargeId = charge.providerChargeId!;
    const resolved = await this.resolveFor(scope, charge).catch((error: unknown) => Promise.reject(wrapProviderError(error)));
    let found: ProviderCharge;
    try {
      found = await resolved.provider.getCharge(chargeId);
    } catch (error) {
      throw wrapProviderError(error);
    } finally {
      await resolved.release().catch(() => undefined);
    }
    let current = charge;
    if (found.status === 'expirada' || found.status === 'cancelada') {
      const status = found.status;
      const updated = await this.tx(scope, async (tx) => {
        const done = await this.repo.update(tx, scope, charge.id, 'ativa', {
          status, updatedBy: context.actorId,
          ...(status === 'cancelada' ? { cancelReason: 'Cancelada no provedor.', cancelledAt: this.now().toISOString(), cancelledBy: SYSTEM_ACTOR } : {}),
        });
        if (done) {
          await context.audit({ action: status === 'cancelada' ? 'charge.cancel' : 'charge.expire', resource: 'charges', recordId: charge.id,
            summary: status === 'cancelada' ? 'Cobrança cancelada no provedor' : 'Cobrança expirou no provedor', before: { status: 'ativa' }, after: { status } }, tx);
        }
        return done;
      });
      current = updated ?? current;
    }
    return {
      ...this.view(current), providerStatus: found.status,
      ...(found.paidCents !== undefined ? { providerPaidCents: found.paidCents } : {}),
      ...(found.paidAt !== undefined ? { providerPaidAt: found.paidAt } : {}),
    };
  }

  /* ---------------------------------------------------------------------------------- página pública */

  /**
   * F3-FIX11: `markViewed` (a rota decide: navegador de verdade, não robô de pré-visualização de link) grava a PRIMEIRA
   * abertura — só a hora, uma vez, sem nada da pessoa. Cobrança indisponível (404) não marca.
   */
  async publicView(token: string, options: { markViewed?: boolean } = {}): Promise<PublicChargeView | null> {
    if (typeof token !== 'string' || !CHARGE_PUBLIC_TOKEN_PATTERN.test(token)) return null;
    const hash = chargeTokenHash(token);
    const scope = await this.options.backend.publicScope.resolvePublicScope(hash);
    if (!scope) return null;
    return this.tx(scope, async (tx) => {
      const charge = await this.repo.findByTokenHash(tx, scope, hash);
      if (!charge) return null;
      const view = toPublicChargeView(charge, await this.repo.companyName(tx, scope), this.now());
      if (view && options.markViewed === true && charge.viewedAt === null) await this.repo.markViewed(tx, scope, charge.id);
      return view;
    });
  }
}

/** Este id do provedor é o da própria cobrança, viva ou paga aqui. */
const isRecorded = (charge: ChargeRecord, providerChargeId: string): boolean => charge.providerChargeId === providerChargeId && charge.status !== 'falhou';

const isChargeable = (installment: ChargeInstallmentContext): boolean => installment.direction === 'receber' && installment.documentStatus === 'ativo'
  && (installment.status === 'aberta' || installment.status === 'parcial') && installment.amountCents - installment.paidCents > 0;

function assertChargeable(installment: ChargeInstallmentContext): void {
  if (!isChargeable(installment)) {
    throw new ChargeError('INSTALLMENT_NOT_CHARGEABLE', { status: installment.status, direction: installment.direction });
  }
}

function providerPatch(charge: ProviderCharge, actorId: string): ChargePatch {
  const patch: ChargePatch = { providerChargeId: charge.providerChargeId, updatedBy: actorId };
  if (charge.txid) patch.txid = charge.txid.slice(0, 35);
  if (charge.pixCopiaECola) patch.pixCopiaECola = charge.pixCopiaECola.slice(0, 1000);
  if (charge.linhaDigitavel) patch.linhaDigitavel = charge.linhaDigitavel.slice(0, 60);
  if (charge.barcode) patch.barcode = charge.barcode.slice(0, 60);
  if (charge.checkoutUrl) patch.checkoutUrl = charge.checkoutUrl.slice(0, 2048);
  return patch;
}
