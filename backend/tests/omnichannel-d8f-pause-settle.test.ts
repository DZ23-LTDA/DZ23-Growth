import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { InboxService, InMemoryInboxRepository } from '../api/src/inbox/index.js';
import {
  FunctionOmnichannelOutboxLeaseStore,
  InMemoryOmnichannelRepository,
  OmnichannelOutboxWorker,
} from '../api/src/omnichannel/index.js';
import { clienteEscreveu } from './helpers/cliente-escreveu.js';

import type { ChannelOutboxLease, OmnichannelOutboxLeaseStore } from '../api/src/omnichannel/index.js';

/*
 * F0-D8f item 2: durante a pausa por erro de configuração da rota interna o worker não reclama
 * outbound_send (não despacha nem reenvia), e com isso a liquidação de leases outbound
 * ESGOTADOS ficava congelada até 15 min (o passo de esgotamento do claim só roda para os
 * efeitos reclamados). Agora, durante a pausa, o worker chama só a liquidação
 * (settleExhaustedOutbox: concluir com id do provedor / dead_letter incerto ou falho), nunca o
 * envio. Banco real em omnichannel-pause-settle.integration.test.ts.
 */
const scope = { tenantId: 'tenant-d8f', companyId: 'company-d8f' };
type Effect = ChannelOutboxLease['effect'];

afterEach(() => { vi.restoreAllMocks(); });

function lease(id: string, effect: Effect): ChannelOutboxLease {
  return {
    ...scope, id, messageId: `message-${id}`, effect, status: 'processing', attempts: 0,
    nextAttemptAt: new Date(0), leaseOwner: 'w', leaseToken: `token-${id}`, leaseExpiresAt: new Date(0), correlationId: `corr-${id}`,
  } as ChannelOutboxLease;
}

function queue(rows: Array<{ id: string; effect: Effect }>) {
  const pending = [...rows];
  const claimedEffects: Effect[][] = [];
  const store: OmnichannelOutboxLeaseStore & { settleExhaustedOutbox: ReturnType<typeof vi.fn> } = {
    claimOutbox: vi.fn(async (input) => {
      const allowed = input.effects ?? ['inbound_received', 'outbound_send'];
      claimedEffects.push([...allowed]);
      const index = pending.findIndex((row) => allowed.includes(row.effect));
      if (index < 0) return [];
      const [row] = pending.splice(index, 1);
      return [lease(row!.id, row!.effect)];
    }),
    completeOutbox: vi.fn(async () => true),
    renewOutbox: vi.fn(async () => true),
    failClaimedOutbox: vi.fn(async () => undefined),
    completeSentOutbox: vi.fn(async () => true),
    releaseClaimedOutbox: vi.fn(async () => true),
    settleExhaustedOutbox: vi.fn(async () => 2),
  };
  return { store, pending, claimedEffects, push: (row: { id: string; effect: Effect }) => pending.push(row) };
}

const configError = () => Object.assign(new Error('INTERNAL_SERVICE_INVALID_TOKEN'), { name: 'OutboxDispatchFailed', reasonCode: 'INTERNAL_SERVICE_INVALID_TOKEN', configError: true });

describe('worker: liquidação de leases outbound esgotados durante a pausa (F0-D8f item 2)', () => {
  it('pausado: liquida só outbound_send esgotado, sem reclamar nem despachar outbound', async () => {
    let clock = new Date('2026-11-30T10:00:00Z').getTime();
    const { store, push, claimedEffects } = queue([{ id: 'out-1', effect: 'outbound_send' }]);
    const info = vi.fn();
    const process = vi.fn(async (record: ChannelOutboxLease) => { if (record.effect === 'outbound_send') throw configError(); });
    const worker = new OmnichannelOutboxWorker(store, process, { workerId: 'w-settle', now: () => new Date(clock), logger: { info }, configPause: { initialMs: 60_000, maxMs: 60_000 } });
    await worker.runOnce(scope);
    expect(worker.pause).toBeDefined();
    // Fora da pausa o claim já liquida os esgotados no próprio passo: nada de chamada extra.
    expect(store.settleExhaustedOutbox).not.toHaveBeenCalled();

    push({ id: 'in-1', effect: 'inbound_received' });
    push({ id: 'out-2', effect: 'outbound_send' });
    clock += 1_000; // pausa ativa
    claimedEffects.length = 0;
    process.mockClear();
    const result = await worker.runOnce(scope);

    expect(store.settleExhaustedOutbox).toHaveBeenCalledTimes(1);
    expect(store.settleExhaustedOutbox).toHaveBeenCalledWith({ scope, limit: 25, maxAttempts: 5, now: new Date(clock), effects: ['outbound_send'] });
    expect(claimedEffects).toEqual([['inbound_received'], ['inbound_received']]);
    expect(process.mock.calls.map(([record]) => record.id)).toEqual(['in-1']);
    expect(result).toMatchObject({ claimed: 1, paused: true });
    expect(info.mock.calls.some(([fields]) => (fields as { outcome?: string }).outcome === 'settled_while_paused' && (fields as { settled?: number }).settled === 2)).toBe(true);
  });

  it('pausa vencida: volta ao claim normal (que liquida no próprio passo) e não chama a liquidação avulsa', async () => {
    let clock = new Date('2026-11-30T10:00:00Z').getTime();
    const { store, push } = queue([{ id: 'out-1', effect: 'outbound_send' }]);
    const process = vi.fn(async (record: ChannelOutboxLease) => {
      if (record.id === 'out-1') throw configError();
      return { providerMessageId: 'EVO-OK' };
    });
    const worker = new OmnichannelOutboxWorker(store, process, { workerId: 'w-vencida', now: () => new Date(clock), configPause: { initialMs: 1_000, maxMs: 1_000 } });
    await worker.runOnce(scope);
    clock = worker.pause!.until.getTime();
    store.settleExhaustedOutbox.mockClear();
    push({ id: 'out-2', effect: 'outbound_send' });
    await worker.runOnce(scope);
    expect(store.settleExhaustedOutbox).not.toHaveBeenCalled();
    expect(worker.pause).toBeUndefined();
  });

  it('falha na liquidação durante a pausa vai para o log (só o nome do erro) e a entrada continua', async () => {
    let clock = new Date('2026-11-30T10:00:00Z').getTime();
    const { store, push } = queue([{ id: 'out-1', effect: 'outbound_send' }]);
    const warn = vi.fn();
    const process = vi.fn(async (record: ChannelOutboxLease) => { if (record.effect === 'outbound_send') throw configError(); });
    const worker = new OmnichannelOutboxWorker(store, process, { workerId: 'w-falha', now: () => new Date(clock), logger: { warn }, configPause: { initialMs: 60_000, maxMs: 60_000 } });
    await worker.runOnce(scope);
    store.settleExhaustedOutbox.mockRejectedValueOnce(Object.assign(new Error('password=segredo host=db'), { name: 'DatabaseError' }));
    push({ id: 'in-1', effect: 'inbound_received' });
    clock += 1_000;
    const result = await worker.runOnce(scope);
    expect(result.claimed).toBe(1);
    const failure = warn.mock.calls.find(([fields]) => (fields as { outcome?: string }).outcome === 'settle_failed');
    expect(failure?.[0]).toMatchObject({ reasonCode: 'OUTBOX_DATABASEERROR', workerId: 'w-falha' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('segredo');
  });

  it('loja sem liquidação avulsa (versão antiga): a pausa segue como antes, sem erro', async () => {
    let clock = new Date('2026-11-30T10:00:00Z').getTime();
    const { store } = queue([{ id: 'out-1', effect: 'outbound_send' }]);
    const { settleExhaustedOutbox: _ignored, ...legacy } = store;
    const process = vi.fn(async () => { throw configError(); });
    const worker = new OmnichannelOutboxWorker(legacy, process, { workerId: 'w-legado', now: () => new Date(clock), configPause: { initialMs: 60_000, maxMs: 60_000 } });
    await worker.runOnce(scope);
    clock += 1_000;
    await expect(worker.runOnce(scope)).resolves.toMatchObject({ paused: true });
  });
});

async function outboundRow(label: string) {
  const inbox = new InMemoryInboxRepository();
  inbox.queues.push({ ...scope, id: 'queue-1', name: 'QA', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
  const repository = clienteEscreveu(new InMemoryOmnichannelRepository(inbox));
  const service = new InboxService(inbox, () => new Date('2026-11-30T08:00:00Z'), repository);
  const conversation = await service.create({ ...scope, actorId: 'qa', queueId: 'queue-1', customerName: 'Contato', channel: 'web_chat', providerConversationId: `${label}@example.invalid`, recipient: { externalId: `${label}@example.invalid` } });
  const message = await service.addMessage({ ...scope, actorId: 'qa', conversationId: conversation.id, body: 'oi', direction: 'outbound', idempotencyKey: `pause-settle-${label}-0001` });
  const [claimed] = await repository.claimOutbox({ scope, workerId: 'w1', limit: 10, leaseMs: 1_000, maxAttempts: 2, now: new Date('2026-11-30T08:00:01Z') });
  return { repository, inbox, message, claimed: claimed! };
}

describe('repositório em memória: settleExhaustedOutbox (F0-D8f item 2)', () => {
  it('envio começado sem id do provedor e lease esgotado vira dead_letter incerto; nada é reclamado', async () => {
    const { repository, inbox, message, claimed } = await outboundRow('uncertain');
    await repository.beginOutboundDispatch({ id: claimed.id, leaseToken: claimed.leaseToken, now: new Date('2026-11-30T08:00:01.500Z') });
    const settled = await repository.settleExhaustedOutbox({ scope, limit: 10, maxAttempts: 1, now: new Date('2026-11-30T08:00:05Z'), effects: ['outbound_send'] });
    expect(settled).toBe(1);
    const row = repository.outbox.find((item) => item.id === claimed.id)!;
    expect(row).toMatchObject({ status: 'dead_letter', reasonCode: 'OMNICHANNEL_DISPATCH_UNCERTAIN', attempts: 1 });
    expect(row.leaseToken).toBeUndefined();
    expect(inbox.messages.find((item) => item.id === message.id)).toMatchObject({ deliveryStatus: 'uncertain' });
  });

  it('com id do provedor conclui como enviado, sem reenviar', async () => {
    const { repository, claimed } = await outboundRow('sent');
    await repository.beginOutboundDispatch({ id: claimed.id, leaseToken: claimed.leaseToken, now: new Date('2026-11-30T08:00:01.500Z') });
    await repository.finishOutboundDispatch({ id: claimed.id, leaseToken: claimed.leaseToken, providerMessageId: 'wamid.PAUSE-1' });
    expect(await repository.settleExhaustedOutbox({ scope, limit: 10, maxAttempts: 1, now: new Date('2026-11-30T08:00:05Z'), effects: ['outbound_send'] })).toBe(1);
    expect(repository.outbox.find((item) => item.id === claimed.id)).toMatchObject({ status: 'completed', providerMessageId: 'wamid.PAUSE-1' });
  });

  it('não toca em lease vigente, em lease vencido com tentativas sobrando, em pending nem em outro efeito/escopo', async () => {
    const { repository, claimed } = await outboundRow('untouched');
    const before = structuredClone(repository.outbox);
    // Lease ainda vigente.
    expect(await repository.settleExhaustedOutbox({ scope, limit: 10, maxAttempts: 1, now: new Date('2026-11-30T08:00:01.500Z'), effects: ['outbound_send'] })).toBe(0);
    // Vencido, mas com tentativas sobrando: é do claim normal (recuperação), não da liquidação.
    expect(await repository.settleExhaustedOutbox({ scope, limit: 10, maxAttempts: 5, now: new Date('2026-11-30T08:00:05Z'), effects: ['outbound_send'] })).toBe(0);
    // Efeito não pedido e outro escopo.
    expect(await repository.settleExhaustedOutbox({ scope, limit: 10, maxAttempts: 1, now: new Date('2026-11-30T08:00:05Z'), effects: ['inbound_received'] })).toBe(0);
    expect(await repository.settleExhaustedOutbox({ scope: { tenantId: 'outro', companyId: 'outra' }, limit: 10, maxAttempts: 1, now: new Date('2026-11-30T08:00:05Z'), effects: ['outbound_send'] })).toBe(0);
    expect(repository.outbox).toEqual(before);
    expect(repository.outbox.find((item) => item.id === claimed.id)?.status).toBe('processing');
  });
});

describe('loja das funções do papel: settleExhaustedOutbox (F0-D8f item 2)', () => {
  function pool(result: unknown[] = [{ settled: 3 }]) {
    const calls: Array<{ text: string; values: unknown[] }> = [];
    const query = vi.fn(async (text: string, values: unknown[] = []) => {
      calls.push({ text, values });
      if (text.includes('settle_exhausted_omnichannel_outbox')) return { rows: result };
      return { rows: [] };
    });
    return { calls, pool: { query, connect: vi.fn(async () => ({ query, release: vi.fn() })) } };
  }

  it('chama a função só de liquidação, no escopo, com os efeitos pedidos dentro dos configurados', async () => {
    const database = pool();
    const store = new FunctionOmnichannelOutboxLeaseStore(database.pool, { effects: ['inbound_received', 'outbound_send'] });
    expect(await store.settleExhaustedOutbox({ scope, limit: 25, maxAttempts: 5, now: new Date(), effects: ['outbound_send'] })).toBe(3);
    const call = database.calls.find((item) => item.text.includes('settle_exhausted_omnichannel_outbox'))!;
    expect(call.text).toBe('SELECT public.settle_exhausted_omnichannel_outbox($1::integer, $2::text[]) AS settled');
    expect(call.values).toEqual([25, ['outbound_send']]);
    expect(database.calls.some((item) => item.text.includes('claim_omnichannel_outbox'))).toBe(false);
    expect(database.calls.map((item) => item.text)).toContain("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)");
  });

  it('loja só de entrada não liquida saída (nenhuma chamada ao banco)', async () => {
    const database = pool();
    const store = new FunctionOmnichannelOutboxLeaseStore(database.pool, { effects: ['inbound_received'] });
    expect(await store.settleExhaustedOutbox({ scope, limit: 25, maxAttempts: 5, now: new Date(), effects: ['outbound_send'] })).toBe(0);
    expect(database.calls).toEqual([]);
  });
});

const name = '20261128230000_omnichannel_settle_exhausted_while_paused.sql';
const path = new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url);
const sql = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '';

describe(`migração ${name} (F0-D8f item 2)`, () => {
  it('existe, roda na transação do motor, como migrador, lock_timeout curto e search_path vazio', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('cria só a função de liquidação, SECURITY DEFINER com search_path fixo, privilégio mínimo e checagem final', () => {
    expect(sql.match(/CREATE (OR REPLACE )?FUNCTION/gu)).toHaveLength(1);
    expect(sql).toContain('CREATE FUNCTION public.settle_exhausted_omnichannel_outbox(p_batch integer, p_effects text[]) RETURNS integer');
    expect(sql).toContain("LANGUAGE plpgsql SECURITY DEFINER\n    SET search_path TO 'pg_catalog'");
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.settle_exhausted_omnichannel_outbox(integer, text[]) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION public.settle_exhausted_omnichannel_outbox(integer, text[]) TO dz23_omnichannel_worker;');
    expect(sql).not.toMatch(/GRANT [^;]* TO (dz23_app|PUBLIC)/u);
    expect(sql).toContain('DZ23_OMNICHANNEL_WORKER_FUNCTION_LEAKED_TO_APP');
    expect(sql).toContain('DZ23_SECURITY_DEFINER_EXECUTABLE_BY_PUBLIC');
    expect(sql).not.toMatch(/\bDROP\b/u);
    // Não redefine o claim nem nenhuma outra função existente.
    expect(sql).not.toContain('FUNCTION public.claim_omnichannel_outbox(p_batch');
  });

  it('só liquida: nunca reclama (sem lease_token novo nem status processing) e usa o mesmo desfecho do claim', () => {
    expect(sql).not.toContain('gen_random_uuid() ,');
    expect(sql).not.toMatch(/lease_token = pg_catalog\.gen_random_uuid\(\)/u);
    expect(sql).not.toMatch(/status = 'processing',/u);
    expect(sql).toContain("status = CASE WHEN outbox.effect = 'outbound_send' AND outbox.provider_message_id IS NOT NULL THEN 'completed' ELSE 'dead_letter' END");
    expect(sql).toContain("WHEN outbox.effect = 'outbound_send' AND outbox.dispatch_token IS NOT NULL THEN 'OMNICHANNEL_DISPATCH_UNCERTAIN'");
    expect(sql).toContain('AND outbox.attempts + 1 >= v_max_attempts');
    expect(sql).toContain('PERFORM public.omnichannel_outbox_settle_message(');
  });
});
