import { createHmac } from 'node:crypto';

import { currentAuditOrigin } from './audit-origin.js';
import {
  AUDIT_PERSONAL_DATA,
  AUDIT_REDACTED,
  isMaskedAuditKey,
  isMessageListAuditKey,
  isPersonalDataAuditKey,
  maskPersonalDocuments,
  messageCountLabel,
  redactAuditFieldValue,
  redactAuditValue,
} from './redact.js';

import type { FastifyRequest } from 'fastify';
import type { AuditTrailInsertRow, AuditTrailRepository, AuditTrailScope } from './audit-trail.repository.js';
import type { AuditActorKind, AuditChanges } from './audit-trail.schema.js';
import type { DatabaseTransaction } from '../database/index.js';

export interface AuditEvent {
  action: string;
  resource: string;
  recordId?: string;
  summary: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  /** Só quando quem age não é a pessoa da requisição (ex.: a Sofia agindo por ela). */
  actorKind?: AuditActorKind;
  /**
   * F1-D3: só o SERVIDOR define, nunca a partir do corpo do pedido. Para eventos em que a empresa
   * do evento não é a da sessão da requisição: login e logout (requisição sem sessão), troca de
   * empresa (o evento vai para a empresa de destino) e configurações de outra empresa do mesmo
   * login. Sem isto, vale o escopo da requisição autenticada.
   */
  scope?: AuditTrailScope;
  /** F1-D3: quem age quando a requisição ainda não tem ator (login). Mesma regra de `scope`. */
  actorId?: string;
}

/**
 * FIX-F5-O3 (B4): o que a trilha lê da requisição — a do HTTP (`FastifyRequest` cabe aqui) ou a sintética das rotinas e do
 * sistema (`{ id, ip: undefined, authenticated: false }`), sem cast. O ator vem do evento (`actorId`/`actorKind`) quando a
 * requisição não tem sessão.
 */
export type AuditRequest = {
  readonly id?: string;
  readonly ip?: string | undefined;
  readonly authenticated?: boolean;
  readonly actor?: FastifyRequest['actor'] | undefined;
  readonly membershipContext?: FastifyRequest['membershipContext'] | undefined;
};

export interface AuditSink {
  record(request: AuditRequest, event: AuditEvent): Promise<void>;
  /**
   * F1-FIX3 item 6: grava o evento na transação da mudança (`transaction` é a de withTenantScope
   * do repositório que muda). Se falhar, a mudança é desfeita junto.
   */
  recordInTransaction?(request: AuditRequest, event: AuditEvent, transaction: DatabaseTransaction): Promise<void>;
}

export type AuditTrailErrorCode =
  | 'AUDIT_SCOPE_REQUIRED'
  | 'AUDIT_EVENT_INVALID'
  | 'AUDIT_IP_SALT_REQUIRED';

export class AuditTrailError extends Error {
  constructor(readonly code: AuditTrailErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'AuditTrailError';
  }
}

export type AuditTrailServiceOptions = {
  repository: AuditTrailRepository;
  /** AUDIT_IP_SALT. Obrigatório (>= 32 caracteres) em produção. */
  ipSalt?: string | undefined;
  nodeEnv: 'development' | 'test' | 'production';
};

export const AUDIT_IP_SALT_MIN_LENGTH = 32;
export const AUDIT_SUMMARY_MAX_LENGTH = 500;
/** Sal só de desenvolvimento/teste, para o hash continuar estável sem configurar nada. */
const developmentIpSalt = 'dz23-audit-ip-salt-somente-desenvolvimento';
const identifierPattern = /^[a-z][a-z0-9_]*(?:[.:-][a-z0-9_]+)*$/u;
const maxIdentifierLength = 80;
const maxRecordIdLength = 200;

/**
 * F1-D1: grava um evento na trilha única (audit_trail). O escopo (inquilino, empresa, ator) vem
 * da requisição já autenticada; sem inquilino e empresa nada é gravado (falha fechado). O diff
 * guarda só os campos alterados e passa pela máscara; o IP vira HMAC-SHA-256 com o sal.
 */
export class AuditTrailService implements AuditSink {
  private readonly repository: AuditTrailRepository;
  private readonly ipSalt: string;

  constructor(options: AuditTrailServiceOptions) {
    const salt = options.ipSalt?.trim();
    if (options.nodeEnv === 'production' && (!salt || salt.length < AUDIT_IP_SALT_MIN_LENGTH)) {
      throw new AuditTrailError('AUDIT_IP_SALT_REQUIRED', `defina AUDIT_IP_SALT com pelo menos ${AUDIT_IP_SALT_MIN_LENGTH} caracteres em produção.`);
    }
    this.repository = options.repository;
    this.ipSalt = salt || developmentIpSalt;
  }

  async record(request: AuditRequest, event: AuditEvent): Promise<void> {
    await this.repository.insert(this.buildRow(request, event));
  }

  /** F1-FIX3 item 6: sem gravação transacional no repositório, falha (nunca grava fora da transação). */
  async recordInTransaction(request: AuditRequest, event: AuditEvent, transaction: DatabaseTransaction): Promise<void> {
    const row = this.buildRow(request, event);
    if (!this.repository.insertInTransaction) {
      throw new AuditTrailError('AUDIT_EVENT_INVALID', 'repositório da trilha sem gravação na transação da mudança.');
    }
    await this.repository.insertInTransaction(transaction, row);
  }

  buildRow(request: AuditRequest, event: AuditEvent): AuditTrailInsertRow {
    const tenantId = (event.scope?.tenantId ?? request.membershipContext?.tenantId ?? request.actor?.tenantId)?.trim();
    const companyId = (event.scope?.companyId ?? request.membershipContext?.companyId ?? request.actor?.companyId)?.trim();
    if (!tenantId || !companyId) {
      throw new AuditTrailError('AUDIT_SCOPE_REQUIRED', 'evento de auditoria sem inquilino e empresa.');
    }
    const action = validIdentifier(event.action, 'action');
    const resource = validIdentifier(event.resource, 'resource');
    const recordId = event.recordId?.trim() || null;
    if (recordId && recordId.length > maxRecordIdLength) {
      throw new AuditTrailError('AUDIT_EVENT_INVALID', 'recordId longo demais.');
    }
    const summary = sanitizeSummary(event.summary);
    const via = currentAuditOrigin();

    return {
      tenantId,
      companyId,
      actorId: event.actorId?.trim() || request.actor?.id?.trim() || request.membershipContext?.actorId?.trim() || 'system',
      actorKind: event.actorKind ?? actorKindFromRequest(request),
      action,
      resource,
      recordId,
      summary,
      changes: computeAuditChanges(event.before, event.after),
      requestId: typeof request.id === 'string' && request.id.length > 0 ? request.id.slice(0, 200) : null,
      ipHash: hashIp(request.ip, this.ipSalt),
      ...(via ? { via } : {}),
    };
  }
}

/**
 * Só os campos que mudaram, como `{ campo: [antes, depois] }` (lado ausente = null), já
 * mascarados. Sem antes e sem depois: null. Campo sensível alterado aparece com os dois lados
 * "[oculto]" (credencial) ou "[dado pessoal]" (F1-FIX5): fica registrado que mudou, nunca o valor.
 */
export function computeAuditChanges(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
): AuditChanges | null {
  if (!before && !after) return null;
  const previous = before ?? {};
  const next = after ?? {};
  const keys = [...new Set([...Object.keys(previous), ...Object.keys(next)])];
  const changes: AuditChanges = {};
  for (const key of keys) {
    const oldValue = previous[key] ?? null;
    const newValue = next[key] ?? null;
    if (stableJson(oldValue) === stableJson(newValue)) continue;
    changes[key] = isMaskedAuditKey(key)
      ? [AUDIT_REDACTED, AUDIT_REDACTED]
      : isPersonalDataAuditKey(key)
        ? [AUDIT_PERSONAL_DATA, AUDIT_PERSONAL_DATA]
        : isMessageListAuditKey(key)
          // F1-FIX6 item 8: lista de mensagens vira só a contagem; o corpo nunca é gravado.
          ? [messageListChange(oldValue), messageListChange(newValue)]
          // F1-FIX12: identificador sem máscara de telefone; o resto pela regra do valor.
          : [redactAuditFieldValue(key, oldValue), redactAuditFieldValue(key, newValue)];
  }
  return changes;
}

function messageListChange(value: unknown): unknown {
  return Array.isArray(value) ? messageCountLabel(value) : redactAuditValue(value);
}

function actorKindFromRequest(request: AuditRequest): AuditActorKind {
  if (!request.authenticated || !request.actor || request.actor.role === 'system') return 'system';
  const membership = request.membershipContext;
  const roles = [membership?.companyRole, membership?.tenantRole, request.actor.membershipRole];
  return roles.includes('accountant') ? 'contador' : 'user';
}

function validIdentifier(value: string, field: 'action' | 'resource'): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || trimmed.length > maxIdentifierLength || !identifierPattern.test(trimmed)) {
    throw new AuditTrailError('AUDIT_EVENT_INVALID', `${field} fora do formato (minúsculas, números, _ . : -).`);
  }
  return trimmed;
}

function sanitizeSummary(value: string): string {
  const withoutControl = [...(typeof value === 'string' ? value : '')]
    .map((character) => (isControlCharacter(character) ? ' ' : character))
    .join('');
  const flattened = withoutControl.replace(/ {2,}/gu, ' ').trim();
  if (!flattened) throw new AuditTrailError('AUDIT_EVENT_INVALID', 'resumo vazio.');
  return maskPersonalDocuments(flattened).slice(0, AUDIT_SUMMARY_MAX_LENGTH);
}

function isControlCharacter(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code < 0x20 || code === 0x7f;
}

function hashIp(ip: string | undefined, salt: string): string | null {
  const normalized = ip?.trim();
  if (!normalized) return null;
  const withoutIpv6Prefix = normalized.startsWith('::ffff:') ? normalized.slice(7) : normalized;
  return createHmac('sha256', salt).update(withoutIpv6Prefix).digest('hex');
}

/** JSON com chaves ordenadas: compara objetos sem depender da ordem das chaves. */
function stableJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(sortKeys);
  return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
    .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]));
}
