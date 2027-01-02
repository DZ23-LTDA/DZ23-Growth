/**
 * F4-D5: adaptadores das portas do roteador para os módulos que já existem (sem duplicar regra):
 *   - conexões da empresa → `IntegrationConnectionService` (integration_connections, cifradas; só `connected`);
 *   - estabelecimentos → A3 (`EstablishmentBackend`);
 *   - perfil do estabelecimento → C2 (`FiscalProfileService.findAt`, na data de HOJE no fuso do estabelecimento);
 *   - certificados → D6 (`CertificateStore.currentCertificates`, só metadados);
 *   - envio do A1 ao emissor (porta da D6) → o `open_notas_br` pela porta v2 (`uploadCertificate`).
 */
import { businessDateOf, DEFAULT_BUSINESS_TIME_ZONE, isBusinessTimeZone } from '../../../../shared/src/business-date.js';
import { ProviderError } from './provider-errors.js';

import type { IntegrationProviderId, IntegrationScope } from '../../integration-connections/integration-connection.types.js';
import type { CertificateProviderGateway, CertificateProviderResolver } from '../certificates/certificate.service.js';
import type { CertificateStore } from '../certificates/certificate-metadata.repository.js';
import type { DocumentKind, FiscalEnvironment, FiscalProviderId, ProviderCredential } from './fiscal-provider.port.js';
import type {
  FiscalProviderConnections,
  FiscalProviderSource,
  FiscalRoutingEstablishment,
  FiscalRoutingEstablishments,
  FiscalRoutingProfile,
  FiscalRoutingProfiles,
  FiscalRoutingScope,
} from './router.js';
import type { FiscalWebhookConnectionLookup } from './webhook-intake.js';

/* ------------------------------------------------------------------------------------------------ conexões */

export interface IntegrationRuntimeLookup {
  resolveRuntimeCredential(scope: IntegrationScope, providerId: IntegrationProviderId): Promise<{ apiKey: string; baseUrl?: string; connectionRef?: string } | undefined>;
  /** F4-FOCUS-PONTE: conjunto cifrado da conexão (a Focus guarda ali o RNTRC do transportador, opcional). */
  resolveRuntimeCredentialSet?(scope: IntegrationScope, providerId: IntegrationProviderId): Promise<{ credentials: Readonly<Record<string, unknown>> } | undefined>;
  resolveRuntimeConnectionById(id: string, providerId: IntegrationProviderId): Promise<{ tenantId: string; companyId: string } | undefined>;
}

/**
 * Credencial decifrada só para a chamada; conexão em erro ou pendente = sem conexão. Focus: o RNTRC do transportador (se
 * cadastrado no conjunto cifrado da conexão) vai em `registrations.rntrc` — só na memória da chamada.
 */
export function connectionsFromIntegrationService(service: Pick<IntegrationRuntimeLookup, 'resolveRuntimeCredential' | 'resolveRuntimeCredentialSet'>): FiscalProviderConnections {
  return {
    async credential(scope, providerId): Promise<ProviderCredential | null> {
      const found = await service.resolveRuntimeCredential({ tenantId: scope.tenantId, companyId: scope.companyId }, providerId);
      if (!found || !found.apiKey) return null;
      // F4-FIX-DS-D (item 7): a identidade da conexão acompanha a credencial (a nota guarda a do envio).
      const identity = found.connectionRef ? { connectionRef: found.connectionRef } : {};
      // A URL do open_notas_br é do servidor (ambiente); a da Focus é conferida pelo adaptador contra o ambiente da nota.
      if (providerId !== 'focus_nfe') return { apiKey: found.apiKey, ...identity };
      const set = await service.resolveRuntimeCredentialSet?.({ tenantId: scope.tenantId, companyId: scope.companyId }, providerId);
      const rntrc = set?.credentials.rntrc;
      return {
        apiKey: found.apiKey,
        ...(found.baseUrl ? { baseUrl: found.baseUrl } : {}),
        ...(typeof rntrc === 'string' && /^\d{8}$/u.test(rntrc) ? { registrations: { rntrc } } : {}),
        ...identity,
      };
    },
  };
}

/** Empresa da conexão do token do aviso (política `integration_connections_app_webhook_lookup`, F0-C4). */
export function webhookConnectionsFromIntegrationService(service: Pick<IntegrationRuntimeLookup, 'resolveRuntimeConnectionById'>): FiscalWebhookConnectionLookup {
  return {
    async findConnection(connectionId, providerId) {
      const found = await service.resolveRuntimeConnectionById(connectionId, providerId);
      return found ? { tenantId: found.tenantId, companyId: found.companyId } : null;
    },
  };
}

/* ------------------------------------------------------------------------------------------ estabelecimentos */

export interface RoutingEstablishmentRow {
  id: string;
  cnpj: string;
  active: boolean;
  isHeadOffice: boolean;
  timeZone: string;
  uf?: string | null;
}

export interface EstablishmentRowsSource {
  transaction<T>(scope: FiscalRoutingScope, work: (tx: unknown) => Promise<T>): Promise<T>;
  repository: {
    find(tx: unknown, scope: FiscalRoutingScope, id: string): Promise<RoutingEstablishmentRow | null>;
    list(tx: unknown, scope: FiscalRoutingScope): Promise<RoutingEstablishmentRow[]>;
  };
}

export interface FiscalEstablishmentsSource extends FiscalRoutingEstablishments {
  find(scope: FiscalRoutingScope, establishmentId: string): Promise<(FiscalRoutingEstablishment & { timeZone: string; isHeadOffice: boolean }) | null>;
  list(scope: FiscalRoutingScope): Promise<Array<FiscalRoutingEstablishment & { timeZone: string; isHeadOffice: boolean }>>;
  /** CNPJ da matriz ativa (para conferir a chave do open_notas_br ao conectar). */
  headOfficeCnpj(scope: FiscalRoutingScope): Promise<string | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function establishmentsFromBackend(backend: EstablishmentRowsSource): FiscalEstablishmentsSource {
  const view = (row: RoutingEstablishmentRow) => ({ id: row.id, cnpj: row.cnpj, active: row.active, timeZone: row.timeZone, isHeadOffice: row.isHeadOffice,
    ...(row.uf ? { uf: row.uf } : {}) });
  const list = (scope: FiscalRoutingScope) => backend.transaction(scope, (tx) => backend.repository.list(tx, scope));
  return {
    async find(scope, establishmentId) {
      if (!UUID.test(establishmentId)) return null;
      const row = await backend.transaction(scope, (tx) => backend.repository.find(tx, scope, establishmentId));
      return row ? view(row) : null;
    },
    async list(scope) {
      return (await list(scope)).map(view);
    },
    async headOfficeCnpj(scope) {
      return (await list(scope)).find((row) => row.isHeadOffice && row.active)?.cnpj ?? null;
    },
  };
}

/* ------------------------------------------------------------------------------------------------- perfil */

interface FoundProfile {
  fiscalProviderOverride: 'focus_nfe' | null;
  fiscalProviderModels?: readonly DocumentKind[] | null;
  emissionEnvironment: 'homologacao' | 'producao';
}

export interface ProfileFinder {
  findAt(scope: FiscalRoutingScope, establishmentId: string, factDate: string, knownAt?: Date | string): Promise<FoundProfile | null>;
  findManyAt?(scope: FiscalRoutingScope, wanted: ReadonlyArray<{ establishmentId: string; factDate: string }>, knownAt?: Date | string): Promise<Map<string, FoundProfile>>;
}

const routingProfileOf = (found: FoundProfile): FiscalRoutingProfile => ({
  fiscalProviderOverride: found.fiscalProviderOverride, fiscalProviderModels: found.fiscalProviderModels ?? null, emissionEnvironment: found.emissionEnvironment,
});
const timeZoneOf = (establishment: { timeZone: string } | null) => (establishment && isBusinessTimeZone(establishment.timeZone) ? establishment.timeZone : DEFAULT_BUSINESS_TIME_ZONE);

/** Perfil vigente HOJE no fuso do estabelecimento, como conhecido agora (relógio injetado). */
export function profilesFromService(
  service: ProfileFinder,
  establishments: Pick<FiscalEstablishmentsSource, 'find'>,
  clock: { now(): Date },
): FiscalRoutingProfiles {
  return {
    async current(scope, establishmentId): Promise<FiscalRoutingProfile | null> {
      const establishment = await establishments.find(scope, establishmentId);
      const now = clock.now();
      const found = await service.findAt(scope, establishmentId, businessDateOf(now, timeZoneOf(establishment)), now);
      return found ? routingProfileOf(found) : null;
    },
    ...(service.findManyAt
      ? {
        async currentOf(scope: FiscalRoutingScope, known: ReadonlyArray<{ id: string; timeZone: string }>) {
          const now = clock.now();
          const found = await service.findManyAt!(scope, known.map((item) => ({ establishmentId: item.id, factDate: businessDateOf(now, timeZoneOf(item)) })), now);
          return new Map([...found].map(([id, profile]) => [id, routingProfileOf(profile)]));
        },
      }
      : {}),
  };
}

/** A Focus (ponte) está escolhida em algum estabelecimento ativo da empresa, para algum modelo? (cartão de saúde) */
export async function focusReserveEnabled(scope: FiscalRoutingScope, establishments: Pick<FiscalEstablishmentsSource, 'list'>, profiles: FiscalRoutingProfiles): Promise<boolean> {
  const active = (await establishments.list(scope)).filter((establishment) => establishment.active);
  if (profiles.currentOf) return [...(await profiles.currentOf(scope, active)).values()].some((profile) => profile.fiscalProviderOverride === 'focus_nfe');
  for (const establishment of active) {
    if ((await profiles.current(scope, establishment.id))?.fiscalProviderOverride === 'focus_nfe') return true;
  }
  return false;
}

/* ------------------------------------------------------------------------------------------- certificados */

export interface FiscalCertificateSummary {
  establishmentId: string;
  notAfter: string;
}

export interface FiscalCertificatesSource {
  /** Certificado atual que vence primeiro, entre os estabelecimentos da empresa (só metadados). */
  soonest(scope: FiscalRoutingScope): Promise<FiscalCertificateSummary | null>;
}

export function certificatesFromStore(store: Pick<CertificateStore<unknown>, 'transaction' | 'currentCertificates'>): FiscalCertificatesSource {
  return {
    async soonest(scope) {
      const rows = await store.transaction(scope, (tx) => store.currentCertificates(tx, scope));
      const sorted = [...rows].sort((left, right) => Date.parse(left.notAfter) - Date.parse(right.notAfter));
      const first = sorted[0];
      return first ? { establishmentId: first.establishmentId, notAfter: first.notAfter } : null;
    },
  };
}

/**
 * Porta da D6 (`CertificateProviderResolver`): o A1 vai ao EMISSOR PRINCIPAL (`open_notas_br`, DEC-69) da empresa, com
 * a credencial decifrada só para a chamada. Sem emissor ligado, sem conexão validada ou sem o método na porta → `null`
 * (a D6 responde 409 FISCAL_PROVIDER_NOT_CONNECTED, "Pronto, aguardando credencial"). O CSC só vai ao emissor quando a
 * porta dele tiver `setNfceCsc` (o `open_notas_br` ainda não publicou a rota da ONB-073: fica só no cofre do DZ23).
 */
export function certificateProvidersFrom(deps: { providers: FiscalProviderSource; connections: FiscalProviderConnections }): CertificateProviderResolver {
  const providerId: FiscalProviderId = 'open_notas_br';
  return async (scope) => {
    const client = deps.providers.get(providerId);
    if (!client?.uploadCertificate) return null;
    const credential = await deps.connections.credential(scope, providerId);
    if (!credential) return null;
    const environment: FiscalEnvironment = deps.providers.isSimulator(providerId) ? 'simulacao' : 'homologacao';
    const context = (establishmentId: string, cnpj: string) => ({
      tenantId: scope.tenantId, companyId: scope.companyId, establishmentId, emitterCnpj: cnpj, environment, credential,
    });
    const gateway: CertificateProviderGateway = {
      providerId,
      async uploadCertificate(input) {
        const receipt = await client.uploadCertificate!(context(input.establishmentId, input.cnpj), {
          alias: input.alias, pfx: input.pfx, password: input.password, sha256Fingerprint: input.sha256Fingerprint,
        });
        // O emissor diz ter guardado um certificado de outra raiz de CNPJ: nada é gravado no DZ23.
        if (receipt.cnpj !== null && receipt.cnpj.slice(0, 8) !== input.cnpj.slice(0, 8)) {
          throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'O emissor fiscal registrou o certificado com outra raiz de CNPJ. Nada foi guardado no DZ23.' });
        }
        return { providerCertificateRef: receipt.providerCertificateRef, sha256Fingerprint: receipt.sha256Fingerprint };
      },
      ...(client.setNfceCsc
        ? {
          async setNfceCsc(input: { establishmentId: string; cnpj: string; uf: string | null; cscId: string; csc: string }) {
            await client.setNfceCsc!(context(input.establishmentId, input.cnpj), { uf: input.uf, cscId: input.cscId, csc: input.csc });
          },
        }
        : {}),
      // F4-PEND-SRV (item 1): só quando o emissor tem a rota de remoção (open_notas_br).
      ...(client.removeCertificate
        ? {
          async removeCertificate(input: { establishmentId: string; cnpj: string; providerCertificateRef: string | null; sha256Fingerprint: string }) {
            return client.removeCertificate!(context(input.establishmentId, input.cnpj), {
              providerCertificateRef: input.providerCertificateRef, sha256Fingerprint: input.sha256Fingerprint,
            });
          },
        }
        : {}),
    };
    return gateway;
  };
}
