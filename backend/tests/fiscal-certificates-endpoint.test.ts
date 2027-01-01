import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalCertificatesRouteAccess } from '../api/src/access-control/route-inventory/f4-certificados.js';
import { inMemoryCertificateStore } from '../api/src/fiscal/certificates/index.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  accessTestToken,
  errorCode,
  presetAllows,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { confirmedToken } from './helpers/identity-confirmation.js';
import { gerarA1Sintetico } from './fixtures/certificados/a1-autoassinado-SINTETICO.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { CertificateProviderGateway } from '../api/src/fiscal/certificates/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-D6: rotas novas do certificado A1 e do CSC (a rota antiga /api/fiscal/certificate responde 410 desde a F4-L1).
 *   POST /api/fiscal/v2/certificates                    fiscal_setup: editar   corpo até 7 MB, limite de taxa
 *   GET  /api/fiscal/v2/certificates/:establishmentId   fiscal_setup: ver      só metadados
 *   POST /api/fiscal/v2/nfce-csc                        fiscal_setup: editar   resposta sem o valor
 * Perfil decide ANTES de ler o corpo (preParsing/preValidation). Enquanto app.ts não registra o plugin (junção do
 * coordenador), o teste o registra no app de teste. Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';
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

async function buildFixture(options: { empty?: boolean } = {}) {
  const store = inMemoryCertificateStore();
  const matriz = store.seedEstablishment(SCOPE, { cnpj: '12345678000195', uf: 'SP', name: 'Matriz SINTETICO' });
  const foreign = store.seedEstablishment(OTHER, { cnpj: '98765432000198', uf: 'RJ', name: 'Matriz B SINTETICO' });
  let uploads = 0;
  const gateway: CertificateProviderGateway = {
    providerId: 'open_notas_br',
    async uploadCertificate(input) { uploads += 1; return { providerCertificateRef: null, sha256Fingerprint: input.sha256Fingerprint }; },
  };
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalCertificates: { store, providers: async () => gateway, audit, now: () => NOW, allowSelfSigned: true } } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, store, matriz, foreign, events, send, uploads: () => uploads };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const a1 = () => gerarA1Sintetico({ cnpj: '12345678000195', notBefore: new Date(NOW.getTime() - DAY), notAfter: new Date(NOW.getTime() + 200 * DAY) });

describe('F4-D6: inventário de acesso', () => {
  it('toda rota do plugin tem decisão no fragmento f4-certificados e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(fiscalCertificatesRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && (route.path.startsWith('/api/fiscal/v2/certificates') || route.path.startsWith('/api/fiscal/v2/nfce-csc')))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    // F4-H2 (I5): + DELETE (remover o certificado, fiscal_setup: aprovar).
    expect(declared).toEqual(['DELETE /api/fiscal/v2/certificates/:establishmentId', 'GET /api/fiscal/v2/certificates/:establishmentId', 'POST /api/fiscal/v2/certificates',
      'POST /api/fiscal/v2/nfce-csc']);
    for (const decision of Object.values(fiscalCertificatesRouteAccess.routes)) {
      expect(decision.kind).toBe('profile');
      if (decision.kind === 'profile') expect(decision.checks.every(([resource]) => resource === 'fiscal_setup')).toBe(true);
    }
  });

  it('perfil sem fiscal_setup recebe 403 antes de ler o corpo', async () => {
    const { send } = await buildFixture({ empty: true });
    const problems: string[] = [];
    for (const route of Object.keys(fiscalCertificatesRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(':establishmentId', UNKNOWN_ID);
      const response = await send('admin-1', method, url, method === 'GET' ? undefined : { campoQueNaoExiste: true });
      const code = errorCode(response.body) ?? '';
      if (response.statusCode !== 403 || !code.startsWith('ACCESS_')) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);

    const real = await buildFixture();
    for (const member of ['vendedor-1', 'atendente-1', 'financeiro-1', 'leitura-1'] as const) {
      expect(presetAllows(member, 'fiscal_setup', 'edit'), member).toBe(false);
      for (const url of ['/api/fiscal/v2/certificates', '/api/fiscal/v2/nfce-csc']) {
        const post = await real.send(member, 'POST', url, { campoQueNaoExiste: true });
        expect(post.statusCode, `${member} ${url}`).toBe(403);
        expect(errorCode(post.body), member).toMatch(member === 'leitura-1' ? /^AUTH_PERMISSION_DENIED$/u : /^ACCESS_/u);
      }
    }
    expect(real.uploads()).toBe(0);
  });
});

describe('F4-D6: rotas', () => {
  it('contador envia (201), repete a chave (200), financeiro lê só metadados, vendedor nem lê', async () => {
    const { send, matriz, events, uploads } = await buildFixture();
    const certificate = a1();
    const payload = { establishmentId: matriz.id, idempotencyKey: 'chave-endpoint-d6-0001', filename: 'empresa-SINTETICO.pfx', certificateBase64: certificate.pfx.toString('base64'), password: certificate.password };
    const created = await send('contador-1', 'POST', '/api/fiscal/v2/certificates', payload);
    expect(created.statusCode, created.body).toBe(201);
    expect(data(created).certificate).toMatchObject({ establishmentId: matriz.id, cnpj: '12345678000195', sha256Fingerprint: certificate.sha256Fingerprint });
    const again = await send('contador-1', 'POST', '/api/fiscal/v2/certificates', payload);
    expect(again.statusCode).toBe(200);
    expect(uploads()).toBe(1);

    const status = await send('financeiro-1', 'GET', `/api/fiscal/v2/certificates/${matriz.id}`);
    expect(status.statusCode).toBe(200);
    expect(data(status)).toMatchObject({ establishmentId: matriz.id, certificate: { sha256Fingerprint: certificate.sha256Fingerprint }, daysToExpire: 200, nfceCsc: null });
    expect((await send('vendedor-1', 'GET', `/api/fiscal/v2/certificates/${matriz.id}`)).statusCode).toBe(403);
    expect(events.map((event) => event.action)).toEqual(['fiscal_setup.certificate.upload']);
  });

  it('CSC: grava (200) sem devolver o valor; erros 400/404/422 com código estável', async () => {
    const { send, matriz, foreign } = await buildFixture();
    const saved = await send('dono-1', 'POST', '/api/fiscal/v2/nfce-csc', { establishmentId: matriz.id, cscId: '1', csc: 'CSCSINTETICO0123456789ABCD' });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(data(saved)).toEqual({ configured: true, cscId: '000001', sentToProvider: false });
    expect(saved.body.includes('CSCSINTETICO0123456789ABCD')).toBe(false);
    const invalid = await send('dono-1', 'POST', '/api/fiscal/v2/nfce-csc', { establishmentId: matriz.id, cscId: '1', csc: 'curto' });
    expect(invalid.statusCode).toBe(400);
    expect(errorCode(invalid.body)).toBe('NFCE_CSC_INVALID');
    expect((await send('dono-1', 'POST', '/api/fiscal/v2/nfce-csc', { establishmentId: matriz.id, cscId: '1', csc: 'CSCSINTETICO0123456789ABCD', extra: 1 })).statusCode).toBe(400);

    const foreignStatus = await send('dono-1', 'GET', `/api/fiscal/v2/certificates/${foreign.id}`);
    expect(foreignStatus.statusCode).toBe(404);
    expect(errorCode(foreignStatus.body)).toBe('FISCAL_ESTABLISHMENT_NOT_FOUND');
    expect((await send('dono-1', 'GET', '/api/fiscal/v2/certificates/nao-e-uuid')).statusCode).toBe(400);

    const other = gerarA1Sintetico({ cnpj: '98765432000198', notBefore: new Date(NOW.getTime() - DAY), notAfter: new Date(NOW.getTime() + 200 * DAY) });
    const mismatch = await send('dono-1', 'POST', '/api/fiscal/v2/certificates', {
      establishmentId: matriz.id, idempotencyKey: 'chave-endpoint-d6-0002', certificateBase64: other.pfx.toString('base64'), password: other.password,
    });
    expect(mismatch.statusCode).toBe(422);
    expect(errorCode(mismatch.body)).toBe('CERTIFICATE_CNPJ_MISMATCH');
    const notBase64 = await send('dono-1', 'POST', '/api/fiscal/v2/certificates', {
      establishmentId: matriz.id, idempotencyKey: 'chave-endpoint-d6-0003', certificateBase64: '###', password: 'x',
    });
    expect(notBase64.statusCode).toBe(400);
    expect(errorCode(notBase64.body)).toBe('CERTIFICATE_BODY_INVALID');
  });

  it('arquivo maior que 7 MB pelo Content-Length é recusado sem ler o corpo', async () => {
    const { app, matriz } = await buildFixture();
    const response = await app.inject({
      method: 'POST',
      url: '/api/fiscal/v2/certificates',
      headers: { authorization: `Bearer ${await confirmedToken(app, await accessTestToken('dono-1'))}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ establishmentId: matriz.id, idempotencyKey: 'chave-endpoint-d6-0004', certificateBase64: 'A'.repeat(7_600_000), password: 'x' }),
    });
    expect(response.statusCode).toBe(413);
  });
});
