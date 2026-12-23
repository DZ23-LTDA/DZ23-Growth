import { randomUUID } from 'node:crypto';

import { MessagingError, decideSend, serviceWindow } from './policy.js';
import { isOptOutMessage } from './opt-out-words.js';
import { assertTemplateParams } from './templates.service.js';

import type { ConsentAction, ConsentEvent, ConsentKeys, ConsentOrigin, ConsentState, ConsentSubject, DunningTarget, MessagingConsentBatchRepository, MessagingConsentRepository, MessagingScope, RecordedPurpose } from './consent.repository.js';
import type { ConsentPurpose, ConsentSnapshot, MessagingCategory, MessagingChannel, SendDecision, SendInitiative, SendKind } from './policy.js';
import type { MessagingTemplatesRepository } from './templates.repository.js';

export interface MessagingBackend<Tx, Repository> {
  repository: Repository;
  transaction<T>(scope: MessagingScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}
export type ConsentTarget = { contactId: string } | { partyId: string };
/** `palavra` só o servidor registra. */
export const MANUAL_ORIGINS = ['mensagem', 'presencial', 'telefone', 'formulario', 'email', 'outro'] as const satisfies ConsentOrigin[];
export type RecordConsentInput = {
  action: ConsentAction;
  purpose: RecordedPurpose;
  origin: (typeof MANUAL_ORIGINS)[number];
  /** O texto mostrado à pessoa. Obrigatório para conceder. */
  noticeText?: string;
  evidenceMessageId?: string;
  occurredAt?: Date;
  idempotencyKey?: string;
};
export type RecordContext<Tx = unknown> = {
  actorId: string;
  /** Recusa (com o mesmo 404) o que quem pede não pode ver. */
  authorize?: (subject: ConsentSubject) => boolean;
  /** Trilha na mesma transação. */
  audit?: (tx: Tx, event: ConsentEvent) => Promise<void>;
};
export type ConsentStatus = Record<ConsentPurpose, ConsentSnapshot>;
export type RecordConsentResult = { event: ConsentEvent; replayed: boolean; status: ConsentStatus };
export type ConsentView = { status: ConsentStatus; dunningOptOut: boolean; window: { open: boolean; closesAt: Date | null }; events: ConsentEvent[]; hasMore: boolean };
export type InboundConsentResult = { optOut: false } | { optOut: true; created: boolean; eventId: string };

export const OPT_OUT_ACTOR = 'sistema:opt-out';
const EVENTS_LIMIT = 100;

/**
 * Situação de uma finalidade. Em cada chave manda o evento mais novo entre "todas" e a própria finalidade. Depois:
 *   1. chave da própria pessoa revogada → bloqueia (contatos juntados: basta um ter saído);
 *   2. chave ligada à pessoa revogada → bloqueia, salvo se a própria pessoa consentiu DEPOIS;
 *   3. permissão só das chaves que podem conceder.
 */
export function consentStatus(subject: ConsentKeys, states: readonly ConsentState[], purpose: ConsentPurpose): ConsentSnapshot {
  const latest = new Map<string, ConsentState>();
  for (const state of states) {
    if (state.purpose !== 'todas' && state.purpose !== purpose) continue;
    const current = latest.get(state.subjectHash);
    if (!current || state.seq > current.seq) latest.set(state.subjectHash, state);
  }
  const pick = (hashes: readonly string[], status: ConsentAction) => hashes.map((hash) => latest.get(hash)).filter((state) => state?.status === status).map((state) => state!);
  const grantedSeq = Math.max(-1, ...pick(subject.grants, 'concedido').map((state) => state.seq));
  const blocks = [...pick(subject.own, 'revogado'), ...pick(subject.related, 'revogado').filter((state) => state.seq > grantedSeq)];
  if (blocks.length > 0) {
    const last = blocks.reduce((left, right) => (right.occurredAt.getTime() > left.occurredAt.getTime() ? right : left));
    return { status: 'revogado', revokedAt: last.occurredAt, revokedByWord: last.byWord };
  }
  return { status: grantedSeq >= 0 ? 'concedido' : 'sem_registro', revokedAt: null, revokedByWord: false };
}

async function statusOf<Tx>(repository: MessagingConsentRepository<Tx>, tx: Tx, scope: MessagingScope, subject: ConsentSubject): Promise<ConsentStatus> {
  const states = await repository.states(tx, scope, [...subject.own, ...subject.related]);
  return { utilidade: consentStatus(subject, states, 'utilidade'), marketing: consentStatus(subject, states, 'marketing') };
}

export class ConsentService<Tx> {
  constructor(private readonly backend: MessagingBackend<Tx, MessagingConsentRepository<Tx>>) {}

  /** Registro feito por alguém da empresa. Conceder e revogar são o mesmo passo. */
  record(scope: MessagingScope, target: ConsentTarget, input: RecordConsentInput, context: RecordContext<Tx>): Promise<RecordConsentResult> {
    return this.backend.transaction(scope, async (tx) => {
      const { repository } = this.backend;
      if (!(MANUAL_ORIGINS as readonly string[]).includes(input.origin)) throw new MessagingError('MESSAGING_CONSENT_INVALID', { field: 'origin' });
      const subject = await this.subject(tx, scope, target, context);
      if (input.action === 'concedido' && !input.noticeText?.trim()) throw new MessagingError('MESSAGING_CONSENT_NOTICE_REQUIRED');
      if (input.action === 'concedido' && subject.contactId === null && subject.phones.length === 0) throw new MessagingError('MESSAGING_PHONE_REQUIRED');
      const now = await repository.now(tx);
      const occurredAt = input.occurredAt ?? now;
      if (!(occurredAt.getTime() <= now.getTime())) throw new MessagingError('MESSAGING_CONSENT_INVALID', { field: 'occurredAt' });
      if (input.evidenceMessageId) {
        const message = await repository.message(tx, scope, input.evidenceMessageId);
        if (!message || message.direction !== 'inbound' || message.contactId === null || !subject.contactIds.includes(message.contactId)) {
          throw new MessagingError('MESSAGING_CONSENT_INVALID', { field: 'evidenceMessageId' });
        }
      }
      const { event, created } = await this.append(tx, scope, subject, {
        action: input.action, purpose: input.purpose, origin: input.origin, noticeText: input.noticeText?.trim() || null, evidenceMessageId: input.evidenceMessageId ?? null, occurredAt,
        createdBy: context.actorId, idempotencyKey: input.idempotencyKey ? `registro:${input.idempotencyKey}` : `registro:${randomUUID()}`,
      });
      const same = event.action === input.action && event.purpose === input.purpose && event.origin === input.origin && event.noticeText === (input.noticeText?.trim() || null)
        && (subject.contactId === null ? event.partyId === subject.partyId : event.contactId !== null && subject.contactIds.includes(event.contactId));
      if (!created && !same) throw new MessagingError('MESSAGING_CONSENT_KEY_REUSED');
      if (created) await context.audit?.(tx, event);
      return { event, replayed: !created, status: await statusOf(repository, tx, scope, subject) };
    });
  }

  /**
   * Mensagem do cliente já gravada na caixa: se for só a palavra de sair, bloqueia a pessoa. Roda na transação de quem chama;
   * repetir a mesma mensagem não muda nada. `created: true` só na primeira vez — é quando a confirmação pode ser enviada.
   */
  async applyInboundMessage(tx: Tx, scope: MessagingScope, messageId: string): Promise<InboundConsentResult> {
    const message = await this.backend.repository.message(tx, scope, messageId);
    if (!message) throw new MessagingError('MESSAGING_CONTACT_NOT_FOUND');
    if (message.direction !== 'inbound' || message.kind !== 'text' || !isOptOutMessage(message.body)) return { optOut: false };
    if (message.contactId === null) throw new MessagingError('MESSAGING_CONTACT_NOT_FOUND');
    const subject = await this.subject(tx, scope, { contactId: message.contactId });
    const { event, created } = await this.append(tx, scope, subject, {
      action: 'revogado', purpose: 'todas', origin: 'palavra', noticeText: null, evidenceMessageId: message.id, occurredAt: message.createdAt, createdBy: OPT_OUT_ACTOR,
      idempotencyKey: `mensagem:${message.id}`,
    });
    return { optOut: true, created, eventId: event.id };
  }

  view(scope: MessagingScope, target: ConsentTarget, context: Pick<RecordContext<Tx>, 'authorize'> = {}): Promise<ConsentView> {
    return this.backend.transaction(scope, async (tx) => {
      const { repository } = this.backend;
      const subject = await this.subject(tx, scope, target, context);
      const events = await repository.listEvents(tx, scope, subject, EVENTS_LIMIT + 1);
      return {
        status: await statusOf(repository, tx, scope, subject), dunningOptOut: await repository.dunningOptOut(tx, scope, subject),
        window: serviceWindow(await repository.now(tx), await repository.lastInboundAt(tx, scope, subject.contactIds, 'meta_whatsapp')),
        events: events.slice(0, EVENTS_LIMIT), hasMore: events.length > EVENTS_LIMIT,
      };
    });
  }

  private async subject(tx: Tx, scope: MessagingScope, target: ConsentTarget, context: Pick<RecordContext<Tx>, 'authorize'> = {}): Promise<ConsentSubject> {
    const { repository } = this.backend;
    const subject = 'contactId' in target ? await repository.contactSubject(tx, scope, target.contactId) : await repository.partySubject(tx, scope, target.partyId);
    if (!subject || context.authorize?.(subject) === false) throw new MessagingError('MESSAGING_CONTACT_NOT_FOUND');
    return subject;
  }

  private async append(tx: Tx, scope: MessagingScope, subject: ConsentSubject,
    event: Pick<ConsentEvent, 'action' | 'purpose' | 'origin' | 'noticeText' | 'evidenceMessageId' | 'occurredAt' | 'createdBy'> & { idempotencyKey: string }): Promise<{ event: ConsentEvent; created: boolean }> {
    const { repository } = this.backend;
    await repository.lock(tx, scope, subject.write);
    const existing = await repository.findEventByKey(tx, scope, event.idempotencyKey);
    if (existing) return { event: existing, created: false };
    return {
      event: await repository.append(tx, scope, { ...event, id: randomUUID(), contactId: subject.contactId, partyId: subject.contactId === null ? subject.partyId : null, subjectHashes: subject.write }),
      created: true,
    };
  }
}

export type PolicyRequest = {
  /** Régua e outros envios pelo cadastro mandam o telefone que vão usar. */
  to: { contactId: string } | { partyId: string; phone: string };
  channel: MessagingChannel;
  kind: SendKind;
  initiative: SendInitiative;
  category: MessagingCategory;
  template?: { name: string; language: string; params: readonly string[] } | null;
};

/**
 * Pode enviar? A ÚNICA porta para todos os caminhos, ao enfileirar e de novo no despacho, sempre na transação de quem envia.
 * `allowed: false` traz o código, o motivo e o que fazer. Erro (contato inexistente, variável errada, banco fora) também é "não".
 */
export class MessagingPolicyService<Tx> {
  constructor(private readonly repository: MessagingConsentRepository<Tx> & MessagingTemplatesRepository<Tx>) {}

  async canSend(tx: Tx, scope: MessagingScope, request: PolicyRequest): Promise<SendDecision> {
    const { repository } = this;
    const subject = 'contactId' in request.to
      ? await repository.contactSubject(tx, scope, request.to.contactId)
      : await repository.partySubject(tx, scope, request.to.partyId, request.to.phone);
    if (!subject) throw new MessagingError('MESSAGING_CONTACT_NOT_FOUND');
    const template = request.kind === 'modelo' && request.template ? await repository.findTemplate(tx, scope, request.template.name, request.template.language) : null;
    const lastInboundAt = await repository.lastInboundAt(tx, scope, subject.contactIds, request.channel);
    const decision = decideSend({
      now: await repository.now(tx), lastInboundAt, channel: request.channel, kind: request.kind, initiative: request.initiative, category: request.category,
      consent: await statusOf(repository, tx, scope, subject), dunningOptOut: await repository.dunningOptOut(tx, scope, subject), template,
    });
    if (decision.allowed && template) assertTemplateParams(template, request.template!.params);
    return decision;
  }
}

/** Motivos com que a régua pula só o WhatsApp; e-mail e SMS seguem. */
export type DunningWhatsappSkip = 'cliente_optou_por_nao_receber' | 'whatsapp_sem_consentimento' | 'whatsapp_sem_modelo_aprovado' | 'sem_contato';
export type DunningWhatsappMessage = { partyId: string; phone: string; template: { name: string; language: string; params: readonly string[] } };

function dunningSkip(decision: SendDecision): DunningWhatsappSkip | null {
  if (decision.allowed) return null;
  if (decision.code === 'MESSAGING_OPTED_OUT') return 'cliente_optou_por_nao_receber';
  return decision.code === 'MESSAGING_CONSENT_REQUIRED' ? 'whatsapp_sem_consentimento' : 'whatsapp_sem_modelo_aprovado';
}

/** A mesma decisão, na língua da régua de cobrança. `null` = pode enviar. Falha do banco sobe: a régua não envia e tenta depois. */
export function dunningWhatsappPolicy<Tx>(policy: MessagingPolicyService<Tx>) {
  return async (tx: Tx, scope: MessagingScope, message: DunningWhatsappMessage): Promise<DunningWhatsappSkip | null> => {
    try {
      const decision = await policy.canSend(tx, scope, {
        to: { partyId: message.partyId, phone: message.phone }, channel: 'meta_whatsapp', kind: 'modelo', initiative: 'empresa', category: 'utilidade', template: message.template,
      });
      return dunningSkip(decision);
    } catch (error) {
      if (error instanceof MessagingError && error.code === 'MESSAGING_TEMPLATE_PARAMS_INVALID') return 'whatsapp_sem_modelo_aprovado';
      if (error instanceof MessagingError && error.code === 'MESSAGING_CONTACT_NOT_FOUND') return 'sem_contato';
      throw error;
    }
  };
}

/** Clientes por lote: limita o tamanho de cada consulta e da memória, sem voltar a uma consulta por cliente. */
const DUNNING_BATCH = 1_000;

/**
 * PONTOS-W2: a resposta da régua para muitos clientes de uma vez, para CONTAR, nunca para enviar. A pessoa, as chaves e a decisão são as
 * mesmas de um cliente só; muda a leitura, que é agrupada. O modelo não é conferido: quem tem autorização volta como
 * `whatsapp_sem_modelo_aprovado`, igual a perguntar com um modelo que não existe.
 */
export function dunningWhatsappPolicyMany<Tx>(repository: MessagingConsentBatchRepository<Tx>) {
  return async (tx: Tx, scope: MessagingScope, targets: readonly DunningTarget[]): Promise<Map<string, DunningWhatsappSkip | null>> => {
    const answers = new Map<string, DunningWhatsappSkip | null>();
    if (targets.length === 0) return answers;
    const optedOut = await repository.dunningOptOuts(tx, scope);
    for (let start = 0; start < targets.length; start += DUNNING_BATCH) {
      const subjects = await repository.partySubjects(tx, scope, targets.slice(start, start + DUNNING_BATCH));
      const hashes = new Set([...subjects.values()].flatMap((subject) => [...subject.own, ...subject.related]));
      const states = new Map<string, ConsentState[]>();
      for (const state of await repository.states(tx, scope, [...hashes])) states.set(state.subjectHash, [...(states.get(state.subjectHash) ?? []), state]);
      for (const [partyId, subject] of subjects) {
        const own = [...subject.own, ...subject.related].flatMap((hash) => states.get(hash) ?? []);
        answers.set(partyId, dunningSkip(decideSend({
          // Modelo iniciado pela empresa não depende da janela de 24 horas: a hora e a última mensagem não entram na resposta.
          now: new Date(0), lastInboundAt: null, channel: 'meta_whatsapp', kind: 'modelo', initiative: 'empresa', category: 'utilidade', template: null,
          consent: { utilidade: consentStatus(subject, own, 'utilidade'), marketing: consentStatus(subject, own, 'marketing') }, dunningOptOut: optedOut(subject),
        })));
      }
    }
    return answers;
  };
}
