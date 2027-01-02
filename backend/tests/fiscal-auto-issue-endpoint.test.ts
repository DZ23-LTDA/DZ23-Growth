import { afterEach, describe, expect, it, vi } from 'vitest';

import { AccessContextError } from '../api/src/access-control/access.service.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalAutoIssueRouteAccess } from '../api/src/access-control/route-inventory/f4-emissao-automatica.js';
import { inMemoryAutoIssueBackend } from '../api/src/fiscal/origins/auto-issue.repository.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { StoreNoticeReader } from '../api/src/fiscal/payment-integration/store-notice.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-H2: rotas da emissão automática (configuração por estabelecimento e pendências) — o contrato que a tela de Configurações
 * fiscais (I5) usa. Perfil decide ANTES do corpo; dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const MATRIZ = '0c5a0000-0000-4000-8000-0000000000b1';
const FILIAL = '0c5a0000-0000-4000-8000-0000000000b2';
const UNKNOWN = '44444444-4444-4444-8444-444444444444';
const BASE = `/api/fiscal/v2/auto-issue/${MATRIZ}`;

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

async function buildFixture(options: { empty?: boolean; failingAccess?: Error; paymentNotices?: StoreNoticeReader } = {}) {
  const backend = inMemoryAutoIssueBackend(() => new Date('2026-12-11T12:00:00.000Z'));
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    fiscalAutoIssue: {
      backend, audit, ...(options.paymentNotices ? { paymentNotices: options.paymentNotices } : {}),
      establishments: async (scope, id) => (scope.companyId !== SCOPE.companyId ? null
        : id === MATRIZ ? { id: MATRIZ, name: 'Matriz SINTETICO', cnpj: '12345678000195', active: true, headOffice: true }
          : id === FILIAL ? { id: FILIAL, name: 'Filial SINTETICO', cnpj: '12345678000276', active: true, headOffice: false } : null),
    },
  } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  const seen = new WeakSet<object>();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    // FIX-O8 (item 12): a 1ª leitura (preValidation) passa; a 2ª (só os seus, no handler) falha com o erro escolhido.
    if (options.failingAccess && seen.has(request)) throw options.failingAccess;
    seen.add(request);
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, backend, events, send };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const SCOPE_BODY = { trigger: 'ao_receber', models: ['nfe', 'nfse'] };

describe('F4-H2: inventário e acesso da emissão automática', () => {
  it('toda rota do plugin tem decisão no fragmento f4-emissao-automatica e vice-versa', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(fiscalAutoIssueRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory.filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/fiscal/v2/auto-issue'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toHaveLength(6);
  });

  it('perfil sem a ação recebe 403 antes de ler o corpo', async () => {
    const { send } = await buildFixture({ empty: true });
    const problems: string[] = [];
    for (const route of Object.keys(fiscalAutoIssueRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(':establishmentId', UNKNOWN).replace(':id', UNKNOWN);
      const response = await send('admin-1', method, url, method === 'GET' ? undefined : { campoQueNaoExiste: true });
      const code = errorCode(response.body) ?? '';
      if (response.statusCode !== 403 || !code.startsWith('ACCESS_')) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);
  });

  it('contador vê e desliga, mas não liga (aprovar é do dono/administrador)', async () => {
    const { send } = await buildFixture();
    expect((await send('contador-1', 'GET', BASE)).statusCode).toBe(200);
    expect(errorCode((await send('contador-1', 'POST', `${BASE}/preview`, SCOPE_BODY)).body)).toMatch(/^ACCESS_/u);
    expect((await send('contador-1', 'POST', `${BASE}/disable`, {})).statusCode).toBe(200);
    expect((await send('vendedor-1', 'GET', BASE)).statusCode).toBe(403);
    expect((await send('financeiro-1', 'POST', `${BASE}/enable`, { ...SCOPE_BODY, previewHash: 'a'.repeat(64), confirm: true, idempotencyKey: 'chave-endpoint-h2-0001' })).statusCode).toBe(403);
  });
});

describe('F4-H2: ligar, mudar escopo e desligar pela API', () => {
  it('a configuração traz o aviso do estado sobre cartão e Pix do próprio estabelecimento, sem mudar o texto que o dono confirma', async () => {
    const aviso = { uf: 'GO', day: '2027-01-02', message: 'Aviso SINTETICO', source: { label: 'Norma SINTETICA', url: 'https://exemplo.invalid/norma' } };
    const asked: unknown[] = [];
    const com = await buildFixture({ paymentNotices: async (scope, id) => { asked.push([scope.companyId, id]); return [aviso]; } });
    const sem = await buildFixture();
    expect(data(await com.send('contador-1', 'GET', BASE)).paymentNotices).toEqual([aviso]);
    expect(asked).toEqual([[SCOPE.companyId, MATRIZ]]);
    expect(data(await sem.send('contador-1', 'GET', BASE)).paymentNotices).toEqual([]);
    const hashes = await Promise.all([com, sem].map(async (fixture) => data(await fixture.send('dono-1', 'POST', `${BASE}/preview`, SCOPE_BODY)).preview.previewHash));
    expect(hashes[0]).toBe(hashes[1]);
  });

  it('prévia → confirmação com o previewHash liga (201); a mesma chave devolve 200; sem confirm 422; prévia velha 409', async () => {
    const { send, events } = await buildFixture();
    const initial = await send('dono-1', 'GET', BASE);
    expect(data(initial).settings).toMatchObject({ establishmentId: MATRIZ, enabled: false, approval: null, openPendings: 0 });

    const preview = await send('dono-1', 'POST', `${BASE}/preview`, SCOPE_BODY);
    expect(preview.statusCode, preview.body).toBe(200);
    const { previewHash, text } = data(preview).preview as { previewHash: string; text: string[] };
    expect(text.join(' ')).toContain('Nota não emitida automaticamente');

    const body = { ...SCOPE_BODY, previewHash, confirm: true, idempotencyKey: 'chave-endpoint-h2-ligar-01' };
    expect(errorCode((await send('dono-1', 'POST', `${BASE}/enable`, { ...body, confirm: false })).body)).toBe('AUTO_ISSUE_CONFIRMATION_REQUIRED');
    const stale = await send('dono-1', 'POST', `${BASE}/enable`, { ...body, models: ['nfe'] });
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale.body)).toBe('FISCAL_PREVIEW_STALE');

    const enabled = await send('dono-1', 'POST', `${BASE}/enable`, body);
    expect(enabled.statusCode, enabled.body).toBe(201);
    expect(data(enabled).settings).toMatchObject({ enabled: true, trigger: 'ao_receber', models: ['nfe', 'nfse'], approval: { previewHash, text } });
    expect((await send('dono-1', 'POST', `${BASE}/enable`, body)).statusCode).toBe(200);
    expect(events.map((event) => event.action)).toEqual(['fiscal_setup.auto_issue.enable']);

    const off = await send('admin-1', 'POST', `${BASE}/disable`, {});
    expect(data(off).settings).toMatchObject({ enabled: false, approval: null });
    expect(events.map((event) => event.action)).toEqual(['fiscal_setup.auto_issue.enable', 'fiscal_setup.auto_issue.disable']);
  });

  it('corpo fora do formato → 400 (campo extra, NFC-e, os dois tipos de NFS-e); estabelecimento de fora → 404', async () => {
    const { send } = await buildFixture();
    expect((await send('dono-1', 'POST', `${BASE}/preview`, { ...SCOPE_BODY, extra: 1 })).statusCode).toBe(400);
    expect((await send('dono-1', 'POST', `${BASE}/preview`, { trigger: 'ao_receber', models: ['nfce'] })).statusCode).toBe(400);
    const both = await send('dono-1', 'POST', `${BASE}/preview`, { trigger: 'ao_receber', models: ['nfse', 'nfse_nacional'] });
    expect(errorCode(both.body)).toBe('AUTO_ISSUE_SCOPE_INVALID');
    const foreign = await send('dono-1', 'GET', `/api/fiscal/v2/auto-issue/${UNKNOWN}`);
    expect(foreign.statusCode).toBe(404);
    expect(errorCode(foreign.body)).toBe('FISCAL_ESTABLISHMENT_NOT_FOUND');
  });
});

describe('FIX-O8 (item 12): erro ao ler o perfil no "só os seus" não vira 403 mudo', () => {
  it('erro inesperado → 500 (não lista vazia nem 403); sem empresa na sessão (erro esperado) → só os seus', async () => {
    const broken = await buildFixture({ failingAccess: new Error('banco de perfis fora SINTETICO') });
    expect((await broken.send('financeiro-1', 'GET', '/api/fiscal/v2/auto-issue/pendings')).statusCode).toBe(500);
    expect((await broken.send('financeiro-1', 'POST', `/api/fiscal/v2/auto-issue/pendings/${UNKNOWN}/resolve`, { resolution: 'feito SINTETICO' })).statusCode).toBe(500);
    const noCompany = await buildFixture({ failingAccess: new AccessContextError() });
    const list = await noCompany.send('financeiro-1', 'GET', '/api/fiscal/v2/auto-issue/pendings');
    expect(list.statusCode).toBe(200);
    expect(JSON.parse(list.body).data).toEqual({ items: [], count: 0, restricted: true, delayedSince: null });
    expect(errorCode((await noCompany.send('financeiro-1', 'POST', `/api/fiscal/v2/auto-issue/pendings/${UNKNOWN}/resolve`, { resolution: 'feito SINTETICO' })).body)).toBe('ACCESS_OWN_ONLY');
  });
});

describe('FIX-O8: emissão automática só na matriz (a venda ainda não tem estabelecimento)', () => {
  it('prévia e ligar numa filial → 409 AUTO_ISSUE_HEAD_OFFICE_ONLY com a próxima ação; nada é gravado', async () => {
    const { send, backend } = await buildFixture();
    const preview = await send('admin-1', 'POST', `/api/fiscal/v2/auto-issue/${FILIAL}/preview`, SCOPE_BODY);
    expect(preview.statusCode).toBe(409);
    expect(errorCode(preview.body)).toBe('AUTO_ISSUE_HEAD_OFFICE_ONLY');
    expect(JSON.parse(preview.body).error.message).toMatch(/matriz/u);
    const enable = await send('admin-1', 'POST', `/api/fiscal/v2/auto-issue/${FILIAL}/enable`,
      { ...SCOPE_BODY, previewHash: 'a'.repeat(64), confirm: true, idempotencyKey: 'chave-endpoint-fixo8-filial-0001' });
    expect(enable.statusCode).toBe(409);
    expect(errorCode(enable.body)).toBe('AUTO_ISSUE_HEAD_OFFICE_ONLY');
    expect(backend.memory.approvals).toHaveLength(0);
    expect((await send('admin-1', 'GET', `/api/fiscal/v2/auto-issue/${FILIAL}`)).statusCode).toBe(200);
  });
});

describe('F4-H2: pendências da emissão automática', () => {
  async function seedPending(backend: ReturnType<typeof inMemoryAutoIssueBackend>) {
    await backend.repository.insertPending(undefined, SCOPE, {
      id: '0c5a0000-0000-4000-8000-0000000000c1', establishmentId: MATRIZ, eventId: '0c5a0000-0000-4000-8000-0000000000e1', eventSeq: '7', dedupeKey: 'produto',
      kind: 'nao_emitida', reasonCode: 'FISCAL_ORIGIN_INCOMPLETE', message: 'Nota não emitida automaticamente: falta o NCM do produto SINTETICO.',
      originKind: 'venda', originId: '0c5a0000-0000-4000-8000-0000000000d1', salesDocumentId: '0c5a0000-0000-4000-8000-0000000000d1', fiscalDocumentId: null,
      standingApprovalId: null, createdBy: 'sistema:emissao-automatica',
    });
  }

  it('financeiro lista e resolve; vendedor ("só os seus") vê lista vazia e não resolve; resolver duas vezes → 409', async () => {
    const { send, backend, events } = await buildFixture();
    await seedPending(backend);
    const list = await send('financeiro-1', 'GET', '/api/fiscal/v2/auto-issue/pendings?status=aberta');
    expect(list.statusCode, list.body).toBe(200);
    expect(data(list)).toMatchObject({ restricted: false, items: [{ id: '0c5a0000-0000-4000-8000-0000000000c1', kind: 'nao_emitida', status: 'aberta' }] });
    expect(data(list).items[0]).not.toHaveProperty('dedupeKey');

    const seller = await send('vendedor-1', 'GET', '/api/fiscal/v2/auto-issue/pendings');
    expect(data(seller)).toEqual({ items: [], count: 0, restricted: true, delayedSince: null });
    expect((await send('vendedor-1', 'POST', '/api/fiscal/v2/auto-issue/pendings/0c5a0000-0000-4000-8000-0000000000c1/resolve', { resolution: 'emiti à mão' })).statusCode).toBe(403);
    expect((await send('atendente-1', 'GET', '/api/fiscal/v2/auto-issue/pendings')).statusCode).toBe(403);

    const resolved = await send('financeiro-1', 'POST', '/api/fiscal/v2/auto-issue/pendings/0c5a0000-0000-4000-8000-0000000000c1/resolve', { resolution: 'Completei o NCM e emiti à mão.' });
    expect(resolved.statusCode, resolved.body).toBe(200);
    expect(data(resolved).pending).toMatchObject({ status: 'resolvida', resolvedBy: 'financeiro-1', resolution: 'Completei o NCM e emiti à mão.' });
    const twice = await send('financeiro-1', 'POST', '/api/fiscal/v2/auto-issue/pendings/0c5a0000-0000-4000-8000-0000000000c1/resolve', { resolution: 'de novo' });
    expect(twice.statusCode).toBe(409);
    expect(errorCode(twice.body)).toBe('AUTO_ISSUE_PENDING_ALREADY_RESOLVED');
    expect((await send('financeiro-1', 'POST', `/api/fiscal/v2/auto-issue/pendings/${UNKNOWN}/resolve`, { resolution: 'nada' })).statusCode).toBe(404);
    expect(events.map((event) => event.action)).toEqual(['fiscal.auto_issue.pending_resolve']);
  });
});

describe('FIX-O9 (item 8): count das pendências (o sino usa o total, não o tamanho da página)', () => {
  it('count = total com os mesmos filtros (além do limit); "só os seus" → count 0 e restricted', async () => {
    const { send, backend } = await buildFixture();
    for (let index = 1; index <= 3; index += 1) {
      await backend.repository.insertPending(undefined, SCOPE, {
        id: `0c5a0000-0000-4000-8000-0000000000c${index}`, establishmentId: MATRIZ, eventId: `0c5a0000-0000-4000-8000-0000000000e${index}`, eventSeq: String(index),
        dedupeKey: 'produto', kind: 'nao_emitida', reasonCode: 'FISCAL_ORIGIN_INCOMPLETE', message: `Nota não emitida automaticamente: SINTETICO ${index}.`,
        originKind: 'venda', originId: `0c5a0000-0000-4000-8000-0000000000d${index}`, salesDocumentId: `0c5a0000-0000-4000-8000-0000000000d${index}`,
        fiscalDocumentId: null, standingApprovalId: null, createdBy: 'sistema:emissao-automatica',
      });
    }
    await send('financeiro-1', 'POST', '/api/fiscal/v2/auto-issue/pendings/0c5a0000-0000-4000-8000-0000000000c3/resolve', { resolution: 'Emiti à mão SINTETICO.' });
    const page = data(await send('financeiro-1', 'GET', '/api/fiscal/v2/auto-issue/pendings?status=aberta&limit=1'));
    expect(page).toMatchObject({ count: 2, restricted: false });
    expect(page.items).toHaveLength(1);
    expect(data(await send('financeiro-1', 'GET', '/api/fiscal/v2/auto-issue/pendings')).count).toBe(3);
    expect(data(await send('financeiro-1', 'GET', `/api/fiscal/v2/auto-issue/pendings?status=aberta&establishmentId=${FILIAL}`)).count).toBe(0);
    expect(data(await send('vendedor-1', 'GET', '/api/fiscal/v2/auto-issue/pendings'))).toEqual({ items: [], count: 0, restricted: true, delayedSince: null });
  });
});

describe('FIX-O8 (item 15): nome de quem agiu, sem depender de GET /api/users e sem e-mail', () => {
  it('ligar devolve enabledByName/approvedByName; pendência devolve createdByName (sistema → null) e resolvedByName', async () => {
    const { send, backend } = await buildFixture();
    const preview = data(await send('dono-1', 'POST', `${BASE}/preview`, SCOPE_BODY)).preview as { previewHash: string };
    const enabled = await send('dono-1', 'POST', `${BASE}/enable`, { ...SCOPE_BODY, previewHash: preview.previewHash, confirm: true, idempotencyKey: 'chave-endpoint-fixo8-nomes-01' });
    expect(data(enabled).settings).toMatchObject({ enabledBy: 'dono-1', enabledByName: 'dono-1', approval: { approvedBy: 'dono-1', approvedByName: 'dono-1' } });
    expect(data(await send('contador-1', 'GET', BASE)).settings).toMatchObject({ enabledByName: 'dono-1', approval: { approvedByName: 'dono-1' } });
    expect(data(await send('contador-1', 'GET', `/api/fiscal/v2/auto-issue/${FILIAL}`)).settings).toMatchObject({ enabledBy: null, enabledByName: null, approval: null });

    await backend.repository.insertPending(undefined, SCOPE, {
      id: '0c5a0000-0000-4000-8000-0000000000c2', establishmentId: MATRIZ, eventId: '0c5a0000-0000-4000-8000-0000000000e2', eventSeq: '8', dedupeKey: 'produto',
      kind: 'nao_emitida', reasonCode: 'FISCAL_ORIGIN_INCOMPLETE', message: 'Nota não emitida automaticamente: falta o NCM do produto SINTETICO.',
      originKind: 'venda', originId: null, salesDocumentId: null, fiscalDocumentId: null, standingApprovalId: null, createdBy: 'sistema:emissao-automatica',
    });
    const list = await send('financeiro-1', 'GET', '/api/fiscal/v2/auto-issue/pendings');
    expect(data(list).items[0]).toMatchObject({ createdBy: 'sistema:emissao-automatica', createdByName: null, resolvedBy: null, resolvedByName: null });
    const resolved = await send('financeiro-1', 'POST', '/api/fiscal/v2/auto-issue/pendings/0c5a0000-0000-4000-8000-0000000000c2/resolve', { resolution: 'Emiti à mão.' });
    expect(data(resolved).pending).toMatchObject({ resolvedBy: 'financeiro-1', resolvedByName: 'financeiro-1', createdByName: null });
    expect(JSON.stringify(data(resolved))).not.toContain('@');
  });
});
