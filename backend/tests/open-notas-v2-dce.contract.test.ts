import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ProviderError, isLegallyValid } from '../api/src/fiscal/providers/index.js';
import { OpenNotasV2Adapter, OpenNotasV2Error, toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/index.js';
import { OPEN_NOTAS_V2_MODELS } from '../api/src/fiscal/providers/open-notas/v2/models/index.js';
import { buildDceDocument } from '../api/src/fiscal/dce/dce-document.builder.js';
import { FISCAL_MODEL_INFO } from '../shared/src/fiscal-document-models.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { MODELOS_SIMULADOS } from '../scripts/simuladores/open-notas/modelos/index.js';
import { DCE_ISSUER_CNPJ, documentInput, resolved } from './helpers/dce-fixtures.js';
import { corpoPublico } from './helpers/open-notas-contrato.js';

import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * F4-M4 (REQ-F4-111): contrato do adaptador v2 do open_notas_br com o modelo `dce` COMPLETO (leiaute do Manual DC-e Anexo I
 * e NT 2024.001 v1.40) contra o simulador local na porta 4680. Corpo montado pelo construtor da M4 (`buildDceDocument`);
 * nenhuma rede real. Dados SINTETICOS.
 */
const API_KEY = 'onb-SINTETICO-chave-dce-m4-0001';
/** R27-B0: o contrato publicado exige o NCM em todo item (a fixture tem um item sem ele, que é recusado: teste próprio). */
const comNcm = () => buildDceDocument(documentInput({ items: resolved().items.map((item) => ({ ...item, ncm: item.ncm ?? '69120000' })) }));
let seq = 0;
const ref = (suffix = ''): string => {
  seq += 1;
  const base = `M4DCESINT${String(seq).padStart(6, '0')}`;
  return `${base}${'X'.repeat(32 - base.length - suffix.length)}${suffix}`;
};

describe('F4-M4: contrato v2 da DC-e (modelo 99) contra o simulador 4680', () => {
  let simulator: OpenNotasSimulator;

  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: API_KEY, cnpj: DCE_ISSUER_CNPJ }], slowDelayMs: 500 });
  });

  afterAll(async () => {
    await simulator.close();
  });

  const adapter = () => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
  const ctx = (): ProviderContext => ({
    tenantId: 'tenant-sintetico', companyId: 'empresa-m4', establishmentId: 'estab-m4', emitterCnpj: DCE_ISSUER_CNPJ,
    environment: 'simulacao', credential: { apiKey: API_KEY },
  });
  const lastPost = () => simulator.requests.filter((item) => item.method === 'POST' && item.path === '/v2/dce/documentos').at(-1);

  it('DC-e autorizada tem chave modelo 99 e DACE com a faixa de simulação', async () => {
    const reference = ref();
    const outcome = await adapter().issue(ctx(), { type: 'dce', reference, document: comNcm() });
    expect(outcome.status).toBe('autorizada');
    expect(outcome.environment).toBe('simulacao');
    expect(outcome.authority).toBe('simulador');
    expect(isLegallyValid(outcome)).toBe(false);
    const info = FISCAL_MODEL_INFO.dce;
    expect(info.accessKeyModel).toBe('99');
    expect(outcome.accessKey).toMatch(/^\d{6}[0-9A-Z]{14}\d{24}$/u);
    expect(outcome.accessKey!.slice(20, 22)).toBe('99');
    // Protocolo de 16 dígitos (cStat 100), começando por 9 no simulador.
    expect(outcome.protocol).toMatch(/^9\d{15}$/u);
    expect((outcome.raw as { prova?: { cStat?: string } }).prova?.cStat).toBe('100');

    const pdf = Buffer.from(await adapter().downloadPdf(ctx(), { type: 'dce', reference })).toString('latin1');
    expect(pdf.startsWith('%PDF-')).toBe(true);
    expect(pdf).toContain('DACE');
    expect(pdf).toContain('SIMULA');
    expect(pdf).toContain('SEM VALOR FISCAL');
    const xml = Buffer.from(await adapter().downloadXml(ctx(), { type: 'dce', reference })).toString('utf8');
    expect(xml).toContain('<dceProc');
  });

  it('o corpo enviado ao /v2/dce/documentos não tem grupo de tributo e leva centavos inteiros', async () => {
    await adapter().issue(ctx(), { type: 'dce', reference: ref(), document: comNcm() });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo do provedor: forma livre, conferida campo a campo
    const body = lastPost()!.body as { documento: Record<string, any>; calculo: Record<string, unknown>; emissor: Record<string, unknown> };
    expect(body.calculo).toMatchObject({ motor: 'fiscal-engine:v1', arredondamento: 'nbr5891-half-even-v1' });
    expect(body.emissor).toMatchObject({ tipo: 'marketplace', CNPJ: DCE_ISSUER_CNPJ });
    expect(body.documento.total).toEqual({ vDC_cents: 7666 });
    expect(body.documento.det[1].prod).toMatchObject({ qCom_dec: '0.5000', vUnCom_dec: '33.33', vProd_cents: 1666 });
    expect(JSON.stringify(body)).not.toMatch(/"(imposto|ICMS|PIS|COFINS|vTotTrib)"/u);
    expect(JSON.stringify(body)).not.toMatch(/"(vProd|vUnCom|vDC|qCom)":/u);
  });

  it('R27-B0: item sem NCM → recusado antes de sair, dizendo qual item (o contrato do emissor exige)', async () => {
    const before = simulator.requests.length;
    await expect(adapter().issue(ctx(), { type: 'dce', reference: ref(), document: buildDceDocument(documentInput()) }))
      .rejects.toMatchObject({ providerCode: 'PEDIDO_INVALIDO', details: [expect.objectContaining({ campo: 'documento.det[1].prod.NCM' })] });
    expect(simulator.requests.length).toBe(before);
  });

  it('total diferente da soma dos itens → TOTAL_DIVERGENTE antes de sair (W16-20), e o simulador também recusa (422) sem transmitir', async () => {
    const wrong = JSON.parse(JSON.stringify(buildDceDocument(documentInput()))) as { documento: { total: { vDC_cents: number } } };
    wrong.documento.total.vDC_cents = 7667;
    const failure = await adapter().issue(ctx(), { type: 'dce', reference: ref(), document: wrong }).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(OpenNotasV2Error);
    expect((failure as OpenNotasV2Error).providerCode).toBe('TOTAL_DIVERGENTE');
    expect(() => OPEN_NOTAS_V2_MODELS.dce.assertTotals(wrong)).toThrow(OpenNotasV2Error);

    const before = simulator.transmissions;
    const direct = ref();
    const corpo = corpoPublico(toOpenNotasV2(comNcm(), 'dce', { reference: direct, replaces: null, environment: 'simulacao' }), 'dce');
    corpo.documento.total.vDC_cents = 7667;
    const response = await fetch(`${simulator.url}/v2/dce/documentos`, {
      method: 'POST', headers: { 'x-api-key': API_KEY, 'content-type': 'application/json', 'idempotency-key': direct },
      body: JSON.stringify(corpo),
    });
    expect(response.status).toBe(422);
    expect(((await response.json()) as { codigo?: string }).codigo).toBe('TOTAL_DIVERGENTE');
    expect(simulator.transmissions).toBe(before);
  });

  it('faltou remetente (emit, A-06), destinatário, itens, total ou transporte → pedido recusado antes de sair (obrigatórios do Anexo I)', async () => {
    for (const path of ['emit', 'dest', 'det', 'total', 'transp'] as const) {
      const partial = JSON.parse(JSON.stringify(buildDceDocument(documentInput()))) as { documento: Record<string, unknown> };
      delete partial.documento[path];
      const failure = await adapter().issue(ctx(), { type: 'dce', reference: ref(), document: partial }).then(() => null, (error: unknown) => error);
      expect(failure, path).toBeInstanceOf(ProviderError);
      expect((failure as OpenNotasV2Error).providerCode, path).toBe('PEDIDO_INVALIDO');
    }
  });

  it.each([
    ['vazio', {}],
    ['texto', 'SINTETICO'],
    ['lista', []],
    ['sem CNPJ/CPF', 'sem-documento'],
    ['CNPJ e CPF juntos', 'dois-documentos'],
    ['sem xNome', 'sem-nome'],
    ['sem enderEmit', 'sem-endereco'],
    ['enderEmit sem CEP', 'sem-cep'],
  ] as const)('C13: remetente (emit) %s → PEDIDO_INVALIDO antes de sair (grupo C do Anexo I)', (_label, variant) => {
    const doc = JSON.parse(JSON.stringify(buildDceDocument(documentInput()))) as { documento: Record<string, unknown> };
    const emit = doc.documento.emit as Record<string, unknown>;
    const ender = emit.enderEmit as Record<string, unknown>;
    if (typeof variant !== 'string' || variant === 'SINTETICO') doc.documento.emit = variant;
    else if (variant === 'sem-documento') { delete emit.CNPJ; delete emit.CPF; }
    else if (variant === 'dois-documentos') { emit.CNPJ = DCE_ISSUER_CNPJ; emit.CPF = '52998224725'; }
    else if (variant === 'sem-nome') delete emit.xNome;
    else if (variant === 'sem-endereco') delete emit.enderEmit;
    else if (variant === 'sem-cep') delete ender.CEP;
    let failure: unknown = null;
    try { OPEN_NOTAS_V2_MODELS.dce.build(doc); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(OpenNotasV2Error);
    expect((failure as OpenNotasV2Error).providerCode).toBe('PEDIDO_INVALIDO');
    expect(JSON.stringify((failure as OpenNotasV2Error).details)).toContain('emit');
  });

  it.each([['vazio', {}], ['texto', 'SINTETICO'], ['sem xNome', 'sem-nome'], ['sem identificação', 'sem-documento']] as const)(
    'C13 (varredura, grupo E): destinatário (dest) %s → PEDIDO_INVALIDO antes de sair', (_label, variant) => {
      const doc = JSON.parse(JSON.stringify(buildDceDocument(documentInput()))) as { documento: Record<string, unknown> };
      const dest = doc.documento.dest as Record<string, unknown>;
      if (typeof variant !== 'string' || variant === 'SINTETICO') doc.documento.dest = variant;
      else if (variant === 'sem-nome') delete dest.xNome;
      else { delete dest.CPF; delete dest.CNPJ; }
      let failure: unknown = null;
      try { OPEN_NOTAS_V2_MODELS.dce.build(doc); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(OpenNotasV2Error);
      expect((failure as OpenNotasV2Error).providerCode).toBe('PEDIDO_INVALIDO');
      expect(JSON.stringify((failure as OpenNotasV2Error).details)).toContain('dest');
    });

  it('C13: remetente completo (CPF ou CNPJ) passa na conferência do grupo C', () => {
    const doc = buildDceDocument(documentInput());
    expect(() => OPEN_NOTAS_V2_MODELS.dce.build(doc)).not.toThrow();
  });

  it('o simulador declara a DC-e como o contrato: chave 44 modelo 99, protocolo de 16 dígitos, DACE, sem inutilização, contingência offline', () => {
    const dce = MODELOS_SIMULADOS.find((item) => item.tipo === 'dce')!;
    expect(dce).toMatchObject({ mod: '99', digitosProtocolo: 16, cStatAutorizado: '100', representacao: 'DACE', servicosDeNumero: false });
    expect(dce.conferencias).toMatchObject({ itens: 'documento.det', somas: [['documento.total.vDC_cents', 'prod.vProd_cents']] });
    expect(OPEN_NOTAS_V2_MODELS.dce.spec.sums).toContainEqual({ total: 'total.vDC_cents', item: 'prod.vProd_cents' });
  });
});
