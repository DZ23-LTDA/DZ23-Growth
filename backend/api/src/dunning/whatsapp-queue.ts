import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { businessToday } from '../../../shared/src/business-date.js';
import { formatBRL } from '../../../shared/src/money.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { InboxError } from '../inbox/inbox.types.js';
import { phoneKeys, phoneMatch } from '../inbox/links/contact-match.js';
import { PostgresLinksStore } from '../inbox/links/links.repository.js';
import { applyAutoLink } from '../inbox/links/links.service.js';
import { DrizzleOmnichannelRepository } from '../omnichannel/drizzle-omnichannel.repository.js';
import { messagingOutboundPolicy } from '../omnichannel/outbound-policy.js';
import { outboundReason } from '../omnichannel/provider-reasons.js';
import { normalizeBrazilPhone } from './channels/channel.port.js';
import { DUNNING_SYSTEM_ACTOR, formatDateBr, isInsideWindow, nextDayWindowStart, queueSkipReason } from './dunning.service.js';
import { dunningConsentPolicy } from './whatsapp-consent.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type { SendDecision } from '../messaging-policy/index.js';
import type { OutboundPolicy } from '../omnichannel/outbound-policy.js';
import type { DunningSkipReason } from './channels/channel.port.js';
import type { DunningRepository } from './dunning.repository.js';
import type { DunningSystemAudit } from './dunning.service.js';

/**
 * F7-B7 (R-F7-47): a cobrança por WhatsApp na fila única.
 *
 * A régua reserva o dia do cliente e grava a mensagem na conversa dele NA MESMA transação; quem fala com a Meta é a fila, com as regras
 * de todo mundo (no máximo um envio, ordem da conversa, limite do número). O despacho fica 'enviando' enquanto a mensagem espera.
 * Logo antes do provedor, a política abaixo relê parcela, cliente, janela e autorização: mudou, nada sai. `settle` traz o resultado da
 * fila de volta à régua.
 */
export type QueuedDunningMessage = {
  dispatchId: string;
  /** Id da mensagem na conversa, já gravado no despacho. */
  inboxMessageId: string;
  partyId: string;
  partyName: string;
  phone: string;
  body: string;
  template: { name: string; language: string; params: string[] };
  at: Date;
};
export type DunningQueueReport = { sent: number; failed: number; uncertain: number; returned: number };

export interface DunningWhatsappQueue<Tx> {
  /** Na transação de quem reservou o dia. Recusa da política ou da fila: `InboxError` 4xx, e a transação inteira volta. */
  enqueue(tx: Tx, scope: FinanceScope, message: QueuedDunningMessage): Promise<void>;
  settle(tx: Tx, scope: FinanceScope, now: Date): Promise<DunningQueueReport>;
}

const blockCodeOf = (reason: DunningSkipReason) => (reason === 'cliente_optou_por_nao_receber' ? 'MESSAGING_OPTED_OUT' as const
  : reason === 'whatsapp_sem_consentimento' ? 'MESSAGING_CONSENT_REQUIRED' as const : 'MESSAGING_TEMPLATE_NOT_APPROVED' as const);

const inScope = (scope: FinanceScope, alias: 'd' | 'c' | 'q' | 'f' | 'm') => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;

function refuse(code: string): never {
  const reason = outboundReason(code)!;
  throw new InboxError(code, `${reason.message} ${reason.nextStep}`, 409);
}

/** A política da fila, mais as regras da cobrança para a mensagem que é uma cobrança. As outras seguem como sempre. */
export function dunningOutboundPolicy(repository: DunningRepository<DatabaseTransaction>, now: () => Date = () => new Date(),
  base: OutboundPolicy<DatabaseTransaction> = messagingOutboundPolicy()): OutboundPolicy<DatabaseTransaction> {
  const consent = dunningConsentPolicy(now);
  const dispatchOf = async (tx: DatabaseTransaction, scope: FinanceScope, messageId: string) => (await tx.execute(sql`
    SELECT d.id, d.party_id, d.local_date::text AS local_date FROM public.fin_dunning_dispatches AS d WHERE ${inScope(scope, 'd')} AND d.inbox_message_id = ${messageId}::uuid`))
    .rows[0] as { id: string; party_id: string; local_date: string } | undefined;
  return {
    template: (tx, scope, name, language) => base.template(tx, scope, name, language),
    decide: async (tx, scope, question): Promise<SendDecision> => {
      const { id, resendOfMessageId, template } = question.message;
      // Reenviar por aqui furaria o limite de uma cobrança por dia: quem tenta de novo é a régua.
      if (resendOfMessageId && await dispatchOf(tx, scope, resendOfMessageId)) refuse('DUNNING_RESEND_NOT_ALLOWED');
      const dispatch = id ? await dispatchOf(tx, scope, id) : undefined;
      if (!dispatch || !template) return base.decide(tx, scope, question);

      const at = now();
      const timeZone = await readCompanyTimeZone(tx, scope);
      if (dispatch.local_date !== businessToday(at, timeZone)) refuse('DUNNING_QUEUE_EXPIRED');
      const policy = await repository.defaultPolicy(tx, scope);
      if (!policy?.active) return refuse('DUNNING_NOT_DUE');
      if (!isInsideWindow(at, policy, timeZone)) refuse('DUNNING_OUTSIDE_WINDOW');

      const messages = await repository.messagesOfDispatches(tx, scope, [dispatch.id]);
      if (messages.length === 0 || messages.some((row) => row.status !== 'agendada' || row.stepRemoved || !row.stepChannels.includes('whatsapp'))) refuse('DUNNING_NOT_DUE');
      const states = new Map((await repository.installmentStates(tx, scope, messages.map((row) => row.installmentId))).map((state) => [state.installmentId, state]));
      let open = 0;
      let firstDue = '';
      for (const message of messages) {
        const state = states.get(message.installmentId);
        if (!state || state.direction !== 'receber' || state.documentStatus !== 'ativo' || (state.status !== 'aberta' && state.status !== 'parcial')
          || (state.lastSettlementAt !== null && state.lastSettlementAt > message.createdAt)) return refuse('DUNNING_INSTALLMENT_CLOSED');
        if (state.paused) refuse('DUNNING_PAUSED');
        open += state.amountCents - state.paidCents;
        if (firstDue === '' || state.dueDate < firstDue) firstDue = state.dueDate;
      }
      // Ordem de `whatsappTemplateParams`: nome, empresa, valor, vencimento, link.
      if (template.params[2] !== formatBRL(open) || template.params[3] !== formatDateBr(firstDue)) refuse('DUNNING_CHARGE_CHANGED');

      const party = (await repository.partyContacts(tx, scope, [dispatch.party_id]))[0];
      const phone = normalizeBrazilPhone(party?.phone);
      const contact = (await tx.execute(sql`SELECT COALESCE(c.phone, c.external_id) AS address FROM public.inbox_contacts AS c WHERE ${inScope(scope, 'c')} AND c.id = ${question.contactId}::uuid`))
        .rows[0] as { address: string } | undefined;
      if (!party || !phone || !contact || !phoneMatch(phoneKeys(contact.address), [phone])) return refuse('DUNNING_RECIPIENT_CHANGED');
      if (party.prefs?.channels && !party.prefs.channels.includes('whatsapp')) refuse('DUNNING_CHANNEL_NOT_ALLOWED');

      // Quem saiu pela conversa também não recebe cobrança. A autorização e o modelo seguem a regra da régua, que conhece a transição.
      const decision = await base.decide(tx, scope, question);
      if (!decision.allowed && decision.code === 'MESSAGING_OPTED_OUT') return decision;
      const reason = await consent(tx, scope, { partyId: dispatch.party_id, phone, template });
      return reason === null ? { allowed: true, mode: 'modelo' } : blocked(blockCodeOf(reason));
    },
  };
}

function blocked(code: ReturnType<typeof blockCodeOf>): SendDecision {
  const { message, nextStep } = outboundReason(code)!;
  return { allowed: false, code, message, nextStep };
}

export class DrizzleDunningWhatsappQueue implements DunningWhatsappQueue<DatabaseTransaction> {
  private readonly inbox: DrizzleOmnichannelRepository;
  private readonly links = new PostgresLinksStore();

  constructor(private readonly deps: { database: DatabaseService; repository: DunningRepository<DatabaseTransaction>; systemAudit: DunningSystemAudit; now?: () => Date }) {
    this.inbox = new DrizzleOmnichannelRepository(deps.database, deps.now, dunningOutboundPolicy(deps.repository, deps.now));
  }

  async enqueue(tx: DatabaseTransaction, scope: FinanceScope, message: QueuedDunningMessage): Promise<void> {
    const { tenantId, companyId } = scope;
    const queueId = await this.queueFor(tx, scope);
    const audit = (action: string, resultingVersion?: number) => ({ tenantId, companyId, id: randomUUID(), actorId: DUNNING_SYSTEM_ACTOR, action, metadata: { dispatchId: message.dispatchId }, createdAt: message.at,
      ...(resultingVersion ? { resultingVersion } : {}) });
    const conversationId = randomUUID();
    const { conversation, contactId } = await this.inbox.createOutboundConversationIn(tx, {
      conversation: { tenantId, companyId, id: conversationId, queueId, customerName: message.partyName, channel: 'meta_whatsapp', status: 'open', priority: 'normal', version: 1, unreadCount: 0,
        createdAt: message.at, updatedAt: message.at },
      audit: { ...audit('conversation.created', 1), conversationId },
      contactId: randomUUID(), providerConversationId: message.phone,
      recipient: { externalId: message.phone, phone: message.phone, displayName: message.partyName },
    });
    // A conversa precisa aparecer na ficha do cliente. Contato já decidido por alguém fica como está.
    const contact = await this.links.contact(tx, scope, contactId);
    if (contact) await applyAutoLink(this.links, tx, contact, { now: message.at, dryRun: false });
    const outboxId = randomUUID();
    await this.inbox.enqueueOutboundIn(tx, {
      message: { tenantId, companyId, id: message.inboxMessageId, conversationId: conversation.id, direction: 'outbound', kind: 'text', body: message.body, mentions: [], deliveryStatus: 'queued',
        idempotencyKey: `regua:${message.dispatchId}`, createdAt: message.at, authorActorId: DUNNING_SYSTEM_ACTOR, template: message.template, category: 'utilidade', initiative: 'empresa' },
      audit: { ...audit('message.created'), conversationId: conversation.id }, outboxId, correlationId: outboxId,
    });
  }

  /** A primeira fila ativa. Empresa que nunca abriu o atendimento ganha a fila "Atendimento": sem ela a cobrança pararia. */
  private async queueFor(tx: DatabaseTransaction, scope: FinanceScope): Promise<string> {
    const find = async () => ((await tx.execute(sql`SELECT q.id FROM public.inbox_queues AS q WHERE ${inScope(scope, 'q')} AND q.active ORDER BY q.name, q.id LIMIT 1`)).rows[0] as { id: string } | undefined)?.id;
    const current = await find();
    if (current) return current;
    await tx.execute(sql`INSERT INTO public.inbox_queues (id, tenant_id, company_id, name, routing_mode, max_concurrent_per_agent, timezone, active)
      VALUES (${randomUUID()}::uuid, ${scope.tenantId}, ${scope.companyId}, 'Atendimento', 'manual', 10, ${await readCompanyTimeZone(tx, scope)}, true) ON CONFLICT DO NOTHING`);
    const created = await find();
    if (!created) throw new InboxError('INBOX_QUEUE_REQUIRED', 'Active queue is required.', 409);
    return created;
  }

  /** O que a fila já decidiu, de volta à régua. Pode rodar quantas vezes for, em vários processos: a linha do despacho é a trava. */
  async settle(tx: DatabaseTransaction, scope: FinanceScope, now: Date): Promise<DunningQueueReport> {
    const report: DunningQueueReport = { sent: 0, failed: 0, uncertain: 0, returned: 0 };
    const rows = (await tx.execute(sql`
      SELECT d.id, d.status, m.delivery_status, m.provider_message_id, m.reason_code, m.body
        FROM public.fin_dunning_dispatches AS d
        JOIN public.inbox_messages AS m ON m.tenant_id = d.tenant_id AND m.company_id = d.company_id AND m.id = d.inbox_message_id
       WHERE ${inScope(scope, 'd')} AND d.inbox_message_id IS NOT NULL
         AND ((d.status = 'enviando' AND (m.provider_message_id IS NOT NULL OR m.delivery_status IN ('failed', 'uncertain'))) OR (d.status = 'incerta' AND m.provider_message_id IS NOT NULL))
       ORDER BY d.attempted_at, d.id LIMIT 500 FOR UPDATE OF d SKIP LOCKED`)).rows as Array<{ id: string; status: string; delivery_status: string; provider_message_id: string | null; reason_code: string | null; body: string }>;
    if (rows.length > 0) {
      const policy = await this.deps.repository.defaultPolicy(tx, scope);
      const tomorrow = policy ? nextDayWindowStart(now, policy, await readCompanyTimeZone(tx, scope)).toISOString() : new Date(now.getTime() + 86_400_000).toISOString();
      for (const row of rows) report[await this.settleOne(tx, scope, row, now, tomorrow)] += 1;
    }
    await tx.execute(sql`
      UPDATE public.fin_dunning_messages AS f
         SET delivery_status = news.status, delivered_at = CASE WHEN news.status = 'nao_entregue' THEN f.delivered_at ELSE COALESCE(f.delivered_at, ${now.toISOString()}::timestamptz) END, updated_by = ${DUNNING_SYSTEM_ACTOR}
        FROM (SELECT d.id, CASE m.delivery_status WHEN 'delivered' THEN 'entregue' WHEN 'read' THEN 'lida' ELSE 'nao_entregue' END AS status
                FROM public.fin_dunning_dispatches AS d
                JOIN public.inbox_messages AS m ON m.tenant_id = d.tenant_id AND m.company_id = d.company_id AND m.id = d.inbox_message_id
               WHERE ${inScope(scope, 'd')} AND d.inbox_message_id IS NOT NULL AND d.status = 'enviada' AND m.delivery_status IN ('delivered', 'read', 'failed')
                 AND d.attempted_at > ${new Date(now.getTime() - 30 * 86_400_000).toISOString()}::timestamptz) AS news
       WHERE ${inScope(scope, 'f')} AND f.dispatch_id = news.id AND f.status = 'enviada'
         AND COALESCE(pg_catalog.array_position(ARRAY['nao_entregue', 'entregue', 'lida']::text[], f.delivery_status), 0) < pg_catalog.array_position(ARRAY['nao_entregue', 'entregue', 'lida']::text[], news.status)`);
    return report;
  }

  private async settleOne(tx: DatabaseTransaction, scope: FinanceScope, row: { id: string; delivery_status: string; provider_message_id: string | null; reason_code: string | null; body: string },
    now: Date, tomorrow: string): Promise<keyof DunningQueueReport> {
    const { repository } = this.deps;
    const ids = (await repository.messagesOfDispatches(tx, scope, [row.id])).map((message) => message.id);
    const bodySha256 = createHash('sha256').update(row.body, 'utf8').digest('hex');
    const by = { updatedBy: DUNNING_SYSTEM_ACTOR };
    const audit = (action: string, summary: string, after: Record<string, unknown>) => this.deps.systemAudit(scope, { action, resource: 'fin_dunning_messages', recordId: ids[0] ?? row.id, actorKind: 'system',
      actorId: DUNNING_SYSTEM_ACTOR, summary, after: { channel: 'whatsapp', dispatchId: row.id, ...after } }, tx);

    if (row.provider_message_id) {
      await repository.finishDispatch(tx, scope, row.id, { status: 'enviada', providerMessageId: row.provider_message_id, bodySha256, ...by });
      await repository.updateMessages(tx, scope, ids, ['agendada', 'falhou'], { status: 'enviada', sentAt: now.toISOString(), providerMessageId: row.provider_message_id, bodySha256, errorCode: null, incrementAttempts: true, ...by });
      await audit('dunning.message.sent', `Régua: whatsapp enviado ao cliente (${ids.length} parcela(s))`, { provider: 'meta_whatsapp', providerMessageId: row.provider_message_id });
      return 'sent';
    }
    const code = /^[A-Z0-9_]{2,80}$/u.test(row.reason_code ?? '') ? row.reason_code! : 'CHANNEL_DELIVERY_FAILED';
    if (row.delivery_status === 'uncertain') {
      // Pode ter saído: o dia fica gasto e nada é reenviado sozinho (`dueMessages` não devolve WhatsApp incerto).
      await repository.finishDispatch(tx, scope, row.id, { status: 'incerta', errorCode: 'RESULTADO_INCERTO', bodySha256, ...by });
      await repository.updateMessages(tx, scope, ids, ['agendada'], { status: 'falhou', errorCode: 'RESULTADO_INCERTO', incrementAttempts: true, ...by });
      await audit('dunning.message.failed', 'Régua: não dá para saber se o whatsapp saiu', { errorCode: 'RESULTADO_INCERTO', outcome: 'uncertain' });
      return 'uncertain';
    }
    await repository.finishDispatch(tx, scope, row.id, { status: 'falhou', errorCode: code, bodySha256, ...by });
    const skip = queueSkipReason(code);
    if (skip || code.startsWith('DUNNING_')) {
      // Nada saiu. Volta para a régua, que no próximo ciclo cancela, pula ou monta de novo com o que vale agora.
      await repository.updateMessages(tx, scope, ids, ['agendada'], skip ? { status: 'pulada', skipReason: skip, ...by } : { dispatchId: null, provider: null, ...by });
      await audit('dunning.message.cancelled_before_send', 'Régua: whatsapp não enviado — mudou algo logo antes do envio', { reason: code });
      return 'returned';
    }
    await repository.updateMessages(tx, scope, ids, ['agendada'], { status: 'falhou', errorCode: code, incrementAttempts: true, scheduledFor: tomorrow, ...by });
    await audit('dunning.message.failed', `Régua: o provedor de whatsapp falhou (${code})`, { errorCode: code, outcome: 'rejected' });
    return 'failed';
  }
}