import { describe, expect, it, vi } from 'vitest';

import { InMemoryMessagingPolicyRepository, MetaTemplateCatalog, TemplatesService, assertTemplateParams, readMetaTemplate } from '../api/src/messaging-policy/index.js';

import type { RemoteTemplate } from '../api/src/messaging-policy/index.js';

/* F7-A3 (REQ-F7-008): modelos de mensagem lidos da Meta. Nenhuma rede real: o fetch é trocado. Dados SINTETICO. */
const A = { tenantId: 't-sintetico', companyId: 'empresa-a' };
const B = { tenantId: 't-sintetico', companyId: 'empresa-b' };
const meta = (over: Record<string, unknown> = {}) => ({
  id: '900', name: 'cobranca_vencida', language: 'pt_BR', status: 'APPROVED', category: 'UTILITY',
  components: [{ type: 'BODY', text: 'Olá {{1}}, vence em {{2}}.' }, { type: 'FOOTER', text: 'Responda SAIR.' }], ...over,
});
const remote = (over: Record<string, unknown> = {}): RemoteTemplate => readMetaTemplate(meta(over))!;
const credentials = { accessToken: 'token-SINTETICO-0001', phoneNumberId: '100', wabaId: '200', verifyToken: 'verifica-SINTETICO', appSecret: 'segredo-SINTETICO-1' };

describe('leitura do modelo da Meta', () => {
  it('variáveis por posição e por nome, sem repetir', () => {
    expect(remote()).toMatchObject({ name: 'cobranca_vencida', category: 'utilidade', variables: ['1', '2'], supported: true, status: 'APPROVED' });
    expect(remote({ components: [{ type: 'BODY', text: '{{nome}} e {{valor}} e {{nome}}' }] }).variables).toEqual(['nome', 'valor']);
    expect(remote({ components: [{ type: 'BODY', text: '{{2}} e {{1}}' }] }).variables).toEqual(['1', '2']);
  });

  it('o que o envio não sabe preencher fica marcado como não suportado', () => {
    const body = { type: 'BODY', text: 'Oi' };
    for (const extra of [
      { type: 'HEADER', format: 'IMAGE' }, { type: 'HEADER', format: 'TEXT', text: 'Oi {{1}}' }, { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Abrir', url: 'https://exemplo.test/{{1}}' }] },
      { type: 'BUTTONS', buttons: [{ type: 'COPY_CODE', text: 'Copiar' }] }, { type: 'CAROUSEL', cards: [] },
    ]) expect(remote({ components: [body, extra] }).supported, JSON.stringify(extra)).toBe(false);
    for (const extra of [{ type: 'HEADER', format: 'TEXT', text: 'Aviso' }, { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'SAIR' }, { type: 'URL', text: 'Site', url: 'https://exemplo.test/' }] }]) {
      expect(remote({ components: [body, extra] }).supported).toBe(true);
    }
  });

  it('modelo sem nome, idioma ou situação é descartado; categoria desconhecida vira marketing, a mais restrita', () => {
    for (const over of [{ name: '' }, { name: 'Com Espaço' }, { language: '' }, { status: undefined }, { id: undefined }]) expect(readMetaTemplate(meta(over))).toBeNull();
    expect(remote({ category: 'NOVA' }).category).toBe('marketing');
    expect(remote({ category: 'AUTHENTICATION' }).category).toBe('autenticacao');
  });
});

describe('variáveis no envio', () => {
  it('a menos, a mais, vazia ou com quebra de linha → 422', () => {
    const template = { name: 'x', variables: ['1', '2'] };
    expect(() => assertTemplateParams(template, ['Ana', '20/01/2027'])).not.toThrow();
    for (const params of [[], ['Ana'], ['Ana', 'b', 'c'], ['Ana', ' '], ['Ana', 'a\nb'], ['Ana', 'a\tb'], ['Ana', `a${' '.repeat(5)}b`], ['Ana', 'x'.repeat(1025)]]) {
      expect(() => assertTemplateParams(template, params), JSON.stringify(params)).toThrow(expect.objectContaining({ code: 'MESSAGING_TEMPLATE_PARAMS_INVALID', statusCode: 422 }));
    }
  });
});

describe('sincronização', () => {
  function setup(pages: RemoteTemplate[][] = [[remote()]]) {
    const repository = new InMemoryMessagingPolicyRepository();
    let now = new Date('2027-01-04T12:00:00Z');
    repository.clock = () => now;
    const catalog = { fetchAll: vi.fn(async () => pages.shift() ?? []) };
    const service = new TemplatesService({ repository, transaction: (scope, work) => repository.transaction(scope, work) }, catalog);
    return { repository, catalog, service, advance: () => { now = new Date(now.getTime() + 1000); } };
  }

  it('grava, atualiza a situação e marca como removido o que sumiu da Meta, sem apagar', async () => {
    const t = setup([[remote(), remote({ id: '901', name: 'boas_vindas', category: 'MARKETING' })], [remote({ status: 'PAUSED' })]]);
    expect(await t.service.sync(A)).toEqual({ total: 2, approved: 2, removed: 0 });
    t.advance();
    expect(await t.service.sync(A)).toEqual({ total: 1, approved: 0, removed: 1 });
    expect((await t.service.list(A)).map((row) => [row.name, row.status])).toEqual([['boas_vindas', 'REMOVIDO'], ['cobranca_vencida', 'PAUSED']]);
    expect(await t.service.list(B)).toEqual([]);
  });

  // FIX-F7-W2B: o relógio parado põe as duas leituras no mesmo milissegundo, sem sorte.
  it('no mesmo milissegundo vale a leitura que começou depois, termine quando terminar', async () => {
    const t = setup();
    const paused = new TemplatesService({ repository: t.repository, transaction: (scope, work) => t.repository.transaction(scope, work) }, { fetchAll: async () => [remote({ status: 'PAUSED' })] });
    const slow = new TemplatesService({ repository: t.repository, transaction: (scope, work) => t.repository.transaction(scope, work) },
      { fetchAll: async () => { await paused.sync(A); return [remote(), remote({ id: '902', name: 'sumiu_antes' })]; } });
    await slow.sync(A);
    expect((await t.service.list(A)).map((row) => [row.name, row.status])).toEqual([['cobranca_vencida', 'PAUSED']]);
    // A leitura nova que termina por último também não se perde.
    await t.service.sync(A);
    expect((await t.service.list(A)).map((row) => row.status)).toEqual(['APPROVED']);
    await paused.sync(A);
    expect((await t.service.list(A)).map((row) => row.status)).toEqual(['PAUSED']);
    expect((await t.service.list(A))[0]!.syncedAt).toEqual(new Date('2027-01-04T12:00:00Z'));
  });

  it('falha na Meta não muda nada', async () => {
    const t = setup();
    await t.service.sync(A);
    t.catalog.fetchAll.mockRejectedValueOnce(new Error('fora'));
    await expect(t.service.sync(A)).rejects.toThrow('fora');
    expect((await t.service.list(A))[0]).toMatchObject({ status: 'APPROVED' });
  });
});

describe('catálogo da Meta', () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const catalogWith = (fetcher: typeof fetch, connected = true) => new MetaTemplateCatalog({
    connections: { resolveRuntimeCredentialSet: async () => (connected ? { credentials } : undefined) }, fetch: fetcher,
  });

  it('percorre as páginas pelo cursor, no mesmo endereço, sem seguir o link devolvido', async () => {
    const calls: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      calls.push(String(url));
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${credentials.accessToken}`);
      expect(init?.redirect).toBe('error');
      return calls.length === 1
        ? json({ data: [meta()], paging: { cursors: { after: 'CURSOR' }, next: 'https://ataque.exemplo/roubo' } })
        : json({ data: [meta({ id: '901', name: 'outro' })], paging: { cursors: { after: 'FIM' } } });
    });
    expect((await catalogWith(fetcher).fetchAll(A)).map((row) => row.name)).toEqual(['cobranca_vencida', 'outro']);
    expect(calls).toHaveLength(2);
    for (const url of calls) expect(url).toMatch(/^https:\/\/graph\.facebook\.com\/v\d+\.0\/200\/message_templates\?/u);
    expect(new URL(calls[1]!).searchParams.get('after')).toBe('CURSOR');
    expect(calls.join()).not.toContain(credentials.accessToken);
  });

  it('sem conexão → 409 com o que fazer; recusa, resposta estranha e queda → 502 sem texto do provedor', async () => {
    const never = vi.fn<typeof fetch>();
    await expect(catalogWith(never, false).fetchAll(A)).rejects.toMatchObject({ code: 'MESSAGING_CONNECTION_REQUIRED', statusCode: 409 });
    expect(never).not.toHaveBeenCalled();
    const failures: Array<typeof fetch> = [
      async () => json({ error: { message: `segredo ${credentials.accessToken}` } }, 400), async () => json({ nada: true }), async () => new Response('<html>', { status: 200 }),
      async () => { throw new Error(`rede ${credentials.accessToken}`); }, async () => json({ data: [], paging: { next: 'x', cursors: {} } }),
    ];
    for (const fetcher of failures) {
      const error = await catalogWith(fetcher).fetchAll(A).then(() => null, (reason: Error) => reason);
      expect(error).toMatchObject({ code: 'MESSAGING_TEMPLATE_SYNC_FAILED', statusCode: 502 });
      expect(`${error!.message}${String(error!.cause ?? '')}`).not.toContain(credentials.accessToken);
    }
  });

  it('cursor que não anda não prende o servidor', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json({ data: [meta()], paging: { cursors: { after: 'IGUAL' }, next: 'x' } }));
    await expect(catalogWith(fetcher).fetchAll(A)).rejects.toMatchObject({ code: 'MESSAGING_TEMPLATE_SYNC_FAILED' });
    expect(fetcher.mock.calls.length).toBeLessThan(5);
  });
});
