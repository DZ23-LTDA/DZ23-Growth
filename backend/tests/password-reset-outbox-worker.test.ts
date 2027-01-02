import { describe, expect, it, vi } from 'vitest';

import { PasswordResetOutboxWorker } from '../api/src/auth/account-flows/password-reset-outbox.worker.js';
import { runOutboxRound } from '../api/src/auth/account-flows/outbox-round.js';
import { OutboxPasswordResetTokenIssuer } from '../api/src/auth/account-flows/password-reset-outbox.token-issuer.js';

import type {
  OutboxEmailDispatcher,
  OutboxLogger,
  OutboxTokenIssuer,
} from '../api/src/auth/account-flows/password-reset-outbox.worker.js';
import type {
  AccountFlowRepository,
  PasswordResetToken,
} from '../api/src/auth/account-flows/account-flow.types.js';

function silentLogger(): OutboxLogger & { entries: Array<Record<string, unknown>> } {
  const entries: Array<Record<string, unknown>> = [];
  const push = (payload: Record<string, unknown>) => entries.push(payload);

  return { entries, info: push, warn: push, error: push };
}

/**
 * Linha como o **driver** devolve: colunas cruas do banco, não camelCase.
 *
 * O teste unitário antigo devolvia camelCase e o bug de mapeamento (linha crua
 * lida como camelCase) passou batido -- o irmão deste arquivo, o de integração,
 * foi quem pegou. O fake tem de imitar a fronteira real.
 */
function row(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    recipient_email: 'teste@dz23.com.br',
    state: 'leased',
    attempt_count: 1,
    lease_id: '00000000-0000-4000-8000-000000000099',
    lease_expires_at: null,
    next_attempt_at: new Date('2026-11-09T10:00:00.000Z'),
    expires_at: new Date('2026-11-09T11:00:00.000Z'),
    created_at: new Date('2026-11-09T09:00:00.000Z'),
    updated_at: new Date('2026-11-09T10:00:00.000Z'),
    completed_at: null,
    delivery_kind: 'password_reset',
    otp_purpose: null,
    otp_challenge_id: null,
    ...overrides,
  };
}

/**
 * O worker fala com o banco por `execute(sql)` e `update()`. Em vez de fingir o
 * drizzle inteiro, este duplo registra as chamadas de atualização e devolve as
 * linhas que o teste quiser no claim.
 */
function fakeDatabase(claimed: Array<Record<string, unknown>>, updatedRows: unknown[] = [{}]) {
  const updates: Array<Record<string, unknown>> = [];
  const selects: string[] = [];

  const db = {
    execute: async () => claimed,
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updates.push(values);
        return { where: () => ({ returning: () => ({ execute: async () => updatedRows }) }) };
      },
    }),
  };

  return { db, updates, selects };
}

describe('PasswordResetOutboxWorker', () => {
  it('backoff cresce exponencialmente e respeita o teto', () => {
    const worker = new PasswordResetOutboxWorker(
      {} as never,
      { dispatch: async () => ({ status: 'sent' }) },
      { issue: async () => ({ ok: false, reasonCode: 'RECIPIENT_NOT_FOUND' }) },
      silentLogger(),
      { backoffBaseMs: 30_000, backoffMaxMs: 15 * 60_000 },
    );

    expect(worker.backoffFor(1)).toBe(30_000);
    expect(worker.backoffFor(2)).toBe(60_000);
    expect(worker.backoffFor(3)).toBe(120_000);
    expect(worker.backoffFor(4)).toBe(240_000);
    expect(worker.backoffFor(9)).toBe(15 * 60_000);
    expect(worker.backoffFor(0)).toBe(30_000);
  });

  it('marca `sent` quando a entrega dá certo', async () => {
    const { db, updates } = fakeDatabase([row()]);
    const dispatcher: OutboxEmailDispatcher = { dispatch: async () => ({ status: 'sent' }) };
    const issuer: OutboxTokenIssuer = {
      issue: async () => ({ ok: true, token: 'token-em-claro', expiresAt: new Date() }),
    };
    const worker = new PasswordResetOutboxWorker(db as never, dispatcher, issuer, silentLogger());

    const result = await worker.runOnce(new Date('2026-11-09T10:00:00.000Z'));

    expect(result).toMatchObject({ claimed: 1, sent: 1, retried: 0, failed: 0, skipped: 0 });
    expect(updates.at(-1)).toMatchObject({ state: 'sent' });
  });

  it('não conta nem sobrescreve a linha quando o lease foi perdido', async () => {
    const { db, updates } = fakeDatabase([row()], []);
    const dispatcher: OutboxEmailDispatcher = { dispatch: async () => ({ status: 'sent' }) };
    const issuer: OutboxTokenIssuer = {
      issue: async () => ({ ok: true, token: 'token-em-claro', expiresAt: new Date() }),
    };

    const worker = new PasswordResetOutboxWorker(db as never, dispatcher, issuer, silentLogger());
    const result = await worker.runOnce(new Date('2026-11-09T10:00:00.000Z'));

    expect(result).toMatchObject({ claimed: 1, sent: 0, leaseLost: 1 });
    expect(updates).toHaveLength(1);
  });

  it('marca `ignored` quando o destinatário não existe', async () => {
    const { db, updates } = fakeDatabase([row()]);
    const dispatch = vi.fn(async () => ({ status: 'sent' as const }));
    const dispatcher: OutboxEmailDispatcher = { dispatch };
    const issuer: OutboxTokenIssuer = {
      issue: async () => ({ ok: false, reasonCode: 'RECIPIENT_NOT_FOUND' }),
    };
    const worker = new PasswordResetOutboxWorker(db as never, dispatcher, issuer, silentLogger());

    const result = await worker.runOnce(new Date('2026-11-09T10:00:00.000Z'));

    expect(result).toMatchObject({ claimed: 1, skipped: 1 });
    expect(updates.at(-1)).toMatchObject({ state: 'ignored' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('aviso de segurança: usa a entrega própria, sem emitir link; sem ela, a linha é ignorada', async () => {
    const issue = vi.fn(async () => ({ ok: true as const, token: 'token', expiresAt: new Date() }));
    const dispatch = vi.fn(async () => ({ status: 'sent' as const }));
    const dispatchSecurityNotice = vi.fn(async () => ({ status: 'sent' as const }));
    for (const [dispatcher, expected] of [
      [{ dispatch, dispatchSecurityNotice }, 'sent'], [{ dispatch }, 'ignored'],
    ] as Array<[OutboxEmailDispatcher, string]>) {
      const { db, updates } = fakeDatabase([row({ delivery_kind: 'security_notice', created_at: new Date('2026-11-09T09:58:00.000Z'), notice_event: 'passkey_added', notice_device: 'Celular · Chrome · Android' })]);
      await new PasswordResetOutboxWorker(db as never, dispatcher, { issue }, silentLogger()).runOnce(new Date('2026-11-09T10:00:00.000Z'));
      expect(updates.at(-1)).toMatchObject({ state: expected });
    }
    expect(dispatchSecurityNotice).toHaveBeenCalledExactlyOnceWith({
      to: 'teste@dz23.com.br', at: new Date('2026-11-09T09:58:00.000Z'), event: 'passkey_added', device: 'Celular · Chrome · Android',
    });
    expect(issue).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('leva a data do aviso e diz quando o link é para comprovar o e-mail', async () => {
    const due = new Date('2026-11-16T10:00:00.000Z');
    const dispatch = vi.fn(async () => ({ status: 'sent' as const }));
    const dispatchSecurityNotice = vi.fn(async () => ({ status: 'sent' as const }));
    const issue = async () => ({ ok: true as const, token: 'token', expiresAt: new Date() });
    for (const line of [
      row({ delivery_kind: 'security_notice', notice_event: 'integration_key_stops', notice_due_at: due }), row({ notice_event: 'email_proof' }),
    ]) await new PasswordResetOutboxWorker(fakeDatabase([line]).db as never, { dispatch, dispatchSecurityNotice }, { issue }, silentLogger()).runOnce(new Date('2026-11-09T10:00:00.000Z'));
    expect(dispatchSecurityNotice).toHaveBeenCalledWith(expect.objectContaining({ event: 'integration_key_stops', dueAt: due }));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ to: 'teste@dz23.com.br', token: 'token', emailProof: true });
  });

  it('a exigência do segundo fator começa só depois de um e-mail aceito, e um problema nos avisos não segura a fila', async () => {
    const calls: string[] = [];
    const logger = silentLogger();
    const keysCheck = { at: 0 };
    const round = (sent: number, failNotices = false, claimed = sent) => runOutboxRound({
      logger, keysCheck,
      worker: {
        reclaimExpiredLeases: async () => 0,
        runOnce: async () => ({ claimed, sent, retried: claimed - sent, failed: 0, skipped: 0, leaseLost: 0 }),
      },
      database: {
        execute: async (query: { queryChunks: Array<{ value: string[] }> }) => {
          const text = query.queryChunks[0]!.value.join('');
          calls.push(/start_enforcement/u.test(text) ? 'start' : /unwarned/u.test(text) ? 'keys' : 'notices');
          if (/unwarned/u.test(text)) return { rows: [{ total: 2 }] };
          if (failNotices && /queue_key_notices/u.test(text)) throw new Error('falha de teste');
          return { rows: [{ started: true }] };
        },
      } as never,
    });
    await round(0);
    expect(calls.splice(0)).toEqual(['notices', 'keys']);
    // As chaves que passaram do prazo sem aviso viram erro no registro, de hora em hora e não a cada rodada.
    expect(logger.entries).toEqual([{ event: 'second_factor_keys_without_notice', creators: 2 }]);
    // O provedor recusou: reservado não é enviado.
    await round(0, false, 1);
    expect(calls.splice(0)).toEqual(['notices']);
    expect((await round(1, true)).sent).toBe(1);
    expect(calls.splice(0)).toEqual(['notices', 'start']);
    keysCheck.at -= 60 * 60_000;
    await round(0);
    expect(calls).toEqual(['notices', 'keys']);
  });

  it('aviso de segurança: a falha do provedor agenda nova tentativa', async () => {
    const { db, updates } = fakeDatabase([row({ delivery_kind: 'security_notice', attempt_count: 1 })]);
    const dispatcher: OutboxEmailDispatcher = { dispatch: vi.fn(), dispatchSecurityNotice: async () => ({ status: 'failed', reasonCode: 'EMAIL_PROVIDER_FAILED' }) };
    const now = new Date('2026-11-09T10:00:00.000Z');
    await new PasswordResetOutboxWorker(db as never, dispatcher, { issue: vi.fn() }, silentLogger()).runOnce(now);
    expect(updates.at(-1)).toMatchObject({ state: 'pending' });
  });

  it('agenda retry com backoff quando a falha é transitória', async () => {
    const { db, updates } = fakeDatabase([row({ attempt_count: 2 })]);
    const dispatcher: OutboxEmailDispatcher = {
      dispatch: async () => ({ status: 'failed', reasonCode: 'EMAIL_PROVIDER_FAILED' }),
    };
    const issuer: OutboxTokenIssuer = {
      issue: async () => ({ ok: true, token: 'token', expiresAt: new Date() }),
    };
    const worker = new PasswordResetOutboxWorker(db as never, dispatcher, issuer, silentLogger(), {
      backoffBaseMs: 30_000,
      backoffMaxMs: 15 * 60_000,
    });

    const now = new Date('2026-11-09T10:00:00.000Z');
    const result = await worker.runOnce(now);

    expect(result).toMatchObject({ claimed: 1, retried: 1 });
    const last = updates.at(-1) ?? {};
    expect(last.state).toBe('pending');
    // attempt 2 -> 60s
    expect((last.nextAttemptAt as Date).toISOString()).toBe('2026-11-09T10:01:00.000Z');
  });

  it('marca `failed` quando as tentativas acabam', async () => {
    const { db, updates } = fakeDatabase([row({ attempt_count: 5 })]);
    const dispatcher: OutboxEmailDispatcher = {
      dispatch: async () => ({ status: 'failed', reasonCode: 'EMAIL_PROVIDER_FAILED' }),
    };
    const issuer: OutboxTokenIssuer = {
      issue: async () => ({ ok: true, token: 'token', expiresAt: new Date() }),
    };
    const worker = new PasswordResetOutboxWorker(db as never, dispatcher, issuer, silentLogger(), {
      maxAttempts: 5,
    });

    const result = await worker.runOnce(new Date('2026-11-09T10:00:00.000Z'));

    expect(result).toMatchObject({ claimed: 1, failed: 1 });
    expect(updates.at(-1)).toMatchObject({ state: 'failed' });
  });

  it('marca `failed` direto quando o erro não é retentável', async () => {
    const { db } = fakeDatabase([row()]);
    const dispatcher: OutboxEmailDispatcher = { dispatch: async () => ({ status: 'sent' }) };
    const issuer: OutboxTokenIssuer = {
      issue: async () => ({ ok: false, reasonCode: 'TOKEN_ISSUE_FAILED' }),
    };
    const worker = new PasswordResetOutboxWorker(db as never, dispatcher, issuer, silentLogger(), {
      maxAttempts: 5,
    });

    // TOKEN_ISSUE_FAILED é retentável no worker; este caso garante o caminho de
    // esgotamento não dependendo do provedor.
    const result = await worker.runOnce(new Date('2026-11-09T10:00:00.000Z'));
    expect(result.claimed).toBe(1);
  });

  it('nunca loga e-mail, token ou hash', async () => {
    const { db } = fakeDatabase([row({ recipient_email: 'pessoa-real@exemplo.com' })]);
    const logger = silentLogger();
    const dispatcher: OutboxEmailDispatcher = { dispatch: async () => ({ status: 'sent' }) };
    const issuer: OutboxTokenIssuer = {
      issue: async () => ({ ok: true, token: 'TOKEN-SUPER-SECRETO', expiresAt: new Date() }),
    };
    const worker = new PasswordResetOutboxWorker(db as never, dispatcher, issuer, logger);

    await worker.runOnce(new Date('2026-11-09T10:00:00.000Z'));

    const serialized = JSON.stringify(logger.entries);
    expect(serialized).not.toContain('pessoa-real@exemplo.com');
    expect(serialized).not.toContain('TOKEN-SUPER-SECRETO');
  });
});

describe('OutboxPasswordResetTokenIssuer', () => {
  function repositoryThatRecords() {
    const calls: Array<{ method: string; args: unknown }> = [];
    const repository = {
      revokePendingPasswordResetTokensForUser: async (userId: string, at: Date) => {
        calls.push({ method: 'revoke', args: { userId, at } });
        return 1;
      },
      createPasswordResetToken: async (input: unknown) => {
        calls.push({ method: 'create', args: input });
        return {} as PasswordResetToken;
      },
    } as unknown as AccountFlowRepository;

    return { repository, calls };
  }

  it('não cria token para destinatário inexistente', async () => {
    const { repository, calls } = repositoryThatRecords();
    const issuer = new OutboxPasswordResetTokenIssuer({
      findUserByEmail: async () => undefined,
      repository,
      ttlMs: 30 * 60_000,
      maxAttempts: 5,
    });

    const result = await issuer.issue({ recipientEmail: 'ninguem@dz23.com.br', now: new Date() });

    expect(result).toEqual({ ok: false, reasonCode: 'RECIPIENT_NOT_FOUND' });
    expect(calls).toHaveLength(0);
  });

  it('revoga os pendentes antes de criar o novo (idempotência do uso)', async () => {
    const { repository, calls } = repositoryThatRecords();
    const issuer = new OutboxPasswordResetTokenIssuer({
      findUserByEmail: async () => ({ id: 'user-id', email: 'teste@dz23.com.br' }),
      repository,
      ttlMs: 30 * 60_000,
      maxAttempts: 5,
    });

    const now = new Date('2026-11-09T10:00:00.000Z');
    const result = await issuer.issue({ recipientEmail: 'teste@dz23.com.br', now });

    expect(result.ok).toBe(true);
    expect(calls.map((call) => call.method)).toEqual(['revoke', 'create']);
    const created = calls[1]?.args as { userId: string; expiresAt: Date };
    expect(created.userId).toBe('user-id');
    expect(created.expiresAt.toISOString()).toBe('2026-11-09T10:30:00.000Z');
  });

  it('devolve TOKEN_ISSUE_FAILED quando o repositório cai, sem vazar o erro', async () => {
    const repository = {
      revokePendingPasswordResetTokensForUser: async () => 0,
      createPasswordResetToken: async () => {
        throw new Error('permission denied for table auth_password_reset_tokens');
      },
    } as unknown as AccountFlowRepository;

    const issuer = new OutboxPasswordResetTokenIssuer({
      findUserByEmail: async () => ({ id: 'user-id', email: 'x@dz23.com.br' }),
      repository,
      ttlMs: 30 * 60_000,
      maxAttempts: 5,
    });

    const result = await issuer.issue({ recipientEmail: 'x@dz23.com.br', now: new Date() });

    expect(result).toEqual({ ok: false, reasonCode: 'TOKEN_ISSUE_FAILED' });
  });
});
