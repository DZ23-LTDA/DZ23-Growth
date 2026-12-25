/**
 * F4-D5: registro dos provedores fiscais do servidor. ARQUIVO DE JUNÇÃO a partir daqui: um provedor novo entra com UMA
 * linha em `FISCAL_PROVIDER_FACTORIES` (fábrica que lê o ambiente já validado por `loadEnv`).
 *
 *   - `open_notas_br` (D3/D3b, DEC-69): emissor PADRÃO de todos os modelos. `createOpenNotasProvider` devolve `null` com
 *     `OPEN_NOTAS_BR_MODE=none`, o v2 por padrão e o v1 com `OPEN_NOTAS_BR_CONTRACT=1`; recusa simulador em produção.
 *   - `focus_nfe` (D2 + F4-FOCUS-PONTE): PONTE (o roteador a escolhe quando o perfil do estabelecimento a liga, para todos
 *     os modelos ou só os da lista). Simulador com `FISCAL_SIMULATOR=on` (recusado em produção pela fábrica). Recebe a fonte
 *     dos nomes de município (`cityNames`) que a Focus exige no corpo do CT-e e do MDF-e.
 *
 * Segredos do aviso (webhook) vêm do ambiente e são por AMBIENTE (decisão da D5, PEND-62): `OPEN_NOTAS_BR_WEBHOOK_SECRET`
 * (+ `_PREVIOUS` na rotação) e `FOCUS_NFE_WEBHOOK_AUTH`. A empresa é identificada pelo token secreto no CAMINHO
 * (`webhook-intake.ts`), nunca pelo corpo; o aviso só agenda reconsulta, então o segredo por ambiente não dá a
 * ninguém poder de mudar nota.
 *
 * A credencial de cada empresa NÃO está aqui: fica cifrada em `integration_connections` e o roteador a decifra só para
 * a chamada.
 */
import { createFocusProviderAdapter } from './focus/index.js';
import { createOpenNotasProvider, resolveOpenNotasMode, type OpenNotasMode } from './open-notas/index.js';
import { leavingPort } from '../../security/leaving-port.js';

import type { FiscalProviderClientV2, FiscalProviderId } from './fiscal-provider.port.js';
import type { FocusCityNames } from './focus/index.js';
import type { FiscalProviderSource } from './router.js';

/** Recorte do ambiente que o registro lê (nomes de `config/env.ts`; nunca impressos). */
export interface FiscalProviderRegistryEnv {
  NODE_ENV: string;
  OPEN_NOTAS_BR_MODE?: OpenNotasMode | undefined;
  OPEN_NOTAS_BR_BASE_URL?: string | undefined;
  OPEN_NOTAS_BR_CONTRACT?: string | number | undefined;
  OPEN_NOTAS_BR_WEBHOOK_SECRET?: string | undefined;
  OPEN_NOTAS_BR_WEBHOOK_SECRET_PREVIOUS?: string | undefined;
  /** Junção da D2 (ainda pode faltar no `env.ts`): ausente = `off`. */
  FISCAL_SIMULATOR?: 'off' | 'on' | undefined;
  FOCUS_NFE_SIMULATOR_URL?: string | undefined;
  FOCUS_NFE_WEBHOOK_AUTH?: string | undefined;
  FOCUS_NFE_WEBHOOK_HEADER?: string | undefined;
}

export type FiscalProviderMode = 'real' | 'simulador' | 'desligado';

export interface FiscalProviderRegistry extends FiscalProviderSource {
  mode(id: FiscalProviderId): FiscalProviderMode;
}

export interface FiscalProviderRegistryOptions {
  fetch?: typeof fetch;
  /** Nomes oficiais de município (tabela IBGE do DZ23) para a Focus. */
  cityNames?: FocusCityNames;
}

type Factory = (env: FiscalProviderRegistryEnv, options: FiscalProviderRegistryOptions) => { client: FiscalProviderClientV2 | null; simulator: boolean };

export const FOCUS_SIMULATOR_DEFAULT_URL = 'http://127.0.0.1:4670';

export const FISCAL_PROVIDER_FACTORIES: Readonly<Record<FiscalProviderId, Factory>> = Object.freeze({
  open_notas_br: (env, { fetch: fetchImpl }) => ({
    client: createOpenNotasProvider({
      NODE_ENV: env.NODE_ENV,
      OPEN_NOTAS_BR_MODE: env.OPEN_NOTAS_BR_MODE,
      OPEN_NOTAS_BR_BASE_URL: env.OPEN_NOTAS_BR_BASE_URL,
      OPEN_NOTAS_BR_CONTRACT: env.OPEN_NOTAS_BR_CONTRACT === undefined ? undefined : String(env.OPEN_NOTAS_BR_CONTRACT),
      OPEN_NOTAS_BR_WEBHOOK_SECRETS: [env.OPEN_NOTAS_BR_WEBHOOK_SECRET, env.OPEN_NOTAS_BR_WEBHOOK_SECRET_PREVIOUS]
        .filter((secret): secret is string => typeof secret === 'string' && secret.length > 0),
    }, fetchImpl ? { fetch: fetchImpl } : {}),
    simulator: resolveOpenNotasMode(env) === 'simulador',
  }),
  focus_nfe: (env, options) => ({
    client: createFocusProviderAdapter({
      NODE_ENV: env.NODE_ENV,
      FISCAL_SIMULATOR: env.FISCAL_SIMULATOR ?? 'off',
      FOCUS_NFE_SIMULATOR_URL: env.FOCUS_NFE_SIMULATOR_URL ?? FOCUS_SIMULATOR_DEFAULT_URL,
      FOCUS_NFE_WEBHOOK_AUTH: env.FOCUS_NFE_WEBHOOK_AUTH,
      FOCUS_NFE_WEBHOOK_HEADER: env.FOCUS_NFE_WEBHOOK_HEADER,
    }, { ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.cityNames ? { cityNames: options.cityNames } : {}) }),
    simulator: (env.FISCAL_SIMULATOR ?? 'off') === 'on',
  }),
});

/** Monta os provedores UMA vez (na subida da app ou do worker). Falha de configuração derruba a subida (nunca calada). */
export function createFiscalProviderRegistry(env: FiscalProviderRegistryEnv, options: FiscalProviderRegistryOptions = {}): FiscalProviderRegistry {
  const built = new Map<FiscalProviderId, { client: FiscalProviderClientV2 | null; simulator: boolean }>();
  for (const [id, factory] of Object.entries(FISCAL_PROVIDER_FACTORIES) as Array<[FiscalProviderId, Factory]>) {
    const { client, simulator } = factory(env, options);
    // F7-FIX-K4C (A1): todo emissor é uma saída do DZ23; dizer o que ele faz e ler um aviso que chegou, não.
    built.set(id, { client: client && leavingPort('nota fiscal', client, ['capabilities', 'verifyWebhook']), simulator });
  }
  return {
    get: (id) => built.get(id)?.client ?? null,
    isSimulator: (id) => built.get(id)?.simulator === true && built.get(id)?.client !== null,
    mode(id) {
      const entry = built.get(id);
      if (!entry?.client) return 'desligado';
      return entry.simulator ? 'simulador' : 'real';
    },
  };
}
