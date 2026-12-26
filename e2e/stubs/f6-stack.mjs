// F6-J2 — pilha local do critério de pronto da F6 (relatórios e BI), cópia adaptada da pilha da F5-J2 (`f5-stack.mjs`).
//
// Roda como `webServer` do playwright.f6.config.ts. Tudo em 127.0.0.1, nada simulado dentro do app:
//   - backend REAL compilado (`node --import backend-network-guard.mjs dist/api/src/main.js`, NODE_ENV=development) contra o banco
//     descartável de DATABASE_URL / DATABASE_MIGRATION_URL / DATABASE_SCHEDULER_URL (só dz23_f6_* ou *_e2e);
//   - simulador de mensagens do backend na 4660 (REPORTS_EMAIL_PROVIDER=simulador): só o provedor de e-mail é simulado; a prova com
//     provedor real é BLOCKED_BY_EXTERNAL_DEPENDENCY (PEND-91); mais os simuladores do emissor, da reserva e da maquininha;
//   - stubs da F1 (Stripe/Resend do cadastro e base de CNPJ) e armazenamento local (MinIO só desta execução);
//   - "porta do app": a mesma origem serve o app (`vite preview`) e repassa `/api/*`;
//   - porta de controle só do teste (127.0.0.1): empresa nova por spec, cenário, workers, relógio da API, leitura no banco.
//
// Relógio: a API sobe no relógio FIXO do plano (2026-12-21T11:00Z; anda a partir daí, `relogio-falso.mjs`), o mesmo que o teste
// instala no navegador. `POST /relogio` reinicia SÓ a API com outro relógio (ou o real), com o mesmo banco, segredos e arquivos. O
// relógio do banco é sempre o real. As senhas voltam só para o processo do teste (nunca para arquivo, log nem relatório).
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createTestCertificate, findOpenssl, readExampleEnv, secret, waitHttp } from './first-use-stack.mjs';
import { startProviderStubs } from './provider-stubs.mjs';
import { esperarSemEscritaAberta } from './esperar-sem-escrita.mjs';
import { CNPJ_BASE_PATH } from './cnpj-stub.mjs';
import { assertLocalDockerImage, createPrivateRunDir } from '../../scripts/lib/f4-pilha-guardas.mjs';
import { cardDataFindings } from '../../scripts/lib/f5-dados-de-cartao.mjs';
import { issueNote, seedScenario } from './f6-cenario.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const backendDir = join(root, 'backend');
// E2E_F6_BACKEND_DIST: outra pasta compilada, irmã de dist (para não disputar a compilação com outra tarefa na mesma cópia).
const distDir = process.env.E2E_F6_BACKEND_DIST ?? 'dist';
if (!/^dist[a-z0-9-]*$/u.test(distDir)) throw new Error('E2E_F6_BACKEND_DIST: use um nome de pasta como dist-f6');
const dist = (path) => pathToFileURL(join(backendDir, distDir, path)).href;
const backendRequire = createRequire(join(backendDir, 'package.json'));

export const F6_PORTS = Object.freeze({
  api: 3406, app: 4206, preview: 4207, stubHttps: 59685, stubHttp: 59686, control: 59687,
  focus: 4671, openNotas: 4681, tef: 4691, storage: 59683, mensagens: 4660,
});
/** Pasta da execução (fora do repositório): só o certificado TLS dos stubs e os certificados A1 SINTÉTICOS. */
export const F6_RUN_DIR = join(tmpdir(), 'dz23-f6-j2-execucao');
/** Identidades fiscais (CNPJ + chave do emissor) registradas no simulador ao subir; cada empresa nova pega a próxima. */
const FISCAL_POOL_SIZE = 180; // a rodada completa passa nas duas larguras com a mesma pilha
/** Relógio fixo do plano da F6 (seção 5). */
export const F6_NOW = '2026-12-21T11:00:00.000Z';

const API_ORIGIN = `http://localhost:${F6_PORTS.api}`;
const APP_ORIGIN = `http://localhost:${F6_PORTS.app}`;

/** Pessoas possíveis. `preset` troca o perfil do vínculo por um perfil pronto que nenhum papel de empresa dá. */
export const F6_USERS = {
  dono: { name: 'Dona F6', tenantRole: 'tenant_owner', companyRole: 'company_owner' },
  comprador: { name: 'Comprador F6', tenantRole: 'operator', companyRole: 'operator', preset: 'comprador' },
  operador: { name: 'Operador de caixa F6', tenantRole: 'operator', companyRole: 'operator', preset: 'operador_caixa' },
  operador2: { name: 'Segunda operadora F6', tenantRole: 'operator', companyRole: 'operator', preset: 'operador_caixa' },
  tecnico: { name: 'Lucas Tecnico F6', tenantRole: 'operator', companyRole: 'operator', preset: 'tecnico' },
  tecnico2: { name: 'Bruno Tecnico F6', tenantRole: 'operator', companyRole: 'operator', preset: 'tecnico' },
  estoquista: { name: 'Estoquista F6', tenantRole: 'operator', companyRole: 'operator', preset: 'estoquista' },
  leitor: { name: 'Leitora F6', tenantRole: 'operator', companyRole: 'viewer' },
  financeiro: { name: 'Financeiro F6', tenantRole: 'operator', companyRole: 'financial' },
  vendedor: { name: 'Vendedor F6', tenantRole: 'operator', companyRole: 'sales' },
  // O perfil personalizado destas pessoas é criado e atribuído pelo teste, com a sessão da dona (rotas de perfis).
  ana: { name: 'Ana Vendedora F6', tenantRole: 'operator', companyRole: 'sales' },
  parcial: { name: 'Financeiro CC1 F6', tenantRole: 'operator', companyRole: 'financial' },
  conferente: { name: 'Conferente F6', tenantRole: 'operator', companyRole: 'operator' },
};

function log(event, data = {}) {
  process.stdout.write(`${JSON.stringify({ event, ...data })}\n`);
}

function requireDatabaseEnv() {
  const names = ['DATABASE_URL', 'DATABASE_MIGRATION_URL', 'DATABASE_SCHEDULER_URL'];
  const missing = names.filter((name) => !process.env[name]?.trim());
  if (missing.length) throw new Error(`faltam ${missing.join(', ')} (banco descartável do teste; ver evidencias/F06/J2/README.md)`);
  for (const name of names) {
    const host = new URL(process.env[name]).hostname;
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) throw new Error(`${name} não é local`);
    const database = decodeURIComponent(new URL(process.env[name]).pathname.replace(/^\//u, ''));
    if (!/^(dz23_f6_[a-z0-9_]+|[a-z0-9_]+_e2e)$/u.test(database)) throw new Error(`${name} aponta para "${database}", que não é um banco descartável de teste (use dz23_f6_* ou *_e2e)`);
  }
  return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

/** CNPJ com os dois dígitos verificadores (base de 12 dígitos). */
export function cnpjWithCheckDigits(base12) {
  const digits = base12.split('').map(Number);
  const dv = (weights) => {
    const sum = weights.reduce((total, weight, index) => total + weight * digits[index], 0);
    const rest = sum % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  digits.push(dv([5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]));
  digits.push(dv([6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]));
  return digits.join('');
}

/** Certificado A1 SINTÉTICO (PKCS#12) do e-CNPJ: o CN termina em ":CNPJ" (DOC-ICP-04), validade de 2 anos. */
function createA1Certificate(dir, name, cnpj, password) {
  const key = join(dir, `${cnpj}-key.pem`);
  const cert = join(dir, `${cnpj}-cert.pem`);
  const pfx = join(dir, `${cnpj}.pfx`);
  const openssl = findOpenssl();
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '730', '-keyout', key, '-out', cert,
    '-subj', `/C=BR/O=ICP-Brasil SINTETICO/CN=${name}:${cnpj}`], { stdio: 'ignore' });
  execFileSync(openssl, ['pkcs12', '-export', '-inkey', key, '-in', cert, '-out', pfx, '-passout', `pass:${password}`,
    '-keypbe', 'AES-256-CBC', '-certpbe', 'AES-256-CBC', '-macalg', 'sha256'], { stdio: 'ignore' });
  rmSync(key, { force: true });
  return pfx;
}

/** Planos do billing (uma vez, como dz23_migrator). */
async function seedPlans(env) {
  const [billingModule, { ConfigService }, { DatabaseService }] = await Promise.all([
    import(dist('api/src/billing/index.js')),
    import(dist('api/src/config/config.service.js')),
    import(dist('api/src/database/index.js')),
  ]);
  const migratorConfig = ConfigService.fromEnv({ ...env, DATABASE_URL: env.DATABASE_MIGRATION_URL });
  const migratorDatabase = new DatabaseService(migratorConfig);
  try {
    const { repository } = await new billingModule.BillingRepositoryFactory(migratorConfig, migratorDatabase).create();
    await new billingModule.SeedBillingPlansUseCase(repository, migratorConfig.env).execute();
  } finally {
    await migratorDatabase.shutdown();
  }
}

/** Uma empresa e as pessoas pedidas, pelo seed do projeto; devolve ids e as senhas desta execução. */
async function seedCompany(env, { key, name, users }) {
  const [{ seedTestCompanies, generateSeedPassword }, auth, billingModule, provisioningModule, { ConfigService }, { DatabaseService }] = await Promise.all([
    import(dist('scripts/seed-empresas-teste.js')),
    import(dist('api/src/auth/index.js')),
    import(dist('api/src/billing/index.js')),
    import(dist('api/src/billing/provisioning/index.js')),
    import(dist('api/src/config/config.service.js')),
    import(dist('api/src/database/index.js')),
  ]);
  const slug = `f6j2-${key}`.toLowerCase().replace(/[^a-z0-9-]/gu, '-').slice(0, 60);
  const company = {
    key, tenantSlug: slug, companySlug: slug, name, planCode: 'enterprise',
    users: users.map((userKey) => ({
      key: `${key}:${userKey}`, email: `${slug}-${userKey}@f6-aceite.test`, name: F6_USERS[userKey].name,
      tenantRole: F6_USERS[userKey].tenantRole, companyRole: F6_USERS[userKey].companyRole,
    })),
  };
  const passwords = Object.fromEntries(company.users.map((user) => [user.key, generateSeedPassword()]));
  const config = ConfigService.fromEnv(env);
  const database = new DatabaseService(config);
  const credentials = new auth.CredentialsService(new auth.CredentialRepositoryFactory(config, database));
  try {
    const { repository: billing } = await new billingModule.BillingRepositoryFactory(config, database).create();
    const provisioning = new provisioningModule.DrizzleBillingProvisioningRepository(database);
    await seedTestCompanies({ provisioning, credentials, billing, passwords, companies: [company] });
    const tenant = await provisioning.findTenantBySlug(company.tenantSlug);
    const companyRow = await provisioning.findCompanyBySlug(tenant.id, company.companySlug);
    return {
      tenantId: tenant.id, companyId: companyRow.id,
      users: Object.fromEntries(company.users.map((user) => [user.key.split(':')[1], { email: user.email, name: user.name, password: passwords[user.key] }])),
    };
  } finally {
    await credentials.shutdown().catch(() => undefined);
    await database.shutdown().catch(() => undefined);
  }
}

/** Perfis prontos que nenhum papel de empresa dá: troca o perfil do vínculo pelo migrador (como na F4-J2). */
async function assignPresetProfiles(env, company, users) {
  const { Client } = backendRequire('pg');
  const client = new Client({ connectionString: env.DATABASE_MIGRATION_URL });
  await client.connect();
  try {
    for (const userKey of users) {
      company.users[userKey].id = (await client.query('SELECT id::text AS id FROM public.users WHERE lower(email) = lower($1)', [company.users[userKey].email])).rows[0].id;
      const preset = F6_USERS[userKey].preset;
      if (!preset) continue;
      const result = await client.query(`UPDATE public.company_memberships AS membership
           SET access_profile_id = profile.id
          FROM public.access_profiles AS profile, public.users AS person
         WHERE membership.tenant_id = $1 AND membership.company_id = $2 AND membership.user_id = person.id::text AND lower(person.email) = lower($3)
           AND profile.tenant_id = membership.tenant_id AND profile.company_id = membership.company_id AND profile.is_system AND profile.preset_key = $4`,
      [company.tenantId, company.companyId, company.users[userKey].email, preset]);
      if (result.rowCount !== 1) throw new Error(`perfil ${preset} não aplicado em ${userKey}`);
    }
  } finally {
    await client.end();
  }
}

/** Catálogo tributário e tabelas fiscais de referência, pelos MESMOS scripts do projeto (como dz23_migrator). */
async function loadFiscalCatalogs(env) {
  for (const script of [`${distDir}/scripts/importar-regras-fiscais.js`, `${distDir}/scripts/importar-tabelas-fiscais.js`]) {
    const code = await new Promise((resolveRun) => {
      const child = spawn(process.execPath, [script], { cwd: backendDir, env: { ...env, DATABASE_URL: env.DATABASE_MIGRATION_URL }, stdio: ['ignore', 'ignore', 'pipe'] });
      const errors = [];
      child.stderr.on('data', (chunk) => errors.push(String(chunk)));
      child.on('exit', (exit) => {
        if (exit !== 0) process.stderr.write(`[catalogo] ${script}: ${errors.join('').slice(-800)}\n`);
        resolveRun(exit);
      });
    });
    if (code !== 0) throw new Error(`carga fiscal falhou: ${script}`);
  }
  log('catalogo.ready');
}

const MINIO_IMAGE = 'dz23/minio:RELEASE.2025-09-07T16-13-09Z';
const MINIO_CONTAINER = 'dz23-f6-j2-minio';
const BUCKET = 'dz23-storage';
async function startObjectStorage() {
  const accessKey = `f6j2${secret().slice(0, 16)}`;
  const secretKey = secret().slice(0, 40);
  assertLocalDockerImage(MINIO_IMAGE);
  execFileSync('docker', ['rm', '-f', MINIO_CONTAINER], { stdio: 'ignore' });
  execFileSync('docker', ['run', '-d', '--rm', '--pull', 'never', '--name', MINIO_CONTAINER, '-p', `127.0.0.1:${F6_PORTS.storage}:9000`,
    '-e', `MINIO_ROOT_USER=${accessKey}`, '-e', `MINIO_ROOT_PASSWORD=${secretKey}`, MINIO_IMAGE, 'server', '/data'], { stdio: 'ignore' });
  const endpoint = `http://127.0.0.1:${F6_PORTS.storage}`;
  if (!(await waitHttp(`${endpoint}/minio/health/live`, 60_000))) throw new Error('armazenamento local (MinIO) não subiu');
  const { S3Client, CreateBucketCommand, PutObjectCommand } = backendRequire('@aws-sdk/client-s3');
  const client = new S3Client({ endpoint, region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId: accessKey, secretAccessKey: secretKey } });
  await client.send(new CreateBucketCommand({ Bucket: BUCKET }));
  log('armazenamento.ready', { porta: F6_PORTS.storage });
  return {
    env: {
      STORAGE_PROVIDER: 'minio', STORAGE_INTERNAL_URL: endpoint, MINIO_INTERNAL_ENDPOINT: endpoint, MINIO_ENDPOINT: endpoint,
      MINIO_BUCKET_DZ23_STORAGE: BUCKET, MINIO_ACCESS_KEY: accessKey, MINIO_SECRET_KEY: secretKey, MINIO_USE_SSL: 'false',
    },
    put: (key, body, contentType) => client.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: body, ContentType: contentType })),
    stop: () => { try { execFileSync('docker', ['rm', '-f', MINIO_CONTAINER], { stdio: 'ignore' }); } catch { /* já parado */ } },
  };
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

/** Saída dos workers desta execução (só para as conferências de segredo e de dado de cartão; nunca impressa). */
const workerLog = [];

const WORKER_SCRIPTS = new Set(['worker:operacoes', 'worker:fiscal', 'worker:financeiro', 'worker:relatorios', 'worker:contratos']);

/** O mesmo processo de `npm --prefix backend run <worker>`, mas da compilação DESTA execução (os scripts do npm apontam para `dist`), com o relógio fixo só nele. */
function runWorker(env, { now, job, tenantId, companyId, force, script }) {
  const nodeOptions = [
    ...(now ? [`--import=${pathToFileURL(join(here, 'relogio-falso.mjs')).href}`] : []),
    `--import=${pathToFileURL(join(here, 'backend-network-guard.mjs')).href}`,
  ].join(' ');
  const [, main] = /^node dist\/(\S+)$/u.exec(backendRequire('./package.json').scripts[script] ?? '') ?? [];
  if (!main) throw new Error(`script ${script} fora do formato esperado`);
  const args = [join(distDir, main), '--once', ...(job ? [`--job=${job}`] : []), `--tenant=${tenantId}`, `--company=${companyId}`, ...(force ? ['--force'] : [])];
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, args, {
      cwd: backendDir,
      env: { ...env, NODE_OPTIONS: nodeOptions, ...(now ? { E2E_FAKE_NOW: now } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const lines = [];
    const record = (chunk) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        lines.push(line);
        workerLog.push(line);
      }
    };
    child.stdout.on('data', record);
    child.stderr.on('data', record);
    child.on('exit', (code) => {
      const ticks = lines.filter((line) => line.startsWith('{')).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
      resolveRun({ code, ticks, tail: code === 0 ? [] : lines.slice(-20) });
    });
  });
}

/** Leitura (ou escrita pontual do teste) no banco com o escopo da empresa (papel dz23_app, RLS por empresa). */
async function scoped(env, company, statements, { readOnly }) {
  const { Client } = backendRequire('pg');
  const client = new Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  try {
    await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', '', true)",
      [company.tenantId, company.companyId]);
    const results = [];
    for (const [query, params] of statements) results.push((await client.query(query, params ?? [])).rows);
    await client.query(readOnly ? 'ROLLBACK' : 'COMMIT');
    return results;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

async function startSimulators({ focusToken, tenants }) {
  const [focus, openNotas, tef] = await Promise.all([
    import(dist('scripts/simuladores/focus-nfe-simulador.js')),
    import(dist('scripts/simuladores/open-notas-simulador.js')),
    import(dist('scripts/simuladores/tef-simulador.js')),
  ]);
  return {
    focus: await focus.startFocusNfeSimulator({ port: F6_PORTS.focus, token: focusToken, slowDelayMs: 0 }),
    openNotas: await openNotas.startOpenNotasSimulator({ port: F6_PORTS.openNotas, tenants, slowDelayMs: 0 }),
    // `slowMs` curto: a regra "…04" (atraso) não é usada; a "…03" (incerta) derruba a conexão na hora.
    tef: await tef.startTefSimulator({ port: F6_PORTS.tef, host: '127.0.0.1', slowMs: 2_000 }),
  };
}

function startControlServer({ env, simulators, storage, logLines, fiscalPool, backend }) {
  const companies = new Map();
  let nextIdentity = 0;
  const companyOf = (key) => {
    const company = companies.get(key);
    if (!company) throw Object.assign(new Error(`empresa desconhecida: ${key}`), { status: 400 });
    return company;
  };
  const checkNow = (now) => {
    if (now !== undefined && (typeof now !== 'string' || Number.isNaN(Date.parse(now)))) throw Object.assign(new Error('now (ISO) inválido'), { status: 400 });
  };
  const checkJob = (job) => {
    if (job !== undefined && (typeof job !== 'string' || !/^[a-z0-9-]{3,60}$/u.test(job))) throw Object.assign(new Error('job inválido'), { status: 400 });
  };
  const certDir = join(F6_RUN_DIR, 'certificados');
  mkdirSync(certDir, { recursive: true, mode: 0o700 });
  const routes = {
    /** Empresa nova (com as pessoas pedidas) e a próxima identidade fiscal do lote; as senhas só voltam para o teste. */
    'POST /empresa': async (body) => {
      const key = String(body.key ?? '');
      if (!/^[a-z0-9-]{3,48}$/u.test(key)) throw Object.assign(new Error('key inválida'), { status: 400 });
      if (companies.has(key)) throw Object.assign(new Error(`empresa ${key} já existe nesta execução`), { status: 409 });
      const users = Array.isArray(body.users) ? body.users.map(String) : [];
      if (!users.includes('dono') || users.some((user) => !F6_USERS[user])) throw Object.assign(new Error('users inválido (precisa de dono)'), { status: 400 });
      const identity = fiscalPool[nextIdentity];
      if (!identity) throw Object.assign(new Error('lote de identidades fiscais esgotado: suba a pilha de novo'), { status: 409 });
      nextIdentity += 1;
      const name = `Empresa F6 ${key} SINTETICO`;
      const seeded = await seedCompany(env, { key, name, users });
      await assignPresetProfiles(env, seeded, users);
      const certificatePath = createA1Certificate(certDir, 'EMPRESA F6 SINTETICO', identity.cnpj, identity.certificatePassword);
      const company = { key, name, ...seeded, ...identity, certificatePath };
      companies.set(key, company);
      log('empresa.ready', { key, usuarios: users.length });
      return company;
    },
    'POST /worker': async (body) => {
      const company = companyOf(body.company);
      if (!WORKER_SCRIPTS.has(body.script)) throw Object.assign(new Error('script de worker não permitido'), { status: 400 });
      checkJob(body.job);
      checkNow(body.now);
      // Só o worker fiscal tem rotinas que leem o log contábil por cursor.
      if (body.script === 'worker:fiscal') await esperarSemEscritaAberta({ Client: backendRequire('pg').Client, connectionString: env.DATABASE_URL });
      return runWorker(env, { now: body.now, job: body.job, tenantId: company.tenantId, companyId: company.companyId, force: body.force === true, script: body.script });
    },
    /** Semeio SINTETICO direto no banco, no escopo da empresa (só o que a tela não precisa provar). */
    'POST /semear': async (body) => ({ results: await scoped(env, companyOf(body.company), body.statements, { readOnly: false }) }),
    /** nota emitida SINTETICA (simulação, autorizada em `at`) no estabelecimento dado, gravada pelos repositórios do próprio servidor. */
    'POST /nota-emitida': async (body) => {
      const company = companyOf(body.company);
      const [{ ConfigService }, { DatabaseService }] = await Promise.all([import(dist('api/src/config/config.service.js')), import(dist('api/src/database/index.js'))]);
      const database = new DatabaseService(ConfigService.fromEnv(env));
      try {
        const { id } = await issueNote({ database, dist, scope: { tenantId: company.tenantId, companyId: company.companyId }, establishmentId: body.establishmentId, partyId: body.partyId,
          factDate: String(body.factDate), at: String(body.at), accessKey: String(body.accessKey) });
        return { id };
      } finally {
        await database.shutdown().catch(() => undefined);
      }
    },    /** Cenário fechado do plano (seção 5), gravado pelos serviços do próprio servidor: ver `f6-cenario.mjs`. */
    'POST /cenario': async (body) => seedScenario({ env, dist, backendRequire, company: companyOf(body.company), part: String(body.parte ?? ''), options: { conta: body.conta === undefined ? null : body.conta } }),
    /** Reinicia SÓ a API com outro relógio (`now` ISO) ou com o relógio real (`now` nulo). */
    'POST /relogio': async (body) => {
      if (body.now !== null) checkNow(body.now);
      return backend.restart(body.now ?? null);
    },
    /** Derruba as conexões da API com o banco DESTE teste (cada login só alcança as próprias). Devolve quantas caíram e o processo da API. */
    'POST /derrubar-conexoes': async () => {
      const { Client } = backendRequire('pg');
      let dropped = 0;
      for (const url of new Set([env.DATABASE_URL, env.DATABASE_SCHEDULER_URL])) {
        const client = new Client({ connectionString: url });
        await client.connect();
        try {
          await client.query('SET ROLE NONE');
          const { rows } = await client.query(`SELECT pg_terminate_backend(pid) AS ok FROM pg_stat_activity
            WHERE datname = current_database() AND usename = session_user AND pid <> pg_backend_pid()`);
          dropped += rows.filter((row) => row.ok).length;
        } finally {
          await client.end();
        }
      }
      return { dropped, pid: backend.pid() };
    },
    'POST /emails': async () => ({ emails: simulators.mensagens.requests.filter((r) => r.path === '/emails').map((r) => ({ to: r.json?.to, subject: r.json?.subject, text: r.json?.text })) }),
    'POST /log': async (body) => ({ lines: logLines().filter((line) => line.includes(String(body.busca))).slice(-20) }),
    'POST /consulta': async (body) => {
      const query = String(body.query ?? '');
      if (!/^\s*(select|with)\b/iu.test(query) || /;\s*\S/u.test(query)) throw Object.assign(new Error('só uma consulta SELECT'), { status: 400 });
      const [rows] = await scoped(env, companyOf(body.company), [[query, body.params]], { readOnly: true });
      return { rows };
    },
    /**
     * Nota de entrada (NF-e de compra) recebida pela empresa, como a captura da F4 deixaria quando o emissor está em PRODUÇÃO: o
     * simulador só produz notas de simulação (tpAmb 2), que a entrada por XML recusa de propósito (PURCHASE_XML_HOMOLOGATION).
     * Grava a nota (autorizada, com ciência), o arquivo `xml_recebido` e o XML SINTÉTICO no armazenamento local.
     */
    'POST /nota-recebida': async (body) => {
      const company = companyOf(body.company);
      const xml = String(body.xml ?? '');
      const accessKey = String(body.accessKey ?? '');
      if (!/^\d{44}$/u.test(accessKey) || !xml.includes(accessKey) || !xml.includes('SINTETICO')) throw Object.assign(new Error('nota SINTETICA inválida'), { status: 400 });
      const { createHash, randomUUID } = await import('node:crypto');
      const bytes = Buffer.from(xml, 'utf8');
      const sha = createHash('sha256').update(bytes).digest('hex');
      const id = randomUUID();
      const competence = String(body.issuedAt).slice(0, 7);
      const objectKey = `fiscal/${company.tenantId}/${company.companyId}/${competence}/${accessKey}-xml_recebido-${sha.slice(0, 16)}.xml`;
      await storage.put(objectKey, bytes, 'application/xml');
      await scoped(env, company, [
        [`INSERT INTO public.fiscal_received_documents (id, tenant_id, company_id, establishment_id, provider_id, environment, model, access_key, issuer_cnpj,
            issuer_name, recipient_cnpj, total_cents, issued_at, provider_status, payload_kind, manifestation_status, xml_downloaded, created_by)
          SELECT $1::uuid, $2::uuid, $3::uuid, establishment.id, 'open_notas_br', 'producao', 'nfe', $4::text, $5::text, $6::text, establishment.cnpj, $7::bigint,
                 $8::timestamptz, 'autorizada', 'completo', 'ciencia', true, 'teste:f6-j2'
            FROM public.company_establishments AS establishment
           WHERE establishment.tenant_id = $2::text AND establishment.company_id = $3::text AND ($9::text IS NULL OR establishment.id::text = $9::text)
           ORDER BY establishment.created_at, establishment.id LIMIT 1`,
        [id, company.tenantId, company.companyId, accessKey, String(body.issuerCnpj), String(body.issuerName), Number(body.totalCents), String(body.issuedAt), body.establishmentId ?? null]],
        [`INSERT INTO public.fiscal_document_files (id, tenant_id, company_id, received_id, kind, source, environment, establishment_id, competence, object_key, content_type,
            size_bytes, sha256, retention_class, retention_policy_version, created_by)
          SELECT $1::uuid, received.tenant_id, received.company_id, received.id, 'xml_recebido', 'open_notas_br', 'producao', received.establishment_id, $3::text, $4::text,
                 'application/xml', $5::int, $6::text, 'nota_fiscal', 1, 'teste:f6-j2'
            FROM public.fiscal_received_documents AS received WHERE received.id = $2::uuid`,
        [randomUUID(), id, competence, objectKey, bytes.byteLength, sha]],
      ], { readOnly: false });
      const [[row]] = await scoped(env, company, [['SELECT id FROM public.fiscal_received_documents WHERE id = $1', [id]]], { readOnly: true });
      if (!row) throw Object.assign(new Error('a empresa não tem estabelecimento fiscal: cadastre pela tela antes'), { status: 409 });
      return { id };
    },
    /** Pedidos que chegaram à maquininha simulada para esta empresa (o corpo só tem valor, forma e parcelas). */
    'POST /tef/pedidos': async () => ({ requests: simulators.tef.requests.map((request) => ({ method: request.method, path: request.path, body: request.body })) }),
    /** Passo 6: segredos da empresa nos logs da API e dos workers? Só os NOMES. */
    'POST /segredos-no-log': async (body) => {
      const company = companyOf(body.company);
      const secrets = { ...Object.fromEntries(Object.entries(company.users).map(([key, value]) => [`senha:${key}`, value.password])),
        chaveEmissor: company.openNotasKey, senhaCertificado: company.certificatePassword, csc: company.cscCode };
      const text = [...logLines(), ...workerLog].join('\n');
      return { linhas: logLines().length + workerLog.length, encontrados: Object.entries(secrets).filter(([, value]) => typeof value === 'string' && value.length >= 6 && text.includes(value)).map(([key]) => key) };
    },
    /** Passo 6: dado de cartão (número que passa no Luhn, CVV, trilha) nos logs da API, dos workers e nos pedidos à maquininha? */
    'POST /cartao-no-log': async () => {
      const text = [...logLines(), ...workerLog, ...simulators.tef.requests.map((request) => JSON.stringify(request.body ?? {}))].join('\n');
      // Cada achado volta com o trecho ANTERIOR mascarado (todo dígito vira #): diz de onde veio sem expor o número achado.
      return { linhas: logLines().length + workerLog.length, achados: cardDataFindings(text).map((finding) => ({ ...finding, antes: text.slice(Math.max(0, finding.index - 60), finding.index).replace(/\d/gu, '#') })) };
    },
  };
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/health') return json(response, 200, { ok: true });
      const handler = routes[`${request.method} ${url.pathname}`];
      if (!handler) return json(response, 404, { error: 'rota desconhecida' });
      const body = request.method === 'POST' ? JSON.parse((await readBody(request)) || '{}') : {};
      return json(response, 200, await handler(body));
    })().catch((error) => {
      process.stderr.write(`[controle] ${error instanceof Error ? error.message : String(error)}\n`);
      if (!response.headersSent) json(response, error?.status ?? 500, { error: error instanceof Error ? error.message.slice(0, 300) : 'erro interno' });
    });
  });
  return new Promise((resolveListen) => server.listen(F6_PORTS.control, '127.0.0.1', () => resolveListen(server)));
}

/** Mesma origem para o app e para `/api` (como o proxy de produção). */
function startAppProxy() {
  const server = createServer((request, response) => {
    const toApi = (request.url ?? '/').startsWith('/api/');
    const upstream = httpRequest({
      host: toApi ? '127.0.0.1' : 'localhost',
      port: toApi ? F6_PORTS.api : F6_PORTS.preview,
      path: request.url,
      method: request.method,
      headers: { ...request.headers, host: toApi ? `127.0.0.1:${F6_PORTS.api}` : `localhost:${F6_PORTS.preview}` },
    }, (res) => {
      response.writeHead(res.statusCode ?? 502, res.headers);
      res.pipe(response);
    });
    upstream.on('error', () => {
      if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('app ainda subindo');
    });
    request.pipe(upstream);
  });
  return new Promise((resolveListen) => server.listen(F6_PORTS.app, 'localhost', () => resolveListen(server)));
}

/** A API de verdade, com o relógio pedido; reinicia sem derrubar o resto da pilha. */
function createBackend(env, lines) {
  let child = null;
  let expected = false;
  let crashed = () => undefined;
  const record = (chunk) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      lines.push(line);
      if (lines.length > 20000) lines.shift();
      if (/E2E_NETWORK_BLOCKED|"level":(50|60)/u.test(line)) process.stderr.write(`[api] ${line.slice(0, 2000)}\n`);
    }
  };
  const start = async (now) => {
    expected = false;
    child = spawn(process.execPath, [...(now ? ['--import', pathToFileURL(join(here, 'relogio-falso.mjs')).href] : []),
      '--import', pathToFileURL(join(here, 'backend-network-guard.mjs')).href, `${distDir}/api/src/main.js`], {
      cwd: backendDir, env: { ...env, ...(now ? { E2E_FAKE_NOW: now } : {}) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', record);
    child.stderr.on('data', record);
    child.on('exit', (code) => { if (!expected) crashed(code); });
    if (!(await waitHttp(`http://127.0.0.1:${F6_PORTS.api}/api/health`, 90_000))) {
      expected = true;
      child.kill();
      throw new Error(`backend não subiu: ${lines.slice(-5).join(' | ').slice(0, 1500)}`);
    }
    log('api.relogio', { now: now ?? 'real' });
    return { now };
  };
  const stop = () => new Promise((resolveStop) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) { resolveStop(); return; }
    expected = true;
    child.once('exit', () => resolveStop());
    child.kill();
  });
  return { start, stop, pid: () => (child && child.exitCode === null && child.signalCode === null ? child.pid : null), restart: async (now) => { await stop(); return start(now); }, onCrash: (handler) => { crashed = handler; } };
}

/**
 * Recusa compilação velha: API e rotinas agendadas saem da MESMA pasta (`distDir`), e ela tem de ser mais nova que todo o código do
 * servidor. Sem isto, o teste passaria provando uma versão anterior.
 */
function assertFreshBuild() {
  const compiled = join(backendDir, distDir, 'api', 'src', 'scheduler', 'reports.main.js');
  const builtAt = statSync(compiled, { throwIfNoEntry: false })?.mtimeMs;
  if (!builtAt) throw new Error(`backend/${distDir} não está compilada`);
  for (const folder of ['api', 'shared', 'workers', 'scripts']) {
    const base = join(backendDir, folder);
    if (!statSync(base, { throwIfNoEntry: false })) continue;
    for (const file of readdirSync(base, { recursive: true })) {
      if (!String(file).endsWith('.ts')) continue;
      if (statSync(join(base, String(file))).mtimeMs > builtAt) throw new Error(`backend/${distDir} é mais velha que backend/${folder}/${file}: compile de novo`);
    }
  }
}

export async function startF6Stack() {
  assertFreshBuild();
  const database = requireDatabaseEnv();
  createPrivateRunDir(F6_RUN_DIR);
  const tlsDir = join(F6_RUN_DIR, 'tls');
  mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
  const tls = createTestCertificate(tlsDir);

  // Lote de identidades fiscais SINTÉTICAS (CNPJ válido com o carimbo da execução, chave do emissor, senha do certificado, CSC).
  const stamp = String(Date.now() % 1_000_000).padStart(6, '0');
  const fiscalPool = Array.from({ length: FISCAL_POOL_SIZE }, (_, index) => ({
    cnpj: cnpjWithCheckDigits(`${stamp.slice(0, 4)}${String(index + 10).padStart(2, '0')}${stamp.slice(4)}0001`.slice(0, 12)),
    openNotasKey: `onb-${secret().slice(0, 40)}`,
    certificatePassword: secret().slice(0, 24),
    cscCode: secret().slice(0, 36).toUpperCase(),
  }));
  const focusToken = `focus-${secret().slice(0, 40)}`;

  const stubs = await startProviderStubs({
    httpsPort: F6_PORTS.stubHttps,
    httpPort: F6_PORTS.stubHttp,
    paidDays: 1_095, // o worker roda com o relógio adiantado: a assinatura precisa cobrir essas datas
    key: tls.key,
    cert: tls.cert,
    apiBaseUrl: `http://127.0.0.1:${F6_PORTS.api}`,
    stripeWebhookSecret: `whsec_${secret()}`,
  });
  const simulators = await startSimulators({
    focusToken,
    tenants: fiscalPool.map((identity, index) => ({ apiKey: identity.openNotasKey, cnpj: identity.cnpj, name: `Empresa F6 ${index} SINTETICO` })),
  });
  log('simuladores.ready', { openNotas: F6_PORTS.openNotas, tef: F6_PORTS.tef });
  const { startMessagesSimulator } = await import(dist('scripts/simuladores/mensagens-simulador.js'));
  simulators.mensagens = await startMessagesSimulator({ port: F6_PORTS.mensagens });
  const storage = await startObjectStorage();

  const env = {
    ...readExampleEnv(),
    ...database,
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    PORT: String(F6_PORTS.api),
    LOG_LEVEL: 'info',
    RATE_LIMIT_WINDOW: '10 seconds',
    // Um navegador só (127.0.0.1) recarregando as telas a cada passo (como na F4-M9): o limite em si não é o que estes specs provam.
    RATE_LIMIT_MAX: '900',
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
    CNPJ_LOOKUP_BASE_URL: `https://127.0.0.1:${F6_PORTS.stubHttps}${CNPJ_BASE_PATH}`,
    CNPJ_LOOKUP_ALLOW_LOOPBACK: 'true',
    FISCAL_SIMULATOR: 'on',
    FOCUS_NFE_SIMULATOR_URL: `http://127.0.0.1:${F6_PORTS.focus}`,
    OPEN_NOTAS_BR_MODE: 'simulador',
    OPEN_NOTAS_BR_BASE_URL: `http://127.0.0.1:${F6_PORTS.openNotas}`,
    // TEF: só o simulador local (o env recusa fora de loopback e em produção). Os workers recebem o mesmo env.
    TEF_PROVIDER: 'simulador',
    REPORTS_EMAIL_PROVIDER: 'simulador', MESSAGES_SIMULATOR_URL: `http://127.0.0.1:${F6_PORTS.mensagens}`,
    TEF_SIMULATOR_URL: `http://127.0.0.1:${F6_PORTS.tef}`,
    ...storage.env,
    NODE_EXTRA_CA_CERTS: tls.certPath,
    E2E_PROVIDER_STUB_HTTPS_PORT: String(F6_PORTS.stubHttps),
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
  };

  await loadFiscalCatalogs(env);
  await seedPlans(env);

  const lines = [];
  const backend = createBackend(env, lines);
  backend.onCrash((code) => {
    log('api.exit', { code });
    process.exit(code || 1);
  });
  await backend.start(process.env.E2E_BACKEND_NOW ?? F6_NOW);
  const control = await startControlServer({ env, simulators, storage, logLines: () => lines, fiscalPool, backend });
  const proxy = await startAppProxy();
  log('api.ready', { url: API_ORIGIN, app: APP_ORIGIN, control: F6_PORTS.control });

  const shutdown = async () => {
    await backend.stop();
    await new Promise((r) => control.close(r));
    await new Promise((r) => proxy.close(r));
    await stubs.close().catch(() => undefined);
    for (const simulator of Object.values(simulators)) await simulator.close().catch(() => undefined);
    storage.stop();
    rmSync(F6_RUN_DIR, { recursive: true, force: true });
  };
  backend.onCrash((code) => {
    log('api.exit', { code });
    void shutdown().finally(() => process.exit(code ?? 1));
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void shutdown().finally(() => process.exit(0)));
  return { shutdown };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await startF6Stack();
}
