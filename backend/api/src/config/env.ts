import { BlockList, isIP } from 'node:net';
import { z } from 'zod';

import { defaultInternalServiceToken, isUnsafeInternalServiceToken } from './internal-service-token.js';
import { checkFocusEnv, focusEnvShape } from '../fiscal/providers/focus/focus-simulator-env.js';
import { openNotasConfigIssues } from '../fiscal/providers/open-notas/open-notas.config.js';
import { checkTefEnv, tefEnvShape } from '../pos/tef/tef-env.js';
import { reportsEmailEnvIssues } from '../reports/schedules/schedule-env.js';

const booleanString = z.enum(['true', 'false']).transform((value) => value === 'true');
const optionalNonEmptyString = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().min(1).optional(),
);
const optionalPositiveInteger = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.coerce.number().int().positive().optional(),
);
const optionalVerifierKeyring = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().superRefine((value, context) => {
    try {
      const parsed: unknown = JSON.parse(value);
      const entries = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.entries(parsed) : [];
      if (entries.length === 0 || entries.some(([keyId, key]) => keyId.length < 3 || typeof key !== 'string' || key.length < 32)) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'ROTATION_VERIFIER_KEYRING_INVALID' });
      }
    } catch {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'ROTATION_VERIFIER_KEYRING_INVALID' });
    }
  }).optional(),
);
const gitShaPattern = /^[a-f0-9]{7,40}$/iu;
const staleServiceVersions = new Set(['0.1.0', 'local', 'test-build']);
const currentServiceVersion = '1.0.0';

/** Endereços que nunca são da borda de um provedor: rede interna, a própria máquina, reservados e IPv4 escrito como IPv6. */
const INTERNAL_RANGES: Record<4 | 6, ReadonlyArray<readonly [string, number]>> = {
  4: [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]],
  6: [['::', 8], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]],
};

/**
 * Por que a faixa não serve, ou undefined. Quem está na faixa escolhe o endereço que o limite de uso enxerga: só cabe a borda do provedor.
 * O maior bloco que um provedor publica tem /11 no IPv4 e /20 no IPv6.
 */
function cdnRangeProblem(range: string): string | undefined {
  const [network = '', prefix = '', ...rest] = range.split('/');
  const version = isIP(network);
  const bits = Number(prefix);
  if (rest.length > 0 || (version !== 4 && version !== 6) || !/^\d{1,3}$/u.test(prefix) || bits > (version === 4 ? 32 : 128)) return 'não é uma faixa válida (exemplo: 203.0.113.0/24)';
  const family = version === 4 ? 'ipv4' : 'ipv6';
  const overlaps = (a: string, aBits: number, b: string) => {
    const list = new BlockList();
    list.addSubnet(a, aBits, family);
    return list.check(b, family);
  };
  if (INTERNAL_RANGES[version].some(([internal, size]) => overlaps(internal, size, network) || overlaps(network, bits, internal))) return 'inclui endereço interno ou reservado';
  return bits < (version === 4 ? 11 : 20) ? `é larga demais (o mínimo é /${version === 4 ? 11 : 20})` : undefined;
}

export const envSchema = z.object({
  APP_PUBLIC_URL: z.string().url(),
  API_PUBLIC_URL: z.string().url(),
  API_INTERNAL_URL: z.string().url(),
  AUTH_PUBLIC_URL: z.string().url(),
  WEBAUTHN_ORIGIN: optionalNonEmptyString.pipe(z.string().url().optional()),
  // Administração Master, quando fica em outro endereço. Lista fechada: cada tela só conclui o pedido feito nela.
  WEBAUTHN_ADMIN_ORIGIN: optionalNonEmptyString.pipe(z.string().url().optional()),
  WEBAUTHN_RP_ID: optionalNonEmptyString.pipe(z.string().regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu).optional()),
  STORAGE_INTERNAL_URL: z.string().url(),
  QDRANT_INTERNAL_URL: z.string().url(),
  EVOLUTION_INTERNAL_URL: z.string().url(),
  MINIO_INTERNAL_ENDPOINT: z.string().url(),
  MINIO_BUCKET_DZ23_STORAGE: z.string().min(1),
  STORAGE_PROVIDER: z.enum(['minio', 's3']),
  DATABASE_URL: z.string().url(),
  DATABASE_MIGRATION_URL: optionalNonEmptyString.pipe(z.string().url().optional()),
  DATABASE_SCHEDULER_URL: optionalNonEmptyString.pipe(z.string().url().optional()),
  ROTATION_VERIFIER_DATABASE_ROLE: optionalNonEmptyString.pipe(z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/u).optional()),
  // F0-D6e: as travas de limite seguram uma conexão enquanto o corpo usa outra; com 1 o pool trava.
  DATABASE_POOL_MAX: z.coerce.number().int().min(2, 'DATABASE_POOL_MAX deve ser >= 2 (as travas de cobrança usam uma conexão e o corpo outra).').default(10),
  DATABASE_POOL_MIN: z.coerce.number().int().min(0).default(0),
  DATABASE_IDLE_TIMEOUT: z.coerce.number().int().positive().default(30000),
  DATABASE_CONNECTION_TIMEOUT: z.coerce.number().int().positive().default(5000),
  DATABASE_STATEMENT_TIMEOUT: z.coerce.number().int().positive().default(30000),
  // Transação parada entre dois comandos segura trava e conexão: passou disto, o banco a encerra. O trabalho longo (importação, relatório) não
  // é afetado: o que conta é o tempo SEM comando.
  DATABASE_IDLE_IN_TRANSACTION_TIMEOUT: z.coerce.number().int().min(1_000).max(600_000).default(60_000),
  // Espera por uma trava de outro: melhor responder "tente de novo" do que segurar a fila inteira.
  DATABASE_LOCK_TIMEOUT: z.coerce.number().int().min(100).max(600_000).default(15_000),
  DATABASE_SSL: booleanString.default(() => false),
  DATABASE_RETRY_ATTEMPTS: z.coerce.number().int().positive().default(1),
  DATABASE_RETRY_BACKOFF: z.coerce.number().int().min(0).default(250),
  JWT_SECRET: z.string().min(32),
  JWT_ISSUER: z.string().min(1),
  JWT_AUDIENCE: z.string().min(1),
  JWT_ALLOWED_ALGORITHMS: z.string().min(1).transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean)),
  JWT_CLOCK_TOLERANCE_SECONDS: z.coerce.number().int().min(0).max(300).default(30),
  REDIS_URL: z.string().url(),
  REDIS_TLS: booleanString.default(() => false),
  REDIS_CONNECTION_TIMEOUT: z.coerce.number().int().positive().default(5000),
  REDIS_COMMAND_TIMEOUT: z.coerce.number().int().positive().default(5000),
  REDIS_RETRY_ATTEMPTS: z.coerce.number().int().positive().default(1),
  REDIS_RETRY_BACKOFF: z.coerce.number().int().min(0).default(250),
  REDIS_KEY_PREFIX: z.string().min(1),
  MINIO_ENDPOINT: z.string().url(),
  MINIO_ACCESS_KEY: z.string().min(1),
  MINIO_SECRET_KEY: z.string().min(1),
  MINIO_REGION: z.string().min(1),
  MINIO_USE_SSL: booleanString.default(() => false),
  STORAGE_SIGNED_URL_TTL_SECONDS: z.coerce.number().int().min(1).max(604800).default(900),
  QDRANT_URL: z.string().url(),
  QDRANT_API_KEY: z.string().min(1).optional(),
  QDRANT_COLLECTION_PREFIX: z.string().min(1).default('dz23'),
  QDRANT_VECTOR_SIZE: z.coerce.number().int().positive().default(1536),
  QDRANT_DISTANCE: z.enum(['Cosine', 'Euclid', 'Dot']).default('Cosine'),
  QDRANT_TIMEOUT_MS: z.coerce.number().int().positive().default(1500),
  QDRANT_RETRY_ATTEMPTS: z.coerce.number().int().positive().default(1),
  QDRANT_RETRY_BACKOFF_MS: z.coerce.number().int().min(0).default(100),
  AI_MEMORY_ENABLED: booleanString.default(() => false),
  AI_MEMORY_DEFAULT_TOP_K: z.coerce.number().int().positive().max(50).default(5),
  AI_MEMORY_SCORE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.7),
  OLLAMA_EMBEDDING_MODEL: optionalNonEmptyString,
  GOOGLE_AUTH_CLIENT_ID: optionalNonEmptyString,
  GOOGLE_CLIENT_ID: optionalNonEmptyString,
  GOOGLE_CLIENT_SECRET: optionalNonEmptyString,
  GOOGLE_REDIRECT_URI: optionalNonEmptyString,
  DEEPSEEK_API_KEY: optionalNonEmptyString,
  SOFIA_ENTERPRISE_ENABLED: booleanString.default(() => true),
  // D22: a Sofia usa DeepSeek (principal) e Ollama Cloud (alternativa); 'auto' segue essa ordem.
  SOFIA_LLM_PROVIDER: z.enum(['auto', 'deepseek', 'ollama', 'disabled']).default('auto'),
  SOFIA_LLM_MODEL: optionalNonEmptyString,
  OLLAMA_BASE_URL: optionalNonEmptyString,
  OLLAMA_URL: optionalNonEmptyString,
  OLLAMA_MODEL: optionalNonEmptyString,
  OLLAMA_CLOUD_URL: optionalNonEmptyString,
  OLLAMA_CLOUD_MODEL: optionalNonEmptyString,
  OLLAMA_API_KEY: optionalNonEmptyString,
  OLLAMA_TIMEOUT_MS: z.coerce.number().int().positive().max(60000).default(12000),
  SOFIA_CHANNEL_SEND_TIMEOUT_MS: z.coerce.number().int().positive().max(60000).default(20000),
  // F1-A3: base pública de CNPJ consultada pelo backend (o navegador não fala mais com ela). Só https.
  CNPJ_LOOKUP_BASE_URL: z.string().url()
    .refine((value) => new URL(value).protocol === 'https:', 'CNPJ_LOOKUP_BASE_URL must use https')
    .default('https://brasilapi.com.br/api/cnpj/v1'),
  // F1-J2: só fora de produção e só para URL de loopback (stub local do teste ponta a ponta). O https
  // continua obrigatório; a recusa de endereço não público vale para todo o resto.
  CNPJ_LOOKUP_ALLOW_LOOPBACK: booleanString.default(() => false),
  // F2-D2: índices de reajuste (IPCA, IGP-M, INPC) do SGS do Banco Central. `bcb` é o padrão (API
  // pública, sem credencial, só https); `simulador` é o simulador local no mesmo contrato (só URL de
  // loopback e nunca em produção); `none` desliga (só o cache vale).
  INDEX_RATES_PROVIDER: z.enum(['bcb', 'simulador', 'none']).default('bcb'),
  BCB_SGS_BASE_URL: z.string().url().default('https://api.bcb.gov.br'),
  // F2-B5: consulta de crédito. `none` é o padrão ("pronta, aguardando credencial": a API responde 503
  // CREDIT_PROVIDER_NOT_CONFIGURED); `simulador` é o simulador local no mesmo contrato (só URL de
  // loopback e nunca em produção); `serasa` é a API real (só https, com id e segredo de verdade).
  CREDIT_PROVIDER: z.enum(['none', 'simulador', 'serasa']).default('none'),
  SERASA_BASE_URL: z.string().url().default('https://api.serasaexperian.com.br'),
  SERASA_CLIENT_ID: optionalNonEmptyString,
  SERASA_CLIENT_SECRET: optionalNonEmptyString,
  // Custo estimado de uma consulta, em centavos, mostrado antes da confirmação; vazio = "custo do contrato".
  CREDIT_CHECK_COST_HINT_CENTS: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.coerce.number().int().min(0).max(100_000_000).optional(),
  ),
  EVOLUTION_API_URL: optionalNonEmptyString,
  EVOLUTION_URL: z.string().url(),
  EVOLUTION_API_KEY: optionalNonEmptyString,
  EVOLUTION_INSTANCE_DEFAULT: optionalNonEmptyString,
  EVOLUTION_WEBHOOK_SECRET: optionalNonEmptyString,
  META_API_VERSION: optionalNonEmptyString,
  META_VERIFY_TOKEN: optionalNonEmptyString,
  META_APP_SECRET: optionalNonEmptyString,
  WHATSAPP_ACCESS_TOKEN: optionalNonEmptyString,
  WHATSAPP_PHONE_NUMBER_ID: optionalNonEmptyString,
  WHATSAPP_BUSINESS_ACCOUNT_ID: optionalNonEmptyString,
  WHATSAPP_API_VERSION: optionalNonEmptyString,
  WHATSAPP_VERIFY_TOKEN: optionalNonEmptyString,
  WHATSAPP_APP_SECRET: optionalNonEmptyString,
  NODE_ENV: z.enum(['development', 'test', 'production']),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535),
  OUTBOX_WORKER_INTERVAL_MS: optionalPositiveInteger.default(15000),
  OUTBOX_WORKER_BATCH_SIZE: optionalPositiveInteger.default(10),
  OUTBOX_WORKER_LEASE_MS: optionalPositiveInteger.default(60000),
  OUTBOX_WORKER_MAX_ATTEMPTS: optionalPositiveInteger.default(5),
  OUTBOX_WORKER_HEALTH_PORT: optionalPositiveInteger.default(3334),
  OUTBOX_WORKER_ONCE: z.enum(['0', '1']).default('0').transform((value) => value === '1'),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(1).default(0),
  TRUST_PROXY_ADDRESSES: z.string().default('')
    .transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean))
    .superRefine((addresses, context) => {
      if (addresses.some((address) => isIP(address.startsWith('::ffff:') ? address.slice(7) : address) === 0)) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'TRUST_PROXY_ADDRESS_INVALID' });
      }
    }),
  // Camada de proteção (CDN/WAF) na frente do proxy: as faixas dela e o cabeçalho com o endereço do cliente (docs/security/waf.md).
  TRUST_CDN_RANGES: z.string().default('')
    .transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean))
    .superRefine((ranges, context) => {
      for (const range of ranges) {
        const problem = cdnRangeProblem(range);
        if (problem) context.addIssue({ code: z.ZodIssueCode.custom, message: `TRUST_CDN_RANGE_INVALID: ${range} ${problem}. Use só as faixas publicadas pelo provedor (docs/security/waf.md).` });
      }
    }),
  // Definida e vazia vale como não definida; app.ts avisa no log ao subir.
  TRUST_CDN_CLIENT_HEADER: z.string().default('').transform((value) => value.trim().toLowerCase() || 'cf-connecting-ip')
    .refine((value) => /^[a-z0-9-]+$/u.test(value), 'TRUST_CDN_CLIENT_HEADER_INVALID'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']),
  SERVICE_NAME: z.string().min(1).default('dz23-backend'),
  SERVICE_VERSION: z.string().min(1).default('1.0.0'),
  SOURCE_COMMIT: optionalNonEmptyString,
  BUILD_SHA: z.string().min(1).default('local'),
  CORS_ORIGIN: z.string().min(1).default('http://localhost:5173'),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  // FECHO-W7: teto só da sessão que entrou (medido: 15 recargas da tela que mais pede, outras abas e o caixa no mesmo minuto).
  RATE_LIMIT_SESSION_MAX: z.coerce.number().int().positive().default(1200),
  RATE_LIMIT_WINDOW: z.string().min(1).default('1 minute'),
  METRICS_ENABLED: booleanString.default(() => true),
  TRACING_ENABLED: booleanString.default(() => false),
  FEATURE_FLAGS_ENABLED: booleanString.default(() => false),
  BILLING_ENABLED: booleanString.default(() => false),
  BILLING_CHECKOUT_PROVIDER: z.enum(['stripe']).default('stripe'),
  BILLING_RETURN_URL_ORIGINS: z.string().default('')
    .transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean)),
  RESEND_API_KEY: optionalNonEmptyString,
  EMAIL_PROVIDER: optionalNonEmptyString,
  SMTP_HOST: optionalNonEmptyString,
  SMTP_USER: optionalNonEmptyString,
  SMTP_PASSWORD: optionalNonEmptyString,
  SMTP_FROM: optionalNonEmptyString,
  // Domínio verificado (SPF, DKIM e DMARC) de onde o DZ23 envia; SMTP_FROM de outro domínio não envia. Padrão: dz23.com.br.
  EMAIL_SENDER_DOMAIN: optionalNonEmptyString,
  // Chave do HMAC de quem já usou o teste grátis (32+ caracteres). Em produção a API não sobe sem ela nem com o valor de
  // exemplo (BILLING_TRIAL_HMAC_KEY_REQUIRED); fora de produção, sem ela, derivada de JWT_SECRET.
  BILLING_TRIAL_HMAC_KEY: optionalNonEmptyString,
  // Domínios de e-mail liberados pelo suporte do teto de testes grátis (vírgula).
  BILLING_TRIAL_LIMIT_EXEMPT_DOMAINS: z.string().default('')
    .transform((value) => value.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean)),
  POSTHOG_KEY: optionalNonEmptyString,
  POSTHOG_PROJECT_ID: optionalNonEmptyString,
  POSTHOG_HOST: optionalNonEmptyString,
  SENTRY_DSN: optionalNonEmptyString,
  SENTRY_AUTH_TOKEN: optionalNonEmptyString,
  SENTRY_ORG: optionalNonEmptyString,
  SENTRY_PROJECT: optionalNonEmptyString,
  GRAFANA_URL: optionalNonEmptyString,
  GRAFANA_API_TOKEN: optionalNonEmptyString,
  GRAFANA_SERVICE_ACCOUNT_TOKEN: optionalNonEmptyString,
  GRAFANA_ALERT_WEBHOOK_URL: optionalNonEmptyString,
  VAPID_SUBJECT: optionalNonEmptyString,
  VAPID_PUBLIC_KEY: optionalNonEmptyString,
  VAPID_PRIVATE_KEY: optionalNonEmptyString,
  STRIPE_SECRET_KEY: optionalNonEmptyString,
  STRIPE_WEBHOOK_SECRET: optionalNonEmptyString,
  // F3-D2: Open Finance (agregador). `none` é o padrão ("pronto, aguardando credencial": 503
  // BANKING_NOT_CONFIGURED); `simulador` é o simulador local (só URL de loopback e nunca em produção);
  // `polp` é a Polp API v2 (só https; credencial da plataforma, plugada pela dona). URL vazia = a
  // padrão do provedor (http://127.0.0.1:4620 no simulador; https://api.polp.com.br/api/v2 na Polp).
  OPEN_FINANCE_PROVIDER: z.enum(['none', 'simulador', 'polp']).default('none'),
  OPEN_FINANCE_API_BASE_URL: optionalNonEmptyString,
  OPEN_FINANCE_CLIENT_ID: optionalNonEmptyString,
  OPEN_FINANCE_CLIENT_SECRET: optionalNonEmptyString,
  OPEN_FINANCE_WEBHOOK_SECRET: optionalNonEmptyString,
  OPEN_FINANCE_REDIRECT_URL: optionalNonEmptyString,
  // F3-E2: Pix pelo padrão da API Pix do Banco Central. `none` é o padrão ("pronto, aguardando
  // credencial": 503 PAYMENT_PROVIDER_NOT_CONFIGURED); `simulador` é o simulador local no mesmo
  // contrato (só URL de loopback e nunca em produção); `pix_bcb` usa o PSP de cada empresa, com a
  // credencial cifrada em integration_connections (provedor `pix_bcb`), nunca no ambiente.
  PAYMENT_PIX_PROVIDER: z.enum(['none', 'simulador', 'pix_bcb']).default('none'),
  PIX_SIMULATOR_URL: z.string().url().default('http://127.0.0.1:4630'),
  // F3-E3: parceiro regulado (K1 → Asaas v3). none = pronto, aguardando credencial (503);
  // simulador só fora de produção e só loopback; asaas = API real (chave por empresa na conexão cifrada).
  PAYMENT_BOLETO_PROVIDER: z.enum(['none', 'simulador', 'asaas']).default('none'),
  PAYMENT_BATCH_PROVIDER: z.enum(['none', 'simulador', 'asaas']).default('none'),
  PARTNER_API_BASE_URL: z.string().url().default('https://api.asaas.com'),
  PARTNER_PLATFORM_KEY: optionalNonEmptyString,
  PARTNER_WEBHOOK_SECRET: optionalNonEmptyString,
  PARTNER_SIMULATOR_URL: z.string().url().default('http://127.0.0.1:4640'),
  // F3-E4: link de cartão em até 12x (Stripe Checkout na conta conectada da empresa). `simulador` = simulador
  // local no mesmo contrato (só loopback, nunca em produção); `none` = PAYMENT_PROVIDER_NOT_CONFIGURED.
  PAYMENT_CARD_PROVIDER: z.enum(['none', 'simulador', 'stripe']).default('none'),
  STRIPE_CARD_SIMULATOR_URL: z.string().url().optional(),
  // F3-E7: canais da régua de cobrança.
  SMS_PROVIDER: z.enum(['none', 'simulador', 'zenvia']).default('none'),
  // Vazio no .env = ausente (como optionalNonEmptyString e como readDunningChannelsEnv lê).
  ZENVIA_API_TOKEN: z.preprocess((value) => (value === '' ? undefined : value), z.string().trim().min(16).max(512).optional()),
  ZENVIA_SMS_FROM: z.preprocess((value) => (value === '' ? undefined : value), z.string().trim().min(1).max(64).optional()),
  ZENVIA_WEBHOOK_TOKEN: z.preprocess((value) => (value === '' ? undefined : value), z.string().trim().min(24).max(512).optional()),
  WHATSAPP_DUNNING_PROVIDER: z.enum(['conexao', 'simulador', 'none']).default('conexao'),
  DUNNING_EMAIL_PROVIDER: z.enum(['conexao', 'simulador', 'none']).default('conexao'),
  // F6-E1: e-mail dos envios agendados de relatórios (conexão da empresa, simulador local ou desligado).
  REPORTS_EMAIL_PROVIDER: z.enum(['conexao', 'simulador', 'none']).default('conexao'),
  // F3-FIX4 (E7): segredo Svix (whsec_…) do aviso de entrega de e-mail da Resend (POST /api/webhooks/dunning/resend).
  RESEND_WEBHOOK_SECRET: optionalNonEmptyString,
  MESSAGES_SIMULATOR_URL: z.string().url().default('http://127.0.0.1:4660'),
  // F4-D2: simulador fiscal local da Focus NFe (4670) e aviso (webhook) da Focus. Nunca em produção.
  ...focusEnvShape,
  // F5-D4: maquininha/TEF do PDV. `nenhum` (padrão) = "pronto, aguardando credencial"; `simulador` só fora de produção e
  // em loopback (4690). O provedor real entra quando a dona escolher (PEND-82).
  ...tefEnvShape,
  // Lei 12.741/2012: pasta (fora do repositório) com a tabela de tributos aproximados por UF; vazia = a nota sai sem o valor.
  FISCAL_TRIBUTOS_APROXIMADOS_DIR: optionalNonEmptyString,
  // Pasta privada (fora do repositório) com os retornos da homologação que abrem a emissão em produção; vazia = produção fechada.
  FISCAL_RETORNOS_HOMOLOGACAO_DIR: optionalNonEmptyString,
  // F4-D3: NFS-e Nacional piloto (open_notas_br, DEC-56). simulador só fora de produção e em loopback (4680).
  // F4-D3b (DEC-69): open_notas_br, emissor principal de todos os modelos. Sem MODE: simulador em desenvolvimento e
  // teste; fora deles none; real só declarado (resolveOpenNotasMode). Contrato 2 (padrão) ou 1 (piloto /v1).
  OPEN_NOTAS_BR_MODE: z.enum(['none', 'simulador', 'real']).optional(),
  OPEN_NOTAS_BR_BASE_URL: z.string().url().optional(),
  OPEN_NOTAS_BR_CONTRACT: z.enum(['1', '2']).default('2'),
  OPEN_NOTAS_BR_WEBHOOK_SECRET: optionalNonEmptyString,
  OPEN_NOTAS_BR_WEBHOOK_SECRET_PREVIOUS: optionalNonEmptyString,
  STRIPE_CONNECT_WEBHOOK_SECRET: optionalNonEmptyString,
  STRIPE_PRODUCT_STARTER: optionalNonEmptyString,
  STRIPE_PRICE_STARTER_MONTHLY: optionalNonEmptyString,
  STRIPE_PRICE_STARTER_SIX_MONTH: optionalNonEmptyString,
  STRIPE_PRICE_STARTER_YEARLY: optionalNonEmptyString,
  STRIPE_PRODUCT_PROFESSIONAL: optionalNonEmptyString,
  STRIPE_PRICE_PROFESSIONAL_MONTHLY: optionalNonEmptyString,
  STRIPE_PRICE_PROFESSIONAL_SIX_MONTH: optionalNonEmptyString,
  STRIPE_PRICE_PROFESSIONAL_YEARLY: optionalNonEmptyString,
  STRIPE_PRODUCT_BUSINESS: optionalNonEmptyString,
  STRIPE_PRICE_BUSINESS_MONTHLY: optionalNonEmptyString,
  STRIPE_PRICE_BUSINESS_SIX_MONTH: optionalNonEmptyString,
  STRIPE_PRICE_BUSINESS_YEARLY: optionalNonEmptyString,
  STRIPE_PRODUCT_ENTERPRISE: optionalNonEmptyString,
  STRIPE_PRICE_ENTERPRISE_MONTHLY: optionalNonEmptyString,
  STRIPE_PRICE_ENTERPRISE_SIX_MONTH: optionalNonEmptyString,
  STRIPE_PRICE_ENTERPRISE_YEARLY: optionalNonEmptyString,
  INTERNAL_ROUTES_ENABLED: booleanString.default(() => false),
  INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS: z.string().min(1).default('test,development')
    .transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean)),
  INTERNAL_SERVICE_TOKEN: z.string().min(32).default(defaultInternalServiceToken),
  SECRET_ROTATION_FINGERPRINT_KEY: optionalNonEmptyString.pipe(z.string().min(32).optional()),
  // F1-D1: sal do hash do IP na trilha de auditoria. Opcional aqui; o AuditTrailService recusa
  // subir em produção sem ele (AUDIT_IP_SALT_REQUIRED).
  AUDIT_IP_SALT: optionalNonEmptyString.pipe(z.string().min(32).optional()),
  // SEG-13: assina o registro de apagamentos (docs/security/politica-de-retencao.md). Só o comando privacy:erasures usa, e ele a exige em produção.
  PRIVACY_ERASURE_LOG_KEY: optionalNonEmptyString.pipe(z.string().min(32).optional()),
  // F3-FIX9 (item 14; PEND-07): expurgo ao fim da guarda. 'simular' (padrão) só conta; 'real' elimina e SÓ vale com a
  // segunda chave PRIVACY_RETENTION_MATRIX_RATIFIED=true (matriz de guarda ratificada pela dona). Sem ela, simula.
  PRIVACY_PURGE_MODE: z.enum(['simular', 'real']).default('simular'),
  PRIVACY_RETENTION_MATRIX_RATIFIED: booleanString.default(() => false),
  ROTATION_VERIFIER_PUBLIC_KEYS_JSON: optionalVerifierKeyring,
  INTERNAL_SERVICE_NAME: z.string().min(1).default('dz23-internal'),
  INTERNAL_SERVICE_ALLOWED_NAMES: z.string().min(1).default('dz23-internal')
    .transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean)),
  INTERNAL_ROUTES_ALLOWED_IPS: z.string().default('')
    .transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean)),
  INTERNAL_ROUTES_ALLOWED_CIDRS: z.string().default('')
    .transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean)),
  INTERNAL_TRUST_PROXY_HEADERS: booleanString.default(() => false),
  INTERNAL_TRUSTED_PROXY_CIDRS: z.string().default('')
    .transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean)),
  // F0-D8b (DEC-51): quem envia `outbound_send`. `api` = o worker interno da API (padrão do
  // código, testes e dev sem compose); `dedicated` = o processo dz23-worker-omnichannel, que
  // pede o envio pela rota interna /api/internal/omnichannel/outbox/:id/dispatch com o token
  // próprio abaixo (nome de serviço dz23-omnichannel-worker). Nunca os dois.
  OMNICHANNEL_OUTBOX_DISPATCH_MODE: z.enum(['api', 'dedicated']).default('api'),
  OMNICHANNEL_WORKER_SERVICE_TOKEN: optionalNonEmptyString,
});

/** Igual a OMNICHANNEL_WORKER_SERVICE_NAME (omnichannel/outbound-dispatch.service.ts; teste confere). */
const RESERVED_OMNICHANNEL_WORKER_SERVICE_NAME = 'dz23-omnichannel-worker';

const validatedEnvSchema = envSchema.superRefine((value, context) => {
  if (value.TRUST_PROXY_HOPS === 1 && value.TRUST_PROXY_ADDRESSES.length === 0) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['TRUST_PROXY_ADDRESSES'], message: 'TRUST_PROXY_ADDRESS_ALLOWLIST_REQUIRED' });
  }
  if (value.OMNICHANNEL_OUTBOX_DISPATCH_MODE === 'dedicated') {
    const token = value.OMNICHANNEL_WORKER_SERVICE_TOKEN;
    if (!token || isUnsafeInternalServiceToken(token) || token === value.INTERNAL_SERVICE_TOKEN) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['OMNICHANNEL_WORKER_SERVICE_TOKEN'],
        message: 'OMNICHANNEL_WORKER_SERVICE_TOKEN_REQUIRED: com OMNICHANNEL_OUTBOX_DISPATCH_MODE=dedicated, o token do worker precisa ser forte e diferente de INTERNAL_SERVICE_TOKEN.',
      });
    }
  }
  // F0-D8c: o nome do worker dedicado só vale com o token próprio dele. Se o serviço interno
  // padrão pudesse se apresentar com esse nome, o token padrão alcançaria a rota de envio.
  if (value.INTERNAL_SERVICE_NAME === RESERVED_OMNICHANNEL_WORKER_SERVICE_NAME) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['INTERNAL_SERVICE_NAME'], message: `INTERNAL_SERVICE_NAME não pode ser ${RESERVED_OMNICHANNEL_WORKER_SERVICE_NAME} (reservado ao worker dedicado).` });
  }
  if (value.INTERNAL_SERVICE_ALLOWED_NAMES.includes(RESERVED_OMNICHANNEL_WORKER_SERVICE_NAME)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['INTERNAL_SERVICE_ALLOWED_NAMES'], message: `INTERNAL_SERVICE_ALLOWED_NAMES não pode conter ${RESERVED_OMNICHANNEL_WORKER_SERVICE_NAME} (reservado ao worker dedicado).` });
  }
  if (value.CNPJ_LOOKUP_ALLOW_LOOPBACK) {
    if (value.NODE_ENV === 'production') {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['CNPJ_LOOKUP_ALLOW_LOOPBACK'], message: 'CNPJ_LOOKUP_ALLOW_LOOPBACK_FORBIDDEN_IN_PRODUCTION' });
    }
    if (!isLoopbackUrl(value.CNPJ_LOOKUP_BASE_URL)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['CNPJ_LOOKUP_ALLOW_LOOPBACK'], message: 'CNPJ_LOOKUP_ALLOW_LOOPBACK_REQUIRES_LOOPBACK_URL' });
    }
  }
  if (value.INDEX_RATES_PROVIDER === 'simulador') {
    if (value.NODE_ENV === 'production') {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['INDEX_RATES_PROVIDER'], message: 'INDEX_RATES_SIMULATOR_FORBIDDEN_IN_PRODUCTION: em produção use INDEX_RATES_PROVIDER=bcb (ou none).' });
    }
    if (!isLoopbackUrl(value.BCB_SGS_BASE_URL)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['BCB_SGS_BASE_URL'], message: 'INDEX_RATES_SIMULATOR_REQUIRES_LOOPBACK_URL: o simulador roda em 127.0.0.1, localhost ou ::1.' });
    }
  } else if (value.INDEX_RATES_PROVIDER === 'bcb') {
    const bcbUrl = new URL(value.BCB_SGS_BASE_URL);
    if (bcbUrl.protocol !== 'https:') {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['BCB_SGS_BASE_URL'], message: 'BCB_SGS_BASE_URL_MUST_USE_HTTPS: o SGS do Banco Central só é consultado por https.' });
    }
    // F2-FIX15: em produção, só o host oficial (sem porta e sem usuário/senha) — índice de reajuste
    // vindo de outro servidor mudaria o valor cobrado nos contratos.
    if (value.NODE_ENV === 'production'
      && (bcbUrl.hostname !== 'api.bcb.gov.br' || bcbUrl.port !== '' || bcbUrl.username !== '' || bcbUrl.password !== '')) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['BCB_SGS_BASE_URL'], message: 'BCB_SGS_BASE_URL_HOST_NOT_ALLOWED: em produção o SGS do Banco Central é só https://api.bcb.gov.br.' });
    }
  }
  if (value.CREDIT_PROVIDER === 'simulador') {
    if (value.NODE_ENV === 'production') {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['CREDIT_PROVIDER'], message: 'CREDIT_SIMULATOR_FORBIDDEN_IN_PRODUCTION: em produção use CREDIT_PROVIDER=serasa (com a credencial) ou none.' });
    }
    if (!isLoopbackUrl(value.SERASA_BASE_URL)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['SERASA_BASE_URL'], message: 'CREDIT_SIMULATOR_REQUIRES_LOOPBACK_URL: o simulador da Serasa roda em 127.0.0.1, localhost ou ::1.' });
    }
  } else if (value.CREDIT_PROVIDER === 'serasa') {
    if (new URL(value.SERASA_BASE_URL).protocol !== 'https:') {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['SERASA_BASE_URL'], message: 'SERASA_BASE_URL_MUST_USE_HTTPS: a Serasa só é consultada por https.' });
    }
    // F2-FIX6: credencial ausente (ou placeholder) NÃO derruba a subida. A API sobe e a consulta
    // responde 503 CREDIT_PROVIDER_NOT_CONFIGURED ("pronta, aguardando credencial"); ver
    // createCreditCheckProvider/hasSerasaCredential em credit/index.ts.
  }
  if (value.OPEN_FINANCE_PROVIDER === 'simulador') {
    if (value.NODE_ENV === 'production') {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['OPEN_FINANCE_PROVIDER'], message: 'OPEN_FINANCE_SIMULATOR_FORBIDDEN_IN_PRODUCTION: em produção use OPEN_FINANCE_PROVIDER=polp (com a credencial) ou none.' });
    }
    if (value.OPEN_FINANCE_API_BASE_URL !== undefined && !isLoopbackUrl(value.OPEN_FINANCE_API_BASE_URL)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['OPEN_FINANCE_API_BASE_URL'], message: 'OPEN_FINANCE_SIMULATOR_REQUIRES_LOOPBACK_URL: o simulador de Open Finance roda em 127.0.0.1, localhost ou ::1.' });
    }
  } else if (value.OPEN_FINANCE_PROVIDER === 'polp' && value.OPEN_FINANCE_API_BASE_URL !== undefined && !/^https:\/\//iu.test(value.OPEN_FINANCE_API_BASE_URL)) {
    // Sem id e segredo de verdade a API sobe e o Open Finance responde 503 BANKING_NOT_CONFIGURED
    // (createBankingProvider em banking/open-finance/index.ts).
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['OPEN_FINANCE_API_BASE_URL'], message: 'OPEN_FINANCE_BASE_URL_MUST_USE_HTTPS: a Polp só é consultada por https.' });
  }
  if (value.OPEN_FINANCE_REDIRECT_URL !== undefined) {
    let redirect: URL | null;
    try {
      redirect = new URL(value.OPEN_FINANCE_REDIRECT_URL);
    } catch {
      redirect = null;
    }
    if (!redirect || (redirect.protocol !== 'https:' && !(value.NODE_ENV !== 'production' && isLoopbackUrl(value.OPEN_FINANCE_REDIRECT_URL)))) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['OPEN_FINANCE_REDIRECT_URL'], message: 'OPEN_FINANCE_REDIRECT_URL_INVALID: use https (ou loopback fora de produção).' });
    }
  }
  if (value.PAYMENT_PIX_PROVIDER === 'simulador') {
    if (value.NODE_ENV === 'production') {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['PAYMENT_PIX_PROVIDER'], message: 'PIX_SIMULATOR_FORBIDDEN_IN_PRODUCTION: em produção use PAYMENT_PIX_PROVIDER=pix_bcb (com a conexão do PSP de cada empresa) ou none.' });
    }
    if (!isLoopbackUrl(value.PIX_SIMULATOR_URL)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['PIX_SIMULATOR_URL'], message: 'PIX_SIMULATOR_REQUIRES_LOOPBACK_URL: o simulador do Pix roda em 127.0.0.1, localhost ou ::1.' });
    }
  }
  for (const key of ['PAYMENT_BOLETO_PROVIDER', 'PAYMENT_BATCH_PROVIDER'] as const) {
    if (value[key] === 'simulador') {
      if (value.NODE_ENV === 'production') {
        context.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: 'PARTNER_SIMULATOR_FORBIDDEN_IN_PRODUCTION: em produção use asaas (com a credencial) ou none.' });
      }
      if (!isLoopbackUrl(value.PARTNER_SIMULATOR_URL)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ['PARTNER_SIMULATOR_URL'], message: 'PARTNER_SIMULATOR_REQUIRES_LOOPBACK_URL: o simulador do parceiro roda em 127.0.0.1, localhost ou ::1.' });
      }
    } else if (value[key] === 'asaas' && new URL(value.PARTNER_API_BASE_URL).protocol !== 'https:') {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['PARTNER_API_BASE_URL'], message: 'PARTNER_BASE_URL_MUST_USE_HTTPS: o parceiro só é chamado por https.' });
    }
  }
  if (value.PAYMENT_CARD_PROVIDER === 'simulador') {
    if (value.NODE_ENV === 'production') {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['PAYMENT_CARD_PROVIDER'], message: 'PAYMENT_CARD_SIMULATOR_FORBIDDEN_IN_PRODUCTION: em produção use PAYMENT_CARD_PROVIDER=stripe (ou none).' });
    }
    if (!value.STRIPE_CARD_SIMULATOR_URL || !isLoopbackUrl(value.STRIPE_CARD_SIMULATOR_URL)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['STRIPE_CARD_SIMULATOR_URL'], message: 'PAYMENT_CARD_SIMULATOR_REQUIRES_LOOPBACK_URL: o simulador do Stripe roda em 127.0.0.1, localhost ou ::1.' });
    }
  }
  // F3-E7: simulador de mensagens da régua só fora de produção e só em loopback; Zenvia em produção pede credencial.
  for (const key of ['SMS_PROVIDER', 'WHATSAPP_DUNNING_PROVIDER', 'DUNNING_EMAIL_PROVIDER'] as const) {
    if (value[key] === 'simulador') {
      if (value.NODE_ENV === 'production') {
        context.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: 'DUNNING_SIMULATOR_FORBIDDEN_IN_PRODUCTION: em produção a régua não usa o simulador de mensagens.' });
      }
      if (!isLoopbackUrl(value.MESSAGES_SIMULATOR_URL)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ['MESSAGES_SIMULATOR_URL'], message: 'DUNNING_SIMULATOR_REQUIRES_LOOPBACK_URL: o simulador de mensagens roda em 127.0.0.1, localhost ou ::1.' });
      }
    }
  }
  // F6-E1: simulador do e-mail dos relatórios recusado em produção e preso ao loopback.
  for (const issue of reportsEmailEnvIssues(value)) context.addIssue({ code: z.ZodIssueCode.custom, path: [issue.path], message: `${issue.code}: ${issue.message}` });
  // F4-D2 e F4-D3: simuladores fiscais recusados em produção e presos ao loopback.
  checkFocusEnv(value, context);
  // F5-D4: simulador da maquininha recusado em produção e preso ao loopback.
  checkTefEnv(value, context);
  for (const issue of openNotasConfigIssues(value)) context.addIssue({ code: z.ZodIssueCode.custom, path: [issue.path], message: issue.message });
  if (value.SMS_PROVIDER === 'zenvia' && value.NODE_ENV === 'production' && (!value.ZENVIA_API_TOKEN || !value.ZENVIA_SMS_FROM)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['ZENVIA_API_TOKEN'], message: 'ZENVIA_NOT_CONFIGURED: SMS_PROVIDER=zenvia pede ZENVIA_API_TOKEN e ZENVIA_SMS_FROM.' });
  }
  if (value.INTERNAL_ROUTES_ENABLED && isUnsafeInternalServiceToken(value.INTERNAL_SERVICE_TOKEN)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['INTERNAL_SERVICE_TOKEN'],
      message: 'INTERNAL_SERVICE_TOKEN precisa ser um segredo forte e não pode usar valor de exemplo quando as rotas internas estão habilitadas.',
    });
  }
});

export type AppEnv = z.infer<typeof envSchema>;

/** F1-J2: 127.0.0.1, localhost ou ::1 (o host do stub local de CNPJ). */
export function isLoopbackUrl(value: string): boolean {
  const hostname = new URL(value).hostname.replace(/^\[|\]$/gu, '');
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function trimEnvValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeBuildMetadataSource(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sourceCommit = trimEnvValue(source.SOURCE_COMMIT);
  const buildSha = trimEnvValue(source.BUILD_SHA);
  const serviceVersion = trimEnvValue(source.SERVICE_VERSION);
  const evolutionUrl = trimEnvValue(source.EVOLUTION_URL);
  const evolutionApiUrl = trimEnvValue(source.EVOLUTION_API_URL);
  const ollamaUrl = trimEnvValue(source.OLLAMA_URL);
  const ollamaBaseUrl = trimEnvValue(source.OLLAMA_BASE_URL);
  const normalizedSource: NodeJS.ProcessEnv = { ...source };

  if (!evolutionUrl && evolutionApiUrl) {
    normalizedSource.EVOLUTION_URL = evolutionApiUrl;
  }

  if (!ollamaUrl && ollamaBaseUrl) {
    normalizedSource.OLLAMA_URL = ollamaBaseUrl;
  }

  if (sourceCommit && gitShaPattern.test(sourceCommit) && sourceCommit !== buildSha) {
    normalizedSource.BUILD_SHA = sourceCommit;
  }

  if (!serviceVersion || staleServiceVersions.has(serviceVersion)) {
    normalizedSource.SERVICE_VERSION = currentServiceVersion;
  }

  return normalizedSource;
}

/** Definidas e vazias (ou só espaços) que valem como não definidas. */
export function emptySettings(source: NodeJS.ProcessEnv = process.env): string[] {
  return ['TRUST_CDN_CLIENT_HEADER'].filter((key) => source[key] !== undefined && source[key]!.trim() === '');
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  return validatedEnvSchema.parse(normalizeBuildMetadataSource(source));
}

/**
 * FIX-O9 (item 4): o NODE_ENV do PROCESSO, cru (sem validar o resto do ambiente), para as travas de defesa em profundidade que
 * precisam saber se o processo roda em produção fora da montagem da app (ex.: `generatesFinancialEffect`).
 */
export function processNodeEnv(source: NodeJS.ProcessEnv = process.env): string | undefined {
  return source.NODE_ENV;
}

export function loadOptionalDatabaseUrl(source: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = source.DATABASE_URL;
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

export function loadOptionalMigrationDatabaseUrl(source: NodeJS.ProcessEnv = process.env): string | undefined {
  const migrationUrl = source.DATABASE_MIGRATION_URL;
  if (typeof migrationUrl === 'string' && migrationUrl.trim().length > 0) return migrationUrl;
  return loadOptionalDatabaseUrl(source);
}

export function loadOptionalSchedulerDatabaseUrl(source: NodeJS.ProcessEnv = process.env): string | undefined {
  const schedulerUrl = source.DATABASE_SCHEDULER_URL;
  return typeof schedulerUrl === 'string' && schedulerUrl.trim().length > 0 ? schedulerUrl : undefined;
}

export function loadOptionalRotationVerifierDatabaseRole(source: NodeJS.ProcessEnv = process.env): string | undefined {
  const role = source.ROTATION_VERIFIER_DATABASE_ROLE;
  return typeof role === 'string' && role.trim().length > 0 ? role.trim() : undefined;
}

const childProcessEnvironmentKeys = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL',
] as const;

export function loadChildProcessEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of childProcessEnvironmentKeys) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) environment[key] = value;
  }
  return environment;
}

/**
 * F0-D8: variáveis do worker dedicado da fila do omnichannel. Ele não usa o ConfigService da
 * API (não recebe JWT, Redis nem a URL do papel da aplicação); só estas chaves saem daqui e
 * são validadas em scheduler/omnichannel-outbox.runtime.ts.
 */
export const OMNICHANNEL_WORKER_ENV_KEYS = [
  'DATABASE_OMNICHANNEL_WORKER_URL',
  'DATABASE_SSL',
  'DATABASE_CONNECTION_TIMEOUT',
  'DATABASE_STATEMENT_TIMEOUT',
  'DATABASE_IDLE_IN_TRANSACTION_TIMEOUT',
  'DATABASE_LOCK_TIMEOUT',
  'OMNICHANNEL_WORKER_HEALTH_PORT',
  'OMNICHANNEL_WORKER_HEALTH_HOST',
  'OMNICHANNEL_WORKER_INTERVAL_MS',
  'OMNICHANNEL_WORKER_BATCH_SIZE',
  'OMNICHANNEL_WORKER_LEASE_MS',
  // F0-D8b: envio pela rota interna da API (os dois juntos, ou nenhum: só inbound).
  'OMNICHANNEL_API_INTERNAL_URL',
  'OMNICHANNEL_WORKER_SERVICE_TOKEN',
  'OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MS',
  // F0-D8c: prazo do provedor (o do worker precisa ser maior) e o modo, para recusar subir
  // com rota de envio quando quem envia é a API.
  'SOFIA_CHANNEL_SEND_TIMEOUT_MS',
  'OMNICHANNEL_OUTBOX_DISPATCH_MODE',
  'OUTBOX_WORKER_ONCE',
] as const;

export function loadOmnichannelWorkerEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of OMNICHANNEL_WORKER_ENV_KEYS) {
    const value = source[key];
    if (typeof value === 'string') environment[key] = value;
  }
  return environment;
}
