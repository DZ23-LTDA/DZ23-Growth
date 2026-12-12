import { afterEach, describe, expect, it } from 'vitest';

import { FiscalCertificateService, inMemoryCertificateStore } from '../api/src/fiscal/certificates/index.js';
import { ProviderError, type FiscalProviderClientV2, type FiscalProviderId, type ProviderContext } from '../api/src/fiscal/providers/index.js';
import { OpenNotasAdapter, OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { certificateProvidersFrom } from '../api/src/fiscal/providers/routing-sources.js';
import { IntegrationCredentialCrypto } from '../api/src/integration-connections/index.js';
import {
  OPEN_NOTAS_SIM_DEFAULT_API_KEY,
  OPEN_NOTAS_SIM_DEFAULT_CNPJ,
  startOpenNotasSimulator,
  type OpenNotasSimulator,
} from '../scripts/simuladores/open-notas-simulador.js';

import type { FiscalProviderRegistry } from '../api/src/fiscal/providers/registry.js';

/*
 * F4-PEND-SRV item 1 e 2: remover o certificado A1 no emissor (open_notas_br, `DELETE /v1/me/certificados/{id}` do contrato
 * — mantida no v2) e o evento fiscal `certificate_remove` gravado com a remoção. Dados SINTETICOS; rede só para o simulador local.
 */
const SCOPE = { tenantId: '00000000-0000-4000-8000-0000000000a1', companyId: '00000000-0000-4000-8000-0000000000c1' };
const NOW = new Date('2026-12-11T15:00:00.000Z');

const simulators: OpenNotasSimulator[] = [];
afterEach(async () => {
  while (simulators.length) await simulators.pop()!.close();
});

async function simulator(): Promise<OpenNotasSimulator> {
  const started = await startOpenNotasSimulator();
  simulators.push(started);
  return started;
}

const ctx = (overrides: Partial<ProviderContext> = {}): ProviderContext => ({
  tenantId: SCOPE.tenantId, companyId: SCOPE.companyId, establishmentId: 'estab-1', emitterCnpj: OPEN_NOTAS_SIM_DEFAULT_CNPJ, environment: 'simulacao',
  credential: { apiKey: OPEN_NOTAS_SIM_DEFAULT_API_KEY }, ...overrides,
});

const upload = () => ({ alias: 'DZ23 SINTETICO', pfx: new Uint8Array([1, 2, 3, 4, 5]), password: 'senha-SINTETICO', sha256Fingerprint: 'ab'.repeat(32) });

async function listed(sim: OpenNotasSimulator): Promise<string[]> {
  const response = await fetch(`${sim.url}/v1/me/certificados`, { headers: { 'x-api-key': OPEN_NOTAS_SIM_DEFAULT_API_KEY } });
  return ((await response.json()) as Array<{ id: string }>).map((entry) => entry.id);
}

async function providerError(promise: Promise<unknown>): Promise<ProviderError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ProviderError);
  return error as ProviderError;
}

describe('F4-PEND-SRV item 1: remover o A1 no emissor (contrato DELETE /v1/me/certificados/{id})', () => {
  it('simulador: envia, lista, apaga (204) e some da lista; apagar de novo (404) confirma que o emissor não tem mais', async () => {
    const sim = await simulator();
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: sim.url });
    const receipt = await adapter.uploadCertificate(ctx(), upload());
    expect(receipt.providerCertificateRef).toMatch(/^[0-9a-f-]{36}$/u);
    expect(await listed(sim)).toContain(receipt.providerCertificateRef);
    expect(await adapter.removeCertificate(ctx(), { providerCertificateRef: receipt.providerCertificateRef, sha256Fingerprint: 'ab'.repeat(32) })).toEqual({ removed: true });
    expect(await listed(sim)).not.toContain(receipt.providerCertificateRef);
    const deletes = sim.requests.filter((request) => request.method === 'DELETE');
    expect(deletes.map((request) => request.path)).toEqual([`/v1/me/certificados/${receipt.providerCertificateRef}`]);
    expect(await adapter.removeCertificate(ctx(), { providerCertificateRef: receipt.providerCertificateRef, sha256Fingerprint: 'ab'.repeat(32) })).toEqual({ removed: true });
  });

  it('sem a referência do emissor: procura pela impressão digital; sem achar, NÃO confirma (nada é dado como removido)', async () => {
    const sim = await simulator();
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: sim.url });
    expect(await adapter.removeCertificate(ctx(), { providerCertificateRef: null, sha256Fingerprint: 'cd'.repeat(32) })).toEqual({ removed: false });
    expect(sim.requests.filter((request) => request.method === 'DELETE')).toHaveLength(0);
  });

  it('o v1 (contrato 1) usa a mesma rota', async () => {
    const sim = await simulator();
    const adapter = new OpenNotasAdapter({ mode: 'simulador', baseUrl: sim.url });
    const receipt = await adapter.uploadCertificate(ctx(), upload());
    expect(await adapter.removeCertificate(ctx(), { providerCertificateRef: receipt.providerCertificateRef, sha256Fingerprint: 'ab'.repeat(32) })).toEqual({ removed: true });
  });

  it('credencial recusada, emissor ocupado e sem chave viram erro da porta; nada é confirmado', async () => {
    const sim = await simulator();
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: sim.url });
    const ref = '0c5a0000-0000-4000-8000-0000000000f1';
    sim.respondNext(401, { detail: 'credencial inválida' }, '/v1/me/certificados');
    expect((await providerError(adapter.removeCertificate(ctx(), { providerCertificateRef: ref, sha256Fingerprint: 'ab'.repeat(32) }))).code).toBe('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    sim.respondNext(503, { detail: 'ocupado' }, '/v1/me/certificados');
    expect((await providerError(adapter.removeCertificate(ctx(), { providerCertificateRef: ref, sha256Fingerprint: 'ab'.repeat(32) }))).code).toBe('FISCAL_PROVIDER_UNREACHABLE');
    expect((await providerError(adapter.removeCertificate(ctx({ credential: { apiKey: '' } }), { providerCertificateRef: ref, sha256Fingerprint: 'ab'.repeat(32) }))).code)
      .toBe('FISCAL_PROVIDER_NOT_CONNECTED');
  });

  it('a porta da D6 ganha removeCertificate quando o cliente do emissor tem o método', async () => {
    const calls: Array<{ ref: string | null }> = [];
    const client = {
      id: 'open_notas_br',
      async uploadCertificate() { return { providerCertificateRef: 'onb-1', sha256Fingerprint: null, cnpj: null }; },
      async removeCertificate(_context: ProviderContext, req: { providerCertificateRef: string | null }) { calls.push({ ref: req.providerCertificateRef }); return { removed: true }; },
    } as unknown as FiscalProviderClientV2;
    const registry: FiscalProviderRegistry = { get: (id: FiscalProviderId) => (id === 'open_notas_br' ? client : null), isSimulator: () => true, mode: () => 'simulador' };
    const gateway = (await certificateProvidersFrom({ providers: registry, connections: { credential: async () => ({ apiKey: 'onb-SINTETICO-chave' }) } })(SCOPE))!;
    expect(await gateway.removeCertificate!({ establishmentId: 'estab-1', cnpj: OPEN_NOTAS_SIM_DEFAULT_CNPJ, providerCertificateRef: 'onb-1', sha256Fingerprint: 'ab'.repeat(32) }))
      .toEqual({ removed: true });
    expect(calls).toEqual([{ ref: 'onb-1' }]);
    const withoutRemoval = { id: 'open_notas_br', async uploadCertificate() { return { providerCertificateRef: null, sha256Fingerprint: null, cnpj: null }; } } as unknown as FiscalProviderClientV2;
    const plain = (await certificateProvidersFrom({
      providers: { ...registry, get: () => withoutRemoval }, connections: { credential: async () => ({ apiKey: 'k' }) },
    })(SCOPE))!;
    expect(plain.removeCertificate).toBeUndefined();
  });
});

describe('F4-PEND-SRV item 2: evento fiscal da remoção', () => {
  it('ponta a ponta com o simulador: o serviço remove só com a confirmação do emissor e grava certificate_remove junto com a remoção', async () => {
    const sim = await simulator();
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: sim.url });
    const store = inMemoryCertificateStore();
    const matriz = store.seedEstablishment(SCOPE, { cnpj: OPEN_NOTAS_SIM_DEFAULT_CNPJ, uf: 'SP', name: 'Matriz SINTETICO' });
    const sent = await adapter.uploadCertificate(ctx(), upload());
    await store.insertCertificate(undefined, SCOPE, {
      id: '0c5a0000-0000-4000-8000-0000000000f2', establishmentId: matriz.id, providerId: 'open_notas_br', providerCertificateRef: sent.providerCertificateRef,
      cnpj: OPEN_NOTAS_SIM_DEFAULT_CNPJ, subject: 'SINTETICO', issuer: 'SINTETICO', serialNumber: '01', notBefore: '2026-01-01T00:00:00.000Z',
      notAfter: '2027-06-01T00:00:00.000Z', sha256Fingerprint: 'ab'.repeat(32), chainStatus: 'autoassinado', chainLength: 1, rootSubject: null,
      requestSha256: 'cd'.repeat(32), createdAt: '2026-12-10T10:00:00.000Z', createdBy: 'dono-SINTETICO',
    });
    const service = new FiscalCertificateService({
      store,
      providers: certificateProvidersFrom({
        providers: { get: () => adapter, isSimulator: () => true, mode: () => 'simulador' } as FiscalProviderRegistry,
        connections: { credential: async () => ({ apiKey: OPEN_NOTAS_SIM_DEFAULT_API_KEY }) },
      }),
      crypto: new IntegrationCredentialCrypto({ secret: 'k'.repeat(48), keyId: 'integration-v1' }),
      now: () => NOW,
      allowSelfSigned: true,
    });
    const actor = { scope: SCOPE, actorId: 'dono-SINTETICO', requestId: 'req-SINTETICO', audit: async () => undefined };
    const removed = await service.remove(actor, { establishmentId: matriz.id, reason: 'Troca SINTETICO.' });
    expect(removed).toMatchObject({ establishmentId: matriz.id, replayed: false });
    expect(await listed(sim)).not.toContain(sent.providerCertificateRef);
    expect(store.memory.providerCalls).toEqual([expect.objectContaining({
      operation: 'certificate_remove', outcome: 'success', errorCode: null, providerId: 'open_notas_br', actorId: 'dono-SINTETICO', requestId: 'req-SINTETICO',
    })]);
  });

  it('emissor que não confirma: nada removido e o evento fiscal registra a falha (sem a remoção)', async () => {
    const store = inMemoryCertificateStore();
    const matriz = store.seedEstablishment(SCOPE, { cnpj: OPEN_NOTAS_SIM_DEFAULT_CNPJ, uf: 'SP', name: 'Matriz SINTETICO' });
    await store.insertCertificate(undefined, SCOPE, {
      id: '0c5a0000-0000-4000-8000-0000000000f3', establishmentId: matriz.id, providerId: 'open_notas_br', providerCertificateRef: null,
      cnpj: OPEN_NOTAS_SIM_DEFAULT_CNPJ, subject: 'SINTETICO', issuer: 'SINTETICO', serialNumber: '01', notBefore: '2026-01-01T00:00:00.000Z',
      notAfter: '2027-06-01T00:00:00.000Z', sha256Fingerprint: 'ab'.repeat(32), chainStatus: 'autoassinado', chainLength: 1, rootSubject: null,
      requestSha256: 'cd'.repeat(32), createdAt: '2026-12-10T10:00:00.000Z', createdBy: 'dono-SINTETICO',
    });
    const service = new FiscalCertificateService({
      store,
      providers: async () => ({
        providerId: 'open_notas_br',
        uploadCertificate: async () => ({ providerCertificateRef: null, sha256Fingerprint: null }),
        removeCertificate: async () => ({ removed: false }),
      }),
      crypto: new IntegrationCredentialCrypto({ secret: 'k'.repeat(48), keyId: 'integration-v1' }),
      now: () => NOW,
      allowSelfSigned: true,
    });
    const error = await service.remove({ scope: SCOPE, actorId: 'dono-SINTETICO', audit: async () => undefined }, { establishmentId: matriz.id, reason: 'x' })
      .then(() => null, (caught: unknown) => caught as { code?: string });
    expect(error?.code).toBe('CERTIFICATE_REMOVAL_NOT_CONFIRMED');
    expect(store.memory.removals).toEqual([]);
    expect(store.memory.providerCalls).toEqual([expect.objectContaining({ operation: 'certificate_remove', outcome: 'failure', errorCode: 'CERTIFICATE_REMOVAL_NOT_CONFIRMED' })]);
  });
});
