import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { STRIPE_API_VERSION } from '../api/src/billing/index.js';
import { STOPPED_QUEUES, STOPPED_QUEUE_NAMES, StoppedWorkService } from '../api/src/routes/platform/stopped-work.service.js';
import { estorno, segBilling } from './helpers/billing-stripe-events.js';

import type { DatabaseService } from '../api/src/database/index.js';

/*
 * O lugar único do que parou, sem banco: repetir um aviso da Stripe lê o mesmo aviso e aplica uma vez; o que não está parado responde 404;
 * toda repetição fica registrada com o que deu. O SQL das filas é provado em plataforma-parados.integration.test.ts.
 */
const payments = { pi_1: { stripeSubscriptionId: 'sub_seg_1', invoiceId: 'in_0' } };

/** O banco só responde o que o serviço pergunta: o aviso está parado? E guarda o que ele registra. */
function banco(parados: string[]) {
  const registros: unknown[][] = [];
  const database = {
    withPlatformScope: async (_actor: string, work: (tx: unknown) => unknown) => work({
      execute: async (query: { queryChunks: unknown[] }) => {
        const text = query.queryChunks.map((chunk) => (chunk as { value?: string[] }).value?.join('') ?? '').join('?');
        const values = query.queryChunks.filter((chunk) => typeof chunk === 'string');
        if (text.includes('INSERT INTO')) { registros.push(values); return { rows: [] }; }
        return { rows: text.includes('webhook_events') && parados.includes(String(values[0])) ? [{ found: 1 }] : [] };
      },
    }),
  } as unknown as Pick<DatabaseService, 'withPlatformScope'>;
  return { database, registros };
}
const aviso = (id: string) => ({ ...estorno({ id }), api_version: STRIPE_API_VERSION });

describe('o que parou: repetição verdadeira', () => {
  it('repete o mesmo aviso, aplica uma vez e registra o resultado; a segunda repetição não aplica de novo', async () => {
    const lidos: string[] = [];
    const { billing, repository } = segBilling({ payments, avisos: async (id) => { lidos.push(id); return aviso(id); } });
    const { database, registros } = banco(['evt_1']);
    const service = new StoppedWorkService(database, billing.webhooks);
    expect(await service.retry('master', 'avisos_da_stripe', 'evt_1')).toEqual({ id: 'evt_1', ok: true, retried: true, status: 'processed', reason: null });
    await service.retry('master', 'avisos_da_stripe', 'evt_1');
    expect(lidos).toEqual(['evt_1', 'evt_1']);
    expect(await repository.listPaymentMovements('sub_seg_1')).toMatchObject([{ kind: 'refund', stripeEventId: 'evt_1' }]);
    expect(registros).toEqual([['evt_1', 'master', 'requested'], ['evt_1', 'master', 'processed'], ['evt_1', 'master', 'requested'], ['evt_1', 'master', 'processed']]);
  });

  it('duas repetições ao mesmo tempo: uma aplica, a outra espera a vez (409) ou encontra pronto', async () => {
    const { billing, repository } = segBilling({ payments, avisos: async (id) => aviso(id) });
    const service = new StoppedWorkService(banco(['evt_2']).database, billing.webhooks);
    const saidas = await Promise.allSettled([1, 2, 3].map(() => service.retry('master', 'avisos_da_stripe', 'evt_2')));
    expect(saidas.some((item) => item.status === 'fulfilled')).toBe(true);
    for (const item of saidas) if (item.status === 'rejected') expect(item.reason).toMatchObject({ statusCode: 409 });
    expect(await repository.listPaymentMovements('sub_seg_1')).toHaveLength(1);
  });

  it('continua parado quando a causa continua: diz que tentou, por quê, e não diz que deu certo', async () => {
    const { billing } = segBilling({ avisos: async (id) => aviso(id) });
    const { database, registros } = banco(['evt_3']);
    expect(await new StoppedWorkService(database, billing.webhooks).retry('master', 'avisos_da_stripe', 'evt_3'))
      .toEqual({ id: 'evt_3', ok: false, retried: true, status: 'kept', reason: 'STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION' });
    expect(registros).toEqual([['evt_3', 'master', 'requested'], ['evt_3', 'master', 'STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION']]);
  });

  it('o pedido fica gravado, com quem pediu, antes de qualquer efeito; sem conseguir gravar, nada acontece', async () => {
    const { billing, repository } = segBilling({ payments, avisos: async (id) => { lidoCom.push([...registros]); return aviso(id); } });
    const { database, registros } = banco(['evt_5']);
    const lidoCom: unknown[][] = [];
    await new StoppedWorkService(database, billing.webhooks).retry('master', 'avisos_da_stripe', 'evt_5');
    expect(lidoCom).toEqual([[['evt_5', 'master', 'requested']]]);
    const semTrilha = { withPlatformScope: async (_actor: string, work: (tx: unknown) => unknown) => work({
      execute: async (query: { queryChunks: unknown[] }) => {
        if (JSON.stringify(query.queryChunks).includes('INSERT INTO')) throw new Error('trilha fora');
        return { rows: [{ found: 1 }] };
      },
    }) } as unknown as Pick<DatabaseService, 'withPlatformScope'>;
    await expect(new StoppedWorkService(semTrilha, billing.webhooks).retry('master', 'avisos_da_stripe', 'evt_6')).rejects.toThrow('trilha fora');
    expect(lidoCom).toHaveLength(1);
    expect(await repository.listPaymentMovements('sub_seg_1')).toHaveLength(1);
  });

  it.each([
    ['a Stripe não tem mais o aviso', async () => undefined, 'STRIPE_EVENT_NOT_AVAILABLE'],
    ['a Stripe devolve outro aviso', async () => aviso('evt_outro'), 'STRIPE_EVENT_MISMATCH'],
    ['o pagamento sem acesso, que tem caminho próprio', async (id: string) => ({ ...aviso(id), type: 'checkout.session.completed' }), 'BILLING_RELEASE_EVENT_NOT_FOUND'],
    ['o aviso nasceu em outra versão', async (id: string) => ({ ...aviso(id), api_version: '2020-01-01' }), 'STRIPE_EVENT_OTHER_VERSION'],
  ])('%s: recusa com código próprio, nada é aplicado e o aviso continua parado', async (_caso, avisos, code) => {
    const { billing, repository } = segBilling({ payments, avisos });
    const { database, registros } = banco(['evt_4']);
    await expect(new StoppedWorkService(database, billing.webhooks).retry('master', 'avisos_da_stripe', 'evt_4')).rejects.toMatchObject({ code });
    expect(await repository.listPaymentMovements('sub_seg_1')).toEqual([]);
    expect(registros).toEqual([['evt_4', 'master', 'requested'], ['evt_4', 'master', code]]);
  });

  it('não parado, inexistente, código torto e fila sem repetição respondem o mesmo 404, sem falar com a Stripe', async () => {
    let lidos = 0;
    const { billing } = segBilling({ avisos: async (id) => { lidos += 1; return aviso(id); } });
    const service = new StoppedWorkService(banco([]).database, billing.webhooks);
    const uuid = '5f0c9a52-5b0b-4d1c-9a53-0f3f3c6f2b11';
    for (const [queue, id] of [['avisos_da_stripe', 'evt_nada'], ['avisos_da_stripe', 'meta-whatsapp'], ['relatorios', uuid], ['relatorios', 'x'], ...STOPPED_QUEUE_NAMES.filter((name) => !STOPPED_QUEUES[name]).map((name) => [name, uuid] as const)] as const) {
      await expect(service.retry('master', queue, id), `${queue} ${id}`).rejects.toMatchObject({ statusCode: 404, code: 'PLATFORM_STOPPED_WORK_NOT_FOUND' });
    }
    expect(lidos).toBe(0);
  });

  it('a lista da tela e a do banco são a mesma: fila nova entra nas duas, e só repete a que o banco sabe repetir', () => {
    const sql = readFileSync(new URL('../api/src/database/migration/scripts/20261229000730_plataforma_trabalho_parado.sql', import.meta.url), 'utf8');
    const listadas = [...sql.matchAll(/^ {4}SELECT '([a-z_]+)'/gmu)].map((match) => match[1]!);
    expect(listadas.sort()).toEqual([...STOPPED_QUEUE_NAMES].sort());
    const repetem = [...sql.matchAll(/^ {4}WHEN '([a-z_]+)' THEN/gmu)].map((match) => match[1]!);
    expect([...repetem, 'avisos_da_stripe'].sort()).toEqual(STOPPED_QUEUE_NAMES.filter((name) => STOPPED_QUEUES[name]).sort());
  });
});
