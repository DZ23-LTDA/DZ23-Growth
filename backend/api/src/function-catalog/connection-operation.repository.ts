/**
 * F7-K4 (R-F7-74): o pedido de uma conexão, em `agent_tool_operations`. A mesma tabela da C5, mas cada caminho só enxerga o seu: aqui, só
 * linha com `connection_id`; na C5, só linha sem.
 *
 * Quem decide o que pode mudar é o banco (gatilho da migração 001210): conteúdo, prévia, valor e prazo não mudam, e o estado só anda para a
 * frente. `start` é a única porta para `running`: troca condicional numa linha travada, então de vinte confirmações juntas uma ganha.
 */
import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { canonicalJson, sha256 } from '../agent-executions/action-preview.js';
import { rowsOf } from '../connection-permissions/connection-permissions.repository.js';
import { IntegrationCredentialCrypto } from '../integration-connections/integration-credential.crypto.js';

import type { SQL } from 'drizzle-orm';
import type { ConnectionScope } from '../connection-permissions/types.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { EncryptedCredentialEnvelope } from '../integration-connections/integration-connection.types.js';

export type OperationStatus = 'pending_approval' | 'running' | 'completed' | 'failed' | 'uncertain' | 'cancelled' | 'denied' | 'expired';

/** O que a pessoa lê. Texto que veio do cadastro já está limpo, cortado e entre aspas. */
export interface OperationPreview {
  summary: string;
  /** `null` = a ação não tem valor, ou não dá para saber (e aí vai para a tela). */
  amountCents: number | null;
  effects: string[];
  reversible: boolean;
  undoNote: string | null;
  recipients: string[];
}

export interface OperationOutput { status: number | null; data: unknown; foreignText: boolean; notice: string | null; /** O motivo da recusa, como a tela diz. */ message: string | null }

export interface ConnectionOperation extends ConnectionScope {
  id: string;
  connectionId: string;
  functionKey: string;
  requestedBy: string;
  requestId: string;
  idempotencyKey: string;
  status: OperationStatus;
  payloadHash: string;
  /** Como a IA mandou, sem a chave de repetição. */
  input: unknown;
  previewHash: string;
  preview: OperationPreview;
  fingerprint: string;
  needsScreen: boolean;
  touchReason: string | null;
  /** Quem confirmou na tela. Vazio = confirmado pela conexão. */
  approvedBy: string | null;
  expired: boolean;
  /** Em andamento há mais tempo do que qualquer rota leva: quem rodava caiu. */
  abandoned: boolean;
  expiresAt: Date;
  completedAt: Date | null;
  errorCode: string | null;
  output: OperationOutput | null;
}

export type NewOperation = Pick<ConnectionOperation, 'tenantId' | 'companyId' | 'id' | 'connectionId' | 'functionKey' | 'requestedBy' | 'requestId' | 'idempotencyKey' | 'payloadHash' | 'input' | 'previewHash' | 'preview' | 'fingerprint' | 'touchReason'>;
export type OperationEvent = { action: string; outcome: 'success' | 'rejected' | 'failed'; actorId: string; requestId: string; errorCode?: string | undefined };

/** Muito além do tempo de uma rota (30 s). O mesmo prazo do limite (`usage.ts`). */
const ABANDONED_MINUTES = 10;

export class ConnectionOperationRepository {
  private readonly crypto: IntegrationCredentialCrypto;

  constructor(private readonly database: Pick<DatabaseService, 'withTenantScope'>, secret: string) {
    this.crypto = new IntegrationCredentialCrypto({ secret, keyId: 'agent-tool-payload-v1' });
  }

  find(scope: ConnectionScope, id: string): Promise<ConnectionOperation | undefined> {
    return this.inScope(scope, (tx) => this.read(tx, scope, sql`id = ${id}::uuid`));
  }

  findByKey(scope: ConnectionScope, idempotencyKey: string): Promise<ConnectionOperation | undefined> {
    return this.inScope(scope, (tx) => this.read(tx, scope, sql`idempotency_key = ${idempotencyKey}`));
  }

  /** Dois pedidos com a mesma chave: vale o primeiro, e os dois recebem o que está gravado. */
  insert(operation: NewOperation, event: OperationEvent): Promise<ConnectionOperation> {
    return this.inScope(operation, (tx) => this.insertIn(tx, operation, event));
  }

  /** O registro mudou: o pedido antigo morre e o novo nasce na mesma transação. `undefined` = o antigo já não esperava confirmação. */
  replace(old: ConnectionOperation, next: NewOperation, event: OperationEvent): Promise<ConnectionOperation | undefined> {
    return this.inScope(old, async (tx) => {
      if (!await this.move(tx, old, 'pending_approval', 'cancelled', sql`, error_code = 'OPERATION_CHANGED', completed_at = pg_catalog.clock_timestamp()`)) return undefined;
      await this.record(tx, old, { ...event, action: 'connection.operation.changed', outcome: 'rejected', errorCode: 'OPERATION_CHANGED' });
      return this.insertIn(tx, next, event);
    });
  }

  /**
   * `true` = esta chamada, e só ela, executa. `check` roda na mesma transação, com o pedido travado; recusar ali não deixa nada para trás.
   * `approvedBy`: a pessoa que confirmou na tela.
   */
  start(operation: ConnectionOperation, event: OperationEvent, check: (tx: DatabaseTransaction) => Promise<void>, approvedBy?: string): Promise<boolean> {
    return this.inScope(operation, async (tx) => {
      const [locked] = await rowsOf(tx, sql`SELECT status, expires_at > pg_catalog.clock_timestamp() AS alive, needs_screen FROM public.agent_tool_operations WHERE ${this.at(operation)} FOR UPDATE`);
      if (locked?.status !== 'pending_approval' || locked.alive !== true || (locked.needs_screen === true && approvedBy === undefined)) return false;
      await check(tx);
      const approval = approvedBy === undefined ? sql`` : sql`, approved_by = ${approvedBy}, approved_at = pg_catalog.clock_timestamp()`;
      await this.move(tx, operation, 'pending_approval', 'running', sql`, started_at = pg_catalog.clock_timestamp()${approval}`);
      await this.record(tx, operation, event);
      return true;
    });
  }

  /** `false` = outra chamada já tinha dito o resultado. */
  finish(operation: ConnectionOperation, from: 'running' | 'uncertain', to: 'completed' | 'failed' | 'uncertain', output: OperationOutput, event: OperationEvent): Promise<boolean> {
    const text = canonicalJson(output);
    const envelope = JSON.stringify(this.crypto.encrypt(text, this.context(operation)));
    return this.inScope(operation, async (tx) => {
      const done = to === 'uncertain' ? sql`` : sql`, completed_at = pg_catalog.clock_timestamp()`;
      if (!await this.move(tx, operation, from, to, sql`, output_hash = ${sha256(text)}, output_envelope = ${envelope}::jsonb, error_code = ${event.errorCode ?? null}${done}`)) return false;
      await this.record(tx, operation, event);
      return true;
    });
  }

  /** Só a pessoa, na tela, termina. De `running` só quando nada rodou: o limite acabou entre a conferência e a reserva. */
  sendToScreen(operation: ConnectionOperation, from: 'pending_approval' | 'running', reason: string, event: OperationEvent): Promise<boolean> {
    return this.inScope(operation, async (tx) => {
      if (!await this.move(tx, operation, from, 'pending_approval', sql`, needs_screen = true, touch_reason = ${reason}`)) return false;
      await this.record(tx, operation, event);
      return true;
    });
  }

  close(operation: ConnectionOperation, to: 'cancelled' | 'expired', event: OperationEvent): Promise<boolean> {
    return this.inScope(operation, async (tx) => {
      if (!await this.move(tx, operation, 'pending_approval', to, sql`, error_code = ${event.errorCode ?? null}, completed_at = pg_catalog.clock_timestamp()`)) return false;
      await this.record(tx, operation, event);
      return true;
    });
  }

  /** Pedido igual concluído na empresa nas últimas 24 horas, por qualquer conexão. */
  lastSame(scope: ConnectionScope, payloadHash: string, exceptId: string): Promise<Date | undefined> {
    return this.inScope(scope, async (tx) => {
      const [row] = await rowsOf(tx, sql`SELECT completed_at FROM public.agent_tool_operations WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND connection_id IS NOT NULL
        AND payload_hash = ${payloadHash} AND status = 'completed' AND id <> ${exceptId}::uuid AND completed_at > pg_catalog.clock_timestamp() - '24:00:00'::interval ORDER BY completed_at DESC LIMIT 1`);
      return row ? new Date(String(row.completed_at)) : undefined;
    });
  }

  note(operation: ConnectionOperation, event: OperationEvent): Promise<void> {
    return this.inScope(operation, (tx) => this.record(tx, operation, event));
  }

  private inScope<T>({ tenantId, companyId }: ConnectionScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.database.withTenantScope({ tenantId, companyId }, work);
  }

  private at({ tenantId, companyId, id }: ConnectionScope & { id: string }): SQL {
    return sql`tenant_id = ${tenantId} AND company_id = ${companyId} AND id = ${id}::uuid AND connection_id IS NOT NULL`;
  }

  private context({ tenantId, companyId, id }: ConnectionScope & { id: string }) {
    return { tenantId, companyId, providerId: 'agent-tools', connectionId: `agent-tool:${id}` };
  }

  private async move(tx: DatabaseTransaction, operation: ConnectionOperation, from: OperationStatus, to: OperationStatus, more: SQL): Promise<boolean> {
    return (await rowsOf(tx, sql`UPDATE public.agent_tool_operations SET status = ${to}${more} WHERE ${this.at(operation)} AND status = ${from} RETURNING id`)).length === 1;
  }

  private async insertIn(tx: DatabaseTransaction, operation: NewOperation, event: OperationEvent): Promise<ConnectionOperation> {
    const context = this.context(operation);
    const [payload, preview] = [operation.input, operation.preview].map((value) => JSON.stringify(this.crypto.encrypt(canonicalJson(value ?? null), context)));
    const created = await rowsOf(tx, sql`WITH clock AS (SELECT pg_catalog.clock_timestamp() AS now)
      INSERT INTO public.agent_tool_operations (id, tenant_id, company_id, agent_id, connection_id, tool_name, function_key, requested_by, request_id, idempotency_key, approval_class, status, explanation,
        payload_hash, payload_envelope, preview_hash, preview_envelope, record_fingerprint, amount_cents, needs_screen, touch_reason, cost_units, created_at, expires_at)
      SELECT ${operation.id}::uuid, ${operation.tenantId}, ${operation.companyId}, ${operation.connectionId}::uuid, ${operation.connectionId}::uuid, ${operation.functionKey}, ${operation.functionKey}, ${operation.requestedBy},
        ${operation.requestId}, ${operation.idempotencyKey}, 'human_required', 'pending_approval', 'Pedido de uma conexão de IA.', ${operation.payloadHash}, ${payload}::jsonb, ${operation.previewHash}, ${preview}::jsonb,
        ${operation.fingerprint}, ${operation.preview.amountCents}::bigint, ${operation.touchReason !== null}, ${operation.touchReason}, 0, clock.now, clock.now + '00:10:00'::interval FROM clock
      ON CONFLICT (tenant_id, company_id, idempotency_key) DO NOTHING RETURNING id`);
    if (created.length === 1) await this.record(tx, operation, event);
    const stored = await this.read(tx, operation, sql`idempotency_key = ${operation.idempotencyKey}`);
    if (!stored) throw new Error('CONNECTION_OPERATION_WRITE_FAILED');
    return stored;
  }

  private async record(tx: DatabaseTransaction, { tenantId, companyId, id, connectionId }: Pick<ConnectionOperation, 'tenantId' | 'companyId' | 'id' | 'connectionId'>, event: OperationEvent): Promise<void> {
    await tx.execute(sql`INSERT INTO public.agent_tool_audit_events (id, tenant_id, company_id, operation_id, agent_id, actor_id, request_id, action, outcome, error_code, occurred_at)
      VALUES (${randomUUID()}::uuid, ${tenantId}, ${companyId}, ${id}::uuid, ${connectionId}::uuid, ${event.actorId}, ${event.requestId}, ${event.action}, ${event.outcome}, ${event.errorCode ?? null}, pg_catalog.clock_timestamp())`);
  }

  private async read(tx: DatabaseTransaction, scope: ConnectionScope, where: SQL): Promise<ConnectionOperation | undefined> {
    const [row] = await rowsOf(tx, sql`SELECT id::text AS id, connection_id::text AS connection_id, function_key, requested_by, request_id, idempotency_key, status, payload_hash, payload_envelope, preview_hash, preview_envelope,
        record_fingerprint, needs_screen, touch_reason, approved_by, expires_at, completed_at, error_code, output_envelope, expires_at <= pg_catalog.clock_timestamp() AS expired,
        COALESCE(started_at < pg_catalog.clock_timestamp() - pg_catalog.make_interval(mins => ${ABANDONED_MINUTES}), false) AS abandoned
      FROM public.agent_tool_operations WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND connection_id IS NOT NULL AND ${where}`);
    if (!row) return undefined;
    const id = String(row.id);
    const open = (envelope: unknown): unknown => JSON.parse(this.crypto.decrypt(envelope as EncryptedCredentialEnvelope, this.context({ ...scope, id })));
    return {
      tenantId: scope.tenantId, companyId: scope.companyId, id, connectionId: String(row.connection_id), functionKey: String(row.function_key), requestedBy: String(row.requested_by), requestId: String(row.request_id),
      idempotencyKey: String(row.idempotency_key), status: row.status as OperationStatus, payloadHash: String(row.payload_hash), input: open(row.payload_envelope), previewHash: String(row.preview_hash),
      preview: open(row.preview_envelope) as OperationPreview, fingerprint: String(row.record_fingerprint), needsScreen: row.needs_screen === true, touchReason: textOf(row.touch_reason), approvedBy: textOf(row.approved_by),
      expired: row.expired === true, abandoned: row.abandoned === true, expiresAt: new Date(String(row.expires_at)), completedAt: row.completed_at ? new Date(String(row.completed_at)) : null, errorCode: textOf(row.error_code),
      output: row.output_envelope ? open(row.output_envelope) as OperationOutput : null,
    };
  }
}

const textOf = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));