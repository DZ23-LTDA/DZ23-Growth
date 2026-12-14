import { sql } from 'drizzle-orm';

import { AuditTrailError } from './audit-trail.service.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../database/index.js';
import type { AuditEvent, AuditRequest, AuditSink } from './audit-trail.service.js';

/**
 * F1-D3: como as escritas gravam a trilha.
 *
 * Regra: o evento entra na MESMA transação da mudança. Os repositórios recebem um gancho
 * (`afterWrite`) que roda dentro da transação deles, depois da escrita e antes do COMMIT; se a
 * gravação do evento falhar, a transação inteira é desfeita e a requisição falha. Repositório em
 * memória (testes, desenvolvimento sem banco) chama o gancho sem transação, ANTES de aplicar a
 * mudança — o mesmo "tudo ou nada".
 */
export type AuditHook = (events: readonly AuditEvent[], transaction?: DatabaseTransaction) => Promise<void>;

/**
 * A gravação da trilha falhou: a mudança foi desfeita (falha fechada). 503 com mensagem que diz o
 * que aconteceu e o que fazer; a causa técnica só vai para o log.
 */
export class AuditWriteError extends Error {
  readonly statusCode = 503;
  readonly code = 'AUDIT_WRITE_FAILED';
  readonly expose = true;
  readonly responseHeaders = { 'Retry-After': '5' };

  constructor(cause?: unknown) {
    super('Não foi possível registrar esta alteração na auditoria, então nada foi gravado. Tente de novo em instantes.', cause === undefined ? undefined : { cause });
    this.name = 'AuditWriteError';
  }
}

/** A trilha do app (sempre presente no `buildApp`). Ausente só em apps de teste montados à mão. */
export function auditSinkOf(app: FastifyInstance): AuditSink | undefined {
  return app.hasDecorator('auditTrail') ? app.auditTrail : undefined;
}

/**
 * Gancho que grava os eventos na transação recebida (escopo de inquilino/empresa já é o da mudança,
 * aberto por `withTenantScope`). Sem transação, grava direto. Sem trilha registrada, não faz nada.
 */
export function auditHook(request: FastifyRequest, sink: AuditSink | undefined): AuditHook {
  return async (events, transaction) => {
    if (!sink) return;
    try {
      for (const event of events) {
        if (transaction) {
          if (!sink.recordInTransaction) {
            throw new AuditTrailError('AUDIT_EVENT_INVALID', 'trilha sem gravação na transação da mudança.');
          }
          await sink.recordInTransaction(request, event, transaction);
        } else {
          await sink.record(request, event);
        }
      }
    } catch (error) {
      throw error instanceof AuditWriteError ? error : new AuditWriteError(error);
    }
  };
}

/**
 * Grava o evento numa transação aberta com OUTRO escopo de RLS (sessão, credencial do usuário):
 * troca de empresa e 2FA. A política de inserção da `audit_trail` lê `dz23.tenant_id` e
 * `dz23.company_id`; eles são ligados (SET LOCAL) só para o INSERT e voltam ao valor anterior logo
 * depois, para o resto da transação seguir com o escopo dela. O evento precisa trazer `scope`
 * (decidido pelo servidor). Se o INSERT falhar, a transação já está perdida e é desfeita inteira.
 */
export async function recordAuditInForeignTransaction(
  sink: AuditSink,
  request: AuditRequest,
  event: AuditEvent,
  transaction: DatabaseTransaction,
): Promise<void> {
  const scope = event.scope;
  if (!scope?.tenantId?.trim() || !scope.companyId?.trim()) {
    throw new AuditTrailError('AUDIT_SCOPE_REQUIRED', 'evento sem inquilino e empresa para gravar fora do escopo de empresa.');
  }
  if (!sink.recordInTransaction) {
    throw new AuditTrailError('AUDIT_EVENT_INVALID', 'trilha sem gravação na transação da mudança.');
  }
  const executor = transaction as unknown as { execute(query: unknown): Promise<{ rows: Array<Record<string, unknown>> }> };
  const previous = await executor.execute(sql`
    SELECT
      pg_catalog.current_setting('dz23.tenant_id', true) AS tenant_id,
      pg_catalog.current_setting('dz23.company_id', true) AS company_id
  `);
  const before = previous.rows[0] ?? {};
  await executor.execute(sql`
    SELECT
      pg_catalog.set_config('dz23.tenant_id', ${scope.tenantId}, true),
      pg_catalog.set_config('dz23.company_id', ${scope.companyId}, true)
  `);
  await sink.recordInTransaction(request, event, transaction);
  await executor.execute(sql`
    SELECT
      pg_catalog.set_config('dz23.tenant_id', ${textOrEmpty(before.tenant_id)}, true),
      pg_catalog.set_config('dz23.company_id', ${textOrEmpty(before.company_id)}, true)
  `);
}

/** Grava com a transação quando existir (de outro escopo de RLS); sem ela, grava direto. Falha → AuditWriteError. */
export async function recordAuditMaybeInForeignTransaction(
  sink: AuditSink,
  request: AuditRequest,
  event: AuditEvent,
  transaction?: DatabaseTransaction,
): Promise<void> {
  try {
    if (transaction) await recordAuditInForeignTransaction(sink, request, event, transaction);
    else await sink.record(request, event);
  } catch (error) {
    throw error instanceof AuditWriteError ? error : new AuditWriteError(error);
  }
}

function textOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
