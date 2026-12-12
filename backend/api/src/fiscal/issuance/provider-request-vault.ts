/**
 * F4-E5: cofre do corpo da 1ª transmissão (`fiscal_documents.provider_request`), guardado só para o reenvio com a MESMA
 * referência. O corpo tem dado pessoal (CPF do destinatário e do condutor, endereço): fica CIFRADO como as credenciais do
 * projeto (AES-256-GCM, chave derivada por HKDF, `IntegrationCredentialCrypto`), com o contexto amarrado à empresa e à nota
 * (AAD), e só o serviço de emissão abre — nunca rota, log, trilha, evento ou leitura da nota. Retenção: existe só enquanto a
 * nota pode precisar do reenvio (`keepsProviderRequest`, `events/contingency.ts`); o serviço apaga ao sair da incerteza e o
 * banco recusa o corpo em qualquer outro estado (CHECK da 20261210001320).
 */
import { IntegrationCredentialCrypto } from '../../integration-connections/integration-credential.crypto.js';

import type { FiscalScope } from './fiscal-document.types.js';
import type { CredentialEncryptionContext } from '../../integration-connections/integration-credential.crypto.js';
import type { EncryptedCredentialEnvelope } from '../../integration-connections/integration-connection.types.js';

export const PROVIDER_REQUEST_KEY_ID = 'fiscal-provider-request-v1';
/** Teto do corpo em claro (o mesmo do pedido ao emissor, ONB-074); maior → não guarda (a reemissão vira tentativa nova). */
export const MAX_PROVIDER_REQUEST_BYTES = 1024 * 1024;
const PREFIX = 'dz23:fiscal-provider-request:v1:';

export interface ProviderRequestCrypto {
  encrypt(plaintext: string, context: CredentialEncryptionContext): EncryptedCredentialEnvelope;
  decrypt(envelope: EncryptedCredentialEnvelope, context: CredentialEncryptionContext): string;
}

export interface ProviderRequestVault {
  /** Corpo cifrado para gravar; `null` = grande demais ou ilegível (não guarda). */
  seal(scope: FiscalScope, documentId: string, body: Readonly<Record<string, unknown>>): Record<string, unknown> | null;
  /** Corpo em claro, ou `null` se o envelope não abre (outra empresa, outra nota, chave trocada). */
  open(scope: FiscalScope, documentId: string, sealed: Readonly<Record<string, unknown>>): Record<string, unknown> | null;
}

const contextOf = (scope: FiscalScope, documentId: string): CredentialEncryptionContext => ({
  tenantId: scope.tenantId, companyId: scope.companyId, providerId: 'fiscal-provider-request', connectionId: `fiscal-document:${documentId}`,
});

/** O cofre com a mesma cripto e o mesmo segredo de servidor das credenciais de conexão (chave própria, `keyId` deste cofre). */
export function providerRequestVaultFromSecret(secret: string): ProviderRequestVault {
  return providerRequestVault(new IntegrationCredentialCrypto({ secret, keyId: PROVIDER_REQUEST_KEY_ID }));
}

export function providerRequestVault(crypto: ProviderRequestCrypto): ProviderRequestVault {
  return {
    seal(scope, documentId, body) {
      let text: string;
      try {
        text = JSON.stringify(body);
      } catch {
        return null;
      }
      if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_PROVIDER_REQUEST_BYTES) return null;
      return { ...crypto.encrypt(`${PREFIX}${text}`, contextOf(scope, documentId)) };
    },
    open(scope, documentId, sealed) {
      try {
        const plain = crypto.decrypt(sealed as unknown as EncryptedCredentialEnvelope, contextOf(scope, documentId));
        if (!plain.startsWith(PREFIX)) return null;
        const parsed: unknown = JSON.parse(plain.slice(PREFIX.length));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    },
  };
}
