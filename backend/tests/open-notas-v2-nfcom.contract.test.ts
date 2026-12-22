import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { isValidAccessKey } from '../shared/src/fiscal-keys.js';
import { isLegallyValid } from '../api/src/fiscal/providers/index.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { RecusaDeFormato } from '../scripts/simuladores/open-notas/envelope.js';
import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/index.js';
import { corpoPublico, semCampo, simuladorConfere } from './helpers/open-notas-contrato.js';
import { telecomHarness } from './helpers/utility-fixtures.js';

import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * F4-M5 (REQ-F4-112): contrato da NFCom — ciclo do contrato → enriquecedor e compositor da M5 → adaptador v2 do
 * open_notas_br → simulador 4680 (campos obrigatórios do MOC NFCom 1.00a Anexo I). Simulação: ambiente `simulacao`,
 * autoridade `simulador`, nunca nota válida. Dados SINTETICOS; nenhuma rede real.
 */
const API_KEY = 'onb-SINTETICO-chave-m5-nfcom-0001';
const EMITTER = '12345678000195';
const SCOPE = { tenantId: 'tenant-SINTETICO-m5c', companyId: 'company-SINTETICO-m5c-A' };
let simulator: OpenNotasSimulator;
let seq = 0;
const ref = () => `M5NFCOMSINT${String(++seq).padStart(6, '0')}`.padEnd(32, 'X');

beforeAll(async () => { simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: API_KEY, cnpj: EMITTER }] }); });
afterAll(async () => { await simulator.close(); });

const ctx = (): ProviderContext => ({ tenantId: SCOPE.tenantId, companyId: SCOPE.companyId, establishmentId: 'estab-m5', emitterCnpj: EMITTER,
  environment: 'simulacao', credential: { apiKey: API_KEY, baseUrl: simulator.url } });
const adapter = () => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });

/** O harness é de São Paulo, onde o emissor de verdade não emite NFCom: o mesmo documento com o emitente em Porto Alegre. */
function noRs(document: unknown): Record<string, unknown> {
  const copy = structuredClone(document) as { emitente: { enderEmit: Record<string, unknown> } };
  Object.assign(copy.emitente.enderEmit, { cMun: '4314902', xMun: 'Porto Alegre', UF: 'RS' });
  return copy;
}

describe('contrato v2: NFCom contra o simulador 4680', () => {
  it('JUNCAO-R27-W1: emitente de São Paulo é recusado, como no emissor de verdade (a fonte oficial não diz quem autoriza)', async () => {
    const h = await telecomHarness(SCOPE);
    const cycle = await h.cycle('2026-10', [{ itemId: h.internet.id, quantity: '1', unitPriceCents: 9990 }]);
    h.setup(cycle);
    const { document } = await h.compose(cycle.origin);
    await expect(adapter().issue(ctx(), { type: 'nfcom', reference: ref(), document })).rejects.toMatchObject({
      code: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', providerCode: 'CAPACIDADE_INDISPONIVEL', message: expect.stringContaining('não diz qual autorizador atende') });
  });

  it('NFCom autorizada com chave modelo 62', async () => {
    const h = await telecomHarness(SCOPE);
    const cycle = await h.cycle('2026-11', [{ itemId: h.internet.id, quantity: '1', unitPriceCents: 9990 }, { itemId: h.roteador.id, quantity: '1', unitPriceCents: 1500 }]);
    h.setup(cycle);
    const composition = await h.compose(cycle.origin);
    const outcome = await adapter().issue(ctx(), { type: 'nfcom', reference: ref(), document: noRs(composition.document) });
    expect(outcome.status).toBe('autorizada');
    expect(outcome).toMatchObject({ environment: 'simulacao', authority: 'simulador' });
    expect(isLegallyValid(outcome)).toBe(false);
    expect(isValidAccessKey(outcome.accessKey!)).toBe(true);
    expect(outcome.accessKey!.slice(20, 22)).toBe('62');
    expect(outcome.protocol).toMatch(/^9\d{15}$/u);
    const post = simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v2/nfcom/documentos').at(-1);
    const body = post?.body as { documento: Record<string, unknown> };
    expect(body.documento).toMatchObject({ assinante: { iCodAssinante: 'ASS-001' }, gFat: { CompetFat: '202611' } });
    expect(JSON.stringify(body)).not.toMatch(/"(vProd|vNF|pICMS|vICMS)":/u);
  });

  it('o simulador recusa a NFCom sem o grupo do assinante (campo obrigatório do leiaute)', async () => {
    const h = await telecomHarness(SCOPE);
    const cycle = await h.cycle('2026-12', [{ itemId: h.internet.id, quantity: '1', unitPriceCents: 9990 }]);
    h.setup(cycle);
    const composition = await h.compose(cycle.origin);
    const document = structuredClone(composition.document) as { documento: Record<string, unknown> };
    delete document.documento.assinante;
    const error = await adapter().issue(ctx(), { type: 'nfcom', reference: ref(), document }).then(() => null, (failure: { code?: string; message?: string }) => failure);
    expect(error).not.toBeNull();
    // R27-B0: quem exige é o contrato publicado, no corpo público.
    const corpo = corpoPublico(toOpenNotasV2(composition.document, 'nfcom', { reference: ref(), replaces: null, environment: 'simulacao' }), 'nfcom');
    expect(() => simuladorConfere(corpo, 'nfcom')).not.toThrow();
    for (const campo of ['documento.assinante.iCodAssinante', 'documento.assinante.tpAssinante', 'documento.assinante.tpServUtil', 'documento.det.0.prod.cClass', 'documento.det.0.prod.uMed', 'documento.det.0.prod.qFaturada_dec']) {
      expect(() => simuladorConfere(semCampo(corpo, campo), 'nfcom'), campo).toThrow(RecusaDeFormato);
    }
  });
});
