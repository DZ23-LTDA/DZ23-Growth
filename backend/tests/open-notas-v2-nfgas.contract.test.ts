import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { isValidAccessKey } from '../shared/src/fiscal-keys.js';
import { isLegallyValid } from '../api/src/fiscal/providers/index.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { nfgas as modeloSimulado } from '../scripts/simuladores/open-notas/modelos/nfgas.js';
import { BARCODE, gasHarness } from './helpers/utility-fixtures.js';

import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * F4-M6 (REQ-F4-113): contrato da NFGas — ciclo do contrato + leitura do medidor → enriquecedor e compositor da M6 →
 * adaptador v2 do open_notas_br → simulador 4680 (campos obrigatórios do MOC NFGas 1.00g Anexo I e as regras 520/521 do
 * medidor). Simulação marcada; dados SINTETICOS; nenhuma rede real.
 */
const API_KEY = 'onb-SINTETICO-chave-m6-nfgas-0001';
const EMITTER = '12345678000195';
const SCOPE = { tenantId: 'tenant-SINTETICO-m6c', companyId: 'company-SINTETICO-m6c-A' };
let simulator: OpenNotasSimulator;
let seq = 0;
const ref = () => `M6NFGASSINT${String(++seq).padStart(6, '0')}`.padEnd(32, 'X');

beforeAll(async () => { simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: API_KEY, cnpj: EMITTER }] }); });
afterAll(async () => { await simulator.close(); });

const ctx = (): ProviderContext => ({ tenantId: SCOPE.tenantId, companyId: SCOPE.companyId, establishmentId: 'estab-m6', emitterCnpj: EMITTER,
  environment: 'simulacao', credential: { apiKey: API_KEY, baseUrl: simulator.url } });
const adapter = () => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });

async function composed() {
  const h = await gasHarness(SCOPE);
  const cycle = await h.cycle('2026-11', '50.5');
  const unit = h.repository.seedUnit(SCOPE, { contractId: cycle.contract.id, productId: h.gas.id, unitCode: 'INST-0001', installationType: '1',
    consumptionClass: '03', classDescription: null, serviceAddressCityIbge: '3550308', cClass: '0100101', meter: { equipmentType: '1', meterType: '3', serial: 'MED-SINT-1' } });
  h.repository.seedReading(SCOPE, { unitId: unit.id, previousReadOn: '2026-10-30', previousDec: '1200.0000', readOn: '2026-11-28', currentDec: '1250.5000',
    correctionFactorDec: null, nextReadOn: '2026-12-29' });
  h.repository.seedBillingCode(SCOPE, cycle.sale.id, BARCODE);
  return h.compose(cycle.origin);
}

describe('contrato v2: NFGas contra o simulador 4680', () => {
  it('NFGas autorizada com chave modelo 76', async () => {
    const composition = await composed();
    const outcome = await adapter().issue(ctx(), { type: 'nfgas', reference: ref(), document: composition.document });
    expect(outcome.status).toBe('autorizada');
    expect(outcome).toMatchObject({ environment: 'simulacao', authority: 'simulador' });
    expect(isLegallyValid(outcome)).toBe(false);
    expect(isValidAccessKey(outcome.accessKey!)).toBe(true);
    expect(outcome.accessKey!.slice(20, 22)).toBe('76');
    expect(outcome.protocol).toMatch(/^9\d{15}$/u);
    const post = simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v2/nfgas/documentos').at(-1);
    expect((post?.body as { documento: Record<string, unknown> }).documento).toMatchObject({ gMed: [{ tpEqp: '1', tpMedidor: '3' }] });
  });

  it('o simulador confere a regra 520 (medidor sem tpMedidor) e os campos obrigatórios do leiaute', async () => {
    const composition = await composed();
    const document = structuredClone(composition.document) as { documento: { gMed: Array<Record<string, unknown>> } };
    delete document.documento.gMed[0]!.tpMedidor;
    const referencia = ref();
    const response = await fetch(`${simulator.url}/v2/nfgas/documentos`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': API_KEY, 'idempotency-key': referencia },
      body: JSON.stringify({ referencia, substitui_referencia: null, ambiente: 'simulacao', calculo: { id: '9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4', motor: 'fiscal-engine:v1',
        arredondamento: 'nbr5891-half-even-v1' }, dhEmi: '2026-12-10T12:00:00-03:00', emitente: { CNPJ: EMITTER }, documento: document.documento }),
    });
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toContain('tpMedidor');
    expect(modeloSimulado.conferencias.obrigatoriosPorItem).toEqual(expect.arrayContaining(['prod.cClass', 'imposto.orig', 'imposto.IBSCBS']));
  });
});
