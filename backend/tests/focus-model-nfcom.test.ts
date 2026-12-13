import { describe, expect, it } from 'vitest';

import { openFocusEnvelope } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import { FocusPayloadError } from '../api/src/fiscal/providers/focus/focus-payload.mapper.js';
import { translateNfcom } from '../api/src/fiscal/providers/focus/models/nfcom.js';
import { OPEN_NOTAS_V2_MODELS } from '../api/src/fiscal/providers/open-notas/v2/models/index.js';

import type { FocusTranslationContext } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import { nfcomEnvelope } from './helpers/focus-ponte-envelopes.js';
import type { ProviderDocument } from '../api/src/fiscal/providers/fiscal-provider.port.js';

/*
 * F4-FOCUS-PONTE: envelope do contrato v2 da NFCom (modelo 62, tags do leiaute oficial + _cents/_ppm/_dec) traduzido para o
 * corpo de `POST /v2/nfcom` da Focus NFe, só com os campos da tabela oficial da Focus (NotaFiscalComunicacaoXML).
 * Dados SINTETICOS.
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

const CHAVE_ANTERIOR = '52261211222333000181620010000001231234567890';

async function translate(doc: Json, context = ctx()): Promise<Body> {
  return await translateNfcom(openFocusEnvelope(doc as ProviderDocument, 'nfcom'), context) as Body;
}

async function failure(run: Promise<unknown>): Promise<FocusPayloadError> {
  const error = await run.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(FocusPayloadError);
  return error as FocusPayloadError;
}

describe('F4-FOCUS-PONTE: NFCom (62) → POST /v2/nfcom', () => {
  it('o envelope SINTETICO do teste é aceito pelo contrato v2 (esquema, unidades, totais e aritmética)', () => {
    const doc = nfcomEnvelope() as ProviderDocument;
    expect(() => OPEN_NOTAS_V2_MODELS.nfcom.build(doc)).not.toThrow();
    expect(() => OPEN_NOTAS_V2_MODELS.nfcom.assertTotals(doc)).not.toThrow();
  });

  it('traduz ide, emitente, destinatário, assinante, totais e fatura nos campos da Focus', async () => {
    const body = await translate(nfcomEnvelope());
    expect(body).toMatchObject({
      serie: '1', numero: '123', data_emissao: '2026-12-10T12:00:00-03:00', numero_site: '0', municipio: '5208707',
      finalidade_nfcom: '0', tipo_faturamento: '0', versao_aplicativo: 'DZ23-SINTETICO',
      cnpj_emitente: '11222333000181', inscricao_estadual_emitente: '101234567', regime_tributario_emitente: '3',
      nome_emitente: 'Telecom SINTETICA', nome_fantasia_emitente: 'TELE SINTETICA', logradouro_emitente: 'Av. SINTETICA', numero_emitente: '1',
      bairro_emitente: 'Setor SINTETICO', codigo_municipio_emitente: '5208707', municipio_emitente: 'Goiânia', cep_emitente: '74000000',
      uf_emitente: 'GO', telefone_emitente: '6233330000',
      nome_destinatario: 'Cliente SINTETICO', cpf_destinatario: '52998224725', indicador_ie_destinatario: '9',
      logradouro_destinatario: 'Rua SINTETICA', codigo_municipio_destinatario: '5201405', municipio_destinatario: 'Aparecida de Goiania',
      cep_destinatario: '74900000', uf_destinatario: 'GO', email_destinatario: 'cliente@sintetico.invalid',
      codigo_assinante: 'ASS-001', tipo_assinante: '3', tipo_servico: '4', numero_contato_assinante: 'CT-77', data_inicio_contrato: '2026-01-01',
      terminal_principal: '62999990000', uf_terminal_principal: '52',
      valor_produtos: '150.50', icms_base_calculo: '100.00', icms_valor_total: '18.00', icms_valor_total_desonerado: '0.00', icms_fcp_valor_total: '0.00',
      cofins_valor: '3.00', pis_valor: '0.65', funttel_valor: '0.50', fust_valor: '1.00', pis_valor_retido: '0.00', irrf_valor_retido: '0.00',
      valor_desconto: '0.00', valor_outras_despesas: '0.00', valor_total: '150.50',
      ibs_cbs_base_calculo: '100.00', ibs_uf_valor_total: '0.10', ibs_mun_valor_total: '0.00', ibs_valor_total: '0.10', cbs_valor_total: '0.90',
      ibs_cbs_valor_total: '150.50',
      data_faturamento: '202612', data_vencimento_fatura: '2026-12-20', data_uso_inicial: '2026-11-01', data_uso_final: '2026-11-30',
      codigo_banco: '001', codigo_agencia: '1234', logradouro_entrega_fatura: 'Rua SINTETICA', codigo_municipio_entrega_fatura: '5201405',
      municipio_entrega_fatura: 'Aparecida de Goiânia', uf_entrega_fatura: 'GO',
      autorizados_download_xml: [{ cnpj: '11444777000161' }],
      informacoes_complementares_contribuinte: 'Nota SINTETICA de teste',
      cnpj_responsavel_tecnico: '11444777000161', nome_responsavel_tecnico: 'Responsavel SINTETICO',
    });
  });

  it('traduz os itens: produto, ICMS (inclusive Simples), PIS, COFINS, FUST, FUNTTEL e IBS/CBS', async () => {
    const body = await translate(nfcomEnvelope());
    expect(body.itens).toHaveLength(2);
    expect(body.itens[0]).toEqual({
      numero_item: '1', codigo_produto: 'PLANO-100', descricao: 'Internet 100 Mega SINTETICA', classificacao: '0100401', cfop: '5307',
      unidade_medida: '4', quantidade_faturada: '1.0000', valor_item: '100.00', valor_total_item: '100.00',
      icms_situacao_tributaria: '00', icms_base_calculo: '100.00', icms_aliquota: '18.0000', icms_valor: '18.00',
      pis_situacao_tributaria: '01', pis_base_calculo: '100.00', pis_aliquota_porcentual: '0.6500', pis_valor: '0.65',
      cofins_situacao_tributaria: '01', cofins_base_calculo: '100.00', cofins_aliquota_porcentual: '3.0000', cofins_valor: '3.00',
      fust_base_calculo: '100.00', fust_aliquota_porcentual: '1.0000', fust_valor: '1.00',
      funttel_base_calculo: '100.00', funttel_aliquota_porcentual: '0.5000', funttel_valor: '0.50',
      ibs_cbs_situacao_tributaria: '000', ibs_cbs_classificacao_tributaria: '000001', ibs_cbs_base_calculo: '100.00',
      ibs_uf_aliquota: '0.1000', ibs_uf_valor: '0.10', ibs_mun_aliquota: '0.0000', ibs_mun_valor: '0.00', ibs_valor: '0.10',
      cbs_aliquota: '0.9000', cbs_valor: '0.90',
    });
    expect(body.itens[1]).toMatchObject({
      numero_item: '2', quantidade_faturada: '2.0000', valor_item: '25.25', valor_total_item: '50.50',
      icms_situacao_tributaria: '90_simples_nacional', icms_indicador_simples_nacional: '1', informacoes_adicionais: 'Item SINTETICO do Simples',
    });
  });

  it('não leva ao corpo nada do cálculo do DZ23, sufixo do contrato, tag que a Focus preenche nem credencial', async () => {
    const body = await translate(nfcomEnvelope());
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/_cents|_ppm|_dec|"calculo"|7c1d2e3f|"1234567"|SINTETICOhashCSRT|"tpAmb"|"cDV"/u);
    expect(Object.keys(body).filter((key) => /token|senha|password|secret|csrt|hash/iu.test(key))).toEqual([]);
    expect(body).not.toHaveProperty('codigo_responsavel_tecnico');
  });

  it('referências: substituição, cofaturamento, compra governamental com chaves anteriores e partilha do ICMS', async () => {
    const doc = nfcomEnvelope();
    at(doc, 'documento.ide').finNFCom = '3';
    at(doc, 'documento.ide').gCompraGov = { tpEnteGov: '4', pRedutor_ppm: 100_000, tpOperGov: '1', refDFeAnt: [CHAVE_ANTERIOR] };
    at(doc, 'documento').gSub = { gNF: { CNPJ: '11222333000181', mod: '22', serie: '1', nNF: '77', CompetEmis: '202611' }, motSub: '01' };
    at(doc, 'documento.det.0.imposto').ICMSUFDest = [{ cUFDest: '35', vBCUFDest_cents: 10_000, pFCPUFDest_ppm: 20_000, pICMSUFDest_ppm: 180_000,
      vFCPUFDest_cents: 200, vICMSUFDest_cents: 600, vICMSUFEmi_cents: 0 }];
    const body = await translate(doc);
    expect(body).toMatchObject({
      finalidade_nfcom: '3', tipo_compra_governamental: '4', perc_reducao_aliquota_compra_governamental: '10.0000', tipo_operacao_governamental: '1',
      chaves_acesso_dfe_anteriores: [{ chave_dfe: CHAVE_ANTERIOR }],
      cnpj_emitente_substituicao: '11222333000181', modelo_substituicao: '22', serie_substituicao: '1', numero_substituicao: '77',
      data_emissao_substituicao: '202611', motivo_substituicao: '01',
    });
    expect(body.itens[0]).toMatchObject({
      icms_uf_dest: [{ uf_destinatario: '35', icms_base_calculo_uf_destino: '100.00', fcp_percentual_uf_destino: '2.0000',
        icms_aliquota_interna_uf_destino: '18.0000', fcp_valor_uf_destino: '2.00', icms_valor_uf_destino: '6.00', icms_valor_uf_emissao: '0.00' }],
    });
  });

  it('campo do envelope sem correspondente na Focus → FOCUS_PAYLOAD_UNMAPPED citando o caminho (nada é enviado)', async () => {
    const doc = nfcomEnvelope();
    at(doc, 'documento.det.0.prod').vItemLiq_cents = 10_000;
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.field).toBe('documento.det.0.prod.vItemLiq_cents');
    expect(error.message).toContain('documento.det.0.prod.vItemLiq_cents');
  });

  it('grupo de ICMS que a NFCom da Focus não tem campo (ICMS10) fica sem ler → FOCUS_PAYLOAD_UNMAPPED', async () => {
    const doc = nfcomEnvelope();
    at(doc, 'documento.det.1').imposto = { ICMS10: { CST: '10', vBC_cents: 0 } };
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.message).toContain('documento.det.1.imposto.ICMS10');
  });

  it('dinheiro sem centavos inteiros → FOCUS_PAYLOAD_INVALID com o campo', async () => {
    const doc = nfcomEnvelope();
    at(doc, 'documento.total').vNF_cents = 150.5;
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.total.vNF_cents');
    expect(error.message).toContain('documento.total.vNF_cents');
  });

  it('município sem nome no envelope e fora da tabela do IBGE → FOCUS_PAYLOAD_INVALID com o código', async () => {
    const doc = nfcomEnvelope();
    at(doc, 'emitente.enderEmit').cMun = '9999999';
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('municipio_emitente');
    expect(error.message).toContain('9999999');
  });

  it('D3: emitente sem enderEmit (grupo obrigatório do TEndeEmi) → FOCUS_PAYLOAD_INVALID com o campo, nada enviado', async () => {
    const doc = nfcomEnvelope();
    delete (at(doc, 'emitente') as Record<string, unknown>).enderEmit;
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('emitente.enderEmit');
    expect(error.message).toContain('emitente.enderEmit');
  });

  it('mais de um texto em infCpl (a Focus aceita um) → FOCUS_PAYLOAD_INVALID', async () => {
    const doc = nfcomEnvelope();
    at(doc, 'documento.infAdic').infCpl = ['Primeiro texto SINTETICO', 'Segundo texto SINTETICO'];
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.infAdic.infCpl');
  });
});
