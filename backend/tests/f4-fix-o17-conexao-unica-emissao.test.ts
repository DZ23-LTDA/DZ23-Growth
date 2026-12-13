import { AsyncLocalStorage } from 'node:async_hooks';

import { describe, expect, it } from 'vitest';

import { withCertificateRemovalGuard } from '../api/src/fiscal/certificates/index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { createFiscalProviderRouter } from '../api/src/fiscal/providers/router.js';
import { createUtilityPreviewPort } from '../api/src/fiscal/telecom/nfcom-composer.js';
import {
  FakeFiscalProvider,
  SINTETICO_CNPJ,
  SINTETICO_CONNECTION_REF,
  SINTETICO_EST,
  authorizedOutcome,
  calculations,
  fakeComposer,
  fakeOrigins,
  fakeQuota,
  outcome,
  syntheticRequestVault,
} from './helpers/fiscal-issuance-fakes.js';

import type { CertificateState } from '../api/src/fiscal/certificates/certificate-metadata.repository.js';
import type { FiscalActorContext, FiscalDocumentComposer, FiscalIssueQuotaPort, FiscalOriginReader, FiscalOriginSnapshot } from '../api/src/fiscal/issuance/index.js';
import type { UtilityComposition } from '../api/src/fiscal/telecom/nfcom-composer.js';

/*
 * F4-FIX-O17 (M-1 da revisão independente): a emissão nunca pede uma SEGUNDA conexão do pool enquanto segura a transação dela.
 *
 * "Pool de 1 conexão" instrumentado: toda peça que no servidor abre conexão própria (a transação da emissão, o roteador de
 * emissores — estabelecimento, perfil e conexão —, a guarda do certificado, a cota do plano e o cálculo da prévia que o
 * compositor faz) pega a conexão por aqui. Pedir outra com uma já presa no MESMO fluxo é o que trava duas emissões ao mesmo
 * tempo num pool pequeno (cada uma segura uma e espera a outra) — fica registrado. Dados SINTETICOS, sem banco e sem rede.
 */
const SCOPE = { tenantId: 'tenant-sintetico-o17', companyId: 'company-sintetico-o17' };
const ORIGIN = '17171717-1717-4717-8717-171717171717';

/** Pool de 1 conexão por fluxo: registra quem pediu uma segunda conexão com outra ainda presa. */
function singleConnectionPool() {
  const held = new AsyncLocalStorage<{ label: string }>();
  const nested: string[] = [];
  return {
    nested,
    hold<T>(label: string, work: () => Promise<T>): Promise<T> {
      const current = held.getStore();
      if (current) nested.push(`${label} com ${current.label} aberta`);
      return held.run({ label }, work);
    },
  };
}

type Pool = ReturnType<typeof singleConnectionPool>;

function setup(options: { certificate?: CertificateState; origins?: FiscalOriginReader } = {}) {
  const pool = singleConnectionPool();
  let now = new Date('2026-12-12T15:00:00.000Z');
  const clock = { now: () => new Date(now.getTime()) };
  const memory = inMemoryFiscalIssuanceBackend();
  const backend = { ...memory, transaction: <T>(scope: typeof SCOPE, work: (tx: unknown) => Promise<T>) => pool.hold('transação da emissão', () => memory.transaction(scope, work)) };
  const provider = new FakeFiscalProvider();
  const router = createFiscalProviderRouter({
    providers: { get: () => provider, isSimulator: () => true },
    connections: { credential: () => pool.hold('conexão do emissor', async () => ({ apiKey: 'chave-SINTETICO-nao-real', connectionRef: SINTETICO_CONNECTION_REF })) },
    establishments: { find: (_scope, id) => pool.hold('estabelecimento', async () => ({ id, cnpj: SINTETICO_CNPJ, active: true })) },
    profiles: { current: () => pool.hold('perfil fiscal', async () => null) },
  });
  const providers = withCertificateRemovalGuard(router, {
    transaction: (_scope, work) => pool.hold('guarda do certificado', () => work(undefined)),
    certificateState: async () => options.certificate ?? 'none',
  });
  const baseQuota = fakeQuota();
  // A cota do plano (billing) lê e grava pelas conexões dela.
  const quotaPort: FiscalIssueQuotaPort = {
    assertAvailable: (scope) => pool.hold('cota do plano', () => baseQuota.assertAvailable(scope)),
    consume: (scope) => pool.hold('cota do plano', () => baseQuota.consume(scope)),
    refund: (scope) => pool.hold('cota do plano', () => baseQuota.refund(scope)),
  };
  const quota = { port: quotaPort, get consumed() { return baseQuota.consumed; }, get refunded() { return baseQuota.refunded; } };
  const baseComposer = fakeComposer();
  // O cálculo da prévia (perfil, regras, tabelas) lê pelas conexões dele, como o `FiscalPreviewService` do servidor.
  const composer: FiscalDocumentComposer & { previewHash(): string } = {
    previewHash: baseComposer.previewHash,
    compose: (tx, input) => pool.hold('cálculo da prévia', () => baseComposer.compose(tx, input)),
  };
  const service = new FiscalIssuanceService({
    backend, origins: options.origins ?? fakeOrigins(), composer, calculations: calculations(), providers, quota: quota.port, clock, requestVault: syntheticRequestVault(),
  });
  const actor = (): FiscalActorContext => ({ ...SCOPE, actorId: 'financeiro-o17', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });
  let seq = 0;
  const issue = (idempotencyKey = `chave-o17-${++seq}-sintetico`) => service.issue(actor(), {
    origin: { kind: 'manual', id: ORIGIN }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: composer.previewHash(), idempotencyKey,
  });
  return { pool, provider, quota, composer, service, memory, actor, issue, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}

async function failure(promise: Promise<unknown>): Promise<Error & { code?: string; providerCode?: string }> {
  try {
    await promise;
  } catch (error) {
    return error as Error & { code?: string; providerCode?: string };
  }
  throw new Error('era para falhar');
}

describe('F4-FIX-O17 (M-1): a emissão não pede segunda conexão com a transação aberta', () => {
  it('emissão nova: emissor, guarda do certificado, cota e cálculo fora da transação; a nota sai autorizada', async () => {
    const env = setup();
    const { document } = await env.issue();
    expect(document).toMatchObject({ status: 'autorizada', attempt: 1 });
    expect(env.pool.nested).toEqual([]);
    expect(env.quota.consumed).toBe(1);
    expect(env.quota.refunded).toBe(0);
  });

  it('reenvio com a MESMA referência (o emissor disse que não recebeu): o emissor da nota é resolvido fora da transação', async () => {
    const env = setup();
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const { document } = await env.issue();
    expect(document.status).toBe('situacao_incerta');
    env.provider.consultScript = () => outcome('erro_envio', {
      providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada', message: 'O envio não chegou (SINTETICO).' },
    });
    env.advance(60_000);
    await env.service.recheckDue(SCOPE, { audit: async () => undefined });
    env.provider.issueScript = (_reference, type) => authorizedOutcome(type, 2);
    const retry = await env.service.retryAfterRejection(env.actor(), document.id, { previewHash: env.composer.previewHash(), idempotencyKey: 'chave-o17-reenvio-sintetico' });
    expect(retry.document).toMatchObject({ id: document.id, status: 'autorizada', reference: document.reference });
    expect(env.provider.issued.map((call) => call.reference)).toEqual([document.reference, document.reference]);
    expect(env.pool.nested).toEqual([]);
  });

  it('guarda do certificado continua falha fechada: certificado removido → recusa antes de reservar, sem gastar cota', async () => {
    const env = setup({ certificate: 'removed' });
    const error = await failure(env.issue());
    expect(error.providerCode ?? error.code).toBe('CERTIFICADO_AUSENTE');
    expect(env.memory.memory.documents()).toHaveLength(0);
    expect(env.provider.issued).toHaveLength(0);
    expect(env.quota.consumed).toBe(0);
    expect(env.pool.nested).toEqual([]);
  });

  it('remoção pedida e não concluída também recusa (CERTIFICADO_REMOCAO_PENDENTE), nada reservado', async () => {
    const env = setup({ certificate: 'removal_pending' });
    const error = await failure(env.issue());
    expect(error.providerCode ?? error.code).toBe('CERTIFICADO_REMOCAO_PENDENTE');
    expect(env.memory.memory.documents()).toHaveLength(0);
    expect(env.quota.consumed).toBe(0);
  });

  it('a operação que muda entre o preparo e a transação não sai com o cálculo velho: 409 FISCAL_PREVIEW_STALE e a cota volta', async () => {
    let reads = 0;
    const base = fakeOrigins();
    const origins: FiscalOriginReader = {
      async read(tx, scope, origin, actor): Promise<FiscalOriginSnapshot> {
        reads += 1;
        const snapshot = await base.read(tx, scope, origin, actor);
        // A partir da 2ª leitura (a da transação), outro valor: a operação foi alterada no meio.
        return reads > 1 ? { ...snapshot, payload: { itens: [{ descricao: 'Serviço SINTETICO alterado', valorCents: 20_000 }] } } : snapshot;
      },
    };
    const env = setup({ origins });
    const error = await failure(env.issue());
    expect(error.code).toBe('FISCAL_PREVIEW_STALE');
    expect(env.memory.memory.documents()).toHaveLength(0);
    expect(env.provider.issued).toHaveLength(0);
    expect(env.quota.consumed - env.quota.refunded).toBe(0);
  });

  it('clique duplo com a MESMA chave ao mesmo tempo: uma nota só e a cota da outra volta', async () => {
    const env = setup();
    const [first, second] = await Promise.all([env.issue('chave-o17-duplo-sintetico'), env.issue('chave-o17-duplo-sintetico')]);
    expect(first.document.id).toBe(second.document.id);
    expect([first.replayed, second.replayed].sort()).toEqual([false, true]);
    expect(env.provider.issued).toHaveLength(1);
    expect(env.quota.consumed - env.quota.refunded).toBe(1);
    expect(env.pool.nested).toEqual([]);
  });

  it('prévia da NFCom/NFGas: lê o ciclo na transação e calcula depois de fechá-la', async () => {
    const pool: Pool = singleConnectionPool();
    const port = createUtilityPreviewPort({
      origins: fakeOrigins() as unknown as Parameters<typeof createUtilityPreviewPort>[0]['origins'],
      transaction: (_scope, work) => pool.hold('transação da prévia', () => work(undefined)),
      compose: (_tx, request) => pool.hold('cálculo da NFCom', async () => ({ model: 'nfcom', factDate: request.origin.factDate } as unknown as UtilityComposition)),
    });
    const result = await port.preview(SCOPE, 'financeiro-o17', { contractId: ORIGIN, cycleId: SINTETICO_EST, establishmentId: SINTETICO_EST });
    expect(result.origin.kind).toBe('contrato_ciclo');
    expect(result.composition.model).toBe('nfcom');
    expect(pool.nested).toEqual([]);
  });
});
