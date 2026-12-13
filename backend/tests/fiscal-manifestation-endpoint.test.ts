import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalReceivedRouteAccess } from '../api/src/access-control/route-inventory/f4-notas-recebidas.js';
import { FiscalArchiveService, inMemoryFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { inMemoryFiscalManifestationBackend, inMemoryFiscalReceivedBackend } from '../api/src/fiscal/received/index.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  presetAllows,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { MemoryArchiveStorage } from './helpers/fiscal-archive-fakes.js';
import { FakeManifestSender } from './helpers/fiscal-manifestation-fakes.js';
import { FakeReceivedClient, MATRIZ_CNPJ, fakeReceivedSource, receivedItem, receivedXml } from './helpers/fiscal-received-fakes.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-F2: rotas da manifestação do destinatário e do download do XML recebido (recurso `fiscal_received`), no app de
 * teste sem banco. Sessão → empresa → RBAC → perfil (403 ANTES de ler o corpo) → zod → serviço.
 *   GET  /api/fiscal/v2/received/:id/manifestation/preview?kind=   editar   prévia com prazo, fonte e previewHash
 *   POST /api/fiscal/v2/received/:id/manifestation                 editar   manifesta (confirmação vinculada à prévia)
 *   GET  /api/fiscal/v2/received/:id/manifestations                ver      histórico com protocolo
 *   GET  /api/fiscal/v2/received/:id/downloads/:fileId        ver      link curto do XML guardado pelo DZ23
 *   GET  /api/fiscal/v2/received/settings/:establishmentId         fiscal_setup: ver      ciência automática (padrão desligada)
 *   PUT  /api/fiscal/v2/received/settings/:establishmentId/auto-acknowledge   fiscal_setup: aprovar (PEND-34)
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const MATRIZ = '11111111-1111-4111-8111-1111111111f2';
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';
const KEY = 'chave-de-envio-SINTETICA-endpoint';

function presetAccess(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { empty?: boolean; overrides?: Partial<Record<AccessTestMember, PresetProfileKey>> } = {}) {
  const clock = { at: new Date('2026-12-10T15:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const archiveBackend = inMemoryFiscalArchiveBackend({ issuance: inMemoryFiscalIssuanceBackend(), establishments: {} });
  const backend = inMemoryFiscalReceivedBackend({
    establishments: [{ ...SCOPE, id: MATRIZ, cnpj: MATRIZ_CNPJ, isHeadOffice: true, active: true, timeZone: 'America/Sao_Paulo' }], archive: archiveBackend.repository,
  });
  const storage = new MemoryArchiveStorage(clock);
  const archive = new FiscalArchiveService({ backend: archiveBackend, storage, clock, received: backend.archivePort });
  const client = new FakeReceivedClient();
  const sender = new FakeManifestSender();
  const manifestationBackend = inMemoryFiscalManifestationBackend(backend);
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };

  const fiscalReceived = { backend, archive, storage, source: fakeReceivedSource(client), clock, audit, manifestSender: sender, manifestationBackend };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalReceived } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    const member = id as AccessTestMember;
    return presetAccess(options.overrides?.[member] ?? ACCESS_TEST_MEMBERS[member].preset);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });

  /** Captura uma NF-e (o XML completo já disponível) e devolve o id. */
  async function receive(seq = 1): Promise<string> {
    const item = receivedItem(seq, { payloadKind: 'completo' });
    client.page(null, { items: [item] });
    client.xml.set(item.accessKey, receivedXml(item));
    const capture = await send('dono-1', 'POST', '/api/fiscal/v2/received/capture', { establishmentId: MATRIZ });
    expect(capture.statusCode).toBe(200);
    clock.at = new Date(clock.at.getTime() + 60 * 60_000);
    return backend.repository.rows.find((row) => row.accessKey === item.accessKey)!.id;
  }

  return { app: context.app, clock, client, sender, backend, manifestationBackend, storage, events, send, receive };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const error = (response: { body: string }) => JSON.parse(response.body).error;

describe('F4-F2: rotas da manifestação do destinatário', () => {
  it('toda rota do plugin tem decisão no fragmento f4-notas-recebidas e vice-versa', async () => {
    const fixture = await buildFixture();
    const registered = fixture.app.routePolicyInventory
      // /:id/returns e /:id/returns/preview são do plugin da devolução (F4-E4, fragmento f4-devolucao); /:id/payable(-suggestion), da conta a pagar sugerida (F4-F3, fragmento f4-recebidas-a-pagar); /:id/product-import, da importação de produtos (FIX-O8, mesmo fragmento).
      // F4-PEND-SRV: /alerts é do sino (fragmento f4-sino-fiscal).
      .filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/fiscal/v2/received') && route.path !== '/api/fiscal/v2/received/alerts' && !/\/:id\/(returns(\/preview)?|payable(-suggestion)?|product-import)$/u.test(route.path))
      .map((route) => `${route.method} ${route.path}`).sort();
    expect(registered).toEqual(Object.keys(fiscalReceivedRouteAccess.routes).sort());
    for (const route of [
      'GET /api/fiscal/v2/received/:id/manifestation/preview', 'POST /api/fiscal/v2/received/:id/manifestation',
      'GET /api/fiscal/v2/received/:id/manifestations', 'GET /api/fiscal/v2/received/:id/downloads/:fileId',
      'GET /api/fiscal/v2/received/settings/:establishmentId', 'PUT /api/fiscal/v2/received/settings/:establishmentId/auto-acknowledge',
    ]) expect(registered, route).toContain(route);
    expect(fiscalReceivedRouteAccess.routes['POST /api/fiscal/v2/received/:id/manifestation']).toMatchObject({ checks: [['fiscal_received', 'edit']] });
    expect(fiscalReceivedRouteAccess.routes['PUT /api/fiscal/v2/received/settings/:establishmentId/auto-acknowledge']).toMatchObject({ checks: [['fiscal_setup', 'approve']] });
  });

  it('manifesta com prévia e confirmação; comprador manifesta; atendente e somente leitura 403 antes do corpo', async () => {
    const fixture = await buildFixture({ overrides: { 'financeiro-1': 'comprador' } });
    const id = await fixture.receive();
    const preview = await fixture.send('financeiro-1', 'GET', `/api/fiscal/v2/received/${id}/manifestation/preview?kind=confirmacao`);
    expect(preview.statusCode).toBe(200);
    expect(data(preview).preview).toMatchObject({ allowed: true, kind: 'confirmacao', eventType: '210200', dueDate: '2027-03-08' });
    const body = { kind: 'confirmacao', previewHash: data(preview).preview.previewHash, idempotencyKey: KEY };

    for (const member of ['atendente-1', 'leitura-1'] as const) {
      const denied = await fixture.send(member, 'POST', `/api/fiscal/v2/received/${id}/manifestation`, body);
      // Somente leitura já para no RBAC (workspace:data:write); o atendente, no perfil. Os dois antes do corpo.
      expect(denied.statusCode, member).toBe(403);
      expect(errorCode(denied.body), member).toMatch(/^(ACCESS_|AUTH_PERMISSION_DENIED)/u);
      // FIX-O13 (item 5): a recusa do papel (RBAC) também fala português e diz a próxima ação (a J2 viu "Permission denied.").
      const parsed = JSON.parse(denied.body) as { error?: { message?: string } | null; message?: string };
      const message = parsed.error?.message ?? parsed.message ?? '';
      expect(message, member).not.toMatch(/Permission denied/iu);
      expect(message, member).toMatch(/^Você não tem permissão para /u);
    }
    expect(fixture.sender.calls).toHaveLength(0);

    const done = await fixture.send('financeiro-1', 'POST', `/api/fiscal/v2/received/${id}/manifestation`, body);
    expect(done.statusCode).toBe(200);
    expect(data(done).manifestation).toMatchObject({ kind: 'confirmacao', result: 'registrado', sequence: 1 });
    expect(data(done).manifestation).not.toHaveProperty('idempotencyKeyHash');
    expect(data(done).received.manifestationStatus).toBe('confirmacao');
    expect(fixture.events.map((event) => event.action)).toContain('fiscal_received.manifested');

    const history = await fixture.send('leitura-1', 'GET', `/api/fiscal/v2/received/${id}/manifestations`);
    expect(history.statusCode).toBe(200);
    expect(data(history).manifestations).toEqual([expect.objectContaining({ kind: 'confirmacao', result: 'registrado' })]);
    expect((await fixture.send('atendente-1', 'GET', `/api/fiscal/v2/received/${id}/manifestations`)).statusCode).toBe(403);
  });

  it('matriz de perfis: prévia e manifestação com fiscal_received.edit', async () => {
    const fixture = await buildFixture();
    for (const member of Object.keys(ACCESS_TEST_MEMBERS) as AccessTestMember[]) {
      const preview = await fixture.send(member, 'GET', `/api/fiscal/v2/received/${UNKNOWN_ID}/manifestation/preview?kind=ciencia`);
      expect(preview.statusCode, member).toBe(presetAllows(member, 'fiscal_received', 'edit') ? 404 : 403);
      const post = await fixture.send(member, 'POST', `/api/fiscal/v2/received/${UNKNOWN_ID}/manifestation`,
        { kind: 'ciencia', previewHash: 'a'.repeat(64), idempotencyKey: KEY });
      expect(post.statusCode, member).toBe(presetAllows(member, 'fiscal_received', 'edit') ? 404 : 403);
    }
  });

  it('fora do prazo → 409 com o prazo e a fonte; não realizada sem justificativa → 422; validação 400', async () => {
    const fixture = await buildFixture();
    const id = await fixture.receive();
    const preview = data(await fixture.send('dono-1', 'GET', `/api/fiscal/v2/received/${id}/manifestation/preview?kind=nao_realizada`)).preview;
    const missing = await fixture.send('dono-1', 'POST', `/api/fiscal/v2/received/${id}/manifestation`,
      { kind: 'nao_realizada', previewHash: preview.previewHash, idempotencyKey: KEY });
    expect([missing.statusCode, errorCode(missing.body)]).toEqual([422, 'FISCAL_MANIFEST_JUSTIFICATION_REQUIRED']);

    fixture.clock.at = new Date('2026-12-20T15:00:00.000Z');
    const late = await fixture.send('dono-1', 'GET', `/api/fiscal/v2/received/${id}/manifestation/preview?kind=ciencia`);
    expect(data(late).preview).toMatchObject({ allowed: false, code: 'FISCAL_MANIFEST_DEADLINE_PASSED', dueDate: '2026-12-18' });
    const refused = await fixture.send('dono-1', 'POST', `/api/fiscal/v2/received/${id}/manifestation`,
      { kind: 'ciencia', previewHash: data(late).preview.previewHash, idempotencyKey: KEY });
    expect([refused.statusCode, errorCode(refused.body)]).toEqual([409, 'FISCAL_MANIFEST_DEADLINE_PASSED']);
    expect(error(refused).details).toMatchObject({ kind: 'ciencia', dueDate: '2026-12-18' });
    expect(error(refused).details.source).toContain('Ajuste SINIEF 07/05');
    expect(fixture.sender.calls).toHaveLength(0);

    expect((await fixture.send('dono-1', 'GET', `/api/fiscal/v2/received/${id}/manifestation/preview?kind=outra`)).statusCode).toBe(400);
    expect((await fixture.send('dono-1', 'POST', `/api/fiscal/v2/received/${id}/manifestation`, { kind: 'ciencia', previewHash: 'x', idempotencyKey: KEY })).statusCode).toBe(400);
    expect((await fixture.send('dono-1', 'POST', `/api/fiscal/v2/received/${id}/manifestation`,
      { kind: 'ciencia', previewHash: 'a'.repeat(64), idempotencyKey: KEY, extra: true })).statusCode).toBe(400);
    expect((await fixture.send('dono-1', 'POST', `/api/fiscal/v2/received/nao-e-uuid/manifestation`,
      { kind: 'ciencia', previewHash: 'a'.repeat(64), idempotencyKey: KEY })).statusCode).toBe(400);
  });

  it('situação incerta → 202 e a nota não muda', async () => {
    const fixture = await buildFixture();
    const id = await fixture.receive();
    fixture.sender.script.push({ status: 'processando', raw: {} });
    const preview = data(await fixture.send('dono-1', 'GET', `/api/fiscal/v2/received/${id}/manifestation/preview?kind=ciencia`)).preview;
    const pending = await fixture.send('dono-1', 'POST', `/api/fiscal/v2/received/${id}/manifestation`,
      { kind: 'ciencia', previewHash: preview.previewHash, idempotencyKey: KEY });
    expect(pending.statusCode).toBe(202);
    expect(data(pending).manifestation.result).toBe('situacao_incerta');
    expect(data(pending).received.manifestationStatus).toBe('sem_manifestacao');
  });

  it('download do XML recebido pelo recurso fiscal_received (link curto, trilha); atendente 403; arquivo de outra nota 404', async () => {
    const fixture = await buildFixture({ overrides: { 'financeiro-1': 'comprador' } });
    const id = await fixture.receive(1);
    const other = await fixture.receive(2);
    const detail = data(await fixture.send('financeiro-1', 'GET', `/api/fiscal/v2/received/${id}`));
    const fileId = detail.received.files.find((file: { kind: string }) => file.kind === 'xml_recebido').id as string;
    const link = await fixture.send('financeiro-1', 'GET', `/api/fiscal/v2/received/${id}/downloads/${fileId}?ttlSeconds=120`);
    expect(link.statusCode).toBe(200);
    expect(data(link)).toMatchObject({ expiresInSeconds: 120, file: { id: fileId, kind: 'xml_recebido' } });
    expect(fixture.storage.open(data(link).url, fixture.clock.now())).toBeInstanceOf(Buffer);
    expect(fixture.storage.signed.at(-1)?.contentDisposition).toContain('xml_recebido');
    expect(fixture.events.map((event) => event.action)).toContain('fiscal_received.file.download_url');

    const denied = await fixture.send('atendente-1', 'GET', `/api/fiscal/v2/received/${id}/downloads/${fileId}`);
    expect(denied.statusCode).toBe(403);
    const wrong = await fixture.send('financeiro-1', 'GET', `/api/fiscal/v2/received/${other}/downloads/${fileId}`);
    expect([wrong.statusCode, errorCode(wrong.body)]).toEqual([404, 'FISCAL_RECEIVED_FILE_NOT_FOUND']);
    expect((await fixture.send('financeiro-1', 'GET', `/api/fiscal/v2/received/${id}/downloads/${fileId}?ttlSeconds=901`)).statusCode).toBe(400);
  });

  it('ciência automática: padrão desligada; ligar exige fiscal_setup aprovar e a prévia', async () => {
    const fixture = await buildFixture();
    const read = await fixture.send('contador-1', 'GET', `/api/fiscal/v2/received/settings/${MATRIZ}`);
    expect(read.statusCode).toBe(200);
    expect(data(read).settings).toMatchObject({ establishmentId: MATRIZ, autoAcknowledge: false, pendency: 'PEND-34' });
    const body = { enabled: true, previewHash: data(read).settings.previewHash };

    const contador = await fixture.send('contador-1', 'PUT', `/api/fiscal/v2/received/settings/${MATRIZ}/auto-acknowledge`, body);
    expect([contador.statusCode, errorCode(contador.body)?.startsWith('ACCESS_')]).toEqual([403, true]);
    expect((await fixture.send('atendente-1', 'GET', `/api/fiscal/v2/received/settings/${MATRIZ}`)).statusCode).toBe(403);
    for (const member of Object.keys(ACCESS_TEST_MEMBERS) as AccessTestMember[]) {
      const put = await fixture.send(member, 'PUT', `/api/fiscal/v2/received/settings/${UNKNOWN_ID}/auto-acknowledge`, body);
      expect(put.statusCode, member).toBe(presetAllows(member, 'fiscal_setup', 'approve') ? 404 : 403);
    }

    const stale = await fixture.send('dono-1', 'PUT', `/api/fiscal/v2/received/settings/${MATRIZ}/auto-acknowledge`, { enabled: true, previewHash: 'c'.repeat(64) });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'FISCAL_RECEIVED_SETUP_PREVIEW_STALE']);
    const on = await fixture.send('dono-1', 'PUT', `/api/fiscal/v2/received/settings/${MATRIZ}/auto-acknowledge`, body);
    expect(on.statusCode).toBe(200);
    expect(data(on).settings).toMatchObject({ autoAcknowledge: true, decidedBy: 'dono-1' });
    expect(fixture.events.map((event) => event.action)).toContain('fiscal_setup.received_auto_acknowledge.changed');
  });

  it('sem perfil (acesso vazio) → 403 antes de qualquer leitura', async () => {
    const fixture = await buildFixture({ empty: true });
    expect((await fixture.send('dono-1', 'GET', `/api/fiscal/v2/received/${UNKNOWN_ID}/manifestations`)).statusCode).toBe(403);
    expect((await fixture.send('dono-1', 'POST', `/api/fiscal/v2/received/${UNKNOWN_ID}/manifestation`, { kind: 'ciencia' })).statusCode).toBe(403);
    expect(fixture.backend.repository.reads).toBe(0);
    expect(fixture.manifestationBackend.repository.reads).toBe(0);
  });
});
