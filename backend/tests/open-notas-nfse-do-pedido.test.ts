import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { OpenNotasV2Adapter, OpenNotasV2Error, toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/index.js';
import { paraContrato } from '../api/src/fiscal/providers/open-notas/v2/contrato/index.js';
import { handlingFor, readOpenNotasV2Problem } from '../api/src/fiscal/providers/open-notas/v2/errors-v2.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { renderNfseForOpenNotas } from '../api/src/fiscal/providers/open-notas/v2/translate/nfse.js';
import { nfseViewOf } from '../api/src/fiscal/providers/translation/nfse-view.js';
import { problemasDoPedido } from '../scripts/simuladores/open-notas/contrato/validar.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { CNPJ_EMITENTE_SINTETICO, dz23Documento } from './fixtures/dz23-documento-fiscal.js';
import { CNPJ_SINTETICO, documentoV2 } from './fixtures/open-notas/documentos-v2.js';
import { configFiscal, type Json } from './helpers/open-notas-contrato.js';

import type { FiscalEnvironment, ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * A NFS-e nacional sai com o conteúdo fiscal do DZ23 (serviço, ISS, retenções, desconto e IBS/CBS) no corpo que o emissor publica, e a resposta
 * dele que pede conferência nunca vira "pode emitir de novo". Dados SINTETICOS.
 */
const KEY = 'onb-SINTETICO-nfse-do-pedido-01';
const ANTERIOR = 'onb-SINTETICO-nfse-do-pedido-02';
const comReforma = (simples = false) => dz23Documento({ modelo: 'nfse_nacional', simples,
  itens: [{ quantidade: '1', unitario: 150_000, reforma: true, servico: { lc116: '0107', nbs: '115021000', issPpm: 20_000 } }] });
const servico = (simples: boolean) => translateDz23ToOpenNotasV2(comReforma(simples) as never, 'nfse_nacional') as unknown as Json;
const publico = (doc: Json, config = configFiscal('3550308', true), environment: FiscalEnvironment = 'simulacao') => {
  const { corpo, avisos } = paraContrato(toOpenNotasV2(doc as never, 'nfse_nacional', { reference: 'N'.repeat(32), replaces: null, environment }), 'nfse_nacional', { configFiscal: config });
  return { corpo: corpo as Json, avisos: avisos.map((item) => item.campo) };
};
const doContrato = (corpo: Json) => problemasDoPedido('POST', '/v2/nfse-nacional/documentos', corpo);
const comRegime = (regime: '1' | '2' | '3', apuracao?: '1' | '2', retido = false): Json => {
  const doc = servico(true);
  doc.emitente.regTrib = { opSimpNac: regime, ...(apuracao ? { regApTribSN: apuracao } : {}), regEspTrib: '0' };
  Object.assign(doc.documento.valores.trib.tribMun, { tpRetISSQN: retido ? '2' : '1', pAliq_ppm: 20_000 });
  return doc;
};

describe('NFS-e nacional no corpo publicado', () => {
  it.each([['Simples', true], ['regime normal', false]])('%s: serviço, NBS e classificação do IBS e da CBS vão no pedido, sem nada fora do contrato', (_nome, simples) => {
    const doc = servico(simples);
    const { corpo } = publico(doc);
    expect(doContrato(corpo)).toEqual([]);
    expect(doc.documento.IBSCBS).toBeTruthy();
    expect(corpo.documento).toMatchObject({
      cLocEmi: '3550308', serv: { cServ: { cTribNac: '010701', cNBS: '115021000' } }, valores: { vServPrest: { vServ_cents: 150_000 } }, IBSCBS: doc.documento.IBSCBS,
    });
    expect(corpo.documento.valores.trib.tribFed).toEqual(doc.documento.valores.trib.tribFed);
    expect(corpo.emitente).toMatchObject({ CNPJ: CNPJ_EMITENTE_SINTETICO, IM: '12345' });
    expect(corpo).not.toHaveProperty('valor');
  });

  it('alíquota do ISS: só vai quando a DPS a aceita (retenção no Simples ou ISS fora do DAS)', () => {
    const aliquota = (doc: Json) => publico(doc).corpo.documento.valores.trib.tribMun.pAliq_ppm;
    expect([aliquota(comRegime('1')), aliquota(comRegime('2')), aliquota(comRegime('3', '1')), aliquota(comRegime('3', '1', true)), aliquota(comRegime('3', '2'))])
      .toEqual([undefined, undefined, undefined, 20_000, 20_000]);
    expect(publico(comRegime('1')).avisos).toContain('documento.valores.trib.tribMun.pAliq_ppm');
  });

  it('tributos aproximados: só o MEI informa que não os calcula; nos outros a nota vai sem o grupo e com aviso', () => {
    const semCalculo = (doc: Json) => { doc.documento.valores.trib.totTrib = { indTotTrib: '0' }; return publico(doc); };
    expect(semCalculo(comRegime('2')).corpo.documento.valores.trib.totTrib).toEqual({ indTotTrib: '0' });
    const simples = semCalculo(comRegime('3', '1'));
    expect(simples.corpo.documento.valores.trib).not.toHaveProperty('totTrib');
    expect(simples.avisos).toContain('documento.valores.trib.totTrib');
  });

  it('desconto, ISS retido, retenções federais e serviço em outro município vão no pedido', () => {
    const doc = comRegime('3', '1', true);
    doc.documento.valores.vDescCondIncond = { vDescIncond_cents: 1_000 };
    doc.documento.valores.trib.tribFed = { vRetIRRF_cents: 2_250 };
    doc.documento.serv.locPrest.cLocPrestacao = '5208707';
    const { corpo } = publico(doc);
    expect(doContrato(corpo)).toEqual([]);
    expect(corpo.documento).toMatchObject({ serv: { locPrest: { cLocPrestacao: '5208707' } }, valores: { vDescCondIncond: { vDescIncond_cents: 1_000 }, trib: { tribMun: { tpRetISSQN: '2' }, tribFed: { vRetIRRF_cents: 2_250 } } } });
  });

  it('contribuições retidas: a tag leva a soma do PIS, da COFINS e da CSLL', () => {
    const view = nfseViewOf(dz23Documento({ modelo: 'nfse_nacional' }) as never, 'nfse_nacional');
    Object.assign(view.values, { withheld: { pisCents: 975, cofinsCents: 4_500, csllCents: 1_500, irrfCents: 0, inssCents: 0 }, retPisCofins: '3' });
    expect((renderNfseForOpenNotas(view).documento as Json).valores.trib.tribFed.vRetCSLL_cents).toBe(6_975);
  });

  it('percentual que não cabe em duas casas e município sem configuração: recusa antes de sair', () => {
    const doc = comRegime('3', '2');
    doc.documento.valores.trib.tribMun.pAliq_ppm = 20_050;
    expect(() => publico(doc)).toThrow(OpenNotasV2Error);
    expect(() => publico(servico(true), [])).toThrow(/configuração fiscal do município/u);
  });

  it('a configuração do município é a do ambiente da nota, em qualquer ordem da lista; sem ela, recusa antes de sair', () => {
    const [base] = configFiscal('3550308', true);
    const linha = (ambiente: 'homologacao' | 'producao', aderente: boolean) => ({ ...base, ambiente, aderente_emissor_nacional: aderente });
    const sai = (environment: FiscalEnvironment, ...linhas: ReturnType<typeof linha>[]) => {
      try { publico(servico(true), linhas, environment); return 'sai'; } catch (error) { return String((error as Error).message).match(/marcado como do Emissor Nacional|não tem a configuração fiscal/u)?.[0]?.replace('marcado como do ', '') ?? 'outro'; }
    };
    const homologa = linha('homologacao', true);
    const producaoFora = linha('producao', false);
    for (const lista of [[homologa, producaoFora], [producaoFora, homologa]]) {
      expect([sai('simulacao', ...lista), sai('homologacao', ...lista), sai('producao', ...lista)]).toEqual(['sai', 'sai', 'Emissor Nacional']);
    }
    const homologaFora = linha('homologacao', false);
    const producao = linha('producao', true);
    for (const lista of [[homologaFora, producao], [producao, homologaFora]]) {
      expect([sai('homologacao', ...lista), sai('producao', ...lista)]).toEqual(['Emissor Nacional', 'sai']);
    }
    expect([sai('producao', homologa), sai('homologacao', producao)]).toEqual(['não tem a configuração fiscal', 'não tem a configuração fiscal']);
  });
});

describe('pelo adaptador', () => {
  let simulador: OpenNotasSimulator;
  beforeAll(async () => {
    const comum = { cnpj: CNPJ_EMITENTE_SINTETICO, configFiscal: configFiscal('3550308', false) as never };
    simulador = await startOpenNotasSimulator({ tenants: [{ apiKey: KEY, ...comum }, { apiKey: ANTERIOR, ...comum, emissorAnterior: true }] });
  });
  afterAll(async () => { await simulador.close(); });
  const emitir = (apiKey: string) => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulador.url }).issue(
    { tenantId: 't', companyId: 'c', emitterCnpj: CNPJ_EMITENTE_SINTETICO, environment: 'simulacao', credential: { apiKey } } as ProviderContext,
    { type: 'nfse_nacional', reference: 'NFSEPEDIDO'.padEnd(32, '1'), document: comReforma() as never });
  const envios = () => simulador.requests.filter((item) => item.method === 'POST').length;

  it('emissor que não declara o conteúdo fiscal no pedido: nada é enviado', async () => {
    await expect(emitir(ANTERIOR)).rejects.toMatchObject({ providerCode: 'CAPACIDADE_INDISPONIVEL' });
    expect(envios()).toBe(0);
  });

  it('emissor que declara: a nota com IBS e CBS é autorizada', async () => {
    expect((await emitir(KEY)).status).toBe('autorizada');
    expect(envios()).toBe(1);
  });
});

describe('resposta do emissor que pede conferência', () => {
  const ctx = { tenantId: 't', companyId: 'c', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao', credential: { apiKey: KEY } } as ProviderContext;
  const reference = 'R'.repeat(32);
  const comResposta = (status: number, corpo: unknown) => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:4680',
    fetch: (async () => new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch });
  const divergente = { codigo: 'AUTORIZACAO_DE_OUTRO_XML', xMotivo: 'a chave está autorizada para outro XML (SINTETICO)' };

  it('chave autorizada com outro conteúdo fica incerta, no erro e no documento rejeitado', async () => {
    const problema = { ...divergente, status: 409, title: 'Chave autorizada para outro XML', retryable: false };
    expect((await comResposta(409, problema).issue(ctx, { type: 'nfe', reference, document: documentoV2('nfe') })).status).toBe('situacao_incerta');
    const documento = { estado: 'rejeitado', ambiente: 'simulacao', referencia: reference, autoridade: 'simulador', rejeicao: divergente };
    const nota = await comResposta(200, documento).consult(ctx, { type: 'nfe', reference });
    expect(nota).toMatchObject({ status: 'situacao_incerta', providerStatus: 'AUTORIZACAO_DE_OUTRO_XML' });
    expect(nota.rejection).toBeUndefined();
  });

  it('a chave da conexão nunca volta em mensagem, detalhe, aviso ou resposta guardada, mesmo que o emissor a repita', async () => {
    const texto = `credencial ${KEY} recusada`;
    for (const status of [400, 409, 422]) {
      const problema = { codigo: 'PEDIDO_INVALIDO', status, title: texto, detail: texto, mensagem: texto, retryable: false, detalhes: [{ tag: KEY, regra: texto, mensagem: texto }] };
      const erro = await comResposta(status, problema).issue(ctx, { type: 'nfe', reference, document: documentoV2('nfe') }).catch((error: unknown) => error as OpenNotasV2Error);
      expect(erro).toBeInstanceOf(OpenNotasV2Error);
      expect(`${String((erro as Error).message)} ${JSON.stringify(erro)}`, String(status)).not.toContain(KEY);
      expect((erro as Error).message).toContain('recusada');
    }
    const documento = { estado: 'rejeitado', ambiente: 'simulacao', referencia: reference, autoridade: 'simulador', rejeicao: { codigo: '999', xMotivo: texto }, avisos: [{ codigo: 'X', mensagem: texto }] };
    const nota = await comResposta(200, documento).consult(ctx, { type: 'nfe', reference });
    expect(nota.status).toBe('rejeitada');
    expect(JSON.stringify(nota)).not.toContain(KEY);
  });

  it('PDF ocupado, simulação desligada e corpo grande têm mensagem própria e não deixam a nota incerta', () => {
    const tratar = (codigo: string, status: number) => handlingFor(readOpenNotasV2Problem({ codigo, status }, status)!, status);
    expect(tratar('GERADOR_DE_PDF_OCUPADO', 503)).toEqual({ kind: 'error', port: 'FISCAL_PROVIDER_UNREACHABLE' });
    for (const [codigo, status] of [['SIMULACAO_FISCAL_DESABILITADA', 403], ['DOCUMENTO_DE_SIMULACAO', 409], ['CORPO_GRANDE_DEMAIS', 413]] as const) {
      expect(tratar(codigo, status), codigo).toEqual({ kind: 'error', port: 'FISCAL_PROVIDER_REJECTED' });
      expect(new OpenNotasV2Error(codigo).message, codigo).not.toBe('O emissor fiscal recusou o pedido.');
    }
  });
});
