import { createHash, randomUUID } from "node:crypto";

import type { IntegrationConnectionRepository } from "./integration-connection.repository.js";
import { integrationProviderIds } from "./integration-connection.types.js";
import {
  connectionErrorCode,
  IntegrationConnectionError,
  normalizeIntegrationProviderError,
} from "./integration-connection.errors.js";
import type {
  IntegrationAuditEvent,
  IntegrationAuditOperation,
  IntegrationAuditRecorder,
  IntegrationConnectionRecord,
  IntegrationConnectionView,
  IntegrationCredentialInput,
  IntegrationCredentialSet,
  IntegrationCredentialSetInput,
  IntegrationProviderId,
  IntegrationRuntimeCredential,
  IntegrationRuntimeCredentialSet,
  IntegrationScope,
  IntegrationValidationResult,
} from "./integration-connection.types.js";
import {
  normalizeIntegrationCredentialSet,
  type IntegrationCredentialCrypto,
} from "./integration-credential.crypto.js";
import { assertSafeIntegrationBaseUrl } from "./integration-provider.registry.js";
import type { IntegrationProviderRegistry } from "./integration-provider.registry.js";

export interface IntegrationConnectionServiceOptions {
  repository: IntegrationConnectionRepository;
  crypto: IntegrationCredentialCrypto;
  providers: IntegrationProviderRegistry;
  audit: IntegrationAuditRecorder;
  now?: () => Date;
  onPhase?: (event: IntegrationConnectionPhaseEvent) => void;
  /** PONTOS-W2: depois de validar na Meta e antes de gravar, confere o número e devolve o que reservar. Roda sem transação aberta. */
  whatsAppNumberOf?: (scope: IntegrationScope, result: IntegrationValidationResult) => Promise<string>;
}

export interface IntegrationConnectionPhaseEvent {
  operation: "save" | "save_credential_set";
  phase: "find_started" | "find_completed" | "validation_started" | "validation_completed" | "persistence_started" | "persistence_completed" | "audit_started" | "audit_completed";
  providerId: IntegrationProviderId;
}

export interface IntegrationActorContext extends IntegrationScope {
  actorId: string;
}

export interface IntegrationRuntimeConnection extends IntegrationScope {
  id: string;
  providerId: IntegrationProviderId;
  credential: IntegrationRuntimeCredential;
}

/**
 * F4-FIX-DS-D (item 7): identidade da conexão + da credencial gravada. O hash é do envelope JÁ CIFRADO (sal, IV, texto
 * cifrado, etiqueta e chave usada) e da URL — nunca do segredo em claro. Gravar a credencial de novo (outra conta, outro
 * token ou a mesma chave recifrada) muda a identidade; testar a conexão não muda.
 *
 * F7-ON-AUTO: na conexão ligada pelo DZ23 a identidade é a CONTA no emissor. A chave dela pode ser trocada sem prender a nota em
 * situação incerta, que só se resolve pela conta que a enviou.
 */
export function integrationConnectionRef(record: Pick<IntegrationConnectionRecord, "id" | "credential" | "baseUrl" | "managedAccountId">): string {
  const envelope = record.credential;
  const material = record.managedAccountId
    ? `conta-do-emissor|${record.managedAccountId}`
    : [envelope.keyId, envelope.salt, envelope.iv, envelope.ciphertext, envelope.authTag, record.baseUrl ?? ""].join("|");
  return `${record.id}:${createHash("sha256").update(material, "utf8").digest("hex").slice(0, 32)}`;
}

function view(record: IntegrationConnectionRecord): IntegrationConnectionView {
  return {
    id: record.id,
    tenantId: record.tenantId,
    companyId: record.companyId,
    providerId: record.providerId,
    status: record.status,
    managed: record.managedAccountId !== undefined,
    ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
    lastTestedAt: record.lastTestedAt.toISOString(),
    ...(record.lastErrorCode ? { lastErrorCode: record.lastErrorCode } : {}),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    ...(record.providerId === "meta_whatsapp"
      ? { webhookPath: `/api/webhooks/integrations/meta/whatsapp/${record.id}` }
      : {}),
  };
}

/** Conexão ligada pelo DZ23: a pessoa não troca, testa nem remove. */
function assertNotManaged(record: IntegrationConnectionRecord | null): void {
  if (record?.managedAccountId === undefined) return;
  throw new IntegrationConnectionError(
    "INTEGRATION_CONNECTION_MANAGED",
    "O emissor de notas já vem ligado pelo DZ23. Não é preciso informar chave, e esta conexão não pode ser trocada nem removida.",
    409,
  );
}

export class IntegrationConnectionService {
  private readonly now: () => Date;

  constructor(private readonly options: IntegrationConnectionServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async save(
    context: IntegrationActorContext,
    providerId: IntegrationProviderId,
    input: IntegrationCredentialInput,
  ): Promise<IntegrationConnectionView> {
    const definition = this.options.providers.get(providerId);
    const apiKey = input.apiKey.trim();
    const baseUrl = input.baseUrl
      ? assertSafeIntegrationBaseUrl(input.baseUrl)
      : definition.defaultBaseUrl;
    if (definition.requiresCustomBaseUrl && !input.baseUrl) {
      throw new IntegrationConnectionError(
        "INTEGRATION_BASE_URL_REQUIRED",
        "A base URL is required for this provider.",
        400,
      );
    }

    this.phase("save", "find_started", providerId);
    const existing = await this.options.repository.find(context, providerId);
    this.phase("save", "find_completed", providerId);
    assertNotManaged(existing);
    const id = existing?.id ?? randomUUID();
    try {
      this.phase("save", "validation_started", providerId);
      await definition.validate({
        providerId,
        apiKey,
        ...(baseUrl ? { baseUrl } : {}),
        signal: new AbortController().signal,
        scope: { tenantId: context.tenantId, companyId: context.companyId },
      });
      this.phase("save", "validation_completed", providerId);
      const timestamp = this.now();
      this.phase("save", "persistence_started", providerId);
      const record = await this.options.repository.upsert({
        id,
        tenantId: context.tenantId,
        companyId: context.companyId,
        providerId,
        credential: this.options.crypto.encrypt(apiKey, {
          ...context,
          providerId,
          connectionId: id,
        }),
        ...(baseUrl ? { baseUrl } : {}),
        status: "connected",
        lastTestedAt: timestamp,
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
      });
      this.phase("save", "persistence_completed", providerId);
      this.phase("save", "audit_started", providerId);
      await this.audit(context, providerId, "save", "success", id);
      this.phase("save", "audit_completed", providerId);
      return view(record);
    } catch (error) {
      const normalized = normalizeIntegrationProviderError(error);
      await this.audit(
        context,
        providerId,
        "save",
        "failure",
        existing?.id,
        connectionErrorCode(normalized),
      );
      throw normalized;
    }
  }

  private phase(
    operation: IntegrationConnectionPhaseEvent["operation"],
    phase: IntegrationConnectionPhaseEvent["phase"],
    providerId: IntegrationProviderId,
  ): void {
    try {
      this.options.onPhase?.({ operation, phase, providerId });
    } catch {
      // Observability must never alter the integration lifecycle.
    }
  }

  async saveCredentialSet(
    context: IntegrationActorContext,
    providerId: IntegrationProviderId,
    input: IntegrationCredentialSetInput,
  ): Promise<IntegrationConnectionView> {
    const definition = this.options.providers.get(providerId);
    if (!definition.validateCredentialSet || !definition.credentialFields) {
      throw new IntegrationConnectionError(
        "INTEGRATION_CREDENTIAL_SET_UNSUPPORTED",
        "This provider does not accept a credential set.",
        400,
      );
    }
    const credentials = this.assertCredentialFields(
      normalizeIntegrationCredentialSet(input.credentials),
      definition.credentialFields,
      definition.optionalCredentialFields,
    );
    const baseUrl = input.baseUrl
      ? assertSafeIntegrationBaseUrl(input.baseUrl)
      : definition.defaultBaseUrl;
    if (definition.requiresCustomBaseUrl && !input.baseUrl) {
      throw new IntegrationConnectionError(
        "INTEGRATION_BASE_URL_REQUIRED",
        "A base URL is required for this provider.",
        400,
      );
    }

    const existing = await this.options.repository.find(context, providerId);
    assertNotManaged(existing);
    const id = existing?.id ?? randomUUID();
    try {
      const claim = await this.numberClaim(context, providerId, await definition.validateCredentialSet({
        providerId,
        credentials,
        ...(baseUrl ? { baseUrl } : {}),
        signal: new AbortController().signal,
        scope: { tenantId: context.tenantId, companyId: context.companyId },
      }));
      const timestamp = this.now();
      const record = await this.options.repository.upsert({
        id,
        tenantId: context.tenantId,
        companyId: context.companyId,
        providerId,
        credential: this.options.crypto.encryptCredentialSet(credentials, {
          ...context,
          providerId,
          connectionId: id,
        }),
        ...(baseUrl ? { baseUrl } : {}),
        status: "connected",
        lastTestedAt: timestamp,
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
      }, claim);
      await this.audit(context, providerId, "save", "success", id);
      return view(record);
    } catch (error) {
      const normalized = normalizeIntegrationProviderError(error);
      await this.audit(
        context,
        providerId,
        "save",
        "failure",
        existing?.id,
        connectionErrorCode(normalized),
      );
      throw normalized;
    }
  }

  private async numberClaim(scope: IntegrationScope, providerId: IntegrationProviderId, result: IntegrationValidationResult): Promise<{ whatsappNumber: string } | undefined> {
    if (providerId !== "meta_whatsapp" || !this.options.whatsAppNumberOf) return undefined;
    return { whatsappNumber: await this.options.whatsAppNumberOf(scope, result) };
  }

  /** O número da conexão da Meta já está reservado para esta empresa? Conexão de antes da PONTOS-W2 reserva ao ser testada. */
  hasWhatsAppNumber(scope: IntegrationScope): Promise<boolean> {
    return this.options.repository.hasWhatsAppNumber(scope);
  }

  async savePendingCredentialSet(context: IntegrationActorContext, providerId: IntegrationProviderId, input: IntegrationCredentialSetInput): Promise<IntegrationConnectionView> {
    const definition = this.options.providers.get(providerId);
    if (!definition.validateCredentialSet || !definition.credentialFields) throw new IntegrationConnectionError("INTEGRATION_CREDENTIAL_SET_UNSUPPORTED", "This provider does not accept a credential set.", 400);
    const credentials = this.assertCredentialFields(normalizeIntegrationCredentialSet(input.credentials), definition.credentialFields, definition.optionalCredentialFields);
    const existing = await this.options.repository.find(context, providerId);
    assertNotManaged(existing);
    const id = existing?.id ?? randomUUID(); const timestamp = this.now();
    const record = await this.options.repository.upsert({ id, tenantId: context.tenantId, companyId: context.companyId, providerId, credential: this.options.crypto.encryptCredentialSet(credentials, { ...context, providerId, connectionId: id }), status: "pending_verification", lastTestedAt: timestamp, createdAt: existing?.createdAt ?? timestamp, updatedAt: timestamp });
    await this.audit(context, providerId, "save", "success", id);
    return view(record);
  }

  async resolvePendingOrConnectedCredentialSetById(id: string, providerId: IntegrationProviderId): Promise<(IntegrationRuntimeCredentialSet & IntegrationScope & { id: string }) | undefined> {
    const record = await this.options.repository.findById(id);
    if (!record || record.providerId !== providerId || !["pending_verification", "connected"].includes(record.status)) return undefined;
    const encryptionContext = { tenantId: record.tenantId, companyId: record.companyId, providerId, connectionId: record.id };
    if (!this.options.crypto.isCredentialSet(record.credential, encryptionContext)) return undefined;
    const definition = this.options.providers.get(providerId); if (!definition.credentialFields) return undefined;
    return { id: record.id, tenantId: record.tenantId, companyId: record.companyId, credentials: this.assertCredentialFields(this.options.crypto.decryptCredentialSet(record.credential, encryptionContext), definition.credentialFields, definition.optionalCredentialFields) };
  }

  async confirmPendingConnection(id: string, providerId: IntegrationProviderId): Promise<void> {
    const record = await this.options.repository.findById(id);
    if (!record || record.providerId !== providerId) throw new IntegrationConnectionError("INTEGRATION_CONNECTION_NOT_FOUND", "Integration connection was not found.", 404);
    if (record.status === "connected") return;
    await this.options.repository.upsert({ ...record, status: "connected", lastTestedAt: this.now(), updatedAt: this.now() });
  }

  async test(
    context: IntegrationActorContext,
    providerId: IntegrationProviderId,
  ): Promise<IntegrationConnectionView> {
    const record = await this.requiredRecord(context, providerId);
    assertNotManaged(record);
    let claim: { whatsappNumber: string } | undefined;
    try {
      const encryptionContext = {
        ...context,
        providerId,
        connectionId: record.id,
      };
      const definition = this.options.providers.get(providerId);
      if (this.options.crypto.isCredentialSet(record.credential, encryptionContext)) {
        if (!definition.validateCredentialSet || !definition.credentialFields) {
          throw new IntegrationConnectionError(
            "INTEGRATION_CREDENTIAL_SET_UNSUPPORTED",
            "This provider does not accept a credential set.",
            500,
          );
        }
        const credentials = this.assertCredentialFields(
          this.options.crypto.decryptCredentialSet(record.credential, encryptionContext),
          definition.credentialFields,
          definition.optionalCredentialFields,
        );
        claim = await this.numberClaim(context, providerId, await definition.validateCredentialSet({
          providerId,
          credentials,
          ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
          signal: new AbortController().signal,
          scope: { tenantId: context.tenantId, companyId: context.companyId },
        }));
      } else {
        const apiKey = this.options.crypto.decrypt(record.credential, encryptionContext);
        await definition.validate({
          providerId,
          apiKey,
          ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
          signal: new AbortController().signal,
          scope: { tenantId: context.tenantId, companyId: context.companyId },
        });
      }
      const { lastErrorCode: _lastErrorCode, ...recordWithoutError } = record;
      const updated = await this.options.repository.upsert({
        ...recordWithoutError,
        status: "connected",
        lastTestedAt: this.now(),
        updatedAt: this.now(),
      }, claim);
      await this.audit(context, providerId, "test", "success", record.id);
      return view(updated);
    } catch (error) {
      const normalized = normalizeIntegrationProviderError(error);
      const errorCode = connectionErrorCode(normalized);
      const timestamp = this.now();
      await this.options.repository.upsert({
        ...record,
        status: "error",
        lastTestedAt: timestamp,
        lastErrorCode: errorCode,
        updatedAt: timestamp,
      });
      await this.audit(
        context,
        providerId,
        "test",
        "failure",
        record.id,
        errorCode,
      );
      throw normalized;
    }
  }

  async disconnect(
    context: IntegrationActorContext,
    providerId: IntegrationProviderId,
  ): Promise<void> {
    const existing = await this.options.repository.find(context, providerId);
    assertNotManaged(existing);
    try {
      const deleted = await this.options.repository.delete(context, providerId, this.auditEvent(context, providerId, "disconnect", "success", existing?.id));
      if (!deleted) {
        throw new IntegrationConnectionError(
          "INTEGRATION_CONNECTION_NOT_FOUND",
          "Integration connection was not found.",
          404,
        );
      }
    } catch (error) {
      await this.audit(
        context,
        providerId,
        "disconnect",
        "failure",
        // Sem o id: a conexão pode ter sido removida por outro pedido, e a trilha só aceita conexão que existe.
        undefined,
        connectionErrorCode(error),
      );
      throw error;
    }
  }

  async list(scope: IntegrationScope): Promise<IntegrationConnectionView[]> {
    const supported = new Set<string>(integrationProviderIds);
    return (await this.options.repository.list(scope))
      .filter((record) => supported.has(record.providerId))
      .map(view);
  }

  async resolveRuntimeCredential(
    scope: IntegrationScope,
    providerId: IntegrationProviderId,
  ): Promise<IntegrationRuntimeCredential | undefined> {
    const record = await this.options.repository.find(scope, providerId);
    if (!record || record.status !== "connected") {
      return undefined;
    }

    const encryptionContext = {
      ...scope,
      providerId,
      connectionId: record.id,
    };
    const apiKey = this.simpleKeyOf(record, encryptionContext);
    if (apiKey === undefined) return undefined;
    return {
      apiKey,
      ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
      connectionRef: integrationConnectionRef(record),
    };
  }

  /** Chave simples da conexão; de um conjunto, só quando o provedor declara `simpleKeyField`. */
  private simpleKeyOf(
    record: IntegrationConnectionRecord,
    encryptionContext: Parameters<IntegrationCredentialCrypto["decrypt"]>[1],
  ): string | undefined {
    if (!this.options.crypto.isCredentialSet(record.credential, encryptionContext)) {
      return this.options.crypto.decrypt(record.credential, encryptionContext);
    }
    const definition = this.options.providers.get(record.providerId);
    if (!definition.simpleKeyField || !definition.credentialFields) return undefined;
    const credentials = this.assertCredentialFields(
      this.options.crypto.decryptCredentialSet(record.credential, encryptionContext),
      definition.credentialFields,
      definition.optionalCredentialFields,
    );
    return credentials[definition.simpleKeyField];
  }

  async resolveRuntimeCredentialSet(
    scope: IntegrationScope,
    providerId: IntegrationProviderId,
  ): Promise<IntegrationRuntimeCredentialSet | undefined> {
    const record = await this.options.repository.find(scope, providerId);
    if (!record || record.status !== "connected") return undefined;
    const encryptionContext = {
      ...scope,
      providerId,
      connectionId: record.id,
    };
    const definition = this.options.providers.get(providerId);
    if (!this.options.crypto.isCredentialSet(record.credential, encryptionContext)) {
      if (!definition.simpleKeyField) return undefined;
      return {
        credentials: Object.freeze({
          [definition.simpleKeyField]: this.options.crypto.decrypt(record.credential, encryptionContext),
        }),
        ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
      };
    }
    if (!definition.credentialFields) return undefined;
    const credentials = this.assertCredentialFields(
      this.options.crypto.decryptCredentialSet(record.credential, encryptionContext),
      definition.credentialFields,
      definition.optionalCredentialFields,
    );
    return {
      credentials,
      ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
    };
  }

  async resolveRuntimeConnectionById(
    id: string,
    providerId: IntegrationProviderId,
  ): Promise<IntegrationRuntimeConnection | undefined> {
    const record = await this.options.repository.findById(id);
    if (!record || record.providerId !== providerId || record.status !== "connected") {
      return undefined;
    }
    const encryptionContext = {
      tenantId: record.tenantId,
      companyId: record.companyId,
      providerId,
      connectionId: record.id,
    };
    const apiKey = this.simpleKeyOf(record, encryptionContext);
    if (apiKey === undefined) return undefined;
    return {
      id: record.id,
      tenantId: record.tenantId,
      companyId: record.companyId,
      providerId,
      credential: {
        apiKey,
        ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
        connectionRef: integrationConnectionRef(record),
      },
    };
  }

  async resolveRuntimeCredentialSetById(
    id: string,
    providerId: IntegrationProviderId,
  ): Promise<(IntegrationRuntimeCredentialSet & IntegrationScope & { id: string }) | undefined> {
    const record = await this.options.repository.findById(id);
    if (!record || record.providerId !== providerId || record.status !== "connected") return undefined;
    const encryptionContext = {
      tenantId: record.tenantId,
      companyId: record.companyId,
      providerId,
      connectionId: record.id,
    };
    if (!this.options.crypto.isCredentialSet(record.credential, encryptionContext)) return undefined;
    const definition = this.options.providers.get(providerId);
    if (!definition.credentialFields) return undefined;
    return {
      id: record.id,
      tenantId: record.tenantId,
      companyId: record.companyId,
      credentials: this.assertCredentialFields(
        this.options.crypto.decryptCredentialSet(record.credential, encryptionContext),
        definition.credentialFields,
        definition.optionalCredentialFields,
      ),
      ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
    };
  }

  async recordRuntimeOperation(
    context: IntegrationActorContext,
    providerId: IntegrationProviderId,
    operation: Exclude<
      IntegrationAuditOperation,
      "save" | "test" | "disconnect"
    >,
    outcome: "success" | "failure",
    errorCode?: string,
  ): Promise<void> {
    const record = await this.options.repository.find(context, providerId);
    await this.audit(
      context,
      providerId,
      operation,
      outcome,
      record?.id,
      errorCode,
    );
  }

  private async requiredRecord(
    scope: IntegrationScope,
    providerId: IntegrationProviderId,
  ): Promise<IntegrationConnectionRecord> {
    const record = await this.options.repository.find(scope, providerId);
    if (!record) {
      throw new IntegrationConnectionError(
        "INTEGRATION_CONNECTION_NOT_FOUND",
        "Integration connection was not found.",
        404,
      );
    }
    return record;
  }

  private assertCredentialFields(
    credentials: IntegrationCredentialSet,
    requiredFields: readonly string[],
    optionalFields: readonly string[] = [],
  ): IntegrationCredentialSet {
    const actual = Object.keys(credentials).sort();
    const required = [...requiredFields].sort();
    const allowed = new Set([...requiredFields, ...optionalFields]);
    if (
      required.some((field) => !actual.includes(field)) ||
      actual.some((field) => !allowed.has(field))
    ) {
      throw new IntegrationConnectionError(
        "INTEGRATION_CREDENTIAL_FIELDS_INVALID",
        "Integration credential fields do not match the provider contract.",
        400,
      );
    }
    return credentials;
  }

  private async audit(
    context: IntegrationActorContext,
    providerId: IntegrationProviderId,
    operation: IntegrationAuditOperation,
    outcome: "success" | "failure",
    connectionId?: string,
    errorCode?: string,
  ): Promise<void> {
    await this.options.audit.record(this.auditEvent(context, providerId, operation, outcome, connectionId, errorCode));
  }

  private auditEvent(
    context: IntegrationActorContext,
    providerId: IntegrationProviderId,
    operation: IntegrationAuditOperation,
    outcome: "success" | "failure",
    connectionId?: string,
    errorCode?: string,
  ): IntegrationAuditEvent {
    return {
      tenantId: context.tenantId,
      companyId: context.companyId,
      actorId: context.actorId,
      providerId,
      operation,
      outcome,
      ...(connectionId ? { connectionId } : {}),
      ...(errorCode ? { errorCode } : {}),
      occurredAt: this.now(),
    };
  }
}
