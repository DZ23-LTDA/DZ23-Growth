import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it } from 'vitest';

import { assertPosSaleWithoutLiveFiscalDocument } from '../api/src/pos/pos-fiscal-lock.js';
import { salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { SQL } from 'drizzle-orm';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * F4-H1: NFC-e a partir da venda do PDV (origem `pdv`, id = venda do caixa). Valores do espelho em Vendas (centavos);
 * "Consumidor final" = consumidor não identificado até o limite do Ajuste SINIEF 19/16, cl. 4ª, VII, "a" (R$ 10.000,00).
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-h1', companyId: 'company-SINTETICO-h1-A' };
const POS_SALE = '0c5a0000-0000-4000-8000-0000000000c1';
let h: SalesFiscalHarness;

async function failure(promise: Promise<unknown>): Promise<Error & { code?: string; statusCode?: number; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}

beforeEach(async () => {
  h = await salesFiscalHarness(SCOPE);
});

describe('F4-H1: NFC-e da venda do PDV', () => {
  it('venda do PDV gera NFC-e com consumidor não identificado', async () => {
    await h.posSale(POS_SALE, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }]);
    const origin = { kind: 'pdv' as const, id: POS_SALE };
    const preview = await h.service.preview(h.actor(), origin, { type: 'nfce' });
    expect(preview).toMatchObject({ recipient: { partyId: null, identified: false }, origin: { label: 'Venda do PDV' } });
    expect(preview.preview.totals.icms.amountCents).toBe(18000);
    const issued = await h.service.issue(h.actor(), origin, { type: 'nfce', previewHash: preview.previewHash, idempotencyKey: 'chave-pdv-h1-SINTETICO-0001' });
    expect(issued.document).toMatchObject({ type: 'nfce', status: 'autorizada', recipientPartyId: null, origin });
    expect(h.links.rows).toEqual([expect.objectContaining({ originKind: 'pdv', posSaleId: POS_SALE })]);
    // NF-e na venda do caixa só com cliente identificado.
    expect(await failure(h.service.preview(h.actor(), origin, { type: 'nfe' }))).toMatchObject({ code: 'FISCAL_ORIGIN_INCOMPLETE',
      details: { gaps: [expect.objectContaining({ code: 'CUSTOMER_FISCAL_DATA_MISSING', field: 'partyId',
      link: expect.stringMatching(/^\/dashboard\/vendas\?documento=[0-9a-f-]{36}$/u) })] } });
    expect(await failure(h.service.preview(h.actor(), origin, { type: 'nfse' }))).toMatchObject({ code: 'FISCAL_ORIGIN_MODEL_MISMATCH' });
  });

  it('NFC-e de R$ 10.000,00 ou mais sem identificar o consumidor → lacuna com a fonte', async () => {
    await h.posSale(POS_SALE, [{ itemId: h.mesa.id, quantity: '10', unitPriceCents: 100000 }]);
    const error = await failure(h.service.preview(h.actor(), { kind: 'pdv', id: POS_SALE }, { type: 'nfce' }));
    expect(error).toMatchObject({ code: 'FISCAL_ORIGIN_INCOMPLETE', details: { gaps: [expect.objectContaining({ code: 'CONSUMER_IDENTIFICATION_REQUIRED',
      message: expect.stringContaining('Ajuste SINIEF 19/16, cláusula 4ª, VII, "a"') })] } });
    // R$ 9.999,99: passa sem identificar.
    const below = '0c5a0000-0000-4000-8000-0000000000c2';
    await h.posSale(below, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 999999 }]);
    await expect(h.service.preview(h.actor(), { kind: 'pdv', id: below }, { type: 'nfce' })).resolves.toMatchObject({ type: 'nfce' });
  });

  it('venda do caixa ainda não espelhada → 409 FISCAL_ORIGIN_NOT_SYNCED; espelho cancelado → SALE_NOT_CONFIRMED', async () => {
    expect(await failure(h.service.preview(h.actor(), { kind: 'pdv', id: POS_SALE }, { type: 'nfce' })))
      .toMatchObject({ code: 'FISCAL_ORIGIN_NOT_SYNCED', statusCode: 409 });
    const mirror = await h.posSale(POS_SALE, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }]);
    await h.sales.cancel({ ...h.salesContext(), posMirror: true }, mirror.id, { reason: 'cancelada no caixa SINTETICO' });
    expect(await failure(h.service.preview(h.actor(), { kind: 'pdv', id: POS_SALE }, { type: 'nfce' }))).toMatchObject({ code: 'SALE_NOT_CONFIRMED' });
    // A venda do caixa não emite pela rota da venda.
    expect(await failure(h.service.preview(h.actor(), { kind: 'venda', id: mirror.id }, { type: 'nfe' }))).toMatchObject({ code: 'SALE_NOT_CONFIRMED' });
  });

  it('F4-FIX-DS-D (9): venda cancelada no caixa com o espelho ainda confirmado → prévia e emissão recusam (SALE_NOT_CONFIRMED)', async () => {
    await h.posSale(POS_SALE, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }]);
    const origin = { kind: 'pdv' as const, id: POS_SALE };
    const preview = await h.service.preview(h.actor(), origin, { type: 'nfce' });
    // Cancelada no caixa; a sincronização ainda não cancelou o espelho em Vendas.
    h.cancelAtCashier(POS_SALE);
    expect(await failure(h.service.preview(h.actor(), origin, { type: 'nfce' })))
      .toMatchObject({ code: 'SALE_NOT_CONFIRMED', statusCode: 409, details: { status: 'cancelada', source: 'caixa' } });
    expect(await failure(h.service.issue(h.actor(), origin, { type: 'nfce', previewHash: preview.previewHash, idempotencyKey: 'chave-pdv-fixd-SINTETICO-0001' })))
      .toMatchObject({ code: 'SALE_NOT_CONFIRMED' });
    expect(h.provider.issued).toHaveLength(0);
  });

  it('venda que não está no caixa: o espelho sozinho não tira nota, nem na prévia nem na emissão', async () => {
    await h.posSale(POS_SALE, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }]);
    const origin = { kind: 'pdv' as const, id: POS_SALE };
    const { previewHash } = await h.service.preview(h.actor(), origin, { type: 'nfce' });
    h.forgetAtCashier(POS_SALE);
    const recusa = { code: 'SALE_NOT_CONFIRMED', statusCode: 409, details: { status: null, source: 'caixa' } };
    expect(await failure(h.service.preview(h.actor(), origin, { type: 'nfce' }))).toMatchObject(recusa);
    expect(await failure(h.service.issue(h.actor(), origin, { type: 'nfce', previewHash, idempotencyKey: 'chave-pdv-sem-caixa-SINTETICO' }))).toMatchObject(recusa);
    expect(h.provider.issued).toHaveLength(0);
  });

  it('cancelar no caixa a venda com NFC-e viva → 409 SALE_LOCKED_BY_FISCAL_DOCUMENT (trava o espelho e confere a nota)', async () => {
    const executed: string[] = [];
    const answers: Array<{ rows: unknown[] }> = [{ rows: [] }, { rows: [{ id: 'nota', status: 'autorizada' }] }];
    const db = { execute: async (query: SQL) => { executed.push(new PgDialect().sqlToQuery(query).sql); return answers.shift() ?? { rows: [] }; } };
    expect(await failure(assertPosSaleWithoutLiveFiscalDocument(db, SCOPE, POS_SALE))).toMatchObject({ code: 'SALE_LOCKED_BY_FISCAL_DOCUMENT', statusCode: 409 });
    expect(executed[0]).toContain('FOR UPDATE');
    expect(executed[1]).toContain("d.origin_kind = 'pdv'");
    await expect(assertPosSaleWithoutLiveFiscalDocument({ execute: async () => ({ rows: [] }) }, SCOPE, POS_SALE)).resolves.toBeUndefined();
  });
});
