import type { AiMemoryMetadata } from './ai-memory.types.js';

/**
 * SEG-13: dono de um item da memória. A coleção do índice é por inquilino e módulo; a empresa vai no
 * próprio item. Quem escreve a etiqueta é o servidor, por cima do metadado recebido.
 */
export type AiMemoryOwner = { tenantId: string; companyId: string };

/** Item do inquilino inteiro (gravado e lido sem empresa). Item sem etiqueta não é de ninguém. */
export const TENANT_WIDE_MEMORY = 'tenant-wide';

export function memoryOwner(tenantId: string, companyId?: string): AiMemoryOwner {
  return { tenantId, companyId: companyId ?? TENANT_WIDE_MEMORY };
}

export function belongsToMemoryOwner(metadata: AiMemoryMetadata, owner: AiMemoryOwner): boolean {
  return metadata.tenantId === owner.tenantId && metadata.companyId === owner.companyId;
}
