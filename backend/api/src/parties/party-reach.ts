import { decideAccess } from '../access-control/access-policy.js';
import { posConsumerPartyId } from '../pos/pos-consumer.js';

import type { AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { Party, PartyRole, PartyScope } from './parties.types.js';

/**
 * Usar uma pessoa do cadastro em venda, contrato, ordem de serviço, agenda, funil, título, caixa, importação ou ferramenta da Sofia segue
 * o mesmo alcance de abrir o cadastro: quem tem "só os seus" usa as pessoas dele. Fora do alcance, cada serviço responde como responde à
 * pessoa que não existe. Perfil sem a marca usa qualquer pessoa da empresa, de qualquer unidade (DEC-83). "Consumidor final" do caixa não
 * é de ninguém: vale para todos.
 *
 * Só se confere a pessoa ESCOLHIDA agora. Documento já gravado continua abrindo e mudando para quem pode vê-lo.
 */
export type ReachableParty = Pick<Party, 'id'> & { readonly roles?: readonly PartyRole[]; readonly ownerId?: string };
export type PartyReach = (party: ReachableParty) => boolean;

const RESOURCE_OF: Readonly<Record<PartyRole, AccessResource>> = { customer: 'customers', supplier: 'suppliers', carrier: 'suppliers' };

export function partyReach(actorId: string, access: EffectiveAccess, scope: PartyScope): PartyReach {
  return (party) => {
    if (access?.isOwner === true) return true;
    if (!Array.isArray(access?.grants)) return false;
    if (party.id.toLowerCase() === posConsumerPartyId(scope).toLowerCase()) return true;
    const resources = new Set((party.roles?.length ? party.roles : (['customer', 'supplier'] as const)).map((role) => RESOURCE_OF[role]));
    const views = access.grants.filter((grant) => resources.has(grant.resource) && grant.actions.includes('view'));
    if (!views.some((grant) => grant.ownOnly === true)) return true;
    return [...resources].some((resource) => decideAccess(actorId, access, { resource, action: 'view', record: { ownerId: party.ownerId ?? '' } }).allowed);
  };
}
