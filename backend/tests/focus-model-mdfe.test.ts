import { describe, expect, it } from 'vitest';

import { openFocusEnvelope } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import { FocusPayloadError } from '../api/src/fiscal/providers/focus/focus-payload.mapper.js';
import { translateMdfe } from '../api/src/fiscal/providers/focus/models/mdfe.js';
import { assertMdfeComposable, buildMdfeDocument, createMdfeOriginReader } from '../api/src/fiscal/manifest/index.js';
import {
  APARECIDA,
  BRASILIA,
  CNPJ_EMITENTE,
  COMPANY_A,
  CPF_1,
  CPF_2,
  CPF_3,
  CTE_1,
  CTE_2,
  EST_A,
  GOIANIA,
  NFE_1,
  NFE_2,
  PROPRIETARIO_CPF,
  TENANT,
  cargaPropriaInput,
  carregamentoPosteriorInput,
  fleetCtx,
  manifestCtx,
  mdfeHarness,
  prestadorInput,
  seedFleet,
} from './helpers/manifest-fixtures.js';

import type { FocusTranslationContext } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import type { ProviderDocument } from '../api/src/fiscal/providers/fiscal-provider.port.js';
import type { ManifestInput, MdfeOriginPayload } from '../api/src/fiscal/manifest/index.js';

/*
 * F4-FOCUS-PONTE: o envelope do contrato v2 que o builder REAL do MDF-e monta (F4-M3) traduzido para o corpo de
 * `POST /v2/mdfe` da Focus NFe (modal rodoviário), só com os campos que a Focus documenta. Dados SINTETICOS.
 */
type Body = Record<string, unknown> & {
  municipios_carregamento: Array<Record<string, string>>;
  municipios_descarregamento: Array<Record<string, unknown>>;
  seguros_carga: Array<Record<string, unknown>>;
  modal_rodoviario: Record<string, unknown> & { condutores: unknown[]; contratantes?: unknown[]; veiculos_reboque?: unknown[] };
};
type Tree = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- ajuste solto do envelope nos testes

const scope = { tenantId: TENANT, companyId: COMPANY_A };
const CITIES: Readonly<Record<string, string>> = { [GOIANIA]: 'Goiânia', [APARECIDA]: 'Aparecida de Goiânia', [BRASILIA]: 'Brasília' };
let seq = 0;

const ctx = (overrides: Partial<FocusTranslationContext> = {}): FocusTranslationContext => ({
  cityName: async (ibge) => CITIES[ibge] ?? null,
  rntrc: '12345678',
  ...overrides,
});

type Ids = { tractor: string; driver: string; trailer: string; driver2: string };

async function envelopeOf(input: (ids: Ids) => ManifestInput, options: { thirdPartyTractor?: boolean } = {}): Promise<Tree> {
  const harness = mdfeHarness();
  const fleet = await seedFleet(harness.manifests);
  let tractor = fleet.tractor.id;
  if (options.thirdPartyTractor) {
    tractor = (await fleet.vehicles.create(fleetCtx(), {
      idempotencyKey: `tracao-terceiro-focus-${++seq}-SINTETICO`, establishmentId: EST_A, kind: 'tracao', plate: 'TAC5E67', tareKg: 7_000, capacityM3: 60,
      bodyType: '01', wheelType: '01', ownership: 'terceiro', ownerPartyId: PROPRIETARIO_CPF, ownerRntrc: '87654321', ownerType: 'tac_agregado', uf: 'GO',
    })).vehicle.id;
  }
  const ids = { tractor, driver: fleet.driver1.id, trailer: fleet.trailer.id, driver2: fleet.driver2.id };
  const { manifest } = await harness.service.create(manifestCtx(), { ...input(ids), idempotencyKey: `manifesto-focus-${++seq}-SINTETICO` });
  const origin = await createMdfeOriginReader(harness.manifests).read(undefined, scope, { kind: 'manifesto', id: manifest.id }, { actorId: 'x' });
  const payload = origin.payload as unknown as MdfeOriginPayload;
  assertMdfeComposable(payload);
  return structuredClone(buildMdfeDocument(payload, { calculationId: '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b', dhEmi: '2026-12-10T12:00:00-03:00' })) as Tree;
}

async function translate(doc: Tree, context = ctx()): Promise<Body> {
  return await translateMdfe(openFocusEnvelope(doc as unknown as ProviderDocument, 'mdfe'), context) as Body;
}

async function failure(run: Promise<unknown>): Promise<FocusPayloadError> {
  const error = await run.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(FocusPayloadError);
  return error as FocusPayloadError;
}

describe('F4-FOCUS-PONTE: MDF-e (58, rodoviário) → POST /v2/mdfe', () => {
  it('carga própria: ide, emitente, municípios, NF-e, produto predominante, totais e modal rodoviário', async () => {
    const body = await translate(await envelopeOf((ids) => cargaPropriaInput(ids, { route: ['MG', 'BA'] })), ctx({ rntrc: null }));
    expect(body).toMatchObject({
      data_emissao: '2026-12-10T12:00:00-03:00', emitente: '2', uf_inicio: 'GO', uf_fim: 'DF',
      cnpj_emitente: CNPJ_EMITENTE, inscricao_estadual_emitente: '101234567', nome_emitente: 'Transportadora SINTETICA M3',
      logradouro_emitente: 'Av. SINTETICA', numero_emitente: '1', bairro_emitente: 'Setor SINTETICO', codigo_municipio_emitente: GOIANIA,
      municipio_emitente: 'Goiania', cep_emitente: '74000000', uf_emitente: 'GO',
      tipo_carga: '05', descricao_produto: 'Produtos SINTETICOS',
      quantidade_total_nfe: '2', valor_total_carga: '15000.00', codigo_unidade_medida_peso_bruto: '01', peso_bruto: '12500.5000',
    });
    // O nome oficial do município vem do envelope (o DZ23 já resolveu na tabela do IBGE).
    expect(body.municipios_carregamento).toEqual([{ codigo: GOIANIA, nome: 'Goiania' }]);
    expect(body.percursos).toEqual([{ uf_percurso: 'MG' }, { uf_percurso: 'BA' }]);
    expect(body.municipios_descarregamento).toEqual([{ codigo: BRASILIA, nome: 'Brasilia', notas_fiscais: [{ chave_nfe: NFE_1 }, { chave_nfe: NFE_2 }] }]);
    expect(body.modal_rodoviario).toEqual({
      placa_veiculo: 'SIM1A23', renavam_veiculo: '12345678901', tara_veiculo: '8000', capacidade_kg_veiculo: '20000',
      condutores: [{ nome: 'Condutor Um SINTETICO', cpf: CPF_1 }], tipo_rodado_veiculo: '03', tipo_carroceria_veiculo: '02', uf_licenciamento_veiculo: 'GO',
    });
    // Carga própria não exige RNTRC do emitente nem leva o campo.
    expect(body.modal_rodoviario).not.toHaveProperty('registro_nacional_transporte');
    expect(body).not.toHaveProperty('tipo_transporte');
    expect(body).not.toHaveProperty('carregamento_posterior');
    expect(body).not.toHaveProperty('quantidade_total_cte');
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/_cents|_dec|"calculo"|3f2a9c1e|versaoModal|cUF|infModal|veicTracao/u);
    expect(text).not.toMatch(/token|senha|password|secret|certificado/iu);
  });

  it('prestador: RNTRC da conexão, tipo de transportador, CT-e, contratante, reboque, segundo condutor e seguro', async () => {
    const body = await translate(await envelopeOf((ids) => prestadorInput(ids, {
      driverIds: [ids.driver, ids.driver2],
      insurance: [
        { responsible: 'emitente', insurerName: 'Seguradora SINTETICA', insurerCnpj: '11222333000181', policy: 'AP-0001', endorsements: ['AV-0001', 'AV-0002'] },
        { responsible: 'contratante', responsibleDocument: CPF_3, insurerName: 'Seguradora B SINTETICA', insurerCnpj: '11444777000161', policy: 'AP-0002',
          endorsements: ['AV-0003'] },
      ],
    })));
    expect(body).toMatchObject({
      emitente: '1', tipo_transporte: '1', uf_inicio: 'GO', uf_fim: 'GO', quantidade_total_cte: '2', valor_total_carga: '9000.00', peso_bruto: '8000.0000',
      descricao_produto: 'Carga geral SINTETICA',
    });
    expect(body).not.toHaveProperty('quantidade_total_nfe');
    expect(body.municipios_descarregamento).toEqual([
      { codigo: APARECIDA, nome: 'Aparecida de Goiania', conhecimentos_transporte: [{ chave_cte: CTE_1 }, { chave_cte: CTE_2 }] },
    ]);
    expect(body.modal_rodoviario).toMatchObject({ registro_nacional_transporte: '12345678', placa_veiculo: 'SIM1A23' });
    expect(body.modal_rodoviario.contratantes).toEqual([{ nome: 'Contratante SINTETICO', cnpj: '11444777000161' }]);
    expect(body.modal_rodoviario.condutores).toEqual([{ nome: 'Condutor Um SINTETICO', cpf: CPF_1 }, { nome: 'Condutor Dois SINTETICO', cpf: CPF_2 }]);
    expect(body.modal_rodoviario.veiculos_reboque).toEqual([
      { placa: 'REB2B34', tara: '6000', capacidade_kg: '30000', tipo_carroceria: '02', uf_licenciamento: 'GO' },
    ]);
    expect(body.seguros_carga).toEqual([
      { responsavel_seguro: '1', nome_seguradora: 'Seguradora SINTETICA', cnpj_seguradora: '11222333000181', numero_apolice: 'AP-0001',
        numero_averbacao: ['AV-0001', 'AV-0002'] },
      { responsavel_seguro: '2', cpf_responsavel: CPF_3, nome_seguradora: 'Seguradora B SINTETICA', cnpj_seguradora: '11444777000161',
        numero_apolice: 'AP-0002', numero_averbacao: ['AV-0003'] },
    ]);
    expect(Object.keys(body.modal_rodoviario).filter((key) => /token|senha|password|secret/iu.test(key))).toEqual([]);
  });

  it('veículo de terceiro: proprietário com CPF, RNTRC, IE, UF e tipo nos campos *_proprietario_veiculo', async () => {
    const body = await translate(await envelopeOf((ids) => cargaPropriaInput(ids, { carrierType: 'tac', contractorPartyIds: [PROPRIETARIO_CPF] }),
      { thirdPartyTractor: true }));
    expect(body.modal_rodoviario).toMatchObject({
      placa_veiculo: 'TAC5E67', tara_veiculo: '7000', capacidade_m3_veiculo: '60', cpf_proprietario_veiculo: CPF_3, rntrc_proprietario_veiculo: '87654321',
      razao_social_proprietario_veiculo: 'Proprietario TAC SINTETICO', inscricao_estadual_proprietario_veiculo: 'ISENTO', uf_proprietario_veiculo: 'GO',
      tipo_proprietario_veiculo: '0', tipo_rodado_veiculo: '01', tipo_carroceria_veiculo: '01',
    });
    expect(body).toMatchObject({ tipo_transporte: '2' });
    expect(body.modal_rodoviario.contratantes).toEqual([{ nome: 'Proprietario TAC SINTETICO', cpf: CPF_3 }]);
  });

  it('carregamento posterior: indicador 1 e descarregamento sem documentos', async () => {
    const body = await translate(await envelopeOf((ids) => carregamentoPosteriorInput(ids)));
    expect(body).toMatchObject({ carregamento_posterior: '1', uf_inicio: 'GO', uf_fim: 'GO' });
    expect(body.municipios_descarregamento).toEqual([{ codigo: GOIANIA, nome: 'Goiania' }]);
  });

  it('nome do município ausente no envelope: vem da tabela oficial do DZ23 (contexto)', async () => {
    const doc = await envelopeOf((ids) => cargaPropriaInput(ids));
    delete doc.documento.infDoc.infMunDescarga[0].xMunDescarga;
    delete doc.documento.ide.infMunCarrega[0].xMunCarrega;
    const body = await translate(doc);
    expect(body.municipios_descarregamento[0]).toMatchObject({ codigo: BRASILIA, nome: 'Brasília' });
    expect(body.municipios_carregamento).toEqual([{ codigo: GOIANIA, nome: 'Goiânia' }]);
  });

  it('município fora da tabela quando o nome vem do contexto: recusa com o código e o campo', async () => {
    const doc = await envelopeOf((ids) => cargaPropriaInput(ids));
    delete doc.documento.infDoc.infMunDescarga[0].xMunDescarga;
    const error = await failure(translate(doc, ctx({ cityName: async (ibge) => (ibge === BRASILIA ? null : CITIES[ibge] ?? null) })));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.message).toContain(BRASILIA);
    expect(error.field).toBe('municipios_descarregamento.nome');
  });

  it('prestador sem RNTRC na conexão da Focus: recusa e nada é enviado', async () => {
    const error = await failure(translate(await envelopeOf((ids) => prestadorInput(ids)), ctx({ rntrc: null })));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('modal_rodoviario.registro_nacional_transporte');
    expect(error.message).toBe('O RNTRC do transportador não está cadastrado no estabelecimento (Configurações fiscais > Transportador) nem na conexão da Focus NFe desta empresa. Nada foi enviado.');
  });

  it('campo desconhecido no envelope → FOCUS_PAYLOAD_UNMAPPED citando o caminho', async () => {
    const doc = await envelopeOf((ids) => cargaPropriaInput(ids));
    doc.documento.infModal.rodo.veicTracao.xCampoInventado = 'SINTETICO';
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.field).toBe('documento.infModal.rodo.veicTracao.xCampoInventado');
    expect(error.message).toContain('documento.infModal.rodo.veicTracao.xCampoInventado');
  });

  it('dinheiro fora de centavos inteiros → FOCUS_PAYLOAD_INVALID', async () => {
    const doc = await envelopeOf((ids) => cargaPropriaInput(ids));
    doc.documento.tot.vCarga_cents = 15_000.5;
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.tot.vCarga_cents');
  });

  it('campo obrigatório na Focus ausente (UF de licenciamento do veículo): recusa e nada é enviado', async () => {
    const doc = await envelopeOf((ids) => cargaPropriaInput(ids));
    delete doc.documento.infModal.rodo.veicTracao.UF;
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.infModal.rodo.veicTracao.UF');
    expect(error.message).toContain('nada foi enviado');
  });

  it('modal diferente do rodoviário: recusa (este tradutor só monta modal_rodoviario)', async () => {
    const doc = await envelopeOf((ids) => cargaPropriaInput(ids));
    doc.documento.ide.modal = '2';
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.ide.modal');
  });
});
