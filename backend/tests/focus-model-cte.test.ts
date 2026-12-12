import { describe, expect, it } from 'vitest';

import { openFocusEnvelope } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import { FocusPayloadError } from '../api/src/fiscal/providers/focus/focus-payload.mapper.js';
import { translateCte, translateCteOs, translateCteSimplificado } from '../api/src/fiscal/providers/focus/models/cte.js';
import { TransportServiceService, buildCteDocument, createCteOriginReader } from '../api/src/fiscal/transport/index.js';
import {
  COMPANY_A,
  CNPJ_EMITENTE,
  EST_A,
  NFE_1,
  NFE_2,
  NFE_3,
  TENANT,
  TOMADOR_OUTRO,
  actor,
  cargaInput,
  osInput,
  simplificadoInput,
  syntheticTransportTax,
  transportBackend,
  transportSeed,
} from './helpers/transport-fixtures.js';

import type { FocusEnvelopeTranslator, FocusTranslationContext } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import type { FiscalOriginSnapshot } from '../api/src/fiscal/issuance/index.js';
import type { ProviderDocument } from '../api/src/fiscal/providers/fiscal-provider.port.js';
import type { CteOriginPayload, CteTaxCalculation, TransportDocumentType, TransportServiceInput } from '../api/src/fiscal/transport/index.js';

/*
 * F4-FOCUS-PONTE: o envelope do contrato v2 que o builder REAL do CT-e monta (F4-M1) traduzido para o corpo da API v2 da
 * Focus NFe (`/v2/cte`, `/v2/cte_os`, `/v2/cte_simp`), só com os campos que a Focus documenta. Dados SINTETICOS.
 */
type Body = Record<string, unknown> & {
  componentes_valor: Array<Record<string, string>>;
  quantidades: Array<Record<string, string>>;
  nfes: Array<Record<string, string>>;
  detalhes: Array<Record<string, unknown> & { nfes: Array<Record<string, string>> }>;
  modal_rodoviario: Record<string, string>;
};
type Mutable = { documento: Record<string, Record<string, unknown>> };

const scope = { tenantId: TENANT, companyId: COMPANY_A };
const knownAt = new Date('2026-12-10T15:00:00.000Z');
const CITIES: Readonly<Record<string, string>> = { 5208707: 'Goiânia', 5201405: 'Aparecida de Goiânia', 5300108: 'Brasília' };
let seq = 0;

const ctx = (overrides: Partial<FocusTranslationContext> = {}): FocusTranslationContext => ({
  cityName: async (ibge) => CITIES[ibge] ?? null,
  rntrc: '12345678',
  ...overrides,
});

async function envelopeOf(input: TransportServiceInput, type: TransportDocumentType,
  adjust: (calc: CteTaxCalculation) => CteTaxCalculation = (calc) => calc): Promise<ProviderDocument> {
  const backend = transportBackend(transportSeed());
  const svc = new TransportServiceService({ backend, clock: { now: () => knownAt } });
  const { service } = await svc.create(actor(), { ...input, idempotencyKey: `chave-focus-cte-${++seq}-SINTETICO` });
  const origin: FiscalOriginSnapshot = await createCteOriginReader(backend.repository)
    .read(undefined, scope, { kind: 'prestacao_transporte', id: service.id }, { actorId: 'financeiro-1' });
  const result = await syntheticTransportTax().calculate(undefined, {
    scope, actorId: 'financeiro-1', origin, payload: origin.payload as unknown as CteOriginPayload, type, establishmentId: EST_A, knownAt,
  });
  const calc = adjust({ ...result, calculationId: '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b', dhEmi: '2026-12-10T12:00:00-03:00' });
  return structuredClone(buildCteDocument(origin, calc));
}

async function translate(translator: FocusEnvelopeTranslator, doc: ProviderDocument, model: 'cte' | 'cteos' | 'cte_simplificado',
  context = ctx()): Promise<Body> {
  return await translator(openFocusEnvelope(doc, model), context) as Body;
}

async function failure(run: Promise<unknown>): Promise<FocusPayloadError> {
  const error = await run.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(FocusPayloadError);
  return error as FocusPayloadError;
}

/** CT-e de carga com os valores do exemplo da Focus (R$ 2.935,80, ICMS 12 %). */
const cargaFocus = (overrides: Partial<TransportServiceInput> = {}) => cargaInput({
  serviceValueCents: 293_580, receivableCents: 293_580,
  components: [{ name: 'FRETE PESO', valueCents: 273_580 }, { name: 'PEDAGIO', valueCents: 20_000 }],
  ...overrides,
});

/** Simplificado sem IBS/CBS por entrega (a Focus não tem campo de IBS/CBS em `detalhes`). */
const withoutDeliveryIbsCbs = (calc: CteTaxCalculation): CteTaxCalculation => ({ ...calc, deliveriesIbsCbs: undefined });

describe('F4-FOCUS-PONTE: CT-e (57) → POST /v2/cte', () => {
  it('traduz ide, emitente, atores, valores, ICMS, IBS/CBS, carga, NF-e e modal rodoviário', async () => {
    const body = await translate(translateCte, await envelopeOf(cargaFocus(), 'cte'), 'cte');
    expect(body).toMatchObject({
      cfop: '5353', natureza_operacao: 'PRESTACAO DE SERVICO DE TRANSPORTE', data_emissao: '2026-12-10T12:00:00-03:00',
      forma_emissao: '1', tipo_documento: '0', modal: '01', tipo_servico: '0',
      codigo_municipio_envio: '5208707', municipio_envio: 'Goiânia', uf_envio: 'GO',
      codigo_municipio_inicio: '5208707', municipio_inicio: 'Goiânia', uf_inicio: 'GO',
      codigo_municipio_fim: '5201405', municipio_fim: 'Aparecida de Goiânia', uf_fim: 'GO',
      retirar_mercadoria: '1', indicador_inscricao_estadual_tomador: '1', tomador: '0',
      cnpj_emitente: CNPJ_EMITENTE, inscricao_estadual_emitente: '101234567', nome_emitente: 'Transportadora SINTETICA', regime_tributario_emitente: '3',
      logradouro_emitente: 'Av. SINTETICA', numero_emitente: '1', bairro_emitente: 'Setor SINTETICO', codigo_municipio_emitente: '5208707',
      municipio_emitente: 'Goiânia', cep_emitente: '74000000', uf_emitente: 'GO',
      cnpj_remetente: '11444777000161', inscricao_estadual_remetente: '109876543', nome_remetente: 'Remetente SINTETICO', telefone_remetente: '6233330000',
      logradouro_remetente: 'Rua SINTETICA', numero_remetente: '100', bairro_remetente: 'Centro', codigo_municipio_remetente: '5208707',
      municipio_remetente: 'Goiânia', cep_remetente: '74000000', uf_remetente: 'GO',
      cnpj_destinatario: '11222333000181', nome_destinatario: 'Destinatario 2 SINTETICO', municipio_destinatario: 'Aparecida de Goiânia',
      valor_total: '2935.80', valor_receber: '2935.80',
      icms_situacao_tributaria: '00', icms_base_calculo: '2935.80', icms_aliquota: '12.0000', icms_valor: '352.30',
      ibs_cbs_situacao_tributaria: '000', ibs_cbs_classificacao_tributaria: '000001', ibs_cbs_base_calculo: '2935.80',
      ibs_uf_aliquota: '0.1000', ibs_uf_valor: '2.94', ibs_mun_aliquota: '0.0000', ibs_mun_valor: '0.00', ibs_valor_total: '2.94',
      cbs_aliquota: '0.9000', cbs_valor: '26.42',
      valor_total_carga: '5000.00', produto_predominante: 'Produtos SINTETICOS',
      modal_rodoviario: { rntrc: '12345678' },
    });
    expect(body.componentes_valor).toEqual([{ nome: 'FRETE PESO', valor: '2735.80' }, { nome: 'PEDAGIO', valor: '200.00' }]);
    expect(body.quantidades).toEqual([{ codigo_unidade_medida: '01', tipo_medida: 'PESO BRUTO', quantidade: '1250.5000' }]);
    expect(body.nfes).toEqual([{ chave_nfe: NFE_1 }, { chave_nfe: NFE_2 }]);
    // Só o que a Focus documenta: nada do cálculo do DZ23, nada de tag do leiaute, nada de credencial.
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/_cents|_ppm|_dec|"calculo"|3f2a9c1e|versaoModal|verProc|DZ23-F4-M1/u);
    expect(Object.keys(body).filter((key) => /token|senha|password|secret|certificado/iu.test(key))).toEqual([]);
    expect(body).not.toHaveProperty('cpf_remetente');
  });

  it('tomador 0..3 vai em `tomador`; tomador 4 leva os campos *_tomador', async () => {
    for (const [taker, code] of [['remetente', '0'], ['destinatario', '3']] as const) {
      const body = await translate(translateCte, await envelopeOf(cargaFocus({ taker }), 'cte'), 'cte');
      expect(body.tomador).toBe(code);
      expect(body).not.toHaveProperty('nome_tomador');
    }
    const outro = cargaFocus({ taker: 'outro', parties: [...cargaFocus().parties, { partyId: TOMADOR_OUTRO, role: 'tomador_outro' }] });
    const body = await translate(translateCte, await envelopeOf(outro, 'cte'), 'cte');
    expect(body).toMatchObject({
      tomador: '4', cnpj_tomador: '11444777000161', inscricao_estadual_tomador: '109876543', nome_tomador: 'Tomador SINTETICO',
      telefone_tomador: '6233330000', logradouro_tomador: 'Rua SINTETICA', numero_tomador: '100', bairro_tomador: 'Centro',
      codigo_municipio_tomador: '5208707', municipio_tomador: 'Goiânia', cep_tomador: '74000000', uf_tomador: 'GO',
    });
    // Expedidor (1) e recebedor (2) também vão pelo código e pelos grupos *_expedidor / *_recebedor.
    const viaExped = cargaFocus({ taker: 'expedidor', parties: [...cargaFocus().parties, { partyId: TOMADOR_OUTRO, role: 'expedidor' }] });
    const exped = await translate(translateCte, await envelopeOf(viaExped, 'cte'), 'cte');
    expect(exped).toMatchObject({ tomador: '1', nome_expedidor: 'Tomador SINTETICO', municipio_expedidor: 'Goiânia' });
    const viaReceb = cargaFocus({ taker: 'recebedor', parties: [...cargaFocus().parties, { partyId: TOMADOR_OUTRO, role: 'recebedor' }] });
    const receb = await translate(translateCte, await envelopeOf(viaReceb, 'cte'), 'cte');
    expect(receb).toMatchObject({ tomador: '2', nome_recebedor: 'Tomador SINTETICO', codigo_municipio_recebedor: '5208707' });
  });

  it('ICMS de outros grupos (ICMS20, ICMS60, ICMSSN) e partilha ICMSUFFim', async () => {
    const icms20 = await envelopeOf(cargaFocus(), 'cte', (calc) => ({ ...calc,
      icms: { ICMS20: { CST: '20', pRedBC_ppm: 200_000, vBC_cents: 234_864, pICMS_ppm: 120_000, vICMS_cents: 28_184 } } }));
    expect(await translate(translateCte, icms20, 'cte')).toMatchObject({
      icms_situacao_tributaria: '20', icms_reducao_base_calculo: '20.0000', icms_base_calculo: '2348.64', icms_aliquota: '12.0000', icms_valor: '281.84' });
    const icms60 = await envelopeOf(cargaFocus(), 'cte', (calc) => ({ ...calc,
      icms: { ICMS60: { CST: '60', vBCSTRet_cents: 293_580, vICMSSTRet_cents: 35_230, pICMSSTRet_ppm: 120_000 } } }));
    expect(await translate(translateCte, icms60, 'cte')).toMatchObject({
      icms_situacao_tributaria: '60', icms_base_calculo_retido_st: '2935.80', icms_valor_retido_st: '352.30', icms_aliquota_retido_st: '12.0000' });
    const sn = await envelopeOf(cargaFocus(), 'cte', (calc) => ({ ...calc, emitterCrt: '1', icms: { ICMSSN: { CST: '90', indSN: '1' } },
      icmsUfFim: { vBCUFFim_cents: 293_580, pFCPUFFim_ppm: 0, pICMSUFFim_ppm: 170_000, pICMSInter_ppm: 120_000, vFCPUFFim_cents: 0,
        vICMSUFFim_cents: 14_679, vICMSUFIni_cents: 0 }, totTribCents: 50_000 }));
    expect(await translate(translateCte, sn, 'cte')).toMatchObject({
      regime_tributario_emitente: '1', icms_situacao_tributaria: '90_simples_nacional', icms_indicador_simples_nacional: '1',
      icms_base_calculo_uf_fim: '2935.80', icms_percentual_fcp_uf_fim: '0.0000', icms_aliquota_interna_uf_fim: '17.0000',
      icms_aliquota_interestadual_uf_fim: '12.0000', icms_valor_total_fcp_uf_fim: '0.00', icms_valor_partilha_uf_fim: '146.79',
      icms_valor_partilha_uf_inicio: '0.00', valor_total_tributos: '500.00' });
  });

  it('IBS/CBS com redução de alíquota (gRed) e diferimento (gDif) vão nos campos planos da Focus', async () => {
    const doc = await envelopeOf(cargaFocus(), 'cte', (calc) => ({ ...calc, totDFeCents: 296_516, ibsCbs: { CST: '200', cClassTrib: '200001',
      gIBSCBS: { vBC_cents: 293_580,
        gIBSUF: { pIBSUF_ppm: 1_000, gDif: { pDif_ppm: 100_000, vDif_cents: 29 }, gRed: { pRedAliq_ppm: 600_000, pAliqEfet_ppm: 400 }, vIBSUF_cents: 117 },
        gIBSMun: { pIBSMun_ppm: 0, vIBSMun_cents: 0 }, vIBS_cents: 117,
        gCBS: { pCBS_ppm: 9_000, gRed: { pRedAliq_ppm: 600_000, pAliqEfet_ppm: 3_600 }, vCBS_cents: 1_057 } } } }));
    expect(await translate(translateCte, doc, 'cte')).toMatchObject({
      ibs_cbs_situacao_tributaria: '200', ibs_cbs_classificacao_tributaria: '200001', ibs_uf_percentual_diferimento: '10.0000',
      ibs_uf_valor_diferido: '0.29', ibs_uf_percentual_reducao_aliquota: '60.0000', ibs_uf_aliquota_efetiva: '0.0400', ibs_uf_valor: '1.17',
      cbs_percentual_reducao_aliquota: '60.0000', cbs_aliquota_efetiva: '0.3600', cbs_valor: '10.57', valor_total_dfe: '2965.16' });
  });

  it('sem RNTRC na conexão da Focus: recusa e nada é enviado', async () => {
    const error = await failure(translate(translateCte, await envelopeOf(cargaFocus(), 'cte'), 'cte', ctx({ rntrc: null })));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('modal_rodoviario.rntrc');
    expect(error.message).toBe('O RNTRC do transportador não está cadastrado no estabelecimento (Configurações fiscais > Transportador) nem na conexão da Focus NFe desta empresa. Nada foi enviado.');
  });

  it('município fora da tabela oficial: recusa com o código e o campo', async () => {
    const error = await failure(translate(translateCte, await envelopeOf(cargaFocus(), 'cte'), 'cte',
      ctx({ cityName: async (ibge) => (ibge === '5201405' ? null : CITIES[ibge] ?? null) })));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.message).toContain('5201405');
    expect(error.field).toMatch(/municipio_/u);
  });

  it('campo desconhecido no envelope → FOCUS_PAYLOAD_UNMAPPED citando o caminho', async () => {
    const doc = await envelopeOf(cargaFocus(), 'cte') as unknown as Mutable;
    doc.documento.ide!.xCampoInventado = 'SINTETICO';
    const error = await failure(translate(translateCte, doc as unknown as ProviderDocument, 'cte'));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.field).toBe('documento.ide.xCampoInventado');
    expect(error.message).toContain('documento.ide.xCampoInventado');
  });

  it('nome fantasia do destinatário: a Focus não tem o campo → FOCUS_PAYLOAD_UNMAPPED (nada cai calado)', async () => {
    const doc = await envelopeOf(cargaFocus(), 'cte') as unknown as Mutable;
    doc.documento.dest!.xFant = 'Fantasia SINTETICA';
    const error = await failure(translate(translateCte, doc as unknown as ProviderDocument, 'cte'));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.field).toBe('documento.dest.xFant');
  });

  it('ICMSOutraUF: sem campo documentado na Focus para vBCOutraUF/pICMSOutraUF → FOCUS_PAYLOAD_UNMAPPED', async () => {
    const doc = await envelopeOf(cargaFocus(), 'cte', (calc) => ({ ...calc,
      icms: { ICMSOutraUF: { CST: '90', vBCOutraUF_cents: 293_580, pICMSOutraUF_ppm: 120_000, vICMSOutraUF_cents: 35_230 } } }));
    const error = await failure(translate(translateCte, doc, 'cte'));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.message).toContain('documento.imp.ICMS.ICMSOutraUF');
  });

  it('grupo rodo com conteúdo não é descartado calado → FOCUS_PAYLOAD_UNMAPPED', async () => {
    const doc = await envelopeOf(cargaFocus(), 'cte') as unknown as Mutable;
    doc.documento.infCTeNorm!.infModal = { versaoModal: '4.00', rodo: { RNTRC: '87654321' } };
    const error = await failure(translate(translateCte, doc as unknown as ProviderDocument, 'cte'));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.field).toBe('documento.infCTeNorm.infModal.rodo.RNTRC');
  });

  it('D3 (varredura): emitente sem enderEmit → FOCUS_PAYLOAD_INVALID com o campo, nada enviado', async () => {
    const doc = await envelopeOf(cargaFocus(), 'cte') as unknown as { emitente: Record<string, unknown> };
    delete doc.emitente.enderEmit;
    const error = await failure(translate(translateCte, doc as unknown as ProviderDocument, 'cte'));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('emitente.enderEmit');
  });

  it.each([['rem', 'enderReme'], ['dest', 'enderDest']] as const)('ator %s sem %s (TEndereco obrigatório no XSD 4.00) → FOCUS_PAYLOAD_INVALID com o campo', async (actorTag, addressTag) => {
    const doc = await envelopeOf(cargaFocus(), 'cte') as unknown as Mutable;
    expect(doc.documento[actorTag]).toBeDefined();
    delete doc.documento[actorTag]![addressTag];
    const error = await failure(translate(translateCte, doc as unknown as ProviderDocument, 'cte'));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe(`documento.${actorTag}.${addressTag}`);
  });

  it('dinheiro fora de centavos inteiros → FOCUS_PAYLOAD_INVALID', async () => {
    const doc = await envelopeOf(cargaFocus(), 'cte') as unknown as Mutable;
    doc.documento.vPrest!.vTPrest_cents = 2935.8;
    const error = await failure(translate(translateCte, doc as unknown as ProviderDocument, 'cte'));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.vPrest.vTPrest_cents');
  });
});

describe('F4-FOCUS-PONTE: CT-e OS (67) → POST /v2/cte_os', () => {
  it('traduz o tomador nos campos *_tomador, a descrição do serviço e os valores', async () => {
    const body = await translate(translateCteOs, await envelopeOf(osInput({ components: [{ name: 'FRETAMENTO', valueCents: 250_000 }] }), 'cteos'), 'cteos');
    expect(body).toMatchObject({
      cfop: '6353', tipo_documento: '0', modal: '01', tipo_servico: '6', indicador_inscricao_estadual_tomador: '1',
      codigo_municipio_envio: '5208707', municipio_envio: 'Goiânia', uf_envio: 'GO',
      codigo_municipio_inicio: '5208707', municipio_inicio: 'Goiânia', uf_inicio: 'GO',
      codigo_municipio_fim: '5300108', municipio_fim: 'Brasília', uf_fim: 'DF',
      cnpj_tomador: '11444777000161', nome_tomador: 'Tomador SINTETICO', municipio_tomador: 'Goiânia', uf_tomador: 'GO',
      cnpj_emitente: CNPJ_EMITENTE, municipio_emitente: 'Goiânia',
      descricao_servico: 'Fretamento SINTETICO', valor_total: '2500.00', valor_receber: '2500.00',
      icms_situacao_tributaria: '00', icms_base_calculo: '2500.00', icms_aliquota: '12.0000', icms_valor: '300.00',
      ibs_cbs_base_calculo: '2500.00', cbs_valor: '22.50',
    });
    expect(body.componentes_valor).toEqual([{ nome: 'FRETAMENTO', valor: '2500.00' }]);
    // Modal rodoviário OS: TAF/registro estadual não vêm no envelope; a Focus não marca como obrigatório.
    expect(body).not.toHaveProperty('modal_rodoviario');
    expect(body).not.toHaveProperty('tomador');
    expect(body).not.toHaveProperty('quantidades');
    expect(JSON.stringify(body)).not.toMatch(/_cents|_ppm|rodoOS|versaoModal/u);
  });

  it('tomador sem enderToma (obrigatório no XSD 4.00) → FOCUS_PAYLOAD_INVALID com o campo', async () => {
    const doc = await envelopeOf(osInput(), 'cteos') as unknown as Mutable;
    delete doc.documento.toma!.enderToma;
    const error = await failure(translate(translateCteOs, doc as unknown as ProviderDocument, 'cteos'));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.toma.enderToma');
  });

  it('CT-e OS não depende do RNTRC (só o CT-e e o simplificado)', async () => {
    const body = await translate(translateCteOs, await envelopeOf(osInput(), 'cteos'), 'cteos', ctx({ rntrc: null }));
    expect(body.descricao_servico).toBe('Fretamento SINTETICO');
  });

  it('campo desconhecido no CT-e OS → FOCUS_PAYLOAD_UNMAPPED', async () => {
    const doc = await envelopeOf(osInput(), 'cteos') as unknown as Mutable;
    doc.documento.infCTeNorm!.infServico = { xDescServ: 'Fretamento SINTETICO', infQ: { qCarga_dec: '1.0000' } };
    const error = await failure(translate(translateCteOs, doc as unknown as ProviderDocument, 'cteos'));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.field).toBe('documento.infCTeNorm.infServico.infQ.qCarga_dec');
  });
});

describe('F4-FOCUS-PONTE: CT-e Simplificado (57, tpCTe 5) → POST /v2/cte_simp', () => {
  it('traduz o tomador, a carga, as entregas em `detalhes` e os totais', async () => {
    const doc = await envelopeOf(simplificadoInput({ receivableCents: 90_000 }), 'cte_simplificado', withoutDeliveryIbsCbs);
    const body = await translate(translateCteSimplificado, doc, 'cte_simplificado');
    expect(body).toMatchObject({
      cfop: '6353', tipo_documento: '5', modal: '01', tipo_servico: '0', codigo_municipio_envio: '5208707', municipio_envio: 'Goiânia',
      uf_envio: 'GO', uf_inicio: 'GO', uf_fim: 'DF', recebedor_retira: '1',
      servico_tomador: '0', indicador_inscricao_estadual_tomador: '1', cnpj_tomador: '11444777000161', nome_tomador: 'Remetente SINTETICO',
      municipio_tomador: 'Goiânia', regime_tributario_emitente: '3',
      valor_total_carga: '5000.00', produto_predominante: 'Produtos SINTETICOS',
      icms_situacao_tributaria: '00', icms_base_calculo: '900.01', icms_aliquota: '12.0000', icms_valor: '108.00',
      valor_total_prestacao: '900.01', valor_total_receber: '900.00',
      modal_rodoviario: { rntrc: '12345678' },
    });
    expect(body.quantidades).toEqual([{ codigo_unidade_medida: '01', tipo_medida: 'PESO BRUTO', quantidade: '1250.5000' }]);
    expect(body.detalhes).toEqual([
      { numero_item: 1, codigo_municipio_inicio: '5208707', municipio_inicio: 'Goiânia', codigo_municipio_fim: '5300108', municipio_fim: 'Brasília',
        valor_prestacao: '600.00', valor_receber: '599.99', nfes: [{ chave_nfe: NFE_1 }] },
      { numero_item: 2, codigo_municipio_inicio: '5208707', municipio_inicio: 'Goiânia', codigo_municipio_fim: '5201405', municipio_fim: 'Aparecida de Goiânia',
        valor_prestacao: '300.01', valor_receber: '300.01', nfes: [{ chave_nfe: NFE_2 }, { chave_nfe: NFE_3 }] },
    ]);
    expect(body).not.toHaveProperty('tomador');
    expect(body).not.toHaveProperty('ibs_cbs_situacao_tributaria');
    expect(JSON.stringify(body)).not.toMatch(/_cents|_ppm|_dec|IBSCBS|versaoModal/u);
  });

  it('sem RNTRC: recusa e nada é enviado', async () => {
    const doc = await envelopeOf(simplificadoInput(), 'cte_simplificado', withoutDeliveryIbsCbs);
    const error = await failure(translate(translateCteSimplificado, doc, 'cte_simplificado', ctx({ rntrc: null })));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('modal_rodoviario.rntrc');
  });

  it('IBS/CBS por entrega (det/IBSCBS): a Focus não tem campo em `detalhes` → FOCUS_PAYLOAD_UNMAPPED', async () => {
    const doc = await envelopeOf(simplificadoInput(), 'cte_simplificado');
    const error = await failure(translate(translateCteSimplificado, doc, 'cte_simplificado'));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.field).toBe('documento.det.0.IBSCBS.CST');
  });

  it('município da entrega fora da tabela: recusa com o código', async () => {
    const doc = await envelopeOf(simplificadoInput(), 'cte_simplificado', withoutDeliveryIbsCbs);
    const error = await failure(translate(translateCteSimplificado, doc, 'cte_simplificado',
      ctx({ cityName: async (ibge) => (ibge === '5300108' ? null : CITIES[ibge] ?? null) })));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.message).toContain('5300108');
  });
});
