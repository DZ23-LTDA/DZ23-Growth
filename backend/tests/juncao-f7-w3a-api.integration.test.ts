import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { buildRealPublicApi, companyRows, realIdentities, seedPublicApiCompanies } from './helpers/f7-api-v1-real.js';
import { FakeFiscalProvider, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { ChildProcess } from 'node:child_process';
import type { DeveloperApiKeyPermission } from '../api/src/developer/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * JUNCAO-W3A da F7 no Postgres real (dz23_app, RLS forçado) e no Redis real, o que a C2 deixou sem prova:
 *   1. o processo morre entre gravar o registro e concluir a Idempotency-Key: repetir não duplica, em criação e em alteração;
 *   2. notas fiscais com dados; 3. token de aplicativo na v1; 4. R-F7-67 e 75: quem gira a chave responde por ela, e só quem tem o segredo muda as permissões.
 * Dados SINTETICOS; banco descartável (as trilhas são só-inserção).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'REDIS_INTEGRATION_URL']);
const ALL: DeveloperApiKeyPermission[] = ['contacts:read', 'contacts:write', 'products:read', 'products:write', 'sales:read', 'sales:write', 'receivables:read', 'inventory:read', 'fiscal:read', 'reports:read', 'webhooks:manage'];
const many = 1_000_000;
type Method = 'GET' | 'POST' | 'PATCH';
type Answer = { status: number; replayed: boolean; body: { data?: any; code?: string } }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

describeWithDatabase('JUNCAO-W3A da F7: API v1 no Postgres', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let real: Awaited<ReturnType<typeof buildRealPublicApi>>;
  let identities: ReturnType<typeof realIdentities>;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let people: Awaited<ReturnType<typeof seedPublicApiCompanies>>['people'];
  let ahead = 0;
  let sequence = 0;

  const rows = (scope: EstoqueScope, text: string, ...values: unknown[]) => companyRows(admin, scope, text, ...values);
  const count = async (table: string, where: string, ...values: unknown[]) => Number((await rows(A, `SELECT count(*)::int AS total FROM public.${table} WHERE ${where}`, ...values))[0]!.total);
  const key = async (createdBy: string, permissions = ALL, scope = A) => {
    const { record, oneTimeToken } = await real.app.developerApiKeys.create({ ...scope, actorId: createdBy, requestId: 'semente', name: 'Chave SINTETICA', environment: 'production', permissions, ipAllowlist: [] });
    return { id: record.id, token: oneTimeToken };
  };
  const nextKey = () => `juncao-w3a-${String(sequence += 1).padStart(6, '0')}`;
  const call = async (token: string, method: Method, url: string, payload?: object, idempotencyKey = nextKey()): Promise<Answer> => {
    const answer = await real.app.inject({ method, url: `/api/v1/${url}`, headers: { authorization: `Bearer ${token}`, ...(method === 'GET' ? {} : { 'idempotency-key': idempotencyKey }) }, ...(payload ? { payload } : {}) });
    return { status: answer.statusCode, replayed: answer.headers['idempotency-replayed'] === 'true', body: answer.json() };
  };

  beforeAll(async () => {
    await admin.connect();
    ({ A, B, people } = await seedPublicApiCompanies(admin));
    real = await buildRealPublicApi({ database: appUrl!, redis: redisUrl! }, { limits: { perCredential: many, perCompany: many, writesPerCredential: many }, now: () => new Date(Date.now() + ahead) });
    identities = realIdentities(real);
  });
  afterAll(async () => {
    await real?.close();
    await admin.end();
  });

  it('o processo morre depois de gravar e antes de concluir a chave: repetir não duplica nada, em criação e em alteração', async () => {
    const { id: keyId, token } = await key(people.ana);
    const name = (what: string) => `${what} ${keyId} SINTETICO`;
    const created = async (url: string, body: object) => { const answer = await call(token, 'POST', url, body); expect(answer.status, JSON.stringify(answer.body)).toBe(201); return answer.body.data.id as string; };
    const service = { type: 'servico', unit: 'UN', sale_price_cents: 10_000 };
    const contact = await created('contacts', { kind: 'pj', name: name('Cliente') });
    const item = await created('products', { ...service, name: name('Serviço'), sku: `SRV-${keyId}` });
    const shirt = await created('products', { type: 'produto', format: 'com_variacao', unit: 'UN', sale_price_cents: 5_000, name: name('Camisa'), sku: `CAM-${keyId}`, variants: [{ attributes: { cor: 'azul' }, sku: `CAM-AZ-${keyId}` }] });
    const quote = await created('sales', { kind: 'orcamento', contact_id: contact, items: [{ product_id: item, quantity: '1' }] });

    // PEND-179: a alteração de valor leva a versão lida antes da queda.
    const versionOf = async (url: string): Promise<string> => (await call(token, 'GET', url)).body.data.version as string;

    // `after`: o que tem de existir, uma vez só, depois da queda e depois da repetição.
    const cases: Array<{ method: Method; url: string; body: object; after: () => Promise<number[]>; expected: number[] }> = [
      { method: 'POST', url: 'contacts', body: { kind: 'pj', name: name('Novo cliente'), addresses: [{ kind: 'principal', city: 'Manaus' }] }, expected: [1, 1],
        after: async () => [await count('parties', 'name = $1', name('Novo cliente')), await count('party_addresses', 'party_id IN (SELECT id FROM public.parties WHERE name = $1)', name('Novo cliente'))] },
      { method: 'POST', url: 'products', body: { ...service, name: name('Novo serviço'), sku: `NOVO-${keyId}` }, expected: [1], after: async () => [await count('catalog_items', 'name = $1', name('Novo serviço'))] },
      { method: 'POST', url: 'sales', body: { kind: 'orcamento', contact_id: contact, notes: name('Nova venda'), items: [{ product_id: item, quantity: '2' }] }, expected: [1, 1],
        after: async () => [await count('sales_documents', 'notes = $1', name('Nova venda')), await count('sales_document_items', 'document_id IN (SELECT id FROM public.sales_documents WHERE notes = $1)', name('Nova venda'))] },
      { method: 'PATCH', url: `contacts/${contact}`, body: { addresses: [{ kind: 'principal', city: 'Manaus' }, { kind: 'entrega', city: 'Belém' }], contacts: [{ name: 'Rita SINTETICA' }] }, expected: [2, 1],
        after: async () => [await count('party_addresses', 'party_id = $1', contact), await count('party_contacts', 'party_id = $1', contact)] },
      { method: 'PATCH', url: `products/${shirt}`, body: { version: await versionOf(`products/${shirt}`), variants: [{ attributes: { cor: 'verde' }, sku: `CAM-VD-${keyId}` }, { attributes: { cor: 'preta' }, sku: `CAM-PR-${keyId}` }] }, expected: [2],
        after: async () => [await count('catalog_item_variants', 'item_id = $1 AND deleted_at IS NULL AND sku = ANY($2::text[])', shirt, [`CAM-VD-${keyId}`, `CAM-PR-${keyId}`])] },
      { method: 'PATCH', url: `sales/${quote}`, body: { version: await versionOf(`sales/${quote}`), items: [{ product_id: item, quantity: '3' }, { product_id: item, quantity: '4' }] }, expected: [1, 2],
        after: async () => [await count('sales_documents', 'id = $1', quote), await count('sales_document_items', 'document_id = $1', quote)] },
    ];
    const keys = cases.map(nextKey);
    await crash(token, cases, keys);

    for (const [index, { method, url, body, after, expected }] of cases.entries()) {
      const label = `${method} ${url}`;
      // A queda aconteceu mesmo no meio: o registro está gravado e a chave não foi concluída.
      expect([label, await after()]).toEqual([label, expected]);
      ahead = 0;
      const early = await call(token, method, url, body, keys[index]);
      expect([label, early.status, early.body.code]).toEqual([label, 409, 'PUBLIC_API_IDEMPOTENCY_IN_PROGRESS']);
      ahead = 61_000;
      const other = await call(token, method, url, { ...body, name: 'Outro SINTETICO', notes: undefined }, keys[index]);
      expect([label, other.status], JSON.stringify(other.body)).toEqual([label, url.startsWith('sales') ? 400 : 409]);
      let sent = body;
      if ('version' in body) {
        // A própria gravação que caiu no meio mudou a versão: repetir com a lida antes é recusado, sem gravar de novo. Relendo, a mesma chave conclui.
        const stale = await call(token, method, url, body, keys[index]);
        expect([label, stale.status, stale.body.code]).toEqual([label, 409, url.startsWith('sales') ? 'SALES_DOCUMENT_CHANGED' : 'CATALOG_ITEM_CHANGED']);
        expect([label, await after()]).toEqual([label, expected]);
        sent = { ...body, version: await versionOf(url) };
      }
      const retry = await call(token, method, url, sent, keys[index]);
      expect([label, retry.status, retry.replayed], JSON.stringify(retry.body)).toEqual([label, method === 'POST' ? 201 : 200, false]);
      expect([label, await after()]).toEqual([label, expected]);
      const again = await call(token, method, url, sent, keys[index]);
      expect([label, again.replayed, again.body.data.id]).toEqual([label, true, retry.body.data.id]);
      expect([label, await after()]).toEqual([label, expected]);
    }
    ahead = 0;
    expect((await rows(A, "SELECT DISTINCT attempt, status FROM public.public_api_idempotency_keys WHERE credential_ref = $1 AND attempt > 1 ORDER BY attempt", `chave:${keyId}`))).toEqual([{ attempt: 2, status: 'concluida' }, { attempt: 3, status: 'concluida' }]);
  });

  /** Um servidor de verdade, em outro processo, que grava cada registro, para antes de concluir a chave e é morto ali. */
  async function crash(token: string, cases: ReadonlyArray<{ method: Method; url: string; body: object }>, keys: string[]): Promise<void> {
    let output = '';
    const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./helpers/f7-api-v1-processo.ts', import.meta.url))], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, F7_API_DATABASE_URL: appUrl, F7_API_REDIS_URL: redisUrl, F7_API_PARADA: '1' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    const left = new Promise((resolve) => child.once('exit', resolve));
    const until = (check: () => boolean) => vi.waitFor(() => { if (!check()) throw new Error(`esperando o outro processo: ${output.slice(-1_500)}`); }, { timeout: 120_000, interval: 100 });
    const answers: Array<Promise<unknown>> = [];
    try {
      await until(() => /^PORTA \d+$/mu.test(output));
      const base = `http://127.0.0.1:${/^PORTA (\d+)$/mu.exec(output)![1]}/api/v1`;
      for (const [index, { method, url, body }] of cases.entries()) {
        answers.push(fetch(`${base}/${url}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': keys[index]! }, body: JSON.stringify(body) }).then((answer) => answer.status, () => 'sem resposta'));
        await until(() => (output.match(/^GRAVOU$/gmu) ?? []).length === index + 1);
      }
    } finally {
      child.kill('SIGKILL');
      await left;
    }
    expect(await Promise.all(answers)).toEqual(cases.map(() => 'sem resposta'));
  }

  it('notas fiscais com dados: valores em centavos, filtro e páginas, 404 para a outra empresa, e nada do que a tela não mostra', async () => {
    const [{ id: establishmentId }] = await rows(A, `INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICA', '12345678000195', 'America/Sao_Paulo', 'teste:w3a') RETURNING id::text AS id`, A.tenantId, A.companyId) as [{ id: string }];
    const composer = fakeComposer();
    const service = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(real.app.database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: fakeResolver(new FakeFiscalProvider()), quota: fakeQuota(), clock: { now: () => new Date() },
    });
    const issued: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const { document } = await service.issue({ ...A, actorId: people.ana, actorKind: 'pessoa', ownOnly: false, audit: async () => undefined }, {
        origin: { kind: index === 0 ? 'prestacao_transporte' : 'manual', id: randomUUID() }, type: index === 0 ? 'cte' : 'nfe', establishmentId, previewHash: composer.previewHash(), idempotencyKey: `nota-w3a-${randomUUID()}`,
      });
      issued.push(document.id);
    }
    const [mine, foreign, seller] = [await key(people.ana), await key(people.ana, ALL, B), await key(people.beto)];
    const ids = (answer: Answer) => (answer.body.data as Array<{ id: string }>).map(({ id }) => id);
    const first = await call(mine.token, 'GET', 'fiscal-documents?limit=2');
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const next = (first.body as { next_cursor?: string }).next_cursor;
    const second = await call(mine.token, 'GET', `fiscal-documents?limit=2&cursor=${next}`);
    expect([...ids(first), ...ids(second)].sort()).toEqual([...issued].sort());
    expect(ids(await call(mine.token, 'GET', 'fiscal-documents?type=cte'))).toEqual([issued[0]]);
    const one = await call(mine.token, 'GET', `fiscal-documents/${issued[0]}`);
    expect(one.body.data).toMatchObject({ id: issued[0], type: 'cte', status: 'autorizada', environment: 'simulacao', legally_valid: false, establishment_id: establishmentId, total_cents: 10_000, withheld_cents: 0, expected_net_cents: 10_000 });
    expect(one.body.data.access_key).toMatch(/^\d{44}$/u);
    expect(JSON.stringify([first.body, one.body])).not.toMatch(/provider|calculation|row_version|idempotency|preview/iu);
    expect(ids(await call(foreign.token, 'GET', 'fiscal-documents'))).toEqual([]);
    expect([(await call(foreign.token, 'GET', `fiscal-documents/${issued[0]}`)).status, (await call(mine.token, 'GET', `fiscal-documents/${randomUUID()}`)).status]).toEqual([404, 404]);
    // Vendedor só vê as notas das vendas dele; estas são da Ana.
    expect(ids(await call(seller.token, 'GET', 'fiscal-documents'))).toEqual([]);
    expect((await call(seller.token, 'GET', `fiscal-documents/${issued[0]}`)).status).toBe(404);
  });

  it('token de aplicativo na v1: cria uma vez, só com o escopo autorizado, só na empresa autorizada, e segue o perfil da pessoa', async () => {
    const token = await identities.appToken(people.beto, A, ['contacts:read', 'contacts:write']);
    expect(token).toMatch(/^dz23_oat_/u);
    const body = { kind: 'pj', name: `Pelo aplicativo ${randomUUID()} SINTETICA` };
    const idempotencyKey = nextKey();
    const done = await call(token, 'POST', 'contacts', body, idempotencyKey);
    expect([done.status, done.body.data?.name], JSON.stringify(done.body)).toEqual([201, body.name]);
    const again = await call(token, 'POST', 'contacts', body, idempotencyKey);
    expect([again.status, again.replayed, again.body.data.id]).toEqual([201, true, done.body.data.id]);
    expect(await count('parties', 'name = $1', body.name)).toBe(1);
    expect(await rows(A, "SELECT created_by, credential_ref LIKE 'app:%' AS app FROM public.public_api_idempotency_keys WHERE resource_id = $1", done.body.data.id)).toEqual([{ created_by: people.beto, app: true }]);
    expect((await call(token, 'GET', `contacts/${done.body.data.id}`)).status).toBe(200);
    // Beto vende, mas não autorizou o aplicativo a ver vendas.
    expect((await call(token, 'GET', 'sales')).status).toBe(403);
    const inB = await call((await key(people.ana, ALL, B)).token, 'POST', 'contacts', { kind: 'pj', name: 'Da empresa B SINTETICA' });
    expect((await call(token, 'GET', `contacts/${inB.body.data.id}`)).status).toBe(404);
    expect((await call(token, 'GET', `contacts?companyId=${B.companyId}`)).status).toBeGreaterThanOrEqual(400);
    await withProfile(people.beto, [], async () => { expect((await call(token, 'GET', 'contacts')).status).toBe(403); });
    expect((await call(token, 'GET', 'contacts')).status).toBe(200);
  });

  /** A pessoa com um perfil próprio, como quem administra faria na tela. */
  async function withProfile(userId: string, grants: ReadonlyArray<readonly [resource: string, actions: string[]]>, work: () => Promise<void>): Promise<void> {
    const profile = randomUUID();
    await rows(A, 'INSERT INTO public.access_profiles (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)', profile, A.tenantId, A.companyId, `Perfil ${profile} SINTETICO`);
    for (const [resource, actions] of grants) await rows(A, 'INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, $4, $5)', profile, A.tenantId, A.companyId, resource, actions);
    const set = (value: string | null) => rows(A, 'UPDATE public.company_memberships SET access_profile_id = $1 WHERE user_id = $2 AND company_id = $3', value, userId, A.companyId);
    await set(profile);
    try {
      await work();
    } finally {
      await set(null);
    }
  }

  describe('R-F7-67: quem gira a chave ou muda as permissões responde por ela', () => {
    const SETTINGS = [['settings', ['view', 'edit']]] as const satisfies ReadonlyArray<readonly [string, string[]]>;
    const screen = async (userId: string, method: 'POST' | 'PATCH', url: string, payload?: object) => {
      const answer = await real.app.inject({ method, url: `/api/developer/api-keys/${url}`, headers: { authorization: `Bearer ${await identities.session(userId, A)}` }, ...(payload ? { payload } : {}) });
      return { status: answer.statusCode, data: answer.json().data as Record<string, unknown> & { oneTimeToken: string } };
    };
    const owner = async (id: string) => (await rows(A, 'SELECT created_by FROM public.developer_api_keys WHERE id = $1', id))[0]!.created_by;
    const trail = (id: string) => rows(A, "SELECT actor_id, changes FROM public.audit_trail WHERE action = 'api_key.responsible_changed' AND record_id = $1 ORDER BY occurred_at, id", id);
    const LISTS = ['contacts', 'products', 'sales', 'receivables', 'inventory/balances', 'fiscal-documents'];
    const statuses = async (token: string) => { const found: number[] = []; for (const url of LISTS) found.push((await call(token, 'GET', url)).status); return found; };

    it('pessoa só com configurações gira a chave da dona: o segredo novo não abre nada que ela mesma não abra, e o antigo morre', async () => {
      const { id, token: old } = await key(people.ana);
      expect(await statuses(old)).toEqual(LISTS.map(() => 200));
      await withProfile(people.caio, SETTINGS, async () => {
        const rotated = await screen(people.caio, 'POST', `${id}/rotate`);
        expect([rotated.status, rotated.data.responsibleChanged], JSON.stringify(rotated.data)).toEqual([200, true]);
        expect(rotated.data.notice).toMatch(/responsável/u);
        expect(await statuses(rotated.data.oneTimeToken)).toEqual(LISTS.map(() => 403));
        expect(await statuses(old)).toEqual(LISTS.map(() => 401));
        expect(await owner(id)).toBe(people.caio);
        const [event, ...more] = await trail(id);
        expect(more).toEqual([]);
        expect(event!.actor_id).toBe(people.caio);
        expect(JSON.stringify(event!.changes)).toContain(people.ana);
        expect(JSON.stringify(event)).not.toContain(rotated.data.oneTimeToken);
      });
    });

    it('mudar as permissões de uma chave alheia pede um segredo novo; mudar só o nome não, e o responsável não troca', async () => {
      const { id, token } = await key(people.ana, ['contacts:read']);
      await withProfile(people.caio, SETTINGS, async () => {
        const renamed = await screen(people.caio, 'PATCH', id, { name: 'Outro nome SINTETICO' });
        expect([renamed.status, renamed.data.responsibleChanged ?? false, await owner(id), (await call(token, 'GET', 'contacts')).status]).toEqual([200, false, people.ana, 200]);
        const changed = await screen(people.caio, 'PATCH', id, { permissions: ['contacts:read', 'sales:read'] });
        expect([changed.status, await owner(id)], JSON.stringify(changed.data)).toEqual([409, people.ana]);
        expect([(await call(token, 'GET', 'contacts')).status, (await call(token, 'GET', 'sales')).status]).toEqual([200, 403]);
        expect(await trail(id)).toEqual([]);
      });
    });

    it('sem a trilha nada muda: o segredo antigo continua valendo e a dona continua responsável', async () => {
      const { id, token } = await key(people.ana);
      const broken = vi.spyOn(real.app.auditTrail, 'recordInTransaction').mockRejectedValue(new Error('trilha SINTETICA fora do ar'));
      try {
        await withProfile(people.caio, SETTINGS, async () => { expect((await screen(people.caio, 'POST', `${id}/rotate`)).status).toBeGreaterThanOrEqual(500); });
        expect(broken).toHaveBeenCalled();
      } finally {
        broken.mockRestore();
      }
      expect([await owner(id), (await call(token, 'GET', 'contacts')).status, await trail(id)]).toEqual([people.ana, 200, []]);
    });

    it('duas pessoas ao mesmo tempo: a trilha encadeia, cada passagem parte de quem estava antes, e só um segredo vale', async () => {
      const { id } = await key(people.ana);
      await withProfile(people.caio, SETTINGS, async () => {
        const [one, two] = await Promise.all([screen(people.caio, 'POST', `${id}/rotate`), screen(people.ana, 'POST', `${id}/rotate`)]);
        expect([one.status, two.status]).toEqual([200, 200]);
        const last = await owner(id);
        const events = (await trail(id)).map((event) => JSON.stringify(event.changes));
        // Ana → Caio sempre aparece; se Ana girou por último, aparece também Caio → Ana.
        expect(events).toHaveLength(last === people.ana ? 2 : 1);
        const working = [one, two].filter(({ data }) => data.oneTimeToken);
        const answers = await Promise.all(working.map(async ({ data }) => (await call(data.oneTimeToken, 'GET', 'contacts')).status));
        expect(answers.filter((status) => status !== 401)).toEqual([last === people.ana ? 200 : 403]);
      });
    });
  });
});
