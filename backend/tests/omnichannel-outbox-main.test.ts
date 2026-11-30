import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import {
  readOmnichannelWorkerSettings,
  startOmnichannelOutboxWorker,
} from '../api/src/scheduler/omnichannel-outbox.runtime.js';

/*
 * F0-D8 (A06): processo dedicado da fila do omnichannel. O main só fala com o
 * banco pelas funções claim/complete/backlog do papel dz23_omnichannel_worker;
 * aqui o banco é um dublê que registra as chamadas.
 */

const claimedRow = {
  id: '00000000-0000-4000-8000-000000000001',
  tenant_id: 'tenant-a',
  company_id: 'company-a',
  message_id: '00000000-0000-4000-8000-000000000002',
  effect: 'inbound_received',
  status: 'processing',
  attempts: 0,
  next_attempt_at: new Date('2026-11-28T10:00:00Z'),
  lease_owner: 'dz23_omnichannel_worker:42',
  lease_token: '00000000-0000-4000-8000-000000000003',
  lease_expires_at: new Date('2026-11-28T10:00:30Z'),
  correlation_id: '00000000-0000-4000-8000-000000000004',
};

function fakePool(options: { backlog?: number; oldest?: number; deadLetter?: number; claimRows?: Array<typeof claimedRow> } = {}) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  let pendingClaims = [...(options.claimRows ?? [claimedRow])];
  const query = vi.fn(async (text: string, values: unknown[] = []) => {
    calls.push({ text, values });
    if (/^(BEGIN|COMMIT|ROLLBACK)$/u.test(text) || text.startsWith("SELECT set_config('dz23.tenant_id'")) return { rows: [] };
    if (text.includes('claim_omnichannel_outbox')) {
      const rows = pendingClaims.slice(0, Number(values[0]));
      pendingClaims = pendingClaims.slice(rows.length);
      return { rows };
    }
    if (text.includes('complete_omnichannel_outbox')) {
      const status = values[2] === 'failed' ? 'pending' : values[2];
      return { rows: [{ ...claimedRow, status, attempts: values[2] === 'failed' ? 1 : 0, reason_code: null }] };
    }
    if (text.includes('omnichannel_outbox_backlog')) {
      return { rows: [{ backlog: String(options.backlog ?? 0), oldest_pending_seconds: options.oldest ?? 0, dead_letter: String(options.deadLetter ?? 0) }] };
    }
    throw new Error(`unexpected query: ${text}`);
  });
  const end = vi.fn(async () => undefined);
  return {
    calls,
    end,
    pool: { query, end, connect: vi.fn(async () => ({ query, release: vi.fn() })) },
  };
}

const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('omnichannel outbox main (F0-D8)', () => {
  it('lê a configuração do ambiente com os padrões do worker dedicado', () => {
    const settings = readOmnichannelWorkerSettings({
      DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://dz23_omnichannel_worker@db:5432/dz23',
      OUTBOX_WORKER_ONCE: 'true',
    });
    expect(settings).toMatchObject({
      healthPort: 3341,
      once: true,
      batchSize: 25,
      leaseMs: 30_000,
      intervalMs: 5_000,
      databaseSsl: false,
    });
    expect(readOmnichannelWorkerSettings({
      DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23',
      OUTBOX_WORKER_ONCE: '0',
      OMNICHANNEL_WORKER_HEALTH_PORT: '4555',
    })).toMatchObject({ once: false, healthPort: 4555 });
    expect(() => readOmnichannelWorkerSettings({})).toThrow(/DATABASE_OMNICHANNEL_WORKER_URL/u);
    expect(() => readOmnichannelWorkerSettings({ DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23', OMNICHANNEL_WORKER_LEASE_MS: '10' }))
      .toThrow(/OMNICHANNEL_WORKER_LEASE_MS/u);
  });

  it('com OUTBOX_WORKER_ONCE=true faz um tick pelas funções do papel e encerra', async () => {
    const database = fakePool();
    const exit = vi.fn();
    const settings = readOmnichannelWorkerSettings({
      DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23',
      OUTBOX_WORKER_ONCE: 'true',
    });

    const handle = await startOmnichannelOutboxWorker({ settings, pool: database.pool, logger: silentLogger, exit });

    expect(handle.server).toBeUndefined();
    expect(exit).toHaveBeenCalledWith(0);
    expect(database.end).toHaveBeenCalledTimes(1);
    const claims = database.calls.filter((call) => call.text.includes('claim_omnichannel_outbox'));
    expect(claims.length).toBeGreaterThanOrEqual(1);
    expect(claims[0]!.values).toEqual([1, 30_000]);
    const completes = database.calls.filter((call) => call.text.includes('complete_omnichannel_outbox'));
    expect(completes).toHaveLength(1);
    expect(completes[0]!.values).toEqual([claimedRow.id, claimedRow.lease_token, 'completed']);
    // A reclamação é da fila toda (sem escopo); a conclusão roda no escopo da própria linha.
    const claimIndex = database.calls.findIndex((call) => call.text.includes('claim_omnichannel_outbox'));
    expect(database.calls.slice(0, claimIndex).some((call) => call.text.includes('set_config'))).toBe(false);
    const completeIndex = database.calls.findIndex((call) => call.text.includes('complete_omnichannel_outbox'));
    expect(database.calls[completeIndex - 1]).toEqual({ text: expect.stringContaining('set_config'), values: ['tenant-a', 'company-a'] });
    // Nenhuma leitura direta de tabela: só as funções do papel (e o escopo da transação).
    for (const call of database.calls) {
      expect(call.text).toMatch(/^(BEGIN|COMMIT|SELECT set_config\('dz23\.tenant_id', \$1, true\), set_config\('dz23\.company_id', \$2, true\)|SELECT \* FROM public\.(claim_omnichannel_outbox|complete_omnichannel_outbox|omnichannel_outbox_backlog)\()/u);
    }
  });

  it('encerra com código 1 quando a rodada única falha', async () => {
    const exit = vi.fn();
    const pool = {
      query: vi.fn(async () => { throw Object.assign(new Error('permission denied for function'), { code: '42501' }); }),
      end: vi.fn(async () => undefined),
      connect: vi.fn(),
    };
    const settings = readOmnichannelWorkerSettings({ DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23', OUTBOX_WORKER_ONCE: 'true' });
    await startOmnichannelOutboxWorker({ settings, pool, logger: silentLogger, exit });
    expect(exit).toHaveBeenCalledWith(1);
    expect(pool.end).toHaveBeenCalledTimes(1);
  });

  it('expõe /health com backlog, oldestPendingSeconds, deadLetter e lastTickAt', async () => {
    const database = fakePool({ backlog: 3, oldest: 12.5, deadLetter: 4, claimRows: [] });
    const exit = vi.fn();
    const settings = { ...readOmnichannelWorkerSettings({ DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23' }), healthPort: 0, healthHost: '127.0.0.1' };
    const handle = await startOmnichannelOutboxWorker({ settings, pool: database.pool, logger: silentLogger, exit });
    try {
      const address = handle.server!.address();
      if (!address || typeof address === 'string') throw new Error('health server without port');
      const response = await fetch(`http://127.0.0.1:${address.port}/health`);
      expect(response.status).toBe(200);
      const body = await response.json() as { backlog: number; oldestPendingSeconds: number; deadLetter: number; lastTickAt: string | null };
      expect(body.backlog).toBe(3);
      // F0-D8b: a contagem de dead_letter (agregado) aparece para o operador.
      expect(body.deadLetter).toBe(4);
      expect(body.oldestPendingSeconds).toBe(12.5);
      expect(typeof body.lastTickAt).toBe('string');
      expect(Number.isNaN(Date.parse(body.lastTickAt!))).toBe(false);
      expect((await fetch(`http://127.0.0.1:${address.port}/outro`)).status).toBe(404);
    } finally {
      await handle.stop();
    }
    expect(exit).not.toHaveBeenCalled();
    expect(database.end).toHaveBeenCalledTimes(1);
  });

  it('o health responde 503 quando o banco não responde', async () => {
    const exit = vi.fn();
    const pool = {
      query: vi.fn(async () => { throw new Error('connection refused'); }),
      end: vi.fn(async () => undefined),
      connect: vi.fn(),
    };
    const settings = { ...readOmnichannelWorkerSettings({ DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23' }), healthPort: 0, healthHost: '127.0.0.1' };
    const handle = await startOmnichannelOutboxWorker({ settings, pool, logger: silentLogger, exit });
    try {
      const address = handle.server!.address();
      if (!address || typeof address === 'string') throw new Error('health server without port');
      const response = await fetch(`http://127.0.0.1:${address.port}/health`);
      expect(response.status).toBe(503);
      const body = await response.json() as Record<string, unknown>;
      expect(body).toMatchObject({ backlog: null, oldestPendingSeconds: null, deadLetter: null, lastTickAt: null });
      expect(JSON.stringify(body)).not.toMatch(/postgresql:/u);
    } finally {
      await handle.stop();
    }
  });

  it('o entrypoint só delega ao runtime, e o script worker:omnichannel aponta para ele', () => {
    const main = readFileSync(fileURLToPath(new URL('../api/src/scheduler/omnichannel-outbox.main.ts', import.meta.url)), 'utf8');
    expect(main).toContain("from './omnichannel-outbox.runtime.js'");
    expect(main).toContain('runOmnichannelOutboxWorkerFromProcess');
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['worker:omnichannel']).toBe('node dist/api/src/scheduler/omnichannel-outbox.main.js');
  });
});
