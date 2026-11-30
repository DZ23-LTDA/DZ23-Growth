import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FunctionOmnichannelOutboxLeaseStore, InMemoryOmnichannelRepository, OMNICHANNEL_OUTBOX_MAX_ATTEMPTS, OmnichannelOutboxWorker } from '../api/src/omnichannel/index.js';

/*
 * F0-B7 (auditorias DeepSeek da D8 e Qwen da D8f): o máximo de tentativas da fila do omnichannel
 * mora num lugar só. As funções SQL do worker dedicado usam 5 fixo (e o relógio do banco); a loja
 * por funções recusa outro valor em vez de ignorá-lo em silêncio.
 */
const scope = { tenantId: '', companyId: '' };

function pool() {
  return { query: async () => ({ rows: [{ settled: 0 }] }), connect: async () => { throw new Error('sem conexão'); } };
}

describe('máximo de tentativas da fila do omnichannel (F0-B7)', () => {
  it('a constante única vale 5, o mesmo número fixo das funções SQL', () => {
    expect(OMNICHANNEL_OUTBOX_MAX_ATTEMPTS).toBe(5);
    const sql = readFileSync(new URL('../api/src/database/migration/scripts/20261128230000_omnichannel_settle_exhausted_while_paused.sql', import.meta.url), 'utf8');
    expect(sql).toMatch(/v_max_attempts constant integer := 5;/u);
  });

  it('a loja por funções recusa um máximo diferente do fixo, em vez de ignorar', async () => {
    const store = new FunctionOmnichannelOutboxLeaseStore(pool() as never, { effects: ['inbound_received', 'outbound_send'] });
    await expect(store.settleExhaustedOutbox({ scope, limit: 10, maxAttempts: 7, now: new Date(), effects: ['outbound_send'] }))
      .rejects.toThrow('OMNICHANNEL_OUTBOX_MAX_ATTEMPTS_FIXED');
    await expect(store.settleExhaustedOutbox({ scope, limit: 10, maxAttempts: OMNICHANNEL_OUTBOX_MAX_ATTEMPTS, now: new Date(), effects: ['outbound_send'] }))
      .resolves.toBe(0);
  });

  it('o worker usa a constante, sem o número 5 repetido; o serviço não decide mais tentativas', () => {
    const worker = readFileSync(new URL('../api/src/omnichannel/omnichannel-outbox.worker.ts', import.meta.url), 'utf8');
    expect(worker).not.toMatch(/maxAttempts[^\n]*\b5\b/u);
    expect(worker).toContain('OMNICHANNEL_OUTBOX_MAX_ATTEMPTS');
    // F0-G (B2): o failOutbox do serviço (sem lease) saiu; tentativa só pela loja com lease.
    const service = readFileSync(new URL('../api/src/omnichannel/omnichannel.service.ts', import.meta.url), 'utf8');
    expect(service).not.toMatch(/maxAttempts|failOutbox/u);
  });

  // F0-B8: o worker aceita só o valor que a loja de produção suporta (antes aceitava 1..100 e a
  // loja por funções recusava na primeira chamada, com o worker já no ar).
  it('o worker recusa na construção qualquer máximo diferente do suportado', () => {
    const repository = new InMemoryOmnichannelRepository();
    for (const maxAttempts of [0, 1, 2, 4, 6, 7, 100, 101, Number.NaN]) {
      expect(() => new OmnichannelOutboxWorker(repository, async () => undefined, { workerId: 'w', maxAttempts }), String(maxAttempts))
        .toThrow('OUTBOX_MAX_ATTEMPTS_INVALID');
    }
    expect(() => new OmnichannelOutboxWorker(repository, async () => undefined, { workerId: 'w' })).not.toThrow();
    expect(() => new OmnichannelOutboxWorker(repository, async () => undefined, { workerId: 'w', maxAttempts: OMNICHANNEL_OUTBOX_MAX_ATTEMPTS })).not.toThrow();
  });
});
