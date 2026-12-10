import { describe, expect, it } from 'vitest';

import {
  FocusPayloadError,
  focusDecimalToCents,
  focusPercentToPpm,
  toFocusPayload,
  type FocusNfeDocumentInput,
  type FocusNfseDocumentInput,
} from '../api/src/fiscal/providers/focus/index.js';

/*
 * F4-D2: o mapper é o ÚNICO lugar em que centavos viram decimal e ppm vira percentual no caminho da Focus.
 * Nomes de campo conferidos na documentação pública (K1 focus-doc-api e D2 campos.focusnfe.com.br).
 * Dados SINTETICOS (empresa A do seed não aparece aqui; CNPJ fictício).
 */
const EMITENTE_SINTETICO = '11111111000191';

function nfe(overrides: Partial<FocusNfeDocumentInput> = {}): FocusNfeDocumentInput {
  return {
    kind: 'nfe',
    operationNature: 'Venda SINTETICO',
    issuedAt: '2026-12-10T10:00:00-03:00',
    documentType: 1,
    purpose: 1,
    destination: 1,
    finalConsumer: 0,
    buyerPresence: 1,
    freightMode: 9,
    emitter: { cnpj: EMITENTE_SINTETICO, stateRegistration: '111111111111', taxRegime: 3, name: 'EMPRESA SINTETICO A' },
    recipient: { document: { type: 'cnpj', value: '22222222000191' }, name: 'CLIENTE SINTETICO', stateRegistrationIndicator: 9 },
    items: [
      {
        number: 1,
        productCode: 'SKU-1',
        description: 'Produto SINTETICO 1',
        ncm: '12019000',
        cfop: '5102',
        unit: 'UN',
        quantity: '3.0000',
        unitPriceCents: 3333,
        grossCents: 9999,
        icms: { origin: '0', cst: '00', baseCents: 9999, ratePpm: 180_000, valueCents: 1800 },
        pis: { cst: '01', baseCents: 9999, ratePpm: 16_500, valueCents: 165 },
        cofins: { cst: '01', baseCents: 9999, ratePpm: 76_000, valueCents: 760 },
        ibsCbs: {
          cst: '000',
          classification: '000001',
          baseCents: 9999,
          ibsUfRatePpm: 1_000,
          ibsUfCents: 10,
          ibsMunRatePpm: 0,
          ibsMunCents: 0,
          cbsRatePpm: 9_000,
          cbsCents: 90,
        },
      },
      {
        number: 2,
        productCode: 'SKU-2',
        description: 'Produto SINTETICO 2',
        ncm: '12019000',
        cfop: '5102',
        unit: 'KG',
        quantity: '0.5000',
        unitPriceCents: 1,
        grossCents: 1,
        icms: { origin: '0', cst: '41' },
      },
    ],
    totals: { productsCents: 10_000, totalCents: 10_000, icmsBaseCents: 9999, icmsCents: 1800, pisCents: 165, cofinsCents: 760, ibsCents: 10, cbsCents: 90 },
    payments: [{ method: '01', amountCents: 10_000 }],
    ...overrides,
  };
}

describe('F4-D2: toFocusPayload (NF-e/NFC-e)', () => {
  it('converte centavos em decimal com 2 casas e ppm em percentual com 4 casas, nos nomes da documentação', () => {
    const payload = toFocusPayload(nfe());
    expect(payload).toMatchObject({
      natureza_operacao: 'Venda SINTETICO',
      data_emissao: '2026-12-10T10:00:00-03:00',
      tipo_documento: '1',
      finalidade_emissao: '1',
      cnpj_emitente: EMITENTE_SINTETICO,
      cnpj_destinatario: '22222222000191',
      valor_produtos: '100.00',
      valor_total: '100.00',
      icms_valor_total: '18.00',
      valor_pis: '1.65',
      valor_cofins: '7.60',
      ibs_valor_total: '0.10',
      cbs_valor_total: '0.90',
      formas_pagamento: [{ forma_pagamento: '01', valor_pagamento: '100.00' }],
    });
    const [item] = payload.items as Array<Record<string, unknown>>;
    expect(item).toMatchObject({
      numero_item: '1',
      codigo_ncm: '12019000',
      cfop: '5102',
      quantidade_comercial: '3.0000',
      valor_unitario_comercial: '33.33',
      valor_bruto: '99.99',
      icms_situacao_tributaria: '00',
      icms_base_calculo: '99.99',
      icms_aliquota: '18.0000',
      icms_valor: '18.00',
      pis_aliquota_porcentual: '1.6500',
      cofins_aliquota_porcentual: '7.6000',
      ibs_cbs_situacao_tributaria: '000',
      ibs_cbs_classificacao_tributaria: '000001',
      ibs_uf_aliquota: '0.1000',
      cbs_aliquota: '0.9000',
      cbs_valor: '0.90',
    });
  });

  it('ida e volta sem perda: decimal → centavos e percentual → ppm devolvem os inteiros de origem', () => {
    const doc = nfe();
    const payload = toFocusPayload(doc);
    const items = payload.items as Array<Record<string, unknown>>;
    expect(focusDecimalToCents(payload.valor_total)).toBe(doc.totals.totalCents);
    expect(items.map((item) => focusDecimalToCents(item.valor_bruto))).toEqual(doc.items.map((item) => item.grossCents));
    expect(focusPercentToPpm(items[0]!.icms_aliquota)).toBe(180_000);
    expect(focusPercentToPpm(items[0]!.pis_aliquota_porcentual)).toBe(16_500);
    for (const cents of [0, 1, 10, 99, 100, 12_345_678, 99_999_999_999_999]) {
      const value = toFocusPayload(nfe({ items: [{ ...nfe().items[1]!, grossCents: cents }], totals: { productsCents: cents, totalCents: cents } })).valor_total;
      expect(focusDecimalToCents(value)).toBe(cents);
    }
  });

  it('total dos produtos diferente da soma dos itens é recusado (o leiaute exige soma por item)', () => {
    expect(() => toFocusPayload(nfe({ totals: { productsCents: 10_001, totalCents: 10_001 } }))).toThrowError(
      expect.objectContaining({ code: 'FOCUS_PAYLOAD_INVALID', field: 'totals.productsCents' }),
    );
  });

  it.each([
    ['centavo fracionado', { unitPriceCents: 1.5 }, 'items[1].unitPriceCents'],
    ['valor negativo', { grossCents: -1 }, 'items[1].grossCents'],
    ['quantidade com 5 casas', { quantity: '1.00001' }, 'items[1].quantity'],
    ['NCM curto', { ncm: '1201' }, 'items[1].ncm'],
  ])('recusa %s', (_name, patch, field) => {
    const base = nfe();
    const items = [base.items[0]!, { ...base.items[1]!, ...patch }];
    expect(() => toFocusPayload({ ...base, items })).toThrowError(expect.objectContaining({ code: 'FOCUS_PAYLOAD_INVALID', field }));
  });

  it('alíquota em ppm fora da faixa é recusada (nunca vira percentual inventado)', () => {
    const base = nfe();
    const items = [{ ...base.items[0]!, icms: { ...base.items[0]!.icms, ratePpm: 18.5 } }, base.items[1]!];
    expect(() => toFocusPayload({ ...base, items })).toThrowError(expect.objectContaining({ field: 'items[0].icms.ratePpm' }));
  });

  it('NF-e sem destinatário é recusada; NFC-e de consumidor não identificado vai sem destinatário', () => {
    const { recipient: _omit, ...semDestinatario } = nfe();
    expect(() => toFocusPayload(semDestinatario)).toThrowError(expect.objectContaining({ field: 'recipient' }));
    const nfce = toFocusPayload({ ...semDestinatario, kind: 'nfce' });
    expect(nfce).not.toHaveProperty('cnpj_destinatario');
    expect(nfce).not.toHaveProperty('cpf_destinatario');
    expect(nfce).not.toHaveProperty('tipo_documento');
  });

  it('aceita CNPJ alfanumérico do emitente (NT Conjunta 2025.001) e recusa máscara', () => {
    expect(toFocusPayload(nfe({ emitter: { cnpj: '12ABC34501DE35' } })).cnpj_emitente).toBe('12ABC34501DE35');
    expect(() => toFocusPayload(nfe({ emitter: { cnpj: '11.111.111/0001-91' } }))).toThrowError(expect.objectContaining({ field: 'emitter.cnpj' }));
  });

  it('nenhum segredo no corpo: chave extra (token, senha, certificado, CSC) fica fora da lista fechada', () => {
    const contaminado = {
      ...nfe(),
      token: 'focus-token-SINTETICO',
      senha_certificado: 'senha-SINTETICO',
      csc: 'csc-SINTETICO',
      emitter: { ...nfe().emitter, apiKey: 'focus-token-SINTETICO' },
    } as unknown as FocusNfeDocumentInput;
    const texto = JSON.stringify(toFocusPayload(contaminado));
    for (const segredo of ['focus-token-SINTETICO', 'senha-SINTETICO', 'csc-SINTETICO']) expect(texto).not.toContain(segredo);
    expect(texto).not.toMatch(/token|senha|certificado|csc/iu);
  });
});

describe('F4-D2: toFocusPayload (NFS-e municipal e Nacional)', () => {
  const nfse: FocusNfseDocumentInput = {
    kind: 'nfse',
    issuedAt: '2026-12-10T10:00:00-03:00',
    operationNature: '1',
    simplesNacional: false,
    provider: { cnpj: EMITENTE_SINTETICO, municipalRegistration: '12345', cityCode: '3550308' },
    taker: { document: { type: 'cpf', value: '12345678909' }, name: 'TOMADOR SINTETICO' },
    service: {
      amountCents: 150_000,
      issWithheld: true,
      issCents: 3_000,
      issWithheldCents: 3_000,
      issRatePpm: 20_000,
      irCents: 2_250,
      listItem: '01.07',
      description: 'Serviço SINTETICO de suporte',
      cityCode: '3550308',
    },
  };

  it('valor do serviço e ISS em decimal, alíquota em percentual, retenção explícita', () => {
    expect(toFocusPayload(nfse)).toMatchObject({
      optante_simples_nacional: false,
      prestador: { cnpj: EMITENTE_SINTETICO, inscricao_municipal: '12345', codigo_municipio: '3550308' },
      tomador: { cpf: '12345678909', razao_social: 'TOMADOR SINTETICO' },
      servico: {
        valor_servicos: '1500.00',
        iss_retido: true,
        valor_iss: '30.00',
        valor_iss_retido: '30.00',
        aliquota: '2.0000',
        valor_ir: '22.50',
        item_lista_servico: '01.07',
        codigo_municipio: '3550308',
      },
    });
  });

  it('NFS-e Nacional pela Focus fica BLOCKED (sem a tabela de campos da DPS): recusa, não inventa', () => {
    expect(() => toFocusPayload({ kind: 'nfse_nacional' })).toThrowError(FocusPayloadError);
    expect(() => toFocusPayload({ kind: 'nfse_nacional' })).toThrowError(expect.objectContaining({ code: 'FOCUS_PAYLOAD_KIND_UNAVAILABLE' }));
  });
});
