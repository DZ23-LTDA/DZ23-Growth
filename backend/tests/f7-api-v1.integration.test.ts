import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { PostgresCompanySandbox } from '../api/src/public-api/v1/sandbox.js';
import { buildRealPublicApi, companyRows, seedPublicApiCompanies } from './helpers/f7-api-v1-real.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { ChildProcess } from 'node:child_process';
import type { DeveloperApiKeyPermission } from '../api/src/developer/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F7-C2 no Postgres real (dz23_app, RLS forçado) e no Redis real, com DOIS servidores: este e um segundo processo. Pessoa, vínculo, perfil e
 * empresa mudam no banco, e a chamada seguinte já sente. Dados SINTETICOS; banco descartável (as trilhas são só-inserção).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'REDIS_INTEGRATION_URL']);
const ALL: DeveloperApiKeyPermission[] = ['contacts:read', 'contacts:write', 'products:read', 'products:write', 'sales:read', 'sales:write', 'receivables:read', 'inventory:read', 'fiscal:read', 'reports:read', 'webhooks:manage'];
const CPF = '52998224725';
type Answer = { status: number; replayed: boolean; headers: Record<string, unknown>; body: { data?: any; code?: string; request_id?: string } }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

describeWithDatabase('F7-C2: API v1 no Postgres e no Redis, com dois servidores', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const direct = new Client({ connectionString: appUrl });
  const output: string[] = [];
  const tokens: string[] = [];
  let real: Awaited<ReturnType<typeof buildRealPublicApi>>;
  let other: ChildProcess;
  let otherUrl: string;
  let otherOutput = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let people: Awaited<ReturnType<typeof seedPublicApiCompanies>>['people'];
  let customer: string;
  let product: string;
  let sequence = 0;

  const rows = (scope: EstoqueScope, text: string, ...values: unknown[]) => companyRows(admin, scope, text, ...values);
  const key = async (createdBy: string, scope = A, environment: 'production' | 'sandbox' = 'production', permissions = ALL) => {
    const { record, oneTimeToken } = await real.app.developerApiKeys.create({ ...scope, actorId: createdBy, requestId: 'semente', name: 'Chave SINTETICA', environment, permissions, ipAllowlist: [] });
    tokens.push(oneTimeToken);
    return { id: record.id, token: oneTimeToken };
  };
  const headersOf = (token: string, method: string, idempotencyKey?: string) => ({ authorization: `Bearer ${token}`, ...(method === 'GET' ? {} : { 'idempotency-key': idempotencyKey ?? `integracao-${String(sequence += 1).padStart(6, '0')}` }) });
  const here = async (token: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, idempotencyKey?: string): Promise<Answer> => {
    const answer = await real.app.inject({ method, url: `/api/v1/${url}`, headers: headersOf(token, method, idempotencyKey), ...(payload ? { payload } : {}) });
    return { status: answer.statusCode, replayed: answer.headers['idempotency-replayed'] === 'true', headers: answer.headers, body: answer.json() };
  };
  const there = async (token: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, idempotencyKey?: string): Promise<Answer> => {
    const answer = await fetch(`${otherUrl}/api/v1/${url}`, { method, headers: { ...headersOf(token, method, idempotencyKey), ...(payload ? { 'content-type': 'application/json' } : {}) }, ...(payload ? { body: JSON.stringify(payload) } : {}) });
    return { status: answer.status, replayed: answer.headers.get('idempotency-replayed') === 'true', headers: Object.fromEntries(answer.headers), body: await answer.json() as Answer['body'] };
  };
  const both = async (token: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, idempotencyKey?: string) => {
    const answers = await Promise.all([here(token, method, url, payload, idempotencyKey), there(token, method, url, payload, idempotencyKey)]);
    return answers.map(({ status, body }) => [status, body.code]);
  };
  const setMembership = (userId: string, column: 'status' | 'access_profile_id', value: string | null) => rows(A, `UPDATE public.company_memberships SET ${column} = $1 WHERE user_id = $2 AND company_id = $3`, value, userId, A.companyId);
  const same = (status: number, code?: string) => [[status, code], [status, code]];

  beforeAll(async () => {
    // O log do servidor sai pelo descritor 1: guarda a saída de verdade do processo.
    for (const name of ['writeSync', 'write'] as const) {
      const original = fs[name] as (...args: unknown[]) => unknown;
      vi.spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
        if (args[0] === 1) output.push(Buffer.isBuffer(args[1]) ? args[1].toString('utf8') : String(args[1]));
        return original.apply(fs, args);
      }) as never);
    }
    await admin.connect();
    await direct.connect();
    ({ A, B, people } = await seedPublicApiCompanies(admin));
    real = await buildRealPublicApi({ database: appUrl!, redis: redisUrl! });
    other = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./helpers/f7-api-v1-processo.ts', import.meta.url))], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, F7_API_DATABASE_URL: appUrl, F7_API_REDIS_URL: redisUrl }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    for (const stream of [other.stdout!, other.stderr!]) stream.on('data', (chunk: Buffer) => { otherOutput += chunk.toString('utf8'); });
    await vi.waitFor(() => {
      if (other.exitCode !== null) throw new Error(`o segundo processo saiu: ${otherOutput.slice(-2_000)}`);
      otherUrl = `http://127.0.0.1:${/^PORTA (\d+)$/mu.exec(otherOutput)![1]}`;
    }, { timeout: 120_000, interval: 250 });
    const owner = await key(people.ana);
    const party = await here(owner.token, 'POST', 'contacts', { kind: 'pf', name: 'Maria SINTETICA', document: CPF, email: 'maria.sintetica@exemplo.test' });
    const service = await here(owner.token, 'POST', 'products', { type: 'servico', name: 'Conserto SINTETICO', sku: 'CONSERTO-SINTETICO', unit: 'UN', sale_price_cents: 10_000 });
    expect([party.status, service.status], JSON.stringify([party.body, service.body])).toEqual([201, 201]);
    customer = party.body.data.id;
    product = service.body.data.id;
  });
  // Os limites têm teste próprio; os outros não podem esbarrar neles.
  beforeEach(async () => { await clearWindows(); });

  afterAll(async () => {
    const left = other && other.exitCode === null ? new Promise((resolve) => other.once('exit', resolve)) : null;
    other?.stdin?.write('parar\n');
    await left;
    await real?.close();
    vi.restoreAllMocks();
    await Promise.allSettled([admin.end(), direct.end()]);
  });

  async function clearWindows() {
    const { createClient } = await import('redis');
    const client = createClient({ url: redisUrl! });
    await client.connect();
    for await (const names of client.scanIterator({ MATCH: 'dz23:uso:*' })) for (const name of [names].flat()) await client.del(name);
    await client.quit();
  }
  const order = (over: object = {}) => ({ kind: 'orcamento', contact_id: customer, items: [{ product_id: product, quantity: '1' }], ...over });

  it('jornada pelas telas no banco: dinheiro em centavos, venda só orçamento, relatório, saldo, notas e webhooks', async () => {
    const { token } = await key(people.ana);
    const sale = await here(token, 'POST', 'sales', order({ discount: { type: 'valor', amount_cents: 1 } }));
    expect([sale.status, sale.body.data?.totals], JSON.stringify(sale.body)).toEqual([201, { items_cents: 10_000, discount_cents: 1, freight_cents: 0, other_costs_cents: 0, total_cents: 9_999 }]);
    for (const url of ['contacts', 'products', 'sales', 'receivables', 'inventory/balances', 'reports', 'webhooks']) {
      const answer = await here(token, 'GET', url);
      expect([url, answer.status, Array.isArray(answer.body.data)], JSON.stringify(answer.body)).toEqual([url, 200, true]);
    }
    expect((await there(token, 'GET', `sales/${sale.body.data.id}`)).body.data.totals.total_cents).toBe(9_999);
    const reports = (await here(token, 'GET', 'reports')).body.data as Array<{ key: string }>;
    expect(reports.length).toBeGreaterThan(5);
    for (const { key: name } of reports.slice(0, 6)) {
      const answer = await here(token, 'GET', `reports/${name}?preset=mes_atual`);
      expect([name, answer.status], JSON.stringify(answer.body)).toEqual([name, 200]);
    }
  });

  it('perfil, vínculo, pessoa e chave mudam no banco e valem na chamada seguinte, nos dois servidores', async () => {
    const { id, token } = await key(people.beto);
    expect(await both(token, 'GET', 'sales')).toEqual(same(200));
    const profile = randomUUID();
    await rows(A, "INSERT INTO public.access_profiles (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)", profile, A.tenantId, A.companyId, `Sem nada ${profile}`);
    await setMembership(people.beto, 'access_profile_id', profile);
    expect((await both(token, 'GET', 'sales')).map(([status]) => status)).toEqual([403, 403]);
    await setMembership(people.beto, 'access_profile_id', null);
    expect(await both(token, 'GET', 'sales')).toEqual(same(200));
    await setMembership(people.beto, 'status', 'revoked');
    expect(await both(token, 'GET', 'sales')).toEqual(same(403, 'PUBLIC_API_KEY_OWNER_LEFT'));
    await setMembership(people.beto, 'status', 'active');
    await admin.query("UPDATE public.users SET status = 'blocked' WHERE id = $1", [people.beto]);
    expect(await both(token, 'GET', 'sales')).toEqual(same(403, 'PUBLIC_API_KEY_OWNER_LEFT'));
    await admin.query("UPDATE public.users SET status = 'active' WHERE id = $1", [people.beto]);
    expect(await both(token, 'GET', 'sales')).toEqual(same(200));
    await real.app.developerApiKeys.revoke({ ...A, id, actorId: people.ana, requestId: 'semente' });
    expect(await both(token, 'GET', 'sales')).toEqual(same(401, 'PUBLIC_API_KEY_REVOKED'));
    expect(await rows(A, "SELECT DISTINCT reason_code FROM public.developer_api_key_audit_events WHERE api_key_id = $1 AND action = 'key.denied' ORDER BY 1", id)).toEqual([{ reason_code: 'PUBLIC_API_KEY_OWNER_LEFT' }, { reason_code: 'PUBLIC_API_KEY_REVOKED' }]);
  });

  it.each(['companies', 'tenants'] as const)('R-F7-60: %s suspensa bloqueia, e a mesma chave volta a valer', async (table) => {
    const { token } = await key(people.ana, B);
    const setStatus = (value: string) => rows(B, `UPDATE public.${table} SET status = $1 WHERE id = $2`, value, table === 'tenants' ? B.tenantId : B.companyId);
    expect(await both(token, 'GET', 'contacts')).toEqual(same(200));
    await setStatus('suspended');
    try {
      expect(await both(token, 'GET', 'contacts')).toEqual(same(403, 'PUBLIC_API_COMPANY_SUSPENDED'));
    } finally {
      await setStatus('active');
    }
    expect(await both(token, 'GET', 'contacts')).toEqual(same(200));
  });

  it('"só os seus" no banco: cada vendedor vê só as dele; a do colega é 404 igual à que não existe, e a da outra empresa também', async () => {
    const [beto, caio, ana, anaB] = await Promise.all([key(people.beto), key(people.caio), key(people.ana), key(people.ana, B)]);
    const mine = (await here(beto.token, 'POST', 'sales', order())).body.data.id as string;
    const theirs = (await here(caio.token, 'POST', 'sales', order())).body.data.id as string;
    const ids = async (token: string) => ((await here(token, 'GET', 'sales?limit=100')).body.data as Array<{ id: string }>).map((sale) => sale.id);
    expect(await ids(beto.token)).toEqual([mine]);
    expect(await ids(caio.token)).toEqual([theirs]);
    expect(await ids(ana.token)).toEqual(expect.arrayContaining([mine, theirs]));
    expect(await ids(anaB.token)).toEqual([]);
    const missing = await here(beto.token, 'GET', `sales/${randomUUID()}`);
    for (const answer of [await here(beto.token, 'GET', `sales/${theirs}`), await here(anaB.token, 'GET', `sales/${mine}`), await here(beto.token, 'PATCH', `sales/${theirs}`, { notes: 'x' })]) {
      expect([answer.status, { ...answer.body, request_id: '' }]).toEqual([404, { ...missing.body, request_id: '' }]);
    }
    expect((await here(anaB.token, 'GET', `contacts/${customer}`)).status).toBe(404);
  });

  it('corrida: a mesma Idempotency-Key nos dois servidores cria UM registro; outro corpo é 409', async () => {
    const { id, token } = await key(people.ana);
    for (let round = 0; round < 5; round += 1) {
      const idempotencyKey = `corrida-SINTETICA-${round}`;
      const body = { kind: 'pj', name: `Corrida ${id} ${round} SINTETICA` };
      const answers = await Promise.all([here, there, here, there].map((server) => server(token, 'POST', 'contacts', body, idempotencyKey)));
      const done = answers.filter(({ status }) => status === 201);
      expect(done.length, JSON.stringify(answers.map(({ status, body: { code } }) => [status, code]))).toBeGreaterThan(0);
      for (const answer of answers) if (answer.status !== 201) expect([answer.status, answer.body.code]).toEqual([409, 'PUBLIC_API_IDEMPOTENCY_IN_PROGRESS']);
      expect(done.filter(({ replayed }) => !replayed)).toHaveLength(1);
      expect(new Set(done.map(({ body: { data } }) => data.id)).size).toBe(1);
      expect(await rows(A, 'SELECT count(*)::int AS total FROM public.parties WHERE company_id = $1 AND name = $2', A.companyId, body.name)).toEqual([{ total: 1 }]);
      const again = await there(token, 'POST', 'contacts', body, idempotencyKey);
      expect([again.status, again.replayed, again.body.data.id]).toEqual([201, true, done[0]!.body.data.id]);
      expect((await here(token, 'POST', 'contacts', { ...body, name: 'Outra SINTETICA' }, idempotencyKey)).body.code).toBe('PUBLIC_API_IDEMPOTENCY_KEY_REUSED');
      await clearWindows();
    }
    const saved = await rows(A, 'SELECT * FROM public.public_api_idempotency_keys WHERE credential_ref = $1', `chave:${id}`);
    expect(saved).toHaveLength(5);
    expect(JSON.stringify(saved)).not.toMatch(/SINTETICA/u);
  });

  it('limite somado entre os dois servidores: 60 da chave, 20 escritas; Redis conta certo mesmo em paralelo', async () => {
    const reader = await key(people.ana);
    const reads = await Promise.all(Array.from({ length: 66 }, (_, index) => (index % 2 ? there : here)(reader.token, 'GET', 'contacts?limit=1')));
    expect(reads.filter(({ status }) => status === 200)).toHaveLength(60);
    const refused = reads.filter(({ status }) => status === 429);
    expect(refused).toHaveLength(6);
    for (const { headers, body } of refused) {
      expect(body.code).toBe('PUBLIC_API_RATE_LIMITED');
      expect(Number(headers['retry-after'])).toBeGreaterThan(0);
      expect(Number(headers['retry-after'])).toBeLessThanOrEqual(60);
    }
    await clearWindows();
    const writer = await key(people.ana);
    const writes: Answer[] = [];
    for (let index = 0; index < 22; index += 1) writes.push(await (index % 2 ? there : here)(writer.token, 'POST', 'contacts', { kind: 'pj', name: `Escrita ${index} SINTETICA` }));
    expect(writes.map(({ status }) => status)).toEqual([...Array.from({ length: 20 }, () => 201), 429, 429]);
    expect((await here(writer.token, 'GET', 'contacts')).status).toBe(200);
  });

  it('a 301ª chamada da empresa no minuto é 429, com seis chaves nos dois servidores; a outra empresa segue', async () => {
    const keys = await Promise.all(Array.from({ length: 6 }, () => key(people.ana)));
    const foreign = await key(people.ana, B);
    const statuses: number[] = [];
    for (let round = 0; round < 51; round += 1) statuses.push(...(await Promise.all(keys.map(({ token }, index) => (index % 2 ? there : here)(token, 'GET', 'contacts?limit=1')))).map(({ status }) => status));
    expect([statuses.filter((status) => status === 200).length, statuses.filter((status) => status === 429).length]).toEqual([300, 6]);
    expect((await here(foreign.token, 'GET', 'contacts')).status).toBe(200);
  });

  it('empresa de teste: só vazia pode ser marcada, a marca não sai, e cada chave só vale no seu lado', async () => {
    const sandbox = new PostgresCompanySandbox(real.app.database);
    const never = async () => undefined;
    const test = await key(people.ana, B, 'sandbox');
    const live = await key(people.ana, B);
    expect(await both(test.token, 'GET', 'contacts')).toEqual(same(403, 'PUBLIC_API_TEST_KEY_ON_REAL_COMPANY'));
    await expect(sandbox.mark(A, never)).rejects.toMatchObject({ code: 'COMPANY_TEST_MARK_HAS_DATA', statusCode: 409 });
    expect(await sandbox.isTest(A)).toBe(false);
    await expect(rows(A, 'UPDATE public.companies SET is_test = true WHERE id = $1', B.companyId)).rejects.toMatchObject({ code: '42501', message: 'COMPANY_TEST_MARK_SCOPE' });
    // A trilha falhou: a marca não fica.
    await expect(sandbox.mark(B, async () => { throw new Error('sem trilha'); })).rejects.toThrow('sem trilha');
    expect(await sandbox.isTest(B)).toBe(false);
    expect(await sandbox.mark(B, never)).toEqual({ changed: true });
    expect(await sandbox.mark(B, never)).toEqual({ changed: false });
    await expect(rows(B, 'UPDATE public.companies SET is_test = false WHERE id = $1', B.companyId)).rejects.toMatchObject({ code: '23514', message: 'COMPANY_TEST_MARK_FINAL' });
    expect(await both(test.token, 'GET', 'contacts')).toEqual(same(200));
    expect(await both(live.token, 'GET', 'contacts')).toEqual(same(403, 'PUBLIC_API_LIVE_KEY_ON_TEST_COMPANY'));
  });

  it('banco: a tabela de idempotência só mostra e só aceita a própria empresa; o aplicativo não apaga nem reescreve; a limpeza é por prazo', async () => {
    const insert = (scope: EstoqueScope, name: string) => [`INSERT INTO public.public_api_idempotency_keys (tenant_id, company_id, credential_ref, key_hash, request_hash, locked_until, created_by) VALUES ($1, $2, $3, $4, $4, now(), 'teste') RETURNING id`,
      scope.tenantId, scope.companyId, `chave:${randomUUID()}`, createHash('sha256').update(name).digest('hex')] as const;
    const attempt = async (scope: EstoqueScope, text: string, ...values: unknown[]) => {
      await direct.query('BEGIN');
      try {
        await direct.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
        return await direct.query(text, values).then((result) => result.rowCount, (error: { code: string }) => error.code);
      } finally {
        await direct.query('ROLLBACK');
      }
    };
    expect(await attempt(A, ...insert(A, 'a'))).toBe(1);
    expect(await attempt(A, ...insert(B, 'b'))).toBe('42501');
    const [text, ...values] = insert(A, randomUUID());
    const [row] = await rows(A, text, ...values);
    const found = 'SELECT 1 FROM public.public_api_idempotency_keys WHERE id = $1';
    expect([await attempt(A, found, row!.id), await attempt(B, found, row!.id)]).toEqual([1, 0]);
    expect(await attempt(A, 'DELETE FROM public.public_api_idempotency_keys')).toBe('42501');
    expect(await attempt(A, 'UPDATE public.public_api_idempotency_keys SET key_hash = key_hash')).toBe('42501');
    expect(await attempt(A, "UPDATE public.public_api_idempotency_keys SET request_hash = repeat('0', 64) WHERE id = $1", row!.id)).toBe('23514');
    await rows(A, "UPDATE public.public_api_idempotency_keys SET status = 'concluida', response_status = 201, resource_id = gen_random_uuid() WHERE id = $1", row!.id);
    expect(await attempt(A, "UPDATE public.public_api_idempotency_keys SET status = 'liberada' WHERE id = $1", row!.id)).toBe('23514');
    expect(await attempt(A, 'SELECT dz23_private.public_api_purge_idempotency($1, $2, 10)', B.tenantId, B.companyId)).toBe('42501');
    // Só o que não muda há 30 dias sai.
    const purge = async () => (await direct.query('BEGIN'), await direct.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [A.tenantId, A.companyId]),
      (await direct.query<{ total: number }>('SELECT dz23_private.public_api_purge_idempotency($1, $2, 100) AS total', [A.tenantId, A.companyId])).rows[0]!.total);
    for (const [age, total] of [['29 days', 0], ['31 days', 1]] as const) {
      const [old, ...rest] = insert(A, randomUUID());
      const [created] = await rows(A, old.replace('created_by)', 'created_by, updated_at)').replace("'teste')", `'teste', now() - interval '${age}')`), ...rest);
      expect(await purge(), age).toBe(total);
      await direct.query('COMMIT');
      expect(await rows(A, found, created!.id)).toHaveLength(1 - total);
    }
  });

  it('nem o log nem a trilha levam chave, CPF, e-mail, nome ou Idempotency-Key, nos dois processos', async () => {
    const { token } = await key(people.ana);
    await both(token, 'GET', `contacts?q=${CPF}`);
    await there(token, 'POST', 'contacts', { kind: 'pf', name: 'Zuleica SINTETICA', document: '11144477735', email: 'zuleica.sintetica@exemplo.test' }, 'chave-secreta-do-cliente-0001');
    await here(`${token}x`, 'GET', 'contacts');
    await vi.waitFor(() => { expect(otherOutput).toContain('"event":"public_api_call"'); });
    const mine = output.join('');
    expect(mine).toContain('"event":"public_api_call"');
    const trail = JSON.stringify(await rows(A, 'SELECT * FROM public.developer_api_key_audit_events WHERE company_id = $1', A.companyId));
    for (const text of [mine, otherOutput, trail]) {
      for (const secret of [...tokens, CPF, '11144477735', 'maria.sintetica@exemplo.test', 'zuleica.sintetica@exemplo.test', 'Zuleica', 'chave-secreta-do-cliente']) expect(text.includes(secret), secret.slice(0, 10)).toBe(false);
    }
  });
});
