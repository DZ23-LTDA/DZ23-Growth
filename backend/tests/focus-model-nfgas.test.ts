import { describe, expect, it } from 'vitest';

import { openFocusEnvelope } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import { FocusPayloadError } from '../api/src/fiscal/providers/focus/focus-payload.mapper.js';
import { translateNfgas } from '../api/src/fiscal/providers/focus/models/nfgas.js';
import { OPEN_NOTAS_V2_MODELS } from '../api/src/fiscal/providers/open-notas/v2/models/index.js';

import type { FocusTranslationContext } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import { nfgasEnvelope } from './helpers/focus-ponte-envelopes.js';
import type { ProviderDocument } from '../api/src/fiscal/providers/fiscal-provider.port.js';

/*
 * F4-FOCUS-PONTE: envelope do contrato v2 da NFGas (modelo 76, tags do leiaute oficial + _cents/_ppm/_dec; itens em
 * det[].prod e det[].imposto, como o contrato confere) traduzido para o corpo de `POST /v2/nfgas` da Focus NFe, só com os
 * campos da tabela oficial da Focus (NotaFiscalGasXML). Dados SINTETICOS.
 */
type Body = Record<string, unknown> & { itens: Array<Record<string, unknown>> };
type Json = Record<string, unknown>;

/** Grupo do envelope no caminho (para o teste mexer num campo). */
function at(root: Json, path: string): Json {
  return path.split('.').reduce<Json>((node, key) => node[key] as Json, root);
}

const CITIES: Readonly<Record<string, string>> = { 5208707: 'Goiânia', 5201405: 'Aparecida de Goiânia' };
const ctx = (overrides: Partial<FocusTranslationContext> = {}): FocusTranslationContext => ({
  cityName: async (ibge) => CITIES[ibge] ?? null,
  rntrc: null,
  ...overrides,
});

const CHAVE_ANTERIOR = '52261211222333000181760010000000551765432103';

async function translate(doc: Json, context = ctx()): Promise<Body> {
  return await translateNfgas(openFocusEnvelope(doc as ProviderDocument, 'nfgas'), context) as Body;
}

async function failure(run: Promise<unknown>): Promise<FocusPayloadError> {
  const error = await run.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(FocusPayloadError);
  return error as FocusPayloadError;
}

describe('F4-FOCUS-PONTE: NFGas (76) → POST /v2/nfgas', () => {
  it('o envelope SINTETICO do teste é aceito pelo contrato v2 (esquema, unidades, totais e aritmética)', () => {
    const doc = nfgasEnvelope() as ProviderDocument;
    expect(() => OPEN_NOTAS_V2_MODELS.nfgas.build(doc)).not.toThrow();
    expect(() => OPEN_NOTAS_V2_MODELS.nfgas.assertTotals(doc)).not.toThrow();
  });

  it('traduz ide, emitente, destinatário, instalação, medição, totais, pagamento, fatura e agência', async () => {
    const body = await translate(nfgasEnvelope());
    expect(body).toMatchObject({
      data_emissao: '2026-12-10T12:00:00-03:00', uf: '52', serie: '1', numero: '55', codigo_unico: '7654321', digito_verificador: '3',
      forma_emissao: '1', numero_site: '0', codigo_municipio_fato_gerador: '5208707', finalidade_emissao: '0', tipo_faturamento: '0',
      versao_aplicativo: 'DZ23-SINTETICO',
      cnpj_emitente: '11222333000181', inscricao_estadual_emitente: '101234567', nome_emitente: 'Distribuidora de Gas SINTETICA',
      codigo_municipio_emitente: '5208707', municipio_emitente: 'Goiania', uf_emitente: 'GO',
      nome_destinatario: 'Condominio SINTETICO', cnpj_destinatario: '11444777000161', inscricao_estadual_destinatario: '109876543',
      codigo_municipio_destinatario: '5201405', municipio_destinatario: 'Aparecida de Goiânia', cep_destinatario: '74900000',
      identificacao_instalacao: 'INST-0001', tipo_instalacao: '1', tipo_classe_instalacao: '1', latitude_gps_instalacao: '-16.6869',
      longitude_gps_instalacao: '-49.2648',
      equipamentos_medicao: [{ numero_medicao: '01', identificacao_equipamento: 'MED-SINTETICO-1', data_medicao_anterior: '2026-11-01',
        valor_medicao_anterior: '1200.0000', data_medicao_atual: '2026-12-01', valor_medicao_atual: '1250.5000', tipo_equipamento: '1' }],
      valor_produtos: '262.60', icms_base_calculo: '262.60', icms_valor_total: '44.64', icms_valor_total_desonerado: '0.00', fcp_valor_total: '0.00',
      icms_base_calculo_st: '0.00', icms_valor_total_st: '0.00', fcp_valor_total_st: '0.00', pis_valor_retido: '0.00',
      cofins_valor: '19.96', pis_valor: '4.33', taxa_regulatoria_valor: '1.31', valor_total: '262.60',
      ibs_cbs_base_calculo: '262.60', ibs_uf_valor_total: '0.26', ibs_valor_total: '0.26', cbs_valor_total: '2.36', valor_total_dfe: '262.60',
      pagamentos_vinculados: [{ numero_pagamento: '1', identificador_transacao: 'TX-SINTETICA-01', tipo_meio_pagamento: '17',
        cnpj_recebedor: '11222333000181', cnpj_base_psp: '00000000' }],
      competencia_faturamento: '202612', data_vencimento_fatura: '2026-12-20', data_proxima_leitura: '2027-01-02', codigo_debito_automatico: 'DEB-0001',
      logradouro_correspondencia: 'Rua SINTETICA', codigo_municipio_correspondencia: '5208707', municipio_correspondencia: 'Goiânia',
      nome_agencia: 'Agencia SINTETICA',
      historicos_consumo_agencia: [{ historico: 'Consumo em m3', media_mensal: '48.0000',
        consumos: [{ competencia_faturamento: '202611', unidade_medida: '1', quantidade_dias: '30', consumo: '48.0000', valor_faturado: '249.60' }] }],
      informacoes_adicionais_contribuinte: 'NFGas SINTETICA de teste',
    });
  });

  it('traduz o item: tarifa, medição, produto, ICMS, IBS/CBS, PIS, COFINS e taxa regulatória', async () => {
    const body = await translate(nfgasEnvelope());
    expect(body.itens).toEqual([{
      numero_item: '1',
      tarifas: [{ data_inicio_tarifa: '2026-01-01', numero_ato: '0042', ano_ato: '2026', tipo_faixa_consumo: '1', valor_tarifa_aplicada: '5.20' }],
      indicador_origem_quantidade: '1', numero_medicao: '01', tipo_motivo_nao_leitura: '1', motivo_nao_leitura: 'Leitura SINTETICA estimada',
      codigo_produto: 'GAS-RES', descricao: 'Gas natural canalizado SINTETICO', classificacao: '0100101', cfop: '5652', unidade_medida: '1',
      quantidade_faturada: '50.5000', valor_item: '5.20', fator_pcs: '1.0000', valor_bruto: '262.60', valor_unitario_liquido: '5.00',
      valor_liquido_produto: '252.50',
      origem_mercadoria: '0', icms_situacao_tributaria: '00', icms_base_calculo: '262.60', icms_aliquota: '17.0000', icms_valor: '44.64',
      ibs_cbs_situacao_tributaria: '000', ibs_cbs_classificacao_tributaria: '000001', ibs_cbs_base_calculo: '262.60',
      ibs_uf_aliquota: '0.1000', ibs_uf_valor: '0.26', ibs_mun_aliquota: '0.0000', ibs_mun_valor: '0.00', ibs_valor_total: '0.26',
      cbs_aliquota: '0.9000', cbs_valor: '2.36',
      pis_situacao_tributaria: '01', pis_base_calculo: '262.60', pis_aliquota_porcentual: '1.6500', pis_valor: '4.33',
      cofins_situacao_tributaria: '01', cofins_base_calculo: '262.60', cofins_aliquota_porcentual: '7.6000', cofins_valor: '19.96',
      taxa_regulatoria_base_calculo: '262.60', taxa_regulatoria_aliquota_porcentual: '0.5000', taxa_regulatoria_valor: '1.31',
      informacoes_adicionais_produto: 'Consumo SINTETICO',
    }]);
  });

  it('não leva ao corpo nada do cálculo do DZ23, sufixo do contrato, ambiente/modelo nem credencial', async () => {
    const body = await translate(nfgasEnvelope());
    expect(JSON.stringify(body)).not.toMatch(/_cents|_ppm|_dec|"calculo"|9e8d7c6b|"ambiente"|"modelo"/u);
    expect(Object.keys(body).filter((key) => /token|senha|password|secret|csrt|hash/iu.test(key))).toEqual([]);
  });

  it('substituição de NF em papel, compra governamental e volume contratado', async () => {
    const doc = nfgasEnvelope();
    at(doc, 'documento.ide').gCompraGov = { tpEnteGov: '2', pRedutor_ppm: 50_000, tpOperGov: '1', refDFeAnt: [CHAVE_ANTERIOR] };
    at(doc, 'documento').gSub = { gNF: { CNPJ: '11222333000181', serie: '1', nNF: '9', CompetEmis: '202610', CompetApur: '202610' }, motSub: '02' };
    at(doc, 'documento').gVolContrat = [{ nContrat: '01', tpVolContrat: '1', qUnidContrat_dec: '1000.000000' }];
    const body = await translate(doc);
    expect(body).toMatchObject({
      tipo_compra_governamental: '2', perc_reducao_aliquota_compra_governamental: '5.0000', tipo_operacao_governamental: '1',
      referencia_dfe_anterior: CHAVE_ANTERIOR,
      cnpj_emitente_substituicao: '11222333000181', serie_substituicao: '1', numero_substituicao: '9', competencia_emissao_substituicao: '202610',
      competencia_apuracao_substituicao: '202610', motivo_substituicao: '02',
      volumes_contratados: [{ numero_contratado: '01', tipo_volume_contratado: '1', quantidade_unidade_contratada: '1000.000000' }],
    });
  });

  it('unidade da medição (gMedida.uMed): a Focus usa o mesmo campo do uMed do produto → fica sem ler → FOCUS_PAYLOAD_UNMAPPED', async () => {
    const doc = nfgasEnvelope();
    at(doc, 'documento.det.0.prod').gMedicao = { nMed: '01', gMedida: { uMed: '1', vMed_dec: '50.5000' } };
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.field).toBe('documento.det.0.prod.gMedicao.gMedida.uMed');
  });

  it('ICMS70 com tag que a Focus não documenta (modBC) → FOCUS_PAYLOAD_UNMAPPED citando o caminho', async () => {
    const doc = nfgasEnvelope();
    const imposto = at(doc, 'documento.det.0.imposto');
    delete imposto.ICMS00;
    imposto.ICMS70 = { CST: '70', modBC: '3', pRedBC_ppm: 100_000, vBC_cents: 0, pICMS_ppm: 0, vICMS_cents: 0 };
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.message).toContain('documento.det.0.imposto.ICMS70.modBC');
  });

  it('dinheiro sem centavos inteiros → FOCUS_PAYLOAD_INVALID com o campo', async () => {
    const doc = nfgasEnvelope();
    at(doc, 'documento.det.0.prod').vProd_cents = '262.60';
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.det.0.prod.vProd_cents');
  });

  it('município sem nome no envelope e fora da tabela do IBGE → FOCUS_PAYLOAD_INVALID com o código', async () => {
    const doc = nfgasEnvelope();
    at(doc, 'documento.dest.enderDest').cMun = '9999999';
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('municipio_destinatario');
    expect(error.message).toContain('9999999');
  });

  it('mais de uma chave anterior em refDFeAnt (a Focus tem um campo só) → FOCUS_PAYLOAD_INVALID', async () => {
    const doc = nfgasEnvelope();
    at(doc, 'documento.ide').gCompraGov = { tpEnteGov: '2', pRedutor_ppm: 0, tpOperGov: '1', refDFeAnt: [CHAVE_ANTERIOR, CHAVE_ANTERIOR] };
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.ide.gCompraGov.refDFeAnt');
  });
});
