import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { sofiaExtractionsRouteAccess } from '../api/src/access-control/route-inventory/f7-sofia-extracoes.js';
import { InMemoryExtractionRepository } from '../api/src/ai/extraction/index.js';
import { InMemoryFinancePartyReader } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { inMemoryFinanceSetupBackend } from '../api/src/finance/setup/setup.service.js';
import { InMemoryFinanceAttachmentStore, inMemoryFinanceTitlesBackend } from '../api/src/plugins/finance-titles.js';
import { registerSofiaExtractionsRoutes } from '../api/src/plugins/sofia-extractions.js';
import { syntheticPdf } from './f3-pdf-fixtures.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, accessTestToken, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { SofiaExtractionsPluginDependencies } from '../api/src/plugins/sofia-extractions.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/* F7-C4: as rotas da leitura de arquivo. Ordem: sessão, empresa, perfil e só então o corpo. Em memória; SINTETICO. */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const NOW = new Date('2027-01-10T15:00:00.000Z');
const PDF = syntheticPdf([[[40, 700, 'Valor: R$ 1.234,56'], [40, 680, 'Vencimento 20/01/2027']]]);
const MISSING = '44444444-4444-4444-8444-444444444444';
const fields = { direction: 'pagar', amountCents: 123456, installments: [{ dueDate: '2027-01-20', amountCents: 123456 }], description: 'Conta SINTETICA', categoryId: defaultCategoryId(SCOPE, 'aluguel'), competenceDate: '2027-01-10' };

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (open.length) await open.pop()!();
});

async function fixture(options: { empty?: boolean; authKind?: 'delegado' | 'chave_api' } = {}) {
  const setup = inMemoryFinanceSetupBackend({ now: () => NOW }).memory.repository;
  await setup.provisionDefaults(SCOPE);
  const titles = inMemoryFinanceTitlesBackend({ setup, parties: new InMemoryFinancePartyReader(), now: () => NOW });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request: FastifyRequest, event) => { events.push(event); } };
  const repository = new InMemoryExtractionRepository();
  const dependencies: SofiaExtractionsPluginDependencies = { titles, repository, files: new InMemoryFinanceAttachmentStore(), mediaReader: null, audit, now: () => NOW };
  const context = await buildTestApp({}, { ...accessTestMemberData(), sofiaExtractions: dependencies } as Parameters<typeof buildTestApp>[1]);
  open.push(() => context.close());
  if (options.authKind) context.app.addHook('preParsing', async (request) => { request.authKind = options.authKind!; });
  // Até a junção do app.ts, o teste registra o plugin.
  if (!context.app.hasRoute({ method: 'POST', url: '/api/sofia/extractions' })) await registerSofiaExtractionsRoutes(context.app, dependencies);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    const member = ACCESS_TEST_MEMBERS[(request.actor?.id ?? '') as AccessTestMember];
    if (options.empty || !member) return EMPTY_ACCESS;
    const profile = PRESET_PROFILES[member.preset];
    return { profileId: 'p', profileName: profile.name, isOwner: profile.isOwner, grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
      scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
  });
  const send = (method: HttpMethod, url: string, payload?: unknown, actor: AccessTestMember = 'admin-1') => sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  const upload = async (content: Buffer, extra: Record<string, string> = {}, type = 'application/pdf', actor: AccessTestMember = 'admin-1', headers: Record<string, string> = {}) => {
    const mark = '----dz23c4';
    const texts = Object.entries(extra).map(([name, value]) => `--${mark}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('');
    const payload = Buffer.concat([Buffer.from(`${texts}--${mark}\r\nContent-Disposition: form-data; name="file"; filename="conta.pdf"\r\nContent-Type: ${type}\r\n\r\n`), content, Buffer.from(`\r\n--${mark}--\r\n`)]);
    return context.app.inject({ method: 'POST', url: '/api/sofia/extractions', payload, headers: { authorization: `Bearer ${await accessTestToken(actor)}`, 'content-type': `multipart/form-data; boundary=${mark}`, ...headers } });
  };
  return { app: context.app, send, upload, events, repository, titles };
}
const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F7-C4: rotas da leitura', { timeout: 90_000 }, () => {
  it('toda rota tem decisão no fragmento e vice-versa', async () => {
    const { app } = await fixture();
    const registered = [...new Set(app.routePolicyInventory.filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/sofia/extractions')).map((route) => `${route.method} ${route.path}`))];
    expect(registered.sort()).toEqual(Object.keys(sofiaExtractionsRouteAccess.routes).sort());
    expect(registered).toHaveLength(4);
  });

  it('perfil vazio: 403 antes do corpo; sem sessão: 401', async () => {
    const f = await fixture({ empty: true });
    for (const route of Object.keys(sofiaExtractionsRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await f.send(method, path.replace(':id', MISSING), method === 'GET' ? undefined : { campoQueNaoExiste: true });
      expect([route, response.statusCode, errorCode(response.body)?.startsWith('ACCESS_')]).toEqual([route, 403, true]);
      expect((await f.app.inject({ method, url: path.replace(':id', MISSING) })).statusCode).toBe(401);
    }
    expect((await f.upload(PDF)).statusCode).toBe(403);
    expect(f.repository.size()).toBe(0);
  });

  it('enviar, ver a prévia e confirmar: um título; repetir a confirmação devolve o mesmo', async () => {
    const f = await fixture();
    const sent = await f.upload(PDF, { documentKind: 'nota_ou_recibo', allowExternalReading: 'false' });
    expect(sent.statusCode, sent.body).toBe(201);
    const { id } = data(sent);
    expect((await f.upload(PDF)).statusCode).toBe(200);
    expect(data(await f.send('GET', `/api/sofia/extractions/${id}`)).fields[0]).toMatchObject({ name: 'amountCents', value: 123456, source: 'Valor: R$ 1.234,56' });
    const shown = await f.send('POST', `/api/sofia/extractions/${id}/confirm`, { fields });
    expect([shown.statusCode, data(shown).confirmed]).toEqual([200, false]);
    const stale = await f.send('POST', `/api/sofia/extractions/${id}/confirm`, { fields: { ...fields, description: 'Outra' }, previewHash: data(shown).previewHash });
    expect([stale.statusCode, errorCode(stale.body), JSON.parse(stale.body).error.details.preview.title.description]).toEqual([409, 'SOFIA_EXTRACTION_PREVIEW_STALE', 'Outra']);
    const body = { fields, previewHash: data(shown).previewHash };
    const done = await f.send('POST', `/api/sofia/extractions/${id}/confirm`, body);
    expect(done.statusCode, done.body).toBe(201);
    const again = await f.send('POST', `/api/sofia/extractions/${id}/confirm`, body);
    expect([again.statusCode, data(again).documentId, data(again).replayed]).toEqual([200, data(done).documentId, true]);
    expect(f.events.map((event) => event.action)).toEqual(['sofia.extraction.create', 'finance.document.create', 'finance.attachment.create', 'sofia.extraction.confirm']);
  });

  it('arquivo grande pelo cabeçalho, tipo falso, sem arquivo e campo desconhecido: recusados sem gravar nada', async () => {
    const f = await fixture();
    const png = Buffer.from('89504e470d0a1a0a0000', 'hex');
    expect(errorCode((await f.upload(png)).body)).toBe('SOFIA_FILE_TYPE_MISMATCH');
    expect(errorCode((await f.upload(PDF, { inventado: '1' })).body)).toBe('SOFIA_FILE_REQUIRED');
    expect((await f.upload(PDF, { documentKind: 'qualquer' })).statusCode).toBe(400);
    expect((await f.upload(Buffer.alloc(11 * 1024 * 1024, 0x20))).statusCode).toBe(413);
    expect(f.repository.size()).toBe(0);
  });

  it('id inexistente ou fora do formato: 404 igual', async () => {
    const f = await fixture();
    for (const id of [MISSING, 'nao-e-uuid']) {
      const response = await f.send('GET', `/api/sofia/extractions/${id}`);
      expect([response.statusCode, errorCode(response.body)]).toEqual([404, 'SOFIA_EXTRACTION_NOT_FOUND']);
    }
  });

  it.each(['delegado', 'chave_api'] as const)('%s não confirma nem recusa: só a sessão de uma pessoa', async (authKind) => {
    const f = await fixture({ authKind });
    for (const action of ['confirm', 'refuse']) {
      const response = await f.send('POST', `/api/sofia/extractions/${MISSING}/${action}`, action === 'confirm' ? { fields } : {});
      expect([response.statusCode, errorCode(response.body)]).toEqual([403, 'SOFIA_EXTRACTION_HUMAN_REQUIRED']);
    }
  });

  it('recusar apaga os trechos e libera o reenvio', async () => {
    const f = await fixture();
    const { id } = data(await f.upload(PDF));
    expect(data(await f.send('POST', `/api/sofia/extractions/${id}/refuse`, {}))).toMatchObject({ status: 'recusada', fields: [] });
    const again = await f.upload(PDF);
    expect([again.statusCode, data(again).id === id]).toEqual([201, false]);
  });
});
