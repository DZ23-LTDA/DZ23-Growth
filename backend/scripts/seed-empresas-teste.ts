/**
 * Seed idempotente das empresas de teste da v1 (F0-C3):
 *   - "Empresa A Teste": dono A (tenant_owner + company_owner) e operador A (operator);
 *   - "Empresa B Teste": dono B (tenant_owner + company_owner).
 *
 * Usa os mesmos repositórios/serviços do provisionamento real (BillingProvisioningRepository,
 * CredentialsService, Argon2, BillingRepository, SeedBillingPlansUseCase), sem SQL cru.
 *
 * Senhas: lidas do arquivo indicado em SEED_EMPRESAS_CREDENCIAIS (JSON). Se o arquivo não
 * existir, são geradas e gravadas nele (permissão 0600; no Windows a ACL vem da pasta
 * credenciais/). Nenhuma senha é impressa. Rodar de novo não duplica nada: encontra
 * tenant/empresa/usuário pelo slug/e-mail, reaplica papéis e só troca o hash da senha
 * quando ele não confere com o arquivo.
 *
 * O arquivo tem de estar em D:\IA-Workspace\DZ23\credenciais (padrão) ou na raiz absoluta indicada em
 *   SEED_EMPRESAS_CREDENCIAIS_RAIZ, sempre fora do repositório (F0-B8).
 *
 * Uso: SEED_EMPRESAS_CREDENCIAIS=<arquivo> DATABASE_URL=... DATABASE_MIGRATION_URL=... (demais variáveis do ConfigService)
 *      node dist/scripts/seed-empresas-teste.js
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import {
  Argon2PasswordVerifier,
  CredentialRepositoryFactory,
  CredentialsService,
  DefaultPasswordHashPolicy,
} from '../api/src/auth/index.js';
import { BillingRepositoryFactory, SeedBillingPlansUseCase } from '../api/src/billing/index.js';
import {
  type BillingProvisioningRepository,
  DrizzleBillingProvisioningRepository,
} from '../api/src/billing/provisioning/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';

import type { MembershipRole } from '../api/src/membership/index.js';

export type SeedUserSpec = {
  key: string;
  email: string;
  name: string;
  tenantRole: MembershipRole;
  companyRole: MembershipRole;
};

export type SeedCompanySpec = {
  key: string;
  tenantSlug: string;
  companySlug: string;
  name: string;
  planCode: 'starter' | 'professional' | 'business' | 'enterprise';
  users: SeedUserSpec[];
};

export const SEED_EMPRESAS: SeedCompanySpec[] = [
  {
    key: 'empresa-a',
    tenantSlug: 'e2e-empresa-a',
    companySlug: 'e2e-empresa-a',
    name: 'Empresa A Teste',
    planCode: 'enterprise',
    users: [
      { key: 'dono-a', email: 'e2e+dono-a@dz23.com.br', name: 'Dono A Teste', tenantRole: 'tenant_owner', companyRole: 'company_owner' },
      { key: 'operador-a', email: 'e2e+operador-a@dz23.com.br', name: 'Operador A Teste', tenantRole: 'operator', companyRole: 'operator' },
    ],
  },
  {
    key: 'empresa-b',
    tenantSlug: 'e2e-empresa-b',
    companySlug: 'e2e-empresa-b',
    name: 'Empresa B Teste',
    planCode: 'enterprise',
    users: [
      { key: 'dono-b', email: 'e2e+dono-b@dz23.com.br', name: 'Dono B Teste', tenantRole: 'tenant_owner', companyRole: 'company_owner' },
    ],
  },
];

// F0-B7 (Qwen C3): o arquivo de senhas é validado por esquema, não só "é um objeto".
const credentialFileSchema = z.object({
  observacao: z.string().default(''),
  usuarios: z.record(z.string(), z.object({
    email: z.string(),
    empresa: z.string(),
    papel: z.string(),
    senha: z.string(),
  })).default({}),
});

type CredentialFile = z.infer<typeof credentialFileSchema>;

export function generateSeedPassword(): string {
  // 24 bytes aleatórios em base64url (32 caracteres) + sufixo com classes variadas.
  return `${randomBytes(24).toString('base64url')}-Dz9!`;
}

const LOCAL_DATABASE_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** O seed cria usuários com senha conhecida: só pode rodar contra um banco no próprio computador. */
export function assertLocalDatabaseUrl(databaseUrl: string | undefined): void {
  let host: string;
  try {
    host = new URL(databaseUrl ?? '').hostname;
  } catch {
    host = '';
  }
  if (!LOCAL_DATABASE_HOSTS.has(host)) throw new Error('SEED_EMPRESAS_DATABASE_NOT_LOCAL');
}

/**
 * F0-B8: raiz padrão do arquivo de senhas — a pasta de credenciais do workspace, irmã do
 * repositório e fora do git. Só existe no Windows da estação de trabalho; em outro sistema a
 * raiz tem de vir explícita (SEED_EMPRESAS_CREDENCIAIS_RAIZ).
 */
export const DEFAULT_CREDENTIALS_ROOT: string | undefined =
  process.platform === 'win32' ? 'D:\\IA-Workspace\\DZ23\\credenciais' : undefined;

/** Raiz do repositório: o pai da pasta `backend` que contém este script (fonte ou dist). */
function repositoryRoot(): string {
  let current = dirname(fileURLToPath(import.meta.url));
  while (true) {
    if (basename(current).toLowerCase() === 'backend') return dirname(current);
    const parent = dirname(current);
    if (parent === current) return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
    current = parent;
  }
}

function comparable(path: string): string {
  const normalized = resolve(path);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** `child` fica estritamente dentro de `parent` (não é o próprio `parent`). */
function isStrictlyInside(child: string, parent: string): boolean {
  const rel = relative(comparable(parent), comparable(child));
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * F0-B7 (DeepSeek/Qwen C3) + F0-B8: o arquivo de senhas só pode morar dentro da raiz de
 * credenciais — a padrão (DEFAULT_CREDENTIALS_ROOT) ou uma raiz configurada explicitamente,
 * absoluta e fora do repositório. O caminho é comparado já resolvido (absoluto); um nome de
 * pasta que só "parece" (`credenciais` em qualquer lugar) não serve mais, e nada dentro do
 * repositório é aceito, nem com raiz configurada.
 */
export function assertCredentialPathInsideFolder(path: string, options: { root?: string | undefined } = {}): void {
  const configured = options.root?.trim();
  const root = configured ? configured : DEFAULT_CREDENTIALS_ROOT;
  const repo = repositoryRoot();
  const ok = Boolean(root)
    && isAbsolute(root as string)
    && !isStrictlyInside(root as string, repo)
    && comparable(root as string) !== comparable(repo)
    && !isStrictlyInside(repo, root as string)
    && isStrictlyInside(path, root as string)
    && !isStrictlyInside(path, repo);
  if (!ok) throw new Error('SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER');
}

/**
 * F0-B7: desliga cada recurso em sequência; a falha de um não impede o próximo.
 * F0-B8: a falha é registrada (índice do passo e nome da classe do erro), nunca a mensagem —
 * ela pode carregar URL de banco com senha.
 */
export async function shutdownInOrder(steps: Array<() => Promise<unknown>>): Promise<void> {
  for (const [step, run] of steps.entries()) {
    await run().catch((error: unknown) => {
      const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,60}$/u.test(error.name) ? error.name : 'Error';
      console.error(JSON.stringify({ success: false, code: 'SEED_EMPRESAS_SHUTDOWN_FAILED', step, error: name }));
    });
  }
}

/**
 * Lê o arquivo de credenciais direto, sem existsSync antes: "checar e depois abrir" deixa uma
 * janela em que o arquivo pode mudar (CodeQL js/file-system-race). Ausente (ENOENT) devolve null;
 * qualquer outro erro de leitura ou de formato vira SEED_EMPRESAS_CREDENCIAIS_INVALID.
 */
function readCredentialFile(path: string): CredentialFile | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
    // Erro de E/S (EACCES, EISDIR...) só carrega código e caminho, nunca o conteúdo do arquivo.
    throw new Error('SEED_EMPRESAS_CREDENCIAIS_INVALID', { cause: error });
  }
  try {
    const parsed = credentialFileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error('shape');
    return parsed.data;
  } catch {
    // Nunca repassar a mensagem do JSON.parse: ela pode conter um trecho do arquivo (e de uma senha).
    throw new Error('SEED_EMPRESAS_CREDENCIAIS_INVALID');
  }
}

export function loadOrCreateCredentialFile(path: string, companies: SeedCompanySpec[] = SEED_EMPRESAS): {
  file: CredentialFile;
  created: boolean;
} {
  let file: CredentialFile;
  let created = false;
  const stored = readCredentialFile(path);
  if (stored) {
    file = stored;
  } else {
    file = {
      observacao: 'Usuários de teste da v1 (F0-C3). Gerado por backend/scripts/seed-empresas-teste.ts. NÃO versionar.',
      usuarios: {},
    };
    created = true;
  }
  let changed = created;
  for (const company of companies) {
    for (const user of company.users) {
      const existing = file.usuarios[user.key];
      if (!existing?.senha) {
        file.usuarios[user.key] = {
          email: user.email,
          empresa: company.name,
          papel: user.companyRole,
          senha: generateSeedPassword(),
        };
        changed = true;
      }
    }
  }
  if (changed) {
    // Arquivo novo: flag 'wx' falha se outro processo o criou entre a leitura e a escrita,
    // em vez de sobrescrever senhas já geradas.
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: created ? 'wx' : 'w' });
  }
  return { file, created };
}

export type SeedSummary = {
  success: true;
  credentialFileCreated: boolean;
  plans: string[];
  companies: Array<{
    name: string;
    tenantSlug: string;
    companySlug: string;
    tenantCreated: boolean;
    companyCreated: boolean;
    subscription: { planCode: string; status: string; created: boolean };
    users: Array<{ key: string; tenantRole: string; companyRole: string; userCreated: boolean; password: 'created' | 'unchanged' | 'rotated' }>;
  }>;
};

export async function seedTestCompanies(input: {
  provisioning: BillingProvisioningRepository;
  credentials: CredentialsService;
  billing: Awaited<ReturnType<BillingRepositoryFactory['create']>>['repository'];
  passwords: Record<string, string>;
  companies?: SeedCompanySpec[];
  hasher?: Argon2PasswordVerifier;
}): Promise<Omit<SeedSummary, 'success' | 'credentialFileCreated' | 'plans'>> {
  const companies = input.companies ?? SEED_EMPRESAS;
  const hasher = input.hasher ?? new Argon2PasswordVerifier();
  const policy = new DefaultPasswordHashPolicy();
  const result: SeedSummary['companies'] = [];

  for (const spec of companies) {
    const existingTenant = await input.provisioning.findTenantBySlug(spec.tenantSlug);
    const tenant = existingTenant ?? await input.provisioning.createTenant({ slug: spec.tenantSlug, name: spec.name });
    const existingCompany = await input.provisioning.findCompanyBySlug(tenant.id, spec.companySlug);
    const company = existingCompany
      ?? await input.provisioning.createCompany({ tenantId: tenant.id, slug: spec.companySlug, name: spec.name });
    await input.provisioning.ensureWorkspace({
      tenantId: tenant.id,
      companyId: company.id,
      slug: spec.companySlug,
      name: spec.name,
    });

    const users: SeedSummary['companies'][number]['users'] = [];
    let ownerEmail = spec.users[0]?.email ?? '';
    let ownerName = spec.users[0]?.name ?? spec.name;
    for (const userSpec of spec.users) {
      const password = input.passwords[userSpec.key];
      if (!password) throw new Error(`SEED_PASSWORD_MISSING:${userSpec.key}`);
      const decision = policy.validate({ password, email: userSpec.email, userName: userSpec.name });
      if (!decision.allowed) throw new Error(`SEED_PASSWORD_POLICY:${userSpec.key}`);

      const existingUser = await input.provisioning.findUserByEmail(userSpec.email);
      const user = existingUser ?? await input.provisioning.createPendingUser({ email: userSpec.email, name: userSpec.name });
      if (!existingUser || existingUser.status !== 'active') {
        await input.provisioning.activateUser(user.id);
      }
      await input.provisioning.ensureTenantMembership({ tenantId: tenant.id, userId: user.id, role: userSpec.tenantRole });
      await input.provisioning.ensureCompanyMembership({
        tenantId: tenant.id,
        companyId: company.id,
        userId: user.id,
        role: userSpec.companyRole,
      });
      if (userSpec.companyRole === 'company_owner') {
        ownerEmail = userSpec.email;
        ownerName = userSpec.name;
      }

      const credential = await input.credentials.getByUserId(user.id);
      let passwordState: 'created' | 'unchanged' | 'rotated' = 'unchanged';
      if (!credential) {
        await input.credentials.savePasswordHash({
          userId: user.id,
          passwordHash: await hasher.hashPassword(password),
          passwordAlgorithm: 'argon2id',
          passwordVersion: 1,
          status: 'active',
        });
        passwordState = 'created';
      } else {
        const check = await hasher.verifyPassword({ password, passwordHash: credential.passwordHash });
        if (!check.valid || credential.status !== 'active') {
          await input.credentials.rotatePasswordHash({
            userId: user.id,
            passwordHash: await hasher.hashPassword(password),
            passwordAlgorithm: 'argon2id',
            passwordVersion: credential.passwordVersion + 1,
          });
          passwordState = 'rotated';
        }
      }
      users.push({
        key: userSpec.key,
        tenantRole: userSpec.tenantRole,
        companyRole: userSpec.companyRole,
        userCreated: !existingUser,
        password: passwordState,
      });
    }

    const plan = await input.billing.getPlanByCode(spec.planCode);
    if (!plan) throw new Error(`SEED_PLAN_NOT_FOUND:${spec.planCode}`);
    const now = new Date().toISOString();
    const customer = await input.billing.getCustomerByCompany(tenant.id, company.id)
      ?? await input.billing.saveCustomer({
        id: randomUUID(),
        tenantId: tenant.id,
        companyId: company.id,
        email: ownerEmail,
        name: ownerName,
        status: 'active',
        metadata: { source: 'seed_empresas_teste' },
        createdAt: now,
        updatedAt: now,
      });
    const existingSubscription = await input.billing.getActiveSubscription({ tenantId: tenant.id, companyId: company.id });
    // F0-D6d: a licença só libera 'active' com período conhecido; a assinatura de
    // teste é anual. Uma assinatura de seed antiga sem período ganha o período aqui.
    // F0-D6e (DeepSeek D6d): período vencido também renova, e sempre a partir de agora —
    // contar um ano do início antigo podia deixar o fim no passado (licença negada).
    const periodValid = existingSubscription?.currentPeriodEnd && Date.parse(existingSubscription.currentPeriodEnd) > Date.now();
    const subscription = periodValid ? existingSubscription : await input.billing.saveSubscription({
      id: existingSubscription?.id ?? randomUUID(),
      tenantId: tenant.id,
      companyId: company.id,
      billingCustomerId: existingSubscription?.billingCustomerId ?? customer.id,
      planId: existingSubscription?.planId ?? plan.id,
      status: 'active',
      interval: 'yearly',
      currentPeriodStart: now,
      currentPeriodEnd: oneYearAfter(now),
      cancelAtPeriodEnd: false,
      createdAt: existingSubscription?.createdAt ?? now,
      updatedAt: now,
    });

    result.push({
      name: spec.name,
      tenantSlug: spec.tenantSlug,
      companySlug: spec.companySlug,
      tenantCreated: !existingTenant,
      companyCreated: !existingCompany,
      // F0-B7: o plano do resumo vem da assinatura gravada (pode diferir do spec numa base antiga).
      subscription: { planCode: (await input.billing.getPlanById(subscription.planId))?.code ?? 'unknown', status: subscription.status, created: !existingSubscription },
      users,
    });
  }
  return { companies: result };
}

export async function runSeedEmpresasTesteCommand(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const credentialPath = env.SEED_EMPRESAS_CREDENCIAIS?.trim();
  if (!credentialPath) {
    console.error(JSON.stringify({ success: false, code: 'SEED_EMPRESAS_CREDENCIAIS_REQUIRED' }));
    return 1;
  }
  if ((env.NODE_ENV ?? 'development') === 'production') {
    console.error(JSON.stringify({ success: false, code: 'SEED_EMPRESAS_NOT_ALLOWED_IN_PRODUCTION' }));
    return 1;
  }

  try {
    assertLocalDatabaseUrl(env.DATABASE_URL);
  } catch {
    console.error(JSON.stringify({ success: false, code: 'SEED_EMPRESAS_DATABASE_NOT_LOCAL' }));
    return 1;
  }
  try {
    assertCredentialPathInsideFolder(credentialPath, { root: env.SEED_EMPRESAS_CREDENCIAIS_RAIZ });
  } catch {
    console.error(JSON.stringify({ success: false, code: 'SEED_EMPRESAS_CREDENCIAIS_OUTSIDE_FOLDER' }));
    return 1;
  }
  // F0-G2: o catálogo de planos só é gravável pelo migrador (20261128290000). Sem
  // DATABASE_MIGRATION_URL o seed caía adiante com "permission denied"; agora falha aqui,
  // antes de abrir o banco ou criar o arquivo de senhas, dizendo só o NOME da variável.
  const migrationUrl = env.DATABASE_MIGRATION_URL?.trim();
  if (!migrationUrl) {
    console.error(JSON.stringify({ success: false, code: 'SEED_EMPRESAS_MIGRATION_URL_REQUIRED', missing: 'DATABASE_MIGRATION_URL' }));
    return 1;
  }
  try {
    assertLocalDatabaseUrl(migrationUrl);
  } catch {
    console.error(JSON.stringify({ success: false, code: 'SEED_EMPRESAS_DATABASE_NOT_LOCAL' }));
    return 1;
  }

  const config = ConfigService.fromEnv(env);
  const database = new DatabaseService(config);
  const credentials = new CredentialsService(new CredentialRepositoryFactory(config, database));
  try {
    const { file, created } = loadOrCreateCredentialFile(credentialPath);
    const passwords = Object.fromEntries(Object.entries(file.usuarios).map(([key, value]) => [key, value.senha]));
    const { repository: billing } = await new BillingRepositoryFactory(config, database).create();
    const plans = await seedBillingPlans(env, migrationUrl);
    const seeded = await seedTestCompanies({
      provisioning: new DrizzleBillingProvisioningRepository(database),
      credentials,
      billing,
      passwords,
    });
    const summary: SeedSummary = { success: true, credentialFileCreated: created, plans: plans.planCodes, ...seeded };
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  } catch (error) {
    const raw = error instanceof Error ? (error.message.split(':')[0] ?? '') : '';
    const code = /^[A-Z][A-Z0-9_]{2,80}$/u.test(raw) ? raw : 'SEED_EMPRESAS_FAILED';
    console.error(JSON.stringify({ success: false, code }));
    return 1;
  } finally {
    await shutdownInOrder([() => credentials.shutdown(), () => database.shutdown()]);
  }
}

/**
 * F0-G (B3): o catálogo de planos (plans, plan_features) só é gravável pelo migrador desde a
 * 20261128290000. O seed dos planos usa DATABASE_MIGRATION_URL (banco-v1-env.sh exporta),
 * obrigatória e já conferida como local em runSeedEmpresasTesteCommand (F0-G2).
 */
async function seedBillingPlans(env: NodeJS.ProcessEnv, migrationUrl: string) {
  const migratorConfig = ConfigService.fromEnv({ ...env, DATABASE_URL: migrationUrl });
  const migratorDatabase = new DatabaseService(migratorConfig);
  try {
    const { repository } = await new BillingRepositoryFactory(migratorConfig, migratorDatabase).create();
    return await new SeedBillingPlansUseCase(repository, migratorConfig.env).execute();
  } finally {
    await migratorDatabase.shutdown();
  }
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  process.exitCode = await runSeedEmpresasTesteCommand();
}

/** Fim do período anual da assinatura de teste (F0-D6d). */
function oneYearAfter(iso: string): string {
  const date = new Date(iso);
  date.setUTCFullYear(date.getUTCFullYear() + 1);
  return date.toISOString();
}
