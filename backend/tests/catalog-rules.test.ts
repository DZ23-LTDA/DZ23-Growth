import { describe, expect, it } from 'vitest';

import {
  COMMERCIAL_UNITS,
  isValidGtin,
  kitPriceCents,
  validateCatalogItem,
  variantAttributesKey,
} from '../api/src/catalog/index.js';

import type { CatalogItemInput, CatalogIssue, CatalogRuleContext } from '../api/src/catalog/index.js';

/*
 * F2-B2: regras puras do catálogo (erro bloqueia a gravação; aviso não). As regras que dependem do
 * banco (SKU único na empresa entre itens e variações, componente de outra empresa) ficam no
 * repositório e no banco (catalog-repository.test.ts e catalog.integration.test.ts).
 */
function product(overrides: Partial<CatalogItemInput> = {}): CatalogItemInput {
  return {
    type: 'produto',
    format: 'simples',
    name: 'Arroz tipo 1 5 kg',
    sku: 'ARZ-5',
    unit: 'UN',
    salePriceCents: 2990,
    fiscal: { ncm: '10063021', origin: 0 },
    ...overrides,
  };
}

function codes(issues: readonly CatalogIssue[], severity?: 'error' | 'warning'): string[] {
  return issues.filter((issue) => !severity || issue.severity === severity).map((issue) => issue.code);
}

const components: CatalogRuleContext['components'] = new Map([
  ['item-a', { type: 'produto', active: true, variantIds: ['var-a1'] }],
  ['item-b', { type: 'produto', active: true, variantIds: [] }],
  ['item-servico', { type: 'servico', active: true, variantIds: [] }],
  ['item-kit', { type: 'kit', active: true, variantIds: [] }],
  ['item-inativo', { type: 'produto', active: false, variantIds: [] }],
]);

describe('validateCatalogItem — itens válidos', () => {
  it('produto simples completo não tem erro nem aviso', () => {
    expect(validateCatalogItem(product())).toEqual([]);
  });

  it('serviço com código LC 116 não tem erro nem aviso', () => {
    expect(validateCatalogItem(product({ type: 'servico', unit: 'H', sku: 'CONS-1', fiscal: { serviceCodeLc116: '01.07', nbs: '115012000' } }))).toEqual([]);
  });

  it('produto com variação e kit válidos passam', () => {
    expect(validateCatalogItem(product({
      format: 'com_variacao',
      variants: [
        { attributes: { Cor: 'Azul', Tamanho: 'P' }, sku: 'CAM-AZ-P' },
        { attributes: { Cor: 'Azul', Tamanho: 'M' }, sku: 'CAM-AZ-M', gtin: '7891000315507' },
      ],
    }))).toEqual([]);
    expect(validateCatalogItem(product({
      type: 'kit', sku: 'KIT-1', fiscal: { ncm: '10063021' },
      kit: { pricing: 'soma', components: [
        { componentItemId: 'item-a', componentVariantId: 'var-a1', quantity: '2', unitPriceCents: 1000 },
        { componentItemId: 'item-servico', quantity: '1', unitPriceCents: 500 },
      ] },
    }), { components })).toEqual([]);
  });
});

describe('validateCatalogItem — kits', () => {
  it('kit dentro de kit é recusado (KIT_NESTED)', () => {
    const issues = validateCatalogItem(product({
      type: 'kit', kit: { pricing: 'soma', components: [{ componentItemId: 'item-kit', quantity: '1', unitPriceCents: 100 }] },
    }), { components });
    expect(codes(issues, 'error')).toEqual(['KIT_NESTED']);
  });

  it('kit que contém a si mesmo é recusado (KIT_SELF)', () => {
    const issues = validateCatalogItem(product({
      type: 'kit', kit: { pricing: 'fixo', components: [{ componentItemId: 'kit-proprio', quantity: '1', unitPriceCents: 100 }] },
    }), { components, selfId: 'kit-proprio' });
    expect(codes(issues, 'error')).toContain('KIT_SELF');
  });

  it('kit sem componente, componente repetido, quantidade inválida, inexistente, inativo e variação de outro item', () => {
    expect(codes(validateCatalogItem(product({ type: 'kit', kit: { pricing: 'soma', components: [] } }), { components }), 'error')).toEqual(['KIT_REQUIRED']);
    expect(codes(validateCatalogItem(product({ type: 'kit', kit: null }), { components }), 'error')).toEqual(['KIT_REQUIRED']);
    expect(codes(validateCatalogItem(product({
      type: 'kit', kit: { pricing: 'soma', components: [
        { componentItemId: 'item-b', quantity: '1', unitPriceCents: 100 },
        { componentItemId: 'item-b', quantity: '2', unitPriceCents: 100 },
      ] },
    }), { components }), 'error')).toEqual(['KIT_COMPONENT_DUPLICATE']);
    for (const quantity of ['0', '-1', '1.23456', 'dois', '']) {
      expect(codes(validateCatalogItem(product({
        type: 'kit', kit: { pricing: 'soma', components: [{ componentItemId: 'item-b', quantity, unitPriceCents: 100 }] },
      }), { components }), 'error'), quantity).toEqual(['KIT_QUANTITY_INVALID']);
    }
    expect(codes(validateCatalogItem(product({
      type: 'kit', kit: { pricing: 'soma', components: [{ componentItemId: 'nao-existe', quantity: '1', unitPriceCents: 100 }] },
    }), { components }), 'error')).toEqual(['KIT_COMPONENT_NOT_FOUND']);
    expect(codes(validateCatalogItem(product({
      type: 'kit', kit: { pricing: 'soma', components: [{ componentItemId: 'item-inativo', quantity: '1', unitPriceCents: 100 }] },
    }), { components }), 'error')).toEqual(['KIT_COMPONENT_INACTIVE']);
    expect(codes(validateCatalogItem(product({
      type: 'kit', kit: { pricing: 'soma', components: [{ componentItemId: 'item-b', componentVariantId: 'var-a1', quantity: '1', unitPriceCents: 100 }] },
    }), { components }), 'error')).toEqual(['KIT_COMPONENT_NOT_FOUND']);
  });

  it('item que não é kit não leva componentes; kit não tem variação', () => {
    expect(codes(validateCatalogItem(product({
      kit: { pricing: 'soma', components: [{ componentItemId: 'item-b', quantity: '1', unitPriceCents: 100 }] },
    }), { components }), 'error')).toEqual(['KIT_NOT_ALLOWED']);
    expect(codes(validateCatalogItem(product({
      type: 'kit', format: 'com_variacao', variants: [{ attributes: { Cor: 'Azul' }, sku: 'K-AZ' }],
      kit: { pricing: 'soma', components: [{ componentItemId: 'item-b', quantity: '1', unitPriceCents: 100 }] },
    }), { components }), 'error')).toEqual(['KIT_VARIANT']);
  });

  it('kitPriceCents: soma 2×R$ 10 + 1×R$ 5 = R$ 25; fixo usa o preço do item', () => {
    const base = { salePriceCents: 9999 };
    expect(kitPriceCents({ ...base, kit: { pricing: 'soma', components: [
      { componentItemId: 'a', quantity: '2', unitPriceCents: 1000 },
      { componentItemId: 'b', quantity: '1', unitPriceCents: 500 },
    ] } })).toBe(2500);
    expect(kitPriceCents({ ...base, kit: { pricing: 'soma', components: [
      { componentItemId: 'a', quantity: '0.5', unitPriceCents: 199 },
      { componentItemId: 'b', quantity: '3', unitPriceCents: 333 },
    ] } })).toBe(100 + 999);
    expect(kitPriceCents({ ...base, kit: { pricing: 'fixo', components: [{ componentItemId: 'a', quantity: '2', unitPriceCents: 1000 }] } })).toBe(9999);
    expect(kitPriceCents({ ...base, kit: null })).toBe(9999);
  });
});

describe('validateCatalogItem — variações', () => {
  it('variação exige ao menos 1 atributo (VARIANT_ATTRIBUTES_REQUIRED)', () => {
    for (const attributes of [{}, { Cor: '' }, { '': 'Azul' }, { '  ': '  ' }]) {
      expect(codes(validateCatalogItem(product({ format: 'com_variacao', variants: [{ attributes, sku: 'V-1' }] })), 'error')).toEqual(['VARIANT_ATTRIBUTES_REQUIRED']);
    }
  });

  it('combinação repetida, mesmo com caixa e espaços diferentes, é recusada (VARIANT_DUPLICATE)', () => {
    const issues = validateCatalogItem(product({ format: 'com_variacao', variants: [
      { attributes: { Cor: 'Azul', Tamanho: 'P' }, sku: 'V-1' },
      { attributes: { tamanho: ' p ', cor: 'AZUL' }, sku: 'V-2' },
    ] }));
    expect(codes(issues, 'error')).toEqual(['VARIANT_DUPLICATE']);
    expect(variantAttributesKey({ Tamanho: 'P', Cor: 'Azul' })).toBe(variantAttributesKey({ cor: ' azul ', TAMANHO: 'p' }));
  });

  it('com_variacao sem variação e simples com variação são recusados', () => {
    expect(codes(validateCatalogItem(product({ format: 'com_variacao', variants: [] })), 'error')).toEqual(['VARIANTS_REQUIRED']);
    expect(codes(validateCatalogItem(product({ variants: [{ attributes: { Cor: 'Azul' }, sku: 'V-1' }] })), 'error')).toEqual(['VARIANTS_NOT_ALLOWED']);
  });

  it('serviço não tem variação (SERVICE_VARIANT)', () => {
    const issues = validateCatalogItem(product({ type: 'servico', unit: 'H', format: 'com_variacao', fiscal: { serviceCodeLc116: '01.07' },
      variants: [{ attributes: { Nivel: 'Senior' }, sku: 'S-1' }] }));
    expect(codes(issues, 'error')).toEqual(['SERVICE_VARIANT']);
  });

  it('SKU repetido dentro do próprio item (item e variação ou duas variações) é recusado (SKU_DUPLICATE)', () => {
    expect(codes(validateCatalogItem(product({ format: 'com_variacao', sku: 'CAM', variants: [{ attributes: { Cor: 'Azul' }, sku: 'cam' }] })), 'error')).toEqual(['SKU_DUPLICATE']);
    expect(codes(validateCatalogItem(product({ format: 'com_variacao', variants: [
      { attributes: { Cor: 'Azul' }, sku: 'V-1' },
      { attributes: { Cor: 'Verde' }, sku: 'v-1' },
    ] })), 'error')).toEqual(['SKU_DUPLICATE']);
  });
});

describe('validateCatalogItem — GTIN, unidade, preço, nome e SKU', () => {
  it('GTIN com dígito verificador GS1 (8, 12, 13 e 14 dígitos)', () => {
    for (const valid of ['96385074', '036000291452', '7891000315507', '17891000315504']) expect(isValidGtin(valid), valid).toBe(true);
    for (const invalid of ['96385075', '7891000315508', '789100031550', '78910003155077', 'ABC', '']) expect(isValidGtin(invalid), invalid).toBe(false);
    expect(codes(validateCatalogItem(product({ gtin: '7891000315508' })), 'error')).toEqual(['GTIN_INVALID']);
    expect(codes(validateCatalogItem(product({ format: 'com_variacao', variants: [{ attributes: { Cor: 'Azul' }, sku: 'V-1', gtin: '123' }] })), 'error')).toEqual(['GTIN_INVALID']);
  });

  it('unidade fora da lista comercial é recusada', () => {
    expect(COMMERCIAL_UNITS).toEqual(expect.arrayContaining(['UN', 'KG', 'G', 'L', 'ML', 'M', 'M2', 'M3', 'CX', 'PC', 'PCT', 'DZ', 'PAR', 'H', 'KIT']));
    expect(codes(validateCatalogItem(product({ unit: 'XPTO' })), 'error')).toEqual(['UNIT_INVALID']);
  });

  it('nome, SKU e preço obrigatórios e dentro dos limites', () => {
    expect(codes(validateCatalogItem(product({ name: '  ' })), 'error')).toEqual(['NAME_REQUIRED']);
    expect(codes(validateCatalogItem(product({ name: 'x'.repeat(121) })), 'error')).toEqual(['NAME_TOO_LONG']);
    expect(codes(validateCatalogItem(product({ sku: '' })), 'error')).toEqual(['SKU_REQUIRED']);
    expect(codes(validateCatalogItem(product({ sku: 'x'.repeat(61) })), 'error')).toEqual(['SKU_INVALID']);
    for (const salePriceCents of [-1, 1.5, Number.NaN, 100_000_000_000_000]) {
      expect(codes(validateCatalogItem(product({ salePriceCents })), 'error'), String(salePriceCents)).toEqual(['PRICE_INVALID']);
    }
    expect(codes(validateCatalogItem(product({ costPriceCents: -5 })), 'error')).toEqual(['PRICE_INVALID']);
  });

  it('peso com até 4 casas, não negativo', () => {
    expect(validateCatalogItem(product({ grossWeightKg: '5.0250', netWeightKg: '5' }))).toEqual([]);
    expect(codes(validateCatalogItem(product({ grossWeightKg: '5,02' })), 'error')).toEqual(['WEIGHT_INVALID']);
    expect(codes(validateCatalogItem(product({ netWeightKg: '-1' })), 'error')).toEqual(['WEIGHT_INVALID']);
  });
});

describe('validateCatalogItem — dados fiscais', () => {
  it('produto sem NCM gera só aviso NCM_MISSING (a nota fiscal vai pedir)', () => {
    const issues = validateCatalogItem(product({ fiscal: {} }));
    expect(codes(issues, 'error')).toEqual([]);
    expect(codes(issues, 'warning')).toEqual(['NCM_MISSING']);
    expect(issues[0]?.message).toMatch(/nota fiscal/u);
  });

  it('serviço sem código LC 116 nem NBS gera só aviso SERVICE_CODE_MISSING', () => {
    const issues = validateCatalogItem(product({ type: 'servico', unit: 'H', fiscal: {} }));
    expect(codes(issues, 'error')).toEqual([]);
    expect(codes(issues, 'warning')).toEqual(['SERVICE_CODE_MISSING']);
  });

  it('formato inválido de NCM, CEST, NBS, cClassTrib, LC 116 e origem é erro com o campo', () => {
    const cases: Array<[CatalogItemInput['fiscal'], string]> = [
      [{ ncm: '1006.30' }, 'fiscal.ncm'],
      [{ ncm: '10063021', cest: '12345' }, 'fiscal.cest'],
      [{ ncm: '10063021', nbs: '1.0101' }, 'fiscal.nbs'],
      [{ ncm: '10063021', cClassTrib: '12' }, 'fiscal.cClassTrib'],
      [{ ncm: '10063021', serviceCodeLc116: '1.07' }, 'fiscal.serviceCodeLc116'],
      [{ ncm: '10063021', origin: 9 }, 'fiscal.origin'],
    ];
    for (const [fiscal, field] of cases) {
      const issues = validateCatalogItem(product({ fiscal }));
      expect(issues.filter((issue) => issue.severity === 'error').map((issue) => [issue.code, issue.field]), field).toEqual([['FISCAL_FORMAT_INVALID', field]]);
    }
  });

  it('toda mensagem é pt-BR com o que fazer', () => {
    const issues = validateCatalogItem(product({ name: '', sku: '', unit: 'XX', fiscal: {} }));
    for (const issue of issues) expect(issue.message.length).toBeGreaterThan(10);
  });
});
