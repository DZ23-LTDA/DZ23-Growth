/**
 * F4-D5: o conjunto montado UMA vez na subida (app e worker): registro de provedores + roteador + fontes (conexões,
 * estabelecimentos, perfil, certificados) + porta de envio do A1 (D6). O cartão de saúde (`fiscal-health.ts`) e o worker
 * da D4 leem o conjunto ligado por `bindFiscalProviderRuntime` (o mesmo padrão de `useFiscalRecheckProviders`).
 */
import { FiscalReferenceService, PostgresFiscalReferenceRepository } from '../../fiscal-reference/index.js';
import { postgresCertificateStore } from '../certificates/certificate-metadata.repository.js';
import { fiscalReferenceMunicipalityNames } from '../dce/dce-data.js';
import { postgresEstablishmentBackend } from '../../establishments/establishment.service.js';
import { FiscalProfileService } from '../profile/fiscal-profile.service.js';
import { carrierRntrcLookup, postgresCarrierSettingsStore } from '../transport/carrier-settings.js';
import { postgresFiscalProfileBackend } from '../profile/fiscal-profile.repository.js';
import { createFiscalProviderRegistry } from './registry.js';
import { createFiscalProviderRouter } from './router.js';
import {
  certificateProvidersFrom,
  certificatesFromStore,
  connectionsFromIntegrationService,
  establishmentsFromBackend,
  profilesFromService,
  webhookConnectionsFromIntegrationService,
} from './routing-sources.js';

import type { DatabaseService } from '../../database/index.js';
import type { OpenNotasConnectionOptions } from '../../integration-connections/integration-provider.registry.js';
import type { CertificateProviderResolver } from '../certificates/certificate.service.js';
import type { FiscalProviderRegistry, FiscalProviderRegistryEnv } from './registry.js';
import type { FiscalProviderConnections, FiscalProviderRouter, FiscalProviderRouterDeps, FiscalRoutingProfiles } from './router.js';
import type {
  EstablishmentRowsSource,
  FiscalCertificatesSource,
  FiscalEstablishmentsSource,
  IntegrationRuntimeLookup,
} from './routing-sources.js';
import type { FiscalWebhookConnectionLookup } from './webhook-intake.js';

export interface FiscalProviderRuntime {
  registry: FiscalProviderRegistry;
  router: FiscalProviderRouter;
  connections: FiscalProviderConnections;
  webhookConnections: FiscalWebhookConnectionLookup;
  establishments: FiscalEstablishmentsSource;
  profiles: FiscalRoutingProfiles;
  certificates: FiscalCertificatesSource | null;
  /** Porta da D6 (`registerFiscalCertificateRoutes(app, { providers })`). */
  certificateProviders: CertificateProviderResolver;
  clock: { now(): Date };
}

export function assembleFiscalProviderRuntime(parts: {
  registry: FiscalProviderRegistry;
  connections: FiscalProviderConnections;
  webhookConnections: FiscalWebhookConnectionLookup;
  establishments: FiscalEstablishmentsSource;
  profiles: FiscalRoutingProfiles;
  certificates?: FiscalCertificatesSource | null;
  clock?: { now(): Date };
  /** FIX-O9 (item 10): RNTRC do cadastro do estabelecimento (Focus). */
  carrier?: FiscalProviderRouterDeps['carrier'];
}): FiscalProviderRuntime {
  const router = createFiscalProviderRouter({
    providers: parts.registry, connections: parts.connections, establishments: parts.establishments, profiles: parts.profiles,
    ...(parts.carrier ? { carrier: parts.carrier } : {}),
  });
  return {
    registry: parts.registry,
    router,
    connections: parts.connections,
    webhookConnections: parts.webhookConnections,
    establishments: parts.establishments,
    profiles: parts.profiles,
    certificates: parts.certificates ?? null,
    certificateProviders: certificateProvidersFrom({ providers: parts.registry, connections: parts.connections }),
    clock: parts.clock ?? { now: () => new Date() },
  };
}

/** Montagem padrão (Postgres, papel dz23_app no escopo da empresa; credenciais do cofre de integration_connections). */
export function createPostgresFiscalProviderRuntime(deps: {
  env: FiscalProviderRegistryEnv;
  database: DatabaseService;
  integrationConnections: IntegrationRuntimeLookup;
  clock?: { now(): Date };
  fetch?: typeof fetch;
}): FiscalProviderRuntime {
  const clock = deps.clock ?? { now: () => new Date() };
  const establishments = establishmentsFromBackend(postgresEstablishmentBackend(deps.database) as unknown as EstablishmentRowsSource);
  const profiles = profilesFromService(new FiscalProfileService({ backend: postgresFiscalProfileBackend(deps.database), clock }), establishments, clock);
  return assembleFiscalProviderRuntime({
    registry: createFiscalProviderRegistry(deps.env, {
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      // F4-FOCUS-PONTE: a Focus exige o nome do município no corpo (CT-e, MDF-e); vem da tabela oficial do IBGE do DZ23.
      cityNames: fiscalReferenceMunicipalityNames(new FiscalReferenceService({ repository: new PostgresFiscalReferenceRepository(deps.database) })),
    }),
    connections: connectionsFromIntegrationService(deps.integrationConnections),
    webhookConnections: webhookConnectionsFromIntegrationService(deps.integrationConnections),
    establishments,
    profiles,
    certificates: certificatesFromStore(postgresCertificateStore(deps.database)),
    carrier: carrierRntrcLookup(postgresCarrierSettingsStore(deps.database)),
    clock,
  });
}

/**
 * Opção `openNotas` do `IntegrationProviderRegistry` (conectar a chave do emissor): URL e modo do ambiente; o CNPJ
 * esperado é o da matriz ativa da empresa (A3), lido no escopo dela.
 */
export function openNotasConnectionOptionsFrom(deps: { env: FiscalProviderRegistryEnv; database: DatabaseService }): OpenNotasConnectionOptions {
  const establishments = establishmentsFromBackend(postgresEstablishmentBackend(deps.database) as unknown as EstablishmentRowsSource);
  return {
    NODE_ENV: deps.env.NODE_ENV,
    OPEN_NOTAS_BR_MODE: deps.env.OPEN_NOTAS_BR_MODE,
    OPEN_NOTAS_BR_BASE_URL: deps.env.OPEN_NOTAS_BR_BASE_URL,
    companyCnpj: (scope) => establishments.headOfficeCnpj(scope),
  };
}

const holder: { current: FiscalProviderRuntime | null } = { current: null };

/** Liga (ou desliga, com `null`) o conjunto usado pelo cartão de saúde fiscal. */
export function bindFiscalProviderRuntime(runtime: FiscalProviderRuntime | null): void {
  holder.current = runtime;
}

export function boundFiscalProviderRuntime(): FiscalProviderRuntime | null {
  return holder.current;
}
