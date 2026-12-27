/** F7-ON-AUTO: montagem no worker (preparar) e na API (o que a tela lê e o segredo do aviso de cada empresa). */
import { createIssuerConsumerClient, issuerEnabled, type IssuerClientEnv } from './consumer-client.js';
import { postgresIssuerQueue } from './issuer-queue.js';
import { IssuerRound } from './issuer-round.js';
import { postgresIssuerAccountStore } from './issuer-account.repository.js';
import { issuerSetupView, type IssuerScope, type IssuerSetupView } from './issuer-account.types.js';
import { issuerNoticeContext, type PrepareIssuerDeps } from './prepare-issuer.service.js';

import type { DatabaseService } from '../../database/index.js';
import type { IntegrationCredentialCrypto } from '../../integration-connections/integration-credential.crypto.js';
import type { FiscalWebhookTokens } from '../providers/webhook-intake.js';

/** Só endereço https serve ao aviso: o emissor recusa endereço interno, e em desenvolvimento nada é pedido a ele. */
function publicBaseUrl(raw: string | undefined): string | null {
  if (!raw || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  return url.protocol === 'https:' ? url.toString().replace(/\/+$/u, '') : null;
}

export function postgresPrepareIssuerDeps(input: {
  env: IssuerClientEnv & { API_PUBLIC_URL?: string | undefined };
  database: DatabaseService;
  crypto: IntegrationCredentialCrypto;
  /** Cofre com o JWT_SECRET anterior, só durante a troca do segredo. */
  previousCrypto?: Pick<IntegrationCredentialCrypto, 'decrypt'> | undefined;
  tokens: Pick<FiscalWebhookTokens, 'pathFor'>;
  /** `issuerVaultVersion` dos segredos em uso. */
  vault?: string;
  /** Sem a fila (uma empresa pedida à mão), vale a lista do worker. */
  queue?: boolean;
  force?: boolean;
  fetch?: typeof fetch;
}): PrepareIssuerDeps | null {
  const client = createIssuerConsumerClient(input.env, input.fetch ? { fetch: input.fetch } : {});
  if (!client) return null;
  const baseUrl = publicBaseUrl(input.env.API_PUBLIC_URL);
  return {
    store: postgresIssuerAccountStore(input.database),
    client,
    crypto: input.crypto,
    ...(input.previousCrypto ? { previousCrypto: input.previousCrypto } : {}),
    ...(input.vault ? { vault: input.vault } : {}),
    ...(input.queue ? { queue: postgresIssuerQueue(() => input.database.getSchedulerClient()) } : {}),
    round: new IssuerRound({ unlimited: input.force === true }),
    notice: baseUrl ? { baseUrl, urlFor: (scope, connectionId) => `${baseUrl}${input.tokens.pathFor('open_notas_br', scope, connectionId)}` } : null,
    ...(input.force ? { force: true } : {}),
  };
}

export type IssuerSetupReader = (scope: IssuerScope) => Promise<IssuerSetupView>;

export function postgresIssuerSetupReader(database: DatabaseService, env: Pick<IssuerClientEnv, 'NODE_ENV' | 'OPEN_NOTAS_BR_MODE'>, now: () => Date = () => new Date()): IssuerSetupReader {
  const store = postgresIssuerAccountStore(database);
  return async (scope) => issuerSetupView(await store.load(scope), { enabled: issuerEnabled(env), now: now() });
}

/** Segredo do aviso só desta empresa; `null` quando a conexão é da pessoa ou o aviso ainda não foi configurado (vale o do ambiente). */
export function postgresIssuerNoticeSecrets(database: DatabaseService, crypto: Pick<IntegrationCredentialCrypto, 'decrypt'>): (scope: IssuerScope) => Promise<string | null> {
  const store = postgresIssuerAccountStore(database);
  return async (scope) => {
    const { account, connection } = await store.load(scope);
    if (!connection?.managed || !account?.noticeSecretEnvelope) return null;
    return crypto.decrypt(account.noticeSecretEnvelope, issuerNoticeContext(scope, connection.id));
  };
}
