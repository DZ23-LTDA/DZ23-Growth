import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILE_KEYS } from '../api/src/access-control/access.types.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresFleetBackend } from '../api/src/fiscal/fleet/index.js';
import { PostgresFiscalDocumentRepository } from '../api/src/fiscal/issuance/fiscal-document.repository.js';
import { FISCAL_ENGINE_VERSION, FISCAL_ROUNDING_RULE, PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { confirmedToken, needsIdentityConfirmation } from './helpers/identity-confirmation.js';
import { cobrancaComPlanoPara } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';
import { F4_PROFILE_LABELS, f4ExpectedFor, f4InventoryRoutes, isAccessDenied } from './helpers/f4-access-matrix.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FiscalDocumentRow } from '../api/src/fiscal/issuance/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F4-H6 (REQ-F4-040, REQ-F4-041) no Postgres real (banco descartável dz23_f4_h5h6; a API inteira conecta como dz23_app, com
 * RLS). Perfis LIDOS DO BANCO (os 8 prontos provisionados por dz23_private.provision_company_access_presets), notas gravadas pelo
 * repositório da nota (dono da operação de origem = quem vendeu). Dados SINTETICOS.
 *   1. portão no Postgres: os 8 perfis × um recorte das rotas da F4 (leitura, emissão, configuração, aprovação, recebidas) —
 *      nega (403 ACCESS_*) exatamente o que o inventário nega;
 *   2. "só os seus": o vendedor lista só a nota da venda dele — itens, total e contadores (quantidade e valor) — e recebe 404 na
 *      nota do colega (e no cálculo, nos arquivos e nos envios dela); o vínculo com a liquidação e a frota (dado da empresa
 *      inteira) recusam com 403 ACCESS_OWN_ONLY;
 *   3. empresa A × B (mesmo inquilino): o dono da B não vê nota nem estabelecimento da A (404; lista e contadores sem nada da A);
 *      o estabelecimento X (A) e o Y (B) só aparecem na empresa de cada um.
 * Com H6_MATRIZ_POSTGRES_MD=<arquivo>, grava os casos (perfil × caso × esperado × obtido).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();

type UserKey = PresetProfileKey | 'colega' | 'donoB';
const USER_KEYS: readonly UserKey[] = [...PRESET_PROFILE_KEYS, 'colega', 'donoB'];
const users = Object.fromEntries(USER_KEYS.map((key) => [key, randomUUID()])) as Record<UserKey, string>;
const COMPANY_ROLE: Record<UserKey, string> = {
  dono: 'company_owner', administrador: 'company_admin', financeiro: 'financial', vendedor: 'sales', comprador: 'operator', atendente: 'operator',
  contador: 'accountant', somente_leitura: 'viewer', colega: 'sales', donoB: 'company_owner',
  // F5-A1: presets novos (papel da empresa sem poder de gestão; o perfil é que decide).
  operador_caixa: 'operator', tecnico: 'operator', estoquista: 'operator',
};
const label = (key: UserKey): string => (key === 'colega' ? 'Vendedor (colega)' : key === 'donoB' ? 'Dono da empresa B' : F4_PROFILE_LABELS[key]);

/** Chave de acesso SINTETICA da NF-e (44 posições, DV módulo 11), como em f4-pend-srv.integration.test.ts. */
function accessKey(cnpj: string, number: number): string {
  const base = `352612${cnpj}55001${String(number).padStart(9, '0')}1${String(number).padStart(8, '0')}`;
  let sum = 0;
  let weight = 2;
  for (let index = base.length - 1; index >= 0; index -= 1) {
    sum += Number(base[index]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const remainder = sum % 11;
  return `${base}${remainder < 2 ? 0 : 11 - remainder}`;
}

type Caso = { perfil: string; caso: string; rota: string; esperado: string; obtido: string; ok: boolean };
const casos: Caso[] = [];
type Reply = { status: number; code: string; data: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

describeWithDatabase('F4-H6: matriz de acesso do fiscal no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const appClient = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  const ids: Record<string, string> = {};
  const documents = new PostgresFiscalDocumentRepository();
  const calculations = new PostgresTaxCalculationRepository();

  async function asApp(text: string, values: unknown[], company: string): Promise<void> {
    await appClient.query('BEGIN');
    try {
      await appClient.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, company]);
      await appClient.query(text, values);
      await appClient.query('COMMIT');
    } catch (error) {
      await appClient.query('ROLLBACK');
      throw error;
    }
  }

  async function token(key: UserKey): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    const company = key === 'donoB' ? companyB : companyA;
    return new SignJWT({ tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId, companyId: company }] } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject(users[key]).setIssuedAt(now).setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  }

  async function call(key: UserKey, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown): Promise<Reply> {
    const plain = await token(key);
    const authorization = `Bearer ${needsIdentityConfirmation(method, url) ? await confirmedToken(context.app, plain) : plain}`;
    const response = await context.app.inject({
      method, url, headers: { authorization, 'idempotency-key': `h6-${randomUUID()}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    const body = ((): { data?: unknown; error?: { code?: string } | null } => {
      try { return response.json(); } catch { return {}; }
    })();
    return { status: response.statusCode, code: body.error?.code ?? '', data: body.data };
  }

  const nameOf = (id: string): string => Object.entries(ids).find(([, value]) => value === id)?.[0] ?? ':id';
  const show = (url: string) => url.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, (id) => `:${nameOf(id)}`);

  async function expectCall(key: UserKey, caso: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string,
    expected: { status: number | number[]; code?: string }, payload?: unknown): Promise<Reply> {
    const reply = await call(key, method, url, payload);
    const statuses = Array.isArray(expected.status) ? expected.status : [expected.status];
    const ok = statuses.includes(reply.status) && (expected.code === undefined || expected.code === reply.code);
    casos.push({ perfil: label(key), caso, rota: `${method} ${show(url)}`, esperado: `${statuses.join('/')}${expected.code ? ` ${expected.code}` : ''}`,
      obtido: `${reply.status}${reply.code ? ` ${reply.code}` : ''}`, ok });
    expect(ok, `${key} ${caso}: ${method} ${url} → ${reply.status} ${reply.code}`).toBe(true);
    return reply;
  }

  function note(key: UserKey, caso: string, rota: string, esperado: string, obtido: string): void {
    casos.push({ perfil: label(key), caso, rota, esperado, obtido, ok: esperado === obtido });
    expect(obtido, `${key} ${caso}`).toBe(esperado);
  }

  async function establishment(company: string, cnpj: string): Promise<string> {
    const rows = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
       VALUES ($1, $2, true, 'Matriz SINTETICA H6', $3, 'America/Sao_Paulo', 'teste:h6', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')
       RETURNING id::text AS id`, [tenantId, company, cnpj]);
    return rows.rows[0]!.id;
  }

  let seq = 0;
  async function authorizedDocument(company: string, establishmentId: string, owner: string, cents: number, cnpj: string): Promise<string> {
    seq += 1;
    const scope = { tenantId, companyId: company };
    const line = { taxKind: 'icms' as const, cst: '00', baseCents: cents, ratePpm: 180_000, amountCents: Math.round(cents * 0.18), ruleId: 'regra-sintetica', ruleVersion: 1, informative: false, withheld: false };
    const calc = await database.withTenantScope(scope, (tx) => calculations.insert(tx as DatabaseTransaction, {
      tenantId, companyId: company, establishmentId, input: { marca: 'SINTETICO', id: randomUUID() }, factDate: '2026-12-05', knownAt: new Date('2026-12-05T12:00:00.000Z'),
      engineVersion: FISCAL_ENGINE_VERSION, roundingRule: FISCAL_ROUNDING_RULE, rules: [{ id: line.ruleId, version: 1 }],
      result: { items: [{ itemId: '1', taxes: [line] }], totals: { icms: { baseCents: cents, amountCents: line.amountCents } } }, totalCents: line.amountCents, createdBy: owner,
    }));
    const row = {
      id: randomUUID(), tenantId, companyId: company, establishmentId, providerId: 'open_notas_br', environment: 'simulacao', authority: 'simulador', type: 'nfe', purpose: 'normal',
      origin: { kind: 'manual', id: randomUUID() }, originOwnerId: owner, attempt: 1, reference: `H6MA${String(seq).padStart(12, '0')}${run}${randomUUID().slice(0, 8)}`,
      replacesReference: null, replacesDocumentId: null, status: 'enviando', providerStatus: 'enviando', providerHttpStatus: 0, providerResponse: {}, accessKey: null, number: null,
      series: null, verificationCode: null, protocol: null, authorizedAt: null, processedAt: null, authorityStatusCode: null, authorityEnvironment: null, factDate: '2026-12-05',
      calculationId: calc.id, previewHash: 'a'.repeat(64), totals: { documentCents: cents, withheldCents: 0, expectedNetCents: cents }, recipientPartyId: null,
      referencedDocumentId: null, standingApprovalId: null, rejection: null,
      recheck: { pendingSince: '2026-12-05T12:00:00.000Z', nextCheckAt: '2026-12-05T12:05:00.000Z', checkCount: 0, alertAt: null, lastCheckedAt: null },
      issueIdempotencyKeyHash: randomUUID().replace(/-/gu, '') + randomUUID().replace(/-/gu, ''), issueRequestHash: 'b'.repeat(64), rowVersion: 0, createdBy: owner,
      createdAt: '2026-12-05T12:00:00.000Z', updatedAt: '2026-12-05T12:00:00.000Z', providerConnectionRef: null,
    } as FiscalDocumentRow;
    expect(await database.withTenantScope(scope, (tx) => documents.insertReservation(tx as DatabaseTransaction, row))).toBe(true);
    const updated = await database.withTenantScope(scope, (tx) => documents.applyOutcome(tx as DatabaseTransaction, scope, row.id, 0, {
      status: 'autorizada', providerStatus: 'autorizado', providerHttpStatus: 200, providerResponse: { estado: 'autorizado' }, accessKey: accessKey(cnpj, seq), number: String(seq),
      series: '1', verificationCode: null, protocol: '135260000000001', authorizedAt: '2026-12-05T12:01:00.000Z', processedAt: '2026-12-05T12:01:00.000Z', authorityStatusCode: '100',
      authorityEnvironment: '2', rejection: null, pendingSince: null, nextCheckAt: null, checkCount: 0, alertAt: null, lastCheckedAt: null,
    } as Parameters<PostgresFiscalDocumentRepository['applyOutcome']>[4], new Date('2026-12-05T12:01:00.000Z')));
    expect(updated, 'nota autorizada').not.toBeNull();
    return row.id;
  }

  beforeAll(async () => {
    await admin.connect();
    await appClient.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO H6', 'active')", [tenantId, `h6-${run}`]);
    for (const [company, name] of [[companyA, 'Empresa A H6'], [companyB, 'Empresa B H6']] as const) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [company, tenantId, `h6-${company}`, name]);
      await asApp('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, company], company);
    }
    for (const user of USER_KEYS) {
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[user], `h6-${user}-${run}@exemplo.test`, `H6 ${user}`]);
    }
    const presetProfile = async (company: string, preset: string) => (await admin.query<{ id: string }>(
      'SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenantId, company, preset])).rows[0]!.id;
    const addMember = async (user: UserKey, company: string, profileId: string) => {
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active') ON CONFLICT DO NOTHING",
        [randomUUID(), tenantId, users[user]]);
      await admin.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [randomUUID(), tenantId, company, users[user], COMPANY_ROLE[user], profileId]);
    };
    for (const preset of PRESET_PROFILE_KEYS) await addMember(preset, companyA, await presetProfile(companyA, preset));
    await addMember('colega', companyA, await presetProfile(companyA, 'vendedor'));
    await addMember('donoB', companyB, await presetProfile(companyB, 'dono'));

    ids.estabX = await establishment(companyA, '12345678000195');
    ids.estabY = await establishment(companyB, '98765432000198');
    ids.notaVendedor = await authorizedDocument(companyA, ids.estabX, users.vendedor, 10_000, '12345678000195');
    ids.notaColega = await authorizedDocument(companyA, ids.estabX, users.colega, 25_000, '12345678000195');
    ids.notaB = await authorizedDocument(companyB, ids.estabY, users.donoB, 7_000, '98765432000198');

    context = await buildTestApp(
      { DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000', RATE_LIMIT_MAX: '100000' },
      {
        moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['trace', 'fiscal'])),
        billing: cobrancaComPlanoPara('business', [{ tenantId, companyId: companyA }, { tenantId, companyId: companyB }]),
        // Notas (padrão do plugin: Postgres), estabelecimentos e frota no Postgres (dz23_app com RLS).
        establishments: {}, fiscalFleet: { backend: postgresFleetBackend(database) },
      } as Parameters<typeof buildTestApp>[1],
    );
    await context.app.ready();
  });

  afterAll(async () => {
    await context?.close();
    await admin.query('BEGIN').catch(() => undefined);
    try {
      const tables = ['fiscal_fleet_drivers', 'fiscal_fleet_vehicles', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
      const existing = (await admin.query<{ name: string }>("SELECT name FROM unnest($1::text[]) AS name WHERE to_regclass('public.' || name) IS NOT NULL", [tables])).rows.map((row) => row.name);
      for (const table of existing) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of existing) await admin.query(`DELETE FROM ${table} WHERE tenant_id::text = $1`, [tenantId]);
      for (const table of existing) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    for (const table of ['audit_trail', 'company_establishments', 'access_profile_scopes', 'access_profile_grants', 'company_memberships', 'access_profiles', 'tenant_memberships', 'companies']) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id::text = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [Object.values(users)]).catch(() => undefined);
    await appClient.end();
    await admin.end();
    await database?.shutdown();
    const target = process.env.H6_MATRIZ_POSTGRES_MD;
    if (target) {
      const lines = ['# F4-H6 — Matriz de acesso do fiscal no PostgreSQL (casos)', '',
        'Gerada por `backend/tests/f4-matriz-acesso.integration.test.ts` (H6_MATRIZ_POSTGRES_MD). Perfis lidos do banco (8 prontos), RLS real,',
        'empresa A × B no mesmo inquilino, estabelecimento X (A) × Y (B), "só os seus" pelo dono da operação de origem. Dados SINTETICOS.', '',
        `Casos: ${casos.length}; ok: ${casos.filter((item) => item.ok).length}.`, '',
        '| Perfil | Caso | Rota | Esperado | Obtido | OK |', '| --- | --- | --- | --- | --- | --- |',
        ...casos.map((item) => `| ${item.perfil} | ${item.caso} | \`${item.rota}\` | ${item.esperado} | ${item.obtido} | ${item.ok ? 'sim' : '**NÃO**'} |`)];
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, `${lines.join('\n')}\n`, 'utf8');
    }
  });

  it('portão no Postgres: 8 perfis × recorte das rotas da F4 — 403 ACCESS_* exatamente onde o inventário nega', async () => {
    const inventory = f4InventoryRoutes();
    const sample: Array<[string, string, unknown?]> = [
      ['GET /api/fiscal/v2/documents', '/api/fiscal/v2/documents'],
      ['POST /api/fiscal/v2/documents', '/api/fiscal/v2/documents', {}],
      ['GET /api/establishments', '/api/establishments'],
      ['POST /api/fiscal/v2/auto-issue/:establishmentId/enable', `/api/fiscal/v2/auto-issue/${ids.estabX}/enable`, {}],
      ['DELETE /api/fiscal/v2/certificates/:establishmentId', `/api/fiscal/v2/certificates/${ids.estabX}`],
      ['GET /api/fiscal/v2/received', '/api/fiscal/v2/received'],
      ['POST /api/fiscal/v2/documents/:id/cancel', `/api/fiscal/v2/documents/${ids.notaColega}/cancel`, {}],
    ];
    for (const key of PRESET_PROFILE_KEYS) {
      for (const [route, url, payload] of sample) {
        const expected = f4ExpectedFor(key, inventory.get(route)!.decision);
        const allowed = expected.kind === 'profile' && expected.allowed;
        const [method] = route.split(' ') as ['GET' | 'POST' | 'DELETE'];
        const reply = await call(key, method, url, payload);
        // O papel da empresa (RBAC) pode negar antes do perfil (somente leitura não grava): também é 403 antes do corpo.
        const deniedByRole = reply.status === 403 && reply.code === 'AUTH_PERMISSION_DENIED';
        const ok = allowed ? !isAccessDenied(reply) && !deniedByRole && reply.status < 500 : isAccessDenied(reply) || deniedByRole;
        casos.push({ perfil: label(key), caso: 'portão', rota: route, esperado: allowed ? 'passa do portão' : '403 (perfil ou papel)', obtido: `${reply.status} ${reply.code}`.trim(), ok });
        expect(ok, `${key} ${route}: ${reply.status} ${reply.code}`).toBe(true);
      }
    }
  });

  it('"só os seus": o vendedor lista e conta só a nota da venda dele; a do colega é 404 em todo lugar', async () => {
    const mine = await expectCall('vendedor', 'lista só os seus', 'GET', '/api/fiscal/v2/documents', { status: 200 });
    note('vendedor', 'itens da lista', 'GET /api/fiscal/v2/documents', JSON.stringify([ids.notaVendedor]), JSON.stringify(mine.data.items.map((item: { id: string }) => item.id)));
    note('vendedor', 'total da lista', 'GET /api/fiscal/v2/documents', '1', String(mine.data.total));
    note('vendedor', 'contador de autorizadas', 'GET /api/fiscal/v2/documents', '1', String(mine.data.counters.autorizadas));
    note('vendedor', 'valor somado', 'GET /api/fiscal/v2/documents', '10000', String(mine.data.counters.amountsCents.total));
    const all = await expectCall('dono', 'lista a empresa', 'GET', '/api/fiscal/v2/documents', { status: 200 });
    note('dono', 'total da empresa A', 'GET /api/fiscal/v2/documents', '2', String(all.data.total));
    note('dono', 'valor somado da empresa A', 'GET /api/fiscal/v2/documents', '35000', String(all.data.counters.amountsCents.total));
    for (const suffix of ['', '/calculation', '/files', '/deliveries', '/returns', '/mdfe']) {
      await expectCall('vendedor', `nota do colega${suffix || ''}`, 'GET', `/api/fiscal/v2/documents/${ids.notaColega}${suffix}`, { status: 404 });
    }
    await expectCall('vendedor', 'a própria nota', 'GET', `/api/fiscal/v2/documents/${ids.notaVendedor}`, { status: 200 });
    await expectCall('colega', 'a nota do vendedor', 'GET', `/api/fiscal/v2/documents/${ids.notaVendedor}`, { status: 404 });
    await expectCall('vendedor', 'vínculo com a liquidação (dado da empresa)', 'GET', `/api/fiscal/v2/documents/${ids.notaVendedor}/settlement-links`,
      { status: 403, code: 'ACCESS_OWN_ONLY' });
  });

  it('frota (dado da empresa inteira, com CPF mascarado): "só os seus" recusa; contador lê; a empresa B não vê a da A', async () => {
    await expectCall('dono', 'cadastra condutor', 'POST', '/api/fiscal/v2/fleet/drivers', { status: 201 },
      { idempotencyKey: `h6-condutor-${run}`, name: 'Condutor SINTETICO H6', cpf: '52998224725' });
    await expectCall('vendedor', 'lista condutores', 'GET', '/api/fiscal/v2/fleet/drivers', { status: 403, code: 'ACCESS_OWN_ONLY' });
    const reader = await expectCall('contador', 'lista condutores', 'GET', '/api/fiscal/v2/fleet/drivers', { status: 200 });
    note('contador', 'condutores da empresa A', 'GET /api/fiscal/v2/fleet/drivers', '1', String((reader.data.items ?? reader.data.drivers ?? []).length));
    const other = await expectCall('donoB', 'lista condutores', 'GET', '/api/fiscal/v2/fleet/drivers', { status: 200 });
    note('donoB', 'condutores da empresa A vistos da B', 'GET /api/fiscal/v2/fleet/drivers', '0', String((other.data.items ?? other.data.drivers ?? []).length));
  });

  it('empresa A × B: o dono da B não vê nota nem estabelecimento da A (404; lista sem nada da A); X e Y cada um na sua empresa', async () => {
    await expectCall('donoB', 'nota da empresa A', 'GET', `/api/fiscal/v2/documents/${ids.notaVendedor}`, { status: 404 });
    await expectCall('donoB', 'cálculo da nota da A', 'GET', `/api/fiscal/v2/documents/${ids.notaVendedor}/calculation`, { status: 404 });
    const listB = await expectCall('donoB', 'lista da empresa B', 'GET', '/api/fiscal/v2/documents', { status: 200 });
    note('donoB', 'itens da lista', 'GET /api/fiscal/v2/documents', JSON.stringify([ids.notaB]), JSON.stringify(listB.data.items.map((item: { id: string }) => item.id)));
    note('donoB', 'valor somado', 'GET /api/fiscal/v2/documents', '7000', String(listB.data.counters.amountsCents.total));
    await expectCall('donoB', 'estabelecimento X da A', 'GET', `/api/establishments/${ids.estabX}`, { status: 404 });
    await expectCall('dono', 'estabelecimento Y da B', 'GET', `/api/establishments/${ids.estabY}`, { status: 404 });
    const listA = await expectCall('dono', 'estabelecimentos da A', 'GET', '/api/establishments', { status: 200 });
    note('dono', 'estabelecimentos da A', 'GET /api/establishments', JSON.stringify([ids.estabX]), JSON.stringify(listA.data.items.map((item: { id: string }) => item.id)));
    await expectCall('donoB', 'certificado do estabelecimento X da A', 'GET', `/api/fiscal/v2/certificates/${ids.estabX}`, { status: 404 });
    await expectCall('donoB', 'emissão automática do X da A', 'GET', `/api/fiscal/v2/auto-issue/${ids.estabX}`, { status: 404 });
  });
});
