import { normalizeBrazilPhone } from '../../dunning/channels/channel.port.js';

import type { PartyDocument, PartyRole } from '../../parties/index.js';
import type { InboxChannel, InboxScope } from '../inbox.types.js';

/**
 * F7-A1: quem é a pessoa do outro lado. Só regra, sem banco:
 *   - telefone → cadastro (decisão 2 do plano): liga sozinho só com telefone idêntico e um único cadastro;
 *   - identidades do canal → contato (J-3 da A2): a mesma pessoa pode aparecer ora com telefone, ora só com o BSUID.
 */
export const PARTY_LINK_STATUSES = ['sem_vinculo', 'automatico', 'confirmado', 'sugerido', 'ambiguo', 'recusado'] as const;
export type PartyLinkStatus = (typeof PARTY_LINK_STATUSES)[number];

export type ChannelIdentityKind = 'telefone' | 'bsuid' | 'usuario' | 'jid' | 'web';
export type ChannelIdentityInput = { kind: ChannelIdentityKind; value: string };
export type ContactIdentity = ChannelIdentityInput & { id?: string };

export type ContactState = InboxScope & {
  id: string;
  channel: InboxChannel;
  externalId: string;
  displayName: string;
  phone: string | null;
  partyId: string | null;
  partyLinkStatus: PartyLinkStatus;
  partyLinkedBy: string | null;
  partyLinkedAt: Date | null;
  createdAt: Date;
  /** Só as ativas. Contato gravado antes desta tabela traz as derivadas do endereço, sem `id`. */
  identities: ContactIdentity[];
};

export type PhoneMatch = 'exato' | 'nono_digito';
export type PartyPhoneCandidate = {
  partyId: string;
  name: string;
  roles: PartyRole[];
  ownerId: string;
  active: boolean;
  document: PartyDocument | null;
  match: PhoneMatch;
};
export type PhoneKeys = { exact: string | null; variants: string[] };
export type ContactMatch = { status: PartyLinkStatus; partyId?: string; candidates: PartyPhoneCandidate[] };

/**
 * Chaves do telefone brasileiro: o número e o mesmo celular com ou sem o nono dígito. Só há variante quando os oito dígitos
 * finais são de celular (começam por 6 a 9): `9` + número de telefone fixo não é a mesma linha.
 */
export function phoneKeys(value: string | null | undefined): PhoneKeys {
  const exact = normalizeBrazilPhone(value);
  if (!exact) return { exact: null, variants: [] };
  const [prefix, local] = [exact.slice(0, 4), exact.slice(4)];
  if (/^9[6-9]\d{7}$/u.test(local)) return { exact, variants: [`${prefix}${local.slice(1)}`] };
  if (/^[6-9]\d{7}$/u.test(local)) return { exact, variants: [`${prefix}9${local}`] };
  return { exact, variants: [] };
}

/** Como o telefone do cadastro casa com as chaves do contato. */
export function phoneMatch(keys: PhoneKeys, partyPhones: ReadonlyArray<string | null>): PhoneMatch | null {
  const known = partyPhones.map((phone) => phoneKeys(phone).exact).filter((phone) => phone !== null);
  if (keys.exact && known.includes(keys.exact)) return 'exato';
  return known.some((phone) => keys.variants.includes(phone)) ? 'nono_digito' : null;
}

/**
 * Decisão 2 e R-F7-03. `trusted: false` = o telefone não prova a pessoa (digitado no chat do site, ou número que já foi de
 * outro contato). Cadastro arquivado conta como candidato, mas nunca liga sozinho.
 */
export function decideContactMatch(candidates: PartyPhoneCandidate[], options: { trusted?: boolean } = {}): ContactMatch {
  if (candidates.length === 0) return { status: 'sem_vinculo', candidates };
  if (candidates.length > 1) return { status: 'ambiguo', candidates };
  const only = candidates[0]!;
  return only.match === 'exato' && only.active && options.trusted !== false
    ? { status: 'automatico', partyId: only.partyId, candidates }
    : { status: 'sugerido', candidates };
}

export interface PartyPhoneFinder<Tx> {
  /** Cadastros vivos (nem excluídos nem anonimizados) da empresa com um destes telefones. */
  partiesByPhone(tx: Tx, scope: InboxScope, keys: PhoneKeys): Promise<PartyPhoneCandidate[]>;
}

export async function matchContact<Tx>(
  finder: PartyPhoneFinder<Tx>, tx: Tx, scope: InboxScope, identities: readonly ChannelIdentityInput[], options: { trusted?: boolean } = {},
): Promise<ContactMatch> {
  const value = identities.find((identity) => identity.kind === 'telefone')?.value;
  // O "+" diz que o país já está no número: sem ele, um número dos EUA (1 + 10 dígitos) viraria DDD 15.
  const keys = phoneKeys(value ? `+${value}` : null);
  return keys.exact ? decideContactMatch(await finder.partiesByPhone(tx, scope, keys), options) : { status: 'sem_vinculo', candidates: [] };
}

const E164_DIGITS = /^\+?([1-9]\d{7,14})(?:@s\.whatsapp\.net)?$/u;

/** Número escrito por uma pessoa: só dígitos e a pontuação de telefone. O envio tira a pontuação, então é a mesma linha. */
const WRITTEN_PHONE = /^\+?[\d\s().-]+$/u;

export function channelPhone(value: string | null | undefined): string | null {
  const text = (value ?? '').trim();
  return E164_DIGITS.exec(WRITTEN_PHONE.test(text) ? text.replace(/[\s().-]/gu, '') : text)?.[1] ?? null;
}

/** Endereço digitado para abrir conversa: telefone com máscara vira só dígitos; o resto fica como veio. */
export function plainChannelAddress(value: string): string {
  return /[\s().-]/u.test(value) && WRITTEN_PHONE.test(value) ? channelPhone(value) ?? value : value;
}

/** As identidades que o endereço do contato já revela. A migração 20270101000100 preenche com a mesma regra. */
export function derivedIdentities(channel: InboxChannel, externalId: string, phone: string | null | undefined): ChannelIdentityInput[] {
  if (channel === 'web_chat') return [{ kind: 'web', value: externalId }];
  const number = channelPhone(externalId) ?? channelPhone(phone);
  return [
    ...(number ? [{ kind: 'telefone' as const, value: number }] : []),
    ...(channel === 'meta_whatsapp' && /^[A-Z]{2}\.[0-9A-Za-z.]+$/u.test(externalId) ? [{ kind: 'bsuid' as const, value: externalId }] : []),
    ...(channel === 'evolution' && /^[^@\s]+@[^@\s]+$/u.test(externalId) ? [{ kind: 'jid' as const, value: externalId }] : []),
  ];
}

const STABLE_KINDS: readonly ChannelIdentityKind[] = ['bsuid', 'jid', 'web'];
const valuesOf = (contact: ContactState, kinds: readonly ChannelIdentityKind[]) => contact.identities.filter((identity) => kinds.includes(identity.kind)).map((identity) => identity.value);
export const stableOf = (contact: ContactState) => valuesOf(contact, STABLE_KINDS);
export const phonesOf = (contact: ContactState) => valuesOf(contact, ['telefone']);
export const isStableKind = (kind: ChannelIdentityKind) => STABLE_KINDS.includes(kind);

export type ContactResolutionPlan = {
  /** Contato que recebe o aviso; `null` = criar. */
  homeId: string | null;
  merge: string[];
  /** O número passou a outra pessoa: estes contatos perdem o telefone e ficam com a própria conversa. */
  release: string[];
  /** Não dá para afirmar que é a mesma pessoa: nada é juntado, só anotado. */
  review: string[];
  /** O contato que recebe o aviso fica com o telefone. */
  takePhone: boolean;
};

/**
 * Decide o que o aviso autoriza. A Meta só troca o BSUID quando a pessoa troca de número, com aviso próprio. Logo:
 *   - telefone e BSUID no mesmo aviso são a mesma pessoa → junta quem só tinha um deles;
 *   - telefone conhecido com OUTRO BSUID → o número mudou de dono → não junta;
 *   - cadastros diferentes, ou dois telefones diferentes → não junta.
 */
export function planContactResolution(contacts: readonly ContactState[], notice: { phone?: string; stable?: string }): ContactResolutionPlan {
  const { phone, stable } = notice;
  const byStable = stable === undefined ? [] : contacts.filter((contact) => stableOf(contact).includes(stable));
  const byPhone = phone === undefined ? [] : contacts.filter((contact) => phonesOf(contact).includes(phone));
  const home = byStable[0] ?? byPhone.find((contact) => stable === undefined || stableOf(contact).length === 0) ?? null;
  const plan: ContactResolutionPlan = { homeId: home?.id ?? null, merge: [], release: [], review: [], takePhone: phone !== undefined };
  // O que já se sabe de quem recebe, mais o que o aviso afirma; cresce a cada contato juntado.
  const known = { stable: new Set([...(home ? stableOf(home) : []), ...(stable === undefined ? [] : [stable])]), phones: new Set(home ? phonesOf(home) : []), partyId: home?.partyId ?? null };
  for (const other of [...new Set([...byStable, ...byPhone])].filter((contact) => contact.id !== home?.id)) {
    const holdsPhone = phone !== undefined && phonesOf(other).includes(phone);
    if (holdsPhone && stable !== undefined && stableOf(other).some((value) => value !== stable)) {
      plan.release.push(other.id);
      continue;
    }
    const conflict = (values: string[], mine: Set<string>) => mine.size > 0 && values.some((value) => !mine.has(value));
    if (conflict(stableOf(other), known.stable) || conflict(phonesOf(other), known.phones) || (known.partyId && other.partyId && known.partyId !== other.partyId)) {
      plan.review.push(other.id);
      if (holdsPhone) plan.takePhone = false;
      continue;
    }
    plan.merge.push(other.id);
    for (const value of stableOf(other)) known.stable.add(value);
    for (const value of phonesOf(other)) known.phones.add(value);
    known.partyId ??= other.partyId;
  }
  return plan;
}

/** Vínculo que fica na junção: a escolha de uma pessoa (confirmar, depois recusar) vale mais que o automático. */
const LINK_RANK: Record<PartyLinkStatus, number> = { confirmado: 5, recusado: 4, automatico: 3, ambiguo: 2, sugerido: 1, sem_vinculo: 0 };
export function strongerLink(left: ContactState, right: ContactState): Pick<ContactState, 'partyId' | 'partyLinkStatus' | 'partyLinkedBy' | 'partyLinkedAt'> {
  const { partyId, partyLinkStatus, partyLinkedBy, partyLinkedAt } = LINK_RANK[right.partyLinkStatus] > LINK_RANK[left.partyLinkStatus] ? right : left;
  return { partyId, partyLinkStatus, partyLinkedBy, partyLinkedAt };
}
