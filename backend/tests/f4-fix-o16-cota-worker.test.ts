import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { FakeFiscalProvider, SINTETICO_EST, calculations, fakeComposer, fakeOrigins, fakeResolver, outcome } from './helpers/fiscal-issuance-fakes.js';
import { validEnv } from './helpers/env.js';

import type { FiscalActorContext, FiscalIssueQuotaPort } from '../api/src/fiscal/issuance/index.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';
import type * as BillingQuotaModule from '../api/src/fiscal/issuance/billing-quota.js';
import type * as IssuanceServiceModule from '../api/src/fiscal/issuance/issuance.service.js';

/*
 * F4-FIX-O16 (I-1 da revisão independente): o worker `reconsulta-fiscal` montava o serviço de emissão SEM a cota do plano. Sem
 * ela, a nota incerta que a reconsulta descobre que nunca saiu (`erro_envio`) não gravava a obrigação de devolução e a rotina de
 * devolução não fazia nada — a cota ficava gasta, e a devolução que falhou na API nunca era repetida (contraria R-F4-14).
 * Agora o worker usa a MESMA cota da emissão automática/API. Dados SINTETICOS; nenhum banco, nenhuma rede.
 */
const captured: Array<Record<string, unknown>> = [];
const workerQuota = vi.hoisted(() => ({ port: null as unknown }));

vi.mock('../api/src/fiscal/issuance/issuance.service.js', async (importOriginal) => {
  const original = await importOriginal<typeof IssuanceServiceModule>();
  class CapturingFiscalIssuanceService<Tx> extends original.FiscalIssuanceService<Tx> {
    constructor(deps: ConstructorParameters<typeof original.FiscalIssuanceService<Tx>>[0]) {
      captured.push(deps as unknown as Record<string, unknown>);
      super(deps);
    }
  }
  return { ...original, FiscalIssuanceService: CapturingFiscalIssuanceService };
});

vi.mock('../api/src/fiscal/issuance/billing-quota.js', async (importOriginal) => {
  const original = await importOriginal<typeof BillingQuotaModule>();
  return { ...original, workerFiscalQuota: vi.fn(() => workerQuota.port) };
});

const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico-o16' };

function countingQuota(failFirstRefund = false) {
  const state = { consumed: 0, refunded: 0, refundCalls: 0 };
  const port: FiscalIssueQuotaPort = {
    assertAvailable: async () => undefined,
    consume: async () => { state.consumed += 1; },
    refund: async () => {
      state.refundCalls += 1;
      if (failFirstRefund && state.refundCalls === 1) throw Object.assign(new Error('cobrança SINTETICA fora do ar'), { code: 'BILLING_UNAVAILABLE' });
      state.refunded += 1;
    },
  };
  return { port, state };
}

describe('FIX-O16 (I-1): o worker reconsulta-fiscal usa a cota do plano', () => {
  beforeEach(() => {
    captured.length = 0;
    for (const [name, value] of Object.entries(validEnv())) vi.stubEnv(name, String(value));
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  async function workerDeps(quota: FiscalIssueQuotaPort) {
    workerQuota.port = quota;
    const { defaultFiscalRecheckRuntime, useFiscalRecheckProviders } = await import('../api/src/fiscal/issuance/recheck.job.js');
    const provider = new FakeFiscalProvider();
    useFiscalRecheckProviders(() => fakeResolver(provider));
    const database = new DatabaseService(ConfigService.fromEnv(validEnv()));
    const ctx = {
      now: new Date('2026-12-12T15:00:00.000Z'), scope: SCOPE, timeZone: 'America/Sao_Paulo', today: '2026-12-12', database,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined }, checkpoint: async () => undefined,
    } as unknown as FinanceJobContext;
    const built = await defaultFiscalRecheckRuntime(ctx);
    expect(built).not.toBeNull();
    expect(captured).toHaveLength(1);
    return { deps: captured[0]!, provider };
  }

  it('o serviço do worker recebe a cota (a mesma da emissão automática)', async () => {
    const { port } = countingQuota();
    const { deps } = await workerDeps(port);
    expect(deps.quota).toBe(port);
  });

  it('com as peças do worker: incerta → "não localizada" pela reconsulta → erro_envio e a cota VOLTA; devolução que falha é repetida na rodada seguinte', async () => {
    const { port, state } = countingQuota(true);
    const { deps } = await workerDeps(port);
    // Mesmo serviço que o worker monta, com o banco em memória no lugar do Postgres (o resto das peças é o do worker).
    const { FiscalIssuanceService } = await import('../api/src/fiscal/issuance/issuance.service.js');
    let now = new Date('2026-12-12T15:00:00.000Z');
    const provider = new FakeFiscalProvider();
    const composer = fakeComposer();
    const service = new FiscalIssuanceService({
      backend: inMemoryFiscalIssuanceBackend(), origins: fakeOrigins(), composer, calculations: calculations(), providers: fakeResolver(provider),
      quota: deps.quota as FiscalIssueQuotaPort, clock: { now: () => new Date(now.getTime()) },
    });
    const actor: FiscalActorContext = { ...SCOPE, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const issued = await service.issue(actor, {
      origin: { kind: 'manual', id: '16161616-1616-4616-8616-161616161601' }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: composer.previewHash(),
      idempotencyKey: 'chave-fix-o16-cota-worker-sintetico',
    }).then((result) => result.document.status, (error: { code?: string }) => error.code);
    expect(state.consumed).toBe(1);
    expect(issued).toBe('situacao_incerta');

    provider.consultScript = () => outcome('erro_envio', {
      providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada', message: 'O emissor não tem documento com esta referência (SINTETICO).' },
    });
    // Rodada 1 do worker: a nota vira erro_envio; a cobrança falha na devolução (fica gravada para depois).
    for (let round = 0; round < 6 && state.refundCalls === 0; round += 1) {
      now = new Date(now.getTime() + 10 * 60_000);
      await service.recheckDue(SCOPE, { audit: async () => undefined });
    }
    expect(state.refundCalls).toBe(1);
    expect(state.refunded).toBe(0);
    // Rodadas seguintes: a obrigação gravada é cumprida, uma vez só.
    for (let round = 0; round < 4; round += 1) {
      now = new Date(now.getTime() + 60 * 60_000);
      await service.recheckDue(SCOPE, { audit: async () => undefined });
    }
    expect(state.refunded).toBe(1);
  });
});
