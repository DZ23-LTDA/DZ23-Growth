import { readFileSync, readdirSync } from 'node:fs';

import { beforeEach, describe, expect, it } from 'vitest';

import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { NFE_RULE, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * PEND-226 na emissão: a venda marcada como nota por outro sistema ou dispensada não sai pelo DZ23. A conferência é do serviço que emite, na
 * transação da reserva, e vale para toda porta (tela, lote, API, IA e automático). A corrida no Postgres está em
 * f4-vinculo-origem-nota.integration.test.ts; o automático, em fiscal-auto-issue-consumer.test.ts. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-marca', companyId: 'company-SINTETICO-marca' };
const POS = '00000000-0000-4000-8000-00000000ca01';
const MARCADA = { code: 'FISCAL_SALE_MARKED', statusCode: 409 };

let h: SalesFiscalHarness;
beforeEach(async () => { h = await salesFiscalHarness(SCOPE); });

type Origin = { kind: 'venda' | 'contrato_ciclo' | 'pdv'; id: string };
/** As três origens que são a nota de uma venda, com o id que a marcação usa. */
const casos: Record<string, () => Promise<{ origin: Origin; type: string; key: string }>> = {
  'venda': async () => { const sale = await h.sale([{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }], { ruleId: NFE_RULE }); return { origin: { kind: 'venda', id: sale.id }, type: 'nfe', key: sale.id }; },
  'ciclo do contrato': async () => { const { contract, billing, sale } = await h.contractCycle('2026-11'); return { origin: { kind: 'contrato_ciclo', id: `${contract.id}:${billing.id}` }, type: 'nfse', key: sale.id }; },
  'venda do caixa': async () => { await h.posSale(POS, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }]); return { origin: { kind: 'pdv', id: POS }, type: 'nfce', key: POS }; },
};

describe.each(Object.keys(casos))('%s marcada', (nome) => {
  it('a prévia e a emissão recusam, dizem o que fazer, e nada é reservado, enviado nem descontado da cota', async () => {
    const { origin, type, key } = await casos[nome]!();
    const { previewHash } = await h.service.preview(h.actor(), origin, { type });
    h.marks.set(key, 'valendo');
    await expect(h.service.preview(h.actor(), origin, { type })).rejects.toMatchObject(MARCADA);
    await expect(h.service.issue(h.actor(), origin, { type, previewHash, idempotencyKey: 'chave-de-teste-marcada-0001' })).rejects.toMatchObject({ ...MARCADA, message: expect.stringMatching(/desfaça a marcação[\s\S]*Nada foi enviado/u) });
    // A porta direta do serviço que emite (lote, API e IA) responde igual.
    await expect(h.issuance.issue(h.actor(), { origin, type: type as never, establishmentId: MATRIZ, previewHash, idempotencyKey: 'chave-de-teste-marcada-0002' })).rejects.toMatchObject(MARCADA);
    expect(h.provider.issued).toHaveLength(0);
    expect((await h.service.list(h.actor(), origin)).documents).toEqual([]);

    h.marks.set(key, 'desfeita');
    expect((await h.service.issue(h.actor(), origin, { type, previewHash, idempotencyKey: 'chave-de-teste-marcada-0003' })).document.status).toBe('autorizada');
  });
});

it('a marca gravada durante o preparo vale: a conferência se repete na transação que reserva, e a cota volta', async () => {
  const { origin, type, key } = await casos['venda']!();
  const { previewHash } = await h.service.preview(h.actor(), origin, { type });
  const consume = h.quota.consume.bind(h.quota);
  h.quota.consume = async (scope) => { await consume(scope); h.marks.set(key, 'valendo'); };
  await expect(h.service.issue(h.actor(), origin, { type, previewHash, idempotencyKey: 'chave-de-teste-no-meio-0001' })).rejects.toMatchObject(MARCADA);
  expect(h.provider.issued).toHaveLength(0);
  expect((await h.service.list(h.actor(), origin)).documents).toEqual([]);
});

it('a nota que já saiu segue a vida dela: a mesma chave devolve a nota, outra chave aponta para ela', async () => {
  const { origin, type, key } = await casos['venda']!();
  const { previewHash } = await h.service.preview(h.actor(), origin, { type });
  const first = await h.service.issue(h.actor(), origin, { type, previewHash, idempotencyKey: 'chave-de-teste-ja-saiu-0001' });
  h.marks.set(key, 'valendo');
  expect(await h.service.issue(h.actor(), origin, { type, previewHash, idempotencyKey: 'chave-de-teste-ja-saiu-0001' })).toMatchObject({ replayed: true, document: { id: first.document.id } });
  await expect(h.service.issue(h.actor(), origin, { type, previewHash, idempotencyKey: 'chave-de-teste-ja-saiu-0002' })).rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_ALREADY_ISSUED' });
  expect(h.provider.issued).toHaveLength(1);
});

it('a tentativa nova depois de um envio que não chegou também é recusada', async () => {
  const { origin, type, key } = await casos['venda']!();
  const { previewHash } = await h.service.preview(h.actor(), origin, { type });
  h.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
  const first = await h.service.issue(h.actor(), origin, { type, previewHash, idempotencyKey: 'chave-de-teste-de-novo-0001' });
  expect(first.document.status).toBe('erro_envio');
  h.marks.set(key, 'valendo');
  await expect(h.issuance.retryAfterRejection(h.actor(), first.document.id, { previewHash, idempotencyKey: 'chave-de-teste-de-novo-0002' })).rejects.toMatchObject(MARCADA);
  expect(h.provider.issued).toHaveLength(1);
});

it('só o serviço que confere a marcação fala com o emissor para emitir: tela, lote, contrato, API, IA e repetição passam por ele', () => {
  const root = new URL('../api/src/', import.meta.url);
  const callers = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'))
    .filter((file) => /\bclient\s*\.\s*issue\s*\(/u.test(readFileSync(new URL(file.replaceAll('\\', '/'), root), 'utf8')));
  expect(callers.map((file) => file.replaceAll('\\', '/'))).toEqual(['fiscal/issuance/issuance.service.ts']);
});
