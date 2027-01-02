import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ctribnacOf } from '../api/src/fiscal/origins/origin-mapping.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/v2/client.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { SINTETICO_CONNECTION_REF } from './helpers/fiscal-issuance-fakes.js';
import { configFiscal } from './helpers/open-notas-contrato.js';
import { NFSE_RULE, matrizSintetica, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { FiscalProviderResolver } from '../api/src/fiscal/issuance/index.js';
import type { FiscalProviderClientV2, ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * F4 (tradutor, ONB-T10): o código de tributação nacional (cTribNac) sai do CADASTRO do serviço e chega à DPS do
 * open_notas_br (serv.cServ.cTribNac), sem entrar no cálculo (`previewHash` igual com e sem o código). Venda de serviço
 * confirmada → prévia → emissão com o compositor REAL e o adaptador REAL contra o simulador endurecido. SINTETICO.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-ctrib', companyId: 'company-SINTETICO-ctrib' };
const CNPJ_MATRIZ = '12345678000195';
const ONB_KEY = 'onb-SINTETICO-chave-ctribnac-e2e-01';

function resolverFor(client: FiscalProviderClientV2): FiscalProviderResolver {
  const context = (establishmentId: string): ProviderContext => ({
    ...SCOPE, establishmentId, emitterCnpj: CNPJ_MATRIZ, environment: 'simulacao', credential: { apiKey: ONB_KEY, connectionRef: SINTETICO_CONNECTION_REF },
  });
  return {
    async forIssue(_scope: unknown, input: { establishmentId: string }) {
      return { client, providerId: client.id, environment: 'simulacao', context: context(input.establishmentId) };
    },
    async forDocument(_scope: unknown, doc: { establishmentId: string }) {
      return { client, providerId: client.id, environment: 'simulacao', context: context(doc.establishmentId) };
    },
  } as unknown as FiscalProviderResolver;
}

describe('cTribNac do cadastro do serviço até a DPS (open_notas_br v2, simulador endurecido)', () => {
  let simulator: OpenNotasSimulator;
  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: ONB_KEY, cnpj: CNPJ_MATRIZ, configFiscal: configFiscal('3550308', false).map((config) => ({ ...config, aliquota_iss: '0.0500' })) as never }] });
  });
  afterAll(async () => {
    await simulator.close();
  });

  it('serviço com LC 116, NBS e cTribNac: o código não entra no previewHash e chega ao emissor, com PIS e COFINS', async () => {
    const h = await salesFiscalHarness(SCOPE, { providers: resolverFor(new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url })) });
    h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, stateRegistration: '110042490114', stateRegistrationUf: 'SP' }));
    const servico = await h.catalog.transaction((tx) => h.catalog.create(tx, SCOPE, {
      type: 'servico', format: 'simples', name: 'Suporte remoto SINTETICO', sku: 'SUP-REM', unit: 'H', salePriceCents: 150000,
      fiscal: { serviceCodeLc116: '01.07', nbs: '115013000' },
    }, 'user-dono'));
    const sale = await h.sale([{ itemId: servico.id, quantity: '1', unitPriceCents: 150000 }], { ruleId: NFSE_RULE });
    const origin = { kind: 'venda' as const, id: sale.id };
    const before = await h.service.preview(h.actor(), origin, { type: 'nfse_nacional' });
    // O código entra no cadastro DEPOIS da prévia: a mesma prévia emite (o cTribNac não é cálculo).
    await h.catalog.transaction((tx) => h.catalog.update(tx, SCOPE, servico.id, { fiscal: { serviceCodeLc116: '01.07', nbs: '115013000', cTribNac: '010701' } },
      'user-dono'));
    const after = await h.service.preview(h.actor(), origin, { type: 'nfse_nacional' });
    expect(after.previewHash).toBe(before.previewHash);
    const issued = await h.service.issue(h.actor(), origin, { type: 'nfse_nacional', previewHash: before.previewHash, idempotencyKey: 'chave-ctribnac-e2e-SINTETICO-01' });
    // A empresa do cenário é do Lucro Presumido: a NFS-e leva PIS e COFINS no pedido.
    expect(issued.document).toMatchObject({ type: 'nfse_nacional', status: 'autorizada' });
    const pedido = simulator.requests.find((request) => request.method === 'POST' && request.path.startsWith('/v2/nfse'))!;
    expect(pedido.body).toMatchObject({ documento: { serv: { cServ: { cTribNac: '010701', cNBS: '115013000' } }, valores: { trib: { tribFed: { piscofins: {} } } } } });
  });

  it('serviço sem cTribNac no cadastro: a NFS-e pelo open_notas_br continua recusada antes de sair, com o motivo e onde completar', async () => {
    const h = await salesFiscalHarness(SCOPE, { providers: resolverFor(new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url })) });
    h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, stateRegistration: '110042490114', stateRegistrationUf: 'SP' }));
    const servico = await h.catalog.transaction((tx) => h.catalog.create(tx, SCOPE, {
      type: 'servico', format: 'simples', name: 'Suporte sem código SINTETICO', sku: 'SUP-SEM', unit: 'H', salePriceCents: 150000,
      fiscal: { serviceCodeLc116: '01.07', nbs: '115013000' },
    }, 'user-dono'));
    const sale = await h.sale([{ itemId: servico.id, quantity: '1', unitPriceCents: 150000 }], { ruleId: NFSE_RULE });
    const origin = { kind: 'venda' as const, id: sale.id };
    const { previewHash } = await h.service.preview(h.actor(), origin, { type: 'nfse_nacional' });
    const posts = simulator.requests.filter((request) => request.method === 'POST').length;
    const issued = await h.service.issue(h.actor(), origin, { type: 'nfse_nacional', previewHash, idempotencyKey: 'chave-ctribnac-e2e-SINTETICO-02' });
    expect(issued.document).toMatchObject({ status: 'erro_envio', rejection: { message: expect.stringContaining('cadastro do serviço') } });
    expect(simulator.requests.filter((request) => request.method === 'POST')).toHaveLength(posts);
  });

  it('ctribnacOf: só o código de 6 dígitos de um serviço (com ou sem máscara); produto ou formato errado → null', () => {
    expect(ctribnacOf({ type: 'servico', fiscal: { cTribNac: '01.07.01' } })).toBe('010701');
    expect(ctribnacOf({ type: 'servico', fiscal: { cTribNac: '010701' } })).toBe('010701');
    expect(ctribnacOf({ type: 'servico', fiscal: {} })).toBeNull();
    expect(ctribnacOf({ type: 'produto', fiscal: { cTribNac: '010701' } })).toBeNull();
    expect(ctribnacOf({ type: 'servico', fiscal: { cTribNac: '10701' } })).toBeNull();
    expect(ctribnacOf(null)).toBeNull();
  });
});
