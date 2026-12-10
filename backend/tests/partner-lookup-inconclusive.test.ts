import { describe, expect, it } from 'vitest';

import { AsaasAdapter } from '../api/src/payments/partner/index.js';
import { buildBoleto } from '../scripts/simuladores/parceiro-simulador.js';

/*
 * F3-E8 (obrigação 2 do ledger, auditoria Codex da onda 2): o Asaas não filtra pague-contas nem
 * transferências por externalReference, então o adaptador varre até 5 páginas de 100 antes de criar.
 * Se a 5ª página ainda diz `hasMore: true` sem achar o paymentId, a busca é INCONCLUSIVA: nunca `null`
 * (que levaria a um POST e a um possível pagamento em dobro). O adaptador recusa sem chamar o POST, com
 * PAYMENT_CANCEL_UNCONFIRMED ("precisa de humano": a E8 para o lote e avisa).
 */
type Page = { data: unknown[]; hasMore: boolean };

function fakeAsaas(pages: (path: string, offset: number) => Page) {
  const requests: Array<{ method: string; path: string; offset: number }> = [];
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const offset = Number(url.searchParams.get('offset') ?? '0');
    requests.push({ method, path: url.pathname, offset });
    if (method === 'POST' && url.pathname === '/v3/transfers') {
      return new Response(JSON.stringify({ id: 'tr_novo', status: 'PENDING', value: 10, externalReference: 'x' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (method === 'POST' && url.pathname === '/v3/bill') {
      return new Response(JSON.stringify({ id: 'bill_novo', status: 'PENDING', value: 30, identificationField: 'x' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify(pages(url.pathname, offset)), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const adapter = new AsaasAdapter({ baseUrl: 'http://127.0.0.1:4640', network: 'loopback', apiKey: 'chave-de-teste', webhookToken: 'token-de-teste', fetch: fetchImpl });
  return { adapter, requests };
}

const other = (index: number) => ({ id: `outro_${index}`, status: 'DONE', value: 10, externalReference: `outro-pagamento-${index}` });
const fullPage = (offset: number): Page => ({ data: Array.from({ length: 100 }, (_, index) => other(offset + index)), hasMore: true });

describe('F3-E8: busca do pagamento no Asaas com mais de 5 páginas', () => {
  it('Pix: 5 páginas cheias sem achar o paymentId → PAYMENT_CANCEL_UNCONFIRMED e nenhum POST', async () => {
    const { adapter, requests } = fakeAsaas((_path, offset) => fullPage(offset));
    const promise = adapter.payPix({ paymentId: 'item-de-lote-0001', pixKey: 'fornecedor@exemplo.test', amountCents: 1000, scheduledFor: '2026-12-10', description: 'Lote nº 1' });
    await expect(promise).rejects.toMatchObject({ code: 'PAYMENT_CANCEL_UNCONFIRMED', statusCode: 502 });
    await expect(promise).rejects.toThrow(/conferir|confira/iu);
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(0);
    expect(requests.map((request) => request.offset)).toEqual([0, 100, 200, 300, 400]);
  });

  it('boleto: idem — inconclusivo, sem POST', async () => {
    const { adapter, requests } = fakeAsaas((_path, offset) => fullPage(offset));
    const linha = buildBoleto({ amountCents: 3000, dueDate: '2026-12-15', seed: 'e8-inconclusivo' }).linha;
    await expect(adapter.payBoleto({ paymentId: 'item-de-lote-0002', linhaDigitavel: linha, amountCents: 3000, scheduledFor: '2026-12-10', description: 'Lote nº 1' }))
      .rejects.toMatchObject({ code: 'PAYMENT_CANCEL_UNCONFIRMED' });
    expect(requests.filter((request) => request.method === 'POST')).toHaveLength(0);
  });

  it('acha na 3ª página → devolve o pagamento existente, sem POST; lista que acaba antes (hasMore false) → cria', async () => {
    const found = fakeAsaas((_path, offset) => (offset === 200
      ? { data: [other(1), { id: 'tr_existente', status: 'PENDING', value: 10, externalReference: 'item-de-lote-0003' }], hasMore: true }
      : fullPage(offset)));
    expect(await found.adapter.payPix({ paymentId: 'item-de-lote-0003', pixKey: 'fornecedor@exemplo.test', amountCents: 1000, scheduledFor: '2026-12-10', description: 'x' }))
      .toEqual({ providerPaymentId: 'transfer:tr_existente', status: 'agendado' });
    expect(found.requests.filter((request) => request.method === 'POST')).toHaveLength(0);

    const short = fakeAsaas((_path, offset) => (offset === 100 ? { data: [other(1)], hasMore: false } : fullPage(offset)));
    expect(await short.adapter.payPix({ paymentId: 'item-de-lote-0004', pixKey: 'fornecedor@exemplo.test', amountCents: 1000, scheduledFor: '2026-12-10', description: 'x' }))
      .toEqual({ providerPaymentId: 'transfer:tr_novo', status: 'agendado' });
    expect(short.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
  });
});
