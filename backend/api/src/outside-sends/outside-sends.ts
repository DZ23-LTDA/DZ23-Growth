import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { currentAuditOrigin } from '../audit-trail/audit-origin.js';
import { markQueued } from '../security/leaving-port.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { EncryptedCredentialEnvelope } from '../integration-connections/index.js';

/**
 * F7-FILA-EXTERNA (PEND-268, R-F7-88): a fila do que sai do DZ23 (tabela `outside_sends`, migração 20270101001840).
 *
 *   gravar     `enqueue`, na MESMA transação do registro. Desfeita ela, nada sai.
 *   vez        `claim`: um só manda. A tela, logo depois de gravar, e a rotina usam a mesma vez, que vence em 2 minutos. O pedido só sai do banco com ela.
 *   concluir   `finish`, na transação que grava o resultado no registro. `false` = a vez venceu, ou é de outro.
 *
 * Quem caiu no meio perde a vez, e a rotina repete o MESMO pedido. Por isso quem manda confere antes o que já existe lá fora, ou leva uma chave que quem
 * recebe reconhece. Terminou em `nao_saiu` ou `incerto`: é pendência de quem pediu.
 */
export const CHARGE_SEND_KINDS = ['cobranca_gerar', 'cobranca_cancelar', 'cobranca_reemitir', 'cobranca_consultar'] as const;
/** Bloco b: os eventos da nota (`fiscal/events/event-sends.ts`). */
export const FISCAL_SEND_KINDS = ['nota_cancelar', 'nota_corrigir', 'nota_inutilizar', 'nota_manifestar'] as const;
export type FiscalSendKind = (typeof FISCAL_SEND_KINDS)[number];
export type OutsideSendKind = (typeof CHARGE_SEND_KINDS)[number] | FiscalSendKind;
export type OutsideSendState = 'aguardando' | 'enviando' | 'enviado' | 'nao_saiu' | 'incerto';

export interface OutsideSendScope { tenantId: string; companyId: string }
export interface NewOutsideSend { id: string; kind: OutsideSendKind; recordId: string; /** Diz qual pedido é este: o mesmo de novo se junta ao que está aberto. */ sendKey: string; request?: EncryptedCredentialEnvelope; requestedBy: string }
export interface OutsideSend { id: string; kind: OutsideSendKind; recordId: string; sendKey: string; state: OutsideSendState; code: string | null; requestedBy: string; createdAt: string; updatedAt: string; /** Quando a rotina volta a ele, se está esperando. */ nextAttemptAt: string | null }
/** A vez: quem a tem é o único que pode mandar e concluir. */
export interface OutsideTurn { id: string; kind: OutsideSendKind; recordId: string; sendKey: string; request: EncryptedCredentialEnvelope | null; requestedBy: string; attempts: number; createdAt: string; token: string }
export type OutsideOutcome = { state: 'enviado' | 'nao_saiu' | 'incerto'; code?: string } | { state: 'de_novo'; code: string; retryInSeconds: number };

export interface OutsideSendsRepository<Tx = DatabaseTransaction> {
  /** Grava o pedido, ou devolve o que já está aberto para o registro (`created: false`). A consulta não disputa com os outros. */
  enqueue(tx: Tx, scope: OutsideSendScope, send: NewOutsideSend): Promise<{ id: string; kind: OutsideSendKind; sendKey: string; created: boolean }>;
  /** `id`: aquele, sem esperar a hora. `null`: o próximo vencido. */
  claim(tx: Tx, scope: OutsideSendScope, id: string | null, kinds: readonly OutsideSendKind[]): Promise<OutsideTurn | null>;
  finish(tx: Tx, scope: OutsideSendScope, turn: OutsideTurn, outcome: OutsideOutcome): Promise<boolean>;
  /** O último pedido de cada registro, sem as consultas. */
  latest(tx: Tx, scope: OutsideSendScope, recordIds: readonly string[]): Promise<Map<string, OutsideSend>>;
  /** Das consultas cuja chave começa com `prefix`, a última de cada registro e chave. */
  lastLooks(tx: Tx, scope: OutsideSendScope, recordIds: readonly string[], prefix: string): Promise<OutsideSend[]>;
  /** Algum pedido deste registro, fora `exceptId`, terminou sem ninguém saber se saiu? */
  doubted(tx: Tx, scope: OutsideSendScope, recordId: string, exceptId: string): Promise<boolean>;
  /** Só apaga o que teve desfecho: o último pedido do registro que não saiu, ou ficou incerto, permanece. */
  purge(tx: Tx, scope: OutsideSendScope, days: number, limit: number): Promise<number>;
}

const iso = (value: unknown) => new Date(value as string | Date).toISOString();
const OPEN: ReadonlySet<OutsideSendState> = new Set(['aguardando', 'enviando']);
/**
 * A reserva da rotina que manda a fila de uma empresa. Se o programa cair no meio, os outros envios da empresa esperam até isto, e não os 10 minutos das outras
 * rotinas. Não é ela que evita repetir: é a vez de cada envio, que dura 2 minutos no banco, e quem volta pergunta antes de mandar.
 */
export const SENDS_LEASE_MS = 60_000;

const toSend = (row: Record<string, unknown>): OutsideSend => ({ id: String(row.id), kind: row.kind as OutsideSendKind, recordId: String(row.record_id), sendKey: String(row.send_key),
  state: row.state as OutsideSendState, code: (row.result_code as string | null) ?? null, requestedBy: String(row.requested_by), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
  nextAttemptAt: row.next_attempt_at ? iso(row.next_attempt_at) : null });
const codeOf = (code: string | undefined): string | null => (code === undefined ? null : /^[A-Z][A-Z0-9_]{0,99}$/u.test(code) ? code : 'OUTSIDE_SEND_FAILED');

export class DrizzleOutsideSendsRepository implements OutsideSendsRepository<DatabaseTransaction> {
  async enqueue(tx: DatabaseTransaction, scope: OutsideSendScope, send: NewOutsideSend) {
    markQueued('fila de envio');
    const { rows: [created] } = await tx.execute(sql`
      INSERT INTO public.outside_sends (id, tenant_id, company_id, kind, record_id, send_key, request, requested_by, operation_id)
      VALUES (${send.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${send.kind}, ${send.recordId}::uuid, ${send.sendKey}, ${send.request ? JSON.stringify(send.request) : null}::jsonb,
              ${send.requestedBy}, ${currentAuditOrigin()?.operationId ?? null}::uuid)
      ON CONFLICT (tenant_id, company_id, record_id, (kind = 'cobranca_consultar'::text)) WHERE (state = ANY (ARRAY['aguardando'::text, 'enviando'::text])) DO NOTHING
      RETURNING id`);
    if (created) return { id: send.id, kind: send.kind, sendKey: send.sendKey, created: true };
    const { rows: [open] } = await tx.execute(sql`
      SELECT id, kind, send_key FROM public.outside_sends
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND record_id = ${send.recordId}::uuid AND state = ANY (ARRAY['aguardando'::text, 'enviando'::text])
         AND (kind = 'cobranca_consultar'::text) = ${send.kind === 'cobranca_consultar'}`) as { rows: Array<{ id: string; kind: OutsideSendKind; send_key: string }> };
    // Terminou entre um comando e outro: quem chama lê o registro de novo.
    return open ? { id: open.id, kind: open.kind, sendKey: open.send_key, created: false } : { id: send.id, kind: send.kind, sendKey: send.sendKey, created: false };
  }

  async claim(tx: DatabaseTransaction, _scope: OutsideSendScope, id: string | null, kinds: readonly OutsideSendKind[]): Promise<OutsideTurn | null> {
    const { rows: [row] } = await tx.execute(sql`SELECT * FROM dz23_private.outside_send_claim(${id}::uuid, ${`{${kinds.join(',')}}`}::text[])`) as { rows: Array<Record<string, unknown>> };
    return row ? { id: String(row.id), kind: row.kind as OutsideSendKind, recordId: String(row.record_id), sendKey: String(row.send_key), request: (row.request as EncryptedCredentialEnvelope | null) ?? null,
      requestedBy: String(row.requested_by), attempts: Number(row.attempts), createdAt: iso(row.created_at), token: String(row.lease_token) } : null;
  }

  async finish(tx: DatabaseTransaction, _scope: OutsideSendScope, turn: OutsideTurn, outcome: OutsideOutcome): Promise<boolean> {
    const retry = outcome.state === 'de_novo' ? outcome.retryInSeconds : null;
    const { rows: [row] } = await tx.execute(sql`SELECT dz23_private.outside_send_finish(${turn.id}::uuid, ${turn.token}::uuid, ${outcome.state}, ${codeOf(outcome.code)}, ${retry}::integer) AS done`);
    return row?.done === true;
  }

  async latest(tx: DatabaseTransaction, scope: OutsideSendScope, recordIds: readonly string[]): Promise<Map<string, OutsideSend>> {
    if (recordIds.length === 0) return new Map();
    const { rows } = await tx.execute(sql`
      SELECT DISTINCT ON (record_id) id, kind, record_id, send_key, state, result_code, requested_by, created_at, updated_at, next_attempt_at FROM public.outside_sends
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND record_id = ANY (${`{${recordIds.join(',')}}`}::uuid[]) AND kind <> 'cobranca_consultar'
       ORDER BY record_id, created_at DESC, id`) as { rows: Array<Record<string, unknown>> };
    return new Map(rows.map((row) => [String(row.record_id), toSend(row)]));
  }

  async lastLooks(tx: DatabaseTransaction, scope: OutsideSendScope, recordIds: readonly string[], prefix: string): Promise<OutsideSend[]> {
    if (recordIds.length === 0) return [];
    const { rows } = await tx.execute(sql`
      SELECT DISTINCT ON (record_id, send_key) id, kind, record_id, send_key, state, result_code, requested_by, created_at, updated_at, next_attempt_at FROM public.outside_sends
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND record_id = ANY (${`{${recordIds.join(',')}}`}::uuid[]) AND kind = 'cobranca_consultar'
         AND pg_catalog.starts_with(send_key, ${prefix})
       ORDER BY record_id, send_key, created_at DESC, id`) as { rows: Array<Record<string, unknown>> };
    return rows.map(toSend);
  }

  async doubted(tx: DatabaseTransaction, scope: OutsideSendScope, recordId: string, exceptId: string): Promise<boolean> {
    const { rows: [row] } = await tx.execute(sql`
      SELECT EXISTS (SELECT 1 FROM public.outside_sends WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND record_id = ${recordId}::uuid
         AND id <> ${exceptId}::uuid AND kind <> 'cobranca_consultar' AND state = 'incerto') AS found`);
    return row?.found === true;
  }

  async purge(tx: DatabaseTransaction, _scope: OutsideSendScope, days: number, limit: number): Promise<number> {
    const { rows: [row] } = await tx.execute(sql`SELECT dz23_private.outside_send_purge(${days}, ${limit}) AS removed`);
    return Number(row?.removed ?? 0);
  }
}

type Stored = OutsideSend & { scope: OutsideSendScope; request: EncryptedCredentialEnvelope | null; attempts: number; nextAt: number; leaseUntil: number; token: string | null };
const LEASE_MS = 120_000;
const shown = ({ id, kind, recordId, sendKey, state, code, requestedBy, createdAt, updatedAt, nextAt }: Stored): OutsideSend => ({ id, kind, recordId, sendKey, state, code, requestedBy, createdAt, updatedAt,
  nextAttemptAt: state === 'aguardando' ? new Date(nextAt).toISOString() : null });

/** As mesmas regras, sem banco (app de teste e testes de unidade). */
export class InMemoryOutsideSendsRepository implements OutsideSendsRepository<unknown> {
  private rows: Stored[] = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

  snapshot(): () => void {
    const before = structuredClone(this.rows);
    return () => { this.rows = before; };
  }

  all(): Stored[] { return structuredClone(this.rows); }

  private in(scope: OutsideSendScope): Stored[] { return this.rows.filter((row) => row.scope.tenantId === scope.tenantId && row.scope.companyId === scope.companyId); }

  async enqueue(_tx: unknown, scope: OutsideSendScope, send: NewOutsideSend) {
    markQueued('fila de envio');
    const open = this.in(scope).find((row) => row.recordId === send.recordId && OPEN.has(row.state) && (row.kind === 'cobranca_consultar') === (send.kind === 'cobranca_consultar'));
    if (open) return { id: open.id, kind: open.kind, sendKey: open.sendKey, created: false };
    const at = this.now();
    this.rows.push({ ...structuredClone(send), request: send.request ?? null, scope: { ...scope }, state: 'aguardando', code: null, attempts: 0, nextAt: at.getTime(), leaseUntil: 0, token: null, createdAt: at.toISOString(), updatedAt: at.toISOString(), nextAttemptAt: null });
    return { id: send.id, kind: send.kind, sendKey: send.sendKey, created: true };
  }

  async claim(_tx: unknown, scope: OutsideSendScope, id: string | null, kinds: readonly OutsideSendKind[]): Promise<OutsideTurn | null> {
    const at = this.now().getTime();
    const row = this.in(scope).find((item) => (id === null || item.id === id) && kinds.includes(item.kind)
      && ((item.state === 'aguardando' && (id !== null || item.nextAt <= at)) || (item.state === 'enviando' && item.leaseUntil < at)));
    if (!row) return null;
    Object.assign(row, { state: 'enviando', attempts: row.attempts + 1, leaseUntil: at + LEASE_MS, token: randomUUID(), updatedAt: new Date(at).toISOString() });
    return { id: row.id, kind: row.kind, recordId: row.recordId, sendKey: row.sendKey, request: structuredClone(row.request), requestedBy: row.requestedBy, attempts: row.attempts, createdAt: row.createdAt, token: row.token! };
  }

  async finish(_tx: unknown, scope: OutsideSendScope, turn: OutsideTurn, outcome: OutsideOutcome): Promise<boolean> {
    const at = this.now().getTime();
    const row = this.in(scope).find((item) => item.id === turn.id && item.state === 'enviando' && item.token === turn.token && item.leaseUntil >= at);
    if (!row) return false;
    const again = outcome.state === 'de_novo';
    Object.assign(row, { state: again ? 'aguardando' : outcome.state, code: codeOf(outcome.code), token: null, leaseUntil: 0, updatedAt: new Date(at).toISOString(),
      ...(again ? { nextAt: at + outcome.retryInSeconds * 1000 } : { request: null }) });
    return true;
  }

  async latest(_tx: unknown, scope: OutsideSendScope, recordIds: readonly string[]): Promise<Map<string, OutsideSend>> {
    const found = new Map<string, OutsideSend>();
    for (const row of this.in(scope)) {
      if (row.kind === 'cobranca_consultar' || !recordIds.includes(row.recordId)) continue;
      found.set(row.recordId, shown(row));
    }
    return found;
  }

  async lastLooks(_tx: unknown, scope: OutsideSendScope, recordIds: readonly string[], prefix: string): Promise<OutsideSend[]> {
    const found = new Map<string, OutsideSend>();
    for (const row of this.in(scope)) {
      if (row.kind === 'cobranca_consultar' && recordIds.includes(row.recordId) && row.sendKey.startsWith(prefix)) found.set(`${row.recordId}|${row.sendKey}`, shown(row));
    }
    return [...found.values()];
  }

  async doubted(_tx: unknown, scope: OutsideSendScope, recordId: string, exceptId: string): Promise<boolean> {
    return this.in(scope).some((row) => row.recordId === recordId && row.id !== exceptId && row.kind !== 'cobranca_consultar' && row.state === 'incerto');
  }

  async purge(_tx: unknown, scope: OutsideSendScope, days: number): Promise<number> {
    const before = this.now().getTime() - days * 86_400_000;
    const last = new Map(this.in(scope).filter((row) => row.kind !== 'cobranca_consultar').map((row) => [row.recordId, row]));
    const gone = new Set(this.in(scope).filter((row) => !OPEN.has(row.state) && Date.parse(row.updatedAt) < before && (row.state === 'enviado' || last.get(row.recordId) !== row)));
    this.rows = this.rows.filter((row) => !gone.has(row));
    return gone.size;
  }
}
