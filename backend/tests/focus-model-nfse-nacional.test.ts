import { describe, expect, it } from 'vitest';

import { openFocusEnvelope } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import { FocusPayloadError } from '../api/src/fiscal/providers/focus/focus-payload.mapper.js';
import { translateNfseNacional } from '../api/src/fiscal/providers/focus/models/nfse-nacional.js';
import { OPEN_NOTAS_V2_MODELS } from '../api/src/fiscal/providers/open-notas/v2/models/index.js';

import type { FocusTranslationContext } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import { nfseNacionalEnvelope } from './helpers/focus-ponte-envelopes.js';
import type { ProviderDocument } from '../api/src/fiscal/providers/fiscal-provider.port.js';

/*
 * F4-FOCUS-PONTE: envelope do contrato v2 da NFS-e Nacional (DPS v1.02: `documento` = filhos de infDPS, `emitente` = o
 * prestador, grupo prest) traduzido para o corpo de `POST /v2/nfsen` da Focus NFe, só com os campos da tabela oficial da
 * Focus (EmissaoDPSXml). Dados SINTETICOS.
 */
type Json = Record<string, unknown>;

/** Grupo do envelope no caminho (para o teste mexer num campo). */
function at(root: Json, path: string): Json {
  return path.split('.').reduce<Json>((node, key) => node[key] as Json, root);
}

const ctx = (): FocusTranslationContext => ({ cityName: async () => null, rntrc: null });

async function translate(doc: Json): Promise<Record<string, unknown>> {
  return await translateNfseNacional(openFocusEnvelope(doc as ProviderDocument, 'nfse_nacional'), ctx());
}

async function failure(run: Promise<unknown>): Promise<FocusPayloadError> {
  const error = await run.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(FocusPayloadError);
  return error as FocusPayloadError;
}

describe('F4-FOCUS-PONTE: NFS-e Nacional (DPS) → POST /v2/nfsen', () => {
  it('o envelope SINTETICO do teste é aceito pelo contrato v2 (esquema, unidades e campos obrigatórios)', () => {
    const doc = nfseNacionalEnvelope() as ProviderDocument;
    expect(() => OPEN_NOTAS_V2_MODELS.nfse_nacional.build(doc)).not.toThrow();
    expect(() => OPEN_NOTAS_V2_MODELS.nfse_nacional.assertTotals(doc)).not.toThrow();
  });

  it('traduz identificação, prestador, tomador, serviço, valores, tributos e IBS/CBS nos campos da Focus', async () => {
    const body = await translate(nfseNacionalEnvelope());
    expect(body).toEqual({
      data_emissao: '2026-12-10T12:00:00-03:00', serie_dps: '1', numero_dps: '42', data_competencia: '2026-12-10', emitente_dps: '1',
      finalidade_emissao: '0', codigo_municipio_emissora: '5208707',
      cnpj_prestador: '11222333000181', inscricao_municipal_prestador: '12345', razao_social_prestador: 'Consultoria SINTETICA',
      codigo_municipio_prestador: '5208707', cep_prestador: '74000000', logradouro_prestador: 'Av. SINTETICA', numero_prestador: '1',
      bairro_prestador: 'Setor SINTETICO', telefone_prestador: '6233330000', email_prestador: 'fiscal@sintetica.invalid',
      codigo_opcao_simples_nacional: '1', regime_especial_tributacao: '0',
      cpf_tomador: '52998224725', razao_social_tomador: 'Tomador SINTETICO', codigo_municipio_tomador: '5201405', cep_tomador: '74900000',
      logradouro_tomador: 'Rua SINTETICA', numero_tomador: '100', bairro_tomador: 'Centro', email_tomador: 'tomador@sintetico.invalid',
      indicador_destinatario: '0',
      codigo_municipio_prestacao: '5208707', codigo_tributacao_nacional_iss: '010701', codigo_nbs: '115021000',
      descricao_servico: 'Consultoria SINTETICA em sistemas', pedido_compra: 'PED-01',
      itens_pedido_compra: [{ numero_item_compra: '1' }, { numero_item_compra: '2' }], informacoes_complementares: 'Servico SINTETICO de teste',
      valor_servico: '1500.00', desconto_incondicionado: '100.00',
      tributacao_iss: '1', tipo_retencao_iss: '1', percentual_aliquota_relativa_municipio: '5.0000',
      situacao_tributaria_pis_cofins: '01', base_calculo_pis_cofins: '1400.00', aliquota_pis: '0.6500', aliquota_cofins: '3.0000',
      valor_pis: '9.10', valor_cofins: '42.00', indicador_total_tributacao: '0',
      consumidor_final: '0', codigo_indicador_operacao: '100301', ibs_cbs_situacao_tributaria: '000', ibs_cbs_classificacao_tributaria: '000001',
    });
  });

  it('destinatário, intermediário, substituição, obra, benefício municipal e diferimento do IBS/CBS', async () => {
    const doc = nfseNacionalEnvelope();
    const documento = at(doc, 'documento');
    documento.finNFSe = '0';
    documento.subst = { chSubstda: '52087072211222333000181000000000004226121234567890', cMotivo: '01', xMotivo: 'Substituicao SINTETICA de teste' };
    documento.indDest = '1';
    documento.dest = { CNPJ: '11444777000161', xNome: 'Destinatario SINTETICO', end: { endExt: { cPais: 'PT', cEndPost: '1000-001', xCidade: 'Lisboa', xEstProvReg: 'Lisboa' }, xLgr: 'Rua SINTETICA', nro: '5', xBairro: 'Baixa' } };
    documento.interm = { CNPJ: '11555666000174', IM: '777', xNome: 'Intermediario SINTETICO' };
    at(doc, 'documento.serv').obra = { cObra: 'CNO-SINTETICO-1', end: { CEP: '74000000', xLgr: 'Rua da Obra', nro: 'S/N', xBairro: 'Centro' } };
    at(doc, 'documento.valores.trib.tribMun').BM = { nBM: '52087070001', pRedBCBM_ppm: 200_000 };
    at(doc, 'documento.IBSCBS.valores.trib').gIBSCBS = { gDif: { pDifUF_ppm: 100_000, pDifMun_ppm: 100_000, pDifCBS_ppm: 0 } };
    const body = await translate(doc);
    expect(body).toMatchObject({
      chave_nfse_substituida: '52087072211222333000181000000000004226121234567890', codigo_justificativa_substituicao: '01',
      motivo_substituicao: 'Substituicao SINTETICA de teste', indicador_destinatario: '1',
      cnpj_destinatario: '11444777000161', razao_social_destinatario: 'Destinatario SINTETICO', codigo_pais_ext_destinatario: 'PT',
      cep_ext_destinatario: '1000-001', nome_cidade_ext_destinatario: 'Lisboa', regiao_ext_destinatario: 'Lisboa', logradouro_destinatario: 'Rua SINTETICA',
      cnpj_intermediario: '11555666000174', inscricao_municipal_intermediario: '777', razao_social_intermediario: 'Intermediario SINTETICO',
      codigo_obra: 'CNO-SINTETICO-1', cep_obra: '74000000', logradouro_obra: 'Rua da Obra', numero_obra: 'S/N', bairro_obra: 'Centro',
      numero_beneficio_municipal: '52087070001', percentual_reducao_base_calculo: '20.0000',
      ibs_uf_percentual_diferimento: '10.0000', ibs_mun_percentual_diferimento: '10.0000', cbs_percentual_diferimento: '0.0000',
    });
  });

  it('não leva ao corpo nada do cálculo do DZ23, sufixo do contrato, ambiente nem credencial', async () => {
    const body = await translate(nfseNacionalEnvelope());
    expect(JSON.stringify(body)).not.toMatch(/_cents|_ppm|_dec|"calculo"|2b3c4d5e|DZ23-SINTETICO|"tpAmb"/u);
    expect(Object.keys(body).filter((key) => /token|senha|password|secret|certificado/iu.test(key))).toEqual([]);
  });

  it('grupo do leiaute 1.02 sem campo na Focus (vAjusteBC) → FOCUS_PAYLOAD_UNMAPPED citando o caminho', async () => {
    const doc = nfseNacionalEnvelope();
    at(doc, 'documento.valores').vAjusteBC = { vAjusteBCISSQN_cents: 5_000 };
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.field).toBe('documento.valores.vAjusteBC.vAjusteBCISSQN_cents');
  });

  it('prestador fora do emitente (documento.prest) não é lido → FOCUS_PAYLOAD_UNMAPPED', async () => {
    const doc = nfseNacionalEnvelope();
    at(doc, 'documento').prest = { CNPJ: '11222333000181' };
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.message).toContain('documento.prest.CNPJ');
  });

  it('dinheiro sem centavos inteiros → FOCUS_PAYLOAD_INVALID com o campo', async () => {
    const doc = nfseNacionalEnvelope();
    at(doc, 'documento.valores.vServPrest').vServ_cents = 1_500.5;
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.valores.vServPrest.vServ_cents');
  });

  it('sem o código de tributação nacional (cTribNac) → FOCUS_PAYLOAD_INVALID (obrigatório na Focus)', async () => {
    const doc = nfseNacionalEnvelope();
    delete at(doc, 'documento.serv.cServ').cTribNac;
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.serv.cServ.cTribNac');
  });
});
