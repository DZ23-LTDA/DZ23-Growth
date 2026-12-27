// F3-J2 — pilha local do critério de pronto da F3 (DRE/fluxo/saldo, conciliação, cobrança, lote, acesso, legado).
//
// Roda como `webServer` do playwright.f3.config.ts. Tudo em 127.0.0.1, nada simulado dentro do app:
//   - simuladores do próprio backend (backend/dist/scripts/simuladores), os mesmos do `npm run simulador:*`:
//     Open Finance (OPEN_FINANCE_PROVIDER=simulador), Pix do BCB (PAYMENT_PIX_PROVIDER=simulador), parceiro de
//     cobrança e lote (PAYMENT_BOLETO_PROVIDER / PAYMENT_BATCH_PROVIDER=simulador), Stripe Checkout do cartão
//     (PAYMENT_CARD_PROVIDER=simulador) e mensagens da régua (SMS_PROVIDER / WHATSAPP_DUNNING_PROVIDER /
//     DUNNING_EMAIL_PROVIDER=simulador);
//   - stubs da F1 (Stripe/Resend do cadastro e base de CNPJ), exigidos pela guarda de rede do backend;
//   - backend REAL (`node --import backend-network-guard.mjs dist/api/src/main.js`, NODE_ENV=development) contra o
//     banco descartável de DATABASE_URL / DATABASE_MIGRATION_URL / DATABASE_SCHEDULER_URL;
//   - "porta do app" (localhost:4188): a mesma origem serve o app (`vite preview` em 4189) e repassa `/api/*` ao
//     backend, como o proxy de produção — é para essa raiz (APP_PUBLIC_URL) que o PSP do Pix manda o aviso;
//   - empresas de teste pelo seed do projeto (`seedTestCompanies`): uma por spec e projeto;
//   - empresa do spec "legado": registros antigos do financeiro (inclusive no formato da ferramenta de agente)
//     gravados em workspace_records pelo migrador e copiados pela MESMA função da migração
//     (dz23_private.f3_sync_legacy_finance + f3_c3_write_report, passo 1 da 20261203001900);
//   - porta de controle só do teste (127.0.0.1): worker do financeiro com o relógio adiantado, ações "do outro
//     lado" nos simuladores (pagar boleto/Pix/cartão, autorizar mandato, executar/falhar pagamento, DDA,
//     linhas novas no Open Finance, reenviar aviso, aviso com assinatura errada), caixa de mensagens e consultas
//     de leitura no banco com o escopo da empresa (papel dz23_app, RLS).
// Senhas e segredos são desta execução, gerados agora; o arquivo da execução fica na pasta temporária do sistema
// (fora do repositório), com permissão 0600, e é apagado ao encerrar. Nada é impresso.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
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
const backendRequire = createRequire(join(backendDir, 'package.json'));

export const F3_PORTS = Object.freeze({
  api: 3402, app: 4188, preview: 4189, stubHttps: 59473, stubHttp: 59474,
  openFinance: 59481, pix: 59482, partner: 59483, stripe: 59484, messages: 59485, control: 59486, openFinanceProxy: 59487,
});
/** Pasta da execução (fora do repositório). O config e os specs calculam o mesmo caminho. */
export const F3_RUN_DIR = join(tmpdir(), 'dz23-f3-j2-execucao');
export const F3_RUN_FILE = join(F3_RUN_DIR, 'execucao.json');

const API_ORIGIN = `http://localhost:${F3_PORTS.api}`;
const APP_ORIGIN = `http://localhost:${F3_PORTS.app}`;

export const F3_PROJECTS = ['chromium', 'mobile-chromium'];
const USERS = {
  dono: { name: 'Dona F3', tenantRole: 'tenant_owner', companyRole: 'company_owner' },
  financeiro: { name: 'Financeiro F3', tenantRole: 'operator', companyRole: 'financial' },
  aprovador: { name: 'Aprovadora F3', tenantRole: 'operator', companyRole: 'company_admin' },
  vendedor: { name: 'Vendedor Um F3', tenantRole: 'operator', companyRole: 'sales' },
  vendedor2: { name: 'Vendedora Dois F3', tenantRole: 'operator', companyRole: 'sales' },
  contador: { name: 'Contador F3', tenantRole: 'operator', companyRole: 'accountant' },
  restrito: { name: 'Financeiro Restrito F3', tenantRole: 'operator', companyRole: 'financial' },
};
/** Uma empresa por spec e projeto; cada spec só com as pessoas de que precisa (o seed é lento por pessoa). */
export const F3_SPECS = {
  dre: ['dono'],
  conciliacao: ['dono'],
  cobranca: ['dono'],
  conferencia: ['dono'],
  lote: ['dono', 'financeiro', 'aprovador'],
  acesso: ['dono', 'vendedor', 'vendedor2', 'contador', 'restrito'],
  legado: ['dono'],
};

function log(event, data = {}) {
  process.stdout.write(`${JSON.stringify({ event, ...data })}\n`);
}

function requireDatabaseEnv() {
  const names = ['DATABASE_URL', 'DATABASE_MIGRATION_URL', 'DATABASE_SCHEDULER_URL'];
  const missing = names.filter((name) => !process.env[name]?.trim());
  if (missing.length) throw new Error(`faltam ${missing.join(', ')} (banco descartável do teste; ver evidencias/F03/J2/README.md)`);
  for (const name of names) {
    const host = new URL(process.env[name]).hostname;
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) throw new Error(`${name} não é local`);
    // Lote 19 (Codex): só banco reservado para teste (dz23_f3_* ou *_e2e); um banco local de desenvolvimento com dados não serve.
    const database = decodeURIComponent(new URL(process.env[name]).pathname.replace(/^\//u, ''));
    if (!/^(dz23_f\d+_[a-z0-9_]+|[a-z0-9_]+_e2e)$/u.test(database)) throw new Error(`${name} aponta para "${database}", que não é um banco descartável de teste (use dz23_f3_* ou *_e2e)`);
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
  for (const [spec, users] of Object.entries(F3_SPECS)) {
    for (const project of F3_PROJECTS) {
      const key = `${spec}-${project}`;
      const slug = `f3j2-${runTag}-${key}`;
      companies.push({
        key,
        tenantSlug: slug,
        companySlug: slug,
        name: `Empresa F3 ${spec} ${project === 'chromium' ? 'desktop' : '390'}`,
        planCode: 'enterprise',
        users: users.map((userKey) => ({
          key: `${key}:${userKey}`,
          email: `f3j2-${runTag}-${key}-${userKey}@f3-aceite.test`,
          name: USERS[userKey].name,
          tenantRole: USERS[userKey].tenantRole,
          companyRole: USERS[userKey].companyRole,
        })),
      });
    }
  }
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

/**
 * Registros ANTIGOS do financeiro (workspace_records) para a empresa do spec "legado": formatos do app antigo e
 * da ferramenta de agente, e três inválidos (valor não numérico, sem vencimento, zero). Gravados pelo migrador
 * (o banco recusa gravação do legado para os papéis de execução depois da 001900) e copiados para o razão pela
 * mesma função da migração, com o relatório "o que não migrou".
 */
export const LEGACY_RECORDS = [
  { key: 'app-receber', data: { direction: 'receber', customer: 'Cliente Antigo Legado', description: 'Consultoria antiga legado', amount: 321.45, dueAt: '2026-12-20', status: 'aberta' } },
  { key: 'app-pagar', data: { direction: 'pagar', customer: 'Fornecedor Antigo Legado', description: 'Conta de luz antiga legado', amountCents: 12_345, dueAt: '2026-12-22', status: 'aberta' } },
  { key: 'agente-receber', data: { recordType: 'receivable', customerName: 'Maria pelo agente legado', amount: 250.75, dueDate: '2026-12-30', description: 'Cobrança criada pelo agente legado', status: 'pending', source: 'agent_tool' } },
  { key: 'agente-pagar', data: { recordType: 'payable', customerName: 'Fornecedor X agente legado', amount: 99.9, dueDate: '2026-12-28', status: 'pending', source: 'agent_tool' } },
  { key: 'invalido-valor', data: { description: 'Valor estranho legado', amount: 'abc', dueAt: '2026-12-01' } },
  { key: 'invalido-sem-vencimento', data: { customerName: 'Sem data legado', description: 'Sem vencimento legado', amount: 10 } },
  { key: 'invalido-zero', data: { customer: 'Zerado legado', description: 'Valor zero legado', amount: 0, dueAt: '2026-12-01' } },
];

async function seedLegacy(env, companies) {
  const { Client } = backendRequire('pg');
  const { randomUUID } = await import('node:crypto');
  const client = new Client({ connectionString: env.DATABASE_MIGRATION_URL });
  await client.connect();
  const out = {};
  try {
    for (const project of F3_PROJECTS) {
      const company = companies[`legado-${project}`];
      const ids = {};
      await client.query('BEGIN');
      for (const record of LEGACY_RECORDS) {
        const id = randomUUID();
        ids[record.key] = id;
        await client.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at)
          VALUES ($1, $2, $3, 'finance', $4::jsonb, 'usuario-antigo', 'usuario-antigo', now() - interval '30 days', now() - interval '20 days')`,
        [id, company.tenantId, company.companyId, JSON.stringify(record.data)]);
      }
      const synced = await client.query('SELECT dz23_private.f3_sync_legacy_finance($1, $2) AS result', [company.tenantId, company.companyId]);
      await client.query('SELECT dz23_private.f3_c3_write_report($1, $2, $3::jsonb)', [company.tenantId, company.companyId, JSON.stringify(synced.rows[0].result)]);
      await client.query('COMMIT');
      out[project] = { ids, counts: synced.rows[0].result.counts ?? null, notMigrated: (synced.rows[0].result.notMigrated ?? []).length };
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
  return out;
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

/** `npm --prefix backend run worker:financeiro -- --once --job=…` com o relógio adiantado só neste processo. */
function runFinanceWorker(env, { now, job, tenantId, companyId, force, script = 'worker:financeiro' }) {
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

/** Leitura no banco com o escopo da empresa (papel dz23_app, RLS por empresa). Só SELECT. */
async function scopedSelect(env, company, query, params) {
  if (!/^\s*select\b/iu.test(query) || /;\s*\S/u.test(query)) throw new Error('só uma consulta SELECT');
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

/** POST cru (para reenviar um aviso exatamente como o provedor mandou, ou com a assinatura trocada). */
function postRaw(url, headers, body) {
  return new Promise((resolvePost, reject) => {
    const target = new URL(url);
    const req = httpRequest({ host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method: 'POST',
      headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolvePost({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8').slice(0, 500) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function startSimulators(secrets) {
  const [openFinance, pix, partner, stripe, messages] = await Promise.all([
    import(dist('scripts/simuladores/open-finance-simulador.js')),
    import(dist('scripts/simuladores/pix-bcb-simulador.js')),
    import(dist('scripts/simuladores/parceiro-simulador.js')),
    import(dist('scripts/simuladores/stripe-checkout-simulador.js')),
    import(dist('scripts/simuladores/mensagens-simulador.js')),
  ]);
  const { openFinanceWebhookPathToken } = await import(dist('api/src/banking/connections/connect-state.js'));
  const apiBase = `http://127.0.0.1:${F3_PORTS.api}`;
  return {
    openFinance: await openFinance.startOpenFinanceSimulator({
      port: F3_PORTS.openFinance,
      webhookSecret: secrets.openFinanceWebhook,
      webhookUrl: `${apiBase}/api/webhooks/open-finance/${openFinanceWebhookPathToken(secrets.openFinanceWebhook)}`,
      slowDelayMs: 0,
    }),
    pix: await pix.startPixBcbSimulator({ port: F3_PORTS.pix }),
    partner: await partner.startPartnerSimulator({
      port: F3_PORTS.partner,
      webhookToken: secrets.partnerWebhook,
      webhookUrl: `${apiBase}/api/webhooks/payments/simulador`,
      slowDelayMs: 0,
    }),
    stripe: await stripe.startStripeCheckoutSimulator({
      port: F3_PORTS.stripe,
      webhookSecret: secrets.stripeConnectWebhook,
      webhookUrl: `${apiBase}/api/webhooks/payments/stripe`,
    }),
    messages: await messages.startMessagesSimulator({ port: F3_PORTS.messages }),
  };
}

/**
 * Entre o backend e o simulador de Open Finance: repassa tudo, menos as leituras de uma autorização marcada como
 * vencida pelo teste, que recebem a mesma resposta do cenário "-expira" do simulador (409 consent_expired). É o
 * "banco venceu o consentimento depois de ligado" — o simulador só sabe vencer desde o primeiro acesso.
 */
function startOpenFinanceFaults(simulatorUrl) {
  const expired = new Set();
  const target = new URL(simulatorUrl);
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const item = /^\/v1\/items\/([^/]+)\/accounts$/u.exec(url.pathname)?.[1] ?? url.searchParams.get('item_id');
    if (item && expired.has(decodeURIComponent(item))) {
      request.resume();
      return json(response, 409, { code: 'consent_expired', message: 'Consentimento expirado no banco.' });
    }
    const upstream = httpRequest({ host: target.hostname, port: target.port, path: request.url, method: request.method, headers: request.headers }, (res) => {
      // O simulador escreve a própria origem nos links (connect-links, authorize): passam a apontar para cá.
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8').split(target.origin).join(`http://127.0.0.1:${F3_PORTS.openFinanceProxy}`);
        const headers = { ...res.headers, 'content-length': String(Buffer.byteLength(body)) };
        if (typeof headers.location === 'string') headers.location = headers.location.split(target.origin).join(`http://127.0.0.1:${F3_PORTS.openFinanceProxy}`);
        response.writeHead(res.statusCode ?? 502, headers);
        response.end(body);
      });
    });
    upstream.on('error', () => json(response, 502, { code: 'proxy', message: 'simulador fora' }));
    request.pipe(upstream);
  });
  return new Promise((resolveListen) => server.listen(F3_PORTS.openFinanceProxy, '127.0.0.1', () => resolveListen({ server, expired })));
}

function startControlServer({ env, run, simulators, openFinanceFaults }) {
  const companyOf = (key) => {
    const company = run.companies[key];
    if (!company) throw Object.assign(new Error(`empresa desconhecida: ${key}`), { status: 400 });
    return company;
  };
  const routes = {
    'POST /worker/financeiro': async (body) => {
      const company = companyOf(body.company);
      if (typeof body.job !== 'string' || !/^[a-z0-9-]{3,60}$/u.test(body.job)) throw Object.assign(new Error('job inválido'), { status: 400 });
      if (body.now !== undefined && (typeof body.now !== 'string' || Number.isNaN(Date.parse(body.now)))) throw Object.assign(new Error('now (ISO) inválido'), { status: 400 });
      return runFinanceWorker(env, { now: body.now, job: body.job, tenantId: company.tenantId, companyId: company.companyId, force: body.force === true });
    },
    // Worker de contratos da F2 (gera a venda e o título de cada competência), com o relógio adiantado.
    'POST /worker/contratos': async (body) => {
      const company = companyOf(body.company);
      if (typeof body.now !== 'string' || Number.isNaN(Date.parse(body.now))) throw Object.assign(new Error('now (ISO) obrigatório'), { status: 400 });
      return runFinanceWorker(env, { now: body.now, tenantId: company.tenantId, companyId: company.companyId, script: 'worker:contratos' });
    },
    'POST /consulta': async (body) => ({ rows: await scopedSelect(env, companyOf(body.company), String(body.query ?? ''), body.params) }),
    'POST /parceiro/pagar': async (body) => {
      const delivery = await simulators.partner.payBoleto(String(body.id), body.feeCents ? { feeCents: Number(body.feeCents) } : undefined);
      return { delivered: true, bytes: delivery.body.length };
    },
    'POST /parceiro/executar': async (body) => ({ delivered: (await simulators.partner.executePayment(String(body.id))).body.length > 0 }),
    'POST /parceiro/falhar': async (body) => ({ delivered: (await simulators.partner.failPayment(String(body.id))).body.length > 0 }),
    'POST /parceiro/dda': async (body) => ({ boletos: simulators.partner.createDdaBoletos({ cnpj: String(body.cnpj), quantity: Number(body.quantity ?? 2), ...(body.since ? { since: String(body.since) } : {}) }) }),
    'POST /parceiro/linha': async (body) => ({ linha: simulators.partner.sampleLinhaDigitavel({ amountCents: Number(body.amountCents), dueDate: String(body.dueDate) }) }),
    'POST /parceiro/conta-a-pagar': async (body) => ({ bill: simulators.partner.billByReference(String(body.reference)) }),
    // O pedido de gerar que estava atrasado chega ao parceiro: nasce outra cobrança, com a mesma referência (o parceiro não reconhece pedido repetido).
    // `segunda`: a que está gravada veio da segunda tentativa, e esta é a da primeira.
    'POST /parceiro/pedido-atrasado': async (body) => {
      const sent = simulators.partner.requests.filter((request) => request.method === 'POST' && request.path === '/v3/payments' && JSON.stringify(request.body).includes(String(body.reference))).at(-1);
      if (!sent) throw Object.assign(new Error('nenhum pedido com esta referência'), { status: 409 });
      const answer = await fetch(`http://127.0.0.1:${F3_PORTS.partner}/v3/payments`, { method: 'POST', headers: { 'content-type': 'application/json', access_token: sent.headers.access_token },
        body: typeof sent.body === 'string' ? sent.body : JSON.stringify(sent.body) });
      if (body.segunda) {
        const { Client } = backendRequire('pg');
        const client = new Client({ connectionString: env.DATABASE_MIGRATION_URL });
        await client.connect();
        try { await client.query("UPDATE public.outside_sends SET attempts = 2 WHERE record_id = $1 AND kind = 'cobranca_gerar'", [body.reference]); } finally { await client.end(); }
      }
      return { id: (await answer.json()).id };
    },
    // O servidor caiu com o pedido a caminho, há 3 minutos: a cobrança volta ao ponto em que a vez foi pega, e no parceiro ela ainda não existe.
    'POST /cobranca/pedido-sem-resposta': async (body) => {
      const { Client } = backendRequire('pg');
      const company = companyOf(body.company);
      const client = new Client({ connectionString: env.DATABASE_MIGRATION_URL });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [company.tenantId, company.companyId]);
        const { rows: [charge] } = await client.query('SELECT provider_charge_id FROM public.fin_charges WHERE id = $1 AND tenant_id = $2 AND company_id = $3', [body.id, company.tenantId, company.companyId]);
        const sent = simulators.partner.requests.filter((request) => request.method === 'POST' && request.path === '/v3/payments').at(-1);
        await fetch(`http://127.0.0.1:${F3_PORTS.partner}/v3/payments/${encodeURIComponent(charge.provider_charge_id)}`, { method: 'DELETE', headers: { access_token: sent.headers.access_token } });
        await client.query('ALTER TABLE public.fin_charges DISABLE TRIGGER USER');
        await client.query(`UPDATE public.fin_charges SET status = 'criando', provider_charge_id = NULL, txid = NULL, pix_copia_cola = NULL, linha_digitavel = NULL, barcode = NULL, checkout_url = NULL,
          attempted_at = now() - interval '3 minutes' WHERE id = $1`, [body.id]);
        await client.query('ALTER TABLE public.fin_charges ENABLE TRIGGER USER');
        await client.query(`UPDATE public.outside_sends SET state = 'enviando', attempts = 1, lease_token = gen_random_uuid(), lease_until = now() - interval '1 minute', finished_at = NULL, result_code = NULL
          WHERE record_id = $1 AND kind = 'cobranca_gerar'`, [body.id]);
        await client.query('COMMIT');
        return { ok: true };
      } finally { await client.end(); }
    },
    // Reenvia o ÚLTIMO aviso do parceiro como veio (repetido) ou com o token trocado (assinatura errada).
    'POST /parceiro/reenviar': async (body) => {
      const last = simulators.partner.deliveries.at(-1);
      if (!last) throw Object.assign(new Error('nenhum aviso ainda'), { status: 409 });
      const headers = { ...last.headers, ...(body.assinaturaErrada ? { 'asaas-access-token': `errado-${secret().slice(0, 16)}` } : {}) };
      return postRaw(`http://127.0.0.1:${F3_PORTS.api}/api/webhooks/payments/simulador`, headers, last.body);
    },
    'POST /pix/pagar': async (body) => simulators.pix.pay(String(body.txid)),
    'POST /pix/autorizar': async (body) => simulators.pix.authorizeMandate(String(body.idRec)),
    'POST /stripe/pagar': async (body) => {
      const response = await fetch(`http://127.0.0.1:${F3_PORTS.stripe}/__sim/sessions/${encodeURIComponent(String(body.sessionId))}/pagar`, { method: 'POST' });
      return { status: response.status, body: (await response.text()).slice(0, 300) };
    },
    'GET /mensagens': async () => ({
      email: simulators.messages.sent.email.length, sms: simulators.messages.sent.sms.length, whatsapp: simulators.messages.sent.whatsapp.length,
    }),
    'POST /open-finance/expirar': async (body) => {
      openFinanceFaults.expired.add(String(body.itemId));
      return { expired: [...openFinanceFaults.expired].length };
    },
    'POST /open-finance/transacoes': async (body) => simulators.openFinance.addTransactions(String(body.itemId), String(body.accountId), body.transactions ?? []),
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
  return new Promise((resolveListen) => server.listen(F3_PORTS.control, '127.0.0.1', () => resolveListen(server)));
}

/** Mesma origem para o app e para `/api` (como o proxy de produção): o aviso do Pix chega em APP_PUBLIC_URL/api/... */
function startAppProxy() {
  const server = createServer((request, response) => {
    const toApi = (request.url ?? '/').startsWith('/api/');
    const upstream = httpRequest({
      host: toApi ? '127.0.0.1' : 'localhost',
      port: toApi ? F3_PORTS.api : F3_PORTS.preview,
      path: request.url,
      method: request.method,
      headers: { ...request.headers, host: toApi ? `127.0.0.1:${F3_PORTS.api}` : `localhost:${F3_PORTS.preview}` },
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
  return new Promise((resolveListen) => server.listen(F3_PORTS.app, 'localhost', () => resolveListen(server)));
}

export async function startF3Stack() {
  const database = requireDatabaseEnv();
  rmSync(F3_RUN_DIR, { recursive: true, force: true });
  mkdirSync(F3_RUN_DIR, { recursive: true });
  const tlsDir = mkdtempSync(join(tmpdir(), 'dz23-f3-j2-tls-'));
  const tls = createTestCertificate(tlsDir);

  const stubs = await startProviderStubs({
    httpsPort: F3_PORTS.stubHttps,
    httpPort: F3_PORTS.stubHttp,
    key: tls.key,
    cert: tls.cert,
    apiBaseUrl: `http://127.0.0.1:${F3_PORTS.api}`,
    stripeWebhookSecret: `whsec_${secret()}`,
  });
  const secrets = { openFinanceWebhook: secret(), partnerWebhook: secret(), stripeConnectWebhook: `whsec_${secret()}` };
  const simulators = await startSimulators(secrets);
  // Os ids de autorização do simulador de Open Finance são sequenciais (sim-<banco>-1, -2…) e o banco recusa a mesma
  // autorização em duas conexões. A rodada oficial usa banco recém-criado; para depurar contra um banco já usado,
  // E2E_F3_OF_BURN=<n> gasta n ids antes (só depuração).
  for (let index = 0; index < Number(process.env.E2E_F3_OF_BURN ?? 0); index += 1) {
    await fetch(`${simulators.openFinance.url}/__sim/items`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bank: 'banco-simulado' }) });
  }
  const openFinanceFaults = await startOpenFinanceFaults(simulators.openFinance.url);
  log('simuladores.ready', { openFinance: F3_PORTS.openFinance, pix: F3_PORTS.pix, parceiro: F3_PORTS.partner, stripe: F3_PORTS.stripe, mensagens: F3_PORTS.messages });

  const env = {
    ...readExampleEnv(),
    ...database,
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    PORT: String(F3_PORTS.api),
    LOG_LEVEL: 'info',
    // Mesmo motivo da F2-J2 (defeito 2 de lá): muitas aberturas pelo endereço, do mesmo IP. O teto continua.
    RATE_LIMIT_WINDOW: '10 seconds',
    // JUNCAO-W7: com os avisos da F5 e da F6 cada recarga pede mais; o spec do fluxo passava de 300 em 10 s (medido: até 385). Igual à F4 e à F5.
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
    INTERNAL_SERVICE_TOKEN: secret(),
    SECRET_ROTATION_FINGERPRINT_KEY: secret(),
    OMNICHANNEL_WORKER_SERVICE_TOKEN: secret(),
    AUDIT_IP_SALT: secret(),
    STRIPE_SECRET_KEY: `sk_test_${secret()}`,
    STRIPE_WEBHOOK_SECRET: `whsec_${secret()}`,
    STRIPE_CONNECT_WEBHOOK_SECRET: secrets.stripeConnectWebhook,
    RESEND_API_KEY: `re_test_${secret()}`,
    GOOGLE_AUTH_CLIENT_ID: '',
    GOOGLE_CLIENT_ID: '',
    CNPJ_LOOKUP_BASE_URL: `https://127.0.0.1:${F3_PORTS.stubHttps}${CNPJ_BASE_PATH}`,
    CNPJ_LOOKUP_ALLOW_LOOPBACK: 'true',
    // Simuladores locais da F3 (o env recusa todos em produção e fora de loopback).
    OPEN_FINANCE_PROVIDER: 'simulador',
    OPEN_FINANCE_API_BASE_URL: `http://127.0.0.1:${F3_PORTS.openFinanceProxy}`,
    OPEN_FINANCE_CLIENT_ID: '',
    OPEN_FINANCE_CLIENT_SECRET: '',
    OPEN_FINANCE_WEBHOOK_SECRET: secrets.openFinanceWebhook,
    OPEN_FINANCE_REDIRECT_URL: '',
    PAYMENT_PIX_PROVIDER: 'simulador',
    PIX_SIMULATOR_URL: `http://127.0.0.1:${F3_PORTS.pix}`,
    PAYMENT_BOLETO_PROVIDER: 'simulador',
    PAYMENT_BATCH_PROVIDER: 'simulador',
    PARTNER_SIMULATOR_URL: `http://127.0.0.1:${F3_PORTS.partner}`,
    PARTNER_WEBHOOK_SECRET: secrets.partnerWebhook,
    PARTNER_PLATFORM_KEY: '',
    PAYMENT_CARD_PROVIDER: 'simulador',
    STRIPE_CARD_SIMULATOR_URL: `http://127.0.0.1:${F3_PORTS.stripe}`,
    SMS_PROVIDER: 'simulador',
    WHATSAPP_DUNNING_PROVIDER: 'simulador',
    DUNNING_EMAIL_PROVIDER: 'simulador',
    MESSAGES_SIMULATOR_URL: `http://127.0.0.1:${F3_PORTS.messages}`,
    NODE_EXTRA_CA_CERTS: tls.certPath,
    E2E_PROVIDER_STUB_HTTPS_PORT: String(F3_PORTS.stubHttps),
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
  };

  const runTag = Date.now().toString(36);
  const companies = await seedCompanies(env, runTag);
  const legacy = await seedLegacy(env, companies);
  const run = { runTag, apiUrl: API_ORIGIN, appUrl: APP_ORIGIN, controlUrl: `http://127.0.0.1:${F3_PORTS.control}`, companies, legacy };
  writeFileSync(F3_RUN_FILE, `${JSON.stringify(run, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  log('seed.ready', { companies: Object.keys(companies).length, legado: Object.fromEntries(Object.entries(legacy).map(([k, v]) => [k, v.notMigrated])) });

  const backend = spawn(process.execPath, ['--import', pathToFileURL(join(here, 'backend-network-guard.mjs')).href, 'dist/api/src/main.js'], {
    cwd: backendDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logFile = process.env.E2E_F3_API_LOG;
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

  if (!(await waitHttp(`http://127.0.0.1:${F3_PORTS.api}/api/health`, 90_000))) {
    backend.kill();
    throw new Error(`backend não subiu: ${lines.slice(-5).join(' | ').slice(0, 1500)}`);
  }
  const control = await startControlServer({ env, run, simulators, openFinanceFaults });
  const proxy = await startAppProxy();
  log('api.ready', { url: API_ORIGIN, app: APP_ORIGIN, control: F3_PORTS.control });

  const shutdown = async () => {
    backend.kill();
    await new Promise((r) => control.close(r));
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => openFinanceFaults.server.close(r));
    await stubs.close().catch(() => undefined);
    for (const simulator of Object.values(simulators)) await simulator.close().catch(() => undefined);
    rmSync(tlsDir, { recursive: true, force: true });
    rmSync(F3_RUN_DIR, { recursive: true, force: true });
  };
  backend.on('exit', (code) => {
    log('api.exit', { code });
    void shutdown().finally(() => process.exit(code ?? 1));
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void shutdown().finally(() => process.exit(0)));
  return { shutdown };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await startF3Stack();
}
