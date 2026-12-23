import { hkdfSync } from 'node:crypto';

import type { SalesScope } from './sales.types.js';

/**
 * Id do documento criado com `idempotencyKey`: derivado de inquilino + empresa + quem age + o que se
 * faz + chave. A chave primária do banco garante "um documento por chave" mesmo sob concorrência.
 */
export function idempotentSalesId(scope: SalesScope, actorId: string, purpose: string, idempotencyKey: string): string {
  // HKDF (não hash de senha): o id só precisa ser estável e não reversível; CodeQL js/insufficient-password-hash.
  const material = `${scope.tenantId}\u0000${scope.companyId}\u0000${actorId}\u0000${purpose}\u0000${idempotencyKey}`;
  const hex = Buffer.from(hkdfSync('sha256', material, 'dz23-sales-idempotency', 'f2-c4:sales', 16)).toString('hex');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
