import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DOCUMENT_KINDS, type DocumentKind, type ProviderContext } from '../api/src/fiscal/providers/index.js';
import { OPEN_NOTAS_V2_PATHS, OPEN_NOTAS_V2_ROUTE, OpenNotasV2Adapter, OpenNotasV2Error, toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/index.js';
import { dadosDoEvento, paraContrato } from '../api/src/fiscal/providers/open-notas/v2/contrato/index.js';
import { percentualDe } from '../api/src/fiscal/providers/open-notas/v2/contrato/leitor.js';
import tabela from '../api/src/fiscal/providers/open-notas/v2/contrato/municipios-ibge.json' with { type: 'json' };
import { capacidadeDoContrato, idempotenciaDoEvento, serieDoContrato, ufDaConfiguracao } from '../api/src/fiscal/providers/open-notas/v2/contrato/respostas.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { CONTRATO_FIXADO, contratoPublicado, problemasDaResposta, problemasDoPedido, rotaDoContrato } from '../scripts/simuladores/open-notas/contrato/validar.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { dz23Documento, dz23Referenciado } from './fixtures/dz23-documento-fiscal.js';
import { CNPJ_SINTETICO, clone, documentoV2 } from './fixtures/open-notas/documentos-v2.js';
import { caixa2027, venda2027 } from './helpers/r27-nota-2027.js';
import { buscarRecebidas, RNTRC_SINTETICO, configFiscal, corpoPublico, eventoPublico, type Json } from './helpers/open-notas-contrato.js';

/*
 * R27-B0 (R-27-20): o DZ23 fala o formato que o `open_notas_br` PUBLICA. O contrato guardado (`openapi.json` do emissor, com commit e
 * SHA-256) é o juiz: TODO corpo que o adaptador manda e TODA resposta que ele lê passam por ele, em todos os modelos e operações. Dinheiro
 * é centavo inteiro até a fronteira; nenhum dado do DZ23 some calado; recusa de formato é recusa (R-27-22). Dados SINTETICOS; sem rede.
 */
const API_KEY = 'onb-SINTETICO-chave-contrato-publico-01';
const COM_MOTOR = DOCUMENT_KINDS.filter((tipo) => tipo !== 'nfse');
let sequencia = 0;
const referencia = (final = '') => `B0PUB${String(++sequencia).padStart(6, '0')}`.padEnd(32 - final.length, 'X') + final;
const envelope = (documento: unknown, tipo: DocumentKind) => toOpenNotasV2(documento as Record<string, unknown>, tipo, { reference: referencia(), replaces: null, environment: 'simulacao' });
const goiania = configFiscal('5208707', false);
const rota = (tipo: DocumentKind) => `/v2/${OPEN_NOTAS_V2_ROUTE[tipo]}/documentos`;

describe('contrato guardado', () => {
  const pasta = new URL('../scripts/simuladores/open-notas/contrato/', import.meta.url);

  it('é o openapi.json do commit fixado, byte a byte', () => {
    const bytes = gunzipSync(readFileSync(new URL('openapi.json.gz', pasta)));
    expect(CONTRATO_FIXADO).toMatchObject({ commit: '042ca7c5b5a0163ff3375caefebd090afdc12857', bytes: 2_447_117, sha256: '288d71d9c58f27d5a4369a242442d4a2a39a4f6b70d612988893fb4df1516b1d' });
    expect(bytes.byteLength).toBe(CONTRATO_FIXADO.bytes);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(CONTRATO_FIXADO.sha256);
  });

  it('toda rota do adaptador existe no contrato, em cada modelo que a usa', () => {
    const existe = (metodo: string, caminho: string) => rotaDoContrato(metodo, caminho) !== undefined && rotaDoContrato(metodo, caminho) !== null;
    expect(Object.keys(contratoPublicado().paths).length).toBeGreaterThan(50);
    for (const item of OPEN_NOTAS_V2_PATHS) {
      const [metodo, modelo] = item.split(' ') as [string, string];
      const caminho = modelo.replace('{referencia}', 'A'.repeat(32)).replace('{idempotencia}', 'x').replace('{tipo}', 'cancelamento').replace('{sequencia}', '1').replace('{serie}', '1').replace('{chave}', '1'.repeat(44));
      const soDeNumero = /inutilizacoes|series/u.test(caminho);
      const modelos = !caminho.includes('{modelo}') ? [''] : COM_MOTOR.filter((tipo) => (!soDeNumero || tipo === 'nfe' || tipo === 'nfce') && !(caminho.endsWith('/x/reconsultar') && (tipo === 'nfcom' || tipo === 'nfgas')));
      for (const tipo of modelos) expect(existe(metodo, caminho.replace('{modelo}', tipo ? OPEN_NOTAS_V2_ROUTE[tipo as DocumentKind] : '')), `${item} ${tipo}`).toBe(true);
    }
  });

  it('os nomes dos municípios são os da tabela do IBGE do DZ23', () => {
    const csv = gunzipSync(readFileSync(new URL('../data/tabelas-fiscais/ibge_municipio.csv.gz', import.meta.url))).toString('utf8');
    const nomes = Object.values(tabela.nomes);
    expect(nomes).toHaveLength(5_571);
    for (const [codigo, nome] of Object.entries(tabela.nomes)) if (!csv.includes(codigo) || !csv.includes(nome)) throw new Error(`fora da tabela do IBGE: ${codigo} ${nome}`);
  });
});

describe('todo pedido e toda resposta do adaptador, em todos os modelos', () => {
  let simulador: OpenNotasSimulator;
  const trafego: Array<{ metodo: string; caminho: string; status: number; pedido: unknown[]; resposta: unknown[] }> = [];
  /** Confere os dois lados com o contrato, fora do simulador. */
  const espiao: typeof fetch = async (url, init) => {
    const { pathname } = new URL(String(url));
    const metodo = init?.method ?? 'GET';
    const resposta = await fetch(url, init);
    const json = (resposta.headers.get('content-type') ?? '').includes('json') && resposta.status < 300 ? await resposta.clone().json() as unknown : undefined;
    trafego.push({
      metodo, caminho: pathname, status: resposta.status, pedido: metodo === 'POST' ? problemasDoPedido(metodo, pathname, typeof init?.body === 'string' ? JSON.parse(init.body) : undefined) : [],
      resposta: json === undefined || pathname === '/v1/me/config-fiscal' ? [] : problemasDaResposta(metodo, pathname, resposta.status, json),
    });
    return resposta;
  };
  beforeAll(async () => { simulador = await startOpenNotasSimulator({ tenants: [{ apiKey: API_KEY, cnpj: CNPJ_SINTETICO }] }); });
  afterAll(async () => { await simulador.close(); });
  const adaptador = () => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulador.url, fetch: espiao });
  const ctx = (): ProviderContext => ({
    tenantId: 't-b0', companyId: 'c-b0', establishmentId: 'e-b0', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao', credential: { apiKey: API_KEY, registrations: { rntrc: RNTRC_SINTETICO } },
  });

  it.each(COM_MOTOR)('%s: emissão, repetição, consulta, XML, PDF, cancelamento, eventos e leitura do evento', async (tipo) => {
    const a = adaptador();
    const reference = referencia();
    const documento = documentoV2(tipo);
    const nota = await a.issue(ctx(), { type: tipo, reference, document: documento });
    expect(nota.status).toBe('autorizada');
    expect((await a.issue(ctx(), { type: tipo, reference, document: documento })).raw.ja_existia).toBe(true);
    expect((await a.consult(ctx(), { type: tipo, reference })).status).toBe('autorizada');
    expect((await a.downloadXml(ctx(), { type: tipo, reference })).byteLength).toBeGreaterThan(0);
    expect((await a.downloadPdf(ctx(), { type: tipo, reference })).byteLength).toBeGreaterThan(0);
    const eventKey = `canc-${reference}`;
    const cancelamento = await a.cancel(ctx(), { type: tipo, reference, justification: 'Cancelamento SINTETICO de contrato', eventKey });
    expect(cancelamento).toMatchObject({ status: 'registrado', documentStatus: 'cancelada' });
    expect(await a.listEvents(ctx(), { type: tipo, reference })).toEqual([expect.objectContaining({ tipo: 'cancelamento', estado: 'registrado', nSeqEvento: 1, idempotencia: eventKey })]);
    expect((await a.cancellationEvent(ctx(), { type: tipo, reference, eventKey }))?.status).toBe('registrado');
    expect((await a.consult(ctx(), { type: tipo, reference })).status).toBe('cancelada');
    expect((await a.downloadXml(ctx(), { type: tipo, reference, event: { kind: 'cancelamento', sequence: 1 } })).byteLength).toBeGreaterThan(0);
  });

  it('eventos do modelo, inutilização, série, capacidades, saúde, recebidas e manifestação', async () => {
    const a = adaptador();
    const emitir = async (tipo: DocumentKind) => { const reference = referencia(); await a.issue(ctx(), { type: tipo, reference, document: documentoV2(tipo) }); return reference; };
    expect((await a.correctionLetter(ctx(), { reference: await emitir('nfe'), text: 'Correção SINTETICA do endereço' })).status).toBe('registrado');
    for (const tipo of ['cte', 'cteos', 'cte_simplificado'] as const) {
      const cce = await a.registerEvent(ctx(), { type: tipo, reference: await emitir(tipo), kind: 'carta_correcao', idempotencyKey: `cce-b0-${tipo}`,
        data: { xCorrecao: 'Texto SINTETICO da tela', infCorrecao: [{ grupoAlterado: 'dest', campoAlterado: 'xBairro', valorAlterado: 'Setor Sul' }] } });
      expect(cce.status, tipo).toBe('registrado');
      // O contrato só leva campo por campo: o texto corrido fica no DZ23 e o resultado avisa.
      expect(cce.raw.avisos_dz23, tipo).toEqual([expect.objectContaining({ campo: 'dados.xCorrecao' })]);
    }
    const mdfe = await emitir('mdfe');
    expect((await a.registerEvent(ctx(), { type: 'mdfe', reference: mdfe, kind: 'inclusao_condutor', idempotencyKey: 'condutor-b0-1', data: { xNome: 'Condutor SINTETICO', CPF: '11144477735' } })).status).toBe('registrado');
    expect((await a.registerEvent(ctx(), { type: 'mdfe', reference: mdfe, kind: 'encerramento', idempotencyKey: 'encerrar-b0-1', data: { nProt: '9', cUF: '53', cMun: '5300108', dtEnc: '2026-12-11' } })).status).toBe('registrado');
    expect((await a.consult(ctx(), { type: 'mdfe', reference: mdfe })).providerStatus).toBe('encerrado');
    expect((await a.voidNumbers({ ...ctx(), emitterUf: 'GO' } as ProviderContext, { model: '55', series: '1', from: 900, to: 902, justification: 'Numeração SINTETICA pulada' })).status).toBe('registrado');
    // Sem a UF no contexto, vale a da configuração fiscal da empresa no emissor.
    expect((await a.voidNumbers(ctx(), { model: '65', series: '1', from: 900, to: 900, justification: 'Numeração SINTETICA pulada' })).status).toBe('registrado');
    await a.issue(ctx(), { type: 'nfe', reference: referencia('REJ'), document: documentoV2('nfe') });
    expect((await a.series(ctx(), { type: 'nfe', series: '1' })).lacunas).toHaveLength(1);
    expect((await a.healthCheck(ctx())).status).toBe('ok');
    expect((await a.loadCapabilities(ctx())).capabilities.documentTypes).toHaveLength(10);
    expect((await a.listReceived(ctx(), { cnpj: CNPJ_SINTETICO, cursor: null })).items, 'sem mandar buscar, o emissor não tem nada').toEqual([]);
    await buscarRecebidas(simulador.url, API_KEY);
    const recebidas = await a.listReceived(ctx(), { cnpj: CNPJ_SINTETICO, cursor: null });
    expect(recebidas.items).toHaveLength(1);
    const nfe = recebidas.items.find((item) => item.accessKey.slice(20, 22) === '55')!;
    expect((await a.manifest(ctx(), { accessKey: nfe.accessKey, kind: 'ciencia' })).status).toBe('registrado');
  });

  it('nenhum pedido e nenhuma resposta fugiu do contrato, e todas as rotas usadas foram exercitadas', () => {
    expect(trafego.length).toBeGreaterThan(120);
    expect(trafego.filter((item) => item.pedido.length > 0 || item.resposta.length > 0)).toEqual([]);
    const modelos = new Set(trafego.filter((item) => item.metodo === 'POST' && item.caminho.endsWith('/documentos')).map((item) => item.caminho));
    expect([...modelos].sort()).toEqual(COM_MOTOR.map(rota).sort());
  });

  it('documentos que saem do DZ23 (venda, devolução, complementar, Simples, exterior, IBS/CBS) cabem no contrato', () => {
    const exterior = dz23Documento({ destinatario: 'exterior' }) as Json;
    Object.assign(exterior.identificacao.destinatario, { nif: 'NIF-1' });
    Object.assign(exterior.identificacao.destinatario.endereco, { paisBacen: '2496', nomePais: 'ESTADOS UNIDOS', cidade: 'New York' });
    const casos: Array<[DocumentKind, unknown]> = [
      ['nfe', dz23Documento()], ['nfe', dz23Documento({ simples: true, destinatario: 'pf', itens: [{ quantidade: '2', unitario: 5_000, pis: false }] })],
      ['nfe', dz23Documento({ itens: [{ quantidade: '3', unitario: 3_333, icmsPpm: 180_000, reforma: true }] })], ['nfe', dz23Referenciado('devolucao')], ['nfe', dz23Referenciado('complementar')],
      ['nfe', exterior], ['nfce', dz23Documento({ modelo: 'nfce', destinatario: 'nao_identificado' })],
    ];
    for (const [tipo, doc] of casos) expect(problemasDoPedido('POST', rota(tipo), corpoPublico(envelope(translateDz23ToOpenNotasV2(doc as never, tipo), tipo), tipo))).toEqual([]);
  });
});

/*
 * R27-B6: corpos que cabem no contrato (a forma está certa) e que o emissor recusa pela regra do leiaute (`app/contrato_v2/regras.py` e
 * `regras_rtc.py`). Vão pelo adaptador, por HTTP, com o corpo alterado na saída.
 */
describe('o contrato aceita a forma, a regra do leiaute recusa', () => {
  const CNPJ = (dz23Documento() as Json).identificacao.emitente.cnpj as string;
  let simulador: OpenNotasSimulator;
  beforeAll(async () => { simulador = await startOpenNotasSimulator({ tenants: [{ apiKey: API_KEY, cnpj: CNPJ, pedidosEmAberto: ['pis_cofins_opcional'] }] }); });
  afterAll(async () => { await simulador.close(); });

  async function emitir(tipo: 'nfe' | 'nfce', mudar: (body: Json) => void) {
    let visto: { problemas: unknown[]; status: number } | undefined;
    const naSaida: typeof fetch = async (url, init) => {
      if (init?.method !== 'POST') return fetch(url, init);
      const body = JSON.parse(String(init.body)) as Json;
      mudar(body);
      const resposta = await fetch(url, { ...init, body: JSON.stringify(body) });
      visto = { problemas: problemasDoPedido('POST', rota(tipo), body), status: resposta.status };
      return resposta;
    };
    const cliente = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulador.url, fetch: naSaida });
    const contexto: ProviderContext = { tenantId: 't-b6', companyId: 'c-b6', establishmentId: 'e-b6', emitterCnpj: CNPJ, environment: 'simulacao', credential: { apiKey: API_KEY } };
    const resultado = await cliente.issue(contexto, { type: tipo, reference: referencia(), document: (tipo === 'nfe' ? venda2027('V01') : caixa2027()) as never }).catch((error: unknown) => error);
    return { resultado: resultado as Json, visto };
  }

  it.each<[string, 'nfe' | 'nfce', (body: Json) => void, string, string]>([
    ['CFOP interestadual em venda interna', 'nfe', (body) => { body.itens[0].CFOP = '6102'; }, 'REGRA_LEIAUTE', '732'],
    ['CFOP de entrada em nota de saída', 'nfe', (body) => { body.itens[0].CFOP = '1102'; }, 'REGRA_LEIAUTE', '518'],
    ['idDest 1 com outra UF', 'nfe', (body) => { body.destinatario.uf = 'RJ'; }, 'REGRA_LEIAUTE', '773'],
    ['contribuinte sem inscrição estadual', 'nfe', (body) => { delete body.destinatario.IE; }, 'REGRA_LEIAUTE', '728'],
    ['total do IBS do município', 'nfe', (body) => { body.total.IBSCBSTot.gIBS.gIBSMun.vIBSMun_cents += 7; }, 'TOTAL_DIVERGENTE', 'vIBSMun'],
    ['alíquota da CBS que não é a do ano', 'nfe', (body) => { body.itens[0].IBSCBS.gIBSCBS.gCBS.pCBS_ppm = 87_000; }, 'REGRA_LEIAUTE', '1037'],
    ['CST que não é o do cClassTrib', 'nfe', (body) => { body.itens[0].IBSCBS.cClassTrib = '200003'; }, 'REGRA_LEIAUTE', '1024'],
    ['NFC-e: CFOP 6102', 'nfce', (body) => { body.itens[0].CFOP = '6102'; }, 'REGRA_LEIAUTE', '382'],
    ['NFC-e: frete sem entrega', 'nfce', (body) => { body.transp = { modFrete: '0' }; }, 'REGRA_LEIAUTE', '753'],
    ['NFC-e: idDest 2', 'nfce', (body) => { body.idDest = '2'; }, 'REGRA_LEIAUTE', '707'],
    ['NFC-e: CST 10', 'nfce', (body) => { body.itens[0].ICMS.CST = '10'; }, 'REGRA_LEIAUTE', '766'],
    ['NFC-e: Pix sem o grupo card', 'nfce', (body) => { for (const pagamento of body.pag.detPag) delete pagamento.card; }, 'REGRA_LEIAUTE', '391'],
    ['NFC-e: pagamento 99', 'nfce', (body) => { body.pag.detPag[0].tPag = '99'; }, 'REGRA_LEIAUTE', '436'],
  ])('%s', async (_nome, tipo, mudar, codigo, regra) => {
    expect((await emitir(tipo, () => undefined)).resultado.status, 'sem a mudança').toBe('autorizada');
    const { resultado, visto } = await emitir(tipo, mudar);
    expect(visto).toEqual({ problemas: [], status: 422 });
    expect(resultado).toBeInstanceOf(OpenNotasV2Error);
    expect(resultado.providerCode).toBe(codigo);
    expect(JSON.stringify(resultado.details)).toContain(regra);
  });
});

describe('dinheiro em centavos na fronteira', () => {
  const comPrestacao = (cents: number) => {
    const doc = clone(documentoV2('cte')) as Json;
    Object.assign(doc.documento.vPrest, { vTPrest_cents: cents, vRec_cents: cents });
    delete doc.documento.vPrest.Comp;
    return corpoPublico(envelope(doc, 'cte'), 'cte');
  };

  it.each([[1, '0.01'], [10, '0.10'], [100, '1.00'], [29, '0.29'], [1_005, '10.05'], [4_503_599_627_370_497, '45035996273704.97']])('%i centavos → "%s", exato, onde o contrato usa texto decimal', (cents, texto) => {
    expect(comPrestacao(cents)).toMatchObject({ valor_total: texto, valor_receber: texto });
  });

  it('NF-e, NFC-e e DC-e: o centavo inteiro vai como está; valor quebrado ou em texto é recusado, nunca arredondado', () => {
    expect(corpoPublico(envelope(documentoV2('nfe'), 'nfe'), 'nfe').total).toMatchObject({ vProd_cents: 15_050, vNF_cents: 15_050 });
    // Todo valor em centavos do corpo público, nos três modelos: nenhum quebrado passa pelo contrato.
    for (const [tipo, total] of [['nfe', 'vNF_cents'], ['nfce', 'vNF_cents'], ['dce', 'vDC_cents']] as const) {
      const quebrado = clone(documentoV2(tipo)) as Json;
      const grupo = quebrado.documento.total.ICMSTot ?? quebrado.documento.total;
      expect(Number.isSafeInteger(grupo[total]), `${tipo}: ${total}`).toBe(true);
      expect(problemasDoPedido('POST', rota(tipo), corpoPublico(envelope(documentoV2(tipo), tipo), tipo)), tipo).toEqual([]);
      grupo[total] += 0.5;
      expect(() => corpoPublico(envelope(quebrado, tipo), tipo), tipo).toThrow(OpenNotasV2Error);
    }
    expect(() => comPrestacao(100.5)).toThrow(OpenNotasV2Error);
    expect(() => comPrestacao('100' as unknown as number)).toThrow(OpenNotasV2Error);
  });

  it('alíquota em ppm → percentual em texto, exato; a que não cabe nas casas do contrato é recusada', () => {
    expect([percentualDe(180_000, 2), percentualDe(1_000, 4), percentualDe(65, 4), percentualDe(65, 2), percentualDe(-1, 4), percentualDe(1.5, 4)]).toEqual(['18.00', '0.1000', '0.0065', null, null, null]);
  });
});

describe('nada some calado na tradução', () => {
  /** Todos os grupos do envelope: em cada um entra um campo que ninguém conhece. */
  function* grupos(no: unknown, caminho: string): Generator<[string, Json]> {
    if (Array.isArray(no)) { for (const [i, item] of no.entries()) yield* grupos(item, `${caminho}.${i}`); return; }
    if (typeof no !== 'object' || no === null) return;
    yield [caminho, no as Json];
    for (const [chave, filho] of Object.entries(no)) yield* grupos(filho, `${caminho}.${chave}`);
  }

  it.each(COM_MOTOR)('%s: campo novo em qualquer grupo do documento ou do emitente → recusado antes de sair ou pelo contrato, nunca ignorado', (tipo) => {
    const base = envelope(documentoV2(tipo), tipo) as unknown as Json;
    const total = [...grupos(base.documento, 'documento'), ...grupos(base.emitente, 'emitente')].map(([caminho]) => caminho);
    expect(total.length).toBeGreaterThan(5);
    const ignorados = total.filter((caminho) => {
      const copia = structuredClone(base);
      const grupo = [...grupos(copia.documento, 'documento'), ...grupos(copia.emitente, 'emitente')].find(([nome]) => nome === caminho)![1];
      grupo.campoNovoDoDz23 = 'SINTETICO';
      try {
        const { corpo, avisos } = paraContrato(copia as never, tipo, { rntrc: RNTRC_SINTETICO, configFiscal: goiania });
        // Foi no corpo (grupo que o contrato deixa aberto: quem recusa é o emissor), virou aviso ou o contrato o recusa: não sumiu.
        return !JSON.stringify(corpo).includes('campoNovoDoDz23') && avisos.every((aviso) => !aviso.campo.includes('campoNovoDoDz23')) && problemasDoPedido('POST', rota(tipo), corpo).length === 0;
      } catch (error) {
        expect(error).toBeInstanceOf(OpenNotasV2Error);
        return false;
      }
    });
    // NFS-e: o endereço do prestador é o da configuração da empresa no emissor, e o indicador de total de tributos (sem valor) ele mesmo escreve.
    expect(ignorados).toEqual(tipo === 'nfse_nacional' ? ['documento.valores.trib.totTrib', 'emitente.enderEmit'] : []);
  });

  it('o que não tem campo no emissor e não muda o valor da nota sai como aviso, com o nome do campo', () => {
    const { avisos } = paraContrato(envelope(translateDz23ToOpenNotasV2(dz23Documento() as never, 'nfe'), 'nfe'), 'nfe');
    expect(avisos.map((item) => item.campo)).toEqual(['emitente.IM', 'documento.dest.enderDest.xCpl']);
  });

  it('NFS-e: o que muda a nota e o contrato não recebe é recusado; serviço, ISS e regime têm de ser os do emissor', () => {
    const doSimples = () => translateDz23ToOpenNotasV2(dz23Documento({ modelo: 'nfse_nacional', simples: true, itens: [{ quantidade: '1', unitario: 150_000, pis: false, servico: { lc116: '0107', nbs: '115021000', issPpm: 20_000 } }] }) as never, 'nfse_nacional') as Json;
    const campos = (doc: Json, config = configFiscal('3550308', true)) => {
      try { paraContrato(envelope(doc, 'nfse_nacional'), 'nfse_nacional', { configFiscal: config }); return []; } catch (error) { return (error as OpenNotasV2Error).details.map((item) => String(item.campo)); }
    };
    expect(campos(doSimples())).toEqual([]);
    const retido = doSimples(); retido.documento.valores.trib.tribMun.tpRetISSQN = '2';
    expect(campos(retido)).toContain('documento.valores.trib.tribMun.tpRetISSQN');
    expect(campos(doSimples(), [{ ...configFiscal('3550308', true)[0]!, aliquota_iss: '0.0500' }])).toEqual(['documento.valores.trib.tribMun.pAliq_ppm']);
    expect(campos(doSimples(), [{ ...configFiscal('3550308', true)[0]!, codigo_tributacao_nacional: '010801' }])).toEqual(['documento.serv.cServ.cTribNac']);
    expect(campos(doSimples(), [])).not.toEqual([]);
    // FIX-R27-W1: com uma configuração por ambiente, a nota é conferida com a do ambiente dela.
    const certa = configFiscal('3550308', true)[0]!;
    const dosDois = (errada: string) => ['homologacao', 'producao'].map((ambiente) => ({ ...certa, ambiente, aliquota_iss: ambiente === errada ? '0.0500' : '0.0200' }));
    const noAmbiente = (ambiente: 'homologacao' | 'producao', errada: string) => {
      try { paraContrato({ ...envelope(doSimples(), 'nfse_nacional'), ambiente }, 'nfse_nacional', { configFiscal: dosDois(errada) }); return []; } catch (error) { return (error as OpenNotasV2Error).details.map((item) => String(item.campo)); }
    };
    expect(noAmbiente('producao', 'homologacao')).toEqual([]);
    expect(noAmbiente('producao', 'producao')).toEqual(['documento.valores.trib.tribMun.pAliq_ppm']);
    expect(noAmbiente('homologacao', 'producao')).toEqual([]);
    expect(noAmbiente('homologacao', 'homologacao')).toEqual(['documento.valores.trib.tribMun.pAliq_ppm']);
  });

  it('CT-e e MDF-e: sem o RNTRC, recusa com o lugar do cadastro; Simplificado fora da produção leva o texto de homologação no tomador, com aviso', () => {
    const semRntrc = clone(documentoV2('cte')) as Json;
    semRntrc.documento.infCTeNorm.infModal = { rodo: {} };
    expect(() => paraContrato(envelope(semRntrc, 'cte'), 'cte')).toThrow(/RNTRC/u);
    const simplificado = envelope(documentoV2('cte_simplificado'), 'cte_simplificado');
    const teste = paraContrato(simplificado, 'cte_simplificado', { rntrc: RNTRC_SINTETICO });
    expect((teste.corpo as Json).tomador.nome).toBe('CTE EMITIDO EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL');
    expect(teste.avisos.map((item) => item.campo)).toContain('documento.toma.xNome');
    const producao = paraContrato({ ...simplificado, ambiente: 'producao' }, 'cte_simplificado', { rntrc: RNTRC_SINTETICO });
    expect((producao.corpo as Json).tomador.nome).not.toContain('HOMOLOGACAO');
  });

  it('evento: campo desconhecido é recusado; evento que o emissor não faz diz o motivo', () => {
    expect(dadosDoEvento('cte', 'cancelamento_comprovante_entrega', { nProtCE: '935260000000001' }).dados).toEqual({ protocolo_comprovante: '935260000000001' });
    expect(() => dadosDoEvento('nfe', 'cancelamento', { xJust: 'Justificativa SINTETICA de teste', outro: '1' })).toThrow(OpenNotasV2Error);
    expect(() => dadosDoEvento('mdfe', 'encerramento', { cUF: '35', cMun: '5300108' })).toThrow(/UF/u);
    expect(() => dadosDoEvento('cte', 'comprovante_entrega', {})).toThrow(/imagem do comprovante/u);
  });
});

describe('recusa de formato é recusa; incerta só quando pode ter saído (R-27-22)', () => {
  const comResposta = (status: number, corpo: unknown) => new OpenNotasV2Adapter({
    mode: 'simulador', baseUrl: 'http://127.0.0.1:4680', fetch: (async () => new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/problem+json' } })) as typeof fetch,
  });
  const ctx = { tenantId: 't-b0', companyId: 'c-b0', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao', credential: { apiKey: API_KEY } } as ProviderContext;
  const emitir = (status: number, corpo: unknown) => comResposta(status, corpo).issue(ctx, { type: 'nfe', reference: referencia(), document: documentoV2('nfe') }).then((r) => ({ status: r.status, error: null }), (error: OpenNotasV2Error) => ({ status: 'erro', error }));

  it('422 de formato (sem `codigo`, `detail` em lista) → PEDIDO_INVALIDO que não chegou à autoridade, com o campo e o motivo', async () => {
    const { error } = await emitir(422, { type: 'x', title: 'Requisição inválida', status: 422, detail: [{ loc: ['body', 'itens', 0, 'NCM'], msg: 'Field required', type: 'missing' }] });
    expect(error).toMatchObject({ providerCode: 'PEDIDO_INVALIDO', mayHaveReachedProvider: false, details: [{ campo: 'itens.0.NCM', problema: 'Field required' }] });
    expect(error!.message).toContain('itens.0.NCM');
  });

  it('422 no formato publicado (HTTPValidationError: só `detail`, sem `status` no corpo) também diz o campo; a mesma lista num 5xx não prova que nada saiu', async () => {
    const corpo = { detail: [{ loc: ['body', 'itens', 0, 'NCM'], msg: 'Field required', type: 'missing' }] };
    const { error } = await emitir(422, corpo);
    expect(error).toMatchObject({ providerCode: 'PEDIDO_INVALIDO', mayHaveReachedProvider: false, details: [{ campo: 'itens.0.NCM', problema: 'Field required' }] });
    expect((await emitir(500, corpo)).status).toBe('situacao_incerta');
  });

  it('código do contrato em `codigo` e texto em `detail`: a mensagem diz o motivo e a regra citada', async () => {
    const { error } = await emitir(422, { codigo: 'REGRA_LEIAUTE', title: 'Regra do leiaute violada', status: 422, detail: '1 divergência(s)', detalhes: [{ item: 1, tag: 'CFOP', regra: 'I08-60 (733)' }] });
    expect(error).toMatchObject({ providerCode: 'REGRA_LEIAUTE', mayHaveReachedProvider: false });
    expect(error!.message).toContain('I08-60 (733)');
  });

  it.each(['MODELO_SEM_MOTOR', 'TRANSMISSAO_NAO_DISPONIVEL', 'CONTINGENCIA_NAO_SUPORTADA', 'LIMITADOR_INDISPONIVEL', 'TRILHA_INDISPONIVEL', 'AUTORIZADOR_RECUSOU'])('5xx %s: o código diz que nada ficou na autoridade → erro, não incerta', async (codigo) => {
    expect((await emitir(503, { codigo, status: 503, detail: 'SINTETICO' })).error).toMatchObject({ mayHaveReachedProvider: false });
    // O emissor declarou que pode ter processado: a declaração vence o código.
    expect((await emitir(503, { codigo, status: 503, detail: 'SINTETICO', pode_ter_sido_processada: true })).status).toBe('situacao_incerta');
  });

  it('5xx sem código, ou com código que não diz se processou → pode ter saído (nunca "não chegou")', async () => {
    const semCodigo = await emitir(502, { status: 502 });
    expect(semCodigo.error === null ? semCodigo.status === 'situacao_incerta' : semCodigo.error.mayHaveReachedProvider).toBe(true);
    expect((await emitir(504, { codigo: 'AUTORIZADOR_TIMEOUT', status: 504 })).status).toBe('situacao_incerta');
  });

  it('NFS-e: a configuração fiscal fora do ar (lida ANTES do envio) → "não chegou", nunca incerta', async () => {
    for (const falha of [async () => { throw new TypeError('fetch failed'); }, async () => new Response('{}', { status: 500 })]) {
      const adaptador = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:4680', fetch: falha as unknown as typeof fetch });
      await expect(adaptador.issue(ctx, { type: 'nfse_nacional', reference: referencia(), document: documentoV2('nfse_nacional') })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_UNREACHABLE', mayHaveReachedProvider: false });
    }
  });
});

describe('respostas do contrato → o que o DZ23 lê', () => {
  it('evento incerto do pedido atual: o emissor pergunta à autoridade (reconsultar) antes de o DZ23 concluir, sem reenviar', async () => {
    const chamadas: string[] = [];
    const chave = '52261211222333000181550010000000091000000091';
    const evento = { tipo: 'cancelamento', idempotencia: 'canc-b0', estado: 'situacao_incerta', nSeqEvento: 1 };
    const registrado = { ...evento, estado: 'registrado', prova: { tpEvento: '110111', nSeqEvento: '1', nProt: '135260000000091', cStat: '135', dhRegEvento: '2026-12-11T11:00:00-03:00', chave, tpAmb: '2' } };
    const fetchFalso = (async (url: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(String(url));
      chamadas.push(`${init?.method} ${pathname.split('/documentos/')[1]!.slice(32)}`);
      const corpo = pathname.endsWith('/eventos') ? [eventoPublico(evento)] : pathname.endsWith('/reconsultar') ? eventoPublico(registrado) : { ambiente: 'simulacao', prova: { chave, tpAmb: '2' } };
      return new Response(JSON.stringify(corpo), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const adaptador = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:4680', fetch: fetchFalso });
    const ctx = { tenantId: 't-b0', companyId: 'c-b0', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao', credential: { apiKey: API_KEY } } as ProviderContext;
    expect(await adaptador.cancellationEvent(ctx, { type: 'nfe', reference: referencia(), eventKey: 'canc-b0' })).toMatchObject({ status: 'registrado', protocol: '135260000000091' });
    expect(chamadas).toEqual(['GET /eventos', 'POST /eventos/canc-b0/reconsultar', 'GET ']);
  });

  it('idempotência do evento: até 64 posições vai como está; maior vira um resumo fixo (o mesmo pedido, a mesma chave)', () => {
    expect(idempotenciaDoEvento('canc-1')).toBe('canc-1');
    const longa = 'k'.repeat(200);
    expect(idempotenciaDoEvento(longa)).toHaveLength(64);
    expect(idempotenciaDoEvento(longa)).toBe(idempotenciaDoEvento(longa));
    expect(idempotenciaDoEvento(`${longa}x`)).not.toBe(idempotenciaDoEvento(longa));
  });

  it('série: lacunas em faixas viram números; capacidades: só o que o emissor implementou; UF: só quando é uma só', () => {
    expect(serieDoContrato({ serie: 1, lacunas: [{ inicio: 3, fim: 5 }, { inicio: 9, fim: 9 }] })).toMatchObject({ serie: '1', lacunas: [3, 4, 5, 9] });
    const base = { events: ['cancelamento', 'carta_correcao'], voidNumbers: { available: true, until: null }, received: false, contingency: [], pdf: true } as never;
    expect(capacidadeDoContrato({ eventos: [{ tipo: 'cancelamento', implementado: true }, { tipo: 'carta_correcao', implementado: false }], servicos: { inutilizacao: false } }, base)).toMatchObject({ events: ['cancelamento'], voidNumbers: { available: false } });
    const uf = (codigo: string) => ({ 52: 'GO', 35: 'SP' })[codigo];
    expect([ufDaConfiguracao([{ municipio_ibge: '5208707' }, { municipio_ibge: '5201405' }], uf), ufDaConfiguracao([{ municipio_ibge: '5208707' }, { municipio_ibge: '3550308' }], uf), ufDaConfiguracao([], uf)]).toEqual(['GO', undefined, undefined]);
  });
});
