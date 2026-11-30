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
  upsert(record: IntegrationConnectionRecord): Promise<IntegrationConnectionRecord>;
  delete(scope: IntegrationScope, providerId: IntegrationProviderId): Promise<boolean>;
}
