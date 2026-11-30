import { describe, expect, it } from 'vitest';

import { FunctionOmnichannelOutboxLeaseStore } from '../api/src/omnichannel/omnichannel-outbox.lease-store.js';

// F0-B7 (auditoria Codex da D8): backlog() recusa escopo pela metade como claim/complete — nada
// chega ao banco com só o tenant ou só a empresa.
function countingPool() {
  const calls: string[] = [];
  const pool = {
    query: async (sql: string) => { calls.push(sql); return { rows: [{ backlog: 0, oldest_pending_seconds: 0, dead_letter: 0 }] }; },
    connect: async () => { calls.push('connect'); throw new Error('não deveria conectar'); },
  };
  return { pool, calls };
}

describe('backlog do omnichannel com escopo incompleto (F0-B7)', () => {
  it.each([
    { tenantId: 'tenant-a', companyId: '' },
    { tenantId: '', companyId: 'company-a' },
    { tenantId: '  ', companyId: 'company-a' },
  ])('recusa %o sem tocar no banco', async (scope) => {
    const { pool, calls } = countingPool();
    const store = new FunctionOmnichannelOutboxLeaseStore(pool as never);
    await expect(store.backlog(scope)).rejects.toThrow('OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE');
    await expect(store.claimOutbox({ scope, limit: 1, leaseMs: 1000 } as never)).rejects.toThrow('OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE');
    expect(calls).toEqual([]);
  });

  it('sem escopo (agregado de todas as empresas) consulta a função de backlog', async () => {
    const { pool, calls } = countingPool();
    const store = new FunctionOmnichannelOutboxLeaseStore(pool as never);
    await expect(store.backlog()).resolves.toEqual({ backlog: 0, oldestPendingSeconds: 0, deadLetter: 0 });
    expect(calls).toEqual(['SELECT * FROM public.omnichannel_outbox_backlog()']);
  });
});
