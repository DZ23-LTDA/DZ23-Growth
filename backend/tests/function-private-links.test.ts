/**
 * F7-FIX-SEG-3 (M1, M2, B2 e B3): o link privado entregue a uma IA, sem banco. Dados SINTETICOS.
 */
import { randomBytes, randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PUBLIC_SCOPE_KEYS } from '../shared/src/public-scopes.js';
import { successResponse } from '../api/src/core/responses.js';
import { MAX_SELECTION_DOCUMENTS } from '../api/src/fiscal/delivery/delivery.types.js';
import { FiscalSelectionDownloadService } from '../api/src/fiscal/delivery/selection-download.service.js';
import { PRIVATE_LINK_PATH, openLink, withPrivateLinks, withoutAddresses } from '../api/src/function-catalog/private-links.js';
import { registerFunctionFileRoutes } from '../api/src/plugins/function-files.js';

import type { FastifyInstance } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { PrivateLinkContext } from '../api/src/function-catalog/private-links.js';
import type { SignedDownload } from '../api/src/storage/signed-url/download-recorder.js';

const SECRET = 'placeholder-jwt-secret-at-least-32-chars';
const NOW = new Date('2027-01-10T12:00:00Z');
const STORAGE = { bucket: 'dz23-sintetico', endpoints: ['https://arquivos.dz23.exemplo', 'http://minio:9000'] };
const DIRECT = 'https://arquivos.dz23.exemplo/dz23-sintetico/tenants/t/companies/c/sofia-media/2027/01/x-foto.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=abc123';

const context = (over: Partial<PrivateLinkContext> = {}): PrivateLinkContext => ({
  tenantId: 'inquilino-sintetico', companyId: 'empresa-sintetica', userId: randomUUID(), connectionId: randomUUID(), scopes: [...PUBLIC_SCOPE_KEYS],
  functionKey: 'fiscal.notas_baixar', baseUrl: 'https://api.dz23.exemplo', secret: SECRET, now: NOW, storage: STORAGE, ...over,
});
const none: ReadonlyMap<string, SignedDownload> = new Map();
const recorded = (url: string, over: Partial<SignedDownload> = {}) => new Map([[url, { key: 'tenants/t/nota.pdf', ttlSeconds: 60, ...over }]]);
const tokenOf = (link: string) => new URL(link).searchParams.get('t')!;

/** O link que a tela de notas gera de verdade, com o máximo de notas. */
async function selectionLink(count: number): Promise<{ url: string; open: (token: string) => Promise<unknown>; ids: string[] }> {
  const ids = Array.from({ length: count }, () => randomUUID());
  const seen: string[][] = [];
  const selection = async (_tx: unknown, _scope: unknown, { documentIds }: { documentIds: string[] }) => {
    seen.push(documentIds);
    return { documents: documentIds.map((id) => ({ id, accessKey: null, status: 'authorized', environment: 'producao', documentCents: 100 })), files: documentIds.map((id) => ({ fileId: randomUUID(), documentId: id, eventId: null, kind: 'pdf', objectKey: id, sizeBytes: 1, sha256: '6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b' })) };
  };
  const service = new FiscalSelectionDownloadService({
    backend: { transaction: async (_scope: unknown, work: (tx: unknown) => unknown) => work({}), repository: { selection } } as never,
    storage: { getObject: async () => ({ body: Buffer.from('1') }) } as never, clock: { now: () => new Date() }, linkSecret: SECRET, publicBaseUrl: 'https://api.dz23.exemplo',
  });
  const link = await service.requestLink({ tenantId: randomUUID(), companyId: randomUUID(), actorId: randomUUID(), ownOnly: true, audit: async () => undefined } as never, { documentIds: ids });
  return { url: link.url, ids, open: async (token) => service.open(token) };
}

describe('M1: o link privado serve até o máximo de notas permitido', () => {
  it.each([1, 38, 39, 47, MAX_SELECTION_DOCUMENTS])('%i nota(s), com todas as permissões, abre', async (count) => {
    const { url } = await selectionLink(count);
    const link = withPrivateLinks(url, none, () => context()) as string;
    expect(link).toContain(PRIVATE_LINK_PATH);
    expect(openLink(SECRET, tokenOf(link), NOW)?.target).toEqual({ url: new URL(url).pathname + new URL(url).search });
    // Cabe numa linha de pedido do nginx (8 KiB por padrão).
    expect(link.length).toBeLessThan(7_500);
  });

  it('link que não abriria não é entregue: sai um aviso no lugar, e quem chama fica sabendo', () => {
    const problems: string[] = [];
    const out = withPrivateLinks('https://x.exemplo/arquivo', recorded('https://x.exemplo/arquivo', { contentDisposition: 'a'.repeat(9_000) }), () => context(), (problem) => { problems.push(problem); });
    expect(out).not.toMatch(/https?:/u);
    expect(problems).toEqual(['link_grande']);
  });
});

describe('M2: endereço direto do armazenamento nunca sai para uma IA', () => {
  it.each([
    ['assinado, no nosso balde', DIRECT],
    ['do nosso balde, pelo endereço interno, sem assinatura', 'http://minio:9000/dz23-sintetico/tenants/t/x.jpg'],
    ['assinado, de outro armazenamento', 'https://outro.exemplo/balde/x.jpg?x-amz-signature=abc'],
    ['com o & escrito como &amp;', DIRECT.replaceAll('&', '&amp;')],
    ['dentro de outro endereço', `https://leitor.exemplo/?abrir=${encodeURIComponent(DIRECT)}`],
    ['assinado pelo Google', 'https://storage.googleapis.com/b/x.jpg?X-Goog-Signature=abc'],
  ])('%s: é retirado, e não embrulhado', (_name, url) => {
    const problems: string[] = [];
    const out = JSON.stringify(withPrivateLinks({ messages: [{ body: `veja ${url} agora`, media: { url } }] }, none, () => context(), (problem) => { problems.push(problem); }));
    expect(out).not.toMatch(/https?:/u);
    expect(out).toContain('veja [link retirado');
    expect(out).toContain(' agora');
    expect(problems).toEqual(['endereco_direto', 'endereco_direto']);
  });

  it('o que não é endereço de arquivo do sistema fica como está; o anotado nesta chamada vira link privado', () => {
    const problems: string[] = [];
    const run = (value: unknown, downloads = none) => withPrivateLinks(value, downloads, () => context(), (problem) => { problems.push(problem); });
    for (const same of ['https://site.exemplo/x?t=1', 'https://arquivos.dz23.exemplo/outro-balde/x', 'veja (https://site.exemplo/a).', 7, null, true]) expect(run(same)).toEqual(same);
    expect(tokenOf(run(DIRECT, recorded(DIRECT)) as string)).toBeTruthy();
    expect(problems).toEqual([]);
  });
});

describe('F7-FIX-K4 (PEND-211, item 2): a chave do arquivo no armazenamento também não sai', () => {
  it('em qualquer campo e no meio de um texto; o resto fica', () => {
    const problems: string[] = [];
    const key = 'tenants/t/companies/c/sofia-media/2027/01/x-foto.jpg';
    const out = withPrivateLinks({ media: { objectKey: key, mimeType: 'image/jpeg' }, body: `veja ${key} agora`, note: 'tenants e companies' }, none, () => context(), (problem) => { problems.push(problem); });
    expect(JSON.stringify(out)).not.toContain('tenants/');
    expect(out).toMatchObject({ media: { mimeType: 'image/jpeg' }, note: 'tenants e companies' });
    expect((out as { body: string }).body).toMatch(/^veja \[link retirado.*\] agora$/u);
    expect(problems).toEqual(['chave_direta', 'chave_direta']);
  });
});

describe('F7-FIX-K4 (triagem 33): a resposta guardada da ação perde o endereço, e não a frase', () => {
  it('retira só o endereço assinado e o do armazenamento; o resto do texto e o endereço comum ficam', () => {
    expect(withoutAddresses({ notes: 'Item em https://loja.exemplo/item?ref=1 com desconto', site: 'https://loja.exemplo', list: ['ok', 'HTTPS://x.exemplo/a.pdf?sig=SEGREDO&b="c'] }))
      .toEqual({ notes: 'Item em [Abra no DZ23] com desconto', site: 'https://loja.exemplo', list: ['ok', '[Abra no DZ23]'] });
    for (const text of ['veja https://arquivos.exemplo/balde/tenants/t/companies/c/nota/2027/01/x.pdf agora', 'veja tenants/t/companies/c/nota/2027/01/x.pdf agora', `veja https://${['u', 'SEGREDO'].join(':')}@x.exemplo/a agora`, 'veja https://x.exemplo/a#token=SEGREDO agora']) {
      expect(withoutAddresses(text), text).toMatch(/^veja \[.+\] agora$/u);
      expect(withoutAddresses(text)).not.toMatch(/SEGREDO|tenants\//u);
    }
  });
});

describe('B2 e B3', () => {
  it('B2: o link de uma IA vale no máximo 5 minutos, mesmo que o da tela valha 15', () => {
    const problems: string[] = [];
    const link = withPrivateLinks('https://x.exemplo/a', recorded('https://x.exemplo/a', { ttlSeconds: 900 }), () => context(), (problem) => { problems.push(problem); }) as string;
    expect(openLink(SECRET, tokenOf(link), new Date(NOW.getTime() + 299_000))).not.toBeNull();
    expect(openLink(SECRET, tokenOf(link), new Date(NOW.getTime() + 301_000))).toBeNull();
    expect(problems).toEqual(['prazo_menor']);
  });

  it('B3: texto de cliente com endereço malformado não derruba a consulta', async () => {
    const { url } = await selectionLink(1);
    const out = withPrivateLinks(`http://[ruim e http://%zz e http://a:99999/ e (${url}).`, none, () => context()) as string;
    expect(out).toContain('http://[ruim e http://%zz e http://a:99999/ e (https://api.dz23.exemplo/api/public/function-files?t=');
    expect(out).toMatch(/\)\.$/u);
  });
});

describe('B2: a rota do arquivo confere o perfil da pessoa AGORA', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

  async function setup(route: string, limit?: number) {
    const state = { access: { profileId: 'p', profileName: 'P', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' }, grants: [{ resource: 'fiscal', actions: ['view'], ownOnly: false }] } as EffectiveAccess, ok: true };
    const personNow = vi.fn(async () => (state.ok ? { ok: true, person: { access: state.access } } : { ok: false, reason: 'pausada' }));
    const app = Fastify();
    apps.push(app);
    app.setErrorHandler((error: Error & { statusCode?: number; code?: string }, _request, reply) => reply.code(error.statusCode ?? 500).send({ success: false, error: { code: error.code, message: error.message } }));
    for (const [name, value] of Object.entries({
      config: { get: () => SECRET }, getFunctionCatalog: () => ({ get: () => ({ key: 'fiscal.prova', route }) }), oauthServer: { principals: { personNow } },
      database: { withTenantScope: async () => ({ status: 'ok' }) }, storage: { getObject: async () => ({ body: Buffer.from('PDF'), contentType: 'application/pdf' }) },
    })) app.decorate(name as never, value as never);
    const selection = await selectionLink(limit ?? 1);
    app.get<{ Querystring: { t: string } }>('/api/public/fiscal/selection', async (request, reply) => { await selection.open(request.query.t); return reply.header('content-type', 'application/zip').send(Buffer.from('ZIP')); });
    app.get('/api/outra', async (request) => successResponse({}, request.id));
    await registerFunctionFileRoutes(app);
    await app.ready();
    const get = async (link: unknown) => { const url = new URL(link as string); return app.inject({ method: 'GET', url: url.pathname + url.search }); };
    const wrapNow = (value: string, downloads = none) => withPrivateLinks(value, downloads, () => context({ now: new Date() }));
    return { state, get, personNow, selection, wrapNow, file: wrapNow('https://x.exemplo/a', recorded('https://x.exemplo/a')) };
  }

  it('perdeu a permissão da função: 404; recuperou: volta a valer', async () => {
    const t = await setup('GET /api/fiscal/v2/files/:fileId/download');
    expect((await t.get(t.file)).body).toBe('PDF');
    t.state.access = { ...t.state.access, grants: [{ resource: 'fiscal', actions: ['create'], ownOnly: false }] };
    expect((await t.get(t.file)).statusCode).toBe(404);
    t.state.access = { ...t.state.access, grants: [{ resource: 'fiscal', actions: ['view'], ownOnly: true }] };
    expect((await t.get(t.file)).statusCode).toBe(200);
    // Lê o perfil inteiro, como o despacho, e não o recorte das permissões da API.
    expect(t.personNow.mock.calls[0]).toHaveLength(2);
  });

  it('rota sem decisão de acesso: 404', async () => {
    const t = await setup('GET /api/nao-existe');
    expect((await t.get(t.file)).statusCode).toBe(404);
  });

  it('F7-FIX-K4 (PEND-211, item 5): função que exige duas permissões não solta o arquivo com uma só', async () => {
    const t = await setup('GET /api/reports/indicators/customer-health');
    const grant = (resource: string) => ({ resource, actions: ['view'], ownOnly: false }) as EffectiveAccess['grants'][number];
    t.state.access = { ...t.state.access, grants: [grant('reports')] };
    expect((await t.get(t.file)).statusCode).toBe(404);
    t.state.access = { ...t.state.access, grants: [grant('reports'), grant('customers')] };
    expect((await t.get(t.file)).body).toBe('PDF');
  });

  it('M1: o ZIP de 50 notas baixa pela rota; com a conexão pausada, 404', async () => {
    const t = await setup('POST /api/fiscal/v2/documents/download-selection', MAX_SELECTION_DOCUMENTS);
    const link = t.wrapNow(t.selection.url);
    expect((await t.get(link)).body).toBe('ZIP');
    t.state.ok = false;
    expect((await t.get(link)).statusCode).toBe(404);
  });

  it('conteúdo que não é nosso: 404', async () => {
    const t = await setup('GET /api/fiscal/v2/files/:fileId/download');
    for (const token of ['', 'x', randomBytes(200).toString('base64url'), 'A'.repeat(9_000)]) expect((await t.get(`https://a.exemplo${PRIVATE_LINK_PATH}?t=${token}`)).statusCode).toBe(404);
  });
});
