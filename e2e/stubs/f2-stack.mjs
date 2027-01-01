// F2-J2 — pilha local do critério de pronto da F2 (orçamento → venda → receber, contratos, importação, acesso).
//
// Roda como `webServer` do playwright.f2.config.ts. Tudo em 127.0.0.1, nada simulado dentro do app:
//   - base de CNPJ falsa (stub da F1, https com certificado de teste de 1 dia);
//   - simulador da Serasa (`serasa-simulador`, CREDIT_PROVIDER=simulador) e do SGS do Banco Central
//     (`bcb-sgs-simulador`, INDEX_RATES_PROVIDER=simulador), os mesmos do `npm run simulador:*`;
//   - backend REAL (`node --import backend-network-guard.mjs dist/api/src/main.js`, NODE_ENV=development)
//     contra o banco descartável de DATABASE_URL / DATABASE_MIGRATION_URL / DATABASE_SCHEDULER_URL;
//   - empresas de teste criadas pelo seed do próprio projeto (`seedTestCompanies`, os mesmos repositórios
//     do provisionamento real): uma empresa por spec e projeto, com dono, dois vendedores e contador;
//   - porta de controle só do teste (127.0.0.1): rodar o worker de contratos com o relógio adiantado e
//     tirar um mês do índice do simulador do BCB.
// Senhas e segredos são desta execução, gerados agora; o arquivo da execução fica na pasta temporária do
// sistema (fora do repositório), com permissão 0600, e é apagado ao encerrar. Nada é impresso.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CNPJ_BASE_PATH } from './cnpj-stub.mjs';
import { createTestCertificate, readExampleEnv, secret, waitHttp } from './first-use-stack.mjs';
import { startProviderStubs } from './provider-stubs.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const backendDir = join(root, 'backend');
const dist = (path) => pathToFileURL(join(backendDir, 'dist', path)).href;

export const F2_PORTS = Object.freeze({ api: 3401, app: 4187, stubHttps: 59453, stubHttp: 59454, serasa: 59461, bcb: 59462, control: 59463 });
/** Pasta da execução (fora do repositório). O config e os specs calculam o mesmo caminho. */
export const F2_RUN_DIR = join(tmpdir(), 'dz23-f2-j2-execucao');
export const F2_RUN_FILE = join(F2_RUN_DIR, 'execucao.json');

const API_ORIGIN = `http://localhost:${F2_PORTS.api}`;
const APP_ORIGIN = `http://localhost:${F2_PORTS.app}`;

/** Uma empresa por spec e projeto: os totais (relatório, comissões) não se misturam. */
export const F2_SPECS = ['orcamento', 'contrato', 'importacao', 'acesso'];
export const F2_PROJECTS = ['chromium', 'mobile-chromium'];
export const F2_USERS = [
  { key: 'dono', name: 'Dona J2', tenantRole: 'tenant_owner', companyRole: 'company_owner' },
  { key: 'vendedor', name: 'Vendedor Um J2', tenantRole: 'operator', companyRole: 'sales' },
  { key: 'vendedor2', name: 'Vendedora Dois J2', tenantRole: 'operator', companyRole: 'sales' },
  { key: 'contador', name: 'Contador J2', tenantRole: 'operator', companyRole: 'accountant' },
];

function log(event, data = {}) {
  process.stdout.write(`${JSON.stringify({ event, ...data })}\n`);
}

function requireDatabaseEnv() {
  const names = ['DATABASE_URL', 'DATABASE_MIGRATION_URL', 'DATABASE_SCHEDULER_URL'];
  const missing = names.filter((name) => !process.env[name]?.trim());
  if (missing.length) throw new Error(`faltam ${missing.join(', ')} (banco descartável do teste; ver evidencias/F02/J2/README.md)`);
  for (const name of names) {
    const host = new URL(process.env[name]).hostname;
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) throw new Error(`${name} não é local`);
  }
  return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

/** Cria as empresas e as pessoas pelo seed do projeto; devolve o que os specs precisam (com as senhas desta execução). */
async function seedCompanies(env, runTag) {
  const [{ seedTestCompanies, generateSeedPassword }, auth, billingModule, provisioningModule, { ConfigService }, { DatabaseService }] = await Promise.all([
    import(dist('scripts/seed-empresas-teste.js')),
    import(dist('api/src/auth/index.js')),
    import(dist('api/src/billing/index.js')),
    import(dist('api/src/billing/provisioning/index.js')),
    import(dist('api/src/config/config.service.js')),
    import(dist('api/src/database/index.js')),
  ]);
  const companies = [];
  for (const spec of F2_SPECS) {
    for (const project of F2_PROJECTS) {
      const key = `${spec}-${project}`;
      const slug = `j2-${runTag}-${key}`;
      companies.push({
        key,
        tenantSlug: slug,
        companySlug: slug,
        name: `Empresa J2 ${spec} ${project === 'chromium' ? 'desktop' : '390'}`,
        planCode: 'enterprise',
        users: F2_USERS.map((user) => ({
          key: `${key}:${user.key}`,
          email: `j2-${runTag}-${key}-${user.key}@f2-aceite.test`,
          name: user.name,
          tenantRole: user.tenantRole,
          companyRole: user.companyRole,
        })),
      });
    }
  }
  // Só no roteiro da chave de acesso: duas empresas por projeto, com uma pessoa que está nas duas.
  if (process.env.E2E_CHAVE === '1') {
    for (const project of F2_PROJECTS) {
      for (const prefix of ['chave', 'chave2']) {
        const slug = `j2-${runTag}-${prefix}-${project}`;
        const person = (key, user) => ({ key, email: `${slug.replace(`-${prefix}-`, '-chave-')}-${user.key}@f2-aceite.test`, name: user.name, tenantRole: user.tenantRole, companyRole: user.companyRole });
        companies.push({
          key: `${prefix}-${project}`,
          tenantSlug: slug,
          companySlug: slug,
          name: `Empresa ${prefix === 'chave' ? 'Um' : 'Dois'} Ficticia ${project === 'chromium' ? 'desktop' : '390'}`,
          planCode: 'enterprise',
          users: [
            ...(prefix === 'chave' ? [...F2_USERS, { ...F2_USERS[1], key: 'revisao', name: 'Vendedora da Revisao' }, { ...F2_USERS[1], key: 'entrada', name: 'Vendedora da Entrada' }].map((user) => person(`chave-${project}:${user.key}`, user)) : [person(`chave2-${project}:dono`, { ...F2_USERS[0], key: 'dono-dois' })]),
            person(`multi-${project}:multi`, { ...F2_USERS[0], key: 'multi', name: 'Dona de Duas Empresas' }),
          ],
        });
      }
    }
  }
  const passwords = Object.fromEntries(companies.flatMap((company) => company.users.map((user) => [user.key, generateSeedPassword()])));

  // Planos de cobrança (catálogo só gravável pelo migrador).
  const migratorConfig = ConfigService.fromEnv({ ...env, DATABASE_URL: env.DATABASE_MIGRATION_URL });
  const migratorDatabase = new DatabaseService(migratorConfig);
  try {
    const { repository } = await new billingModule.BillingRepositoryFactory(migratorConfig, migratorDatabase).create();
    await new billingModule.SeedBillingPlansUseCase(repository, migratorConfig.env).execute();
  } finally {
    await migratorDatabase.shutdown();
  }

  const config = ConfigService.fromEnv(env);
  const database = new DatabaseService(config);
  const credentials = new auth.CredentialsService(new auth.CredentialRepositoryFactory(config, database));
  try {
    const { repository: billing } = await new billingModule.BillingRepositoryFactory(config, database).create();
    const seeded = await seedTestCompanies({
      provisioning: new provisioningModule.DrizzleBillingProvisioningRepository(database),
      credentials,
      billing,
      passwords,
      companies,
    });
    const provisioning = new provisioningModule.DrizzleBillingProvisioningRepository(database);
    const out = {};
    for (const [index, company] of companies.entries()) {
      const tenant = await provisioning.findTenantBySlug(company.tenantSlug);
      const companyRow = await provisioning.findCompanyBySlug(tenant.id, company.companySlug);
      // As rotinas rodam com o relógio adiantado (até 2028) e só geram para quem está em dia: o seed grava um ano.
      const subscription = await billing.getActiveSubscription({ tenantId: tenant.id, companyId: companyRow.id });
      await billing.saveSubscription({ ...subscription, currentPeriodEnd: new Date(Date.now() + 1_095 * 24 * 60 * 60 * 1_000).toISOString() });
      out[company.key] = {
        name: company.name,
        tenantId: tenant.id,
        companyId: companyRow.id,
        created: seeded.companies[index].companyCreated,
        users: Object.fromEntries(company.users.map((user) => [user.key.split(':')[1], { email: user.email, name: user.name, password: passwords[user.key] }])),
      };
    }
    return out;
  } finally {
    await credentials.shutdown().catch(() => undefined);
    await database.shutdown().catch(() => undefined);
  }
}

/** Índices do simulador do BCB que o teste pode mexer (mês removido → reajuste adiado). */
async function startSimulators(bcbFixtures) {
  const [{ startSerasaSimulator }, { startBcbSgsSimulator }] = await Promise.all([
    import(dist('scripts/simuladores/serasa-simulador.js')),
    import(dist('scripts/simuladores/bcb-sgs-simulador.js')),
  ]);
  const serasa = await startSerasaSimulator({ port: F2_PORTS.serasa });
  const bcb = await startBcbSgsSimulator({ port: F2_PORTS.bcb, fixtures: bcbFixtures });
  return { serasa, bcb };
}

function readBody(request) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

/**
 * `npm --prefix backend run worker:contratos -- --once` com o relógio adiantado (relogio-falso.mjs,
 * carregado por NODE_OPTIONS só neste processo) e a mesma guarda de rede do backend.
 */
function runContractsWorker(env, { now, tenantId, companyId }) {
  const nodeOptions = [
    `--import=${pathToFileURL(join(here, 'relogio-falso.mjs')).href}`,
    `--import=${pathToFileURL(join(here, 'backend-network-guard.mjs')).href}`,
  ].join(' ');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const args = ['--prefix', 'backend', 'run', 'worker:contratos', '--', '--once', `--tenant=${tenantId}`, `--company=${companyId}`];
  return new Promise((resolveRun) => {
    const child = spawn(npm, args, {
      cwd: root,
      env: { ...env, NODE_OPTIONS: nodeOptions, E2E_FAKE_NOW: now },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });
    const lines = [];
    const record = (chunk) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) lines.push(line);
    };
    child.stdout.on('data', record);
    child.stderr.on('data', record);
    child.on('exit', (code) => {
      // Só as linhas JSON do worker (o log dele não leva nome, documento nem valor de cliente).
      const ticks = lines.filter((line) => line.startsWith('{')).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
      resolveRun({ code, ticks, tail: code === 0 ? [] : lines.slice(-20) });
    });
  });
}

/**
 * Só no roteiro da chave de acesso: deixa uma conta de teste sem senha (como quem só entra pelo Google) ou com o
 * e-mail por confirmar, ou devolve o link de redefinição que iria por e-mail. São estados que a tela precisa mostrar e que
 * não se montam pela própria tela.
 */
async function changeCredential(env, email, action) {
  const [auth, provisioningModule, { ConfigService }, { DatabaseService }] = await Promise.all([
    import(dist('api/src/auth/index.js')),
    import(dist('api/src/billing/provisioning/index.js')),
    import(dist('api/src/config/config.service.js')),
    import(dist('api/src/database/index.js')),
  ]);
  const config = ConfigService.fromEnv(env);
  const database = new DatabaseService(config);
  const credentials = new auth.CredentialsService(new auth.CredentialRepositoryFactory(config, database));
  try {
    const user = await new provisioningModule.DrizzleBillingProvisioningRepository(database).findUserByEmail(email);
    if (action === 'link-de-senha') {
      const token = secret();
      await new auth.AccountFlowService(new auth.AccountFlowRepositoryFactory(config, database)).seedPasswordResetForTest({ token, userId: user.id });
      return { token };
    }
    if (action === 'sem-senha') await credentials.retirePassword(user.id);
    else {
      const current = await credentials.getByUserId(user.id);
      await credentials.rotatePasswordHash({ userId: user.id, passwordHash: current.passwordHash, passwordAlgorithm: current.passwordAlgorithm,
        passwordVersion: current.passwordVersion + 1, emailVerified: false });
    }
  } finally {
    await credentials.shutdown().catch(() => undefined);
    await database.shutdown().catch(() => undefined);
  }
}

function startControlServer({ env, bcbFixtures, run }) {
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (request.method === 'POST' && url.pathname === '/worker/contratos') {
        const body = JSON.parse((await readBody(request)) || '{}');
        const company = run.companies[body.company];
        if (!company || typeof body.now !== 'string' || Number.isNaN(Date.parse(body.now))) return json(response, 400, { error: 'company e now (ISO) obrigatórios' });
        return json(response, 200, await runContractsWorker(env, { now: body.now, tenantId: company.tenantId, companyId: company.companyId }));
      }
      if (process.env.E2E_CHAVE === '1' && request.method === 'POST' && url.pathname === '/chave/credencial') {
        const body = JSON.parse((await readBody(request)) || '{}');
        if (!String(body.email).endsWith('@f2-aceite.test') || !['sem-senha', 'email-por-confirmar', 'link-de-senha'].includes(body.action)) return json(response, 400, { error: 'pedido inválido' });
        return json(response, 200, { ok: true, ...await changeCredential(env, body.email, body.action) });
      }
      const indexMatch = /^\/bcb\/(\d+)\/(\d{4}-\d{2})$/u.exec(url.pathname);
      if (indexMatch && (request.method === 'DELETE' || request.method === 'PUT')) {
        const series = bcbFixtures[Number(indexMatch[1])];
        if (!series) return json(response, 404, { error: 'série desconhecida' });
        if (request.method === 'DELETE') delete series[indexMatch[2]];
        else series[indexMatch[2]] = String(JSON.parse((await readBody(request)) || '{}').valor ?? '0.50');
        return json(response, 200, { ok: true });
      }
      if (request.method === 'GET' && url.pathname === '/health') return json(response, 200, { ok: true });
      return json(response, 404, { error: 'rota desconhecida' });
    })().catch((error) => {
      process.stderr.write(`[controle] ${error instanceof Error ? error.message : String(error)}\n`);
      if (!response.headersSent) json(response, 500, { error: 'erro interno' });
    });
  });
  return new Promise((resolveListen) => server.listen(F2_PORTS.control, '127.0.0.1', () => resolveListen(server)));
}

export async function startF2Stack() {
  const database = requireDatabaseEnv();
  rmSync(F2_RUN_DIR, { recursive: true, force: true });
  mkdirSync(F2_RUN_DIR, { recursive: true });
  const tlsDir = mkdtempSync(join(tmpdir(), 'dz23-f2-j2-tls-'));
  const tls = createTestCertificate(tlsDir);

  const stubs = await startProviderStubs({
    httpsPort: F2_PORTS.stubHttps,
    httpPort: F2_PORTS.stubHttp,
    paidDays: 1_095, // o worker roda com o relógio adiantado: a assinatura precisa cobrir essas datas
    key: tls.key,
    cert: tls.cert,
    apiBaseUrl: `http://127.0.0.1:${F2_PORTS.api}`,
    stripeWebhookSecret: `whsec_${secret()}`,
  });
  const { defaultBcbSgsFixtures } = await import(dist('scripts/simuladores/bcb-sgs-simulador.js'));
  const bcbFixtures = defaultBcbSgsFixtures();
  // Cópia mutável (o teste tira um mês para provar o "adiado").
  for (const code of Object.keys(bcbFixtures)) bcbFixtures[code] = { ...bcbFixtures[code] };
  const simulators = await startSimulators(bcbFixtures);
  log('stubs.ready', { serasa: F2_PORTS.serasa, bcb: F2_PORTS.bcb, cnpj: F2_PORTS.stubHttps });

  const env = {
    ...readExampleEnv(),
    ...database,
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    PORT: String(F2_PORTS.api),
    LOG_LEVEL: 'info',
    // Todas as pessoas do teste saem de 127.0.0.1, e cada página aberta pelo endereço reabre a sessão
    // (POST /api/auth/refresh, limitado a 30 por janela e por endereço). Com a janela padrão de 1 minuto
    // os specs em sequência batiam no limite e a pessoa caía no login (ver README da J2). A janela de
    // 10 s mantém o limite ligado (o mesmo código, o mesmo teto) sem que um spec pague pelo anterior.
    RATE_LIMIT_WINDOW: '10 seconds',
    APP_PUBLIC_URL: APP_ORIGIN,
    WEBAUTHN_ORIGIN: APP_ORIGIN,
    WEBAUTHN_RP_ID: 'localhost',
    CORS_ORIGIN: APP_ORIGIN,
    API_PUBLIC_URL: API_ORIGIN,
    API_INTERNAL_URL: API_ORIGIN,
    AUTH_PUBLIC_URL: `${API_ORIGIN}/auth`,
    BILLING_RETURN_URL_ORIGINS: APP_ORIGIN,
    JWT_SECRET: secret(),
    BILLING_TRIAL_LIMIT_EXEMPT_DOMAINS: 'primeiro-uso.test', // toda jornada usa este domínio
    INTERNAL_SERVICE_TOKEN: secret(),
    SECRET_ROTATION_FINGERPRINT_KEY: secret(),
    OMNICHANNEL_WORKER_SERVICE_TOKEN: secret(),
    AUDIT_IP_SALT: secret(),
    STRIPE_SECRET_KEY: `sk_test_${secret()}`,
    STRIPE_WEBHOOK_SECRET: `whsec_${secret()}`,
    RESEND_API_KEY: `re_test_${secret()}`,
    GOOGLE_AUTH_CLIENT_ID: '',
    GOOGLE_CLIENT_ID: '',
    CNPJ_LOOKUP_BASE_URL: `https://127.0.0.1:${F2_PORTS.stubHttps}${CNPJ_BASE_PATH}`,
    CNPJ_LOOKUP_ALLOW_LOOPBACK: 'true',
    // Simuladores locais (o env recusa os dois em produção e fora de loopback).
    CREDIT_PROVIDER: 'simulador',
    SERASA_BASE_URL: `http://127.0.0.1:${F2_PORTS.serasa}`,
    SERASA_CLIENT_ID: '',
    SERASA_CLIENT_SECRET: '',
    INDEX_RATES_PROVIDER: 'simulador',
    BCB_SGS_BASE_URL: `http://127.0.0.1:${F2_PORTS.bcb}`,
    NODE_EXTRA_CA_CERTS: tls.certPath,
    E2E_PROVIDER_STUB_HTTPS_PORT: String(F2_PORTS.stubHttps),
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
  };

  const runTag = Date.now().toString(36);
  const companies = await seedCompanies(env, runTag);
  const run = { runTag, apiUrl: API_ORIGIN, appUrl: APP_ORIGIN, controlUrl: `http://127.0.0.1:${F2_PORTS.control}`, companies };
  writeFileSync(F2_RUN_FILE, `${JSON.stringify(run, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  log('seed.ready', { companies: Object.keys(companies).length });

  const backend = spawn(process.execPath, ['--import', pathToFileURL(join(here, 'backend-network-guard.mjs')).href, 'dist/api/src/main.js'], {
    cwd: backendDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logFile = process.env.E2E_F2_API_LOG;
  const lines = [];
  const record = (chunk) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      lines.push(line);
      if (lines.length > 4000) lines.shift();
      if (/E2E_NETWORK_BLOCKED|"level":(50|60)/u.test(line)) process.stderr.write(`[api] ${line.slice(0, 2000)}\n`);
    }
    if (logFile) writeFileSync(logFile, `${lines.join('\n')}\n`);
  };
  backend.stdout.on('data', record);
  backend.stderr.on('data', record);

  if (!(await waitHttp(`http://127.0.0.1:${F2_PORTS.api}/api/health`, 90_000))) {
    backend.kill();
    throw new Error(`backend não subiu: ${lines.slice(-5).join(' | ').slice(0, 1500)}`);
  }
  const control = await startControlServer({ env, bcbFixtures, run });
  log('api.ready', { url: API_ORIGIN, control: F2_PORTS.control });

  const shutdown = async () => {
    backend.kill();
    await new Promise((r) => control.close(r));
    await stubs.close().catch(() => undefined);
    await simulators.serasa.close().catch(() => undefined);
    await simulators.bcb.close().catch(() => undefined);
    rmSync(tlsDir, { recursive: true, force: true });
    rmSync(F2_RUN_DIR, { recursive: true, force: true });
  };
  backend.on('exit', (code) => {
    log('api.exit', { code });
    void shutdown().finally(() => process.exit(code ?? 1));
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void shutdown().finally(() => process.exit(0)));
  return { shutdown };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await startF2Stack();
}
