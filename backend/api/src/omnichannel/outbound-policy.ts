import { DrizzleMessagingPolicyRepository, MessagingPolicyService } from '../messaging-policy/index.js';
import { InboxError } from '../inbox/inbox.types.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { InboxMessage, InboxScope } from '../inbox/index.js';
import type { MessagingCategory, MessagingChannel, SendDecision } from '../messaging-policy/index.js';

/**
 * F7-B1 (R-F7-05): a pergunta à política da A3, feita na transação de quem enfileira e de novo na de quem despacha. O repositório da
 * fila usa a política de verdade por padrão: não existe jeito de montar a fila sem ela por esquecimento.
 */
export type OutboundPolicyQuestion = {
  contactId: string;
  channel: MessagingChannel;
  /** O id diz se a mensagem é uma cobrança da régua (F7-B7). */
  message: Pick<InboxMessage, 'template' | 'category' | 'initiative'> & Partial<Pick<InboxMessage, 'id' | 'resendOfMessageId'>>;
};
export type OutboundTemplateContent = { category: MessagingCategory; bodyText: string; variables: string[] };

export interface OutboundPolicy<Tx> {
  decide(tx: Tx, scope: InboxScope, question: OutboundPolicyQuestion): Promise<SendDecision>;
  template(tx: Tx, scope: InboxScope, name: string, language: string): Promise<OutboundTemplateContent | null>;
}

export function messagingOutboundPolicy(): OutboundPolicy<DatabaseTransaction> {
  const repository = new DrizzleMessagingPolicyRepository();
  const service = new MessagingPolicyService<DatabaseTransaction>(repository);
  return {
    decide: (tx, scope, { contactId, channel, message }) => service.canSend(tx, scope, {
      to: { contactId }, channel, kind: message.template ? 'modelo' : 'livre', initiative: message.initiative ?? 'resposta', category: message.category ?? 'utilidade', template: message.template ?? null,
    }),
    template: (tx, scope, name, language) => repository.findTemplate(tx, scope, name, language),
  };
}

/** A recusa ao enfileirar, com o que fazer. */
export function assertAllowed(decision: SendDecision): void {
  if (!decision.allowed) throw new InboxError(decision.code, `${decision.message} ${decision.nextStep}`, 409);
}

/** Texto do modelo com as variáveis no lugar, para a conversa mostrar o que saiu. Quem monta o envio é a Meta. */
export function renderTemplate(template: OutboundTemplateContent, params: readonly string[]): string {
  return template.bodyText.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/gu, (_match, name: string) => params[template.variables.indexOf(name)] ?? '');
}

/** Variável por nome exige `parameter_name` no envio; por número, a ordem basta. */
export const parameterNames = (variables: readonly string[]): string[] | null => (variables.length > 0 && variables.some((name) => !/^\d+$/u.test(name)) ? [...variables] : null);
