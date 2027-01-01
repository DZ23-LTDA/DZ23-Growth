import { decidePartyView, partyDocumentSearchPolicy, partyListScope } from '../routes/parties/party-access.js';

import type { EffectiveAccess } from '../access-control/access.types.js';
import type { Party } from '../parties/parties.types.js';
import type { CommercialContextReaders } from './commercial-context.js';

/** Mais candidatos que isto para os mesmos oito dígitos: ambíguo, não identifica ninguém. */
const MAX_CANDIDATES = 50;

/** Número internacional só com dígitos; celular do Brasil sempre com o nono dígito. */
export function internationalNumber(value: string | null | undefined): string | null {
  const text = value?.trim() ?? '';
  let digits = text.replace(/\D/gu, '');
  if (text.startsWith('00')) digits = digits.slice(2);
  // Cadastro sem código do país: DDD + número do Brasil.
  else if (!text.startsWith('+') && (digits.length === 10 || digits.length === 11)) digits = `55${digits}`;
  return withNinthDigit(digits);
}

function withNinthDigit(digits: string): string | null {
  if (digits.length < 8 || digits.length > 15) return null;
  return /^55\d{2}[6-9]\d{7}$/u.test(digits) ? `${digits.slice(0, 4)}9${digits.slice(4)}` : digits;
}

/**
 * SEG-13: cliente dono do número que o canal autenticou. Só vale quando UM único cliente da empresa
 * tem esse número; nenhum, dois ou candidatos demais: ninguém. `contactId` é o do canal (já com o
 * código do país), nunca um texto da mensagem.
 */
export async function findCustomerByChannelPhone(readers: CommercialContextReaders, input: {
  scope: { tenantId: string; companyId: string };
  actorId: string;
  access: EffectiveAccess;
  contactId: string;
}): Promise<Party | null> {
  const target = withNinthDigit(input.contactId);
  if (!readers.parties || !target || !/^\d+$/u.test(target)) return null;
  if (partyListScope(input.actorId, input.access, 'customer').mode !== 'all') return null;
  const page = await readers.parties.list(input.scope, {
    roles: ['customer'],
    search: target.slice(-8),
    documentSearch: partyDocumentSearchPolicy(input.actorId, input.access),
    page: 1,
    pageSize: MAX_CANDIDATES,
  });
  if (page.total > page.items.length) return null;
  // O número mudou de dono: o cadastro de quem o tinha pode ainda trazê-lo, mas não é mais quem escreve.
  const former = new Set(((await readers.formerOwners?.(input.scope, target)) ?? []).map((id) => id.toLowerCase()));
  const owners = page.items.filter((party) => !former.has(party.id.toLowerCase()) && [party.phone, party.mobile].some((phone) => internationalNumber(phone) === target));
  const [owner] = owners;
  if (owners.length !== 1 || !owner?.active || owner.anonymizedAt) return null;
  return decidePartyView(input.actorId, input.access, owner).allowed ? owner : null;
}
