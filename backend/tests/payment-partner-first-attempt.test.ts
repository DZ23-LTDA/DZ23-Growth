import { describe, expect, it, vi } from 'vitest';

import { AsaasAdapter } from '../api/src/payments/partner/index.js';
import { buildBoleto } from '../scripts/simuladores/parceiro-simulador.js';
import { BATCH_NOW, batchWorld } from './helpers/payment-batches-fixtures.js';

import type { PartnerPaymentAttempt } from '../api/src/payments/partner/index.js';

/*
 * F3-FIX6 (MÉDIO da onda 5): o adaptador do Asaas varria até 5 páginas de pague-contas/transferências ANTES DE
 * TODO pagamento e recusava com mais de 500 registros — empresa com histórico longo ficava sem pagar. A
 * documentação guardada na E3 mostra que essas listagens NÃO filtram por externalReference (bill: offset, limit,
 * status; transfers: datas e tipo). Então:
 *   - primeira tentativa do item (a trava do banco saiu de 'pendente' sem tentativa anterior): nenhum POST com este
 *     paymentId pode ter chegado ao parceiro → cria direto, sem varrer;
 *   - repetição (ou sem a informação): continua procurando antes de criar e falha FECHADA se a busca não concluir;
 *     nas transferências a busca começa na véspera do dia em que o item nasceu (`dateCreated[ge]`).
 * Só a borda HTTP do parceiro é falsa (fetch); o serviço do lote roda com os repositórios em memória.
 */
type Page = { data: unknown[]; hasMore: boolean };

function fakeAsaas(pages: (path: string, offset: number) => Page) {
  const requests: Array<{ method: string; path: string; offset: number; query: Record<string, string> }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const offset = Number(url.searchParams.get('offset') ?? '0');
    requests.push({ method, path: url.pathname, offset, query: Object.fromEntries(url.searchParams) });
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (method === 'POST' && url.pathname === '/v3/transfers') return json({ id: 'tr_novo', status: 'PENDING', value: 10, externalReference: 'x' });
    if (method === 'POST' && url.pathname === '/v3/bill') return json({ id: 'bill_novo', status: 'PENDING', value: 30, identificationField: 'x' });
    return json(pages(url.pathname, offset));
  }) as typeof fetch;
  const adapter = new AsaasAdapter({ baseUrl: 'http://127.0.0.1:4640', network: 'loopback', apiKey: 'chave-de-teste', webhookToken: 'token-de-teste', fetch: fetchImpl });
  return { adapter, requests };
}

const other = (index: number) => ({ id: `outro_${index}`, status: 'DONE', value: 10, externalReference: `outro-pagamento-${index}` });
const fullPage = (offset: number): Page => ({ data: Array.from({ length: 100 }, (_, index) => other(offset + index)), hasMore: true });
const gets = <T extends { method: string }>(requests: T[]) => requests.filter((request) => request.method === 'GET');
const posts = <T extends { method: string }>(requests: T[]) => requests.filter((request) => request.method === 'POST');

describe('F3-FIX6: pagamento no Asaas sem depender de varrer o histórico inteiro', () => {
  it('primeira tentativa: empresa com mais de 500 transferências paga o Pix (sem varrer; um POST)', async () => {
    const { adapter, requests } = fakeAsaas((_path, offset) => fullPage(offset));
    expect(await adapter.payPix({ paymentId: 'item-fix6-0001', pixKey: 'fornecedor@exemplo.test', amountCents: 1000, scheduledFor: '2026-12-10', description: 'Lote nº 1', firstAttempt: true }))
      .toEqual({ providerPaymentId: 'transfer:tr_novo', status: 'agendado' });
    expect(gets(requests).filter((request) => request.path === '/v3/transfers')).toHaveLength(0);
    expect(posts(requests)).toHaveLength(1);
  });

  it('primeira tentativa: empresa com mais de 500 pague-contas paga o boleto (sem varrer; um POST)', async () => {
    const { adapter, requests } = fakeAsaas((_path, offset) => fullPage(offset));
    const linha = buildBoleto({ amountCents: 3000, dueDate: '2026-12-15', seed: 'fix6-primeira' }).linha;
    const result = await adapter.payBoleto({ paymentId: 'item-fix6-0002', linhaDigitavel: linha, amountCents: 3000, scheduledFor: '2026-12-10', description: 'Lote nº 1', firstAttempt: true });
    expect(result.providerPaymentId).toBe('bill:bill_novo');
    expect(gets(requests).filter((request) => request.path === '/v3/bill')).toHaveLength(0);
    expect(posts(requests)).toHaveLength(1);
  });

  it('repetição: continua procurando antes de criar e falha FECHADA se não concluir (nenhum POST); Pix busca desde a véspera do item', async () => {
    const pix = fakeAsaas((_path, offset) => fullPage(offset));
    await expect(pix.adapter.payPix({ paymentId: 'item-fix6-0003', pixKey: 'fornecedor@exemplo.test', amountCents: 1000, scheduledFor: '2026-12-10', description: 'x',
      firstAttempt: false, createdOn: '2026-12-03' })).rejects.toMatchObject({ code: 'PAYMENT_CANCEL_UNCONFIRMED' });
    expect(posts(pix.requests)).toHaveLength(0);
    expect(gets(pix.requests).every((request) => request.query['dateCreated[ge]'] === '2026-12-02')).toBe(true);

    // Sem a informação da tentativa (outro chamador): o comportamento conservador de antes.
    const unknown = fakeAsaas((_path, offset) => fullPage(offset));
    await expect(unknown.adapter.payPix({ paymentId: 'item-fix6-0004', pixKey: 'fornecedor@exemplo.test', amountCents: 1000, scheduledFor: '2026-12-10', description: 'x' }))
      .rejects.toMatchObject({ code: 'PAYMENT_CANCEL_UNCONFIRMED' });
    expect(posts(unknown.requests)).toHaveLength(0);

    // Repetição que ACHA o pagamento já criado: devolve o existente, sem POST.
    const found = fakeAsaas(() => ({ data: [{ id: 'tr_existente', status: 'PENDING', value: 10, externalReference: 'item-fix6-0005' }], hasMore: false }));
    expect(await found.adapter.payPix({ paymentId: 'item-fix6-0005', pixKey: 'fornecedor@exemplo.test', amountCents: 1000, scheduledFor: '2026-12-10', description: 'x', firstAttempt: false }))
      .toEqual({ providerPaymentId: 'transfer:tr_existente', status: 'agendado' });
    expect(posts(found.requests)).toHaveLength(0);
  });

  it('lote: a 1ª chamada do item vai com firstAttempt=true; o reenvio do item incerto (parado > 2 min) vai com false e o mesmo paymentId', async () => {
    let now = BATCH_NOW;
    const world = await batchWorld({ now: () => now });
    const spy = vi.spyOn(world.partner!, 'payPix');
    const installmentId = await world.payable(100_000);
    const created = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10',
      items: [{ installmentId, method: 'pix_chave', target: 'fornecedor@exemplo.test' }], idempotencyKey: 'fix6-lote-tentativa' });
    await world.service.submit(world.context('montador'), created.detail.batch.id);
    await world.service.approve(world.context('aprovador1'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash });
    world.partner!.failNext('PAYMENT_PROVIDER_TIMEOUT', 'O parceiro não respondeu em 10 segundos.');
    const first = await world.service.send(world.context('aprovador1'), created.detail.batch.id);
    expect(first.summary).toMatchObject({ sent: 1, uncertain: 1 });
    now = new Date(BATCH_NOW.getTime() + 3 * 60_000);
    await world.service.send(world.context('aprovador1'), created.detail.batch.id);
    const itemId = created.detail.items[0]!.id;
    expect(spy.mock.calls.map(([input]) => input as PartnerPaymentAttempt & { paymentId: string }).map((input) => [input.paymentId, input.firstAttempt, input.createdOn])).toEqual([
      [itemId, true, '2026-12-03'],
      [itemId, false, '2026-12-03'],
    ]);
  });
});
