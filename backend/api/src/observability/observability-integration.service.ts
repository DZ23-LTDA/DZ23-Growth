import { randomUUID } from 'node:crypto';

import { assertSafeIntegrationBaseUrl } from '../integration-connections/integration-base-url.security.js';
import { IntegrationCredentialCrypto } from '../integration-connections/integration-credential.crypto.js';
import { fetchPinnedPublicUrl } from '../security/public-network-fetch.js';
import { ObservabilityError } from './observability.types.js';

import type { ObservabilityRepository } from './observability.repository.js';
import type { ObservabilityIntegration, ObservabilityProvider, ObservabilityScope } from './observability.types.js';

type Validator = (input: { endpoint: string; apiKey?: string; signal: AbortSignal }) => Promise<void>;

export class ObservabilityIntegrationService {
  private readonly crypto: IntegrationCredentialCrypto;

  constructor(
    private readonly repository: ObservabilityRepository,
    encryptionSecret: string,
    private readonly validateEndpoint: Validator = defaultValidator,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.crypto = new IntegrationCredentialCrypto({ secret: encryptionSecret, keyId: 'observability-v1' });
  }

  async list(scope: ObservabilityScope): Promise<ObservabilityIntegration[]> {
    validateScope(scope);
    return this.repository.listIntegrations(scope);
  }

  async create(input: { scope: ObservabilityScope; actorId: string; requestId: string; provider: ObservabilityProvider; label: string; endpoint: string; apiKey?: string }): Promise<ObservabilityIntegration> {
    validateScope(input.scope);
    const id = randomUUID();
    const now = this.now();
    let endpoint: string;
    let apiKey: string | undefined;
    try {
      endpoint = assertSafeIntegrationBaseUrl(input.endpoint);
      apiKey = optionalSecret(input.apiKey);
      await this.validateEndpoint({ endpoint, ...(apiKey ? { apiKey } : {}), signal: AbortSignal.timeout(8_000) });
    } catch (error) {
      await this.denied(input, id, errorCode(error), now);
      throw normalizeValidationError(error);
    }
    const integration: ObservabilityIntegration = {
      ...input.scope, id, provider: input.provider, label: required(input.label, 'label', 120), endpoint,
      ...(apiKey ? { credentialEnvelope: this.crypto.encrypt(apiKey, cryptoContext(input.scope, id)) } : {}),
      enabled: true, status: 'connected', lastTestedAt: now, createdAt: now, updatedAt: now,
    };
    return this.repository.saveIntegration({ integration, audit: audit(input, id, 'integration.saved', 'success', now) });
  }

  async setEnabled(input: { scope: ObservabilityScope; id: string; enabled: boolean; actorId: string; requestId: string }): Promise<ObservabilityIntegration> {
    validateScope(input.scope);
    const current = await this.repository.findIntegration(input.scope, input.id);
    const now = this.now();
    if (!current) {
      await this.denied(input, input.id, 'OBSERVABILITY_INTEGRATION_NOT_FOUND', now);
      throw new ObservabilityError('OBSERVABILITY_INTEGRATION_NOT_FOUND', 'Integration was not found.', 404);
    }
    if (input.enabled && !current.enabled) {
      const apiKey = current.credentialEnvelope ? this.crypto.decrypt(current.credentialEnvelope, cryptoContext(current, current.id)) : undefined;
      try {
        await this.validateEndpoint({ endpoint: current.endpoint, ...(apiKey ? { apiKey } : {}), signal: AbortSignal.timeout(8_000) });
      } catch (error) {
        await this.denied(input, current.id, errorCode(error), now);
        throw normalizeValidationError(error);
      }
    }
    const updated = await this.repository.setIntegrationEnabled({ scope: input.scope, id: input.id, enabled: input.enabled, updatedAt: now, audit: audit(input, input.id, input.enabled ? 'integration.enabled' : 'integration.disabled', 'success', now) });
    if (!updated) throw new ObservabilityError('OBSERVABILITY_INTEGRATION_NOT_FOUND', 'Integration was not found.', 404);
    return updated;
  }

  async remove(input: { scope: ObservabilityScope; id: string; actorId: string; requestId: string }): Promise<void> {
    validateScope(input.scope);
    const now = this.now();
    const removed = await this.repository.removeIntegration({ scope: input.scope, id: input.id, audit: audit(input, input.id, 'integration.removed', 'success', now) });
    if (!removed) {
      await this.denied(input, input.id, 'OBSERVABILITY_INTEGRATION_NOT_FOUND', now);
      throw new ObservabilityError('OBSERVABILITY_INTEGRATION_NOT_FOUND', 'Integration was not found.', 404);
    }
  }

  private async denied(input: { scope: ObservabilityScope; actorId: string; requestId: string }, id: string, code: string, now: Date): Promise<void> {
    await this.repository.recordIntegrationDenial(audit(input, id, 'integration.denied', 'rejected', now, code));
  }
}

async function defaultValidator(input: { endpoint: string; apiKey?: string; signal: AbortSignal }): Promise<void> {
  let response: Response;
  try {
    response = await fetchPinnedPublicUrl(input.endpoint, { method: 'GET', headers: { accept: 'application/json', ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}) }, redirect: 'error', signal: input.signal }, fetch);
  } catch {
    throw new ObservabilityError('OBSERVABILITY_PROVIDER_UNREACHABLE', 'Observability provider could not be reached.', 502);
  }
  if (!response.ok) throw new ObservabilityError(response.status === 401 || response.status === 403 ? 'OBSERVABILITY_CREDENTIAL_REJECTED' : 'OBSERVABILITY_PROVIDER_REJECTED', 'Observability provider rejected validation.', response.status === 401 || response.status === 403 ? 400 : 502);
  await response.body?.cancel();
}

function cryptoContext(scope: ObservabilityScope, id: string) { return { ...scope, connectionId: id, providerId: 'observability' }; }
function validateScope(scope: ObservabilityScope) { required(scope.tenantId, 'tenantId', 160); required(scope.companyId, 'companyId', 160); }
function required(value: string, field: string, max: number) { const normalized = value.trim(); if (!normalized || normalized.length > max) throw new ObservabilityError('OBSERVABILITY_INPUT_INVALID', `${field} is invalid.`, 400); return normalized; }
function optionalSecret(value?: string) { if (value === undefined || value.trim() === '') return undefined; return required(value, 'apiKey', 8_192); }
function errorCode(error: unknown) { return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : 'OBSERVABILITY_PROVIDER_UNREACHABLE'; }
function normalizeValidationError(error: unknown) {
  if (error instanceof ObservabilityError) return error;
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' && 'statusCode' in error && typeof error.statusCode === 'number') {
    return new ObservabilityError(error.code, error instanceof Error ? error.message : 'Observability validation failed.', error.statusCode);
  }
  return new ObservabilityError('OBSERVABILITY_PROVIDER_UNREACHABLE', 'Observability provider could not be reached.', 502);
}
function audit(input: { scope: ObservabilityScope; actorId: string; requestId: string }, integrationId: string, action: 'integration.saved' | 'integration.enabled' | 'integration.disabled' | 'integration.removed' | 'integration.denied', outcome: 'success' | 'rejected', occurredAt: Date, errorCodeValue?: string) { return { ...input.scope, id: randomUUID(), integrationId, actorId: required(input.actorId, 'actorId', 160), action, outcome, requestId: required(input.requestId, 'requestId', 160), ...(errorCodeValue ? { errorCode: errorCodeValue } : {}), occurredAt }; }
