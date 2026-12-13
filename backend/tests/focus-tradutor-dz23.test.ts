import { describe, expect, it } from 'vitest';

import { centsToDecimalString, taxOf } from '../shared/src/fiscal-math.js';
import { translateDz23ToFocus } from '../api/src/fiscal/providers/focus/translate/index.js';
import { FiscalTranslationError } from '../api/src/fiscal/providers/translation/dz23-document.js';
import {
  CNPJ_CLIENTE_SINTETICO,
  CNPJ_EMITENTE_SINTETICO,
  CPF_CLIENTE_SINTETICO,
  dz23Documento,
  dz23Referenciado,
} from './fixtures/dz23-documento-fiscal.js';

import type { FocusTranslationContext } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import type { DocumentKind } from '../api/src/fiscal/providers/index.js';

/*
 * Tradutor `dz23-documento-fiscal/1` → corpo JSON da API v2 da Focus NFe (ponte, DEC-69) para NF-e, NFC-e, NFS-e
 * municipal e NFS-e Nacional. Campos só da documentação oficial da Focus (`evidencias/F04/K1/fontes/focus-doc-api` e a
 * tabela campo ↔ tag `evidencias/F04/D2/fontes/focus-campos-nfe`). Centavos viram decimal só aqui, na borda. Dados
 * SINTETICOS.
 */
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre do corpo traduzido no teste
const ctx: FocusTranslationContext = { cityName: async (city) => ({ '3550308': 'Sao Paulo', '5208707': 'Goiania' })[city] ?? null, rntrc: null };

async function failure(run: () => Promise<unknown>): Promise<FiscalTranslationError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof FiscalTranslationError) return error;
    throw error;
  }
  throw new Error('esperava FiscalTranslationError');
}

const translate = async (doc: Record<string, unknown>, model: DocumentKind) => (await translateDz23ToFocus(doc, model, ctx)) as Json;

describe('dz23-documento-fiscal/1 → Focus NFe: NF-e', () => {
  it('venda simples (regime normal): cabeçalho, emitente, destinatário PJ com município, itens, ICMS, PIS/COFINS, pagamento e totais', async () => {
    const body = await translate(dz23Documento(), 'nfe');
    expect(body).toMatchObject({
      natureza_operacao: 'Venda de mercadoria SINTETICO', data_emissao: '2026-12-10T09:00:00-03:00', tipo_documento: '1', finalidade_emissao: '1',
      local_destino: '1', consumidor_final: '0', presenca_comprador: '9', indicador_intermediario: '0', modalidade_frete: '0',
      cnpj_emitente: CNPJ_EMITENTE_SINTETICO, inscricao_estadual_emitente: '110042490114', regime_tributario_emitente: '3',
      cnpj_destinatario: CNPJ_CLIENTE_SINTETICO, nome_destinatario: 'Cliente Contribuinte SINTETICO', indicador_inscricao_estadual_destinatario: '1',
      inscricao_estadual_destinatario: '110042490114', email_destinatario: 'cliente@sintetico.invalid', logradouro_destinatario: 'Rua A SINTETICO',
      numero_destinatario: '10', complemento_destinatario: 'Sala 2', bairro_destinatario: 'Centro', municipio_destinatario: 'Sao Paulo',
      codigo_municipio_destinatario: '3550308', uf_destinatario: 'SP', cep_destinatario: '01001000',
      valor_produtos: '1150.00', valor_frete: '15.00', valor_desconto: '3.00', valor_total: '1162.00',
      informacoes_adicionais_contribuinte: 'Pedido SINTETICO 42',
    });
    expect(body.items[0]).toEqual({
      numero_item: '1', codigo_produto: 'SKU-1', descricao: 'Produto SINTETICO 1', codigo_ncm: '94036000', cfop: '5102', unidade_comercial: 'UN',
      quantidade_comercial: '2.0000', valor_unitario_comercial: '500.00', unidade_tributavel: 'UN', quantidade_tributavel: '2.0000', valor_unitario_tributavel: '500.00',
      valor_bruto: '1000.00', inclui_no_total: '1', icms_origem: '0', valor_frete: '10.00', valor_desconto: '2.00',
      icms_situacao_tributaria: '00', icms_modalidade_base_calculo: '3', icms_base_calculo: '1008.00', icms_aliquota: '18.0000',
      icms_valor: centsToDecimalString(taxOf(100_800, 180_000)),
      pis_situacao_tributaria: '01', pis_base_calculo: '1008.00', pis_aliquota_porcentual: '1.6500', pis_valor: centsToDecimalString(taxOf(100_800, 16_500)),
      cofins_situacao_tributaria: '01', cofins_base_calculo: '1008.00', cofins_aliquota_porcentual: '7.6000', cofins_valor: centsToDecimalString(taxOf(100_800, 76_000)),
    });
    expect(body.formas_pagamento).toEqual([{ forma_pagamento: '17', valor_pagamento: '1162.00', indicador_pagamento: '0', tipo_integracao: '2' }]);
  });

  it('Simples Nacional: CSOSN 102 só com o código; CSOSN 101 com o crédito do Simples (pCredSN e vCredICMSSN)', async () => {
    const body = await translate(dz23Documento({ simples: true, itens: [{ quantidade: '1', unitario: 10_000, pis: false }, { quantidade: '1', unitario: 20_000, creditoSnPpm: 12_500, pis: false }] }), 'nfe');
    expect(body.regime_tributario_emitente).toBe('1');
    expect(body.items[0]).toMatchObject({ icms_situacao_tributaria: '102', pis_situacao_tributaria: '49', cofins_situacao_tributaria: '49' });
    expect(body.items[0].icms_base_calculo).toBeUndefined();
    expect(body.items[1]).toMatchObject({ icms_situacao_tributaria: '101', icms_aliquota_credito_simples: '1.2500', icms_valor_credito_simples: centsToDecimalString(taxOf(20_000, 12_500)) });
    expect(body.items[1].icms_aliquota).toBeUndefined();
  });

  it('Reforma: grupo IBS/CBS do item e totais', async () => {
    const body = await translate(dz23Documento({ itens: [{ quantidade: '1', unitario: 100_000, icmsPpm: 180_000, reforma: true }] }), 'nfe');
    const base = 100_000 - taxOf(100_000, 180_000) - taxOf(100_000, 16_500) - taxOf(100_000, 76_000);
    expect(body.items[0]).toMatchObject({
      ibs_cbs_situacao_tributaria: '000', ibs_cbs_classificacao_tributaria: '000001', ibs_cbs_base_calculo: centsToDecimalString(base),
      ibs_uf_aliquota: '0.1000', ibs_uf_valor: centsToDecimalString(taxOf(base, 1_000)), ibs_mun_aliquota: '0.0000', ibs_mun_valor: '0.00',
      cbs_aliquota: '0.9000', cbs_valor: centsToDecimalString(taxOf(base, 9_000)),
    });
    expect(body).toMatchObject({ ibs_valor_total: centsToDecimalString(taxOf(base, 1_000)), cbs_valor_total: centsToDecimalString(taxOf(base, 9_000)) });
  });

  it('devolução e complementar saem pela Focus com notas_referenciadas[].chave_nfe (tabela oficial de campos)', async () => {
    const devolucao = dz23Referenciado('devolucao') as Json;
    expect(await translate(devolucao, 'nfe')).toMatchObject({ finalidade_emissao: '4', notas_referenciadas: [{ chave_nfe: devolucao.referencias[0].chaveAcesso }] });
    expect(await translate(dz23Referenciado('complementar'), 'nfe')).toMatchObject({ finalidade_emissao: '2' });
  });

  it('dado obrigatório faltando e município fora da tabela: erro tipado, nada é montado', async () => {
    expect(await failure(() => translate(dz23Documento({ semIdentificacao: true }), 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING', field: 'identificacao' });
    const strangeCity = dz23Documento() as Json;
    strangeCity.identificacao.destinatario.endereco.municipioIbge = '9900001';
    expect(await failure(() => translate(strangeCity, 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING', field: 'identificacao.destinatario.endereco.municipioIbge' });
    const totals = dz23Documento() as Json;
    totals.totais.documentoCents -= 1;
    expect(await failure(() => translate(totals, 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_TOTALS_MISMATCH' });
  });
});

describe('dz23-documento-fiscal/1 → Focus NFe: NFC-e', () => {
  it('consumidor não identificado: sem destinatário, presencial, consumidor final, pagamento com cartão não integrado', async () => {
    const body = await translate(dz23Documento({ modelo: 'nfce', destinatario: 'nao_identificado', pagamentos: [{ forma: 'cartao_credito', valorCents: 116_200 }] }), 'nfce');
    expect(body).toMatchObject({ presenca_comprador: '1', local_destino: '1', modalidade_frete: '0', valor_total: '1162.00' });
    expect(body.cnpj_destinatario).toBeUndefined();
    expect(body.cpf_destinatario).toBeUndefined();
    expect(body.formas_pagamento).toEqual([{ forma_pagamento: '03', valor_pagamento: '1162.00', indicador_pagamento: '0', tipo_integracao: '2' }]);
  });

  it('consumidor identificado pelo CPF', async () => {
    const body = await translate(dz23Documento({ modelo: 'nfce', destinatario: 'pf' }), 'nfce');
    expect(body).toMatchObject({ cpf_destinatario: CPF_CLIENTE_SINTETICO, nome_destinatario: 'Cliente Pessoa SINTETICO' });
  });
});

describe('dz23-documento-fiscal/1 → Focus NFe: NFS-e municipal e NFS-e Nacional', () => {
  it('NFS-e municipal: prestador, tomador, serviço da LC 116, ISS e natureza da operação', async () => {
    const body = await translate(dz23Documento({ modelo: 'nfse' }), 'nfse');
    expect(body).toEqual({
      data_emissao: '2026-12-10T09:00:00-03:00', natureza_operacao: '1', optante_simples_nacional: false,
      prestador: { cnpj: CNPJ_EMITENTE_SINTETICO, inscricao_municipal: '12345', codigo_municipio: '3550308' },
      tomador: {
        razao_social: 'Cliente Contribuinte SINTETICO', cnpj: CNPJ_CLIENTE_SINTETICO, email: 'cliente@sintetico.invalid',
        endereco: { logradouro: 'Rua A SINTETICO', numero: '10', complemento: 'Sala 2', bairro: 'Centro', codigo_municipio: '3550308', uf: 'SP', cep: '01001000' },
      },
      servico: {
        valor_servicos: '1500.00', iss_retido: false, item_lista_servico: '0107', discriminacao: 'Servico SINTETICO 1', codigo_municipio: '3550308',
        valor_iss: '30.00', base_calculo: '1500.00', aliquota: '2.0000', codigo_tributario_municipio: '0107',
      },
    });
  });

  it('retenções federais do tomador vão nos campos de valores da NFS-e (PIS, COFINS, CSLL, IR, INSS retidos)', async () => {
    const doc = dz23Documento({ modelo: 'nfse' }) as Json;
    const line = (tipo: string, valorCents: number) => ({ tipo, cst: null, baseCents: 150_000, aliquotaPpm: 1, valorCents, informativo: false, retido: true, regra: `${tipo}@v1` });
    doc.itens[0].impostos.push(line('pis_retido', 975), line('cofins_retido', 4_500), line('csll', 1_500), line('irrf', 2_250));
    const body = await translate(doc, 'nfse');
    expect(body.servico).toMatchObject({ valor_pis: '9.75', valor_cofins: '45.00', valor_csll: '15.00', valor_ir: '22.50' });
    expect(body.servico.valor_inss).toBeUndefined();
  });

  it('ISS retido: iss_retido verdadeiro e o valor retido', async () => {
    const doc = dz23Documento({ modelo: 'nfse', itens: [{ quantidade: '1', unitario: 150_000, servico: { lc116: '0107', nbs: '115021000', issPpm: 50_000, retido: true } }] });
    const body = await translate(doc, 'nfse');
    expect(body.servico).toMatchObject({ iss_retido: true, valor_iss_retido: '75.00' });
  });

  it('NFS-e Nacional pela Focus: recusa clara (a Focus exige série e número da DPS, e no DZ23 a numeração é do emissor)', async () => {
    expect(await failure(() => translate(dz23Documento({ modelo: 'nfse_nacional' }), 'nfse_nacional')))
      .toMatchObject({ reason: 'FISCAL_TRANSLATION_UNSUPPORTED', field: 'numero_dps', code: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' });
  });

  it('NFS-e sem tomador identificado: recusa', async () => {
    expect(await failure(() => translate(dz23Documento({ modelo: 'nfse', destinatario: 'nao_identificado' }), 'nfse')))
      .toMatchObject({ field: 'identificacao.destinatario' });
  });
});

describe('dinheiro na Focus: decimal só na borda, totais fecham com os itens', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])('caso %i', async (seed) => {
    let state = seed;
    const next = (max: number) => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state % max;
    };
    const itens = Array.from({ length: 1 + next(5) }, () => ({
      quantidade: `${1 + next(9)}.${String(next(10_000)).padStart(4, '0')}`, unitario: 1 + next(300_000), frete: next(3_000), descontoRateado: next(200),
      icmsPpm: 180_000,
    }));
    const doc = dz23Documento({ itens }) as Json;
    const body = await translate(doc, 'nfe');
    const cents = (text: string) => Math.round(Number(text) * 100);
    expect(cents(body.valor_total)).toBe(doc.totais.documentoCents);
    expect((body.items as Json[]).reduce((sum, item) => sum + cents(item.valor_bruto), 0)).toBe(cents(body.valor_produtos));
    expect((body.formas_pagamento as Json[]).reduce((sum, item) => sum + cents(item.valor_pagamento), 0)).toBe(doc.totais.documentoCents);
  });
});
