import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { taxOf } from '../shared/src/fiscal-math.js';
import { buildNfgasDocument } from '../api/src/fiscal/gas/index.js';
import { buildNfcomDocument } from '../api/src/fiscal/telecom/nfcom-document.builder.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { nfgasCompleta } from './helpers/open-notas-contrato.js';
import { BARCODE } from './helpers/utility-fixtures.js';

import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * FIX-O15 achado 2c (A7 do M9): NFCom (62) e NFGas (76) de emitente em SP saíam do simulador com a chave começando por
 * 52 (GO). Causa: os compositores não mandavam `ide/cUF` (obrigatório nos dois leiautes: código IBGE da UF do EMITENTE —
 * MOC NFCom 1.00a e MOC NFGas 1.00g, Anexo I, grupo B) e o simulador, sem ele, usava '52' fixo. Dados SINTETICOS.
 */
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- corpo do provedor: forma livre

const SP = { logradouro: 'Rua SINTETICO', numero: '1', complemento: null, bairro: 'Centro', municipioIbge: '3550308', uf: 'SP', cep: '01001000', pais: 'BR' };
const GO = { ...SP, municipioIbge: '5208707', uf: 'GO', cep: '74000000' };
/** JUNCAO-R27-W1: a NFCom só sai de MG, MS, MT e RS; o que chega à chave é provado com elas, e SP e GO seguem na NFGas. */
const RS = { ...SP, municipioIbge: '4314902', uf: 'RS', cep: '90010000' };
const MG = { ...SP, municipioIbge: '3106200', uf: 'MG', cep: '30110000' };
type Address = typeof SP;

function nfcomInput(emitterAddress: Address, cMunFG = emitterAddress.municipioIbge) {
  return {
    calculationId: '9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4', dhEmi: '2026-12-10T12:00:00-03:00',
    emitter: { cnpj: '12345678000195', ie: '110042490114', crt: '3', name: 'Telecom SINTETICA', address: emitterAddress },
    recipient: { document: { tipo: 'cnpj', valor: '11222333000181' }, name: 'Assinante SINTETICO', ie: null, indIEDest: '9', address: emitterAddress },
    cMunFG,
    subscriber: { subscriberCode: 'ASS-001', subscriberType: '3', serviceType: '4', mainTerminal: null, mainTerminalUf: null },
    contract: { number: '41', startDate: '2026-01-01' },
    billing: { competence: '2026-11', dueDate: '2026-11-20', periodStart: '2026-11-01', periodEnd: '2026-11-30', barcode: BARCODE },
    items: [{ itemId: 'int-1', code: 'INTERNET', description: 'Internet SINTETICA', cClass: '0801201', unit: '4', prepaid: false, quantityDec: '1', unitCents: 9990, discountCents: 0 }],
    taxes: {
      ok: true, cfop: '5307', rules: [], warnings: [], engineVersion: 'fiscal-engine:v1', roundingRule: 'nbr5891-half-even-v1',
      items: [{ itemId: 'int-1', baseCents: 9990, icms: { ICMS00: { CST: '00', vBC_cents: 9990, pICMS_ppm: 180000, vICMS_cents: taxOf(9990, 180000) } },
        pis: null, cofins: null, ibsCbs: null, lines: [], reformLines: [] }],
    },
  } as unknown as Parameters<typeof buildNfcomDocument>[0];
}

function nfgasInput(emitterAddress: Address, cMunFG = emitterAddress.municipioIbge) {
  return {
    calculationId: '9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4', dhEmi: '2026-12-10T12:00:00-03:00',
    emitter: { cnpj: '12345678000195', ie: '110042490114', name: 'Distribuidora SINTETICA', address: emitterAddress },
    recipient: { document: { tipo: 'cnpj', valor: '11222333000181' }, name: 'Cliente SINTETICO', ie: null, address: emitterAddress },
    cMunFG, contractNumber: '41',
    unit: { unitCode: 'INST-0001', installationType: '1', consumptionClass: '03', classDescription: null, cClass: '0100101' },
    meter: { equipmentType: '1', meterType: '3', serial: 'MED-SINT-1' },
    reading: { previousReadOn: '2026-10-30', previousDec: '1200.0000', readOn: '2026-11-28', currentDec: '1250.5000', consumptionDec: '50.5000',
      correctionFactorDec: null, nextReadOn: '2026-12-29' },
    billing: { competence: '2026-11', dueDate: '2026-11-20', barcode: BARCODE },
    item: { itemId: 'gas-1', code: 'GASNAT', description: 'Gás SINTETICO', origin: 0, quantityDec: '50.5000', unitCents: 520, discountCents: 0 },
    taxes: {
      ok: true, cfop: '5652', rules: [], warnings: [], engineVersion: 'fiscal-engine:v1', roundingRule: 'nbr5891-half-even-v1',
      items: [{ itemId: 'gas-1', baseCents: 26260, icms: { ICMS00: { CST: '00', vBC_cents: 26260, pICMS_ppm: 120000, vICMS_cents: taxOf(26260, 120000) } },
        pis: null, cofins: null, ibsCbs: { CST: '000', cClassTrib: '000001' }, lines: [], reformLines: [] }],
    },
  } as unknown as Parameters<typeof buildNfgasDocument>[0];
}

const ideOf = (document: unknown) => ((document as Json).documento as Json).ide as Json;

describe('FIX-O15 2c: compositores mandam ide/cUF = UF do emitente', () => {
  it('NFCom de emitente em SP leva cUF 35; em GO, 52', () => {
    expect(ideOf(buildNfcomDocument(nfcomInput(SP)))).toMatchObject({ cUF: '35', mod: '62' });
    expect(ideOf(buildNfcomDocument(nfcomInput(GO)))).toMatchObject({ cUF: '52', mod: '62' });
  });

  it('NFGas de emitente em SP leva cUF 35; em GO, 52', () => {
    expect(ideOf(buildNfgasDocument(nfgasInput(SP)))).toMatchObject({ cUF: '35', mod: '76' });
    expect(ideOf(buildNfgasDocument(nfgasInput(GO)))).toMatchObject({ cUF: '52', mod: '76' });
  });

  it('o cUF é o do EMITENTE, não o do município do fato gerador', () => {
    // Emitente em SP com fato gerador em GO (instalação em outra UF): o leiaute pede a UF do emitente.
    expect(ideOf(buildNfcomDocument(nfcomInput(SP, '5208707'))).cUF).toBe('35');
  });

  it('UF do emitente fora da tabela do IBGE → recusa sem montar (NFCOM_INVALID / GAS_INVALID em ide.cUF)', () => {
    const xx = { ...SP, uf: 'XX' };
    expect(() => buildNfcomDocument(nfcomInput(xx, '3550308'))).toThrow(expect.objectContaining({ code: 'NFCOM_INVALID', details: { field: 'ide.cUF' } }));
    expect(() => buildNfgasDocument(nfgasInput(xx, '3550308'))).toThrow(expect.objectContaining({ code: 'GAS_INVALID', details: { field: 'ide.cUF' } }));
  });
});

describe('FIX-O15 2c: chave sintética do simulador segue a UF do emitente', () => {
  const API_KEY = 'onb-SINTETICO-chave-fix-o15-cuf-0001';
  const EMITTER = '12345678000195';
  let simulator: OpenNotasSimulator;
  let seq = 0;
  const ref = () => `O15CUFSINT${String(++seq).padStart(6, '0')}`.padEnd(32, 'X');

  beforeAll(async () => { simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: API_KEY, cnpj: EMITTER }] }); });
  afterAll(async () => { await simulator.close(); });

  const ctx = (): ProviderContext => ({ tenantId: 'tenant-SINTETICO-o15', companyId: 'company-SINTETICO-o15', establishmentId: 'estab-o15', emitterCnpj: EMITTER,
    environment: 'simulacao', credential: { apiKey: API_KEY, baseUrl: simulator.url } });
  const adapter = () => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
  const issue = async (type: 'nfcom' | 'nfgas', document: unknown) => {
    const outcome = await adapter().issue(ctx(), { type, reference: ref(), document: type === 'nfgas' ? nfgasCompleta(document) : document as Record<string, unknown> });
    expect(outcome.status).toBe('autorizada');
    return outcome.accessKey!;
  };
  const withoutCuf = (document: unknown) => {
    const copy = structuredClone(document) as Json;
    delete copy.documento.ide.cUF;
    return copy;
  };

  it('NFCom de emitente no RS e NFGas de emitente em SP (com o cUF do compositor) saem com a chave da UF (43 e 35)', async () => {
    expect((await issue('nfcom', buildNfcomDocument(nfcomInput(RS)))).slice(0, 2)).toBe('43');
    expect((await issue('nfgas', buildNfgasDocument(nfgasInput(SP)))).slice(0, 2)).toBe('35');
  });

  it('documento sem ide.cUF: a chave usa a UF do endereço do emitente (NFCom: RS → 43, MG → 31; NFGas: SP → 35, GO → 52), não 52 fixo', async () => {
    expect((await issue('nfcom', withoutCuf(buildNfcomDocument(nfcomInput(RS))))).slice(0, 2)).toBe('43');
    expect((await issue('nfgas', withoutCuf(buildNfgasDocument(nfgasInput(SP))))).slice(0, 2)).toBe('35');
    expect((await issue('nfcom', withoutCuf(buildNfcomDocument(nfcomInput(MG))))).slice(0, 2)).toBe('31');
    expect((await issue('nfgas', withoutCuf(buildNfgasDocument(nfgasInput(GO))))).slice(0, 2)).toBe('52');
  });

  it('documento sem ide.cUF e sem município do emitente: recusado antes de sair (R27-B0: o contrato exige o município; antes a chave saía pelo ide.cMunFG)', async () => {
    const document = withoutCuf(buildNfcomDocument(nfcomInput(SP)));
    delete document.emitente.enderEmit.cMun;
    await expect(issue('nfcom', document)).rejects.toMatchObject({ providerCode: 'PEDIDO_INVALIDO', details: expect.arrayContaining([expect.objectContaining({ campo: 'emitente.enderEmit.cMun' })]) });
  });

  it('R27-B0: o contrato não recebe o cUF: a UF da chave é a do endereço do emitente', async () => {
    const document = structuredClone(buildNfcomDocument(nfcomInput(RS))) as Json;
    expect(document.documento.ide.cUF).toBe('43');
    expect((await issue('nfcom', document)).slice(0, 2)).toBe('43');
    // Um cUF que diverge do endereço não muda a chave nem chega ao emissor.
    document.documento.ide.cUF = '41';
    expect((await issue('nfcom', document)).slice(0, 2)).toBe('43');
  });
});
