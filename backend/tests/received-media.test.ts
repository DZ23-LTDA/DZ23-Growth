/**
 * F7-FIX-SEG-3 (M2): a mídia recebida no WhatsApp fica guardada pela CHAVE; o endereço nasce a cada leitura. Sem banco. Dados SINTETICOS.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SofiaEnterpriseActionsService } from '../api/src/ai/sofia/enterprise/sofia-enterprise.actions.js';
import { withPrivateLinks } from '../api/src/function-catalog/private-links.js';
import { noteDownload, recordDownloads } from '../api/src/storage/signed-url/download-recorder.js';
import { withMediaLinks, withoutMediaLinks } from '../api/src/workspace-records/received-media.js';
import { buildTestApp } from './helpers/app.js';

const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const KEY = 'tenants/tenant_1/companies/company-1/sofia-media/2027/01/wamid-foto.jpg';
const STALE = `https://arquivos.exemplo/balde/${KEY}?X-Amz-Date=antigo&X-Amz-Signature=VELHA`;
const thread = (...media: unknown[]) => ({ id: 't1', recordType: 'inbox_thread', customer: 'Cliente SINTETICO', messages: media.map((item, index) => ({ id: `m${index}`, body: 'x', ...(item ? { media: item } : {}) })) });
const mediaOf = (record: unknown) => (record as { messages: { media?: Record<string, unknown> }[] }).messages.map((message) => message.media);

function fakeStorage(fail = false) {
  return {
    getConfig: () => ({ bucket: 'balde', signedUrlEndpoint: 'https://arquivos.exemplo', endpoint: 'http://minio:9000', internalUrl: 'http://minio:9000', signedUrlTtlSeconds: 600 }),
    createSignedDownloadUrl: vi.fn(async ({ key }: { key: string }) => { if (fail) throw new Error('fora SINTETICO'); return `https://arquivos.exemplo/balde/${key}?X-Amz-Signature=NOVA`; }),
  } as never;
}

describe('a leitura gera o endereço na hora', () => {
  it('pela chave guardada, com o prazo que o armazenamento aceita', async () => {
    const storage = fakeStorage();
    const [media] = mediaOf(await withMediaLinks(storage, scope, thread({ objectKey: KEY, mimeType: 'image/jpeg' })));
    // F7-FIX-K4 (PEND-211, item 2): este teste exigia a chave na leitura. Ela é o endereço interno do arquivo, nenhuma tela a usa, e uma IA conectada a recebia.
    expect(media).toEqual({ mimeType: 'image/jpeg', url: `https://arquivos.exemplo/balde/${KEY}?X-Amz-Signature=NOVA` });
    expect((storage as { createSignedDownloadUrl: ReturnType<typeof vi.fn> }).createSignedDownloadUrl).toHaveBeenCalledWith({ key: KEY, ttlSeconds: 600 });
  });

  it('conversa antiga: o endereço guardado vira um novo; o de outra empresa, de outra pasta ou que sobe de pasta sai', async () => {
    const other = KEY.replace('company-1', 'company-2');
    const run = async (media: unknown) => mediaOf(await withMediaLinks(fakeStorage(), scope, thread(media)))[0];
    expect((await run({ url: STALE }))!.url).toMatch(/NOVA$/u);
    for (const url of [STALE.replace('company-1', 'company-2'), STALE.replace('sofia-media', 'fiscal'), 'https://arquivos.exemplo/balde/tenants/tenant_1/companies/company-1/sofia-media/..%2F..%2Ffiscal/x']) {
      expect(await run({ url, caption: 'c' }), url).toEqual({ caption: 'c' });
    }
    expect(await run({ objectKey: other, mimeType: 'a/b' })).toEqual({ mimeType: 'a/b' });
    expect(await run({ objectKey: `${KEY}/../../../../fiscal/x` })).toEqual({});
    // Endereço de fora do sistema fica como veio.
    expect(await run({ url: 'https://site.exemplo/foto.jpg' })).toEqual({ url: 'https://site.exemplo/foto.jpg' });
  });

  it('armazenamento fora do ar ou ausente: a conversa aparece, sem o endereço', async () => {
    for (const storage of [fakeStorage(true), undefined]) expect(mediaOf(await withMediaLinks(storage, scope, thread({ objectKey: KEY }, null)))).toEqual([{}, undefined]); // F7-FIX-K4: sem endereço, a chave também não sai.
    const plain = { id: 'x', messages: 'nada' };
    expect(await withMediaLinks(fakeStorage(), scope, plain)).toEqual(plain);
  });
});

describe('a gravação nunca guarda o endereço', () => {
  it('F7-FIX-K4: quem leu sem a chave e salvou a conversa de volta não perde o arquivo', () => {
    const previous = thread({ objectKey: KEY, mimeType: 'a/b' }, { objectKey: KEY });
    const back = (media: unknown) => mediaOf(withoutMediaLinks(fakeStorage(), scope, thread(media), previous))[0];
    // Armazenamento fora do ar na leitura; endereço novo da tela; link privado que uma IA recebeu.
    for (const media of [{ mimeType: 'a/b' }, { mimeType: 'a/b', url: STALE }, { mimeType: 'a/b', url: 'https://api.exemplo/api/public/function-files?t=x' }]) expect(back(media)).toEqual({ mimeType: 'a/b', objectKey: KEY });
    // Mensagem que não existia não ganha arquivo de ninguém.
    expect(mediaOf(withoutMediaLinks(fakeStorage(), scope, { id: 't1', messages: [{ id: 'outra', media: { mimeType: 'a/b' } }] }, previous))).toEqual([{ mimeType: 'a/b' }]);
  });

  it('troca o nosso endereço pela chave; o de fora fica', () => {
    const saved = withoutMediaLinks(fakeStorage(), scope, thread({ url: STALE, mimeType: 'a/b' }, { objectKey: KEY, url: 'https://api.exemplo/api/public/function-files?t=x' }, { url: 'https://site.exemplo/a.jpg' }, { url: STALE.replace('company-1', 'company-2') }));
    expect(mediaOf(saved)).toEqual([{ objectKey: KEY, mimeType: 'a/b' }, { objectKey: KEY }, { url: 'https://site.exemplo/a.jpg' }, {}]);
  });
});

describe('nas rotas da tela', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });

  it('lista, detalhe e edição devolvem endereço novo, anotado; o guardado fica só com a chave', async () => {
    const { app, close: end } = await buildTestApp();
    close = end;
    const now = Math.floor(Date.now() / 1_000);
    const authorization = `Bearer ${await new SignJWT({ tenantId: scope.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [scope] })
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('manager-1').setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'))}`;
    const { signedUrlEndpoint, bucket } = app.storage.getConfig();
    const old = `${signedUrlEndpoint.replace(/\/+$/u, '')}/${bucket}/${KEY}?X-Amz-Signature=VELHA`;
    const id = randomUUID();
    let stored: Record<string, unknown> = { ...thread({ url: old }), id };
    vi.spyOn(app.workspaceRecords, 'list').mockImplementation(async (input) => ({ items: input.resource === 'whatsapp' ? [stored] : [], total: 1, page: 1, pageSize: 20 }));
    vi.spyOn(app.workspaceRecords, 'get').mockImplementation(async () => stored);
    vi.spyOn(app.workspaceRecords, 'update').mockImplementation(async ({ data }) => (stored = { ...stored, ...data }));
    vi.spyOn(app.storage, 'createSignedDownloadUrl').mockImplementation(async ({ key, ttlSeconds }) => { const url = `${signedUrlEndpoint}/${bucket}/${key}?X-Amz-Signature=NOVA`; noteDownload(url, { key, ttlSeconds }); return url; });
    const call = (method: 'GET' | 'PATCH', url: string, payload?: object) => recordDownloads(async (links) => {
      const answer = await app.inject({ method, url, headers: { authorization }, ...(payload ? { payload } : {}) });
      expect(answer.statusCode, answer.body).toBe(200);
      return { data: answer.json().data, links: [...links.keys()] };
    });
    const list = await call('GET', '/api/whatsapp?companyId=company-1');
    const detail = await call('GET', `/api/whatsapp/${id}?companyId=company-1`);
    const edited = await call('PATCH', `/api/whatsapp/${id}?companyId=company-1`, { messages: detail.data.messages });
    for (const { record, links } of [{ record: list.data.items.find((item: { id: string }) => item.id === id), links: list.links }, { record: detail.data, links: detail.links }, { record: edited.data, links: edited.links }]) {
      const url = mediaOf(record)[0]!.url as string;
      expect(url).toContain('X-Amz-Signature=');
      expect(url).not.toContain('VELHA');
      expect(mediaOf(record)[0]).not.toHaveProperty('objectKey');
      expect(links).toContain(url);
    }
    expect(JSON.stringify(stored)).not.toMatch(/X-Amz/u);
    expect(mediaOf(stored)[0]).toMatchObject({ objectKey: KEY });
  });
});

describe('volume (PEND-211)', () => {
  it('100 conversas com 2.000 mídias: cada uma sai com o endereço da sua, e o despacho troca todas pelo link privado', async () => {
    const { app, close } = await buildTestApp();
    try {
      const now = Math.floor(Date.now() / 1_000);
      const authorization = `Bearer ${await new SignJWT({ tenantId: scope.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [scope] })
        .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('manager-1').setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'))}`;
      const { signedUrlEndpoint, bucket } = app.storage.getConfig();
      const keyFor = (conversation: number, message: number) => KEY.replace('wamid-foto', `c${conversation}-m${message}`);
      const conversations = Array.from({ length: 100 }, (_, conversation) => ({ ...thread(...Array.from({ length: 20 }, (__, message) => ({ objectKey: keyFor(conversation, message), mimeType: 'image/jpeg' }))), id: randomUUID() }));
      vi.spyOn(app.workspaceRecords, 'list').mockImplementation(async (input) => ({ items: input.resource === 'whatsapp' ? conversations : [], total: 100, page: 1, pageSize: 100 }));
      vi.spyOn(app.storage, 'createSignedDownloadUrl').mockImplementation(async ({ key, ttlSeconds }) => { const url = `${signedUrlEndpoint}/${bucket}/${key}?X-Amz-Signature=NOVA`; noteDownload(url, { key, ttlSeconds }); return url; });
      await recordDownloads(async (links) => {
        const answer = await app.inject({ method: 'GET', url: '/api/whatsapp?companyId=company-1&pageSize=100', headers: { authorization } });
        expect(answer.statusCode, answer.body.slice(0, 300)).toBe(200);
        const { data } = answer.json() as { data: { items: unknown[] } };
        expect(data.items.length).toBeGreaterThanOrEqual(100);
        const own = data.items.filter((item) => conversations.some(({ id }) => id === (item as { id: string }).id));
        own.forEach((item, conversation) => mediaOf(item).forEach((media, message) => expect(media).toEqual({ mimeType: 'image/jpeg', url: `${signedUrlEndpoint}/${bucket}/${keyFor(conversation, message)}?X-Amz-Signature=NOVA` })));
        expect([own.length, links.size]).toEqual([100, 2_000]);
        const sent = JSON.stringify(withPrivateLinks(data, links, () => ({
          tenantId: scope.tenantId, companyId: scope.companyId, userId: 'manager-1', connectionId: randomUUID(), scopes: [], functionKey: 'atendimento.conversas', baseUrl: 'https://api.exemplo', secret: 'x'.repeat(32), now: new Date(),
          storage: { bucket, endpoints: [signedUrlEndpoint] },
        })));
        expect(sent.match(/X-Amz|tenants\//gu)).toBeNull();
        expect(new Set(sent.match(/https:\/\/api\.exemplo\/api\/public\/function-files\?t=[\w-]+/gu)).size).toBe(2_000);
      });
    } finally {
      vi.restoreAllMocks();
      await close();
    }
  }, 60_000);
});

describe('a origem', () => {
  it('a mensagem recebida é gravada com a chave, sem endereço assinado', async () => {
    const created: { data: { messages: { media?: unknown }[] } }[] = [];
    const records = { list: async () => ({ items: [] }), create: async (input: never) => { created.push(input); return { id: 'n' }; } };
    await new SofiaEnterpriseActionsService(records as never).syncInboxThread({
      route: { ...scope, provider: 'evolution', channelKey: 'canal' } as never, messageId: 'wamid', contactWaId: '5561999990000', direction: 'in', body: 'foto', messageType: 'image', media: { objectKey: KEY, mimeType: 'image/jpeg' },
    });
    expect(created[0]!.data.messages[0]!.media).toEqual({ objectKey: KEY, mimeType: 'image/jpeg' });
  });

  /**
   * Vigia da classe: quem gera endereço assinado de download. Gerar é para a RESPOSTA de um pedido; guardar o endereço (registro, mensagem,
   * fila) faz ele aparecer depois para quem não devia. Arquivo novo aqui só entra depois de conferir isso.
   */
  it('só estes arquivos geram endereço assinado', () => {
    const root = join(import.meta.dirname, '../api/src');
    const found = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts') && /\.createSignedDownloadUrl\(/u.test(readFileSync(join(root, name), 'utf8')))
      .map((name) => relative('.', name).replaceAll('\\', '/')).sort();
    expect(found).toEqual([
      'assets/asset.service.ts', 'documents/document.service.ts', 'fiscal/archive/archive.service.ts', 'fiscal/delivery/batch-export.service.ts', 'fiscal/delivery/delivery.service.ts',
      'fiscal/received/capture.service.ts', 'function-catalog/temporary-files.ts',
      // Só liga o serviço ao armazenamento; quem usa é reports/export/export.service.ts.
      'reports/export/export-jobs.ts', 'reports/export/export.service.ts', 'service-orders/attachments/attachment.service.ts',
      'storage/storage.service.ts', 'workspace-records/received-media.ts',
    ]);
  });
});
