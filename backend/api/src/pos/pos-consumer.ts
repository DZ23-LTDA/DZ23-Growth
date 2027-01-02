import { createHash } from 'node:crypto';

/** Id fixo do "Consumidor final" da empresa. */
export function posConsumerPartyId(scope: { tenantId: string; companyId: string }): string {
  const hex = createHash('sha256').update(`f2-f1:consumidor-final\u0000${scope.tenantId}\u0000${scope.companyId}`).digest('hex');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
