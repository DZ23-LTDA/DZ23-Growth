/**
 * F4-M4: declaração → declaração RESOLVIDA (remetente, destinatário e emitente lidos do cadastro, no servidor, na
 * transação de quem chama) e o `previewHash` da DC-e. O hash cobre tudo o que muda o documento enviado: se algo mudar
 * entre a prévia e a emissão (cadastro de pessoa, endereço, item), a emissão falha com 409 `FISCAL_PREVIEW_STALE`.
 */

import { createHash } from 'node:crypto';

import { canonicalJson } from '../tax-engine/calculation.repository.js';
import { DceError } from './dce.types.js';

import type { PartyReach } from '../../parties/party-reach.js';
import type { DceBackend, DceScope, DceStoredEstablishment, DceStoredParty } from './dce-data.js';
import type { DceAddress, DceDeclarationInput, DceIssue, DcePerson, DceResolved } from './dce.types.js';

export const DCE_PREVIEW_FORMAT = 'dz23-dce-previa/1';

type Readers<Tx> = Pick<DceBackend<Tx>, 'parties' | 'establishments' | 'municipalities'>;

const emptyAddress = (): DceAddress => ({ street: '', number: '', complement: null, district: '', cityIbge: '', cityName: '', uf: '', postalCode: null, country: 'BR' });

function addressOfParty(stored: DceStoredParty): DceAddress {
  const address = stored.address;
  if (!address) return emptyAddress();
  return {
    street: address.street ?? '', number: address.number ?? '', complement: address.complement, district: address.district ?? '',
    cityIbge: address.cityIbge ?? '', cityName: address.city ?? '', uf: address.state ?? '', postalCode: address.postalCode, country: address.country,
  };
}

function personOf(stored: DceStoredParty, who: 'sender' | 'recipient'): DcePerson {
  if (stored.documentKind === null || stored.documentValue === null) {
    const issue: DceIssue = {
      code: 'DCE_DOCUMENT_INVALID', field: who === 'sender' ? 'emit' : 'dest', severity: 'erro',
      message: `${who === 'sender' ? 'O remetente' : 'O destinatário'} precisa ter CPF ou CNPJ no cadastro. Pessoa estrangeira e identificação "outros" ainda não são aceitas na DC-e.`,
      source: 'Manual DC-e Anexo I, C02, C02a, E02 e E03 (idOutros e exterior: pendência, tabela de países do BACEN)',
    };
    throw new DceError('DCE_DECLARATION_INVALID', undefined, { issues: [issue] });
  }
  return {
    partyId: stored.id, kind: stored.documentKind, document: stored.documentValue, name: stored.name, taxpayer: stored.taxpayer,
    address: addressOfParty(stored), phone: stored.phone, email: stored.email,
  };
}

async function issuerOf<Tx>(readers: Readers<Tx>, tx: Tx, scope: DceScope, establishment: DceStoredEstablishment, factDate: string): Promise<{ address: DceAddress }> {
  const name = establishment.cityIbge ? await readers.municipalities.nameOf(scope, establishment.cityIbge, factDate, tx) : null;
  return {
    address: {
      street: establishment.street ?? '', number: establishment.number ?? '', complement: establishment.complement, district: establishment.district ?? '',
      cityIbge: establishment.cityIbge ?? '', cityName: name ?? '', uf: establishment.uf ?? '', postalCode: establishment.postalCode, country: 'BR',
    },
  };
}

/** Lê o cadastro e monta a declaração resolvida. 404 (`DCE_*_NOT_FOUND`) ou 422 se a pessoa não serve para a DC-e. */
export async function resolveDce<Tx>(readers: Readers<Tx>, tx: Tx, scope: DceScope, declaration: DceDeclarationInput & { id: string }, reaches?: PartyReach): Promise<DceResolved> {
  const establishment = await readers.establishments.find(tx, scope, declaration.establishmentId);
  if (!establishment) throw new DceError('DCE_ESTABLISHMENT_NOT_FOUND');
  const issuer = await issuerOf(readers, tx, scope, establishment, declaration.factDate);

  const recipientStored = await readers.parties.find(tx, scope, declaration.recipientPartyId);
  if (!recipientStored || reaches?.(recipientStored) === false) throw new DceError('DCE_PARTY_NOT_FOUND', undefined, { role: 'recipient' });
  const recipient = personOf(recipientStored, 'recipient');

  let sender: DcePerson;
  if (declaration.emitterRole === 'proprio') {
    // F4-FIX-DS-C (C-06): na emissão própria o remetente é SÓ o estabelecimento (dados e IE dele), nunca o cadastro de uma
    // pessoa — nem com o mesmo CNPJ (o nome, o endereço e o "contribuinte" do cadastro contornariam o C02-30).
    if (declaration.senderPartyId !== null) {
      const issue: DceIssue = {
        code: 'DCE_OWN_SENDER_NOT_ESTABLISHMENT', field: 'emit', severity: 'erro',
        message: 'Na emissão própria o remetente é o próprio estabelecimento: deixe o remetente em branco. Para remeter por outra pessoa, use o papel marketplace ou transportadora.',
        source: 'Manual DC-e Anexo I, D16-20 (rej. 231) e C02-40 (rej. 503); Anexo III v1.10, item 1.3',
      };
      throw new DceError('DCE_DECLARATION_INVALID', undefined, { issues: [issue] });
    }
    // Emissão própria: o remetente é o próprio estabelecimento. Com IE (diferente de ISENTO) ele é contribuinte do ICMS.
    const stateRegistration = establishment.stateRegistration?.trim().toUpperCase() ?? '';
    sender = {
      partyId: null, kind: 'cnpj', document: establishment.cnpj, name: establishment.name,
      taxpayer: stateRegistration !== '' && stateRegistration !== 'ISENTO' ? 'contribuinte' : 'nao_contribuinte',
      address: issuer.address, phone: null, email: null,
    };
  } else if (declaration.senderPartyId !== null) {
    const senderStored = await readers.parties.find(tx, scope, declaration.senderPartyId);
    if (!senderStored || reaches?.(senderStored) === false) throw new DceError('DCE_PARTY_NOT_FOUND', undefined, { role: 'sender' });
    sender = personOf(senderStored, 'sender');
  } else {
    const issue: DceIssue = {
      code: 'DCE_SENDER_REQUIRED', field: 'emit', severity: 'erro', message: 'Informe o remetente da declaração (quem remete o bem ou a mercadoria).',
      source: 'Manual DC-e Anexo I, grupo C (usuário emitente, ocorrência 1-1)',
    };
    throw new DceError('DCE_DECLARATION_INVALID', undefined, { issues: [issue] });
  }

  return {
    declarationId: declaration.id,
    issuer: { establishmentId: establishment.id, cnpj: establishment.cnpj, name: establishment.name, address: issuer.address },
    emitterRole: declaration.emitterRole,
    sender, recipient,
    factDate: declaration.factDate,
    items: declaration.items.map((item) => ({ ...item })),
    transport: { ...declaration.transport },
    additionalInfo: declaration.additionalInfo,
    marketplaceSite: declaration.emitterRole === 'marketplace' ? declaration.marketplaceSite : null,
  };
}

/** Hash da prévia: SHA-256 do JSON canônico de tudo o que entra no documento (nada de relógio nem de id de tentativa). */
export function dcePreviewHash(resolved: DceResolved): string {
  const person = (value: DcePerson) => ({
    partyId: value.partyId, kind: value.kind, document: value.document, name: value.name, taxpayer: value.taxpayer, address: value.address,
    phone: value.phone, email: value.email,
  });
  return createHash('sha256').update(canonicalJson({
    format: DCE_PREVIEW_FORMAT,
    declarationId: resolved.declarationId,
    issuer: { establishmentId: resolved.issuer.establishmentId, cnpj: resolved.issuer.cnpj, name: resolved.issuer.name },
    emitterRole: resolved.emitterRole,
    sender: person(resolved.sender),
    recipient: person(resolved.recipient),
    factDate: resolved.factDate,
    items: resolved.items,
    transport: resolved.transport,
    additionalInfo: resolved.additionalInfo,
    marketplaceSite: resolved.marketplaceSite,
  }), 'utf8').digest('hex');
}

/** CPF mascarado (`NNN.***.***-NN`, NT 2024.001 v1.40 §9 e LGPD); CNPJ com máscara completa (pessoa jurídica). */
export function maskedDceDocument(person: Pick<DcePerson, 'kind' | 'document'>): string {
  const value = person.document;
  if (person.kind === 'cpf') return `${value.slice(0, 3)}.***.***-${value.slice(9, 11)}`;
  return `${value.slice(0, 2)}.${value.slice(2, 5)}.${value.slice(5, 8)}/${value.slice(8, 12)}-${value.slice(12, 14)}`;
}
