import { describe, expect, it } from 'vitest';

import { DEFAULT_FACTOR4, linkKey, orderLineFor, suggestMatch } from '../api/src/purchases/xml-entry/index.js';

import type { MatchCandidates } from '../api/src/purchases/xml-entry/index.js';

/*
 * F5-C3 — sugestão de vínculo item do XML × produto: vínculo salvo (fornecedor × cProd × uCom) > GTIN > código do
 * fornecedor (SKU) > pedido > nenhum. Fator: o do vínculo; senão o da linha do pedido do mesmo produto e unidade; senão 1.
 */
const PARAF = 'b0000000-0000-4000-8000-00000000000a';
const PORCA = 'b0000000-0000-4000-8000-00000000000b';
const GEMEO = 'b0000000-0000-4000-8000-0000000000c3';
const COPO = 'b0000000-0000-4000-8000-0000000000c2';

const empty = (): MatchCandidates => ({ links: new Map(), byGtin: new Map(), bySku: new Map(), orderLines: [] });
const item = (over: Partial<{ supplierCode: string; purchaseUnit: string; gtin: string | null }> = {}) => ({ supplierCode: 'PARAF-SINT-01', purchaseUnit: 'UN', gtin: '7891234567895', ...over });

describe('F5-C3: sugestão de vínculo dos itens do XML', () => {
  it('sugere pelo vínculo salvo antes do GTIN (e usa o fator do vínculo)', () => {
    const candidates: MatchCandidates = { ...empty(), links: new Map([[linkKey('PARAF-SINT-01', 'UN'), { productId: PORCA, conversionFactor4: 20_000, version: 3 }]]),
      byGtin: new Map([['7891234567895', [PARAF]]]) };
    expect(suggestMatch(item(), candidates)).toEqual({ productId: PORCA, orderLineId: null, conversionFactor4: 20_000, reason: 'vinculo_salvo' });
  });

  it('o vínculo é por fornecedor × código × UNIDADE: outra unidade não usa o vínculo', () => {
    const candidates: MatchCandidates = { ...empty(), links: new Map([[linkKey('PARAF-SINT-01', 'CX'), { productId: PORCA, conversionFactor4: 120_000, version: 1 }]]),
      byGtin: new Map([['7891234567895', [PARAF]]]) };
    expect(suggestMatch(item(), candidates)).toMatchObject({ productId: PARAF, reason: 'gtin', conversionFactor4: DEFAULT_FACTOR4 });
  });

  it('GTIN de um produto só; GTIN de vários cai para o SKU; sem nada → nenhum', () => {
    expect(suggestMatch(item(), { ...empty(), byGtin: new Map([['7891234567895', [PARAF]]]) })).toMatchObject({ productId: PARAF, reason: 'gtin' });
    expect(suggestMatch(item(), { ...empty(), byGtin: new Map([['7891234567895', [PARAF, GEMEO]]]), bySku: new Map([['paraf-sint-01', GEMEO]]) }))
      .toMatchObject({ productId: GEMEO, reason: 'codigo_fornecedor' });
    expect(suggestMatch(item({ gtin: null }), empty())).toEqual({ productId: null, orderLineId: null, conversionFactor4: DEFAULT_FACTOR4, reason: 'nenhum' });
  });

  it('pedido: GTIN de vários produtos e só um deles no pedido; nota de um item com pedido de uma linha', () => {
    const orderLines = [{ id: 'l-1', productId: GEMEO, purchaseUnit: 'UN', conversionFactor4: 10_000 }];
    expect(suggestMatch(item(), { ...empty(), byGtin: new Map([['7891234567895', [PARAF, GEMEO]]]), orderLines }))
      .toEqual({ productId: GEMEO, orderLineId: 'l-1', conversionFactor4: 10_000, reason: 'pedido' });
    expect(suggestMatch(item({ gtin: null, supplierCode: 'DESCONHECIDO' }), { ...empty(), orderLines }, { singleItem: true })).toMatchObject({ productId: GEMEO, reason: 'pedido' });
    expect(suggestMatch(item({ gtin: null, supplierCode: 'DESCONHECIDO' }), { ...empty(), orderLines }, { singleItem: false })).toMatchObject({ reason: 'nenhum' });
  });

  it('linha do pedido: mesmo produto, MESMA unidade e MESMO fator; o fator vem do pedido quando não há vínculo', () => {
    const orderLines = [
      { id: 'l-2', productId: COPO, purchaseUnit: 'CX', conversionFactor4: 120_000 },
      { id: 'l-1', productId: COPO, purchaseUnit: 'UN', conversionFactor4: 10_000 },
    ];
    expect(suggestMatch(item({ supplierCode: 'COPO', purchaseUnit: 'CX', gtin: null }), { ...empty(), bySku: new Map([['copo', COPO]]), orderLines }))
      .toEqual({ productId: COPO, orderLineId: 'l-2', conversionFactor4: 120_000, reason: 'codigo_fornecedor' });
    expect(orderLineFor(orderLines, COPO, 'CX', 10_000)).toBeNull();
    expect(orderLineFor(orderLines, COPO, 'UN', 10_000)?.id).toBe('l-1');
    // Unidade que o pedido não tem: sem linha do pedido (o item entra como não pedido) e fator 1.
    expect(suggestMatch(item({ supplierCode: 'COPO', purchaseUnit: 'PCT', gtin: null }), { ...empty(), bySku: new Map([['copo', COPO]]), orderLines }))
      .toEqual({ productId: COPO, orderLineId: null, conversionFactor4: DEFAULT_FACTOR4, reason: 'codigo_fornecedor' });
  });
});
