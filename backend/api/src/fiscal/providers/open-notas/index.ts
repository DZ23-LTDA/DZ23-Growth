/**
 * F4-D3 / F4-D3b (DEC-69): `open_notas_br` atrás da porta `FiscalProviderClientV2` — o EMISSOR PRINCIPAL de todos os
 * modelos com motor. Dois contratos lado a lado:
 *   - v2 (padrão, `OPEN_NOTAS_BR_CONTRACT=2`): `v2/client.ts`, rotas `/v2/{modelo}/documentos` (planos/
 *     open-notas-br-requisitos-dz23.md), multi-modelo;
 *   - v1 (`OPEN_NOTAS_BR_CONTRACT=1`): piloto da D3, `/v1/emissoes` (API 0.7.0), só NFS-e Nacional — fica até o
 *     `open_notas_br` publicar o `/v2`.
 *
 * Junção (o coordenador liga):
 *   - `fiscal/providers/registry.ts` (D5): `open_notas_br: createOpenNotasProvider(env)` (devolve `null` com
 *     OPEN_NOTAS_BR_MODE=none);
 *   - `config/env.ts`: OPEN_NOTAS_BR_MODE (padrão por `resolveOpenNotasMode`), OPEN_NOTAS_BR_BASE_URL,
 *     OPEN_NOTAS_BR_CONTRACT (`parseOpenNotasContract`), OPEN_NOTAS_BR_WEBHOOK_SECRET(S) e `openNotasConfigIssues` no
 *     `superRefine` (produção recusa o simulador);
 *   - `integration-connections/integration-provider.registry.ts`: provedor `open_notas_br` com
 *     `validateOpenNotasCredential` (chave de API cifrada por empresa).
 */
import { OpenNotasAdapter } from './open-notas.adapter.js';
import {
  OPEN_NOTAS_SIMULATOR_DEFAULT_URL,
  parseOpenNotasContract,
  resolveOpenNotasMode,
  type OpenNotasContract,
  type OpenNotasMode,
} from './open-notas.config.js';
import { OpenNotasV2Adapter } from './v2/client.js';

export * from './certificates.js';
export * from './open-notas.adapter.js';
export * from './open-notas.config.js';
export * from './open-notas.mapper.js';
export * from './v2/client.js';
export * from './v2/envelope.mapper.js';
export * from './v2/errors-v2.js';
export * from './v2/models/index.js';
export * from './v2/status-v2.js';
export * from './v2/webhook-v2.js';

/**
 * Cria o adaptador a partir do ambiente já validado por `loadEnv` (que recusa simulador em produção). Repete a recusa
 * aqui (defesa em profundidade): nunca devolve simulador com NODE_ENV=production. Contrato 2 é o padrão.
 */
export function createOpenNotasProvider(env: {
  NODE_ENV: string;
  OPEN_NOTAS_BR_MODE?: OpenNotasMode | undefined;
  OPEN_NOTAS_BR_BASE_URL?: string | undefined;
  OPEN_NOTAS_BR_CONTRACT?: OpenNotasContract | string | undefined;
  /** Segredos do aviso (o atual e o anterior na rotação), só do backend. */
  OPEN_NOTAS_BR_WEBHOOK_SECRETS?: readonly string[] | undefined;
}, options: { fetch?: typeof fetch } = {}): OpenNotasAdapter | OpenNotasV2Adapter | null {
  const mode = resolveOpenNotasMode(env);
  if (mode === 'none') return null;
  if (mode === 'simulador' && env.NODE_ENV === 'production') {
    throw new Error('OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
  }
  const baseUrl = env.OPEN_NOTAS_BR_BASE_URL ?? (mode === 'simulador' ? OPEN_NOTAS_SIMULATOR_DEFAULT_URL : undefined);
  if (!baseUrl) throw new Error('OPEN_NOTAS_BR_BASE_URL_REQUIRED');
  const contract = parseOpenNotasContract(env.OPEN_NOTAS_BR_CONTRACT);
  const fetchOption = options.fetch ? { fetch: options.fetch } : {};
  if (contract === 1) return new OpenNotasAdapter({ mode, baseUrl, ...fetchOption });
  return new OpenNotasV2Adapter({ mode, baseUrl, webhookSecrets: env.OPEN_NOTAS_BR_WEBHOOK_SECRETS ?? [], ...fetchOption });
}
