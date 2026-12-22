import { z } from 'zod';

/**
 * F6-E1 (REQ-F6-021): o ambiente do e-mail dos relatórios. `REPORTS_EMAIL_PROVIDER` = `conexao` (padrão: a conexão Resend/SMTP
 * da empresa), `simulador` (o `mensagens-simulador` local) ou `none` (desligado). Produção recusa o simulador e o simulador só
 * funciona em loopback. Mesmas regras em `config/env.ts` (junção), por `reportsEmailEnvIssues`.
 * Como o `tef-env.ts` da F5, este módulo não importa nada do servidor: o `config/env.ts` depende dele, e o porto da régua traria o
 * banco e o Fastify junto (import circular). O endereço e a regra de loopback são os do `dunning/channels/channel.port.ts`.
 */
const MESSAGES_SIMULATOR_DEFAULT_URL = 'http://127.0.0.1:4660';

function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

export const REPORTS_EMAIL_PROVIDERS = ['conexao', 'simulador', 'none'] as const;
export type ReportsEmailProvider = (typeof REPORTS_EMAIL_PROVIDERS)[number];

export type ReportsEmailEnv = { NODE_ENV: string; REPORTS_EMAIL_PROVIDER: ReportsEmailProvider; MESSAGES_SIMULATOR_URL: string };
export type ReportsEmailEnvErrorCode = 'REPORTS_SIMULATOR_IN_PRODUCTION' | 'REPORTS_EMAIL_ENV_INVALID';

const envSchema = z.object({
  NODE_ENV: z.string().default('development'),
  REPORTS_EMAIL_PROVIDER: z.enum(REPORTS_EMAIL_PROVIDERS).default('conexao'),
  MESSAGES_SIMULATOR_URL: z.string().url().default(MESSAGES_SIMULATOR_DEFAULT_URL),
});

export class ReportsEmailEnvError extends Error {
  constructor(readonly code: ReportsEmailEnvErrorCode, message: string) {
    super(message);
    this.name = 'ReportsEmailEnvError';
  }
}

/** Os problemas da combinação (vazio = pode usar). O texto não repete o valor da variável. */
export function reportsEmailEnvIssues(env: ReportsEmailEnv): Array<{ path: keyof ReportsEmailEnv; code: ReportsEmailEnvErrorCode; message: string }> {
  if (env.REPORTS_EMAIL_PROVIDER !== 'simulador') return [];
  if (env.NODE_ENV === 'production') {
    return [{ path: 'REPORTS_EMAIL_PROVIDER', code: 'REPORTS_SIMULATOR_IN_PRODUCTION', message: 'Em produção os relatórios não usam o simulador de mensagens.' }];
  }
  if (!isLoopbackUrl(env.MESSAGES_SIMULATOR_URL)) {
    return [{ path: 'MESSAGES_SIMULATOR_URL', code: 'REPORTS_EMAIL_ENV_INVALID', message: 'O simulador de mensagens roda em http://127.0.0.1, localhost ou ::1.' }];
  }
  return [];
}

/** Lê e confere o ambiente (vazio = ausente). Configuração perigosa ou inválida lança com o código. */
export function readReportsEmailEnv(source: Readonly<Record<string, unknown>>): ReportsEmailEnv {
  const parsed = envSchema.safeParse({
    NODE_ENV: source.NODE_ENV || undefined, REPORTS_EMAIL_PROVIDER: source.REPORTS_EMAIL_PROVIDER || undefined, MESSAGES_SIMULATOR_URL: source.MESSAGES_SIMULATOR_URL || undefined,
  });
  if (!parsed.success) {
    throw new ReportsEmailEnvError('REPORTS_EMAIL_ENV_INVALID', `Ambiente do e-mail dos relatórios inválido: ${parsed.error.issues.map((issue) => issue.path.join('.')).join(', ')}`);
  }
  const issue = reportsEmailEnvIssues(parsed.data)[0];
  if (issue) throw new ReportsEmailEnvError(issue.code, issue.message);
  return parsed.data;
}
