import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ChannelProviderRegistry,
  createOmnichannelOutboxProcessor,
  InMemoryOmnichannelRepository,
  OmnichannelOutboundDispatcher,
  OmnichannelOutboxWorker,
  OutboundDispatchError,
} from '../api/src/omnichannel/index.js';
import { InMemoryInboxRepository } from '../api/src/inbox/index.js';

import type { ChannelOutboxLease, OmnichannelOutboxLeaseStore } from '../api/src/omnichannel/index.js';

/*
 * F0-D8e item 5: a pausa por erro de configuração da rota interna só é limpa depois de um
 * despacho bem-sucedido (antes, uma rodada vazia — claimed === 0 — limpava a pausa sem provar
 * que a rota voltou, e o próximo erro recomeçava o backoff em 30 s). Durante a pausa o worker
 * continua processando inbound_received (a entrada não atrasa).
 * F0-D8e item 8: o processador do worker interno trata 4xx de configuração explicitamente
 * (pausa) e nenhum 4xx do dispatcher chega ao worker sem marca.
 */
const scope = { tenantId: 'tenant-d8e', companyId: 'company-d8e' };
type Effect = ChannelOutboxLease['effect'];

afterEach(() => { vi.restoreAllMocks(); });

function lease(id: string, effect: Effect): ChannelOutboxLease {
  return {
    ...scope, id, messageId: `message-${id}`, effect, status: 'processing', attempts: 0,
    nextAttemptAt: new Date(0), leaseOwner: 'w', leaseToken: `token-${id}`, leaseExpiresAt: new Date(0), correlationId: `corr-${id}`,
  } as ChannelOutboxLease;
}

/** Fila falsa que respeita o filtro de efeitos do claim (como as funções SQL). */
function queue(rows: Array<{ id: string; effect: Effect }>) {
  const pending = [...rows];
  const claimedEffects: Effect[][] = [];
  // F0-D8f: a linha devolvida volta com o efeito que tinha quando foi reclamada (antes fixo em outbound_send).
  const leased = new Map<string, Effect>();
  const store: OmnichannelOutboxLeaseStore = {
    claimOutbox: vi.fn(async (input) => {
      const allowed = (input as { effects?: readonly Effect[] }).effects ?? ['inbound_received', 'outbound_send'];
      claimedEffects.push([...allowed]);
      const index = pending.findIndex((row) => allowed.includes(row.effect));
      if (index < 0) return [];
      const [row] = pending.splice(index, 1);
      leased.set(row!.id, row!.effect);
      return [lease(row!.id, row!.effect)];
    }),
    completeOutbox: vi.fn(async () => true),
    renewOutbox: vi.fn(async () => true),
    failClaimedOutbox: vi.fn(async () => undefined),
    completeSentOutbox: vi.fn(async () => true),
    releaseClaimedOutbox: vi.fn(async (input) => {
      const effect = leased.get(input.id);
      if (!effect) return false;
      leased.delete(input.id);
      pending.unshift({ id: input.id, effect });
      return true;
    }),
  };
  return { store, pending, claimedEffects, push: (row: { id: string; effect: Effect }) => pending.push(row) };
}

const configError = () => Object.assign(new Error('INTERNAL_SERVICE_INVALID_TOKEN'), { name: 'OutboxDispatchFailed', reasonCode: 'INTERNAL_SERVICE_INVALID_TOKEN', configError: true });

describe('item 5: a pausa só some depois de um despacho bem-sucedido (F0-D8e)', () => {
  it('rodada vazia depois da pausa NÃO limpa a pausa: o próximo erro continua o backoff', async () => {
    let clock = new Date('2026-11-30T10:00:00Z').getTime();
    const { store, push } = queue([{ id: 'r1', effect: 'outbound_send' }]);
    const process = vi.fn(async () => { throw configError(); });
    const worker = new OmnichannelOutboxWorker(store, process, { workerId: 'w-vazia', now: () => new Date(clock), configPause: { initialMs: 1_000, maxMs: 60_000 } });

    await worker.runOnce(scope);
    expect(worker.pause).toMatchObject({ consecutive: 1 });
    // A linha devolvida some da fila (outra instância a pegou); a pausa vence e a rodada vem vazia.
    clock = worker.pause!.until.getTime();
    (store.claimOutbox as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    const empty = await worker.runOnce(scope);
    expect(empty.claimed).toBe(0);
    expect(worker.pause).toMatchObject({ consecutive: 1, reasonCode: 'INTERNAL_SERVICE_INVALID_TOKEN' });

    // A rota continua quebrada: o backoff dobra (não recomeça em 1 s).
    push({ id: 'r2', effect: 'outbound_send' });
    await worker.runOnce(scope);
    expect(worker.pause).toMatchObject({ consecutive: 2, until: new Date(clock + 2_000) });
  });

  it('rodada só com inbound depois da pausa não limpa; o primeiro envio bem-sucedido limpa', async () => {
    let clock = new Date('2026-11-30T10:00:00Z').getTime();
    const { store, push } = queue([{ id: 'out-1', effect: 'outbound_send' }]);
    const process = vi.fn(async (record: ChannelOutboxLease) => {
      if (record.effect === 'inbound_received') return;
      if (process.mock.calls.filter(([item]) => item.effect === 'outbound_send').length === 1) throw configError();
      return { providerMessageId: 'EVO-OK' };
    });
    const worker = new OmnichannelOutboxWorker(store, process, { workerId: 'w-inbound', now: () => new Date(clock), configPause: { initialMs: 1_000, maxMs: 60_000 } });
    await worker.runOnce(scope);
    expect(worker.pause).toBeDefined();

    clock = worker.pause!.until.getTime();
    // A linha de saída devolvida foi pega por outra instância; aqui só chega entrada.
    const pendingOut = (store.releaseClaimedOutbox as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(pendingOut).toBe(1);
    (store.claimOutbox as ReturnType<typeof vi.fn>).mockResolvedValueOnce([lease('in-1', 'inbound_received')]).mockResolvedValueOnce([]);
    await worker.runOnce(scope);
    expect(worker.pause).toMatchObject({ consecutive: 1 });

    push({ id: 'out-2', effect: 'outbound_send' });
    await worker.runOnce(scope);
    expect(store.completeSentOutbox).toHaveBeenCalled();
    expect(worker.pause).toBeUndefined();
  });

  it('durante a pausa a entrada continua: reclama só inbound_received e não toca em outbound_send', async () => {
    let clock = new Date('2026-11-30T10:00:00Z').getTime();
    const { store, push, pending, claimedEffects } = queue([{ id: 'out-1', effect: 'outbound_send' }]);
    const process = vi.fn(async (record: ChannelOutboxLease) => { if (record.effect === 'outbound_send') throw configError(); });
    const worker = new OmnichannelOutboxWorker(store, process, { workerId: 'w-entrada', now: () => new Date(clock), configPause: { initialMs: 60_000, maxMs: 60_000 } });
    await worker.runOnce(scope);
    expect(worker.pause).toBeDefined();
    expect(pending.map((row) => row.id)).toEqual(['out-1']);

    push({ id: 'in-1', effect: 'inbound_received' });
    push({ id: 'in-2', effect: 'inbound_received' });
    clock += 1_000; // pausa ainda ativa
    claimedEffects.length = 0;
    const result = await worker.runOnce(scope);
    expect(result).toMatchObject({ claimed: 2, paused: true });
    expect(claimedEffects.every((effects) => effects.length === 1 && effects[0] === 'inbound_received')).toBe(true);
    expect(process.mock.calls.map(([record]) => record.id)).toEqual(['out-1', 'in-1', 'in-2']);
    expect(store.completeOutbox).toHaveBeenCalledTimes(2);
    expect(pending.map((row) => row.id)).toEqual(['out-1']);
    expect(worker.pause).toMatchObject({ consecutive: 1 });
  });
});

describe('item 8: nenhum 4xx do dispatcher chega ao worker sem marca (F0-D8e)', () => {
  const marks = ['leaseLost', 'uncertain', 'permanent', 'awaitResult', 'configError'] as const;
  // F0-D8f: `undefined` é de fato um erro sem código (antes virava 'SOME_4XX' no teste); um código
  // desconhecido aparece explicitamente na lista.
  const codes = [undefined, 'SOME_4XX', 'OMNICHANNEL_OUTBOX_LEASE_INVALID', 'OMNICHANNEL_DISPATCH_UNCERTAIN', 'OMNICHANNEL_OUTBOX_DISPATCH_IN_PROGRESS', 'OUTBOUND_DISPATCH_NOT_FOUND', 'INTERNAL_SERVICE_INVALID_TOKEN'];

  it('todo status 400..499, com qualquer código, sai com exatamente uma marca', async () => {
    const processor = createOmnichannelOutboxProcessor(new InMemoryOmnichannelRepository(new InMemoryInboxRepository()), new ChannelProviderRegistry());
    const spy = vi.spyOn(OmnichannelOutboundDispatcher.prototype, 'dispatch');
    const unmarked: string[] = [];
    for (let status = 400; status <= 499; status++) {
      for (const code of codes) {
        spy.mockRejectedValueOnce(new OutboundDispatchError(code as string, 'x', status));
        const error = await processor(lease('row', 'outbound_send'), { idempotencyKey: 'k', correlationId: 'c', leaseToken: 't' }).then(() => undefined, (value: unknown) => value as Record<string, unknown>);
        const present = marks.filter((mark) => error?.[mark] === true);
        if (present.length !== 1) unmarked.push(`${status}:${code ?? '-'}:${present.join('+') || 'nenhuma'}`);
      }
    }
    expect(unmarked).toEqual([]);
  });

  it('4xx de configuração (400/401/403/404) pausa o worker interno e devolve a linha sem gastar tentativa', async () => {
    const processor = createOmnichannelOutboxProcessor(new InMemoryOmnichannelRepository(new InMemoryInboxRepository()), new ChannelProviderRegistry());
    for (const status of [400, 401, 403, 404]) {
      vi.spyOn(OmnichannelOutboundDispatcher.prototype, 'dispatch').mockRejectedValueOnce(new OutboundDispatchError('ROUTE_MISCONFIGURED', 'x', status));
      await expect(processor(lease('row', 'outbound_send'), { idempotencyKey: 'k', correlationId: 'c', leaseToken: 't' }))
        .rejects.toMatchObject({ reasonCode: 'ROUTE_MISCONFIGURED', configError: true });
    }
  });
});
