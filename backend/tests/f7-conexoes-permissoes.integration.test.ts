import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConnectionPermissionsService, checkConnection, readOperationState, reserveUsage, settleUsage } from '../api/src/connection-permissions/index.js';
import { OAuthService, PostgresOAuthRepository } from '../api/src/oauth-server/index.js';
import { s256Challenge } from '../api/src/oauth-server/pkce.js';
import { OWNER, connect, inScope } from './helpers/f7-acoes-previa.js';
import { redoOutsideSends, undoOutsideSends } from './helpers/f7-envios-migracoes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditHook, AuditRequest } from '../api/src/audit-trail/index.js';
import type { ConnectionCard, ConnectionPair, ConnectionViewer, Reservation, ReservationInput } from '../api/src/connection-permissions/index.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { Scope } from './helpers/f7-acoes-previa.js';

/*
 * F7-K2 no Postgres real (papel da aplicação, RLS forçado): o limite é dinheiro, então a soma é provada com pedidos juntos, em duas
 * instâncias (dois pools). Dados SINTETICOS; a limpeza apaga só este inquilino.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const upSql = readFileSync(new URL('20270101001200_f7_conexoes_permissoes.sql', scripts), 'utf8');
const downSql = readFileSync(new URL('down/20270101001200_f7_conexoes_permissoes.sql', scripts), 'utf8');
const upFix = readFileSync(new URL('20270101001810_f7_despacho_seguranca.sql', scripts), 'utf8');
const downFix = readFileSync(new URL('down/20270101001810_f7_despacho_seguranca.sql', scripts), 'utf8');
const upTrail = readFileSync(new URL('20270101001820_f7_origem_trilhas.sql', scripts), 'utf8');
const downTrail = readFileSync(new URL('down/20270101001820_f7_origem_trilhas.sql', scripts), 'utf8');
/** A F7-K4 aponta para as conexões: na volta, sai antes; na ida, entra depois. */
const upActions = ['20270101001210_f7_acoes_conexao.sql', '20270101001220_f7_guarda_pedidos.sql', '20270101001250_f7_resolver_duvida_antiga.sql'].map((name) => readFileSync(new URL(name, scripts), 'utf8')).join('\n');
const downActions = ['down/20270101001250_f7_resolver_duvida_antiga.sql', 'down/20270101001220_f7_guarda_pedidos.sql', 'down/20270101001210_f7_acoes_conexao.sql'].map((name) => readFileSync(new URL(name, scripts), 'utf8')).join('\n');
const TRAILS = ['audit_trail', 'inbox_audit_events', 'fiscal_audit_events', 'oauth_audit_events'];
const TABLES = ['connection_daily_usage', 'connection_permissions', 'connection_company_settings'];
const API = 'https://api.sintetico.exemplo/api/v1';
const MCP = 'https://api.sintetico.exemplo/mcp';
const NOON = new Date('2027-01-10T16:00:00.000Z');

const card = (over: Partial<ConnectionCard> = {}): ConnectionCard => ({ key: 'vendas.criar_venda', title: 'Criar venda', route: 'POST /api/sales', groups: ['vender_cobrar'], area: 'vendas', risk: 'alto', since: 1, ...over });
const READ = card({ key: 'vendas.ver_vendas', title: 'Vendas', route: 'GET /api/sales', groups: ['consultar'], risk: 'leitura' });
const NOTE = card({ key: 'fiscal.emitir_nota', title: 'Emitir nota', route: 'POST /api/notes', groups: ['fiscal'], area: 'fiscal' });
const CARDS = [READ, card(), NOTE];
const ALL: ConnectionPair[] = ['consultar.vendas', 'fiscal.fiscal', 'vender_cobrar.vendas'];

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });

describeWithDatabase('F7-K2: o que cada conexão pode, no Postgres real', () => {
  const tenantId = randomUUID();
  let A: Scope;
  let B: Scope;
  const used: Scope[] = [];
  const admin = new Client({ connectionString: migrationUrl });
  let databases: [DatabaseService, DatabaseService];

  const rows = (text: string, values: unknown[] = [], scope = A) => inScope(admin, scope, async () => (await admin.query<Record<string, unknown>>(text, values)).rows);
  const company = async (): Promise<Scope> => {
    const scope = { tenantId, companyId: randomUUID() };
    used.push(scope);
    await inScope(admin, scope, async () => { await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status, timezone) VALUES ($1::uuid, $2, $1::text, 'SINTETICO', 'active', 'America/Manaus')", [scope.companyId, tenantId]); });
    return scope;
  };
  /** Autorização já existente; `allowed` indefinido = conexão de antes da F7-K2, sem linha. */
  const grant = async (allowed: ConnectionPair[] | undefined = ALL, over: { scope?: Scope; resource?: string; owner?: string } = {}) => {
    const { scope = A, resource = API, owner = 'ana' } = over;
    const [client, id] = [randomUUID(), randomUUID()];
    const groups = ['grupo:consultar', 'grupo:vender_cobrar', 'grupo:fiscal'];
    await rows(`INSERT INTO public.oauth_clients (id, tenant_id, company_id, kind, client_id, name, redirect_uris, refresh_allowed, created_by) VALUES ($1::uuid, $2, $3, 'cimd', 'https://x.exemplo/' || $1::text, 'Assistente SINTETICO', '["https://x.exemplo/r"]', true, 'ana')`, [client, scope.tenantId, scope.companyId], scope);
    await rows(`INSERT INTO public.oauth_grants (id, tenant_id, company_id, user_id, client_ref, client_id, scopes, resource, refresh_allowed, created_by) VALUES ($1, $2, $3, $4, $5::uuid, 'https://x.exemplo/' || $5::text, $6::jsonb, $7, true, $4)`, [id, scope.tenantId, scope.companyId, owner, client, JSON.stringify(groups), resource], scope);
    if (allowed) await rows(`INSERT INTO public.connection_permissions (id, tenant_id, company_id, grant_id, owner_id, allowed, catalog_version, created_by, updated_by) VALUES ($1, $2, $3, $1, $4, $5, 1, $4, $4)`, [id, scope.tenantId, scope.companyId, owner, allowed], scope);
    return id;
  };
  const key = async (owner = 'ana') => {
    const id = randomUUID();
    await rows(`INSERT INTO public.developer_api_keys (id, tenant_id, company_id, name, environment, prefix, masked_token, token_digest, permissions, created_by, updated_by, created_at, updated_at)
      VALUES ($1, $2, $3, 'Chave SINTETICA', 'production', 'dz23_live_', 'dz23_live_...', $4, '["sales:read"]', $5, $5, now(), now())`, [id, A.tenantId, A.companyId, createHash('sha256').update(id).digest('hex'), owner]);
    return id;
  };
  const TOKEN = ['grupo:consultar', 'grupo:vender_cobrar', 'grupo:fiscal'] as const;
  const input = (connectionId: string, amountCents: ReservationInput['amountCents'], over: Partial<ReservationInput> = {}): ReservationInput =>
    ({ ...A, connectionId, tokenScopes: TOKEN, operationId: randomUUID(), card: card(), amountCents, now: NOON, ...over });
  const reserve = (request: ReservationInput, database = databases[0]) => database.withTenantScope(request, (tx) => reserveUsage(tx, request));
  const settle = (operationId: string, outcome: 'concluida' | 'falhou' | 'incerta', scope = A) => databases[1].withTenantScope(scope, (tx) => settleUsage(tx, { ...scope, operationId, outcome }));
  /** Todos ao mesmo tempo, metade em cada instância. */
  const together = (requests: ReservationInput[]) => Promise.all(requests.map((request, index) => reserve(request, databases[index % 2 as 0 | 1])));
  const tally = (answers: Reservation[]) => answers.reduce<Record<string, number>>((sum, answer) => { const name = answer.status === 'ok' ? 'ok' : answer.reason; return { ...sum, [name]: (sum[name] ?? 0) + 1 }; }, {});
  const spent = async (scope = A) => Number((await rows("SELECT COALESCE(sum(amount_cents), 0) AS n FROM public.connection_daily_usage WHERE company_id = $1 AND status <> 'devolvida'", [scope.companyId], scope))[0]!.n);

  /** Dentro de uma transação que será desfeita: tira das trilhas o que veio de conexão, em qualquer empresa (o RLS forçado esconderia as outras). */
  const clearTrails = async () => {
    for (const table of TRAILS) {
      await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
      await admin.query(`DELETE FROM public.${table} WHERE via_connection_id IS NOT NULL`);
      await admin.query(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
      await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
    }
  };

  const audit = (scope = A, fail = false): AuditHook => async (events, tx) => {
    const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(databases[0]), nodeEnv: 'test' });
    for (const event of events) await trail.recordInTransaction({ id: 'pedido-SINTETICO', actor: { id: 'ana', ...scope } } as AuditRequest, { ...event, scope }, tx!);
    if (fail) throw new Error('trilha fora SINTETICO');
  };
  const service = (index: 0 | 1 = 0) => new ConnectionPermissionsService({ database: databases[index], cards: () => CARDS });
  const viewer = (over: Partial<ConnectionViewer> = {}): ConnectionViewer => ({ ...A, userId: 'ana', admin: true, access: OWNER, recentSession: true, ...over });
  const asApp = (scope: Scope, statement: string) => databases[0].withTenantScope(scope, async (tx) => (await tx.execute(sql.raw(statement))).rows);
  const codeOf = (work: Promise<unknown>) => work.then(() => 'NENHUM_ERRO', (error: { code?: string; cause?: { code?: string } }) => error.cause?.code ?? error.code ?? String(error));

  beforeAll(async () => {
    await admin.connect();
    databases = [connect(appUrl), connect(appUrl)];
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1::uuid, $1::text, 'SINTETICO', 'active')", [tenantId]);
    B = await company();
  });
  // Cada teste na sua empresa: a soma do dia começa em zero.
  beforeEach(async () => { A = await company(); });

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    const tables = [...TABLES, 'oauth_audit_events', 'oauth_codes', 'oauth_grants', 'oauth_clients', 'developer_api_keys', 'agent_tool_kill_switches', 'audit_trail', 'companies'];
    try {
      await admin.query('BEGIN');
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const scope of used) {
        await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
        for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1 AND ${table === 'companies' ? 'id' : 'company_id'}::text = $2`, [scope.tenantId, scope.companyId]);
      }
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('DELETE FROM public.tenants WHERE id = $1::uuid', [tenantId]);
      await admin.query('COMMIT');
    } finally {
      await admin.query('ROLLBACK').catch(() => undefined);
      await Promise.all([admin.end(), ...databases.map((database) => database.shutdown())]);
    }
  });

  it('40 pedidos de R$ 1.000 juntos em duas instâncias: cabem 20 e o resto pede toque, nem um centavo a mais', async () => {
    const id = await grant();
    expect(tally(await together(Array.from({ length: 40 }, () => input(id, 100_000))))).toEqual({ ok: 20, limite_do_dia: 20 });
    expect(await spent()).toBe(2_000_000);
  });

  it('dois de R$ 3.000 juntos com o dia em R$ 5.000: um passa e o outro pede toque, em 10 rodadas', async () => {
    for (let round = 0; round < 10; round += 1) {
      const id = await grant();
      await rows('UPDATE public.connection_permissions SET per_day_cents = 500000 WHERE id = $1', [id]);
      expect(tally(await together([input(id, 300_000), input(id, 300_000)]))).toEqual({ ok: 1, limite_do_dia: 1 });
    }
  });

  it('as conexões somam no limite da empresa: três conexões, 60 pedidos juntos, R$ 50.000 exatos', async () => {
    const ids = [await grant(), await grant(), await grant()];
    const answers = await together(Array.from({ length: 60 }, (_, index) => input(ids[index % 3]!, 100_000)));
    expect(answers.filter((answer) => answer.status === 'ok')).toHaveLength(50);
    expect(await spent()).toBe(5_000_000);
    expect(await reserve(input(ids[0]!, 1))).toMatchObject({ status: 'precisa_toque' });
    expect(await spent(B)).toBe(0);
  });

  it('a segunda conexão espera a primeira terminar e soma o que ela gravou: R$ 3.000 e R$ 3.000 com a empresa em R$ 5.000', async () => {
    const ids = [await grant(), await grant()] as const;
    // A linha da empresa já existe: a espera não pode vir só da criação dela.
    await service().changeCompanySettings(viewer(), { dayCents: 500_000 }, audit());
    for (const outcome of ['grava', 'cai'] as const) {
      let release = (): void => undefined;
      let reserved = (): void => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { reserved = resolve; });
      const first = databases[0].withTenantScope(A, async (tx) => {
        const answer = await reserveUsage(tx, input(ids[0], 300_000));
        reserved();
        await held;
        if (outcome === 'cai') throw new Error('caiu SINTETICO');
        return answer;
      }).catch(() => 'caiu' as const);
      await started;
      let finished = false;
      const second = reserve(input(ids[1], 300_000), databases[1]).finally(() => { finished = true; });
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      expect(finished, outcome).toBe(false);
      release();
      await first;
      expect(await second, outcome).toMatchObject(outcome === 'grava' ? { status: 'precisa_toque', reason: 'limite_da_empresa' } : { status: 'ok' });
      expect(await spent(), outcome).toBe(300_000);
      await rows("UPDATE public.connection_daily_usage SET status = 'devolvida', settled_at = now() WHERE company_id = $1 AND status = 'reservada'", [A.companyId]);
    }
  });

  it('notas do dia contam por quantidade: 60 notas sem valor juntas, 50 passam', async () => {
    const id = await grant();
    expect(tally(await together(Array.from({ length: 60 }, () => input(id, 'sem_valor', { card: NOTE }))))).toEqual({ ok: 50, limite_de_notas: 10 });
  });

  it('falha devolve; incerta e reserva sem resultado (processo caiu) continuam contando; concluída não volta', async () => {
    const id = await grant();
    const operations = Array.from({ length: 4 }, () => input(id, 500_000));
    for (const operation of operations) expect(await reserve(operation)).toMatchObject({ status: 'ok' });
    const [failed, uncertain, done] = operations.map((operation) => operation.operationId) as [string, string, string];
    expect(await reserve(input(id, 1))).toMatchObject({ reason: 'limite_do_dia' });
    await settle(uncertain, 'incerta');
    await settle(done, 'concluida');
    expect(await spent()).toBe(2_000_000);
    expect(await settle(failed, 'falhou')).toEqual({ changed: true });
    expect(await settle(failed, 'falhou')).toEqual({ changed: false });
    expect(await spent()).toBe(1_500_000);
    expect(await reserve(input(id, 500_000))).toMatchObject({ status: 'ok' });
    // Esclarecida depois: não aconteceu.
    expect(await settle(uncertain, 'falhou')).toEqual({ changed: true });
    expect(await codeOf(settle(done, 'falhou'))).toBe('CONNECTION_USAGE_CONFLICT');
    // A rota confirmou depois da devolução: o que aconteceu conta (SEG-K3-1).
    const counted = await spent();
    expect(await settle(failed, 'concluida')).toEqual({ changed: true });
    expect(await spent()).toBe(counted + 500_000);
    expect(await codeOf(settle(failed, 'incerta'))).toBe('CONNECTION_USAGE_CONFLICT');
    expect(await codeOf(settle(randomUUID(), 'falhou'))).toBe('CONNECTION_USAGE_NOT_FOUND');
    expect(await codeOf(databases[0].withTenantScope(A, (tx) => tx.execute(sql`UPDATE public.connection_daily_usage SET status = 'devolvida' WHERE operation_id = ${done}::uuid`)))).toBe('23514');
  });

  it('queda antes do fim da transação: a reserva some com ela', async () => {
    const id = await grant();
    const request = input(id, 500_000);
    await expect(databases[0].withTenantScope(A, async (tx) => { await reserveUsage(tx, request); throw new Error('caiu SINTETICO'); })).rejects.toThrow('caiu SINTETICO');
    expect(await spent()).toBe(0);
    expect(await reserve(request)).toMatchObject({ status: 'ok', replayed: false });
  });

  it('a mesma operação 20 vezes junta: uma reserva e as outras esperam ela terminar; com outro valor, erro; devolvida não ressuscita', async () => {
    const id = await grant();
    const request = input(id, 400_000);
    const answers = await Promise.all(Array.from({ length: 20 }, (_, index) => codeOf(reserve(request, databases[index % 2 as 0 | 1]))));
    expect(answers.filter((answer) => answer === 'NENHUM_ERRO')).toHaveLength(1);
    expect(answers.filter((answer) => answer === 'CONNECTION_USAGE_RUNNING')).toHaveLength(19);
    expect(await spent()).toBe(400_000);
    expect(await codeOf(reserve({ ...request, amountCents: 1 }))).toBe('CONNECTION_USAGE_CONFLICT');
    await settle(request.operationId, 'falhou');
    // SEG2-1: "já terminou sem fazer nada" não é "usada com outro pedido".
    expect(await codeOf(reserve(request))).toBe('CONNECTION_USAGE_CLOSED');
    expect(await codeOf(reserve({ ...request, amountCents: 1 }))).toBe('CONNECTION_USAGE_CONFLICT');
  });

  it('SEG2-1: o estado gravado da operação responde pelo que houve, e a empresa B não o vê', async () => {
    const id = await grant();
    const neighbour = await grant();
    const stateOf = (operationId: string, scope = A, connectionId = id) => databases[1].withTenantScope(scope, (tx) => readOperationState(tx, { ...scope, connectionId, operationId }));
    const states: Record<string, unknown> = {};
    for (const outcome of ['concluida', 'falhou', 'incerta'] as const) {
      const request = input(id, 100);
      expect(await stateOf(request.operationId)).toBeNull();
      await reserve(request);
      expect(await stateOf(request.operationId)).toBe('em_andamento');
      expect(await stateOf(request.operationId, B)).toBeNull();
      await settle(request.operationId, outcome);
      states[outcome] = await stateOf(request.operationId);
      // F7-K4: outra conexão da mesma empresa não fez nada com este número.
      expect(await stateOf(request.operationId, A, neighbour)).toBeNull();
    }
    expect(states).toEqual({ concluida: 'aconteceu', falhou: 'nao_aconteceu', incerta: 'incerto' });
    // Aberta há mais de 10 minutos: quem ia dizer caiu, ninguém sabe.
    const lost = input(id, 100);
    await reserve(lost);
    await inScope(admin, A, async () => {
      await admin.query('ALTER TABLE public.connection_daily_usage DISABLE TRIGGER USER');
      await admin.query("UPDATE public.connection_daily_usage SET created_at = now() - interval '11 minutes' WHERE operation_id = $1", [lost.operationId]);
      await admin.query('ALTER TABLE public.connection_daily_usage ENABLE TRIGGER USER');
    });
    expect(await stateOf(lost.operationId)).toBe('incerto');
  });

  it('SEG2-5: a quantidade real entra com a conclusão, só para mais, e só no que a função já contava', async () => {
    const id = await grant();
    const counts = async (operationId: string) => (await rows('SELECT items, invoices, messages, deletions FROM public.connection_daily_usage WHERE operation_id = $1', [operationId]))[0];
    const finish = (operationId: string, outcome: 'concluida' | 'falhou', items: number) => databases[0].withTenantScope(A, (tx) => settleUsage(tx, { ...A, operationId, outcome, items }));
    const note = input(id, 100, { card: NOTE, items: 1 });
    await reserve(note);
    await finish(note.operationId, 'concluida', 7);
    expect(await counts(note.operationId)).toEqual({ items: 7, invoices: 7, messages: 0, deletions: 0 });
    const sale = input(id, 100, { items: 5 });
    await reserve(sale);
    await finish(sale.operationId, 'concluida', 2);
    expect(await counts(sale.operationId)).toEqual({ items: 5, invoices: 0, messages: 0, deletions: 0 });
    const undone = input(id, 100, { items: 5 });
    await reserve(undone);
    await finish(undone.operationId, 'falhou', 9);
    expect(await counts(undone.operationId)).toMatchObject({ items: 5 });
    // Direto no banco, como o app: para menos, sem concluir, no que não contava e depois de concluída.
    const direct = (operationId: string, change: string) => codeOf(asApp(A, `UPDATE public.connection_daily_usage SET settled_at = now(), ${change} WHERE operation_id = '${operationId}'`));
    const open = input(id, 100, { items: 5 });
    await reserve(open);
    for (const change of ["status = 'concluida', items = 4", "status = 'incerta', items = 6", "status = 'concluida', invoices = 1", "status = 'concluida', messages = 1"]) expect(await direct(open.operationId, change), change).toBe('23514');
    expect(await direct(note.operationId, 'items = 8')).toBe('23514');
    expect(await direct(open.operationId, "status = 'concluida', items = 6")).toBe('NENHUM_ERRO');
  });

  it('SEG-K3-1: a repetição só entra depois que a primeira disse o resultado, ou passados 10 minutos; e só com o mesmo conteúdo', async () => {
    const id = await grant();
    const [hash, other] = ['a'.repeat(64), 'b'.repeat(64)];
    const request = input(id, 100_000, { requestHash: hash });
    expect(await reserve(request)).toMatchObject({ status: 'ok', replayed: false });
    expect(await codeOf(reserve(request))).toBe('CONNECTION_USAGE_RUNNING');
    // Conteúdo diferente é erro em qualquer estado, mesmo com o mesmo valor.
    for (const requestHash of [other, undefined]) expect(await codeOf(reserve({ ...request, requestHash } as ReservationInput))).toBe('CONNECTION_USAGE_CONFLICT');
    // O processo caiu com a reserva aberta: 9 minutos ainda espera, 11 libera a repetição.
    const age = (minutes: number) => inScope(admin, A, async () => {
      await admin.query('ALTER TABLE public.connection_daily_usage DISABLE TRIGGER USER');
      await admin.query('UPDATE public.connection_daily_usage SET created_at = now() - make_interval(mins => $2) WHERE operation_id = $1', [request.operationId, minutes]);
      await admin.query('ALTER TABLE public.connection_daily_usage ENABLE TRIGGER USER');
    });
    await age(9);
    expect(await codeOf(reserve(request))).toBe('CONNECTION_USAGE_RUNNING');
    await age(11);
    expect(await reserve(request)).toMatchObject({ status: 'ok', replayed: true });
    for (const outcome of ['incerta', 'concluida'] as const) {
      await settle(request.operationId, outcome);
      expect(await reserve(request), outcome).toMatchObject({ status: 'ok', replayed: true });
      expect(await codeOf(reserve({ ...request, requestHash: other })), outcome).toBe('CONNECTION_USAGE_CONFLICT');
    }
    expect(await spent()).toBe(100_000);
    expect(await codeOf(databases[0].withTenantScope(A, (tx) => tx.execute(sql`UPDATE public.connection_daily_usage SET request_hash = ${other} WHERE operation_id = ${request.operationId}::uuid`)))).toBe('42501');
  });

  it('F7-K4: com o mesmo pedido, o registro que mudou não esconde o resultado: terminada diz que terminou, em curso diz que está em curso', async () => {
    const id = await grant();
    const request = input(id, 100_000, { requestHash: 'c'.repeat(64) });
    const changed = [{ ...request, amountCents: 90_000 }, { ...request, items: 3 }];
    await reserve(request);
    for (const again of changed) expect(await codeOf(reserve(again))).toBe('CONNECTION_USAGE_RUNNING');
    // Não se sabe o que houve, e o valor novo não foi reservado: não roda.
    await settle(request.operationId, 'incerta');
    for (const again of changed) expect(await codeOf(reserve(again))).toBe('CONNECTION_USAGE_CONFLICT');
    const undone = { ...request, operationId: randomUUID() };
    await reserve(undone);
    await settle(undone.operationId, 'falhou');
    expect(await codeOf(reserve({ ...undone, amountCents: 90_000 }))).toBe('CONNECTION_USAGE_CLOSED');
    expect(await spent()).toBe(100_000);
  });

  it('o dia vira à meia-noite da empresa (Manaus, 04:00 UTC), e a devolução volta para o dia da reserva', async () => {
    const id = await grant();
    const [before, after] = [new Date('2027-01-11T03:59:59.000Z'), new Date('2027-01-11T04:00:00.000Z')];
    const first = input(id, 500_000, { now: before });
    expect(await reserve(first)).toEqual({ status: 'ok', day: '2027-01-10', replayed: false });
    for (let index = 0; index < 3; index += 1) await reserve(input(id, 500_000, { now: before }));
    expect(await reserve(input(id, 1, { now: before }))).toMatchObject({ reason: 'limite_do_dia' });
    expect(await reserve(input(id, 500_000, { now: after }))).toEqual({ status: 'ok', day: '2027-01-11', replayed: false });
    await settle(first.operationId, 'falhou');
    expect((await rows("SELECT business_date::text AS day, sum(amount_cents)::int AS cents FROM public.connection_daily_usage WHERE company_id = $1 AND status <> 'devolvida' GROUP BY 1 ORDER BY 1", [A.companyId]))).toEqual([{ day: '2027-01-10', cents: 1_500_000 }, { day: '2027-01-11', cents: 500_000 }]);
    // Sem relógio de teste, vale o do banco, no fuso da empresa.
    const [today] = await rows("SELECT (now() AT TIME ZONE 'America/Manaus')::date::text AS day");
    expect(await reserve({ ...input(id, 1), now: undefined } as ReservationInput)).toMatchObject({ status: 'ok', day: today!.day });
  });

  it('transação REPEATABLE READ é recusada: a soma poderia ser velha', async () => {
    const id = await grant();
    const app = new Client({ connectionString: appUrl });
    await app.connect();
    try {
      const { drizzle } = await import('drizzle-orm/node-postgres');
      const work = drizzle(app).transaction(async (tx) => reserveUsage(tx as never, input(id, 1)), { isolationLevel: 'repeatable read' });
      expect(await codeOf(work)).toBe('CONNECTION_USAGE_ISOLATION');
    } finally {
      await app.end();
    }
  });

  it('pausar e desligar valem na chamada seguinte, na outra instância e para o que já estava preparado', async () => {
    const id = await grant();
    const prepared = input(id, 100_000);
    const check = (target: ConnectionCard) => databases[1].withTenantScope(A, (tx) => checkConnection(tx, { ...A, connectionId: id, tokenScopes: TOKEN }, target));
    expect(await check(card())).toEqual({ status: 'ok', connectionName: 'Assistente SINTETICO' });
    await service(0).pause(viewer(), id, audit());
    expect(await reserve(prepared, databases[1])).toMatchObject({ status: 'recusado', reason: 'conexao_pausada' });
    expect(await check(READ)).toMatchObject({ reason: 'conexao_pausada' });
    expect(await new PostgresOAuthRepository(databases[1]).connectionPaused(A, id)).toBe(true);
    await service(1).resume(viewer(), id, audit());
    expect(await reserve(prepared, databases[1])).toMatchObject({ status: 'ok' });

    const next = input(id, 100_000);
    await rows("INSERT INTO public.agent_tool_kill_switches (id, tenant_id, company_id, disabled, reason, changed_by, changed_at) VALUES ($1, $2, $3, true, 'SINTETICO', 'dona', now())", [randomUUID(), A.tenantId, A.companyId]);
    expect(await reserve(next)).toMatchObject({ reason: 'desligamento_geral' });
    expect(await check(READ)).toEqual({ status: 'ok', connectionName: 'Assistente SINTETICO' });
    await rows('UPDATE public.agent_tool_kill_switches SET disabled = false WHERE company_id = $1', [A.companyId]);

    // Tirar o grupo também.
    await service().change(viewer(), id, { choice: 'consultar' }, audit());
    expect(await reserve(next)).toMatchObject({ reason: 'funcao_nao_ligada' });
    await rows("UPDATE public.oauth_grants SET revoked_at = now(), revoked_reason = 'desconectado' WHERE id = $1", [id]);
    expect(await reserve(next)).toMatchObject({ reason: 'conexao_encerrada' });
    expect(await check(READ)).toMatchObject({ reason: 'conexao_encerrada' });
  });

  it('pausa pedida no meio de uma reserva espera a reserva; a seguinte já é recusada', async () => {
    const id = await grant();
    let release = (): void => undefined;
    let reserved = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { reserved = resolve; });
    const first = databases[0].withTenantScope(A, async (tx) => { const answer = await reserveUsage(tx, input(id, 100_000)); reserved(); await held; return answer; });
    await started;
    let paused = false;
    const pausing = service(1).pause(viewer(), id, audit()).then(() => { paused = true; });
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    expect(paused).toBe(false);
    release();
    expect(await first).toMatchObject({ status: 'ok' });
    await pausing;
    expect(await reserve(input(id, 1))).toMatchObject({ reason: 'conexao_pausada' });
  });

  it('assistente (MCP) só com a empresa ligada; exceção pede toque com qualquer limite', async () => {
    const id = await grant(ALL, { resource: MCP });
    expect(await reserve(input(id, 1))).toMatchObject({ reason: 'assistentes_desligados' });
    expect(await codeOf(service().changeCompanySettings(viewer({ recentSession: false }), { mcpEnabled: true }, audit()))).toBe('CONNECTION_SESSION_NOT_RECENT');
    expect(await codeOf(service().changeCompanySettings(viewer({ admin: false }), { mcpEnabled: true }, audit()))).toBe('CONNECTION_ADMIN_REQUIRED');
    await service().changeCompanySettings(viewer(), { mcpEnabled: true, dayCents: 100_000_000_000 }, audit());
    await service().change(viewer(), id, { limits: { perActionCents: 100_000_000_000, perDayCents: 100_000_000_000 } }, audit());
    expect(await reserve(input(id, 1))).toMatchObject({ status: 'ok' });
    expect(await reserve(input(id, 1, { card: card({ exception: 'dinheiro_para_fora' }) }))).toMatchObject({ status: 'precisa_toque', reason: 'sempre_na_tela' });
    expect(await reserve(input(id, null))).toMatchObject({ reason: 'valor_desconhecido' });
    expect(await rows("SELECT action FROM public.audit_trail WHERE company_id = $1 ORDER BY action", [A.companyId])).toEqual([{ action: 'connection.company.update' }, { action: 'connection.permissions.update' }]);
  });

  it('conexão antiga não alcança o catálogo e nada muda sozinha; ligada pela pessoa, só até a versão autorizada', async () => {
    const id = await grant([]);
    await rows('DELETE FROM public.connection_permissions WHERE id = $1', [id]);
    expect(await reserve(input(id, 1))).toMatchObject({ reason: 'funcao_nao_ligada' });
    expect(await service().view(viewer(), id)).toMatchObject({ configured: false, choice: null, allowed: [] });
    expect(await rows('SELECT 1 FROM public.connection_permissions WHERE id = $1', [id])).toEqual([]);
    expect(await service().change(viewer(), id, { choice: 'tudo' }, audit())).toMatchObject({ configured: true, allowed: ALL });
    expect(await reserve(input(id, 1))).toMatchObject({ status: 'ok' });
    expect(await reserve(input(id, 1, { card: card({ since: 2 }) }))).toMatchObject({ reason: 'funcao_nova' });
    // Token renovado com menos fica com menos.
    expect(await reserve(input(id, 1, { tokenScopes: ['grupo:consultar'] }))).toMatchObject({ reason: 'funcao_nao_ligada' });
  });

  it('chave de API: conexão da responsável; trocou de responsável, o que estava ligado deixa de valer', async () => {
    const id = await key();
    expect(await service().view(viewer(), id)).toMatchObject({ kind: 'chave', configured: false, warning: expect.any(String) });
    await service().change(viewer(), id, { allowed: ['vender_cobrar.vendas'] }, audit());
    expect(await reserve(input(id, 1, { tokenScopes: ['sales:read'] }))).toMatchObject({ status: 'ok' });
    await rows("UPDATE public.developer_api_keys SET created_by = 'beto' WHERE id = $1", [id]);
    expect(await reserve(input(id, 1, { tokenScopes: ['sales:read'] }))).toMatchObject({ reason: 'funcao_nao_ligada' });
    await rows('UPDATE public.developer_api_keys SET active = false WHERE id = $1', [id]);
    expect(await reserve(input(id, 1, { tokenScopes: ['sales:read'] }))).toMatchObject({ reason: 'conexao_encerrada' });
  });

  it('mudança e trilha juntas ou nada; de outra pessoa, 404; quem administra pausa e só ele retoma', async () => {
    const id = await grant(['consultar.vendas']);
    await expect(service().change(viewer(), id, { choice: 'tudo' }, audit(A, true))).rejects.toThrow('trilha fora');
    expect(await rows('SELECT allowed FROM public.connection_permissions WHERE id = $1', [id])).toEqual([{ allowed: ['consultar.vendas'] }]);
    expect(await rows('SELECT 1 FROM public.audit_trail WHERE company_id = $1', [A.companyId])).toEqual([]);

    expect(await codeOf(service().view(viewer({ userId: 'beto', admin: false }), id))).toBe('CONNECTION_NOT_FOUND');
    expect(await codeOf(service().view({ ...viewer(), ...B }, id))).toBe('CONNECTION_NOT_FOUND');
    const dona = viewer({ userId: 'dona' });
    expect(await codeOf(service().change(dona, id, { choice: 'tudo' }, audit()))).toBe('NENHUM_ERRO');
    expect(await codeOf(service().change(dona, id, { allowed: ALL }, audit()))).toBe('CONNECTION_OWNER_ONLY');
    await service().pause(dona, id, audit());
    expect(await codeOf(service().resume(viewer({ admin: false }), id, audit()))).toBe('CONNECTION_ADMIN_REQUIRED');
    expect(await service().resume(dona, id, audit())).toMatchObject({ paused: false });
    expect(await codeOf(service().change(viewer({ recentSession: false }), id, { choice: 'tudo' }, audit()))).toBe('CONNECTION_SESSION_NOT_RECENT');
    expect(await codeOf(service().change(viewer({ admin: false }), id, { limits: { perDayCents: 1 } }, audit()))).toBe('CONNECTION_ADMIN_REQUIRED');
  });

  it('a autorização e a permissão nascem juntas: trilha fora, nada fica gravado', async () => {
    const client = 'https://app.sintetico.exemplo/oauth/cliente.json';
    const redirect = 'https://app.sintetico.exemplo/retorno';
    const oauth = new OAuthService({ repository: new PostgresOAuthRepository(databases[0]), issuer: 'https://api.sintetico.exemplo', resources: [{ uri: MCP, scopes: ['grupo:consultar'] }],
      clientMetadata: { resolve: async () => ({ clientId: client, name: 'Assistente SINTETICO', redirectUris: [redirect], refreshAllowed: true }) } });
    const params = { response_type: 'code', client_id: client, redirect_uri: redirect, scope: 'grupo:consultar', state: 'estado', resource: MCP, code_challenge: s256Challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), code_challenge_method: 'S256' };
    const { requestHash } = await oauth.startAuthorization(params, A);
    const permission = { allowed: ['consultar.vendas'] as ConnectionPair[], catalogVersion: 1, limits: { perActionCents: 500_000, perDayCents: 2_000_000, invoicesPerDay: 50, messagesPerDay: 100, deletionsPerDay: 20, bulkItems: 20 } };
    const approve = (fail: boolean) => oauth.approve({ ...A, params, userId: 'ana', requestHash, requestId: 'r', connection: { permission,
      audit: (connectionId, tx) => audit(A, fail)([{ action: 'connection.create', resource: 'connection', recordId: connectionId, summary: 'SINTETICO', after: {} }], tx) } });
    await expect(approve(true)).rejects.toThrow('trilha fora');
    expect(await rows('SELECT 1 FROM public.oauth_grants WHERE company_id = $1', [A.companyId])).toEqual([]);
    await approve(false);
    expect(await rows('SELECT p.allowed, p.id = g.id AS same FROM public.connection_permissions p JOIN public.oauth_grants g ON g.id = p.grant_id WHERE p.company_id = $1', [A.companyId])).toEqual([{ allowed: ['consultar.vendas'], same: true }]);
  });

  it('empresa B não lê nem grava; a aplicação não apaga, nem muda valor já reservado', async () => {
    const id = await grant();
    const request = input(id, 100_000);
    await reserve(request);
    expect(await databases[0].withTenantScope(B, (tx) => reserveUsage(tx, { ...request, ...B }))).toMatchObject({ reason: 'conexao_encerrada' });
    expect(await codeOf(settle(request.operationId, 'falhou', B))).toBe('CONNECTION_USAGE_NOT_FOUND');
    for (const table of TABLES) {
      expect(await asApp(B, `SELECT * FROM public.${table} WHERE company_id = '${A.companyId}'`), table).toEqual([]);
      expect(await codeOf(asApp(A, `DELETE FROM public.${table}`)), table).toBe('42501');
      expect(await codeOf(asApp(A, `TRUNCATE public.${table}`)), table).toBe('42501');
    }
    expect(await asApp(B, `UPDATE public.connection_permissions SET paused_at = NULL, paused_by = NULL WHERE id = '${id}' RETURNING id`)).toEqual([]);
    expect(await codeOf(asApp(B, `INSERT INTO public.connection_company_settings (tenant_id, company_id) VALUES ('${A.tenantId}', '${A.companyId}')`))).toBe('42501');
    for (const change of ['amount_cents = 0', "business_date = '2020-01-01'"]) expect(await codeOf(asApp(A, `UPDATE public.connection_daily_usage SET ${change}`)), change).toBe('42501');
    expect(await codeOf(asApp(A, 'UPDATE public.connection_daily_usage SET invoices = 0'))).toBe('23514');
  });

  it('SEG-K3-4: a origem na trilha vem inteira ou não vem, não muda depois, e não atravessa empresa', async () => {
    const write = (columns: string, values: string, scope = A) => asApp(scope, `INSERT INTO public.audit_trail (id, tenant_id, company_id, actor_id, actor_kind, action, resource, summary${columns}) VALUES (gen_random_uuid(), '${scope.tenantId}', '${scope.companyId}', 'ana', 'user', 'prova.seg', 'connections', 'SINTETICO'${values})`);
    const all = ', via_connection_id, via_client_name, via_function_key, via_operation_id';
    await write('', '');
    await write(all, ", gen_random_uuid(), 'Assistente SINTETICO', 'vendas.criar', gen_random_uuid()");
    await write(all, ", gen_random_uuid(), 'Assistente SINTETICO', 'vendas.ver', NULL");
    for (const values of [", gen_random_uuid(), NULL, 'vendas.ver', NULL", ", gen_random_uuid(), 'x', NULL, NULL", ", NULL, 'x', 'vendas.ver', NULL", ', NULL, NULL, NULL, gen_random_uuid()', ", gen_random_uuid(), '', 'vendas.ver', NULL"]) {
      expect(await codeOf(write(all, values)), values).toBe('23514');
    }
    for (const change of ['via_connection_id = NULL', "via_client_name = 'outro'", "via_function_key = 'x'", 'via_operation_id = NULL']) expect(await codeOf(asApp(A, `UPDATE public.audit_trail SET ${change}`)), change).toBe('42501');
    expect(await rows("SELECT count(*)::int AS n, count(via_connection_id)::int AS via FROM public.audit_trail WHERE action = 'prova.seg' AND company_id = $1", [A.companyId])).toEqual([{ n: 3, via: 2 }]);
    expect(await asApp(B, "SELECT 1 FROM public.audit_trail WHERE action = 'prova.seg'")).toEqual([]);
  });

  it('F7-FIX-SEG-K3: o down recusa fora de transação, com origem na trilha e com reserva aberta; sem dado, desce e sobe igual', async () => {
    const shape = async () => (await admin.query("SELECT table_name, column_name, data_type, column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('audit_trail', 'connection_daily_usage') ORDER BY 1, 2")).rows
      .concat((await admin.query("SELECT conname, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid IN ('public.audit_trail'::regclass, 'public.connection_daily_usage'::regclass) ORDER BY 1")).rows)
      .concat((await admin.query("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid IN ('public.audit_trail'::regclass, 'public.connection_daily_usage'::regclass) ORDER BY 1")).rows)
      .concat((await admin.query("SELECT tgname, tgenabled FROM pg_trigger WHERE tgrelid IN ('public.audit_trail'::regclass, 'public.connection_daily_usage'::regclass) AND NOT tgisinternal ORDER BY 1")).rows)
      .concat((await admin.query("SELECT table_name, column_name, privilege_type, grantee FROM information_schema.column_privileges WHERE table_name IN ('audit_trail', 'connection_daily_usage') ORDER BY 1, 2, 3, 4")).rows)
      .concat((await admin.query("SELECT prosrc FROM pg_proc WHERE oid = 'dz23_private.connection_daily_usage_guard'::regproc")).rows);
    const clear = async () => {
      await admin.query('DELETE FROM public.connection_daily_usage');
      await clearTrails();
    };
    const undone = async (work: () => Promise<void>) => { await admin.query('BEGIN'); try { await work(); } finally { await admin.query('ROLLBACK'); } };
    await expect(admin.query(downFix.slice(downFix.indexOf('DO $f7segk3_down$'), downFix.indexOf('ALTER TABLE public.audit_trail DROP CONSTRAINT')))).rejects.toThrow(/DOWN_NOT_IN_TRANSACTION/u);
    await undone(async () => {
      await clear();
      await admin.query("INSERT INTO public.audit_trail (id, tenant_id, company_id, actor_id, actor_kind, action, resource, summary, via_connection_id, via_client_name, via_function_key) VALUES (gen_random_uuid(), $1, $2, 'ana', 'user', 'prova.seg', 'connections', 'SINTETICO', gen_random_uuid(), 'x', 'y')", [A.tenantId, A.companyId]);
      await expect(admin.query(downFix)).rejects.toThrow(/DESPACHO_DOWN_COM_DADOS:trilha=1,reservas=0/u);
    });
    await reserve(input(await grant(), 1, { requestHash: 'a'.repeat(64) }));
    await undone(async () => {
      await admin.query('ALTER TABLE public.audit_trail DISABLE TRIGGER USER');
      await admin.query('DELETE FROM public.audit_trail WHERE via_connection_id IS NOT NULL');
      await expect(admin.query(downFix)).rejects.toThrow(/DESPACHO_DOWN_COM_DADOS:trilha=0,reservas=[1-9]/u);
    });
    await undone(async () => {
      await clear();
      const before = await shape();
      await undoOutsideSends(admin);
      await admin.query(downTrail);
      await admin.query(downFix);
      const without = await shape();
      expect(JSON.stringify(without)).not.toMatch(/via_|request_hash/u);
      await admin.query(upFix);
      await admin.query(upTrail);
      await redoOutsideSends(admin);
      expect(await shape()).toEqual(before);
    });
  });

  it('down recusa com dado e fora de transação; up → down → up fica igual', async () => {
    await reserve(input(await grant(), 1));
    const shape = async () => (await admin.query(`SELECT table_name, column_name, data_type, column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY 1, 2`, [TABLES])).rows
      .concat((await admin.query(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = ANY(ARRAY['public.connection_daily_usage', 'public.connection_permissions', 'public.connection_company_settings', 'public.developer_api_keys']::regclass[]) ORDER BY 1`)).rows)
      .concat((await admin.query(`SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies WHERE tablename = ANY($1) ORDER BY 1, 2`, [TABLES])).rows)
      .concat((await admin.query(`SELECT table_name, column_name, privilege_type, grantee FROM information_schema.column_privileges WHERE table_name = ANY($1) ORDER BY 1, 2, 3, 4`, [TABLES])).rows);
    await expect(admin.query(downSql.slice(downSql.indexOf('DO $f7k2_down$'), downSql.indexOf('DROP TABLE')))).rejects.toThrow(/DOWN_NOT_IN_TRANSACTION/u);
    await admin.query('BEGIN');
    try { await expect(admin.query(downSql)).rejects.toThrow(/DOWN_COM_DADOS/u); } finally { await admin.query('ROLLBACK'); }
    await admin.query('BEGIN');
    try {
      const before = await shape();
      expect(before.length).toBeGreaterThan(60);
      for (const table of TABLES) await admin.query(`DELETE FROM public.${table}`);
      // F7-FIX-SEG-K3 e F7-FIX-SEG-2 mexem nas mesmas tabelas: saem antes e voltam depois, como o motor faria. Tudo é desfeito no fim.
      await clearTrails();
      await undoOutsideSends(admin);
      await admin.query(downTrail);
      await admin.query(downFix);
      await admin.query(downActions);
      await admin.query(downSql);
      expect((await admin.query("SELECT to_regclass('public.connection_permissions') AS t, to_regproc('dz23_private.connection_daily_usage_guard') AS f")).rows).toEqual([{ t: null, f: null }]);
      await admin.query(upSql);
      await admin.query(upActions);
      await admin.query(upFix);
      await admin.query(upTrail);
      await redoOutsideSends(admin);
      expect(await shape()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
