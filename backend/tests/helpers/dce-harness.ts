/**
 * F4-M4: montagem SINTETICA da DC-e em memória (declarações, pessoas, estabelecimento, municípios) para os testes de
 * serviço, leitor de origem e compositor. Dados fictícios; nenhuma rede, nenhum banco.
 */
import { DceDeclarationService } from '../../api/src/fiscal/dce/dce-declaration.service.js';
import { staticDceRoleCapabilities } from '../../api/src/fiscal/dce/dce-capabilities.js';
import { inMemoryDceBackend } from '../../api/src/fiscal/dce/dce-data.js';
import { DCE_ESTABLISHMENT_ID, DCE_ISSUER_CNPJ, DCE_RECIPIENT_CPF, DCE_SENDER_CPF } from './dce-fixtures.js';

import type { DceActorContext, DceAuditEventInput } from '../../api/src/fiscal/dce/dce-declaration.service.js';
import type { DceRoleCapabilities } from '../../api/src/fiscal/dce/dce-capabilities.js';
import type { DceStoredParty } from '../../api/src/fiscal/dce/dce-data.js';
import type { DceDeclarationInput } from '../../api/src/fiscal/dce/dce.types.js';

export const DCE_SCOPE = { tenantId: 'tenant-sintetico', companyId: 'empresa-m4' } as const;
export const OTHER_SCOPE = { tenantId: 'tenant-sintetico', companyId: 'empresa-outra' } as const;
export const SENDER_PARTY = '22222222-2222-4222-8222-222222222222';
export const RECIPIENT_PARTY = '44444444-4444-4444-8444-444444444444';

const sender: DceStoredParty = {
  id: SENDER_PARTY, kind: 'pf', name: 'Remetente SINTETICO', documentKind: 'cpf', documentValue: DCE_SENDER_CPF, taxpayer: 'nao_contribuinte',
  phone: '62999990000', email: null,
  address: { street: 'Rua SINTETICA das Flores', number: '100', complement: 'Sala 2', district: 'Setor Central', city: 'Goiânia', cityIbge: '5208707', state: 'GO', postalCode: '74000000', country: 'BR' },
};
const recipient: DceStoredParty = {
  id: RECIPIENT_PARTY, kind: 'pf', name: 'Destinatario SINTETICO', documentKind: 'cpf', documentValue: DCE_RECIPIENT_CPF, taxpayer: 'nao_contribuinte',
  phone: null, email: null,
  address: { street: 'Quadra SINTETICA 5', number: 'S/N', complement: null, district: 'Asa Sul', city: 'Brasília', cityIbge: '5300108', state: 'DF', postalCode: '70000000', country: 'BR' },
};

export function declarationInput(overrides: Partial<DceDeclarationInput> = {}): DceDeclarationInput {
  return {
    establishmentId: DCE_ESTABLISHMENT_ID,
    emitterRole: 'marketplace',
    senderPartyId: SENDER_PARTY,
    recipientPartyId: RECIPIENT_PARTY,
    factDate: '2026-12-10',
    items: [
      { description: 'Livro SINTETICO', ncm: '49019900', quantityDec: '2.0000', unitValueCents: 3000, additionalInfo: null },
      { description: 'Caneca SINTETICA', ncm: null, quantityDec: '0.5000', unitValueCents: 3333, additionalInfo: 'Embalagem frágil' },
    ],
    transport: { mode: 'correios', carrierCnpj: null },
    additionalInfo: null,
    marketplaceSite: 'https://loja.sintetica.example',
    ...overrides,
  };
}

/** `scope`: empresa dona das pessoas e do estabelecimento semeados (padrão: DCE_SCOPE; o app de teste usa a dele). */
export function dceHarness(options: { capabilities?: DceRoleCapabilities; stateRegistration?: string | null; scope?: { tenantId: string; companyId: string } } = {}) {
  const backend = inMemoryDceBackend();
  const owner = options.scope ?? DCE_SCOPE;
  backend.memory.parties.set(sender.id, { ...structuredClone(sender), ...owner });
  backend.memory.parties.set(recipient.id, { ...structuredClone(recipient), ...owner });
  backend.memory.establishments.set(DCE_ESTABLISHMENT_ID, {
    ...owner, id: DCE_ESTABLISHMENT_ID, cnpj: DCE_ISSUER_CNPJ, name: 'Loja Virtual SINTETICA LTDA', stateRegistration: options.stateRegistration ?? null, cityIbge: '5208707', uf: 'GO',
    street: 'Rua SINTETICA das Flores', number: '100', district: 'Setor Central', postalCode: '74000000', complement: null, active: true,
  });
  backend.memory.municipalityNames.set('5208707', 'Goiânia');
  backend.memory.municipalityNames.set('5300108', 'Brasília');
  const audits: DceAuditEventInput[] = [];
  let tick = 0;
  let nextId = 0;
  const clock = { now: () => new Date(Date.UTC(2026, 11, 10, 17, 30, tick++)) };
  const capabilities = options.capabilities ?? staticDceRoleCapabilities(['marketplace', 'transportadora', 'proprio']);
  const service = new DceDeclarationService({
    backend, clock, capabilities,
    ids: () => `aaaaaaaa-0000-4000-8000-${String(++nextId).padStart(12, '0')}`,
  });
  const actor = (actorId = 'operador-1', ownOnly = false, scope: { tenantId: string; companyId: string } = DCE_SCOPE): DceActorContext => ({
    ...scope, actorId, actorKind: 'pessoa', ownOnly, audit: async (event) => { audits.push(event); },
  });
  return { backend, service, clock, capabilities, audits, actor };
}
