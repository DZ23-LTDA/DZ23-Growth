import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inMemoryCertificateStore, withCertificateRemovalGuard } from '../api/src/fiscal/certificates/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  accessTestMemberData,
  errorCode,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { gerarA1Sintetico } from './fixtures/certificados/a1-autoassinado-SINTETICO.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { CertificateProviderGateway } from '../api/src/fiscal/certificates/index.js';
import type { FiscalProviderResolver } from '../api/src/fiscal/issuance/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-H2 (lacuna de servidor da tela I5): DELETE /api/fiscal/v2/certificates/:establishmentId — remover o certificado A1 do
 * estabelecimento (fiscal_setup: aprovar). O emissor apaga o arquivo do cofre dele; o DZ23 registra a remoção (só-inserção) e
 * a trilha; depois, a emissão recusa com o erro de certificado ausente. Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
const NOW = new Date('2026-12-10T15:00:00.000Z');
const DAY = 86_400_000;

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { canRemove?: boolean; confirms?: boolean; fails?: boolean } = {}) {
  const store = inMemoryCertificateStore();
  const matriz = store.seedEstablishment(SCOPE, { cnpj: '12345678000195', uf: 'SP', name: 'Matriz SINTETICO' });
  const foreign = store.seedEstablishment(OTHER, { cnpj: '98765432000198', uf: 'RJ', name: 'Matriz B SINTETICO' });
  const removed: Array<{ establishmentId: string; sha256Fingerprint: string }> = [];
  // F4-FIX-O8 (item 7): o teste muda o comportamento do emissor entre chamadas e vê a intenção gravada antes da chamada.
  const behavior = { confirms: options.confirms !== false, fails: options.fails === true };
  const intentsSeenByProvider: number[] = [];
  const gateway: CertificateProviderGateway = {
    providerId: 'open_notas_br',
    async uploadCertificate(input) { return { providerCertificateRef: 'onb-SINTETICO-1', sha256Fingerprint: input.sha256Fingerprint }; },
    ...(options.canRemove === false ? {} : {
      async removeCertificate(input: { establishmentId: string; sha256Fingerprint: string }) {
        intentsSeenByProvider.push(store.memory.removalIntents.length);
        if (behavior.fails) throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
        removed.push({ establishmentId: input.establishmentId, sha256Fingerprint: input.sha256Fingerprint });
        return { removed: behavior.confirms };
      },
    }),
  };
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalCertificates: { store, providers: async () => gateway, audit, now: () => NOW, allowSelfSigned: true,
    actorNames: async (ids: readonly string[]) => new Map(ids.map((id) => [id, id === 'dono-1' ? 'Dona SINTETICA' : null])) } } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  const certificate = gerarA1Sintetico({ cnpj: '12345678000195', notBefore: new Date(NOW.getTime() - DAY), notAfter: new Date(NOW.getTime() + 200 * DAY) });
  const upload = async (key = 'chave-remocao-h2-0001') => send('dono-1', 'POST', '/api/fiscal/v2/certificates', {
    establishmentId: matriz.id, idempotencyKey: key, certificateBase64: certificate.pfx.toString('base64'), password: certificate.password,
  });
  return { store, matriz, foreign, removed, events, send, upload, certificate, behavior, intentsSeenByProvider };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F4-H2 (I5): remover o certificado A1', () => {
  it('dono remove: o emissor apaga, a remoção fica registrada com a trilha e o certificado atual passa a ser nenhum', async () => {
    const { send, upload, matriz, removed, events, store, certificate } = await buildFixture();
    expect((await upload()).statusCode).toBe(201);
    const response = await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`, { reason: 'Certificado SINTETICO trocado.' });
    expect(response.statusCode, response.body).toBe(200);
    expect(data(response)).toMatchObject({ establishmentId: matriz.id });
    expect(removed).toEqual([{ establishmentId: matriz.id, sha256Fingerprint: certificate.sha256Fingerprint }]);
    expect(store.memory.removals).toEqual([expect.objectContaining({ establishmentId: matriz.id, reason: 'Certificado SINTETICO trocado.', removedBy: 'dono-1' })]);
    expect(events.map((event) => event.action)).toEqual(['fiscal_setup.certificate.upload', 'fiscal_setup.certificate.remove']);
    expect(JSON.stringify(events)).not.toContain(certificate.password);
    const status = await send('dono-1', 'GET', `/api/fiscal/v2/certificates/${matriz.id}`);
    expect(data(status)).toMatchObject({ certificate: null, daysToExpire: null });
    // De novo: não há mais certificado atual.
    const again = await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`);
    expect(again.statusCode).toBe(404);
    expect(errorCode(again.body)).toBe('CERTIFICATE_NOT_FOUND');
    // Enviar outro volta a valer.
    expect((await upload('chave-remocao-h2-0002')).statusCode).toBe(201);
    expect(data(await send('dono-1', 'GET', `/api/fiscal/v2/certificates/${matriz.id}`)).certificate).not.toBeNull();
  });

  it('recusa com nota em envio/incerta ou com a emissão automática ligada (próxima ação na mensagem); nada é apagado', async () => {
    const { send, upload, matriz, removed, store } = await buildFixture();
    await upload();
    store.memory.pendingDocuments.set(matriz.id, 2);
    const pending = await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`);
    expect(pending.statusCode).toBe(409);
    expect(errorCode(pending.body)).toBe('CERTIFICATE_REMOVAL_PENDING_DOCUMENTS');
    expect(JSON.parse(pending.body).error.message).toMatch(/aguarde a consulta terminar/u);
    store.memory.pendingDocuments.clear();
    store.memory.autoIssueEnabled.add(matriz.id);
    const automatic = await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`);
    expect(errorCode(automatic.body)).toBe('CERTIFICATE_REMOVAL_AUTO_ISSUE_ENABLED');
    expect(JSON.parse(automatic.body).error.message).toMatch(/desligue a emissão automática/u);
    expect(removed).toEqual([]);
    expect(store.memory.removals).toEqual([]);
  });

  it('emissor sem remoção → 409 (nada removido); emissor que não confirma → 502; emissor fora → 503; nada registrado', async () => {
    const unavailable = await buildFixture({ canRemove: false });
    await unavailable.upload();
    const refused = await unavailable.send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${unavailable.matriz.id}`);
    expect(refused.statusCode).toBe(409);
    expect(errorCode(refused.body)).toBe('CERTIFICATE_REMOVAL_UNAVAILABLE');
    expect(unavailable.store.memory.removals).toEqual([]);

    const silent = await buildFixture({ confirms: false });
    await silent.upload();
    expect(errorCode((await silent.send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${silent.matriz.id}`)).body)).toBe('CERTIFICATE_REMOVAL_NOT_CONFIRMED');
    expect(silent.store.memory.removals).toEqual([]);

    const down = await buildFixture({ fails: true });
    await down.upload();
    const offline = await down.send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${down.matriz.id}`);
    expect(offline.statusCode).toBe(503);
    expect(errorCode(offline.body)).toBe('FISCAL_PROVIDER_UNREACHABLE');
    expect(down.store.memory.removals).toEqual([]);
  });

  it('só quem aprova configurações fiscais remove (contador e financeiro 403); estabelecimento de outra empresa → 404', async () => {
    const { send, upload, matriz, foreign } = await buildFixture();
    await upload();
    for (const member of ['contador-1', 'financeiro-1', 'vendedor-1'] as const) {
      const denied = await send(member, 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`);
      expect(denied.statusCode, member).toBe(403);
    }
    expect(errorCode((await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${foreign.id}`)).body)).toBe('FISCAL_ESTABLISHMENT_NOT_FOUND');
    expect((await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`, { extra: true })).statusCode).toBe(400);
  });

  it('depois da remoção, a emissão recusa com o erro de certificado ausente (antes de transmitir)', async () => {
    const store = inMemoryCertificateStore();
    const matriz = store.seedEstablishment(SCOPE, { cnpj: '12345678000195', name: 'Matriz SINTETICO' });
    let resolvedCalls = 0;
    const inner: FiscalProviderResolver = {
      forIssue: async () => { resolvedCalls += 1; return {} as Awaited<ReturnType<FiscalProviderResolver['forIssue']>>; },
      forDocument: async () => ({}) as Awaited<ReturnType<FiscalProviderResolver['forDocument']>>,
    };
    const guarded = withCertificateRemovalGuard(inner, store);
    const input = { type: 'nfe' as const, establishmentId: matriz.id, cityIbge: null };
    // Sem certificado registrado: segue (o emissor confere).
    await expect(guarded.forIssue(SCOPE, input)).resolves.toBeDefined();
    const row = await store.insertCertificate(undefined, SCOPE, {
      id: '0c5a0000-0000-4000-8000-0000000000f1', establishmentId: matriz.id, providerId: 'open_notas_br', providerCertificateRef: null, cnpj: '12345678000195',
      subject: 'SINTETICO', issuer: 'SINTETICO', serialNumber: '01', notBefore: '2026-01-01T00:00:00.000Z', notAfter: '2027-01-01T00:00:00.000Z',
      sha256Fingerprint: 'ab'.repeat(32), chainStatus: 'autoassinado', chainLength: 1, rootSubject: null, requestSha256: 'cd'.repeat(32),
      createdAt: '2026-12-10T10:00:00.000Z', createdBy: 'dono-1',
    });
    await expect(guarded.forIssue(SCOPE, input)).resolves.toBeDefined();
    await store.insertRemoval(undefined, SCOPE, { certificateId: row.id, establishmentId: matriz.id, reason: 'teste SINTETICO', removedBy: 'dono-1' });
    const error = await guarded.forIssue(SCOPE, input).then(() => null, (failure: unknown) => failure as ProviderError & { providerCode?: string });
    expect(error).toMatchObject({ code: 'FISCAL_PROVIDER_REJECTED', statusCode: 422, providerCode: 'CERTIFICADO_AUSENTE' });
    expect(error!.message).toMatch(/não tem certificado A1 desta empresa/u);
    // Consulta e eventos da nota já emitida continuam.
    await expect(guarded.forDocument(SCOPE, { providerId: 'open_notas_br', environment: 'simulacao', establishmentId: matriz.id, type: 'nfe' })).resolves.toBeDefined();
    expect(resolvedCalls).toBe(3);
  });
});

/*
 * F4-FIX-O8 (item 7): o emissor apaga o PFX (irreversível) entre duas transações. A intenção "pendente" é gravada ANTES de
 * chamar o emissor; enquanto não houver a conclusão, a emissão do estabelecimento falha fechada
 * (CERTIFICADO_REMOCAO_PENDENTE); uma nova chamada conclui (emissor confirma: 204/404) sem repetir os bloqueios.
 */
describe('F4-FIX-O8 item 7: remoção do certificado com intenção gravada antes do emissor', () => {
  const inner: FiscalProviderResolver = {
    forIssue: async () => ({}) as Awaited<ReturnType<FiscalProviderResolver['forIssue']>>,
    forDocument: async () => ({}) as Awaited<ReturnType<FiscalProviderResolver['forDocument']>>,
  };
  const issueGuard = (store: ReturnType<typeof inMemoryCertificateStore>) => withCertificateRemovalGuard(inner, store);
  const issueError = (store: ReturnType<typeof inMemoryCertificateStore>, establishmentId: string) => issueGuard(store)
    .forIssue(SCOPE, { type: 'nfe', establishmentId, cityIbge: null })
    .then(() => null, (failure: unknown) => failure as ProviderError & { providerCode?: string });

  it('a intenção pendente é gravada ANTES de chamar o emissor', async () => {
    const { send, upload, matriz, intentsSeenByProvider, store } = await buildFixture();
    await upload();
    expect((await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`, { reason: 'Troca SINTETICA.' })).statusCode).toBe(200);
    expect(intentsSeenByProvider).toEqual([1]);
    expect(store.memory.removalIntents).toEqual([expect.objectContaining({ establishmentId: matriz.id, reason: 'Troca SINTETICA.', requestedBy: 'dono-1' })]);
  });

  it('emissor fora do ar: intenção fica pendente, a emissão falha fechada; nova chamada com o emissor confirmando conclui', async () => {
    const { send, upload, matriz, store, behavior } = await buildFixture({ fails: true });
    await upload();
    expect((await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`, { reason: 'Troca SINTETICA.' })).statusCode).toBe(503);
    expect(store.memory.removals).toEqual([]);
    expect(store.memory.removalIntents).toHaveLength(1);
    const blocked = await issueError(store, matriz.id);
    expect(blocked).toMatchObject({ code: 'FISCAL_PROVIDER_REJECTED', providerCode: 'CERTIFICADO_REMOCAO_PENDENTE' });
    expect(blocked!.message).toMatch(/remoção do certificado A1/u);

    behavior.fails = false;
    const retried = await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`);
    expect(retried.statusCode, retried.body).toBe(200);
    expect(store.memory.removals).toEqual([expect.objectContaining({ establishmentId: matriz.id, reason: 'Troca SINTETICA.' })]);
    expect(store.memory.removalIntents).toHaveLength(1);
    expect(await issueError(store, matriz.id)).toMatchObject({ providerCode: 'CERTIFICADO_AUSENTE' });
  });

  it('o emissor apagou mas a conclusão não foi gravada (falha no banco): o DZ23 NÃO volta a usar o certificado; nova chamada conclui', async () => {
    const { send, upload, matriz, store, removed } = await buildFixture();
    await upload();
    const original = store.insertRemoval.bind(store);
    store.insertRemoval = async () => { throw new Error('falha SINTETICA do banco'); };
    expect((await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`, { reason: 'Troca SINTETICA.' })).statusCode).toBe(500);
    expect(removed).toHaveLength(1);
    expect(await issueError(store, matriz.id)).toMatchObject({ providerCode: 'CERTIFICADO_REMOCAO_PENDENTE' });
    store.insertRemoval = original;
    expect((await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`)).statusCode).toBe(200);
    expect(store.memory.removals).toHaveLength(1);
  });

  it('emissor que não confirma: pendente (mensagem diz que a emissão fica bloqueada); enviar outro certificado volta a emitir', async () => {
    const { send, upload, matriz, store } = await buildFixture({ confirms: false });
    await upload();
    const response = await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`);
    expect(errorCode(response.body)).toBe('CERTIFICATE_REMOVAL_NOT_CONFIRMED');
    expect(JSON.parse(response.body).error.message).toMatch(/pendente/u);
    expect(await issueError(store, matriz.id)).toMatchObject({ providerCode: 'CERTIFICADO_REMOCAO_PENDENTE' });
    expect((await upload('chave-remocao-o8-0002')).statusCode).toBe(201);
    expect(await issueError(store, matriz.id)).toBeNull();
  });

  it('FIX-O9 (item 7): o GET do certificado mostra a remoção em andamento (quando e quem pediu); concluída, some', async () => {
    const { send, upload, matriz, behavior } = await buildFixture({ fails: true });
    await upload();
    expect(data(await send('dono-1', 'GET', `/api/fiscal/v2/certificates/${matriz.id}`)).removal).toBeNull();
    expect((await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`, { reason: 'Troca SINTETICA.' })).statusCode).toBe(503);
    const pending = data(await send('contador-1', 'GET', `/api/fiscal/v2/certificates/${matriz.id}`));
    expect(pending.removal).toEqual({ status: 'pendente', requestedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/u), requestedByName: 'Dona SINTETICA' });
    expect(pending.certificate).not.toBeNull();
    behavior.fails = false;
    expect((await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`)).statusCode).toBe(200);
    expect(data(await send('dono-1', 'GET', `/api/fiscal/v2/certificates/${matriz.id}`))).toMatchObject({ certificate: null, removal: null });
  });

  it('com a intenção pendente, a nova chamada vai direto ao emissor (nota pendente nova não impede concluir o que já foi pedido)', async () => {
    const { send, upload, matriz, store, behavior, removed } = await buildFixture({ fails: true });
    await upload();
    await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`);
    store.memory.pendingDocuments.set(matriz.id, 1);
    behavior.fails = false;
    expect((await send('dono-1', 'DELETE', `/api/fiscal/v2/certificates/${matriz.id}`)).statusCode).toBe(200);
    expect(removed).toHaveLength(1);
  });
});
