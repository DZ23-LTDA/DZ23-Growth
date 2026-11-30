import type { EncryptedCredentialEnvelope, IntegrationScope } from "./integration-connection.types.js";

export type IntegrationOAuthProviderId = string;

export interface IntegrationOAuthActorScope extends IntegrationScope {
  actorId: string;
}

export interface IntegrationOAuthStateRecord extends IntegrationOAuthActorScope {
  id: string;
  providerId: IntegrationOAuthProviderId;
  stateHash: string;
  codeVerifierEnvelope: EncryptedCredentialEnvelope;
  redirectUri: string;
  scopes: string[];
  expiresAt: Date;
  consumedAt?: Date;
  createdAt: Date;
}

export interface IntegrationOAuthTokenSet {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
}

export type IntegrationOAuthGrantStatus = "active" | "error" | "revoked";

export interface IntegrationOAuthGrantRecord extends IntegrationScope {
  id: string;
  providerId: IntegrationOAuthProviderId;
  tokenEnvelope: EncryptedCredentialEnvelope;
  scopes: string[];
  tokenType: string;
  externalAccountId?: string;
  externalAccountLabel?: string;
  status: IntegrationOAuthGrantStatus;
  expiresAt?: Date;
  refreshExpiresAt?: Date;
  lastErrorCode?: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  revokedAt?: Date;
}

export interface IntegrationOAuthGrantView extends IntegrationScope {
  id: string;
  providerId: IntegrationOAuthProviderId;
  scopes: string[];
  tokenType: string;
  externalAccountId?: string;
  externalAccountLabel?: string;
  status: IntegrationOAuthGrantStatus;
  expiresAt?: string;
  refreshExpiresAt?: string;
  lastErrorCode?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
}

export type IntegrationOAuthAuditOperation =
  | "authorize_start"
  | "authorize_exchange"
  | "refresh"
  | "revoke"
  | "list_events"
  | "create_event"
  | "list_messages"
  | "send_email"
  | "list_files"
  | "create_folder"
  | "upload_file"
  | "list_sales"
  | "list_segments"
  | "list_contacts"
  | "list_pages";

export interface IntegrationOAuthAuditEvent extends IntegrationOAuthActorScope {
  providerId: IntegrationOAuthProviderId;
  operation: IntegrationOAuthAuditOperation;
  outcome: "success" | "failure";
  grantId?: string;
  errorCode?: string;
  occurredAt: Date;
}

export interface IntegrationOAuthAuditRecorder {
  record(event: IntegrationOAuthAuditEvent): Promise<void>;
}
