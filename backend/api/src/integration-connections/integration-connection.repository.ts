import type {
  IntegrationAuditEvent,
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
  /**
   * Também libera o número reservado, quando o provedor é a Meta. `event`: a linha da trilha, gravada junto com a remoção (tudo ou nada), enquanto
   * a conexão ainda existe. `false` = não havia o que remover (ou a conexão é do DZ23): nada muda e nada vai para a trilha.
   */
  delete(scope: IntegrationScope, providerId: IntegrationProviderId, event?: IntegrationAuditEvent): Promise<boolean>;
}
