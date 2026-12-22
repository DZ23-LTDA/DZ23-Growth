import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFiscalProviderRouter } from '../api/src/fiscal/providers/router.js';
import { establishmentsFromBackend } from '../api/src/fiscal/providers/routing-sources.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { problemasDoPedido } from '../scripts/simuladores/open-notas/contrato/validar.js';
import { CNPJ_SINTETICO, documentoV2 } from './fixtures/open-notas/documentos-v2.js';
import { SINTETICO_EST, calculations, fakeComposer, fakeOrigins, fakeQuota } from './helpers/fiscal-issuance-fakes.js';

import type { FiscalProviderRouterDeps } from '../api/src/fiscal/providers/router.js';

/*
 * R27-B0, junções: pelo roteador de verdade, o RNTRC e a UF do cadastro do estabelecimento chegam ao open_notas_br, e o dado sem campo no
 * emissor aparece na linha do tempo da nota. Dados SINTETICOS; simulador local.
 */
const KEY = 'onb-SINTETICO-chave-juncoes-b0-01';
const SCOPE = { tenantId: 'tenant-SINTETICO-b0', companyId: 'company-SINTETICO-b0' };

describe('R27-B0: junções', () => {
  let simulator: OpenNotasSimulator;
  beforeAll(async () => { simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: KEY, cnpj: CNPJ_SINTETICO, configFiscal: [] }] }); });
  afterAll(async () => { await simulator.close(); });

  const router = (rntrc: string | null) => {
    const row = { id: SINTETICO_EST, cnpj: CNPJ_SINTETICO, active: true, isHeadOffice: true, timeZone: 'America/Sao_Paulo', uf: 'GO' };
    const client = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
    return createFiscalProviderRouter({
      providers: { get: () => client, isSimulator: () => true } as unknown as FiscalProviderRouterDeps['providers'],
      connections: { credential: async () => ({ apiKey: KEY, baseUrl: simulator.url }) },
      establishments: establishmentsFromBackend({ transaction: async (_scope, work) => work(null), repository: { find: async () => row, list: async () => [row] } }),
      profiles: { current: async () => null },
      carrier: { rntrc: async () => rntrc },
    });
  };
  const semRntrc = () => {
    const doc = documentoV2('cte') as { documento: { infCTeNorm: { infModal: unknown } } } & Record<string, unknown>;
    doc.documento.infCTeNorm.infModal = { rodo: {} };
    return doc;
  };

  it('CT-e: o RNTRC do cadastro vai no pedido; sem cadastro, a nota é recusada antes de sair', async () => {
    const com = await router('87654321').forIssue(SCOPE, { type: 'cte', establishmentId: SINTETICO_EST, cityIbge: null });
    expect((await com.client.issue(com.context, { type: 'cte', reference: 'B0JUNCAO'.padEnd(32, '1'), document: semRntrc() })).status).toBe('autorizada');
    expect(simulator.requests.at(-1)!.body).toMatchObject({ rntrc: '87654321' });
    const sem = await router(null).forIssue(SCOPE, { type: 'cte', establishmentId: SINTETICO_EST, cityIbge: null });
    await expect(sem.client.issue(sem.context, { type: 'cte', reference: 'B0JUNCAO'.padEnd(32, '2'), document: semRntrc() })).rejects.toThrow(/RNTRC/u);
    // Modelo que não é de transporte não lê o cadastro do transportador.
    const nfe = await router('87654321').forIssue(SCOPE, { type: 'nfe', establishmentId: SINTETICO_EST, cityIbge: null });
    expect(nfe.context.credential.registrations).toBeUndefined();
  });

  it('inutilização: a UF do cadastro basta, sem configuração fiscal no emissor', async () => {
    const { client, context } = await router(null).forIssue(SCOPE, { type: 'nfe', establishmentId: SINTETICO_EST, cityIbge: null });
    expect(context.emitterUf).toBe('GO');
    expect((await client.voidNumbers(context, { model: '55', series: '1', from: 900, to: 901, justification: 'Numeração SINTETICA pulada' })).status).toBe('registrado');
    expect(simulator.requests.at(-1)!.body).toMatchObject({ uf: 'GO' });
  });

  // FIX-R27-W1: o contrato responde a mesma referência com o mesmo resultado (corpo igual) ou 409 (corpo diferente), para sempre.
  it('inutilização: repetir o MESMO pedido leva a mesma referência; pedido NOVO da mesma faixa (o anterior foi recusado) leva outra e não bate em 409', async () => {
    const { client, context } = await router(null).forIssue(SCOPE, { type: 'nfe', establishmentId: SINTETICO_EST, cityIbge: null });
    const range = { model: '55' as const, series: '2', from: 10, to: 11 };
    const reference = () => (simulator.requests.at(-1)!.body as { referencia: string }).referencia;
    const first = await client.voidNumbers(context, { ...range, justification: 'Numeração SINTETICA pulada', requestKey: 'pedido-1' });
    const original = reference();
    const repeated = await client.voidNumbers(context, { ...range, justification: 'Numeração SINTETICA pulada', requestKey: 'pedido-1' });
    expect(reference()).toBe(original);
    expect(repeated.protocol).toBe(first.protocol);
    expect((await client.voidNumbers(context, { ...range, justification: 'Justificativa SINTETICA corrigida', requestKey: 'pedido-2' })).status).toBe('registrado');
    expect(reference()).not.toBe(original);
  });

  it('inutilização: o corpo que o DZ23 mandava antes da R27-B0 é recusado pelo contrato, então nenhum pedido antigo pode se repetir com a chave nova', () => {
    const before = { idempotencia: 'inut-SINTETICO', serie: '1', numero_inicial: 900, numero_final: 901, justificativa: 'Numeração SINTETICA pulada' };
    expect(problemasDoPedido('POST', '/v2/nfe/inutilizacoes', before).length).toBeGreaterThan(0);
  });

  it('dado sem campo no emissor aparece na linha do tempo da emissão', async () => {
    const composer = fakeComposer();
    const issuance = new FiscalIssuanceService({
      backend: inMemoryFiscalIssuanceBackend(), origins: fakeOrigins(), calculations: calculations(), quota: fakeQuota(), providers: router('87654321'), clock: { now: () => new Date('2026-12-10T15:00:00.000Z') },
      composer: { compose: async (tx, input) => ({ ...await composer.compose(tx, input), document: documentoV2('mdfe') }) } as typeof composer,
    });
    const actor = { ...SCOPE, actorId: 'dono-1', actorKind: 'pessoa' as const, ownOnly: false, audit: async () => undefined };
    const { document } = await issuance.issue(actor, { origin: { kind: 'manual', id: 'origem-b0' }, type: 'mdfe', establishmentId: SINTETICO_EST, previewHash: composer.previewHash(), idempotencyKey: 'chave-emissao-juncao-b0-SINTETICO' });
    expect(document.status).toBe('autorizada');
    const { timeline } = await issuance.get(actor, document.id);
    expect(timeline.find((event) => event.kind === 'emissao')?.message).toContain('emitente.enderEmit.CEP');
  });
});
