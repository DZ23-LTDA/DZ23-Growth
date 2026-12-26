import { createHash, hkdfSync, randomUUID } from 'node:crypto';

import { InboxError } from '../inbox/inbox.types.js';
import { deterministicUuid } from '../../../shared/src/deterministic-id.js';
import { DEFAULT_BUSINESS_TIME_ZONE, businessToday, localTimeOf, zonedInstant } from '../../../shared/src/business-date.js';
import { businessTimeZoneOf } from '../companies/business-time-zone.js';
import { assertCanPrepare } from '../database/read-only.js';
import { formatBRL } from '../../../shared/src/money.js';
import { NOTHING_SAVED, whoChanged } from '../database/row-version.js';
import { chargePublicToken, chargePublicUrl } from '../payments/charges/public-charge.js';
import { channelErrorCode, DUNNING_CHANNELS, normalizeBrazilPhone, normalizeEmail } from './channels/channel.port.js';
import { DEFAULT_POLICY_STEPS, DUNNING_MAX_ATTEMPTS, DUNNING_UUID } from './dunning.repository.js';
import { DUNNING_TEMPLATE_KEYS, renderDunningTemplate, whatsappTemplateParams } from './templates.js';

import type { AuditEvent } from '../audit-trail/index.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type { ChannelResolution, DunningChannel, DunningChannelResolver, DunningSkipReason } from './channels/channel.port.js';
import type {
  DunningInstallmentState,
  DunningMessageFilter,
  DunningMessageRecord,
  DunningMessageStatus,
  DunningPartyContact,
  DunningPolicyPatch,
  DunningPolicyRecord,
  DunningRepository,
  DunningStepChanges,
  DunningStepRecord,
  DunningVisibility,
  NewDunningMessage,
  PartyDunningPrefs,
} from './dunning.repository.js';
import type { DunningTemplateKey, DunningTemplateVars } from './templates.js';
import type { DunningWhatsappQueue } from './whatsapp-queue.js';

/**
 * F3-E7: régua de cobrança por e-mail, SMS e WhatsApp.
 *
 * PLANEJAR (`plan`, na transação de quem chama): para cada passo da política padrão ativa, as parcelas A
 * RECEBER abertas ou parciais, de título ativo, não pausadas e com cliente, cujo dia do passo (vencimento +
 * dias do passo) é hoje ou ontem (ontem: rotina que ficou parada um dia) ganham UMA linha por canal do passo,
 * 'agendada' para a abertura da janela daquele dia. Id por HKDF (parcela, passo, canal) + único no banco:
 * rodar de novo (ou em duas instâncias) não duplica. Passos de dias passados NÃO são planejados (ligar a régua
 * não dispara lembretes velhos).
 *
 * ENVIAR (`send`): TUDO é conferido na hora, não só ao planejar:
 *   - janela: 8h–20h de Brasília (ou a da política, sempre dentro disso), segunda a sábado (domingo só se a
 *     política permitir); fora → reagenda para a próxima abertura e NÃO envia;
 *   - parcela aberta/parcial, título ativo, a receber, sem baixa nova desde o planejamento (pago, pago em
 *     parte ou estornado depois de planejar → 'cancelada'); pausada → 'pulada' (cobranca_pausada);
 *   - passo tirado da política ou canal tirado do passo → 'cancelada';
 *   - cliente: pediu para não receber → 'pulada'; canal fora da lista dele → 'pulada'; canal sem provedor →
 *     'pulada' (sem erro); sem contato do canal → 'pulada'; WhatsApp sem modelo aprovado → 'pulada';
 *   - no máximo 1 mensagem por cliente por canal por dia: as parcelas do cliente no mesmo canal viram UM
 *     despacho (`fin_dunning_dispatches`, índice único parcial por cliente/canal/dia). Dia já usado → reagenda
 *     para o dia seguinte;
 *   - o provedor falhou → 'falhou' e nova tentativa no próximo ciclo, até 3; resultado INCERTO (sem resposta,
 *     5xx) → o dia fica gasto (pode ter saído) e a nova tentativa vai para o dia seguinte;
 *   - o valor é sempre o aberto da parcela (total − pago): a régua nunca cobra valor diferente do título.
 * O provedor é chamado FORA da transação (tx1 reserva o despacho; tx2 grava o resultado). Despacho parado
 * em 'enviando' há 10 min (processo caiu) vira 'incerta'. O corpo enviado NÃO é guardado: só o SHA-256.
 * Trilha `dunning.*` na transação de cada mudança.
 *
 * F7-B7 (R-F7-47): o WhatsApp não tem provedor aqui. A reserva do dia e a mensagem na fila do atendimento são a mesma transação; o
 * despacho fica 'enviando' enquanto espera (sem prazo de 10 min: quem sabe do resultado é a fila), e `settle` traz o resultado.
 *
 * F3-FIX5:
 *   - logo ANTES de chamar o provedor (depois da reserva e da montagem do texto), uma transação curta relê o
 *     pedido de saída, os canais do cliente e a parcela (pausa, pagamento, título). Mudou → o despacho vira
 *     'falhou' (ENVIO_CANCELADO_ANTES_DO_PROVEDOR, o dia NÃO fica gasto) e nada sai: saída/canal → 'pulada';
 *     pausada → 'pulada'; paga/encerrada → 'cancelada'; o resto do grupo volta a 'agendada' (o próximo ciclo
 *     monta o texto de novo). Sobra a janela de milissegundos entre essa releitura e a chamada (inevitável sem
 *     segurar a transação durante a chamada externa);
 *   - forma de sair em TODOS os canais: e-mail com o link; SMS com "Sair: <link>" (o mesmo token do e-mail);
 *     WhatsApp só manda MODELO aprovado (5 variáveis, nenhuma para link): o texto aprovado deve trazer a
 *     instrução `WHATSAPP_OPT_OUT_INSTRUCTION` (ou um botão de resposta rápida "SAIR"), e a resposta "SAIR" à
 *     mensagem (o provedor manda o id da nossa mensagem no contexto) descadastra o cliente (`optOutByReply`).
 *     "SAIR" mandado sem responder à mensagem (sem contexto) não é reconhecido: limitação registrada.
 */
export const DUNNING_SYSTEM_ACTOR = 'sistema:regua-cobranca';
export const DUNNING_OPT_OUT_ACTOR = 'cliente:link';
export const DUNNING_MESSAGE_ID_INFO = 'dz23:f3:dunning-message:v1';
export const DUNNING_OPT_OUT_TOKEN_INFO = 'dz23:dunning-opt-out-token:v1';
export const DUNNING_OPT_OUT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
/** F3-FIX5: quem descadastrou pela resposta "SAIR" no WhatsApp. */
export const DUNNING_REPLY_ACTOR = 'cliente:resposta';
/** F3-FIX5: instrução que o modelo aprovado do WhatsApp deve trazer (o modelo não tem variável para link). */
export const WHATSAPP_OPT_OUT_INSTRUCTION = 'Para não receber mais estes lembretes, responda SAIR.';
/** Erro gravado no despacho que não chegou ao provedor porque algo mudou na releitura (o dia não fica gasto). */
export const DUNNING_CANCELLED_BEFORE_SEND = 'ENVIO_CANCELADO_ANTES_DO_PROVEDOR';
export const DEFAULT_DUNNING_STEPS = DEFAULT_POLICY_STEPS;
/** Janela máxima (decisão 7 do plano): a política só pode estreitar. */
export const DUNNING_WINDOW_MIN = '08:00';
export const DUNNING_WINDOW_MAX = '20:00';
const STALE_DISPATCH_MS = 10 * 60_000;
const SEND_BATCH = 500;
const MAX_STEPS = 10;

/* ------------------------------------------------------------------------------------------------
 * Janela e datas — F3-FUSO: no relógio da EMPRESA (fuso IANA; padrão America/Sao_Paulo)
 * ---------------------------------------------------------------------------------------------- */

export type DunningWindow = { quietStart: string; quietEnd: string; allowSunday: boolean };

function localParts(instant: Date, timeZone: string): { date: string; minutes: number; weekday: number } {
  const local = localTimeOf(instant, timeZone);
  return { date: local.date, minutes: local.hour * 60 + local.minute, weekday: local.weekday };
}

export function minutesOf(time: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(time);
  if (!match) throw new DunningError('DUNNING_POLICY_INVALID', { field: 'horario' });
  return Number(match[1]) * 60 + Number(match[2]);
}

export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Instante do dia `date` às `minutes` no relógio de Brasília (o padrão). Use `zonedInstant` com o fuso da empresa. */
export function saoPauloInstant(date: string, minutes: number): Date {
  return zonedInstant(date, minutes, DEFAULT_BUSINESS_TIME_ZONE);
}

const dayAllowed = (weekday: number, window: DunningWindow) => weekday !== 0 || window.allowSunday;

export function isInsideWindow(now: Date, window: DunningWindow, timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): boolean {
  const parts = localParts(now, timeZone);
  return dayAllowed(parts.weekday, window) && parts.minutes >= minutesOf(window.quietStart) && parts.minutes < minutesOf(window.quietEnd);
}

/** A próxima abertura da janela a partir de `now` no relógio da empresa (o próprio `now` se já está dentro). */
export function nextWindowStart(now: Date, window: DunningWindow, timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): Date {
  if (isInsideWindow(now, window, timeZone)) return now;
  const parts = localParts(now, timeZone);
  const start = minutesOf(window.quietStart);
  if (parts.minutes < start && dayAllowed(parts.weekday, window)) return zonedInstant(parts.date, start, timeZone);
  for (let offset = 1; offset <= 8; offset += 1) {
    if (dayAllowed((parts.weekday + offset) % 7, window)) return zonedInstant(addDays(parts.date, offset), start, timeZone);
  }
  return zonedInstant(addDays(parts.date, 1), start, timeZone);
}

/** A abertura da janela no dia seguinte (ou no próximo dia permitido). */
export function nextDayWindowStart(now: Date, window: DunningWindow, timeZone: string): Date {
  return nextWindowStart(zonedInstant(addDays(localParts(now, timeZone).date, 1), 0, timeZone), window, timeZone);
}

export function formatDateBr(date: string): string {
  const [year, month, day] = date.split('-');
  return `${day}/${month}/${year}`;
}

/* ------------------------------------------------------------------------------------------------
 * Token do "não quero mais receber" (um por cliente; o banco guarda só o SHA-256)
 * ---------------------------------------------------------------------------------------------- */

export function dunningOptOutToken(secret: string, partyId: string): string {
  if (Buffer.byteLength(secret, 'utf8') < 32) throw new Error('DUNNING_OPT_OUT_SECRET_WEAK');
  return Buffer.from(hkdfSync('sha256', secret, partyId.toLowerCase(), DUNNING_OPT_OUT_TOKEN_INFO, 32)).toString('base64url');
}

export function dunningTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function dunningOptOutUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/u, '')}/cobranca/sair/${token}`;
}

export function dunningMessageId(installmentId: string, stepId: string, channel: DunningChannel): string {
  return deterministicUuid(DUNNING_MESSAGE_ID_INFO, [installmentId.toLowerCase(), stepId.toLowerCase(), channel]);
}

/* ------------------------------------------------------------------------------------------------
 * Erros, contexto e visão
 * ---------------------------------------------------------------------------------------------- */

export type DunningErrorCode = 'DUNNING_INSTALLMENT_NOT_FOUND' | 'DUNNING_PARTY_NOT_FOUND' | 'DUNNING_INSTALLMENT_NOT_OPEN' | 'DUNNING_POLICY_INVALID' | 'DUNNING_POLICY_CHANGED' | 'DUNNING_OPT_OUT_NOT_FOUND';

const ERRORS: Record<DunningErrorCode, { status: number; message: string }> = {
  DUNNING_INSTALLMENT_NOT_FOUND: { status: 404, message: 'Parcela a receber não encontrada nesta empresa.' },
  DUNNING_PARTY_NOT_FOUND: { status: 404, message: 'Cliente não encontrado nesta empresa.' },
  DUNNING_INSTALLMENT_NOT_OPEN: { status: 409, message: 'Só parcela aberta ou paga em parte pausa ou retoma a régua.' },
  DUNNING_POLICY_INVALID: { status: 422, message: 'Régua inválida: confira os passos (de −30 a 120 dias, sem dia repetido, ao menos um canal) e o horário (dentro de 8h–20h, início antes do fim).' },
  DUNNING_POLICY_CHANGED: { status: 409, message: `A régua mudou depois que você abriu a tela. ${NOTHING_SAVED}` },
  DUNNING_OPT_OUT_NOT_FOUND: { status: 404, message: 'Link inválido ou expirado.' },
};

export class DunningError extends Error {
  readonly statusCode: number;
  readonly expose = true;

  constructor(readonly code: DunningErrorCode, readonly details: Record<string, unknown> = {}, message?: string) {
    super(message ?? ERRORS[code].message);
    this.statusCode = ERRORS[code].status;
    this.name = 'DunningError';
  }
}

export type DunningAccessAction = 'view' | 'edit';

export interface DunningContext {
  actorId: string;
  /** Grava o evento da trilha na transação (falhou → nada fica gravado). */
  audit: (event: Omit<AuditEvent, 'scope'>, transaction: unknown) => Promise<void>;
  /** Parcela: "só os seus", centro de custo e conta do perfil; lança se negar (404 fora do escopo). */
  authorizeInstallment: (installment: DunningInstallmentState, action: DunningAccessAction) => void;
  /** Cliente: "só os seus" do cadastro; lança se negar. */
  authorizeParty: (party: DunningPartyContact) => void;
}

/** Trilha do sistema (rotina e link público), na transação de quem chama. */
export type DunningSystemAudit = (scope: FinanceScope, event: Omit<AuditEvent, 'scope'>, transaction: unknown) => Promise<void>;

export interface DunningBackend<Tx = unknown> {
  repository: DunningRepository<Tx>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

export interface DunningServiceDeps<Tx = unknown> {
  backend: DunningBackend<Tx>;
  channels: DunningChannelResolver;
  /** Segredo dos tokens públicos (o mesmo da E1: JWT_SECRET). */
  tokenSecret: string;
  /** Raiz pública do app (APP_PUBLIC_URL). */
  publicBaseUrl: string;
  systemAudit: DunningSystemAudit;
  /** F7-A3: a política de mensagens (consentimento, saída e modelo). `null` = pode; senão, o motivo de pular só o WhatsApp. */
  whatsappPolicy: (tx: Tx, scope: FinanceScope, message: { partyId: string; phone: string; template: { name: string; language: string; params: readonly string[] } }) => Promise<DunningSkipReason | null>;
  /** F7-B7: a fila única. Sem ela, o WhatsApp é pulado (as rotas não enviam). */
  whatsappQueue?: DunningWhatsappQueue<Tx>;
  now?: () => Date;
  newId?: () => string;
  /** F3-FIX5: falha inesperada de um grupo vira aviso com código (sem telefone, e-mail, nome ou texto). */
  logger?: { warn(payload: Record<string, unknown>, message: string): void };
}

export interface DunningStepInput { offsetDays: number; channels: DunningChannel[]; templateKey: DunningTemplateKey; attachCharge: boolean }
export interface DunningPolicyInput extends DunningPolicyPatch { steps?: DunningStepInput[] }

export interface DunningMessageView {
  id: string;
  installmentId: string;
  channel: DunningChannel;
  status: DunningMessageStatus;
  scheduledFor: string;
  sentAt: string | null;
  provider: string | null;
  skipReason: string | null;
  errorCode: string | null;
  attempts: number;
  offsetDays: number;
  templateKey: DunningTemplateKey;
}

/** `queued`: mensagens de WhatsApp postas na fila agora (ainda não enviadas). */
export type DunningSendReport = { sent: number; queued: number; skipped: number; failed: number };

function messageView(row: DunningMessageRecord): DunningMessageView {
  return {
    id: row.id, installmentId: row.installmentId, channel: row.channel, status: row.status, scheduledFor: row.scheduledFor, sentAt: row.sentAt, provider: row.provider,
    skipReason: row.skipReason, errorCode: row.errorCode, attempts: row.attempts, offsetDays: row.offsetDays, templateKey: row.templateKey,
  };
}

function policyView(policy: DunningPolicyRecord) {
  return { ...policy, steps: policy.steps.map((step) => ({ ...step, channels: [...step.channels] })) };
}

function policyAudit(policy: DunningPolicyRecord): Record<string, unknown> {
  const { version: _version, ...rest } = policyView(policy);
  return rest;
}

function policyChanged(current: DunningPolicyRecord, actorId: string): DunningError {
  const { changedBy, who } = whoChanged(current.updatedBy ?? undefined, actorId, { feminine: true });
  const stepCount = current.steps.length;
  return new DunningError('DUNNING_POLICY_CHANGED', { changedBy, current: { version: current.version, active: current.active, stepCount } },
    `A régua de cobrança mudou depois que você abriu a tela (${who}). Agora ela está ${current.active ? 'ligada' : 'desligada'}, com ${stepCount} ${stepCount === 1 ? 'passo' : 'passos'}. ${NOTHING_SAVED}`);
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

type Outcome = DunningSendReport;
/** Recusa da fila ou da política (4xx). Falha interna não entra: sobe, e a mensagem fica como estava. */
const queueRefusal = (error: unknown): string | null => (error instanceof InboxError && error.statusCode < 500 && /^[A-Z0-9_]{2,80}$/u.test(error.code) ? error.code : null);
const QUEUE_SKIPS: Readonly<Record<string, DunningSkipReason>> = {
  MESSAGING_OPTED_OUT: 'cliente_optou_por_nao_receber', MESSAGING_CONSENT_REQUIRED: 'whatsapp_sem_consentimento', MESSAGING_TEMPLATE_NOT_APPROVED: 'whatsapp_sem_modelo_aprovado',
};
/** Recusa que encerra a mensagem com motivo; as outras são falha. */
export const queueSkipReason = (code: string): DunningSkipReason | null => (Object.hasOwn(QUEUE_SKIPS, code) ? QUEUE_SKIPS[code]! : null);

export class DunningService<Tx = unknown> {
  private readonly clock: () => Date;
  private readonly newId: () => string;

  constructor(private readonly deps: DunningServiceDeps<Tx>) {
    if (Buffer.byteLength(deps.tokenSecret, 'utf8') < 32) throw new Error('DUNNING_TOKEN_SECRET_WEAK');
    this.clock = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
  }

  private get repository(): DunningRepository<Tx> {
    return this.deps.backend.repository;
  }

  private tx<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.deps.backend.transaction(scope, work);
  }

  /** Política padrão da empresa (cria os padrões se a empresa ainda não tiver). */
  async policyFor(tx: Tx, scope: FinanceScope, options: { lock?: boolean } = {}): Promise<DunningPolicyRecord> {
    const found = await this.repository.defaultPolicy(tx, scope, options);
    if (found) return found;
    assertCanPrepare();
    await this.repository.provisionDefaults(tx, scope);
    const created = await this.repository.defaultPolicy(tx, scope, options);
    if (!created) throw new Error('DUNNING_POLICY_MISSING');
    return created;
  }

  /* --- planejar ------------------------------------------------------------------------------- */

  async plan(tx: Tx, scope: FinanceScope, now: Date): Promise<number> {
    const policy = await this.policyFor(tx, scope);
    if (!policy.active) return 0;
    // F3-FUSO: o dia e a abertura da janela são os do relógio da empresa.
    const timeZone = await businessTimeZoneOf(this.repository, tx, scope);
    const today = businessToday(now, timeZone);
    const yesterday = addDays(today, -1);
    const start = minutesOf(policy.quietStart);
    const rows: NewDunningMessage[] = [];
    for (const step of policy.steps) {
      const candidates = await this.repository.planCandidates(tx, scope, addDays(yesterday, -step.offsetDays), addDays(today, -step.offsetDays));
      for (const candidate of candidates) {
        const target = addDays(candidate.dueDate, step.offsetDays);
        const opening = zonedInstant(target, start, timeZone);
        const scheduledFor = (opening.getTime() > now.getTime() ? opening : now).toISOString();
        for (const channel of step.channels) {
          rows.push({ id: dunningMessageId(candidate.installmentId, step.id, channel), installmentId: candidate.installmentId, stepId: step.id,
            partyId: candidate.partyId, channel, scheduledFor, createdBy: DUNNING_SYSTEM_ACTOR });
        }
      }
    }
    if (rows.length === 0) return 0;
    const inserted = await this.repository.insertMessages(tx, scope, rows);
    if (inserted > 0) {
      await this.deps.systemAudit(scope, { action: 'dunning.message.scheduled', resource: 'fin_dunning_messages', actorKind: 'system', actorId: DUNNING_SYSTEM_ACTOR,
        summary: `${inserted} mensagem(ns) da régua agendada(s)`, after: { count: inserted, date: today } }, tx);
    }
    return inserted;
  }

  /* --- enviar --------------------------------------------------------------------------------- */

  async send(scope: FinanceScope, now: Date): Promise<DunningSendReport> {
    const report: Outcome = { sent: 0, queued: 0, skipped: 0, failed: 0 };
    const nowIso = now.toISOString();
    const { policy, due, timeZone } = await this.tx(scope, async (tx) => {
      const current = await this.policyFor(tx, scope);
      const zone = await businessTimeZoneOf(this.repository, tx, scope);
      await this.expireStale(tx, scope, current, now, zone);
      await this.deps.whatsappQueue?.settle(tx, scope, now);
      return { policy: current, due: await this.repository.dueMessages(tx, scope, nowIso, SEND_BATCH), timeZone: zone };
    });
    if (due.length === 0) return report;
    if (!policy.active) {
      report.skipped += await this.tx(scope, (tx) => this.markSkipped(tx, scope, due, 'regua_desligada'));
      return report;
    }
    if (!isInsideWindow(now, policy, timeZone)) {
      const next = nextWindowStart(now, policy, timeZone).toISOString();
      await this.tx(scope, (tx) => this.repository.updateMessages(tx, scope, due.map((row) => row.id), ['agendada', 'falhou'],
        { scheduledFor: next, updatedBy: DUNNING_SYSTEM_ACTOR }));
      return report;
    }
    const groups = new Map<string, DunningMessageRecord[]>();
    for (const row of due) {
      const key = `${row.partyId}\u0000${row.channel}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const resolutions = new Map<DunningChannel, ChannelResolution>();
    for (const channel of DUNNING_CHANNELS) {
      if (!due.some((row) => row.channel === channel)) continue;
      resolutions.set(channel, await this.deps.channels.resolve(scope, channel).catch((): ChannelResolution => ({ skip: 'canal_sem_provedor' })));
    }
    for (const messages of groups.values()) {
      try {
        const outcome = await this.dispatchGroup(scope, policy, messages, resolutions.get(messages[0]!.channel)!, now, timeZone);
        report.sent += outcome.sent;
        report.queued += outcome.queued;
        report.skipped += outcome.skipped;
        report.failed += outcome.failed;
      } catch (error) {
        report.failed += messages.length;
        const code = (error as { code?: unknown } | null)?.code;
        this.deps.logger?.warn({
          event: 'dunning_dispatch_failed',
          channel: messages[0]!.channel,
          messages: messages.length,
          errorCode: typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'UNKNOWN_ERROR',
          errorType: error instanceof Error ? error.name : typeof error,
        }, 'A régua não conseguiu enviar um grupo de mensagens.');
      }
    }
    return report;
  }

  private async markSkipped(tx: Tx, scope: FinanceScope, rows: readonly DunningMessageRecord[], reason: DunningSkipReason): Promise<number> {
    if (rows.length === 0) return 0;
    return this.repository.updateMessages(tx, scope, rows.map((row) => row.id), ['agendada', 'falhou'], { status: 'pulada', skipReason: reason, updatedBy: DUNNING_SYSTEM_ACTOR });
  }

  private async markCancelled(tx: Tx, scope: FinanceScope, rows: readonly DunningMessageRecord[]): Promise<number> {
    if (rows.length === 0) return 0;
    return this.repository.updateMessages(tx, scope, rows.map((row) => row.id), ['agendada', 'falhou'], { status: 'cancelada', updatedBy: DUNNING_SYSTEM_ACTOR });
  }

  /** Despacho parado em 'enviando' (processo caiu) → 'incerta'; as mensagens dele falham e vão para o dia seguinte. */
  private async expireStale(tx: Tx, scope: FinanceScope, policy: DunningPolicyRecord, now: Date, timeZone: string): Promise<void> {
    const expired = await this.repository.expireStaleDispatches(tx, scope, new Date(now.getTime() - STALE_DISPATCH_MS).toISOString(), DUNNING_SYSTEM_ACTOR);
    if (expired.length === 0) return;
    const stuck = (await this.repository.messagesOfDispatches(tx, scope, expired)).filter((row) => row.status === 'agendada');
    if (stuck.length === 0) return;
    await this.repository.updateMessages(tx, scope, stuck.map((row) => row.id), ['agendada'], {
      status: 'falhou', errorCode: 'RESULTADO_INCERTO', incrementAttempts: true, scheduledFor: nextDayWindowStart(now, policy, timeZone).toISOString(), updatedBy: DUNNING_SYSTEM_ACTOR,
    });
  }

  /** Um cliente, um canal: confere tudo, reserva o dia, chama o provedor fora da transação e grava o resultado. */
  private async dispatchGroup(scope: FinanceScope, policy: DunningPolicyRecord, messages: DunningMessageRecord[], resolution: ChannelResolution, now: Date,
    timeZone: string): Promise<Outcome> {
    let outcome: Outcome = { sent: 0, queued: 0, skipped: 0, failed: 0 };
    let queueing: DunningMessageRecord[] = [];
    const partyId = messages[0]!.partyId;
    const channelKind = messages[0]!.channel;
    // F3-FUSO: o dia do despacho (um por cliente, canal e dia) é o dia da empresa.
    const today = businessToday(now, timeZone);
    const prepared = await this.tx(scope, async (tx) => {
      queueing = [];
      const states = new Map((await this.repository.installmentStates(tx, scope, messages.map((row) => row.installmentId))).map((state) => [state.installmentId, state]));
      const cancelled: DunningMessageRecord[] = [];
      const paused: DunningMessageRecord[] = [];
      const valid: Array<{ message: DunningMessageRecord; state: DunningInstallmentState }> = [];
      for (const message of messages) {
        const state = states.get(message.installmentId);
        const open = state && state.direction === 'receber' && state.documentStatus === 'ativo' && (state.status === 'aberta' || state.status === 'parcial');
        const settledAfter = state?.lastSettlementAt !== null && state?.lastSettlementAt !== undefined && state.lastSettlementAt > message.createdAt;
        if (!state || !open || settledAfter || message.stepRemoved || !message.stepChannels.includes(message.channel)) cancelled.push(message);
        else if (state.paused) paused.push(message);
        else valid.push({ message, state });
      }
      outcome.skipped += await this.markCancelled(tx, scope, cancelled);
      outcome.skipped += await this.markSkipped(tx, scope, paused, 'cobranca_pausada');
      if (valid.length === 0) return null;
      const validMessages = valid.map((item) => item.message);
      const contact = (await this.repository.partyContacts(tx, scope, [partyId]))[0];
      const skip = async (reason: DunningSkipReason) => {
        outcome.skipped += await this.markSkipped(tx, scope, validMessages, reason);
        return null;
      };
      if (!contact) return skip('sem_contato');
      if (contact.prefs?.optedOut) return skip('cliente_optou_por_nao_receber');
      if (contact.prefs?.channels && !contact.prefs.channels.includes(channelKind)) return skip('canal_nao_permitido');
      if ('skip' in resolution) return skip(resolution.skip);
      const queue = 'queue' in resolution ? this.deps.whatsappQueue : undefined;
      if ('queue' in resolution && !queue) return skip('canal_sem_provedor');
      const provider = 'queue' in resolution ? resolution.provider : resolution.channel.provider;
      const to = channelKind === 'email' ? normalizeEmail(contact.email) : normalizeBrazilPhone(contact.phone);
      if (!to) return skip('sem_contato');
      if (channelKind === 'whatsapp' && !policy.whatsappTemplateName) return skip('whatsapp_sem_modelo_aprovado');
      const content = await this.compose(tx, scope, policy, contact, channelKind, valid, today);
      // F7-A3: antes de reservar o dia. Quem não pode receber por WhatsApp segue pelos outros canais do passo.
      const refused = await this.whatsappRefusal(tx, scope, partyId, to, policy, content);
      if (refused) return skip(refused);

      const dispatchId = this.newId();
      const inboxMessageId = queue ? this.newId() : undefined;
      const reserved = await this.repository.reserveDispatch(tx, scope, { id: dispatchId, partyId, channel: channelKind, localDate: today,
        provider, attemptedAt: now.toISOString(), createdBy: DUNNING_SYSTEM_ACTOR, ...(inboxMessageId ? { inboxMessageId } : {}) });
      if (reserved === 'taken') {
        // Já houve mensagem (ou dúvida) hoje para este cliente neste canal: só amanhã.
        await this.repository.updateMessages(tx, scope, validMessages.map((row) => row.id), ['agendada', 'falhou'],
          { scheduledFor: nextDayWindowStart(now, policy, timeZone).toISOString(), updatedBy: DUNNING_SYSTEM_ACTOR });
        return null;
      }
      await this.repository.updateMessages(tx, scope, validMessages.map((row) => row.id), ['agendada', 'falhou'],
        { status: 'agendada', dispatchId, provider, updatedBy: DUNNING_SYSTEM_ACTOR });
      if (!('channel' in resolution)) {
        queueing = validMessages;
        await queue!.enqueue(tx, scope, { dispatchId, inboxMessageId: inboxMessageId!, partyId, partyName: contact.name, phone: to, body: content.body, at: now,
          template: { name: content.templateName!, language: policy.whatsappTemplateLanguage, params: content.templateParams! } });
        outcome.queued += validMessages.length;
        return null;
      }
      return { dispatchId, to, content, channel: resolution.channel, ids: validMessages.map((row) => row.id), installmentIds: valid.map((item) => item.state.installmentId),
        messages: validMessages };
    }).catch(async (error: unknown) => {
      const code = queueing.length > 0 ? queueRefusal(error) : null;
      if (!code) throw error;
      // A transação voltou inteira: o dia continua livre e nada ficou na conversa.
      outcome = { sent: 0, queued: 0, skipped: 0, failed: 0 };
      await this.tx(scope, (tx) => this.refusedByQueue(tx, scope, queueing, code, nextDayWindowStart(now, policy, timeZone), outcome));
      return null;
    });
    if (!prepared) return outcome;

    // F3-FIX5: releitura logo antes do provedor (saída, canais do cliente, pausa e pagamento da parcela).
    const blocked = await this.tx(scope, (tx) => this.recheckBeforeSend(tx, scope, prepared, channelKind, outcome, policy));
    if (blocked) return outcome;

    let providerMessageId: string | null = null;
    let failure: { code: string; kind: 'not_attempted' | 'rejected' | 'uncertain' } | null = null;
    try {
      providerMessageId = (await prepared.channel.send(scope, {
        to: prepared.to, body: prepared.content.body, idempotencyKey: prepared.dispatchId,
        ...(prepared.content.subject ? { subject: prepared.content.subject } : {}),
        ...(prepared.content.templateName ? { templateName: prepared.content.templateName, templateParams: prepared.content.templateParams,
          templateLanguage: policy.whatsappTemplateLanguage } : {}),
      })).providerMessageId;
    } catch (error) {
      failure = channelErrorCode(error);
    }

    await this.tx(scope, async (tx) => {
      const bodySha256 = sha256(prepared.content.body);
      if (providerMessageId !== null) {
        await this.repository.finishDispatch(tx, scope, prepared.dispatchId, { status: 'enviada', providerMessageId, bodySha256, updatedBy: DUNNING_SYSTEM_ACTOR });
        outcome.sent += await this.repository.updateMessages(tx, scope, prepared.ids, ['agendada'], {
          status: 'enviada', sentAt: now.toISOString(), providerMessageId, bodySha256, errorCode: null, incrementAttempts: true, updatedBy: DUNNING_SYSTEM_ACTOR,
        });
        await this.deps.systemAudit(scope, { action: 'dunning.message.sent', resource: 'fin_dunning_messages', recordId: prepared.ids[0]!, actorKind: 'system',
          actorId: DUNNING_SYSTEM_ACTOR, summary: `Régua: ${channelKind} enviado ao cliente (${prepared.ids.length} parcela(s))`,
          after: { channel: channelKind, provider: prepared.channel.provider, providerMessageId, dispatchId: prepared.dispatchId, installmentIds: prepared.installmentIds } }, tx);
        return;
      }
      const fail = failure!;
      const uncertain = fail.kind === 'uncertain';
      await this.repository.finishDispatch(tx, scope, prepared.dispatchId, { status: uncertain ? 'incerta' : 'falhou', errorCode: fail.code, bodySha256, updatedBy: DUNNING_SYSTEM_ACTOR });
      outcome.failed += await this.repository.updateMessages(tx, scope, prepared.ids, ['agendada'], {
        status: 'falhou', errorCode: fail.code, incrementAttempts: true, updatedBy: DUNNING_SYSTEM_ACTOR,
        // Pode ter saído: o dia está gasto; a próxima tentativa só amanhã.
        ...(uncertain ? { scheduledFor: nextDayWindowStart(now, policy, timeZone).toISOString() } : {}),
      });
      await this.deps.systemAudit(scope, { action: 'dunning.message.failed', resource: 'fin_dunning_messages', recordId: prepared.ids[0]!, actorKind: 'system',
        actorId: DUNNING_SYSTEM_ACTOR, summary: `Régua: o provedor de ${channelKind} falhou (${fail.code})`,
        after: { channel: channelKind, errorCode: fail.code, outcome: fail.kind, dispatchId: prepared.dispatchId, maxAttempts: DUNNING_MAX_ATTEMPTS } }, tx);
    });
    return outcome;
  }

  /** F7-B7: a fila recusou antes de gravar. Com motivo da política → pulada; outro motivo → falhou, e tenta no dia seguinte. */
  private async refusedByQueue(tx: Tx, scope: FinanceScope, messages: readonly DunningMessageRecord[], code: string, tomorrow: Date, outcome: Outcome): Promise<void> {
    const reason = queueSkipReason(code);
    if (reason) {
      outcome.skipped += await this.markSkipped(tx, scope, messages, reason);
      return;
    }
    outcome.failed += await this.repository.updateMessages(tx, scope, messages.map((row) => row.id), ['agendada', 'falhou'],
      { status: 'falhou', errorCode: code, incrementAttempts: true, scheduledFor: tomorrow.toISOString(), updatedBy: DUNNING_SYSTEM_ACTOR });
    await this.deps.systemAudit(scope, { action: 'dunning.message.failed', resource: 'fin_dunning_messages', recordId: messages[0]!.id, actorKind: 'system', actorId: DUNNING_SYSTEM_ACTOR,
      summary: `Régua: a fila recusou o whatsapp (${code})`, after: { channel: 'whatsapp', errorCode: code, outcome: 'rejected', maxAttempts: DUNNING_MAX_ATTEMPTS } }, tx);
  }

  /**
   * F3-FIX5: relê, na hora, o que pode ter mudado depois da reserva. Mudou algo → o despacho vira 'falhou' (o dia
   * não fica gasto), nada sai, e cada mensagem vai para o estado certo; devolve `true`.
   */
  private async recheckBeforeSend(tx: Tx, scope: FinanceScope, prepared: { dispatchId: string; messages: DunningMessageRecord[]; to: string; content: { templateName?: string; templateParams?: string[] } }, channel: DunningChannel,
    outcome: Outcome, policy: DunningPolicyRecord): Promise<boolean> {
    const partyId = prepared.messages[0]!.partyId;
    const contact = (await this.repository.partyContacts(tx, scope, [partyId]))[0];
    const states = new Map((await this.repository.installmentStates(tx, scope, prepared.messages.map((row) => row.installmentId))).map((state) => [state.installmentId, state]));
    const cancelled: DunningMessageRecord[] = [];
    const paused: DunningMessageRecord[] = [];
    for (const message of prepared.messages) {
      const state = states.get(message.installmentId);
      const open = state && state.direction === 'receber' && state.documentStatus === 'ativo' && (state.status === 'aberta' || state.status === 'parcial');
      const settledAfter = state?.lastSettlementAt !== null && state?.lastSettlementAt !== undefined && state.lastSettlementAt > message.createdAt;
      if (!state || !open || settledAfter) cancelled.push(message);
      else if (state.paused) paused.push(message);
    }
    const partyReason: DunningSkipReason | null = !contact ? 'sem_contato'
      : contact.prefs?.optedOut ? 'cliente_optou_por_nao_receber'
        : contact.prefs?.channels && !contact.prefs.channels.includes(channel) ? 'canal_nao_permitido'
          : await this.whatsappRefusal(tx, scope, partyId, prepared.to, policy, prepared.content);
    if (!partyReason && cancelled.length === 0 && paused.length === 0) return false;

    await this.repository.finishDispatch(tx, scope, prepared.dispatchId, { status: 'falhou', errorCode: DUNNING_CANCELLED_BEFORE_SEND, updatedBy: DUNNING_SYSTEM_ACTOR });
    if (partyReason) {
      outcome.skipped += await this.markSkipped(tx, scope, prepared.messages, partyReason);
    } else {
      outcome.skipped += await this.markCancelled(tx, scope, cancelled);
      outcome.skipped += await this.markSkipped(tx, scope, paused, 'cobranca_pausada');
      const changed = new Set([...cancelled, ...paused].map((row) => row.id));
      const rest = prepared.messages.filter((row) => !changed.has(row.id)).map((row) => row.id);
      // O texto mudaria (total e parcelas): volta para a fila e o próximo ciclo monta de novo.
      await this.repository.updateMessages(tx, scope, rest, ['agendada'], { dispatchId: null, provider: null, updatedBy: DUNNING_SYSTEM_ACTOR });
    }
    await this.deps.systemAudit(scope, { action: 'dunning.message.cancelled_before_send', resource: 'fin_dunning_messages', recordId: prepared.messages[0]!.id,
      actorKind: 'system', actorId: DUNNING_SYSTEM_ACTOR, summary: `Régua: ${channel} não enviado — mudou algo logo antes do envio`,
      after: { channel, dispatchId: prepared.dispatchId, reason: partyReason ?? (cancelled.length > 0 ? 'parcela_encerrada' : 'cobranca_pausada'),
        cancelled: cancelled.length, paused: paused.length } }, tx);
    return true;
  }

  /** F7-A3: só o WhatsApp manda modelo; nos outros canais não há o que perguntar. */
  private async whatsappRefusal(tx: Tx, scope: FinanceScope, partyId: string, phone: string, policy: DunningPolicyRecord,
    content: { templateName?: string; templateParams?: string[] }): Promise<DunningSkipReason | null> {
    if (!content.templateName) return null;
    return this.deps.whatsappPolicy(tx, scope, { partyId, phone, template: { name: content.templateName, language: policy.whatsappTemplateLanguage, params: content.templateParams ?? [] } });
  }

  /** Monta o texto do canal; grava o hash do token de saída (e-mail e SMS). Nada do texto sai daqui para log. */
  private async compose(tx: Tx, scope: FinanceScope, policy: DunningPolicyRecord, contact: DunningPartyContact, channel: DunningChannel,
    valid: Array<{ message: DunningMessageRecord; state: DunningInstallmentState }>, today: string) {
    const ordered = [...valid].sort((a, b) => a.state.dueDate.localeCompare(b.state.dueDate) || a.state.installmentId.localeCompare(b.state.installmentId));
    const urgent = [...valid].sort((a, b) => b.message.offsetDays - a.message.offsetDays)[0]!;
    const company = await this.repository.companyName(tx, scope);
    const charges = new Map((await this.repository.liveCharges(tx, scope, ordered.map((item) => item.state.installmentId))).map((item) => [item.installmentId, item.chargeId]));
    const linkOf = (item: { message: DunningMessageRecord; state: DunningInstallmentState }) => {
      const chargeId = item.message.attachCharge ? charges.get(item.state.installmentId) : undefined;
      return chargeId ? chargePublicUrl(this.deps.publicBaseUrl, chargePublicToken(this.deps.tokenSecret, chargeId)) : null;
    };
    const openOf = (state: DunningInstallmentState) => state.amountCents - state.paidCents;
    const total = ordered.reduce((sum, item) => sum + openOf(item.state), 0);
    const first = ordered[0]!;
    const vars: DunningTemplateVars = {
      primeiroNome: contact.name.trim().split(/\s+/u)[0] ?? '',
      empresa: company,
      valor: formatBRL(total),
      vencimento: formatDateBr(first.state.dueDate),
      link: ordered.length === 1 ? linkOf(first) : null,
      diasAtraso: Math.max(0, daysBetween(first.state.dueDate, today)),
    };
    const rendered = renderDunningTemplate(urgent.message.templateKey, vars);
    // WhatsApp: modelo aprovado sem variável para link; a saída é a resposta "SAIR" (optOutByReply).
    if (channel === 'whatsapp') return { body: rendered.body, templateName: policy.whatsappTemplateName!, templateParams: whatsappTemplateParams(vars) };
    if (channel === 'sms') {
      // F3-FIX5: o SMS também leva a saída (link curto do mesmo token do e-mail).
      const smsToken = dunningOptOutToken(this.deps.tokenSecret, contact.partyId);
      await this.repository.saveOptOutToken(tx, scope, contact.partyId, dunningTokenHash(smsToken), DUNNING_SYSTEM_ACTOR);
      return { body: `${rendered.sms} Sair: ${dunningOptOutUrl(this.deps.publicBaseUrl, smsToken)}` };
    }
    let body = rendered.body;
    if (ordered.length > 1) {
      const lines = ordered.map((item) => {
        const link = linkOf(item);
        return `• ${item.state.description} — parcela ${item.state.number}/${item.state.installmentsCount} — ${formatBRL(openOf(item.state))} — vencimento ${formatDateBr(item.state.dueDate)}${link ? ` — ${link}` : ''}`;
      });
      body = `${body}\n\nParcelas em aberto:\n${lines.join('\n')}`;
    }
    const token = dunningOptOutToken(this.deps.tokenSecret, contact.partyId);
    await this.repository.saveOptOutToken(tx, scope, contact.partyId, dunningTokenHash(token), DUNNING_SYSTEM_ACTOR);
    body = `${body}\n\nPara não receber mais estes lembretes, acesse: ${dunningOptOutUrl(this.deps.publicBaseUrl, token)}`;
    return { subject: rendered.subject, body };
  }

  /* --- API -------------------------------------------------------------------------------------- */

  async getPolicy(_context: DunningContext, scope: FinanceScope) {
    return policyView(await this.tx(scope, (tx) => this.policyFor(tx, scope)));
  }

  /** FIX-REV-E: `version` (a lida) é conferida com a política TRAVADA: mudou no meio → 409 e nada gravado. A tela manda sempre; na API é opcional. */
  async updatePolicy(context: DunningContext, scope: FinanceScope, { version, ...input }: DunningPolicyInput & { version?: string }) {
    validatePolicyInput(input);
    return policyView(await this.tx(scope, async (tx) => {
      const before = await this.policyFor(tx, scope, { lock: true });
      if (version !== undefined && before.version !== version) throw policyChanged(before, context.actorId);
      const window = { quietStart: input.quietStart ?? before.quietStart, quietEnd: input.quietEnd ?? before.quietEnd };
      if (minutesOf(window.quietStart) >= minutesOf(window.quietEnd)) throw new DunningError('DUNNING_POLICY_INVALID', { field: 'horario' });
      const { steps, ...patch } = input;
      // Sempre, mesmo só com passos: é a linha da política que guarda a versão e quem mexeu por último.
      await this.repository.updatePolicy(tx, scope, before.id, patch, context.actorId);
      if (steps) await this.repository.saveSteps(tx, scope, before.id, this.stepChanges(before.steps, steps), context.actorId);
      const after = await this.policyFor(tx, scope);
      await context.audit({ action: 'dunning.policy.update', resource: 'fin_dunning_policies', recordId: before.id, summary: 'Régua de cobrança alterada',
        before: policyAudit(before), after: policyAudit(after) }, tx);
      return after;
    }));
  }

  private stepChanges(current: readonly DunningStepRecord[], desired: readonly DunningStepInput[]): DunningStepChanges {
    const byOffset = new Map(current.map((step) => [step.offsetDays, step]));
    const sorted = [...desired].sort((a, b) => a.offsetDays - b.offsetDays);
    const changes: DunningStepChanges = { insert: [], update: [], remove: [] };
    sorted.forEach((step, position) => {
      const existing = byOffset.get(step.offsetDays);
      const row = { position, offsetDays: step.offsetDays, channels: [...step.channels], templateKey: step.templateKey, attachCharge: step.attachCharge };
      if (existing) changes.update.push({ ...row, id: existing.id });
      else changes.insert.push({ ...row, id: this.newId() });
    });
    const kept = new Set(sorted.map((step) => step.offsetDays));
    changes.remove = current.filter((step) => !kept.has(step.offsetDays)).map((step) => step.id);
    return changes;
  }

  private async receivable(tx: Tx, scope: FinanceScope, installmentId: string): Promise<DunningInstallmentState> {
    if (!DUNNING_UUID.test(installmentId)) throw new DunningError('DUNNING_INSTALLMENT_NOT_FOUND');
    const state = (await this.repository.installmentStates(tx, scope, [installmentId.toLowerCase()]))[0];
    if (!state || state.direction !== 'receber') throw new DunningError('DUNNING_INSTALLMENT_NOT_FOUND');
    return state;
  }

  async installmentDunning(context: DunningContext, scope: FinanceScope, installmentId: string) {
    return this.tx(scope, async (tx) => {
      const state = await this.receivable(tx, scope, installmentId);
      context.authorizeInstallment(state, 'view');
      const messages = await this.repository.installmentMessages(tx, scope, state.installmentId);
      return { installmentId: state.installmentId, paused: state.paused, status: state.status, messages: messages.map(messageView) };
    });
  }

  async setPaused(context: DunningContext, scope: FinanceScope, installmentId: string, paused: boolean) {
    return this.tx(scope, async (tx) => {
      const state = await this.receivable(tx, scope, installmentId);
      context.authorizeInstallment(state, 'edit');
      if (!(await this.repository.setPaused(tx, scope, state.installmentId, paused, context.actorId))) throw new DunningError('DUNNING_INSTALLMENT_NOT_OPEN');
      await context.audit({ action: paused ? 'dunning.pause' : 'dunning.resume', resource: 'fin_installments', recordId: state.installmentId,
        summary: paused ? 'Régua de cobrança pausada para a parcela' : 'Régua de cobrança retomada para a parcela', before: { dunningPaused: state.paused }, after: { dunningPaused: paused } }, tx);
      const messages = await this.repository.installmentMessages(tx, scope, state.installmentId);
      return { installmentId: state.installmentId, paused, status: state.status, messages: messages.map(messageView) };
    });
  }

  async updatePartyPrefs(context: DunningContext, scope: FinanceScope, partyId: string, input: { optedOut: boolean; channels: DunningChannel[] | null; reason: string | null }): Promise<PartyDunningPrefs> {
    if (!DUNNING_UUID.test(partyId)) throw new DunningError('DUNNING_PARTY_NOT_FOUND');
    return this.tx(scope, async (tx) => {
      const contact = (await this.repository.partyContacts(tx, scope, [partyId.toLowerCase()]))[0];
      if (!contact) throw new DunningError('DUNNING_PARTY_NOT_FOUND');
      context.authorizeParty(contact);
      const channels = input.channels === null ? null : [...new Set(input.channels)].sort();
      const saved = await this.repository.upsertPrefs(tx, scope, contact.partyId, { optedOut: input.optedOut, channels, reason: input.reason, via: 'usuario' }, context.actorId);
      if (input.optedOut) await this.repository.skipPendingForParty(tx, scope, contact.partyId, 'cliente_optou_por_nao_receber', context.actorId);
      else if (channels) {
        const blocked = DUNNING_CHANNELS.filter((channel) => !channels.includes(channel));
        if (blocked.length > 0) await this.repository.skipPendingForParty(tx, scope, contact.partyId, 'canal_nao_permitido', context.actorId, blocked);
      }
      await context.audit({ action: 'dunning.prefs.update', resource: 'parties', recordId: contact.partyId, summary: input.optedOut
        ? 'Cliente marcado para não receber a régua de cobrança' : 'Preferências da régua de cobrança do cliente alteradas',
      before: contact.prefs ? { optedOut: contact.prefs.optedOut, channels: contact.prefs.channels } : {}, after: { optedOut: saved.optedOut, channels: saved.channels } }, tx);
      return saved;
    });
  }

  async listMessages(_context: DunningContext, scope: FinanceScope, filter: DunningMessageFilter, visibility: DunningVisibility): Promise<DunningMessageView[]> {
    return (await this.tx(scope, (tx) => this.repository.listMessages(tx, scope, filter, visibility))).map(messageView);
  }

  /** "Não quero mais receber" pelo link do e-mail (sem sessão). Repetir é inofensivo. */
  async optOut(token: string): Promise<{ companyName: string }> {
    if (typeof token !== 'string' || !DUNNING_OPT_OUT_TOKEN_PATTERN.test(token)) throw new DunningError('DUNNING_OPT_OUT_NOT_FOUND');
    const hash = dunningTokenHash(token);
    const scope = await this.repository.optOutScope(hash);
    if (!scope) throw new DunningError('DUNNING_OPT_OUT_NOT_FOUND');
    return this.tx(scope, async (tx) => {
      const result = await this.repository.optOutByToken(tx, scope, hash, DUNNING_OPT_OUT_ACTOR);
      if (!result) throw new DunningError('DUNNING_OPT_OUT_NOT_FOUND');
      if (!result.alreadyOptedOut) {
        await this.repository.skipPendingForParty(tx, scope, result.partyId, 'cliente_optou_por_nao_receber', DUNNING_OPT_OUT_ACTOR);
        await this.deps.systemAudit(scope, { action: 'dunning.opt_out', resource: 'parties', recordId: result.partyId, actorKind: 'system', actorId: DUNNING_OPT_OUT_ACTOR,
          summary: 'O cliente pediu, pelo link da mensagem, para não receber a régua de cobrança', after: { optedOut: true, via: 'link' } }, tx);
      }
      return { companyName: await this.repository.companyName(tx, scope) };
    });
  }

  /**
   * F3-FIX5: o cliente respondeu "SAIR" à mensagem da régua (o aviso do provedor traz o id da NOSSA mensagem no
   * contexto). Acha a empresa pelo id (função sem sessão), descadastra o cliente da mensagem e pula o que estava
   * agendado. Devolve quantos clientes passaram a não receber (repetir → 0, sem nova trilha).
   */
  async optOutByReply(channel: DunningChannel, providerMessageId: string): Promise<number> {
    if (!DUNNING_CHANNELS.includes(channel) || typeof providerMessageId !== 'string' || providerMessageId === '' || providerMessageId.length > 200) return 0;
    let optedOut = 0;
    for (const scope of await this.repository.replyScopes(channel, providerMessageId)) {
      optedOut += await this.tx(scope, async (tx) => {
        const result = await this.repository.optOutByProviderMessage(tx, scope, channel, providerMessageId, DUNNING_REPLY_ACTOR,
          `Pediu para sair respondendo SAIR no ${channel === 'whatsapp' ? 'WhatsApp' : channel.toUpperCase()}`);
        if (!result || result.alreadyOptedOut) return 0;
        await this.repository.skipPendingForParty(tx, scope, result.partyId, 'cliente_optou_por_nao_receber', DUNNING_REPLY_ACTOR);
        await this.deps.systemAudit(scope, { action: 'dunning.opt_out', resource: 'parties', recordId: result.partyId, actorKind: 'system', actorId: DUNNING_REPLY_ACTOR,
          summary: `O cliente pediu, respondendo SAIR no ${channel === 'whatsapp' ? 'WhatsApp' : channel}, para não receber a régua de cobrança`,
          after: { optedOut: true, via: `resposta_${channel}` } }, tx);
        return 1;
      });
    }
    return optedOut;
  }

  /** Para a página pública: o tempo do servidor. */
  now(): Date {
    return this.clock();
  }
}

/** Regras da política (o banco repete com CHECK). */
export function validatePolicyInput(input: DunningPolicyInput): void {
  const invalid = (field: string) => new DunningError('DUNNING_POLICY_INVALID', { field });
  for (const field of ['quietStart', 'quietEnd'] as const) {
    const value = input[field];
    if (value === undefined) continue;
    const minutes = minutesOf(value);
    if (minutes < minutesOf(DUNNING_WINDOW_MIN) || minutes > minutesOf(DUNNING_WINDOW_MAX)) throw invalid(field);
  }
  if (input.whatsappTemplateName !== undefined && input.whatsappTemplateName !== null && !/^[a-z0-9_]{1,512}$/u.test(input.whatsappTemplateName)) throw invalid('whatsappTemplateName');
  if (input.whatsappTemplateLanguage !== undefined && !/^[a-z]{2,3}(?:_[A-Z]{2})?$/u.test(input.whatsappTemplateLanguage)) throw invalid('whatsappTemplateLanguage');
  if (!input.steps) return;
  if (input.steps.length === 0 || input.steps.length > MAX_STEPS) throw invalid('steps');
  const offsets = new Set<number>();
  for (const step of input.steps) {
    if (!Number.isInteger(step.offsetDays) || step.offsetDays < -30 || step.offsetDays > 120 || offsets.has(step.offsetDays)) throw invalid('offsetDays');
    offsets.add(step.offsetDays);
    if (step.channels.length === 0 || new Set(step.channels).size !== step.channels.length || step.channels.some((channel) => !DUNNING_CHANNELS.includes(channel))) throw invalid('channels');
    if (!DUNNING_TEMPLATE_KEYS.includes(step.templateKey)) throw invalid('templateKey');
  }
}
