// F1-J2 — pilha local do teste de primeiro uso: stubs (CNPJ, Stripe, Resend) + backend de verdade.
//
// Roda como `webServer` do playwright.first-use.config.ts. Não lê `credenciais/` nem `.env` real:
//   - variáveis do backend = backend/.env.development.example + segredos aleatórios desta execução;
//   - banco = DATABASE_URL / DATABASE_MIGRATION_URL / DATABASE_SCHEDULER_URL do ambiente (banco
//     descartável já migrado e com os planos de cobrança; ver evidencias/F01/J2/README.md);
//   - certificado TLS de teste gerado agora (openssl), válido 1 dia, só para 127.0.0.1/localhost;
//   - backend com NODE_ENV=development, `node --import backend-network-guard.mjs` (nada sai da
//     máquina) e NODE_EXTRA_CA_CERTS apontando para o certificado de teste.
// Nenhum segredo é impresso. O processo fica de pé até o Playwright encerrar.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CNPJ_BASE_PATH } from './cnpj-stub.mjs';
import { startProviderStubs } from './provider-stubs.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const backendDir = join(root, 'backend');

export const FIRST_USE_PORTS = Object.freeze({ api: 3399, app: 4185, stubHttps: 59443, stubHttp: 59444 });
const API_ORIGIN = `http://localhost:${FIRST_USE_PORTS.api}`;
const APP_ORIGIN = `http://localhost:${FIRST_USE_PORTS.app}`;

function log(event, data = {}) {
  process.stdout.write(`${JSON.stringify({ event, ...data })}\n`);
}

export function findOpenssl() {
  const candidates = [process.env.E2E_OPENSSL, 'openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe'];
  for (const candidate of candidates.filter(Boolean)) {
    try {
      execFileSync(candidate, ['version'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // próximo
    }
  }
  throw new Error('openssl não encontrado (defina E2E_OPENSSL com o caminho do executável).');
}

export function createTestCertificate(dir) {
  const key = join(dir, 'stub-key.pem');
  const cert = join(dir, 'stub-cert.pem');
  execFileSync(findOpenssl(), [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert,
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'ignore' });
  return { keyPath: key, certPath: cert, key: readFileSync(key), cert: readFileSync(cert) };
}

/** `.env.development.example` → objeto (sem comentários; valores como estão no arquivo). */
export function readExampleEnv() {
  const values = {};
  for (const line of readFileSync(join(backendDir, '.env.development.example'), 'utf8').split(/\r?\n/u)) {
    if (!line || line.startsWith('#')) continue;
    const index = line.indexOf('=');
    if (index <= 0) continue;
    values[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return values;
}

export function secret() {
  return randomBytes(32).toString('hex');
}

function requireDatabaseEnv() {
  const names = ['DATABASE_URL', 'DATABASE_MIGRATION_URL', 'DATABASE_SCHEDULER_URL'];
  const missing = names.filter((name) => !process.env[name]?.trim());
  if (missing.length) throw new Error(`faltam ${missing.join(', ')} (banco descartável do teste; ver evidencias/F01/J2/README.md)`);
  return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

export async function waitHttp(url, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      // ainda subindo
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * Configuração do backend local do primeiro uso: exemplo de desenvolvimento, origens desta máquina e segredos só desta
 * execução (nunca impressos). A mesma para a API e para o semeador dos planos (`first-use-plans.mjs`).
 */
export function firstUseBackendEnv(database) {
  return {
    ...readExampleEnv(),
    ...database,
    NODE_ENV: 'development',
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
    STRIPE_SECRET_KEY: `sk_test_${secret()}`,
    STRIPE_WEBHOOK_SECRET: `whsec_${secret()}`,
    RESEND_API_KEY: `re_test_${secret()}`,
    // Sem cliente Google: o botão do Google carregaria script de fora da máquina.
    GOOGLE_AUTH_CLIENT_ID: '',
    GOOGLE_CLIENT_ID: '',
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
    // CI: as URLs não levam senha; ela vem do arquivo do Postgres, como nos outros jobs.
    ...(process.env.PGPASSFILE ? { PGPASSFILE: process.env.PGPASSFILE } : {}),
  };
}

export async function startFirstUseStack() {
  const database = requireDatabaseEnv();
  if (!existsSync(join(backendDir, 'dist', 'api', 'src', 'main.js'))) throw new Error('backend sem build: rode `npm --prefix backend run build`');
  const dir = mkdtempSync(join(tmpdir(), 'dz23-j2-'));
  const tls = createTestCertificate(dir);
  const stripeWebhookSecret = `whsec_${secret()}`;

  const stubs = await startProviderStubs({
    httpsPort: FIRST_USE_PORTS.stubHttps,
    httpPort: FIRST_USE_PORTS.stubHttp,
    key: tls.key,
    cert: tls.cert,
    apiBaseUrl: `http://127.0.0.1:${FIRST_USE_PORTS.api}`,
    stripeWebhookSecret,
  });
  log('stubs.ready', { https: FIRST_USE_PORTS.stubHttps, http: FIRST_USE_PORTS.stubHttp });

  const env = {
    ...firstUseBackendEnv(database),
    HOST: '127.0.0.1',
    PORT: String(FIRST_USE_PORTS.api),
    LOG_LEVEL: 'info',
    STRIPE_WEBHOOK_SECRET: stripeWebhookSecret,
    // CNPJ: stub local em https, exceção que o env só aceita fora de produção e em loopback.
    CNPJ_LOOKUP_BASE_URL: `https://127.0.0.1:${FIRST_USE_PORTS.stubHttps}${CNPJ_BASE_PATH}`,
    CNPJ_LOOKUP_ALLOW_LOOPBACK: 'true',
    NODE_EXTRA_CA_CERTS: tls.certPath,
    E2E_PROVIDER_STUB_HTTPS_PORT: String(FIRST_USE_PORTS.stubHttps),
  };

  const backend = spawn(process.execPath, ['--import', pathToFileURL(join(here, 'backend-network-guard.mjs')).href, 'dist/api/src/main.js'], {
    cwd: backendDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logFile = process.env.E2E_FIRST_USE_API_LOG;
  const lines = [];
  const record = (chunk) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      lines.push(line);
      if (lines.length > 2000) lines.shift();
      if (/E2E_NETWORK_BLOCKED|"level":(50|60)/u.test(line)) process.stderr.write(`[api] ${line}\n`);
    }
    if (logFile) writeFileSync(logFile, `${lines.join('\n')}\n`);
  };
  backend.stdout.on('data', record);
  backend.stderr.on('data', record);

  if (!(await waitHttp(`http://127.0.0.1:${FIRST_USE_PORTS.api}/api/health`, 90_000))) {
    backend.kill();
    throw new Error(`backend não subiu: ${lines.slice(-5).join(' | ').slice(0, 1500)}`);
  }
  log('api.ready', { url: API_ORIGIN });

  const shutdown = async () => {
    backend.kill();
    await stubs.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  };
  backend.on('exit', (code) => {
    log('api.exit', { code });
    void shutdown().finally(() => process.exit(code ?? 1));
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void shutdown().finally(() => process.exit(0)));
  return { shutdown };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await startFirstUseStack();
}
