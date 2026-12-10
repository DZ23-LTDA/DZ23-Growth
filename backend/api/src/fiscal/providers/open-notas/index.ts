/**
 * F4-D3: piloto `open_notas_br` — só NFS-e Nacional (DEC-56), atrás da porta `FiscalProviderClientV2`.
 *
 * Junção (o coordenador liga; a D3 não cria `registry.ts` compartilhado porque a D2 também precisa):
 *   - `fiscal/providers/registry.ts`: `open_notas_br: createOpenNotasProvider(env)` (devolve `null`
 *     quando OPEN_NOTAS_BR_MODE=none — o piloto não existe e a D5 nunca roteia para ele);
 *   - `config/env.ts`: OPEN_NOTAS_BR_MODE / OPEN_NOTAS_BR_BASE_URL e `openNotasConfigIssues` no
 *     `superRefine` (produção recusa o simulador);
 *   - `integration-connections/integration-provider.registry.ts`: provedor `open_notas_br` com
 *     `validateOpenNotasCredential` (chave de API cifrada por empresa).
 */
import { OpenNotasAdapter } from './open-notas.adapter.js';
import { OPEN_NOTAS_SIMULATOR_DEFAULT_URL, type OpenNotasMode } from './open-notas.config.js';

export * from './open-notas.adapter.js';
export * from './open-notas.config.js';
export * from './open-notas.mapper.js';

/**
 * Cria o adaptador a partir do ambiente já validado por `loadEnv` (que recusa simulador em produção).
 * Repete a recusa aqui (defesa em profundidade): nunca devolve simulador com NODE_ENV=production.
 */
export function createOpenNotasProvider(env: {
  NODE_ENV: string;
  OPEN_NOTAS_BR_MODE: OpenNotasMode;
  OPEN_NOTAS_BR_BASE_URL?: string | undefined;
}, options: { fetch?: typeof fetch } = {}): OpenNotasAdapter | null {
  if (env.OPEN_NOTAS_BR_MODE === 'none') return null;
  if (env.OPEN_NOTAS_BR_MODE === 'simulador' && env.NODE_ENV === 'production') {
    throw new Error('OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
  }
  const baseUrl = env.OPEN_NOTAS_BR_BASE_URL ?? (env.OPEN_NOTAS_BR_MODE === 'simulador' ? OPEN_NOTAS_SIMULATOR_DEFAULT_URL : undefined);
  if (!baseUrl) throw new Error('OPEN_NOTAS_BR_BASE_URL_REQUIRED');
  return new OpenNotasAdapter({ mode: env.OPEN_NOTAS_BR_MODE, baseUrl, ...(options.fetch ? { fetch: options.fetch } : {}) });
}
