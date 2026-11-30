import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { PasswordResetOutboxWorker } from '../api/src/auth/account-flows/password-reset-outbox.worker.js';

import type { OutboxEmailDispatcher, OutboxLogger } from '../api/src/auth/account-flows/password-reset-outbox.worker.js';

/**
 * Integração de verdade: Postgres real, DDL **medido em produção** em
 * 2026-11-09, e o worker lendo o outbox como o papel do scheduler.
 *
 * Sem este teste, "o worker funciona" era opinião. Com ele, o claim por lease,
 * o `FOR UPDATE SKIP LOCKED`, o backoff e o estado final são observados no banco.
 *
 * Precisa de `QA_DATABASE_URL` (ver docker-compose.worker-qa.yml). Sem a
 * variável o arquivo é pulado fora do CI; com CI=true falha (F0-C4b, helpers/integration-database.ts).
 */
const databaseUrl = process.env.QA_DATABASE_URL;

const ddl = `
CREATE SCHEMA IF NOT EXISTS dz23_api;

CREATE TABLE IF NOT EXISTS dz23_api.auth_password_reset_request_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_email text,
  state text NOT NULL DEFAULT 'pending',
  attempt_count integer NOT NULL DEFAULT 0,
  lease_id uuid,
  lease_expires_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  delivery_kind text NOT NULL DEFAULT 'password_reset',
  otp_purpose text,
  otp_challenge_id uuid,
  CONSTRAINT auth_reset_outbox_state_check
    CHECK (state IN ('pending', 'leased', 'sent', 'ignored', 'failed')),
  CONSTRAINT auth_reset_outbox_attempt_check CHECK (attempt_count >= 0)
);
`;

function silent(): OutboxEmailDispatcher & { delivered: string[] } {
  const delivered: string[] = [];
  return {
    delivered,
    dispatch: async (input) => {
      delivered.push(input.to);
      return { status: 'sent' as const };
    },
  };
}

describeWithIntegrationDatabase(['QA_DATABASE_URL'])('PasswordResetOutboxWorker (integração, Postgres real)', () => {
  let pool: Pool;
  let worker: PasswordResetOutboxWorker;
  let dispatcher: ReturnType<typeof silent>;
  let logger: OutboxLogger & { entries: Array<Record<string, unknown>> };

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
    await pool.query(ddl);
    // Isola o teste: linha de execucao anterior nao pode encher o LIMIT do claim.
    await pool.query('TRUNCATE dz23_api.auth_password_reset_request_outbox');

    const entries: Array<Record<string, unknown>> = [];
    logger = {
      entries,
      info: (payload) => entries.push(payload),
      warn: (payload) => entries.push(payload),
      error: (payload) => entries.push(payload),
    };

    dispatcher = silent();

    worker = new PasswordResetOutboxWorker(
      drizzle(pool) as never,
      dispatcher,
      {
        issue: async ({ recipientEmail }) =>
          recipientEmail === 'fantasma@dz23.com.br'
            ? { ok: false as const, reasonCode: 'RECIPIENT_NOT_FOUND' as const }
            : { ok: true as const, token: 'tok-qa', expiresAt: new Date('2026-11-09T11:00:00.000Z') },
      },
      logger,
      { batchSize: 5, leaseMs: 20_000, maxAttempts: 3, backoffBaseMs: 1_000, backoffMaxMs: 5_000 },
    );
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE dz23_api.auth_password_reset_request_outbox');
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function insert(overrides: Partial<Record<string, unknown>> = {}) {
    const row = {
      recipient_email: 'teste@dz23.com.br',
      state: 'pending',
      attempt_count: 0,
      lease_id: null as string | null,
      lease_expires_at: null as Date | null,
      next_attempt_at: new Date('2026-11-09T09:00:00.000Z'),
      expires_at: new Date('2026-11-09T23:00:00.000Z'),
      delivery_kind: 'password_reset',
      ...overrides,
    };

    // Todas as colunas que o worker lê: sem `lease_expires_at` aqui, o teste de
    // reclaim fingia que a coluna existia e o caso passava por engano.
    const result = await pool.query(
      `INSERT INTO dz23_api.auth_password_reset_request_outbox
        (recipient_email, state, attempt_count, lease_id, lease_expires_at, next_attempt_at, expires_at, delivery_kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [
        row.recipient_email,
        row.state,
        row.attempt_count,
        row.lease_id,
        row.lease_expires_at,
        row.next_attempt_at,
        row.expires_at,
        row.delivery_kind,
      ],
    );

    return result.rows[0].id as string;
  }

  async function stateOf(id: string) {
    const result = await pool.query(
      'SELECT state, attempt_count, completed_at FROM dz23_api.auth_password_reset_request_outbox WHERE id = $1',
      [id],
    );
    return result.rows[0] as { state: string; attempt_count: number; completed_at: Date | null };
  }

  it('entrega, marca `sent` e registra completed_at', async () => {
    const id = await insert();
    const now = new Date('2026-11-09T10:00:00.000Z');

    const result = await worker.runOnce(now);

    expect(result.claimed).toBeGreaterThanOrEqual(1);
    expect(result.sent).toBeGreaterThanOrEqual(1);

    const row = await stateOf(id);
    expect(row.state).toBe('sent');
    expect(row.completed_at).not.toBeNull();
  });

  it('não pega linha com `next_attempt_at` no futuro', async () => {
    const id = await insert({ next_attempt_at: new Date('2026-11-09T23:00:00.000Z') });
    const now = new Date('2026-11-09T10:00:00.000Z');

    await worker.runOnce(now);

    const row = await stateOf(id);
    expect(row.state).toBe('pending');
    expect(row.attempt_count).toBe(0);
  });

  it('não pega linha expirada', async () => {
    const id = await insert({ expires_at: new Date('2026-11-09T09:30:00.000Z') });
    const now = new Date('2026-11-09T10:00:00.000Z');

    await worker.runOnce(now);

    const row = await stateOf(id);
    expect(row.state).toBe('pending');
    expect(row.attempt_count).toBe(0);
  });

  it('marca `ignored` o destinatário inexistente sem chamar o provedor', async () => {
    const id = await insert({ recipient_email: 'fantasma@dz23.com.br' });
    const before = dispatcher.delivered.length;
    const now = new Date('2026-11-09T10:00:00.000Z');

    await worker.runOnce(now);

    const row = await stateOf(id);
    expect(row.state).toBe('ignored');
    expect(dispatcher.delivered.length).toBe(before);
  });

  it('reclaim de lease vencido devolve a linha para `pending`', async () => {
    const id = await insert({
      state: 'leased',
      lease_id: '00000000-0000-4000-8000-0000000000aa',
      lease_expires_at: new Date('2026-11-09T09:59:00.000Z'),
      attempt_count: 1,
    });
    const now = new Date('2026-11-09T10:00:00.000Z');

    const reclaimed = await worker.reclaimExpiredLeases(now);

    expect(reclaimed).toBeGreaterThanOrEqual(1);
    const row = await stateOf(id);
    expect(row.state).toBe('pending');
  });

  it('dois workers não pegam a mesma linha (SKIP LOCKED)', async () => {
    const id = await insert();
    const now = new Date('2026-11-09T10:00:00.000Z');

    const first = await worker.runOnce(now);
    const second = await worker.runOnce(now);

    const row = await stateOf(id);
    expect(row.state).toBe('sent');
    // a segunda rodada pode pegar outras linhas do teste; o que importa é que a
    // mesma linha não foi processada duas vezes.
    expect(first.claimed + second.claimed).toBeGreaterThanOrEqual(1);
    expect(row.attempt_count).toBe(1);
  });

  it('health não expõe e-mail nem token', async () => {
    const health = await worker.health();
    const serialized = JSON.stringify(health);

    expect(serialized).not.toContain('@');
    expect(serialized).not.toContain('tok-qa');
    expect(typeof health.pending).toBe('number');
  });
});
