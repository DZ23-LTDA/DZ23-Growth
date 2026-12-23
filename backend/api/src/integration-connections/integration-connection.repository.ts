import type {
  IntegrationConnectionRecord,
  IntegrationProviderId,
  IntegrationScope,
} from "./integration-connection.types.js";

export interface IntegrationConnectionRepository {
  findById(id: string): Promise<IntegrationConnectionRecord | null>;
  find(
    scope: IntegrationScope,
    providerId: IntegrationProviderId,
  ): Promise<IntegrationConnectionRecord | null>;
  list(scope: IntegrationScope): Promise<IntegrationConnectionRecord[]>;
  /** `whatsappNumber`: reservado na mesma transação (PONTOS-W2). Já ligado em outro caminho ou empresa → WHATSAPP_NUMBER_IN_USE, e nada é gravado. */
  upsert(record: IntegrationConnectionRecord, claim?: { whatsappNumber: string }): Promise<IntegrationConnectionRecord>;
  hasWhatsAppNumber(scope: IntegrationScope): Promise<boolean>;
  /** Também libera o número reservado, quando o provedor é a Meta. */
  delete(scope: IntegrationScope, providerId: IntegrationProviderId): Promise<boolean>;
}
