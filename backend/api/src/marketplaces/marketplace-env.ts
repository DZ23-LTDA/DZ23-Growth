/**
 * F7-A6 (REQ-F7-067): o ambiente das lojas. `MARKETPLACE_PROVIDER` = `conexao` (padrão: a conexão da empresa com a loja),
 * `simulador` (o `marketplaces-simulador` local) ou `none` (desligado). Produção recusa o simulador, e ele só roda em loopback.
 *
 * Como `schedule-env.ts` e `tef-env.ts`, não importa nada do servidor: o `config/env.ts` depende deste arquivo (junção).
 */
import { z } from 'zod';

/** R-F7-27: 4700, porque a 4690 é do simulador da maquininha (F5). */
export const MARKETPLACES_SIMULATOR_DEFAULT_PORT = 4700;
export const MARKETPLACES_SIMULATOR_DEFAULT_URL = `http://127.0.0.1:${MARKETPLACES_SIMULATOR_DEFAULT_PORT}`;
export const MARKETPLACE_PROVIDER_SETTINGS = ['conexao', 'simulador', 'none'] as const;
export type MarketplaceProviderSetting = (typeof MARKETPLACE_PROVIDER_SETTINGS)[number];

/** Para espalhar no `envSchema`. */
export const marketplaceEnvShape = {
  MARKETPLACE_PROVIDER: z.enum(MARKETPLACE_PROVIDER_SETTINGS).default('conexao'),
  MARKETPLACES_SIMULATOR_URL: z.string().url().default(MARKETPLACES_SIMULATOR_DEFAULT_URL),
};

export interface MarketplaceEnv {
  NODE_ENV: string;
  MARKETPLACE_PROVIDER: MarketplaceProviderSetting;
  MARKETPLACES_SIMULATOR_URL: string;
}
export type MarketplaceEnvErrorCode = 'MARKETPLACE_SIMULATOR_IN_PRODUCTION' | 'MARKETPLACE_ENV_INVALID';
export interface MarketplaceEnvIssue {
  path: 'MARKETPLACE_PROVIDER' | 'MARKETPLACES_SIMULATOR_URL';
  code: MarketplaceEnvErrorCode;
  message: string;
}

export class MarketplaceEnvError extends Error {
  constructor(readonly code: MarketplaceEnvErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceEnvError';
  }
}

/** http em 127.0.0.1, localhost ou ::1, sem usuário, caminho nem busca. */
export function isMarketplacesSimulatorUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.username === '' && url.password === ''
    && url.pathname === '/' && url.search === '' && url.hash === '';
}

/** Os problemas da combinação (vazio = pode usar). O texto não repete o valor da variável. */
export function marketplaceEnvIssues(env: MarketplaceEnv): MarketplaceEnvIssue[] {
  if (env.MARKETPLACE_PROVIDER !== 'simulador') return [];
  const issues: MarketplaceEnvIssue[] = [];
  if (env.NODE_ENV === 'production') {
    issues.push({ path: 'MARKETPLACE_PROVIDER', code: 'MARKETPLACE_SIMULATOR_IN_PRODUCTION', message: 'Em produção as lojas não usam o simulador.' });
  }
  if (!isMarketplacesSimulatorUrl(env.MARKETPLACES_SIMULATOR_URL)) {
    issues.push({ path: 'MARKETPLACES_SIMULATOR_URL', code: 'MARKETPLACE_ENV_INVALID', message: 'O simulador de lojas roda em http://127.0.0.1, localhost ou ::1, sem caminho.' });
  }
  return issues;
}

export function assertMarketplaceEnv(env: MarketplaceEnv): void {
  const [issue] = marketplaceEnvIssues(env);
  if (issue) throw new MarketplaceEnvError(issue.code, issue.message);
}

/** Lê e confere o ambiente (vazio = ausente). */
export function readMarketplaceEnv(source: Readonly<Record<string, unknown>>): MarketplaceEnv {
  const parsed = z.object({ NODE_ENV: z.string().default('development'), ...marketplaceEnvShape }).safeParse({
    NODE_ENV: source.NODE_ENV || undefined,
    MARKETPLACE_PROVIDER: source.MARKETPLACE_PROVIDER || undefined,
    MARKETPLACES_SIMULATOR_URL: source.MARKETPLACES_SIMULATOR_URL || undefined,
  });
  if (!parsed.success) {
    throw new MarketplaceEnvError('MARKETPLACE_ENV_INVALID', `Ambiente das lojas inválido: ${parsed.error.issues.map((issue) => issue.path.join('.')).join(', ')}`);
  }
  assertMarketplaceEnv(parsed.data);
  return parsed.data;
}
