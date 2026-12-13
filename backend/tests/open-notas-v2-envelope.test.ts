import { afterEach, describe, expect, it, vi } from 'vitest';

import { DOCUMENT_KINDS, ProviderError, type ProviderContext } from '../api/src/fiscal/providers/index.js';
import {
  OPEN_NOTAS_V2_MODELS,
  OPEN_NOTAS_V2_ROUTE,
  OpenNotasV2Adapter,
  OpenNotasV2Error,
  createOpenNotasProvider,
  openNotasConfigIssues,
  parseOpenNotasContract,
  resolveOpenNotasMode,
  toOpenNotasV2,
} from '../api/src/fiscal/providers/open-notas/index.js';
import { CNPJ_SINTETICO, clone, documentoV2 } from './fixtures/open-notas/documentos-v2.js';

/*
 * F4-D3b (REQ-F4-102, ONB-010 a 015): o pedido ao `open_notas_br` leva os tributos JÁ calculados pelo DZ23, em
 * inteiros (centavos `_cents`, partes por milhão `_ppm`) e quantidade em texto (`_dec`). Nenhum float, nenhum segredo,
 * nenhum valor recalculado. Funções puras e fetch falso: sem rede.
 */
const REF = `D3BENVELOPE${'0'.repeat(20)}1`;
const REF_2 = `D3BENVELOPE${'0'.repeat(20)}2`;

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(OpenNotasV2Error);
    return (error as OpenNotasV2Error).providerCode;
  }
  return undefined;
}

/** Todo número do JSON (em qualquer profundidade). */
function numbersIn(value: unknown, path = '$'): Array<{ path: string; value: number }> {
  if (typeof value === 'number') return [{ path, value }];
  if (Array.isArray(value)) return value.flatMap((item, index) => numbersIn(item, `${path}[${index}]`));
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => numbersIn(item, `${path}.${key}`));
  return [];
}

describe('envelope v2 do open_notas_br', () => {
  it('cobre os 11 modelos com motor, cada um com a rota do contrato (ONB-003)', () => {
    expect(Object.keys(OPEN_NOTAS_V2_MODELS).sort()).toEqual([...DOCUMENT_KINDS].sort());
    expect(OPEN_NOTAS_V2_ROUTE).toEqual({
      nfe: 'nfe', nfce: 'nfce', nfse: 'nfse-municipal', nfse_nacional: 'nfse-nacional', cte: 'cte', cteos: 'cteos',
      cte_simplificado: 'cte-simplificado', mdfe: 'mdfe', dce: 'dce', nfcom: 'nfcom', nfgas: 'nfgas',
    });
    for (const type of DOCUMENT_KINDS) expect(OPEN_NOTAS_V2_MODELS[type].model).toBe(type);
  });

  it.each([...DOCUMENT_KINDS])('%s: nenhum campo float no corpo enviado (todo número é inteiro)', (type) => {
    const body = toOpenNotasV2(documentoV2(type), type, { reference: REF, replaces: null, environment: 'simulacao' });
    const numbers = numbersIn(body);
    expect(numbers.length).toBeGreaterThan(0);
    for (const item of numbers) expect(Number.isSafeInteger(item.value), item.path).toBe(true);
    expect(body).toMatchObject({
      referencia: REF, substitui_referencia: null, ambiente: 'simulacao', dhEmi: '2026-12-10T14:30:00-03:00',
      calculo: { id: '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b', motor: 'fiscal-engine:v1', arredondamento: 'nbr5891-half-even-v1' },
    });
    expect(Object.keys(body).sort()).toEqual(['ambiente', 'calculo', 'dhEmi', 'documento', 'emitente', 'referencia', 'substitui_referencia']);
  });

  it('número quebrado em qualquer campo → PEDIDO_INVALIDO (o DZ23 nunca manda float)', () => {
    const doc = clone(documentoV2('nfe'));
    (doc.documento as { det: Array<{ prod: Record<string, unknown> }> }).det[0]!.prod.vProd_cents = 100.5;
    expect(codeOf(() => toOpenNotasV2(doc, 'nfe', { reference: REF, replaces: null, environment: 'simulacao' }))).toBe('PEDIDO_INVALIDO');
  });

  it('dinheiro ou alíquota sem sufixo de unidade → PEDIDO_INVALIDO; _dec só texto decimal; ppm na faixa (MVA até 10.000.000)', () => {
    const base = () => clone(documentoV2('nfe'));
    const icms = (doc: Record<string, unknown>) => (doc.documento as { det: Array<{ imposto: { ICMS: { ICMS00: Record<string, unknown> } } }> }).det[0]!.imposto.ICMS.ICMS00;
    const run = (doc: Record<string, unknown>) => codeOf(() => toOpenNotasV2(doc, 'nfe', { reference: REF, replaces: null, environment: 'simulacao' }));

    const semSufixo = base();
    icms(semSufixo).vICMS = 1700;
    expect(run(semSufixo)).toBe('PEDIDO_INVALIDO');

    const decimalNumerico = base();
    (decimalNumerico.documento as { det: Array<{ prod: Record<string, unknown> }> }).det[0]!.prod.qCom_dec = 1;
    expect(run(decimalNumerico)).toBe('PEDIDO_INVALIDO');

    const ppmAlto = base();
    icms(ppmAlto).pICMS_ppm = 1_000_001;
    expect(run(ppmAlto)).toBe('PEDIDO_INVALIDO');

    const mva = base();
    icms(mva).pMVAST_ppm = 1_500_000;
    expect(run(mva)).toBeUndefined();

    const centavoNegativo = base();
    icms(centavoNegativo).vBC_cents = -1;
    expect(run(centavoNegativo)).toBe('PEDIDO_INVALIDO');
  });

  it('referência de 32 posições [A-Za-z0-9]; substitui_referencia diferente da própria; dhEmi com fuso; calculo.id uuid', () => {
    const doc = documentoV2('nfe');
    expect(codeOf(() => toOpenNotasV2(doc, 'nfe', { reference: 'curta', replaces: null, environment: 'simulacao' }))).toBe('PEDIDO_INVALIDO');
    expect(codeOf(() => toOpenNotasV2(doc, 'nfe', { reference: REF, replaces: REF, environment: 'simulacao' }))).toBe('PEDIDO_INVALIDO');
    expect(toOpenNotasV2(doc, 'nfe', { reference: REF, replaces: REF_2, environment: 'simulacao' }).substitui_referencia).toBe(REF_2);
    const semFuso = clone(doc);
    semFuso.dhEmi = '2026-12-10T14:30:00';
    expect(codeOf(() => toOpenNotasV2(semFuso, 'nfe', { reference: REF, replaces: null, environment: 'simulacao' }))).toBe('PEDIDO_INVALIDO');
    const semCalculo = clone(doc);
    semCalculo.calculo = { id: 'nao-e-uuid' };
    expect(codeOf(() => toOpenNotasV2(semCalculo, 'nfe', { reference: REF, replaces: null, environment: 'simulacao' }))).toBe('PEDIDO_INVALIDO');
  });

  it('vNF da NF-e pela regra W16-10 do MOC 7.0 (frete do item entra no total da nota)', () => {
    const doc = clone(documentoV2('nfe'));
    const documento = doc.documento as { det: Array<{ prod: Record<string, unknown> }>; total: { ICMSTot: Record<string, number> } };
    documento.det[0]!.prod.vFrete_cents = 500;
    documento.total.ICMSTot.vFrete_cents = 500;
    expect(codeOf(() => toOpenNotasV2(doc, 'nfe', { reference: REF, replaces: null, environment: 'simulacao' }))).toBe('TOTAL_DIVERGENTE');
    documento.total.ICMSTot.vNF_cents = 15_550;
    expect(codeOf(() => toOpenNotasV2(doc, 'nfe', { reference: REF, replaces: null, environment: 'simulacao' }))).toBeUndefined();
  });

  it('IBS/CBS: vIBSUF fora de vBC × pIBSUF → TRIBUTO_INCONSISTENTE; grupo com diferimento não é conferido aritmeticamente', () => {
    const doc = clone(documentoV2('nfe'));
    const g = (doc.documento as { det: Array<{ imposto: { IBSCBS: { gIBSCBS: { gIBSUF: Record<string, unknown> } } } }> }).det[0]!.imposto.IBSCBS.gIBSCBS.gIBSUF;
    g.vIBSUF_cents = 11;
    (doc.documento as { total: { IBSCBSTot: { gIBS: { gIBSUF: Record<string, number>; vIBS_cents: number } } } }).total.IBSCBSTot.gIBS.gIBSUF.vIBSUF_cents = 16;
    expect(codeOf(() => toOpenNotasV2(doc, 'nfe', { reference: REF, replaces: null, environment: 'simulacao' }))).toBe('TRIBUTO_INCONSISTENTE');
    g.gDif = { pDif_ppm: 100_000, vDif_cents: 1 };
    expect(codeOf(() => toOpenNotasV2(doc, 'nfe', { reference: REF, replaces: null, environment: 'simulacao' }))).toBeUndefined();
  });

  it('CT-e Simplificado exige tpCTe 5 (NT CT-e 2024.002); MDF-e confere qCTe e qNFe com os documentos', () => {
    const cte = clone(documentoV2('cte_simplificado'));
    (cte.documento as { ide: Record<string, unknown> }).ide.tpCTe = '0';
    expect(codeOf(() => toOpenNotasV2(cte, 'cte_simplificado', { reference: REF, replaces: null, environment: 'simulacao' }))).toBe('PEDIDO_INVALIDO');
    const mdfe = clone(documentoV2('mdfe'));
    (mdfe.documento as { tot: Record<string, unknown> }).tot.qCTe = 2;
    expect(codeOf(() => toOpenNotasV2(mdfe, 'mdfe', { reference: REF, replaces: null, environment: 'simulacao' }))).toBe('TOTAL_DIVERGENTE');
  });

  it('NFS-e: cTribNac e cNBS obrigatórios (PEND-51: o código do serviço vem do DZ23); conferencia_dz23 nunca vai ao provedor', () => {
    const doc = clone(documentoV2('nfse_nacional'));
    const body = toOpenNotasV2(doc, 'nfse_nacional', { reference: REF, replaces: null, environment: 'simulacao' });
    expect(JSON.stringify(body)).not.toContain('conferencia_dz23');
    delete ((doc.documento as { serv: { cServ: Record<string, unknown> } }).serv.cServ).cNBS;
    expect(codeOf(() => toOpenNotasV2(doc, 'nfse_nacional', { reference: REF, replaces: null, environment: 'simulacao' }))).toBe('PEDIDO_INVALIDO');
  });
});

describe('configuração do emissor principal (OPEN_NOTAS_BR_MODE e OPEN_NOTAS_BR_CONTRACT)', () => {
  it('sem modo informado: simulador em desenvolvimento e teste; fora deles none, mesmo com URL (real só declarado); o informado sempre vale', () => {
    expect(resolveOpenNotasMode({ NODE_ENV: 'development' })).toBe('simulador');
    expect(resolveOpenNotasMode({ NODE_ENV: 'test' })).toBe('simulador');
    expect(resolveOpenNotasMode({ NODE_ENV: 'production' })).toBe('none');
    expect(resolveOpenNotasMode({ NODE_ENV: 'production', OPEN_NOTAS_BR_BASE_URL: 'https://open-notas.exemplo.test' })).toBe('none');
    expect(resolveOpenNotasMode({ NODE_ENV: 'staging', OPEN_NOTAS_BR_BASE_URL: 'https://open-notas.exemplo.test' })).toBe('none');
    expect(resolveOpenNotasMode({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'real', OPEN_NOTAS_BR_BASE_URL: 'https://open-notas.exemplo.test' })).toBe('real');
    expect(resolveOpenNotasMode({ NODE_ENV: 'development', OPEN_NOTAS_BR_MODE: 'none' })).toBe('none');
  });

  it('contrato: 2 é o padrão, 1 mantém o piloto; outro valor é erro de configuração', () => {
    expect(parseOpenNotasContract(undefined)).toBe(2);
    expect(parseOpenNotasContract('1')).toBe(1);
    expect(parseOpenNotasContract(2)).toBe(2);
    expect(() => parseOpenNotasContract('3')).toThrow('OPEN_NOTAS_BR_CONTRACT_INVALID');
    expect(openNotasConfigIssues({ NODE_ENV: 'development', OPEN_NOTAS_BR_CONTRACT: '3' })[0]!.message).toMatch(/^OPEN_NOTAS_BR_CONTRACT_INVALID/u);
  });

  it('produção recusa o simulador, informado ou não (NODE_ENV=production OPEN_NOTAS_BR_MODE=simulador falha)', () => {
    expect(openNotasConfigIssues({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'simulador' }).map((issue) => issue.message))
      .toEqual([expect.stringMatching(/^OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION/u)]);
    expect(openNotasConfigIssues({ NODE_ENV: 'production' })).toEqual([]);
    expect(() => createOpenNotasProvider({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'simulador' })).toThrow('OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
    expect(createOpenNotasProvider({ NODE_ENV: 'production' })).toBeNull();
    expect(createOpenNotasProvider({ NODE_ENV: 'test' })).toBeInstanceOf(OpenNotasV2Adapter);
  });
});

describe('nenhum segredo no corpo nem no log', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('campo com cara de segredo no documento → PEDIDO_INVALIDO (CSC, senha, token, PFX nunca saem do DZ23)', () => {
    for (const field of ['csc', 'senha', 'token', 'api_key', 'pfx', 'idToken', 'password']) {
      const doc = clone(documentoV2('nfce'));
      (doc.emitente as Record<string, unknown>)[field] = 'SEGREDO-SINTETICO';
      expect(codeOf(() => toOpenNotasV2(doc, 'nfce', { reference: REF, replaces: null, environment: 'simulacao' })), field).toBe('PEDIDO_INVALIDO');
    }
  });

  it('a chave de API vai só no cabeçalho: nunca no corpo, no raw, na mensagem de erro nem no console', async () => {
    const apiKey = 'onb-SINTETICO-segredo-que-nao-pode-vazar-9999';
    const logs: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      });
    }
    const bodies: string[] = [];
    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''));
      return Response.json({ codigo: 'REGRA_LEIAUTE', status: 422, titulo: 'Regra', mensagem: 'Regra 999 SINTETICA', retryable: false, pode_ter_sido_processada: false }, { status: 422 });
    }) as typeof fetch;
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:4680', fetch: fakeFetch });
    const ctx: ProviderContext = { tenantId: 't', companyId: 'c', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao', credential: { apiKey } };
    let caught: unknown;
    try {
      await adapter.issue(ctx, { type: 'nfe', reference: REF, document: documentoV2('nfe') });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect((caught as OpenNotasV2Error).providerCode).toBe('REGRA_LEIAUTE');
    expect(JSON.stringify(caught)).not.toContain(apiKey);
    expect(String((caught as Error).message)).not.toContain(apiKey);
    expect(bodies.length).toBe(1);
    expect(bodies.join('')).not.toContain(apiKey);
    expect(logs.join('\n')).not.toContain(apiKey);
  });
});
