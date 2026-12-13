import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalFilesRouteAccess } from '../api/src/access-control/route-inventory/f4-arquivos-fiscais.js';
import { FiscalArchiveService, inMemoryFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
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
import { MemoryArchiveStorage, bytes, openNotasSimulatorXml, syntheticPdf } from './helpers/fiscal-archive-fakes.js';
import {
  FakeFiscalProvider,
  SINTETICO_CNPJ,
  SINTETICO_EST,
  authorizedOutcome,
  calculations,
  fakeComposer,
  fakeOrigins,
  fakeQuota,
  fakeResolver,
} from './helpers/fiscal-issuance-fakes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-G1: download dos arquivos fiscais PELO DZ23 (não do provedor), no app de teste sem banco.
 *   GET /api/fiscal/v2/documents/:id/files       fiscal: ver   lista os arquivos guardados (sem o conteúdo)
 *   GET /api/fiscal/v2/files/:fileId/download    fiscal: ver   URL assinada curta (300 s padrão, até 900 s)
 * Sessão → empresa → RBAC → perfil (403 ANTES de qualquer leitura) → zod → serviço ("só os seus" pelo dono da operação
 * de origem). Enquanto app.ts não registra o plugin (junção do coordenador), o teste o registra no app de teste.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';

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

async function buildFixture(options: { empty?: boolean; owners?: Record<string, string> } = {}) {
  const clock = { at: new Date('2026-12-10T15:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const issuanceBackend = inMemoryFiscalIssuanceBackend();
  const composer = fakeComposer();
  const issuingProvider = new FakeFiscalProvider();
  let keySeq = 0;
  issuingProvider.issueScript = (_reference, type) => authorizedOutcome(type, ++keySeq);
  const issuance = new FiscalIssuanceService({
    backend: issuanceBackend, origins: fakeOrigins(options.owners ?? {}), composer, calculations: calculations(),
    providers: fakeResolver(issuingProvider), quota: fakeQuota(), clock,
  });
  const backend = inMemoryFiscalArchiveBackend({ issuance: issuanceBackend, establishments: { [SINTETICO_EST]: SINTETICO_CNPJ } });
  const storage = new MemoryArchiveStorage(clock);
  const archive = new FiscalArchiveService({ backend, storage, clock });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };

  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalFiles: { backend, storage, clock, audit } } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });

  let seq = 0;
  const issueWithFiles = async (originId = `77777777-7777-4777-8777-7777777777${String(seq + 1).padStart(2, '0')}`) => {
    seq += 1;
    const { document } = await issuance.issue({ ...SCOPE, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined }, {
      origin: { kind: 'manual', id: originId }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: composer.previewHash(),
      idempotencyKey: `chave-g1-download-${seq}-sintetico`,
    });
    const system = { ...SCOPE, actorId: 'sistema:arquivo-fiscal', actorKind: 'sistema' as const, ownOnly: false, audit: async () => undefined };
    const xml = await archive.storeNow(system, { documentId: document.id, kind: 'xml_autorizado', source: 'open_notas_br',
      body: bytes(openNotasSimulatorXml({ key: document.accessKey!, protocol: document.protocol! })) });
    const pdf = await archive.storeNow(system, { documentId: document.id, kind: 'pdf', source: 'open_notas_br', body: syntheticPdf() });
    return { document, xml, pdf };
  };
  const send = (actor: AccessTestMember, method: HttpMethod, url: string) => sendAs(context.app, actor, { method, url });
  return { app: context.app, clock, storage, events, issueWithFiles, send };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F4-G1: download dos arquivos fiscais', () => {
  it('toda rota do plugin tem decisão no fragmento f4-arquivos-fiscais e vice-versa', async () => {
    const fixture = await buildFixture();
    const registered = fixture.app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/fiscal/v2/') && route.path.includes('/files'))
      .map((route) => `${route.method} ${route.path}`).sort();
    expect(registered).toEqual(Object.keys(fiscalFilesRouteAccess.routes).sort());
    expect(Object.keys(fiscalFilesRouteAccess.routes).sort()).toEqual(['GET /api/fiscal/v2/documents/:id/files', 'GET /api/fiscal/v2/files/:fileId/download']);
  });

  it('download só com fiscal.view e URL expira', async () => {
    const fixture = await buildFixture();
    const { document, xml } = await fixture.issueWithFiles();
    for (const member of Object.keys(ACCESS_TEST_MEMBERS) as AccessTestMember[]) {
      const response = await fixture.send(member, 'GET', `/api/fiscal/v2/files/${xml.fileId}/download`);
      if (presetAllows(member, 'fiscal', 'view')) {
        // O vendedor vê "só os seus": a nota é de uma operação do financeiro → 404 (não 403).
        expect(response.statusCode, member).toBe(member === 'vendedor-1' ? 404 : 200);
      } else {
        expect(response.statusCode, member).toBe(403);
        expect(errorCode(response.body), member).toMatch(/^ACCESS_/u);
      }
    }
    const response = await fixture.send('contador-1', 'GET', `/api/fiscal/v2/files/${xml.fileId}/download`);
    const body = data(response);
    expect(body).toMatchObject({ expiresInSeconds: 300, file: { id: xml.fileId, documentId: document.id, kind: 'xml_autorizado', sha256: xml.sha256 } });
    expect(body.url).toMatch(/^https:\/\/armazenamento\.sintetico\//u);
    expect(body.file).not.toHaveProperty('objectKey');
    const opened = fixture.storage.open(body.url, new Date(fixture.clock.at.getTime() + 299_000));
    expect(Buffer.isBuffer(opened) && opened.toString('utf8').includes(document.accessKey!)).toBe(true);
    expect(fixture.storage.open(body.url, new Date(fixture.clock.at.getTime() + 301_000))).toBe('expirada');
    expect(fixture.storage.signed.at(-1)?.contentDisposition).toContain(`${document.accessKey}-xml_autorizado.xml`);

    const short = data(await fixture.send('contador-1', 'GET', `/api/fiscal/v2/files/${xml.fileId}/download?ttlSeconds=60`));
    expect(short.expiresInSeconds).toBe(60);
    const tooLong = await fixture.send('contador-1', 'GET', `/api/fiscal/v2/files/${xml.fileId}/download?ttlSeconds=901`);
    expect(tooLong.statusCode).toBe(400);
    expect(fixture.events.filter((event) => event.action === 'fiscal.file.download_url').length).toBeGreaterThanOrEqual(2);
  });

  it('lista os arquivos da nota (sem conteúdo nem caminho do objeto); id desconhecido → 404; id malformado → 400', async () => {
    const fixture = await buildFixture();
    const { document, xml, pdf } = await fixture.issueWithFiles();
    const list = await fixture.send('financeiro-1', 'GET', `/api/fiscal/v2/documents/${document.id}/files`);
    expect(list.statusCode).toBe(200);
    const files = data(list).files as Array<Record<string, unknown>>;
    expect(files.map((file) => file.id).sort()).toEqual([xml.fileId, pdf.fileId].sort());
    expect(files.find((file) => file.kind === 'pdf')).toMatchObject({ pdfKind: 'danfe', contentType: 'application/pdf', retentionClass: 'nota_fiscal' });
    for (const file of files) expect(file).not.toHaveProperty('objectKey');
    expect(JSON.stringify(files)).not.toContain('SIMULADOR-DZ23');

    const unknownFile = await fixture.send('financeiro-1', 'GET', `/api/fiscal/v2/files/${UNKNOWN_ID}/download`);
    expect([unknownFile.statusCode, errorCode(unknownFile.body)]).toEqual([404, 'FISCAL_FILE_NOT_FOUND']);
    const unknownDocument = await fixture.send('financeiro-1', 'GET', `/api/fiscal/v2/documents/${UNKNOWN_ID}/files`);
    expect([unknownDocument.statusCode, errorCode(unknownDocument.body)]).toEqual([404, 'FISCAL_DOCUMENT_NOT_FOUND']);
    expect((await fixture.send('financeiro-1', 'GET', '/api/fiscal/v2/files/nao-e-uuid/download')).statusCode).toBe(400);
  });

  it('vendedor "só os seus": arquivo da nota de outra pessoa → 404; o da própria venda abre', async () => {
    const mineOrigin = '77777777-7777-4777-8777-7777777777a1';
    const theirOrigin = '77777777-7777-4777-8777-7777777777a2';
    const fixture = await buildFixture({ owners: { [mineOrigin]: 'vendedor-1', [theirOrigin]: 'vendedor-2' } });
    const mine = await fixture.issueWithFiles(mineOrigin);
    const theirs = await fixture.issueWithFiles(theirOrigin);
    expect((await fixture.send('vendedor-1', 'GET', `/api/fiscal/v2/files/${mine.xml.fileId}/download`)).statusCode).toBe(200);
    const foreign = await fixture.send('vendedor-1', 'GET', `/api/fiscal/v2/files/${theirs.xml.fileId}/download`);
    expect([foreign.statusCode, errorCode(foreign.body)]).toEqual([404, 'FISCAL_FILE_NOT_FOUND']);
    const foreignList = await fixture.send('vendedor-1', 'GET', `/api/fiscal/v2/documents/${theirs.document.id}/files`);
    expect(foreignList.statusCode).toBe(404);
    expect((await fixture.send('dono-1', 'GET', `/api/fiscal/v2/files/${theirs.xml.fileId}/download`)).statusCode).toBe(200);
  });

  it('sem perfil (acesso vazio) → 403 antes de qualquer leitura', async () => {
    const fixture = await buildFixture({ empty: true });
    const response = await fixture.send('contador-1', 'GET', `/api/fiscal/v2/files/${UNKNOWN_ID}/download`);
    expect(response.statusCode).toBe(403);
  });
});
