import { describe, expect, it } from 'vitest';

import type { DatabaseService } from '../api/src/database/index.js';
import { DrizzleInboxRepository } from '../api/src/inbox/drizzle-inbox.repository.js';
import { InboxService, InMemoryInboxRepository } from '../api/src/inbox/index.js';

// F0-B7 (pendência da D8b): criar fila com nome já usado na empresa devolvia 500 (violação do
// UNIQUE (tenant_id, company_id, name) subindo crua). Agora é 409 INBOX_QUEUE_NAME_TAKEN.
const a = { tenantId: 'tenant-a', companyId: 'company-a', actorId: 'owner-a' };
const b = { tenantId: 'tenant-a', companyId: 'company-b', actorId: 'owner-a' };
const queue = { name: 'Suporte', routingMode: 'manual' as const, maxConcurrentPerAgent: 2, timezone: 'UTC' };

describe('fila com nome repetido (F0-B7)', () => {
  it('o serviço devolve 409 para o mesmo nome na mesma empresa, e aceita em outra empresa', async () => {
    const service = new InboxService(new InMemoryInboxRepository(), () => new Date('2026-11-30T10:00:00Z'));
    await service.createQueue({ ...a, ...queue });

    await expect(service.createQueue({ ...a, ...queue, name: '  Suporte ' }))
      .rejects.toMatchObject({ code: 'INBOX_QUEUE_NAME_TAKEN', statusCode: 409 });
    await expect(service.createQueue({ ...b, ...queue })).resolves.toMatchObject({ name: 'Suporte' });
  });

  it('o repositório do Postgres traduz a violação do UNIQUE de nome em 409 (corrida entre dois pedidos)', async () => {
    const uniqueViolation = Object.assign(new Error('insert failed'), {
      cause: { code: '23505', constraint: 'inbox_queues_tenant_id_company_id_name_key' },
    });
    const tx = {
      insert: () => ({ values: () => ({ returning: () => Promise.reject(uniqueViolation) }) }),
    };
    const database = { withTenantScope: (_scope: unknown, fn: (client: unknown) => Promise<unknown>) => fn(tx) } as unknown as DatabaseService;
    const repository = new DrizzleInboxRepository(database);

    await expect(repository.createQueue(
      { ...a, id: 'q1', ...queue, active: true },
      { ...a, id: 'ev1', action: 'queue.created', metadata: {}, createdAt: new Date().toISOString() } as never,
    )).rejects.toMatchObject({ code: 'INBOX_QUEUE_NAME_TAKEN', statusCode: 409 });
  });

  it('outra violação de banco continua subindo como erro (não vira 409 por engano)', async () => {
    const other = Object.assign(new Error('fk'), { cause: { code: '23503', constraint: 'whatever' } });
    const tx = { insert: () => ({ values: () => ({ returning: () => Promise.reject(other) }) }) };
    const database = { withTenantScope: (_scope: unknown, fn: (client: unknown) => Promise<unknown>) => fn(tx) } as unknown as DatabaseService;

    await expect(new DrizzleInboxRepository(database).createQueue(
      { ...a, id: 'q1', ...queue, active: true },
      { ...a, id: 'ev1', action: 'queue.created', metadata: {}, createdAt: new Date().toISOString() } as never,
    )).rejects.toBe(other);
  });
});
