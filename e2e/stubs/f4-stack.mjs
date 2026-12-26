// F4-J2 — pilha local do critério de pronto da F4 (notas fiscais e Reforma) — reaproveitável pela M9.
//
// Roda como `webServer` do playwright.f4.config.ts. Tudo em 127.0.0.1, nada simulado dentro do app:
//   - simuladores fiscais do próprio backend (backend/dist/scripts/simuladores), os mesmos do `npm run simulador:*`:
//     Focus NFe na 4670 (FISCAL_SIMULATOR=on, a ponte/reserva) e open_notas_br na 4680 (OPEN_NOTAS_BR_MODE=simulador,
//     o emissor padrão — DEC-69), com um "tenant" do open_notas_br por empresa (chave desta execução + CNPJ da empresa);
//   - stubs da F1 (Stripe/Resend do cadastro e base de CNPJ), exigidos pela guarda de rede do backend;
//   - backend REAL (`node --import backend-network-guard.mjs dist/api/src/main.js`, NODE_ENV=development) contra o
//     banco descartável de DATABASE_URL / DATABASE_MIGRATION_URL / DATABASE_SCHEDULER_URL (só dz23_f*_* ou *_e2e);
//   - "porta do app" (localhost:4198): a mesma origem serve o app (`vite preview` em 4199) e repassa `/api/*`;
//   - empresas de teste pelo seed do projeto (`seedTestCompanies`): uma por spec e projeto, cada uma com o seu CNPJ
//     SINTÉTICO válido, o certificado A1 de teste (PKCS#12 com "NOME:CNPJ" no CN, senha desta execução) e as pessoas
//     de que o spec precisa (o "Comprador" recebe o perfil pronto `comprador`, que nenhum papel de empresa dá);
//   - porta de controle só do teste (127.0.0.1): worker fiscal e do financeiro (relógio adiantado/fixo só no processo
//     do worker), regras de teste dos simuladores por referência (QUEDA, REJ…), contagem do que chegou ao emissor e
//     leituras no banco com o escopo da empresa (papel dz23_app, RLS).
// Senhas, chaves e certificados são desta execução, gerados agora; ficam na pasta temporária do sistema (fora do
// repositório), arquivo 0600, apagada ao encerrar. Nada é impresso.
//
// M9 (CT-e/MDF-e/NFCom/NFGás/DC-e) reaproveita: acrescente a entrada em F4_SPECS (spec → pessoas) e use os helpers de
// `e2e/helpers/f4-aceite.ts` (login, configuração fiscal pela tela, controle).
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CNPJ_BASE_PATH, registerCnpjFixture } from './cnpj-stub.mjs';
import { createTestCertificate, findOpenssl, readExampleEnv, secret, waitHttp } from './first-use-stack.mjs';
import { startProviderStubs } from './provider-stubs.mjs';
import { esperarSemEscritaAberta } from './esperar-sem-escrita.mjs';
import { assertLocalDockerImage, createPrivateRunDir, writePrivateFile } from '../../scripts/lib/f4-pilha-guardas.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const backendDir = join(root, 'backend');
const dist = (path) => pathToFileURL(join(backendDir, 'dist', path)).href;
const backendRequire = createRequire(join(backendDir, 'package.json'));

export const F4_PORTS = Object.freeze({
  api: 3404, app: 4198, preview: 4199, stubHttps: 59573, stubHttp: 59574, control: 59586,
  // Portas padrão dos simuladores fiscais (plano F4: Focus 4670, open_notas_br/NFS-e Nacional 4680).
  focus: 4670, openNotas: 4680, storage: 59590,
  // F4-M9: parceiro de cobrança (boleto) da F3 — a NFGas exige a linha digitável da cobrança do ciclo (gFat/codBarras).
  partner: 59591,
});
/** Pasta da execução (fora do repositório). O config e os specs calculam o mesmo caminho. */
export const F4_RUN_DIR = join(tmpdir(), 'dz23-f4-j2-execucao');
export const F4_RUN_FILE = join(F4_RUN_DIR, 'execucao.json');

const API_ORIGIN = `http://localhost:${F4_PORTS.api}`;
const APP_ORIGIN = `http://localhost:${F4_PORTS.app}`;

export const F4_PROJECTS = ['chromium', 'mobile-chromium'];
/** Pessoas possíveis. `preset` força um perfil pronto que nenhum papel de empresa dá (o Comprador). */
const USERS = {
  dono: { name: 'Dona F4', tenantRole: 'tenant_owner', companyRole: 'company_owner' },
  vendedor: { name: 'Vendedor F4', tenantRole: 'operator', companyRole: 'sales' },
  contador: { name: 'Contador F4', tenantRole: 'operator', companyRole: 'accountant' },
  // O papel da empresa precisa poder gravar (operator): o perfil Comprador é que limita o que ele vê e faz.
  comprador: { name: 'Comprador F4', tenantRole: 'operator', companyRole: 'operator', preset: 'comprador' },
};
/** Uma empresa por spec e projeto; cada spec só com as pessoas de que precisa (o seed é lento por pessoa). */
export const F4_SPECS = {
  venda: ['dono'],
  idempotencia: ['dono'],
  nfse: ['dono'],
  // Passo 3: a "empresa piloto" do município Y (NFS-e Nacional), com a matriz em outro município.
  nfsey: ['dono'],
  recebidas: ['dono'],
  reforma: ['dono'],
  acesso: ['dono', 'vendedor', 'contador', 'comprador'],
  // F4-M9 (modelos adicionais): uma empresa por spec e projeto, como as da J2, SEM ramo: o próprio teste faz o cadastro inicial dela pela tela
  // (/onboarding) com o CNPJ desta entrada, que a base de CNPJ falsa responde com o CNAE do ramo (M9_CNAE): transportadora C, telecom D,
  // gás E e loja virtual F. `semmotor` fica sem ramo.
  transporte: ['dono'],
  telecom: ['dono'],
  gas: ['dono'],
  lojavirtual: ['dono'],
  semmotor: ['dono'],
};

/**
 * F4-M9: CNAE (base de CNPJ falsa, formato da BrasilAPI) de cada empresa que o teste cadastra pela tela. O ramo e o subtipo saem da
 * tabela CNAE → ramo do projeto (`backend/shared/src/cnae-branch-table.ts`): 4930 transporte de carga, 61 telecomunicações,
 * 3520 gás canalizado, 4791 loja virtual. Endereço sintético na UF de cada uma.
 */
export const M9_CNAE = {
  transporte: { name: 'TRANSPORTADORA C SINTETICO LTDA', code: 4930202, description: 'Transporte rodoviário de carga, exceto produtos perigosos e mudanças, intermunicipal, interestadual e internacional', city: 'GOIANIA', ibge: 5208707, uf: 'GO', cep: '74003010' },
  telecom: { name: 'TELECOM D SINTETICO LTDA', code: 6110803, description: 'Serviços de comunicação multimídia - SCM', city: 'SAO PAULO', ibge: 3550308, uf: 'SP', cep: '01310100' },
  gas: { name: 'GAS CANALIZADO E SINTETICO LTDA', code: 3520402, description: 'Distribuição de combustíveis gasosos por redes urbanas', city: 'SAO PAULO', ibge: 3550308, uf: 'SP', cep: '01310100' },
  lojavirtual: { name: 'LOJA VIRTUAL F SINTETICO LTDA', code: 4791000, description: 'Comércio varejista pela internet (SINTETICO)', city: 'SAO PAULO', ibge: 3550308, uf: 'SP', cep: '01310100' },
};

function log(event, data = {}) {
  process.stdout.write(`${JSON.stringify({ event, ...data })}\n`);
}

function requireDatabaseEnv() {
  const names = ['DATABASE_URL', 'DATABASE_MIGRATION_URL', 'DATABASE_SCHEDULER_URL'];
  const missing = names.filter((name) => !process.env[name]?.trim());
  if (missing.length) throw new Error(`faltam ${missing.join(', ')} (banco descartável do teste; ver evidencias/F04/J2/README.md)`);
  for (const name of names) {
    const host = new URL(process.env[name]).hostname;
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) throw new Error(`${name} não é local`);
    // Só banco reservado para teste (dz23_f<n>_* ou *_e2e); um banco local de desenvolvimento com dados não serve.
    const database = decodeURIComponent(new URL(process.env[name]).pathname.replace(/^\//u, ''));
    if (!/^(dz23_f\d+_[a-z0-9_]+|[a-z0-9_]+_e2e)$/u.test(database)) throw new Error(`${name} aponta para "${database}", que não é um banco descartável de teste (use dz23_f4_* ou *_e2e)`);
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

/** Cria as empresas e as pessoas pelo seed do projeto; devolve o que os specs precisam (com as senhas desta execução). */
async function seedCompanies(env, runTag, plan) {
  const [{ seedTestCompanies, generateSeedPassword }, auth, billingModule, provisioningModule, { ConfigService }, { DatabaseService }] = await Promise.all([
    import(dist('scripts/seed-empresas-teste.js')),
    import(dist('api/src/auth/index.js')),
    import(dist('api/src/billing/index.js')),
    import(dist('api/src/billing/provisioning/index.js')),
    import(dist('api/src/config/config.service.js')),
    import(dist('api/src/database/index.js')),
  ]);
  const companies = plan.map(({ key, spec, project, users }) => {
    const slug = `f4j2-${runTag}-${key}`;
    return {
      key,
      tenantSlug: slug,
      companySlug: slug,
      name: `Empresa F4 ${spec} ${project === 'chromium' ? 'desktop' : '390'} SINTETICO`,
      planCode: 'enterprise',
      users: users.map((userKey) => ({
        key: `${key}:${userKey}`,
        email: `f4j2-${runTag}-${key}-${userKey}@f4-aceite.test`,
        name: USERS[userKey].name,
        tenantRole: USERS[userKey].tenantRole,
        companyRole: USERS[userKey].companyRole,
      })),
    };
  });
  const passwords = Object.fromEntries(companies.flatMap((company) => company.users.map((user) => [user.key, generateSeedPassword()])));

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
    await seedTestCompanies({
      provisioning: new provisioningModule.DrizzleBillingProvisioningRepository(database),
      credentials,
      billing,
      passwords,
      companies,
    });
    const provisioning = new provisioningModule.DrizzleBillingProvisioningRepository(database);
    const out = {};
    for (const company of companies) {
      const tenant = await provisioning.findTenantBySlug(company.tenantSlug);
      const companyRow = await provisioning.findCompanyBySlug(tenant.id, company.companySlug);
      out[company.key] = {
        name: company.name,
        tenantId: tenant.id,
        companyId: companyRow.id,
        users: Object.fromEntries(company.users.map((user) => [user.key.split(':')[1], { email: user.email, name: user.name, password: passwords[user.key] }])),
      };
    }
    return out;
  } finally {
    await credentials.shutdown().catch(() => undefined);
    await database.shutdown().catch(() => undefined);
  }
}

/**
 * Catálogo tributário (nacionais.json + reforma.json, com os atos oficiais guardados) e tabelas fiscais de referência
 * (NCM, CEST, NBS, cClassTrib, IBGE…), pelos MESMOS scripts do projeto (`fiscal:regras:importar` e
 * `fiscal:tabelas:importar`), como dz23_migrator. Rodar de novo não duplica.
 */
async function loadFiscalCatalogs(env) {
  for (const script of ['dist/scripts/importar-regras-fiscais.js', 'dist/scripts/importar-tabelas-fiscais.js']) {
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

/**
 * Armazenamento de objetos LOCAL (XML e PDF das notas guardados pela rotina `arquivo-fiscal-pendente`): um MinIO só desta
 * execução, da imagem que o projeto já usa (`dz23/minio`, sem download), publicado só em 127.0.0.1, com credenciais desta
 * execução e o bucket criado pelo SDK S3 do backend. Removido ao encerrar.
 */
const MINIO_IMAGE = 'dz23/minio:RELEASE.2025-09-07T16-13-09Z';
const MINIO_CONTAINER = 'dz23-f4-j2-minio';
async function startObjectStorage() {
  const accessKey = `f4j2${secret().slice(0, 16)}`;
  const secretKey = secret().slice(0, 40);
  // FIX-O13 (item 13): a imagem tem de estar no Docker local; nunca baixar da rede (nem em silêncio pelo `docker run`).
  assertLocalDockerImage(MINIO_IMAGE);
  execFileSync('docker', ['rm', '-f', MINIO_CONTAINER], { stdio: 'ignore' });
  execFileSync('docker', ['run', '-d', '--rm', '--pull', 'never', '--name', MINIO_CONTAINER, '-p', `127.0.0.1:${F4_PORTS.storage}:9000`,
    '-e', `MINIO_ROOT_USER=${accessKey}`, '-e', `MINIO_ROOT_PASSWORD=${secretKey}`, MINIO_IMAGE, 'server', '/data'], { stdio: 'ignore' });
  const endpoint = `http://127.0.0.1:${F4_PORTS.storage}`;
  if (!(await waitHttp(`${endpoint}/minio/health/live`, 60_000))) throw new Error('armazenamento local (MinIO) não subiu');
  const { S3Client, CreateBucketCommand } = backendRequire('@aws-sdk/client-s3');
  const client = new S3Client({ endpoint, region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId: accessKey, secretAccessKey: secretKey } });
  await client.send(new CreateBucketCommand({ Bucket: 'dz23-storage' }));
  log('armazenamento.ready', { porta: F4_PORTS.storage });
  return {
    env: {
      STORAGE_PROVIDER: 'minio', STORAGE_INTERNAL_URL: endpoint, MINIO_INTERNAL_ENDPOINT: endpoint, MINIO_ENDPOINT: endpoint,
      MINIO_BUCKET_DZ23_STORAGE: 'dz23-storage', MINIO_ACCESS_KEY: accessKey, MINIO_SECRET_KEY: secretKey, MINIO_USE_SSL: 'false',
    },
    stop: () => { try { execFileSync('docker', ['rm', '-f', MINIO_CONTAINER], { stdio: 'ignore' }); } catch { /* já parado */ } },
  };
}

/** Perfis prontos que nenhum papel de empresa dá (o Comprador): troca o perfil do vínculo pelo migrador. */
async function assignPresetProfiles(env, companies, plan) {
  const { Client } = backendRequire('pg');
  const client = new Client({ connectionString: env.DATABASE_MIGRATION_URL });
  await client.connect();
  try {
    for (const { key, users } of plan) {
      for (const userKey of users) {
        const preset = USERS[userKey].preset;
        if (!preset) continue;
        const company = companies[key];
        const result = await client.query(`UPDATE public.company_memberships AS membership
             SET access_profile_id = profile.id
            FROM public.access_profiles AS profile, public.users AS person
           WHERE membership.tenant_id = $1 AND membership.company_id = $2 AND membership.user_id = person.id::text AND lower(person.email) = lower($3)
             AND profile.tenant_id = membership.tenant_id AND profile.company_id = membership.company_id AND profile.is_system AND profile.preset_key = $4`,
        [company.tenantId, company.companyId, company.users[userKey].email, preset]);
        if (result.rowCount !== 1) throw new Error(`perfil ${preset} não aplicado em ${key}:${userKey}`);
      }
    }
  } finally {
    await client.end();
  }
}

/**
 * F4-M9: as empresas que o teste cadastra pela tela (`/onboarding`) precisam do pedido de cadastro que a assinatura real deixa
 * (`billing_onboarding_requests`, concluído): sem ele o fim do cadastro inicial recusa (OPERATIONAL_ONBOARDING_NOT_FOUND). O seed
 * da pilha pula a assinatura; aqui fica o registro dela, SINTÉTICO, como se a dona tivesse assinado e criado a senha.
 */
async function recordSignupForScreenOnboarding(env, companies, plan) {
  const { Client } = backendRequire('pg');
  const client = new Client({ connectionString: env.DATABASE_MIGRATION_URL });
  await client.connect();
  try {
    for (const { key, spec } of plan) {
      if (!M9_CNAE[spec]) continue;
      const company = companies[key];
      const owner = company.users.dono;
      const person = await client.query('SELECT id::text AS id FROM public.users WHERE lower(email) = lower($1)', [owner.email]);
      // FIX-O15 (auditoria da M9, item 9): sem exatamente um usuário com o e-mail da dona, o cadastro concluído ficaria sem dono.
      if (person.rowCount !== 1) throw new Error(`cadastro inicial da empresa ${key}: esperado 1 usuário dona com o e-mail da pilha, achados ${person.rowCount}`);
      await client.query(`INSERT INTO public.billing_onboarding_requests (id, checkout_session_id, owner_email, owner_name, company_name, tenant_slug, company_slug,
          plan_code, interval, status, tenant_id, company_id, user_id, metadata)
        VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $5, 'enterprise', 'monthly', 'completed', $6, $7, $8, '{"origem":"pilha-f4-m9-SINTETICO"}'::jsonb)`,
      [`cs_test_f4m9_${company.companyId}`, owner.email, owner.name, company.name, `f4m9-${company.companyId}`, company.tenantId, company.companyId, person.rows[0].id]);
    }
  } finally {
    await client.end();
  }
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

/** Saída dos workers desta execução (só para a conferência de segredos nos logs; nunca impressa). */
const workerLog = [];

/** `npm --prefix backend run <worker> -- --once --job=…` com o relógio adiantado/fixo só neste processo. */
function runWorker(env, { now, job, tenantId, companyId, force, script }) {
  const nodeOptions = [
    ...(now ? [`--import=${pathToFileURL(join(here, 'relogio-falso.mjs')).href}`] : []),
    `--import=${pathToFileURL(join(here, 'backend-network-guard.mjs')).href}`,
  ].join(' ');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const args = ['--prefix', 'backend', 'run', script, '--', '--once', ...(job ? [`--job=${job}`] : []), `--tenant=${tenantId}`, `--company=${companyId}`, ...(force ? ['--force'] : [])];
  return new Promise((resolveRun) => {
    const child = spawn(npm, args, {
      cwd: root,
      env: { ...env, NODE_OPTIONS: nodeOptions, ...(now ? { E2E_FAKE_NOW: now } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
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
      // Só as linhas JSON do worker (o log dele não leva nome, documento nem valor de cliente).
      const ticks = lines.filter((line) => line.startsWith('{')).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
      resolveRun({ code, ticks, tail: code === 0 ? [] : lines.slice(-20) });
    });
  });
}

/** Leitura no banco com o escopo da empresa (papel dz23_app, RLS por empresa). Só SELECT. */
async function scopedSelect(env, company, query, params) {
  if (!/^\s*(select|with)\b/iu.test(query) || /;\s*\S/u.test(query)) throw new Error('só uma consulta SELECT');
  const { Client } = backendRequire('pg');
  const client = new Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', '', true)",
      [company.tenantId, company.companyId]);
    const result = await client.query(query, params ?? []);
    await client.query('ROLLBACK');
    return result.rows;
  } finally {
    await client.end();
  }
}

async function startSimulators({ focusToken, tenants, partnerWebhook }) {
  const [focus, openNotas, partner] = await Promise.all([
    import(dist('scripts/simuladores/focus-nfe-simulador.js')),
    import(dist('scripts/simuladores/open-notas-simulador.js')),
    import(dist('scripts/simuladores/parceiro-simulador.js')),
  ]);
  return {
    focus: await focus.startFocusNfeSimulator({ port: F4_PORTS.focus, token: focusToken, slowDelayMs: 0 }),
    openNotas: await openNotas.startOpenNotasSimulator({ port: F4_PORTS.openNotas, tenants, slowDelayMs: 0 }),
    partner: await partner.startPartnerSimulator({ port: F4_PORTS.partner, webhookToken: partnerWebhook, webhookUrl: `http://127.0.0.1:${F4_PORTS.api}/api/webhooks/payments/simulador`, slowDelayMs: 0 }),
  };
}

/** Pedidos que EMITEM no simulador (POST de documento novo), para provar que o reenvio não duplicou. */
function issueRequests(simulators, cnpj) {
  const focus = simulators.focus.requests.filter((request) => request.method === 'POST' && /^\/v2\/(nfe|nfce|nfse|nfsen)$/u.test(request.path)
    && JSON.stringify(request.body ?? {}).includes(cnpj));
  const openNotas = simulators.openNotas.requests.filter((request) => request.method === 'POST' && /^\/v2\/[a-z_]+\/documentos$/u.test(request.path)
    && JSON.stringify(request.body ?? {}).includes(cnpj));
  return {
    focus: focus.map((request) => ({ path: request.path, ref: request.query.ref ?? null })),
    openNotas: openNotas.map((request) => ({ path: request.path, ref: request.body?.referencia ?? null })),
  };
}

function startControlServer({ env, run, simulators, reference, logLines }) {
  const companyOf = (key) => {
    const company = run.companies[key];
    if (!company) throw Object.assign(new Error(`empresa desconhecida: ${key}`), { status: 400 });
    return company;
  };
  const checkNow = (now) => {
    if (now !== undefined && (typeof now !== 'string' || Number.isNaN(Date.parse(now)))) throw Object.assign(new Error('now (ISO) inválido'), { status: 400 });
  };
  const checkJob = (job) => {
    if (job !== undefined && (typeof job !== 'string' || !/^[a-z0-9-]{3,60}$/u.test(job))) throw Object.assign(new Error('job inválido'), { status: 400 });
  };
  const routes = {
    'POST /worker/fiscal': async (body) => {
      const company = companyOf(body.company);
      checkJob(body.job);
      checkNow(body.now);
      await esperarSemEscritaAberta({ Client: backendRequire('pg').Client, connectionString: env.DATABASE_URL });
      return runWorker(env, { now: body.now, job: body.job, tenantId: company.tenantId, companyId: company.companyId, force: body.force === true, script: 'worker:fiscal' });
    },
    'POST /worker/financeiro': async (body) => {
      const company = companyOf(body.company);
      checkJob(body.job);
      checkNow(body.now);
      return runWorker(env, { now: body.now, job: body.job, tenantId: company.tenantId, companyId: company.companyId, force: body.force === true, script: 'worker:financeiro' });
    },
    // F4-M9: worker de contratos da F2 (gera a venda e o título de cada competência = o ciclo da NFCom/NFGás), relógio adiantado.
    'POST /worker/contratos': async (body) => {
      const company = companyOf(body.company);
      checkNow(body.now);
      if (body.now === undefined) throw Object.assign(new Error('now (ISO) obrigatório'), { status: 400 });
      return runWorker(env, { now: body.now, tenantId: company.tenantId, companyId: company.companyId, script: 'worker:contratos' });
    },
    'POST /consulta': async (body) => ({ rows: await scopedSelect(env, companyOf(body.company), String(body.query ?? ''), body.params) }),
    /** Referência determinística da tentativa (a mesma do backend) e, se pedido, a regra de teste do simulador nela. */
    'POST /referencia': async (body) => {
      const company = companyOf(body.company);
      const ref = reference({ companyId: company.companyId, originKind: String(body.originKind), originId: String(body.originId),
        type: String(body.type), purpose: String(body.purpose ?? 'normal'), attempt: Number(body.attempt ?? 1) });
      if (body.rule) {
        if (body.provider === 'focus_nfe') simulators.focus.forceRule(ref, String(body.rule));
        else simulators.openNotas.forceRule(ref, String(body.rule));
      }
      return { reference: ref };
    },
    'POST /emissoes': async (body) => issueRequests(simulators, companyOf(body.company).cnpj),
    /** F4-FIX-O15 (ONB-T29): o simulador do emissor passa a declarar (ou não) o RNTRC no cofre do estabelecimento da empresa. */
    'POST /emissor/rntrc': async (body) => {
      if (typeof body.configurado !== 'boolean') throw Object.assign(new Error('configurado (boolean) obrigatório'), { status: 400 });
      simulators.openNotas.setRntrcConfigured(companyOf(body.company).cnpj, body.configurado);
      return { configurado: body.configurado };
    },
    /** Passo 6: algum segredo da empresa (senhas, chave do emissor, senha do certificado, CSC) ou da execução nos logs da API? Só os NOMES. */
    'POST /segredos-no-log': async (body) => {
      const company = companyOf(body.company);
      const secrets = { ...Object.fromEntries(Object.entries(company.users).map(([key, value]) => [`senha:${key}`, value.password])),
        chaveEmissor: company.openNotasKey, senhaCertificado: company.certificatePassword, csc: company.cscCode, tokenFocus: run.focusToken };
      const text = [...logLines(), ...workerLog].join('\n');
      return { linhas: logLines().length + workerLog.length, encontrados: Object.entries(secrets).filter(([, value]) => typeof value === 'string' && value.length >= 6 && text.includes(value)).map(([key]) => key) };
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
  return new Promise((resolveListen) => server.listen(F4_PORTS.control, '127.0.0.1', () => resolveListen(server)));
}

/** Mesma origem para o app e para `/api` (como o proxy de produção). */
function startAppProxy() {
  const server = createServer((request, response) => {
    const toApi = (request.url ?? '/').startsWith('/api/');
    const upstream = httpRequest({
      host: toApi ? '127.0.0.1' : 'localhost',
      port: toApi ? F4_PORTS.api : F4_PORTS.preview,
      path: request.url,
      method: request.method,
      headers: { ...request.headers, host: toApi ? `127.0.0.1:${F4_PORTS.api}` : `localhost:${F4_PORTS.preview}` },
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
  return new Promise((resolveListen) => server.listen(F4_PORTS.app, 'localhost', () => resolveListen(server)));
}

export async function startF4Stack() {
  const database = requireDatabaseEnv();
  // FIX-O13 (item 14): pasta da execução privada (0700) e recriada vazia; no Windows o modo POSIX não vale (fica no %TEMP% do
  // usuário, dentro do perfil dele, e é apagada a cada subida e pela limpeza).
  createPrivateRunDir(F4_RUN_DIR);
  // Dentro da pasta da execução: se o processo for morto sem o encerramento (Windows), a próxima subida apaga tudo.
  const tlsDir = join(F4_RUN_DIR, 'tls');
  mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
  const tls = createTestCertificate(tlsDir);
  const certDir = join(F4_RUN_DIR, 'certificados');
  mkdirSync(certDir, { recursive: true, mode: 0o700 });

  const runTag = Date.now().toString(36);
  // Empresas do plano: CNPJ SINTÉTICO válido por empresa (base com o carimbo da execução, para não repetir entre rodadas).
  const stamp = String(Date.now() % 1_000_000).padStart(6, '0');
  const plan = Object.entries(F4_SPECS).flatMap(([spec, users], specIndex) => F4_PROJECTS.map((project, projectIndex) => {
    const index = specIndex * F4_PROJECTS.length + projectIndex;
    return { key: `${spec}-${project}`, spec, project, users, cnpj: cnpjWithCheckDigits(`${stamp.slice(0, 4)}${String(index + 10).padStart(2, '0')}${stamp.slice(4)}0001`.slice(0, 12)) };
  }));
  const fiscal = Object.fromEntries(plan.map((item) => [item.key, {
    cnpj: item.cnpj,
    openNotasKey: `onb-${secret().slice(0, 40)}`,
    certificatePassword: secret().slice(0, 24),
    // CSC SINTÉTICO da NFC-e (36 caracteres, desta execução).
    cscCode: secret().slice(0, 36).toUpperCase(),
  }]));
  const focusToken = `focus-${secret().slice(0, 40)}`;
  const partnerWebhook = secret();
  // F4-M9: a base de CNPJ falsa conhece o CNPJ de cada empresa que o teste cadastra pela tela, com o CNAE do ramo.
  for (const item of plan) {
    const cnae = M9_CNAE[item.spec];
    if (!cnae) continue;
    registerCnpjFixture({
      cnpj: item.cnpj, razao_social: cnae.name, nome_fantasia: cnae.name.replace(/ LTDA$/u, ''), descricao_situacao_cadastral: 'ATIVA',
      data_inicio_atividade: '2021-02-01', cnae_fiscal: cnae.code, cnae_fiscal_descricao: cnae.description, cnaes_secundarios: [],
      natureza_juridica: 'Sociedade Empresária Limitada', opcao_pelo_simples: false, opcao_pelo_mei: false, logradouro: 'RUA SINTETICA',
      numero: '100', complemento: '', bairro: 'CENTRO', municipio: cnae.city, codigo_municipio_ibge: cnae.ibge, uf: cnae.uf, cep: cnae.cep,
      email: null, ddd_telefone_1: '6230000000',
    });
  }

  const stubs = await startProviderStubs({
    httpsPort: F4_PORTS.stubHttps,
    httpPort: F4_PORTS.stubHttp,
    paidDays: 1_095, // o worker roda com o relógio adiantado: a assinatura precisa cobrir essas datas
    key: tls.key,
    cert: tls.cert,
    apiBaseUrl: `http://127.0.0.1:${F4_PORTS.api}`,
    stripeWebhookSecret: `whsec_${secret()}`,
  });
  const simulators = await startSimulators({
    focusToken,
    partnerWebhook,
    // F4-M9 (ONB-181): só a loja virtual F está credenciada para a DC-e, no papel de emissão própria.
    // F4-FIX-O15 (ONB-T29): só a transportadora C declara o RNTRC do transportador no cofre (o CNPJ do estabelecimento = o da empresa).
    tenants: plan.map((item) => ({ apiKey: fiscal[item.key].openNotasKey, cnpj: item.cnpj, name: `Empresa F4 ${item.key} SINTETICO`,
      ...(item.spec === 'lojavirtual' ? { dcePapeis: ['emissao_propria'] } : {}),
      ...(item.spec === 'transporte' ? { rntrcConfigurado: [item.cnpj] } : {}) })),
  });
  log('simuladores.ready', { focus: F4_PORTS.focus, openNotas: F4_PORTS.openNotas });
  const storage = await startObjectStorage();

  const env = {
    ...readExampleEnv(),
    ...database,
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    PORT: String(F4_PORTS.api),
    LOG_LEVEL: 'info',
    RATE_LIMIT_WINDOW: '10 seconds',
    // F4-M9: um navegador só (127.0.0.1) recarregando a tela a cada passo — as listas de transporte pedem a nota e as ações de cada
    // linha — passava de 300 pedidos em 10 s (429 na prévia e no `/me`). O limite em si não é o que estes specs provam.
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
    CNPJ_LOOKUP_BASE_URL: `https://127.0.0.1:${F4_PORTS.stubHttps}${CNPJ_BASE_PATH}`,
    CNPJ_LOOKUP_ALLOW_LOOPBACK: 'true',
    // Fiscal: simuladores locais (o env recusa os dois em produção e fora de loopback).
    FISCAL_SIMULATOR: 'on',
    FOCUS_NFE_SIMULATOR_URL: `http://127.0.0.1:${F4_PORTS.focus}`,
    OPEN_NOTAS_BR_MODE: 'simulador',
    OPEN_NOTAS_BR_BASE_URL: `http://127.0.0.1:${F4_PORTS.openNotas}`,
    // F4-M9: boleto da cobrança do ciclo pelo parceiro simulado da F3 (o env recusa o simulador fora de loopback).
    PAYMENT_BOLETO_PROVIDER: 'simulador',
    PARTNER_SIMULATOR_URL: `http://127.0.0.1:${F4_PORTS.partner}`,
    PARTNER_WEBHOOK_SECRET: partnerWebhook,
    PARTNER_PLATFORM_KEY: '',
    // XML e PDF das notas: armazenamento local desta execução (só 127.0.0.1).
    ...storage.env,
    NODE_EXTRA_CA_CERTS: tls.certPath,
    E2E_PROVIDER_STUB_HTTPS_PORT: String(F4_PORTS.stubHttps),
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
  };

  await loadFiscalCatalogs(env);
  const seeded = await seedCompanies(env, runTag, plan);
  await assignPresetProfiles(env, seeded, plan);
  await recordSignupForScreenOnboarding(env, seeded, plan);
  const companies = {};
  for (const item of plan) {
    const company = seeded[item.key];
    const certificatePath = createA1Certificate(certDir, `EMPRESA F4 SINTETICO`, item.cnpj, fiscal[item.key].certificatePassword);
    companies[item.key] = { ...company, spec: item.spec, project: item.project, ...fiscal[item.key], certificatePath };
  }
  const run = {
    runTag, apiUrl: API_ORIGIN, appUrl: APP_ORIGIN, controlUrl: `http://127.0.0.1:${F4_PORTS.control}`,
    focusToken, companies,
  };
  writePrivateFile(F4_RUN_FILE, `${JSON.stringify(run, null, 2)}\n`); // FIX-O13 (item 14): 0600 onde o sistema suporta
  log('seed.ready', { companies: Object.keys(companies).length });

  const backend = spawn(process.execPath, ['--import', pathToFileURL(join(here, 'backend-network-guard.mjs')).href, 'dist/api/src/main.js'], {
    cwd: backendDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logFile = process.env.E2E_F4_API_LOG;
  const lines = [];
  const record = (chunk) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      lines.push(line);
      if (lines.length > 6000) lines.shift();
      if (/E2E_NETWORK_BLOCKED|"level":(50|60)/u.test(line)) process.stderr.write(`[api] ${line.slice(0, 2000)}\n`);
    }
    if (logFile) writeFileSync(logFile, `${lines.join('\n')}\n`);
  };
  backend.stdout.on('data', record);
  backend.stderr.on('data', record);

  if (!(await waitHttp(`http://127.0.0.1:${F4_PORTS.api}/api/health`, 90_000))) {
    backend.kill();
    throw new Error(`backend não subiu: ${lines.slice(-5).join(' | ').slice(0, 1500)}`);
  }
  const { fiscalReference } = await import(dist('api/src/fiscal/issuance/reference.js'));
  const control = await startControlServer({ env, run, simulators, reference: fiscalReference, logLines: () => lines });
  const proxy = await startAppProxy();
  log('api.ready', { url: API_ORIGIN, app: APP_ORIGIN, control: F4_PORTS.control });

  const shutdown = async () => {
    backend.kill();
    await new Promise((r) => control.close(r));
    await new Promise((r) => proxy.close(r));
    await stubs.close().catch(() => undefined);
    for (const simulator of Object.values(simulators)) await simulator.close().catch(() => undefined);
    storage.stop();
    rmSync(tlsDir, { recursive: true, force: true });
    rmSync(F4_RUN_DIR, { recursive: true, force: true });
  };
  backend.on('exit', (code) => {
    log('api.exit', { code });
    void shutdown().finally(() => process.exit(code ?? 1));
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void shutdown().finally(() => process.exit(0)));
  return { shutdown, readRun: () => JSON.parse(readFileSync(F4_RUN_FILE, 'utf8')) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await startF4Stack();
}
