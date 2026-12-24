import type {
  IntegrationOAuthActorScope,
  IntegrationOAuthGrantRecord,
  IntegrationOAuthProviderId,
  IntegrationOAuthStateRecord,
} from "./integration-oauth.types.js";
import type { IntegrationScope } from "./integration-connection.types.js";

export interface IntegrationOAuthStateRepository {
  create(record: IntegrationOAuthStateRecord): Promise<void>;
  consume(
    scope: IntegrationOAuthActorScope,
    providerId: IntegrationOAuthProviderId,
    stateHash: string,
    consumedAt: Date,
  ): Promise<IntegrationOAuthStateRecord | null>;
  deleteExpired(before: Date): Promise<number>;
}

export interface IntegrationOAuthGrantRepository {
  find(
    scope: IntegrationScope,
    providerId: IntegrationOAuthProviderId,
  ): Promise<IntegrationOAuthGrantRecord | null>;
  upsert(record: IntegrationOAuthGrantRecord): Promise<IntegrationOAuthGrantRecord>;
  /**
   * Renovação do acesso: grava só se a conta ainda é a mesma de quando a renovação começou (ativa e na versão `expectedVersion`), numa instrução
   * só. `null` = foi desligada, ligada de novo ou renovada por outro processo; nada foi gravado.
   */
  refresh(record: IntegrationOAuthGrantRecord, expectedVersion: number): Promise<IntegrationOAuthGrantRecord | null>;
  revoke(
    scope: IntegrationScope,
    providerId: IntegrationOAuthProviderId,
    revokedAt: Date,
  ): Promise<IntegrationOAuthGrantRecord | null>;
}
