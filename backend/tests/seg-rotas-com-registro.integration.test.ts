import { randomInt, randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { ACCESS_ACTIONS, ACCESS_RESOURCES, supportsOwnOnly } from '../api/src/access-control/access.types.js';
import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { F4_VIEW_OWN_SCOPE } from '../api/src/access-control/route-inventory/f4-own-scope.js';
import { F5_OWN_SCOPE } from '../api/src/access-control/route-inventory/f5-own-scope.js';
import { buildApp } from '../api/src/app.js';
import { BillingRepositoryFactory, createBillingPlanFeatures } from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { businessToday } from '../shared/src/business-date.js';
import { ensureBillingPlansAsMigrator } from './helpers/billing-plans-migrator.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createBusinessUnit, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { BLIND_PROBE, FIRST_BODY, FIRST_QUERY, NO_OWNER, OPEN_LIST, PATCH_FIELDS, RECORDS, recordPrefix } from './helpers/rotas-com-registro.js';
import { PERSON_DOORS } from './helpers/rotas-com-pessoa.js';
import { SchemaSeeder, sample } from './helpers/semeador-do-esquema.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { RecordSource } from './helpers/rotas-com-registro.js';
import type { SeedRow, SeedScope } from './helpers/semeador-do-esquema.js';

/*
 * Um teste para TODA rota com identificador, no Postgres real e com o app de produção. A lista sai do registro do servidor
 * (`routePolicyInventory`). Para cada rota, o registro que não é da pessoa responde o mesmo que um identificador inexistente (situação e
 * código) e continua igual no banco, em três passadas: outra empresa; "só os seus" com o registro de um colega; e, onde o sistema
 * separa por unidade, outra unidade. No fim, quem é dono faz o mesmo pedido: a resposta tem de ser outra, ou a sonda não via nada.
 *
 * DEC-83 (regra da dona): vendas, oportunidades, pessoas, financeiro, notas e documentos não separam por unidade. Aqui isso aparece
 * sozinho: a passada de unidade só percorre tabela que guarda unidade.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

type Who = 'donoA' | 'donoB' | 'colega' | 'soOsSeus' | 'unidadeUm' | 'carteira';
type Answer = { status: number; code: string; text: string; issues: Issue[] };
type Issue = { code: string; path: Array<string | number>; expected?: string; format?: string; pattern?: string; values?: unknown[]; keys?: string[]; minimum?: number; origin?: string; errors?: Issue[][]; options?: unknown[] };
interface Probe { route: string; method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; source: RecordSource; child?: { name: string; table: string; parent: string } }

describeWithDatabase('rotas com identificador: o que não é da pessoa responde como inexistente', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const seeder = new SchemaSeeder(admin);
  const people = {} as Record<Who, string>;
  const tokens = {} as Record<Who, string>;
  const members = {} as Record<Who, string>;
  const profiles = { A: '', B: '' };
  const shared = new Map<string, Promise<SeedRow>>();
  const bodies = new Map<string, unknown>();
  let database: DatabaseService;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let probes: Probe[] = [];
  let A: { tenantId: string; companyId: string };
  let B: { tenantId: string; companyId: string };
  let unitOne = '';
  let unitTwo = '';

  const scopeOf = (who: Who, businessUnitId?: string): SeedScope => ({ ...(who === 'donoB' ? B : A), userId: people[who], membershipId: members[who], ...(businessUnitId ? { businessUnitId } : {}) });

  /** A conexão da semente enxerga a empresa e a unidade do registro (a RLS vale para ela também). */
  async function enter(scope: SeedScope, local = false): Promise<void> {
    await adminCompanyScope(admin, scope, local);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, $2)", [scope.businessUnitId ?? '', local]);
  }

  async function seed(name: string, scope: SeedScope, given: SeedRow = {}): Promise<SeedRow> {
    await admin.query('BEGIN');
    try {
      await enter(scope, true);
      const row = await seeder.row(name, scope, given);
      await admin.query('COMMIT');
      return row;
    } catch (error) {
      await admin.query('ROLLBACK');
      seeder.forget();
      throw error;
    }
  }
  /** O registro (e o filho, se o caminho tiver e o estado inicial do pai deixar) de quem é dono. `fresh`: um novo por rota, para a passada que muda de verdade. */
  async function records(probe: Probe, scope: SeedScope, fresh = false): Promise<{ id: string; child: string; row: SeedRow; childRow: SeedRow | undefined }> {
    const once = (key: string, make: () => Promise<SeedRow>) => {
      if (fresh) return make();
      const cached = shared.get(key) ?? make();
      shared.set(key, cached);
      return cached;
    };
    const who = `${scope.companyId}|${scope.userId}|${scope.businessUnitId ?? ''}`;
    const values = probe.source.values?.(scope);
    const row = probe.source.table === 'company_memberships' ? { id: scope.membershipId, user_id: scope.userId }
      : probe.source.table === 'companies' ? { id: scope.companyId }
        : probe.source.table === 'business_units' ? { id: scope.businessUnitId ?? unitTwo }
          : await once(`${probe.source.table}|${JSON.stringify(values ?? {})}|${who}`, () => seed(probe.source.table, scope, values));
    const childRow = probe.child ? await once(`${probe.child.table}|${String(row.id)}`, () => seed(probe.child!.table, scope, { [probe.child!.parent]: row.id })).catch(() => undefined) : undefined;
    return { id: String(row[probe.source.column ?? 'id']), child: String(childRow?.id ?? randomUUID()), row, childRow };
  }
  const urlOf = (probe: Probe, id: string, child: string): string => {
    let at = 0;
    return (probe.path + (FIRST_QUERY[probe.route] ?? '')).replace(/:([A-Za-z]+)/gu, (_match, name: string) => {
      at += 1;
      if (at === 1) return id;
      if (name === probe.child?.name) return child;
      return name === 'toolName' ? 'tasks.create' : name === 'kind' ? 'xml' : /^(?:line|number)$/u.test(name) ? '1' : randomUUID();
    });
  };

  async function ask(who: Who, probe: Probe, url: string, body: unknown): Promise<Answer> {
    const id = url.split('/')[probe.path.split('/').findIndex((part) => part.startsWith(':'))] ?? '';
    const response = await app.inject({
      method: probe.method, url,
      headers: { authorization: `Bearer ${tokens[who]}`, 'idempotency-key': `seg-${randomUUID()}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { payload: JSON.stringify(body).replaceAll('{id}', id).replaceAll('{perfil}', profiles[who === 'donoB' ? 'B' : 'A']) }),
    });
    let error: { code?: string; details?: { issues?: Issue[] } } | undefined;
    try { error = (JSON.parse(response.body) as { error?: typeof error }).error ?? undefined; } catch { /* arquivo */ }
    return { status: response.statusCode, code: error?.code ?? '', text: response.body, issues: (error?.details?.issues ?? []).map(withPath) };
  }
  /** A resposta inteira, sem o que muda a cada pedido (identificadores, horas, número do pedido). */
  const plain = (answer: Answer) => answer.text.replace(/"(?:requestId|correlationId)":"[^"]*"/gu, '""').replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/giu, '#').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/gu, '#');
  const short = (answer: Answer) => `${answer.status} ${answer.code}`.trim();

  /** Monta um corpo que a validação aceite, seguindo o que ela mesma reclama. */
  async function shape(who: Who, probe: Probe, url: string): Promise<Answer> {
    const fields = [...PATCH_FIELDS];
    let body = structuredClone(bodies.get(probe.route) ?? FIRST_BODY[probe.route] ?? (probe.method === 'GET' || probe.method === 'DELETE' ? undefined : {}));
    let answer = await ask(who, probe, url, body);
    for (let turn = 0; turn < 20 && answer.status === 400 && body !== undefined; turn += 1) {
      const before = JSON.stringify(body);
      for (const issue of answer.issues) body = fix(body, issue);
      const empty = /_PATCH_EMPTY$/u.test(answer.code) || answer.issues.some((issue) => issue.code === 'custom' && issue.path.length === 0);
      const field = empty && probe.method === 'PATCH' ? fields.shift() : undefined;
      if (field) body = { ...(body as object), [field[0]]: field[1] };
      if (JSON.stringify(body) === before) break;
      answer = await ask(who, probe, url, body);
    }
    bodies.set(probe.route, body);
    return answer;
  }

  beforeAll(async () => {
    for (const [name, value] of Object.entries(validEnv())) vi.stubEnv(name, value);
    vi.stubGlobal('fetch', () => Promise.reject(new Error('este teste não sai para a rede')));
    await admin.connect();
    await seeder.load();
    // Arquivos: um endereço local fechado, sem saída de rede.
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'development', MINIO_ENDPOINT: 'http://127.0.0.1:1', MINIO_INTERNAL_ENDPOINT: 'http://127.0.0.1:1', STORAGE_INTERNAL_URL: 'http://127.0.0.1:1', DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000', RATE_LIMIT_MAX: '1000000', RATE_LIMIT_SESSION_MAX: '1000000' }));
    database = new DatabaseService(config);
    A = (await createTenantWithCompanies(admin, 'segrota', 1)).scopes[0]!;
    B = (await createTenantWithCompanies(admin, 'segrota', 1)).scopes[0]!;

    await ensureBillingPlansAsMigrator(migrationUrl!, ['enterprise']);
    const migratorConfig = ConfigService.fromEnv(validEnv({ DATABASE_URL: migrationUrl, DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' }));
    const migratorDatabase = new DatabaseService(migratorConfig);
    const plans = (await new BillingRepositoryFactory(migratorConfig, migratorDatabase).create()).repository;
    for (const feature of createBillingPlanFeatures((await plans.getPlanByCode('enterprise'))!)) await plans.upsertPlanFeature(feature);
    await migratorDatabase.shutdown();
    const billing = (await new BillingRepositoryFactory(config, database).create()).repository;
    const plan = (await billing.getPlanByCode('enterprise'))!;
    const now = new Date().toISOString();
    for (const scope of [A, B]) {
      const customer = await billing.saveCustomer({ id: randomUUID(), ...scope, email: 'assinante@exemplo.test', name: 'Assinante', status: 'active', metadata: {}, createdAt: now, updatedAt: now });
      await billing.saveSubscription({ id: randomUUID(), ...scope, billingCustomerId: customer.id, planId: plan.id, status: 'active', interval: 'yearly', currentPeriodStart: now,
        currentPeriodEnd: new Date(Date.now() + 300 * 86_400_000).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now });
      await admin.query('BEGIN');
      await adminCompanyScope(admin, scope, true);
      await admin.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [scope.tenantId, scope.companyId]);
      await admin.query('COMMIT');
    }
    unitOne = await createBusinessUnit(admin, A, `SEGU1${randomUUID().slice(0, 4).toUpperCase()}`);
    unitTwo = await createBusinessUnit(admin, A, `SEGU2${randomUUID().slice(0, 4).toUpperCase()}`);

    for (const who of ['donoA', 'donoB', 'colega', 'soOsSeus', 'unidadeUm', 'carteira'] as const) {
      const scope = who === 'donoB' ? B : A;
      const owner = who.startsWith('dono');
      people[who] = randomUUID();
      members[who] = randomUUID();
      await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [people[who], `seg-${people[who]}@exemplo.test`, `Pessoa ${who}`]);
      await adminCompanyScope(admin, scope);
      const profile = owner
        ? (await admin.query<{ id: string }>("SELECT id::text FROM public.access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = 'dono'", [scope.tenantId, scope.companyId])).rows[0]!.id
        : (await admin.query<{ id: string }>('INSERT INTO public.access_profiles (tenant_id, company_id, name, is_system) VALUES ($1, $2, $3, false) RETURNING id::text', [scope.tenantId, scope.companyId, `Perfil ${who}`])).rows[0]!.id;
      if (owner) profiles[who === 'donoB' ? 'B' : 'A'] = profile;
      for (const resource of owner ? [] : ACCESS_RESOURCES) {
        // 'carteira': "só os seus" apenas em clientes e fornecedores.
        const ownOnly = who === 'soOsSeus' || (who === 'carteira' && ['customers', 'suppliers'].includes(resource));
        if (ownOnly && !supportsOwnOnly(resource)) continue;
        await admin.query('INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, $4, $5, $6)', [profile, scope.tenantId, scope.companyId, resource, [...ACCESS_ACTIONS], ownOnly]);
      }
      await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), scope.tenantId, people[who]]);
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [members[who], scope.tenantId, scope.companyId, people[who], owner ? 'company_owner' : 'operator', profile]);
      const at = Math.floor(Date.now() / 1_000);
      tokens[who] = await new SignJWT({ tenantId: scope.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ ...scope }] } satisfies Partial<JwtClaimsPayload>)
        .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(people[who]).setIssuedAt(at).setExpirationTime(at + 7_200)
        .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
    }
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.business_unit_memberships (id, tenant_id, company_id, business_unit_id, user_id, role, status, created_by, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'MEMBER', 'ACTIVE', $5, now(), now())`, [randomUUID(), A.tenantId, A.companyId, unitOne, people.unidadeUm]);

    for (const who of ['donoA', 'donoB'] as const) {
      await seed('fin_dre_layouts', scopeOf(who), { is_default: true });
      await seed('company_establishments', scopeOf(who), { is_head_office: true });
    }

    app = await buildApp(config, database);
    await app.ready();
    probes = app.routePolicyInventory
      .filter((route) => route.path.startsWith('/api/') && route.path.includes(':') && !['HEAD', 'OPTIONS'].includes(route.method) && recordPrefix(route.path) in RECORDS)
      .filter((route) => ['profile', 'member', 'role'].includes(ROUTE_ACCESS_INVENTORY[`${route.method} ${route.path}`]?.kind ?? 'profile'))
      .filter((route) => !/recurso movido/u.test(JSON.stringify(ROUTE_ACCESS_INVENTORY[`${route.method} ${route.path}`])))
      .map((route) => {
        const source = RECORDS[recordPrefix(route.path)]!;
        const second = /:[A-Za-z]+.*?:([A-Za-z]+)/u.exec(route.path)?.[1];
        const child = second ? source.children?.[second] : undefined;
        return { route: `${route.method} ${route.path}`, method: route.method as Probe['method'], path: route.path, source, ...(child ? { child: { name: second!, ...child } } : {}) };
      });
    // O corpo de cada rota, montado com identificador inexistente: nada muda no banco.
    for (const probe of probes) await shape('donoA', probe, urlOf(probe, randomUUID(), randomUUID()));
  }, 600_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await app?.close().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /** Pede com o registro de outro e com um inexistente; devolve o que for diferente e o que mudou no banco. */
  async function compare(who: Who, ownerScope: SeedScope, chosen: readonly Probe[], hidden: (probe: Probe) => boolean = () => true): Promise<string[]> {
    const problems: string[] = [];
    for (const probe of chosen) {
      let record: Awaited<ReturnType<typeof records>>;
      try { record = await records(probe, ownerScope); } catch (error) { problems.push(`${probe.route}: ${(error as Error).message}`); continue; }
      const body = bodies.get(probe.route);
      const real = await ask(who, probe, urlOf(probe, record.id, record.child), body);
      const missing = await ask(who, probe, urlOf(probe, randomUUID(), randomUUID()), body);
      if (hidden(probe) && short(real) !== short(missing)) problems.push(`${probe.route}: ${short(real)} x inexistente ${short(missing)}`);
      else if (hidden(probe) && plain(real) !== plain(missing)) problems.push(`${probe.route}: mesmo código, texto diferente: ${plain(real).slice(0, 200)} x ${plain(missing).slice(0, 200)}`);
      for (const [name, row] of [[probe.source.table, record.row], [probe.child?.table, record.childRow]] as const) {
        if (!name || !row?.tenant_id) continue;
        await enter(ownerScope);
        const now = (await admin.query<SeedRow>(`SELECT * FROM public."${name}" WHERE id = $1`, [row.id])).rows[0];
        if (JSON.stringify(now) !== JSON.stringify(row)) { problems.push(`${probe.route}: mudou ${name}`); shared.clear(); }
      }
    }
    return problems;
  }

  const isOwned = (probe: Probe) => !(recordPrefix(probe.path) in NO_OWNER) && !(probe.route in NO_OWNER)
    && !['empresa', 'catalogo', 'cadastro'].includes(F4_VIEW_OWN_SCOPE[probe.route] ?? F5_OWN_SCOPE[probe.route] ?? 'dono');
  const separatesByUnit = (probe: Probe) => seeder.hasColumn(probe.source.table, 'business_unit_id') || UNIT_WORKSPACE.test(probe.path);

  it('todas as rotas com identificador foram montadas', () => { expect(probes.length).toBeGreaterThan(400); });

  it('registro de outra empresa', async () => {
    expect(await compare('donoB', scopeOf('donoA'), probes)).toEqual([]);
  }, 900_000);

  it('"só os seus": registro de um colega', async () => {
    expect(probes.filter(isOwned).length).toBeGreaterThan(200);
    // Cadastro sem dono pode ser lido, mas a passada inteira confere que nada muda.
    expect(await compare('soOsSeus', scopeOf('colega'), probes, isOwned)).toEqual([]);
  }, 900_000);

  it('unidade: registro da outra unidade, onde o sistema separa', async () => {
    const byUnit = probes.filter(separatesByUnit);
    expect(byUnit.length).toBeGreaterThan(60);
    expect(await compare('unidadeUm', scopeOf('colega', unitTwo), byUnit)).toEqual([]);
  }, 900_000);

  it('pessoa escolhida no pedido: a de um colega responde como a inexistente; a própria e a visão da empresa inteira seguem', async () => {
    // Serve para todas as portas: cliente e fornecedor, com documento (frota e manifesto exigem).
    const document = () => String(10_000_000_000_000 + randomInt(80_000_000_000_000));
    const person = async (who: Who) => String((await seed('parties', scopeOf(who), { active: true, roles: ['customer', 'supplier'], kind: 'pj', document_kind: 'cnpj', document_value: document() })).id);
    const [own, colleague, kept] = [await person('carteira'), await person('colega'), await person('colega')];
    // Os documentos da semente têm número sorteado: a numeração da empresa continua depois deles.
    const company = scopeOf('carteira');
    await enter(company);
    await admin.query(`INSERT INTO public.document_sequences (tenant_id, company_id, kind, next_value)
      SELECT $1, $2, kind, 50000000 FROM unnest(ARRAY['orcamento', 'pedido', 'venda', 'contrato']) AS kind
      ON CONFLICT (tenant_id, company_id, kind) DO UPDATE SET next_value = excluded.next_value`, [company.tenantId, company.companyId]);
    const same = (answer: Parameters<typeof plain>[0]) => plain(answer).replace(/"number":"5\d{7}"/gu, '"number":"#"');
    const problems: string[] = [];
    for (const door of PERSON_DOORS) {
      const [method, path] = door.route.split(' ') as [Probe['method'], string];
      const refs: Record<string, string> = { member: people.carteira };
      for (const [name, [table, values]] of Object.entries(door.refs ?? {})) refs[name] = String((await seed(table, scopeOf('carteira'), typeof values === 'function' ? values(refs) : values)).id);
      const probe: Probe = { route: door.route, method, path, source: { table: door.record?.table ?? 'parties' } };
      const send = async (who: Who, chosen: string, current = own) => {
        const record = door.record ? String((await seed(door.record.table, scopeOf(who), { ...door.record.values, ...(door.record.person ? { [door.record.person]: current } : {}) })).id) : '';
        return ask(who, probe, path.replace(':id', record) + (door.query?.(chosen, refs) ?? ''), door.body?.(chosen, refs));
      };
      const other = await send('carteira', colleague);
      const missing = await send('carteira', randomUUID());
      if (short(other) !== short(missing) || same(other) !== same(missing)) problems.push(`${door.route}: colega ${same(other).slice(0, 300)} x inexistente ${same(missing).slice(0, 300)}`);
      if (other.status === 400 || other.status === 403) problems.push(`${door.route}: o pedido não chegou à pessoa: ${other.text.slice(0, 300)}`);
      for (const [who, chosen, label] of [['carteira', own, 'a própria'], ['colega', own, 'quem vê todos'], ['unidadeUm', colleague, 'quem é de uma unidade'], ['donoA', colleague, 'o dono']] as const) {
        if (same(await send(who, chosen)) === same(missing)) problems.push(`${door.route}: ${label} responde como inexistente: ${missing.text.slice(0, 200)}`);
      }
      // Documento que já tem a pessoa do colega: quem o fez continua mudando sem trocar a pessoa.
      if (door.record?.person && same(await send('carteira', kept, kept)) === same(missing)) problems.push(`${door.route}: a pessoa já gravada foi recusada`);
    }
    expect(problems).toEqual([]);
  }, 300_000);

  it('o passo que continua um registro da pessoa leva o cliente que já está nele, e só esse passo', async () => {
    const [carteira, colega] = [scopeOf('carteira'), scopeOf('colega')];
    const customer = { active: true, roles: ['customer'] };
    const item = String((await seed('catalog_items', carteira)).id);
    const stage = String((await seed('crm_stages', carteira, { kind: 'aberta' })).id);
    const terminal = String((await seed('pos_terminals', carteira, { active: true })).id);
    const shift = String((await seed('pos_cash_registers', carteira, { terminal_id: terminal, business_unit_id: null, status: 'aberto', created_by: carteira.userId })).id);
    const order = (scope: SeedScope, party: string) => seed('service_orders', scope, { customer_party_id: party, status: 'aberta', vendor_member_id: scope.userId, technician_member_id: null });
    const key = () => `chave-sintetica-${randomUUID()}`;
    type Step = { route: string; record: (scope: SeedScope, party: string) => Promise<SeedRow>; body?: (party: string, record: string) => unknown; query?: (party: string) => string };
    const steps: readonly Step[] = [
      { route: 'POST /api/crm/opportunities', record: (scope, party) => seed('appointments', scope, { customer_party_id: party, professional_member_id: scope.userId, crm_opportunity_id: null }),
        body: (partyId) => ({ title: 'Oportunidade sintética', stageId: stage, partyId }) },
      { route: 'POST /api/appointments', record: order, body: (customerPartyId, serviceOrderId) => ({ idempotencyKey: key(), professionalMemberId: people.carteira, customerPartyId, serviceOrderId,
        startsAt: `2027-0${randomInt(3, 9)}-${randomInt(10, 28)}T${randomInt(10, 23)}:00:00.000Z`, durationMin: 30, type: 'servico', title: 'Visita sintética', allowOutsideHours: true }) },
      { route: 'GET /api/pricing/unit-price', record: (scope, party) => seed('sales_documents', scope, { kind: 'orcamento', status: 'rascunho', origin: 'manual', party_id: party, owner_id: scope.userId }),
        query: (party) => `?itemId=${item}&partyId=${party}` },
      { route: 'POST /api/pos/v2/sales', record: (scope, party) => seed('sales_documents', scope, { kind: 'orcamento', status: 'enviado', origin: 'pdv', party_id: party, owner_id: scope.userId }),
        body: (clientId) => ({ deviceId: randomUUID(), clientSaleId: randomUUID(), terminalId: terminal, shiftId: shift, items: [{ productId: randomUUID(), qtyMilli: 1_000, unitPriceCents: 100, discountCents: 0 }],
          discountCents: 0, payments: [{ method: 'dinheiro', amountCents: 100 }], changeCents: 0, clientId }) },
    ];
    const problems: string[] = [];
    for (const step of steps) {
      const [method, path] = step.route.split(' ') as [Probe['method'], string];
      const send = async (party: string, record: string) => ask('carteira', { route: step.route, method, path, source: { table: 'parties' } }, path + (step.query?.(party) ?? ''), step.body?.(party, record));
      const party = String((await seed('parties', colega, customer)).id);
      const other = String((await seed('parties', colega, customer)).id);
      const theirs = String((await step.record(colega, party)).id);
      const before = await send(party, theirs);
      const mine = String((await step.record(carteira, party)).id);
      const missing = await send(randomUUID(), mine);
      const after = await send(party, mine);
      const changed = await send(other, mine);
      if (!/NOT_FOUND|POS_SALE_INVALID/u.test(missing.code)) problems.push(`${step.route}: o pedido não chegou à pessoa: ${missing.text.slice(0, 300)}`);
      if (short(after) === short(missing)) problems.push(`${step.route}: o cliente do registro foi recusado: ${after.text.slice(0, 300)}`);
      if (short(changed) !== short(missing) || plain(changed) !== plain(missing)) problems.push(`${step.route}: trocar o cliente: ${changed.text.slice(0, 300)}`);
      if (step.route !== 'POST /api/appointments' && plain(before) !== plain(missing)) problems.push(`${step.route}: registro de um colega: ${before.text.slice(0, 300)}`);
      if (before.status < 400) problems.push(`${step.route}: registro de um colega aceito`);
    }
    expect(problems).toEqual([]);
  }, 120_000);

  it('a sugestão de categoria responde à pessoa de um colega como à que não existe', async () => {
    const category = String((await seed('fin_categories', scopeOf('carteira'), { kind: 'receita', dre_group: 'receita_bruta', active: true })).id);
    const withHistory = async (who: Who) => {
      const party = String((await seed('parties', scopeOf(who), { active: true, roles: ['customer'] })).id);
      const document = await seed('fin_documents', scopeOf(who), { direction: 'receber', party_id: party, status: 'ativo', competence_date: businessToday() });
      await seed('fin_allocations', scopeOf(who), { document_id: document.id, category_id: category, amount_cents: document.total_cents });
      return party;
    };
    const [own, colleague] = [await withHistory('carteira'), await withHistory('colega')];
    const path = '/api/finance/suggestions/category';
    const suggest = (who: Who, party: string) => ask(who, { route: `GET ${path}`, method: 'GET', path, source: { table: 'parties' } }, `${path}?direction=receber&partyId=${party}`, undefined);
    const missing = await suggest('carteira', randomUUID());
    expect(missing.status).toBe(200);
    expect(plain(await suggest('carteira', colleague))).toBe(plain(missing));
    for (const [who, party] of [['carteira', own], ['colega', own], ['unidadeUm', colleague], ['donoA', colleague]] as const) expect((await suggest(who, party)).text, who).toContain('"source":"historico"');
  }, 60_000);

  it('listas, buscas, contagens e exportações sem identificador não trazem registro que não é da pessoa', async () => {
    const lists = app.routePolicyInventory.filter((route) => route.method === 'GET' && route.path.startsWith('/api/') && !route.path.includes(':') && ROUTE_ACCESS_INVENTORY[`GET ${route.path}`]?.kind === 'profile').map((route) => route.path);
    const own = (probe: Probe) => isOwned(probe);
    const views: ReadonlyArray<[Who, SeedScope, (probe: Probe) => boolean]> = [
      ['donoB', scopeOf('donoA'), () => true], ['soOsSeus', scopeOf('colega'), own], ['unidadeUm', scopeOf('colega', unitTwo), separatesByUnit],
    ];
    // Registros novos: os das passadas de cima já foram citados por quem os procurou (a trilha guarda o que a própria pessoa pediu).
    shared.clear();
    const problems: string[] = [];
    let answered = 0;
    for (const [who, owner, applies] of views) {
      const ids = new Map<string, string>();
      for (const probe of probes.filter(applies)) {
        if (/^(?:companies|company_memberships|business_units|company_establishments)$/u.test(probe.source.table) && who !== 'donoB') continue;
        const record = await records(probe, owner).catch(() => undefined);
        if (record) ids.set(record.id, probe.source.table);
      }
      expect(ids.size).toBeGreaterThan(10);
      for (const path of lists) {
        if (`${who} GET ${path}` in OPEN_LIST) continue;
        const probe = { route: `GET ${path}`, method: 'GET', path, source: { table: '' } } satisfies Probe;
        const answer = await ask(who, probe, path, undefined);
        if (answer.status === 200) answered += 1;
        for (const [id, name] of ids) if (answer.text.includes(id)) problems.push(`${who} GET ${path}: trouxe ${name}`);
      }
    }
    expect(answered, 'quase todas responderam').toBeGreaterThan(lists.length);
    expect(problems).toEqual([]);
  }, 900_000);

  it('a sonda enxerga: o mesmo pedido, feito pelo dono da empresa, responde outra coisa', async () => {
    const order = { GET: 0, POST: 1, PUT: 2, PATCH: 3, DELETE: 4 } as const;
    const blind: string[] = [];
    for (const probe of [...probes].sort((left, right) => order[left.method] - order[right.method])) {
      if (probe.source.table === 'companies' && probe.method === 'DELETE') continue;
      const record = await records(probe, scopeOf('donoA'), probe.method !== 'GET').catch(() => undefined);
      if (!record) { blind.push(probe.route); continue; }
      const real = await ask('donoA', probe, urlOf(probe, record.id, record.child), bodies.get(probe.route));
      const missing = await ask('donoA', probe, urlOf(probe, randomUUID(), randomUUID()), bodies.get(probe.route));
      if (short(real) === short(missing) && plain(real) === plain(missing)) blind.push(`${probe.route}: ${short(real)}  ${JSON.stringify(bodies.get(probe.route) ?? null).slice(0, 300)}`);
    }
    expect(blind.filter((line) => !(line.split(': ')[0]! in BLIND_PROBE)), 'a sonda não distingue: ajuste a semente ou o corpo').toEqual([]);
    expect(Object.keys(BLIND_PROBE).filter((route) => !blind.some((line) => line.split(': ')[0] === route)), 'exceção que não é mais precisa').toEqual([]);
  }, 900_000);
});

/** Registros genéricos que guardam a unidade dentro do dado. */
const UNIT_WORKSPACE = /^\/api\/(?:tasks|calendar|projects|purchases|inventory)\/:id/u;

/** Aplica UMA reclamação da validação ao corpo. */
function fix(body: unknown, issue: Issue): unknown {
  if (issue.code === 'invalid_union' && issue.errors?.[0]) return issue.errors[0].reduce((acc, item) => fix(acc, { ...item, path: [...issue.path, ...item.path] }), body);
  const at = (target: unknown, path: Array<string | number>, change: (value: unknown) => unknown): unknown => {
    if (path.length === 0) return change(target);
    const [head, ...rest] = path as [string | number, ...Array<string | number>];
    const copy: Record<string | number, unknown> = Array.isArray(target) ? [...(target as unknown[])] as never : { ...(target as Record<string, unknown> | undefined) };
    const next = at(copy[head], rest, change);
    if (next === undefined) delete copy[head]; else copy[head] = next;
    return copy;
  };
  const name = String(issue.path.at(-1) ?? '');
  return at(body, issue.path, (value) => {
    if (issue.code === 'unrecognized_keys') return Object.fromEntries(Object.entries(value as object).filter(([key]) => !(issue.keys ?? []).includes(key)));
    if (issue.code === 'invalid_value') return issue.values?.[0];
    if (issue.code === 'invalid_format') return issue.format === 'uuid' ? randomUUID() : issue.format === 'date' ? '2027-02-15' : issue.format === 'datetime' ? '2027-02-15T12:00:00.000Z' : issue.format === 'email' ? 'pessoa@exemplo.test' : text(name, issue.pattern);
    if (issue.code === 'too_small') {
      if (issue.minimum === undefined) return guess(name);
      if (issue.origin === 'string') return text(name).padEnd(Number(issue.minimum), 'x');
      if (issue.origin === 'array') return [undefined];
      return Number(issue.minimum) + 1;
    }
    if (issue.code === 'too_big') return typeof value === 'string' ? value.slice(0, 10) : value;
    if (issue.code !== 'invalid_type') return value;
    if (!issue.expected) return guess(name);
    return { string: text(name), number: 1, int: 1, boolean: true, array: [], object: {}, record: {}, date: '2027-02-15' }[issue.expected ?? ''] ?? value;
  });
}

/** Recusa com o caminho em texto ("linhas.0.quantidade") vira a mesma lista das outras. */
function withPath(issue: Issue): Issue {
  const path = issue.path as unknown;
  return { ...issue, path: Array.isArray(path) ? path as Issue['path'] : typeof path === 'string' && path ? path.split('.').map((part) => (/^\d+$/u.test(part) ? Number(part) : part)) : [] };
}

/** Um texto que serve ao campo: pelo nome e, se houver, pela forma pedida. */
function text(name: string, pattern?: string): string {
  const shape = pattern?.replace(/^\/|\/[a-z]*$/gu, '');
  const known = ['2027-02-15', '3550308', 'SP', '1', 'UN', '#00aa88', '12:00', `chave-sintetica-${randomUUID()}`, 'a'.repeat(64), '2027-02'];
  if (shape) return known.find((value) => new RegExp(shape, 'u').test(value)) ?? sample(shape);
  if (/Id$/u.test(name)) return randomUUID();
  if (/Key$/u.test(name)) return `chave-sintetica-${randomUUID()}`;
  if (/hash|sha256/iu.test(name)) return 'a'.repeat(64);
  if (/^(?:started|ended)At$/u.test(name)) return name === 'startedAt' ? '2026-12-01T12:00:00.000Z' : '2026-12-01T13:00:00.000Z';
  if (/At$/u.test(name)) return name === 'endsAt' ? '2027-02-15T13:00:00.000Z' : '2027-02-15T12:00:00.000Z';
  if (/^(?:from|to|on)$|[dD]ate$|On$|From$/u.test(name)) return '2027-02-15';
  return 'Texto sintético do teste';
}

/** A recusa não diz o tipo: o nome do campo diz. */
function guess(name: string): unknown {
  if (/Min$/u.test(name)) return 60;
  if (/Version$|Minute$|Milli$|Cents$|Count$|^version$/u.test(name)) return 1;
  if (/^(?:intervals|answers|items|lines)$/u.test(name)) return [];
  if (name === 'mimeType') return 'image/png';
  if (name === 'contentBase64') return 'iVBORw0KGgo=';
  return text(name);
}
