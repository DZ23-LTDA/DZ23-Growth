import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { sql } from 'drizzle-orm';
import pg from 'pg';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';

/** F0-B8: conexão própria da limpeza (só ela usa a URL do migrador). */
export type TestUserCleanupClient = {
  connect(): Promise<unknown>;
  query(text: string, params: unknown[]): Promise<{ rowCount: number | null; rows: unknown[] }>;
  end(): Promise<unknown>;
};

export type TestUserCleanupDeps = {
  createCleanupClient: (connectionString: string) => TestUserCleanupClient;
};

const defaultDeps: TestUserCleanupDeps = {
  createCleanupClient: (connectionString) => new pg.Client({ connectionString }),
};

const CLEANUP_OPERATIONAL_TEST_FIXTURE_SQL = `SELECT credentials, sessions, tenant_memberships, company_memberships,
       billing_customers, subscriptions, licenses,
       workspaces, companies, tenants, users
  FROM dz23_api.cleanup_operational_test_fixture($1)`;

type TestUserCleanupEnv = {
  NODE_ENV: string;
  TEST_USER_EMAIL: string;
  TEST_USER_CLEANUP_CONFIRM: string;
};

export async function runTestUserCleanupCommand(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
  deps: TestUserCleanupDeps = defaultDeps,
): Promise<number> {
  const dryRun = argv.includes('--dry-run');
  let database: DatabaseService | undefined;

  try {
    const parsed = parseTestUserCleanupEnv(env);
    if (!isOperationalE2eEmail(parsed.TEST_USER_EMAIL)) {
      return fail('TEST_USER_CLEANUP_EMAIL_NOT_ALLOWED', 'Only operational E2E users can be cleaned up by this command.');
    }
    if (!dryRun && parsed.NODE_ENV === 'production' && parsed.TEST_USER_CLEANUP_CONFIRM !== 'yes') {
      return fail('TEST_USER_CLEANUP_CONFIRM_REQUIRED', 'Production test user cleanup requires explicit confirmation.');
    }

    if (dryRun) {
      console.log(JSON.stringify({
        success: true,
        dryRun,
        email: maskEmail(parsed.TEST_USER_EMAIL),
        actions: plannedActions(),
      }, null, 2));
      return 0;
    }

    // F0-B7: dz23_api.cleanup_operational_test_fixture não é executável pelo dz23_app (migração
    // 20261128270000); a limpeza roda com o migrador, como a do smoke de licença.
    // F0-B8: a URL do migrador vale SÓ para essa chamada, numa conexão separada. A busca do
    // usuário usa o DatabaseService normal (DATABASE_URL, papel dz23_app).
    const migrationUrl = env.DATABASE_MIGRATION_URL?.trim();
    if (!migrationUrl) {
      return fail('TEST_USER_CLEANUP_MIGRATION_URL_REQUIRED', 'Test user cleanup requires DATABASE_MIGRATION_URL.');
    }
    const config = ConfigService.fromEnv(env);
    database = new DatabaseService(config);
    const client = database.getClient();
    const userLookup = await client.execute(sql`
      SELECT id FROM public.lookup_user_by_email(${parsed.TEST_USER_EMAIL})
    `);
    const user = userLookup.rows[0] as { id: string } | undefined;
    if (!user) {
      await database.shutdown();
      console.log(JSON.stringify({
        success: true,
        dryRun,
        email: maskEmail(parsed.TEST_USER_EMAIL),
        userFound: false,
        revoked: emptyRevocationCounts(),
      }, null, 2));
      return 0;
    }

    const scopeCleanup = await runFixtureCleanup(deps, migrationUrl, user.id);

    await database.shutdown();
    console.log(JSON.stringify({
      success: true,
      dryRun,
      email: maskEmail(parsed.TEST_USER_EMAIL),
      userFound: true,
      revoked: {
        credentials: databaseCount(scopeCleanup.credentials),
        sessions: databaseCount(scopeCleanup.sessions),
        tenantMemberships: databaseCount(scopeCleanup.tenant_memberships),
        companyMemberships: databaseCount(scopeCleanup.company_memberships),
        billingCustomers: databaseCount(scopeCleanup.billing_customers),
        subscriptions: databaseCount(scopeCleanup.subscriptions),
        licenses: databaseCount(scopeCleanup.licenses),
        workspaces: databaseCount(scopeCleanup.workspaces),
        companies: databaseCount(scopeCleanup.companies),
        tenants: databaseCount(scopeCleanup.tenants),
        users: databaseCount(scopeCleanup.users),
      },
    }, null, 2));
    return 0;
  } catch {
    await database?.shutdown();
    return fail('TEST_USER_CLEANUP_FAILED', 'Test user cleanup could not be completed.');
  }
}

/** A função é um único comando (atômico); a conexão do migrador fecha sempre, com ou sem erro. */
async function runFixtureCleanup(
  deps: TestUserCleanupDeps,
  migrationUrl: string,
  userId: string,
): Promise<Record<string, unknown>> {
  const cleanupClient = deps.createCleanupClient(migrationUrl);
  try {
    await cleanupClient.connect();
    const cleanupResult = await cleanupClient.query(CLEANUP_OPERATIONAL_TEST_FIXTURE_SQL, [userId]);
    const result = cleanupResult.rows[0] as Record<string, unknown> | undefined;
    if (cleanupResult.rowCount !== 1 || !result) {
      throw new Error('TEST_USER_SCOPE_CLEANUP_FAILED');
    }
    return result;
  } finally {
    // F0-E1: falha ao fechar não muda o resultado da limpeza, mas não some em silêncio. Só o nome
    // do erro vai para o log: a mensagem do driver pode trazer a URL do migrador.
    await cleanupClient.end().catch((error: unknown) => {
      console.warn(JSON.stringify({
        event: 'TEST_USER_CLEANUP_CLIENT_END_FAILED',
        errorName: error instanceof Error ? error.name : typeof error,
      }));
    });
  }
}

function parseTestUserCleanupEnv(env: NodeJS.ProcessEnv): TestUserCleanupEnv {
  return {
    NODE_ENV: env.NODE_ENV ?? 'development',
    TEST_USER_EMAIL: requiredEnv(env, 'TEST_USER_EMAIL').trim().toLowerCase(),
    TEST_USER_CLEANUP_CONFIRM: env.TEST_USER_CLEANUP_CONFIRM ?? 'no',
  };
}

function requiredEnv(env: NodeJS.ProcessEnv, name: keyof TestUserCleanupEnv): string {
  const value = env[name];
  if (!value) {
    throw new Error(`${name}_REQUIRED`);
  }
  return value;
}

function isOperationalE2eEmail(email: string): boolean {
  return /^e2e(?:\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$/u.test(email);
}

function plannedActions(): string[] {
  return [
    'revoke credential',
    'revoke active sessions',
    'inactivate tenant/company memberships',
    'cancel test subscriptions/licenses',
    'soft-delete the marked E2E workspace and inactivate its company, tenant, billing customer, and test user',
    'abort without changes if the E2E identity or scope is shared with unmarked data',
  ];
}

function emptyRevocationCounts(): Record<string, number> {
  return {
    credentials: 0,
    sessions: 0,
    tenantMemberships: 0,
    companyMemberships: 0,
    billingCustomers: 0,
    subscriptions: 0,
    licenses: 0,
    workspaces: 0,
    companies: 0,
    tenants: 0,
    users: 0,
  };
}

function maskEmail(email: string): string {
  const [localPart = '', domain = ''] = email.split('@');
  if (!domain) {
    return '***';
  }
  const visible = localPart.slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(localPart.length - visible.length, 3))}@${domain}`;
}

function databaseCount(value: unknown): number {
  const count = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('TEST_USER_CLEANUP_COUNT_INVALID');
  }
  return count;
}

function fail(code: string, message: string): number {
  console.error(JSON.stringify({
    success: false,
    code,
    message,
  }, null, 2));
  return 1;
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  process.exit(await runTestUserCleanupCommand());
}
