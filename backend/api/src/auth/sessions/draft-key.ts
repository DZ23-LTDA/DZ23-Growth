import { hkdfSync } from 'node:crypto';

/**
 * SEG-13: a chave que fecha o que a pessoa preenchia no navegador. Nasce do segredo do servidor com o inquilino, a empresa e a pessoa da
 * sessão, então a mesma pessoa na mesma empresa recebe sempre a mesma, e mais ninguém a recebe. Não é guardada em lugar nenhum.
 */
export function draftKeyOf(serverSecret: string, owner: { tenantId: string; companyId: string; userId: string }): string {
  const info = JSON.stringify(['dz23-draft-key-v1', owner.tenantId, owner.companyId, owner.userId]);
  return Buffer.from(hkdfSync('sha256', serverSecret, Buffer.alloc(0), info, 32)).toString('base64');
}
