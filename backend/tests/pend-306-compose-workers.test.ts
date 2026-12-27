/**
 * PEND-306: o compose de produção de exemplo liga todos os programas de fundo, cada um só com as variáveis dele e com as
 * proteções da API. A lista abaixo é a fonte: variável nova num serviço precisa entrar aqui, com o motivo no código.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { validateComposeExample } from '../scripts/validate-env-examples.js';
import { loadEnv } from '../api/src/config/env.js';
import { readOmnichannelWorkerSettings } from '../api/src/scheduler/omnichannel-outbox.runtime.js';

type Service = {
  image?: string; command?: string[]; environment: Record<string, unknown>; restart?: string; init?: boolean; read_only?: boolean;
  cap_drop?: string[]; security_opt?: string[]; tmpfs?: string[]; pids_limit?: number; mem_limit?: string; stop_grace_period?: string;
  healthcheck?: { test: string[] }; ports?: string[];
};

const root = resolve(__dirname, '..');
const read = (file: string) => readFileSync(resolve(root, file), 'utf8');
const compose = parse(read('docker-compose.production.example.yml'), { merge: true }) as { services: Record<string, Service> };
const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;

const words = (text: string) => text.split(/\s+/u).filter(Boolean);
/** Chaves que a validação única do ambiente exige; quem não as usa recebe o valor `nao-usado`. */
const REQUIRED = words(`NODE_ENV PORT LOG_LEVEL APP_PUBLIC_URL API_PUBLIC_URL API_INTERNAL_URL AUTH_PUBLIC_URL STORAGE_PROVIDER STORAGE_INTERNAL_URL
  MINIO_INTERNAL_ENDPOINT MINIO_ENDPOINT MINIO_BUCKET_DZ23_STORAGE MINIO_ACCESS_KEY MINIO_SECRET_KEY MINIO_REGION QDRANT_URL QDRANT_INTERNAL_URL
  EVOLUTION_URL EVOLUTION_INTERNAL_URL REDIS_URL REDIS_KEY_PREFIX JWT_SECRET JWT_ISSUER JWT_AUDIENCE JWT_ALLOWED_ALGORITHMS`);
const DB = words('DATABASE_URL DATABASE_SSL DATABASE_POOL_MAX DATABASE_SCHEDULER_URL');
const STORAGE = words('STORAGE_PROVIDER STORAGE_INTERNAL_URL MINIO_ENDPOINT MINIO_INTERNAL_ENDPOINT MINIO_BUCKET_DZ23_STORAGE MINIO_ACCESS_KEY MINIO_SECRET_KEY MINIO_REGION MINIO_USE_SSL');
const CHANNELS = words('DUNNING_EMAIL_PROVIDER WHATSAPP_DUNNING_PROVIDER');
const SMS = words('SMS_PROVIDER ZENVIA_API_TOKEN ZENVIA_SMS_FROM ZENVIA_WEBHOOK_TOKEN');
const FISCAL = words('OPEN_NOTAS_BR_MODE OPEN_NOTAS_BR_BASE_URL OPEN_NOTAS_BR_CONTRACT');
const PAYMENTS = words(`OPEN_FINANCE_PROVIDER OPEN_FINANCE_API_BASE_URL OPEN_FINANCE_CLIENT_ID OPEN_FINANCE_CLIENT_SECRET PAYMENT_PIX_PROVIDER
  PAYMENT_BOLETO_PROVIDER PAYMENT_BATCH_PROVIDER PAYMENT_CARD_PROVIDER PARTNER_API_BASE_URL PARTNER_WEBHOOK_SECRET STRIPE_SECRET_KEY STRIPE_CONNECT_WEBHOOK_SECRET`);

type Worker = { service: string; main: string; full: boolean; uses: string[] };
const WORKERS: Worker[] = [
  { service: 'dz23-worker-email', main: 'password-reset-outbox', full: true, uses: [...DB, ...words(`APP_PUBLIC_URL RESEND_API_KEY SMTP_FROM
    OUTBOX_WORKER_INTERVAL_MS OUTBOX_WORKER_BATCH_SIZE OUTBOX_WORKER_LEASE_MS OUTBOX_WORKER_MAX_ATTEMPTS OUTBOX_WORKER_HEALTH_PORT`)] },
  { service: 'dz23-worker-omnichannel', main: 'omnichannel-outbox', full: false, uses: words(`NODE_ENV DATABASE_OMNICHANNEL_WORKER_URL DATABASE_SSL
    OMNICHANNEL_OUTBOX_DISPATCH_MODE OMNICHANNEL_API_INTERNAL_URL OMNICHANNEL_WORKER_SERVICE_TOKEN OMNICHANNEL_WORKER_HEALTH_HOST OMNICHANNEL_WORKER_HEALTH_PORT`) },
  { service: 'dz23-worker-contratos', main: 'recurring-contracts', full: true, uses: [...DB, ...words('AUDIT_IP_SALT INDEX_RATES_PROVIDER BCB_SGS_BASE_URL')] },
  { service: 'dz23-worker-financeiro', main: 'finance', full: true, uses: [...DB, ...CHANNELS, ...SMS, ...PAYMENTS,
    ...words('APP_PUBLIC_URL JWT_SECRET AUDIT_IP_SALT PRIVACY_PURGE_MODE PRIVACY_RETENTION_MATRIX_RATIFIED')] },
  { service: 'dz23-worker-fiscal', main: 'fiscal', full: true, uses: [...DB, ...STORAGE, ...CHANNELS, ...FISCAL,
    ...words('API_PUBLIC_URL JWT_SECRET JWT_SECRET_PREVIOUS OPEN_NOTAS_BR_CONSUMER_KEY AUDIT_IP_SALT')] },
  { service: 'dz23-worker-operacoes', main: 'operations', full: true, uses: [...DB, ...STORAGE, ...words('AUDIT_IP_SALT TEF_PROVIDER')] },
  { service: 'dz23-worker-relatorios', main: 'reports', full: true, uses: [...DB, ...STORAGE, ...words('APP_PUBLIC_URL JWT_SECRET AUDIT_IP_SALT REPORTS_EMAIL_PROVIDER')] },
  { service: 'dz23-worker-integracoes', main: 'integrations', full: true, uses: [...DB, ...words('JWT_SECRET AUDIT_IP_SALT MARKETPLACE_PROVIDER WEBHOOK_RETENTION_DAYS')] },
];

/** Valores de mentira no lugar de cada `${VAR}`; `${VAR:-padrão}` sem valor cai no padrão. */
const FAKE: Record<string, string> = {
  DATABASE_URL: 'postgresql://app:example-only@db:5432/dz23', DATABASE_SCHEDULER_URL: 'postgresql://sched:example-only@db:5432/dz23',
  DATABASE_MIGRATION_URL: 'postgresql://mig:example-only@db:5432/dz23', DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://omni:example-only@db:5432/dz23',
  REDIS_URL: 'redis://redis:6379', JWT_SECRET: 'j'.repeat(40), JWT_ISSUER: 'i', JWT_AUDIENCE: 'a', AUDIT_IP_SALT: 's'.repeat(40),
  INTERNAL_SERVICE_TOKEN: 'k'.repeat(40), OMNICHANNEL_WORKER_SERVICE_TOKEN: 'w'.repeat(40), RESEND_API_KEY: 're_x', SMTP_FROM: 'DZ23 <no-reply@dz23.test>',
  STORAGE_INTERNAL_URL: 'http://minio:9000', MINIO_ENDPOINT: 'http://minio:9000', MINIO_INTERNAL_ENDPOINT: 'http://minio:9000',
  MINIO_ACCESS_KEY: 'ak', MINIO_SECRET_KEY: 'sk', QDRANT_URL: 'http://qdrant:6333', QDRANT_INTERNAL_URL: 'http://qdrant:6333',
};
const resolved = (service: Service): Record<string, string> => Object.fromEntries(Object.entries(service.environment).map(([key, value]) =>
  [key, String(value).replace(/\$\{([A-Z0-9_]+)(?::?[-?]([^}]*))?\}/gu, (_all, name: string, fallback?: string) => FAKE[name] ?? (String(_all).includes(':-') ? fallback ?? '' : ''))]));

describe('PEND-306: compose de produção de exemplo', () => {
  it('tem um serviço para cada worker:* do package.json e para a fila de e-mail', () => {
    const commands = Object.values(compose.services).map((service) => service.command?.join(' '));
    const missing = Object.entries(scripts).filter(([name]) => name.startsWith('worker:')).filter(([, command]) => !commands.includes(command)).map(([name]) => name);
    expect(missing).toEqual([]);
    expect(commands).toContain('node dist/api/src/scheduler/password-reset-outbox.main.js');
    expect(Object.keys(compose.services).sort()).toEqual(['dz23-api', ...WORKERS.map((worker) => worker.service)].sort());
  });

  it.each(WORKERS)('$service não recebe variável fora da lista dele', ({ service, main, full, uses }) => {
    const definition = compose.services[service]!;
    expect(definition.command).toEqual(['node', `dist/api/src/scheduler/${main}.main.js`]);
    const allowed = new Set([...uses, ...(full ? REQUIRED : [])]);
    expect(Object.keys(definition.environment).filter((key) => !allowed.has(key))).toEqual([]);
    for (const [key, value] of Object.entries(definition.environment)) {
      const interpolated = [...String(value).matchAll(/\$\{([A-Z0-9_]+)/gu)].map((match) => match[1]!);
      // Nada do ambiente de quem publica entra por um nome fora da lista (DATABASE_POOL_MAX vem de DATABASE_WORKER_POOL_MAX).
      expect(interpolated.filter((name) => !uses.includes(name) && name !== 'DATABASE_WORKER_POOL_MAX')).toEqual([]);
      if (!uses.includes(key)) expect(interpolated).toEqual([]);
    }
    expect(definition.environment).not.toHaveProperty('DATABASE_MIGRATION_URL');
  });

  it.each(WORKERS)('$service tem as proteções, o reinício, os limites e a saúde', ({ service }) => {
    const definition = compose.services[service]!;
    expect(definition).toMatchObject({ image: compose.services['dz23-api']!.image, restart: 'unless-stopped', init: true, read_only: true,
      cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'], stop_grace_period: '60s' });
    expect(definition.tmpfs?.[0]).toMatch(/^\/tmp:.*noexec/u);
    expect(definition.pids_limit).toBeGreaterThan(0);
    expect(definition.mem_limit).toMatch(/^\d+[mg]$/u);
    expect(definition.healthcheck?.test[0]).toBe('CMD');
    expect(definition.ports).toBeUndefined();
  });

  it('o fiscal acusa a parada de qualquer um dos dois laços dele', () => {
    expect(compose.services['dz23-worker-fiscal']!.healthcheck!.test.slice(3)).toEqual(['fiscal:900', 'emissor:900']);
  });

  it('a API também tem limite de memória e de processos', () => {
    expect(compose.services['dz23-api']).toMatchObject({ mem_limit: '1g', pids_limit: 256, read_only: true });
  });

  it.each(['dz23-api', ...WORKERS.filter((worker) => worker.full).map((worker) => worker.service)])('%s sobe com o que o compose entrega (validação de produção)', (service) => {
    expect(() => loadEnv(resolved(compose.services[service]!))).not.toThrow();
  });

  it('o omnichannel sobe com o que o compose entrega', () => {
    expect(() => readOmnichannelWorkerSettings(resolved(compose.services['dz23-worker-omnichannel']!))).not.toThrow();
  });

  it('toda variável pedida pelo compose está no exemplo de ambiente', async () => {
    expect(await validateComposeExample(resolve(root, 'docker-compose.production.example.yml'), resolve(root, '.env.production.example'))).toEqual([]);
  });

  it('a imagem única leva o certificado público do banco', () => {
    expect(read('Dockerfile')).toContain('COPY --from=build /app/supabase-ca.crt ./supabase-ca.crt');
  });
});
