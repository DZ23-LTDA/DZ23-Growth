import type { AuditOrigin } from '../audit-trail/audit-origin.js';

export type InboxScope = { tenantId: string; companyId: string };
export type InboxPriority = 'low' | 'normal' | 'high' | 'urgent';
export type InboxStatus = 'open' | 'pending' | 'assigned' | 'resolved';
export type InboxChannel = 'meta_whatsapp' | 'evolution' | 'web_chat';

export type InboxQueue = InboxScope & { id: string; name: string; routingMode: 'manual' | 'round_robin' | 'least_loaded' | 'sla'; maxConcurrentPerAgent: number; timezone: string; active: boolean };
export type InboxTeamMember = InboxScope & { id: string; teamId: string; queueId: string; actorId: string; capacity: number; availability: 'online' | 'busy' | 'offline' };
export type InboxTeam = InboxScope & { id: string; queueId: string; name: string; active: boolean };
export type InboxBusinessHour = InboxScope & { id: string; queueId: string; weekday: number; opensAt: string; closesAt: string };
export type InboxHoliday = InboxScope & { id: string; queueId: string; holidayDate: string; name: string };
export type InboxLabel = InboxScope & { id: string; name: string; color: string };
export type InboxMacro = InboxScope & { id: string; title: string; body: string; active: boolean; createdBy: string };
export type InboxMention = { actorId: string; offset: number; length: number };
export type InboxConversationRecipient = {
  externalId: string;
  displayName: string;
  email?: string;
  phone?: string;
};
export type InboxConversation = InboxScope & { id: string; queueId: string; customerName: string; channel: InboxChannel; status: InboxStatus; priority: InboxPriority; assigneeActorId?: string; assigneeTeamId?: string; version: number; unreadCount: number; firstResponseDueAt?: Date; resolutionDueAt?: Date; firstRespondedAt?: Date; resolvedAt?: Date; createdAt: Date; updatedAt: Date; recipient?: InboxConversationRecipient; providerConversationId?: string };
export type InboxMessage = InboxScope & { id: string; conversationId: string; direction: 'inbound' | 'outbound' | 'internal'; kind: 'text' | 'audio' | 'image' | 'document' | 'system'; body: string; mentions: InboxMention[]; authorActorId?: string; mediaAssetId?: string; deliveryStatus: 'accepted' | 'queued' | 'sent' | 'delivered' | 'read' | 'failed' | 'uncertain'; idempotencyKey: string; createdAt: Date; /** F0-D8d: reenvio manual desta mensagem original (no máximo um por original). */ resendOfMessageId?: string;
  /** F7-B1: modelo aprovado. As variáveis podem ter dado do cliente. */
  template?: { name: string; language: string; params: string[] };
  category?: 'utilidade' | 'marketing' | 'autenticacao';
  /** F7-B1: quem começou. Ausente = resposta de quem atende. */
  initiative?: 'resposta' | 'empresa' | 'confirmacao_saida';
  /** F7-B1: por que não saiu, em código estável. */
  reasonCode?: string };
export type InboxAuditEvent = InboxScope & { id: string; conversationId?: string; actorId: string; action: string; expectedVersion?: number; resultingVersion?: number; metadata: Record<string, unknown>; createdAt: Date; /** Só na leitura: a IA conectada que fez isto em nome da pessoa. Quem grava é o valor padrão da coluna. */ via?: AuditOrigin };
export type BusinessWindow = { weekday: number; opensAt: string; closesAt: string };

export class InboxError extends Error {
  constructor(public readonly code: string, message: string, public readonly statusCode: number) { super(message); }
}
