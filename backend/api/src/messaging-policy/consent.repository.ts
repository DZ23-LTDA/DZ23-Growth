import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { derivedIdentities, phoneKeys } from '../inbox/links/contact-match.js';
import { normalizeBrazilPhone } from '../dunning/channels/channel.port.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { MessagingChannel } from './policy.js';

/**
 * F7-A3: leitura e gravação do consentimento. A pessoa é resolvida pelas tabelas da A1 (`inbox_contacts.merged_into_id`,
 * `party_id` e `inbox_contact_identities`), na hora, em toda leitura: juntar ou ligar contatos não exige copiar nada.
 *
 *   - BLOQUEIO vale por qualquer chave da pessoa: os contatos dela (inclusive os juntados), telefone, BSUID e cadastro.
 *   - CONSENTIMENTO só vale pelo contato que o deu, enquanto ele não for absorvido, ou pelo cadastro + telefone exato. Na junção o
 *     bloqueio passa e o consentimento não. Nunca vale só pelo telefone: número muda de dono.
 */
export type MessagingScope = { tenantId: string; companyId: string };
export type SubjectKeyKind = 'contato' | 'telefone' | 'bsuid' | 'jid' | 'web' | 'cadastro' | 'cadastro_telefone';
export type RecordedPurpose = 'utilidade' | 'marketing' | 'todas';
export type ConsentAction = 'concedido' | 'revogado';
export type ConsentOrigin = 'palavra' | 'mensagem' | 'presencial' | 'telefone' | 'formulario' | 'email' | 'outro';

export type ConsentEvent = {
  id: string;
  contactId: string | null;
  partyId: string | null;
  purpose: RecordedPurpose;
  action: ConsentAction;
  origin: ConsentOrigin;
  noticeText: string | null;
  evidenceMessageId: string | null;
  occurredAt: Date;
  recordedAt: Date;
  createdBy: string;
};
export type NewConsentEvent = Omit<ConsentEvent, 'recordedAt'> & { idempotencyKey: string; subjectHashes: string[] };
export type ConsentState = { subjectHash: string; purpose: RecordedPurpose; status: ConsentAction; seq: number; occurredAt: Date; byWord: boolean };

export type ConsentSubject = {
  contactId: string | null;
  partyId: string | null;
  /** O contato e os que foram juntados a ele. */
  contactIds: string[];
  /** Telefones da pessoa, na forma única. */
  phones: string[];
  /** Quem atende as conversas dela (para o "só as suas"). */
  assignees: string[];
  ownerId: string | null;
  /** Chaves da própria pessoa: um bloqueio em qualquer uma barra. */
  own: string[];
  /** O cadastro e outros contatos dele ou com o mesmo número: barram, até a própria pessoa consentir depois. */
  related: string[];
  /** As únicas chaves de onde sai uma permissão. */
  grants: string[];
  /** Onde um registro novo grava. */
  write: string[];
};
export type InboundMessageRow = { id: string; contactId: string | null; direction: string; kind: string; body: string; createdAt: Date };

export interface MessagingConsentRepository<Tx> {
  /** Relógio do servidor de banco. */
  now(tx: Tx): Promise<Date>;
  contactSubject(tx: Tx, scope: MessagingScope, contactId: string): Promise<ConsentSubject | null>;
  /** `phone` ausente = o telefone que a cobrança usa. */
  partySubject(tx: Tx, scope: MessagingScope, partyId: string, phone?: string): Promise<ConsentSubject | null>;
  /** Põe em fila quem mexe na mesma pessoa, até o fim da transação. */
  lock(tx: Tx, scope: MessagingScope, hashes: readonly string[]): Promise<void>;
  findEventByKey(tx: Tx, scope: MessagingScope, idempotencyKey: string): Promise<ConsentEvent | null>;
  /** Grava o evento e a situação de cada chave. */
  append(tx: Tx, scope: MessagingScope, event: NewConsentEvent): Promise<ConsentEvent>;
  states(tx: Tx, scope: MessagingScope, hashes: readonly string[]): Promise<ConsentState[]>;
  listEvents(tx: Tx, scope: MessagingScope, subject: ConsentSubject, limit: number): Promise<ConsentEvent[]>;
  lastInboundAt(tx: Tx, scope: MessagingScope, contactIds: readonly string[], channel: MessagingChannel): Promise<Date | null>;
  dunningOptOut(tx: Tx, scope: MessagingScope, subject: ConsentSubject): Promise<boolean>;
  message(tx: Tx, scope: MessagingScope, messageId: string): Promise<InboundMessageRow | null>;
}

/** As chaves de uma pessoa: é só disto que a situação da autorização sai. */
export type ConsentKeys = Pick<ConsentSubject, 'own' | 'related' | 'grants'>;
export type DunningTarget = { partyId: string; phone: string };
/** Muitos clientes de uma vez (PONTOS-W2): a mesma leitura de `partySubject`, com um número fixo de consultas por lote. */
export interface MessagingConsentBatchRepository<Tx> {
  partySubjects(tx: Tx, scope: MessagingScope, targets: readonly DunningTarget[]): Promise<Map<string, ConsentKeys & Pick<ConsentSubject, 'partyId' | 'phones'>>>;
  states(tx: Tx, scope: MessagingScope, hashes: readonly string[]): Promise<ConsentState[]>;
  /** Quem saiu da régua, lido uma vez: responde por qualquer pessoa da empresa como `dunningOptOut`. */
  dunningOptOuts(tx: Tx, scope: MessagingScope): Promise<(subject: Pick<ConsentSubject, 'partyId' | 'phones'>) => boolean>;
}

/* ------------------------------------------------------------------------------------------------
 * Chaves da pessoa
 * ---------------------------------------------------------------------------------------------- */

/** Telefone com país, só dígitos, sempre com o nono dígito quando é celular: as duas formas são a mesma linha. */
export function canonicalPhone(value: string | null | undefined): string | null {
  const digits = (value ?? '').replace(/\D/gu, '');
  if (!/^[1-9]\d{7,14}$/u.test(digits)) return null;
  const { exact, variants } = phoneKeys(`+${digits}`);
  return exact ? [exact, ...variants].sort((left, right) => right.length - left.length)[0]! : digits;
}

/** Telefone do cadastro, que pode vir sem o país. */
export function partyPhone(value: string | null | undefined): string | null {
  return canonicalPhone(normalizeBrazilPhone(value) ?? (value?.trim().startsWith('+') ? value : null));
}

/** SHA-256 com a empresa dentro. Não é anonimização: quem tem o banco pode testar números. Serve para não guardar o telefone aqui. */
export function subjectHash(scope: MessagingScope, kind: SubjectKeyKind, value: string): string {
  const normalized = kind === 'telefone' ? canonicalPhone(value) ?? value : value;
  return createHash('sha256').update(JSON.stringify([scope.tenantId, scope.companyId, kind, normalized]), 'utf8').digest('hex');
}

export type RawIdentity = { kind: string; value: string };
export type RawSubject = {
  contactId: string | null;
  partyId: string | null;
  contactIds: string[];
  /** Destes, os que não foram absorvidos: só o consentimento deles vale. */
  livingIds: string[];
  identities: RawIdentity[];
  /** Outros contatos que hoje têm o mesmo telefone ou BSUID (e os juntados a eles). */
  holders: string[];
  /** Outros contatos ligados ao mesmo cadastro (e os juntados a eles), com as identidades deles. */
  siblings: { contactIds: string[]; identities: RawIdentity[] };
  assignees: string[];
  ownerId: string | null;
};

const HASHED_KINDS: readonly string[] = ['telefone', 'bsuid', 'jid', 'web'] satisfies SubjectKeyKind[];
/** Sem limite, um cadastro com contatos demais tornaria cada envio lento; acima disto, erro, e erro não envia. */
export const MAX_SUBJECT_CONTACTS = 300;

export function buildSubject(scope: MessagingScope, raw: RawSubject): ConsentSubject {
  if (raw.contactIds.length + raw.holders.length + raw.siblings.contactIds.length > MAX_SUBJECT_CONTACTS) throw new Error('MESSAGING_SUBJECT_TOO_LARGE');
  // Nome de usuário nunca vira chave: ele muda de dono.
  const identityHashes = (rows: RawIdentity[]) => rows.filter((row) => HASHED_KINDS.includes(row.kind)).map((row) => subjectHash(scope, row.kind as SubjectKeyKind, row.value));
  const contactHashes = (ids: string[]) => ids.map((id) => subjectHash(scope, 'contato', id));
  const phones = unique(raw.identities.filter((row) => row.kind === 'telefone').map((row) => canonicalPhone(row.value)).filter((value) => value !== null));
  const partyHash = raw.partyId ? [subjectHash(scope, 'cadastro', raw.partyId)] : [];
  const partyPhones = raw.partyId ? phones.map((phone) => subjectHash(scope, 'cadastro_telefone', `${raw.partyId}:${phone}`)) : [];
  // Registro feito no contato não grava na chave do cadastro: senão o consentimento de um contato absorvido voltaria por ela.
  const own = unique([...contactHashes(raw.contactIds), ...identityHashes(raw.identities), ...(raw.contactId ? [] : partyPhones)]);
  return {
    contactId: raw.contactId, partyId: raw.partyId, contactIds: raw.contactIds, phones, assignees: raw.assignees, ownerId: raw.ownerId, own,
    grants: unique([...contactHashes(raw.livingIds), ...partyPhones]),
    related: unique([...contactHashes(raw.holders), ...contactHashes(raw.siblings.contactIds), ...identityHashes(raw.siblings.identities), ...partyHash, ...partyPhones]).filter((hash) => !own.includes(hash)),
    write: raw.contactId ? own : [...own, ...partyHash],
  };
}

const unique = <T>(values: T[]): T[] => [...new Set(values)];
function groupBy<T>(values: readonly T[], keyOf: (value: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const group = groups.get(keyOf(value));
    if (group) group.push(value); else groups.set(keyOf(value), [value]);
  }
  return groups;
}

/** As formas em que o mesmo telefone pode estar gravado. */
export function storedPhoneForms(phone: string): string[] {
  const { exact, variants } = phoneKeys(`+${phone}`);
  return exact ? [exact, ...variants] : [phone];
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type ContactRow = { id: string; channel: MessagingChannel; external_id: string; phone: string | null; party_id: string | null; merged_into_id: string | null };
type EventRow = {
  id: string; contact_id: string | null; party_id: string | null; purpose: RecordedPurpose; action: ConsentAction; origin: ConsentOrigin; notice_text: string | null;
  evidence_message_id: string | null; occurred_at: Date | string; created_at: Date | string; created_by: string;
};
const date = (value: Date | string): Date => (value instanceof Date ? value : new Date(value));
const list = (values: readonly string[]) => sql`(SELECT jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))`;
const EVENT_COLUMNS = sql`e.id, e.contact_id, e.party_id, e.purpose, e.action, e.origin, e.notice_text, e.evidence_message_id, e.occurred_at, e.created_at, e.created_by`;

function toEvent(row: EventRow): ConsentEvent {
  return {
    id: row.id, contactId: row.contact_id, partyId: row.party_id, purpose: row.purpose, action: row.action, origin: row.origin, noticeText: row.notice_text,
    evidenceMessageId: row.evidence_message_id, occurredAt: date(row.occurred_at), recordedAt: date(row.created_at), createdBy: row.created_by,
  };
}

/** Milissegundo do Postgres: o JavaScript não guarda microssegundo, e o limite de 24 h é comparado aqui. */
const CLOCK = sql`date_trunc('milliseconds', clock_timestamp())`;

export class DrizzleMessagingConsentRepository implements MessagingConsentRepository<DatabaseTransaction>, MessagingConsentBatchRepository<DatabaseTransaction> {
  async now(tx: DatabaseTransaction): Promise<Date> {
    return date((await tx.execute(sql`SELECT ${CLOCK} AS at`)).rows[0]!.at as Date | string);
  }

  async contactSubject(tx: DatabaseTransaction, scope: MessagingScope, contactId: string): Promise<ConsentSubject | null> {
    const root = (await tx.execute(sql`
      WITH RECURSIVE path AS (
        SELECT c.id, c.merged_into_id, 1 AS depth FROM public.inbox_contacts AS c WHERE ${inScope(scope, 'c')} AND c.id = ${contactId}::uuid
        UNION ALL
        SELECT c.id, c.merged_into_id, path.depth + 1 FROM path JOIN public.inbox_contacts AS c ON ${inScope(scope, 'c')} AND c.id = path.merged_into_id WHERE path.depth < 20
      ) SELECT id FROM path WHERE merged_into_id IS NULL`)).rows[0]?.id as string | undefined;
    if (!root) return null;
    const family = await this.family(tx, scope, [root]);
    const partyId = family.find((row) => row.id === root)!.party_id;
    return this.subject(tx, scope, { contactId: root, partyId, family, identities: await this.identities(tx, scope, family), ownerId: null });
  }

  async partySubject(tx: DatabaseTransaction, scope: MessagingScope, partyId: string, phone?: string): Promise<ConsentSubject | null> {
    const party = (await tx.execute(sql`
      SELECT p.owner_id, COALESCE(bc.phone, p.mobile, p.phone) AS phone FROM public.parties AS p
        LEFT JOIN LATERAL (SELECT c.phone FROM public.party_contacts AS c WHERE c.tenant_id = p.tenant_id AND c.company_id = p.company_id AND c.party_id = p.id
          AND c.deleted_at IS NULL AND c.is_billing ORDER BY c.position, c.created_at LIMIT 1) AS bc ON true
       WHERE ${inScope(scope, 'p')} AND p.id = ${partyId}::uuid AND p.deleted_at IS NULL AND p.anonymized_at IS NULL`)).rows[0] as { owner_id: string; phone: string | null } | undefined;
    if (!party) return null;
    const target = partyPhone(phone ?? party.phone);
    const identities = target ? [{ kind: 'telefone', value: target }] : [];
    const holding = (await this.holders(tx, scope, identities, [])).filter((row) => row.party_id === partyId);
    const family = holding.length > 0 ? await this.family(tx, scope, holding.map((row) => row.id)) : [];
    return this.subject(tx, scope, { contactId: null, partyId, family, identities, ownerId: party.owner_id });
  }

  private async subject(tx: DatabaseTransaction, scope: MessagingScope,
    input: { contactId: string | null; partyId: string | null; family: ContactRow[]; identities: RawIdentity[]; ownerId: string | null }): Promise<ConsentSubject> {
    const contactIds = input.family.map((row) => row.id);
    const holding = await this.holders(tx, scope, input.identities, contactIds);
    const holders = holding.length > 0 ? await this.family(tx, scope, holding.map((row) => row.id)) : [];
    const linked = input.partyId ? (await tx.execute(sql`
      SELECT c.id FROM public.inbox_contacts AS c WHERE ${inScope(scope, 'c')} AND c.party_id = ${input.partyId}::uuid AND c.merged_into_id IS NULL
         AND c.id::text NOT IN ${list(contactIds)} LIMIT ${MAX_SUBJECT_CONTACTS + 1}`)).rows as Array<{ id: string }> : [];
    const siblings = linked.length > 0 ? await this.family(tx, scope, linked.map((row) => row.id)) : [];
    const assignees = contactIds.length > 0 ? (await tx.execute(sql`
      SELECT DISTINCT v.assignee_actor_id AS id FROM public.inbox_conversations AS v WHERE ${inScope(scope, 'v')} AND v.contact_id::text IN ${list(contactIds)}
         AND v.assignee_actor_id IS NOT NULL`)).rows.map((row) => String(row.id)) : [];
    return buildSubject(scope, {
      contactId: input.contactId, partyId: input.partyId, contactIds, livingIds: input.family.filter((row) => row.merged_into_id === null).map((row) => row.id), identities: input.identities, holders: holders.map((row) => row.id), assignees, ownerId: input.ownerId,
      siblings: { contactIds: siblings.map((row) => row.id), identities: siblings.length > 0 ? await this.identities(tx, scope, siblings) : [] },
    });
  }

  /** Os contatos e os que foram juntados a eles. */
  private async family(tx: DatabaseTransaction, scope: MessagingScope, ids: string[]): Promise<ContactRow[]> {
    return (await tx.execute(sql`
      WITH RECURSIVE tree AS (
        SELECT c.id, 1 AS depth FROM public.inbox_contacts AS c WHERE ${inScope(scope, 'c')} AND c.id::text IN ${list(ids)}
        UNION
        SELECT c.id, tree.depth + 1 FROM tree JOIN public.inbox_contacts AS c ON ${inScope(scope, 'c')} AND c.merged_into_id = tree.id WHERE tree.depth < 20
      ) SELECT DISTINCT c.id, c.channel, c.external_id, c.phone, c.party_id, c.merged_into_id FROM tree JOIN public.inbox_contacts AS c ON ${inScope(scope, 'c')} AND c.id = tree.id
      LIMIT ${MAX_SUBJECT_CONTACTS + 1}`)).rows as ContactRow[];
  }

  /** As ativas, mais as que o endereço do contato vivo já revela (contato criado antes de ter identidade gravada). */
  private async identities(tx: DatabaseTransaction, scope: MessagingScope, contacts: ContactRow[]): Promise<RawIdentity[]> {
    const rows = (await tx.execute(sql`
      SELECT i.kind, i.value FROM public.inbox_contact_identities AS i WHERE ${inScope(scope, 'i')} AND i.replaced_at IS NULL AND i.contact_id::text IN ${list(contacts.map((row) => row.id))}`)).rows as RawIdentity[];
    return [...rows, ...contacts.filter((row) => row.merged_into_id === null).flatMap((row) => derivedIdentities(row.channel, row.external_id, row.phone))];
  }

  private async holders(tx: DatabaseTransaction, scope: MessagingScope, identities: RawIdentity[], except: string[]): Promise<Array<{ id: string; party_id: string | null }>> {
    const phones = identities.filter((row) => row.kind === 'telefone').flatMap((row) => storedPhoneForms(canonicalPhone(row.value) ?? row.value));
    const stable = identities.filter((row) => row.kind === 'bsuid').map((row) => row.value);
    if (phones.length + stable.length === 0) return [];
    const addresses = [...phones, ...phones.map((phone) => `+${phone}`), ...stable];
    return (await tx.execute(sql`
      SELECT c.id, c.party_id FROM public.inbox_contacts AS c
       WHERE ${inScope(scope, 'c')} AND c.merged_into_id IS NULL AND c.id::text NOT IN ${list(except)}
         AND (c.id IN (SELECT i.contact_id FROM public.inbox_contact_identities AS i WHERE ${inScope(scope, 'i')} AND i.replaced_at IS NULL
                AND ((i.kind = 'telefone' AND i.value IN ${list(phones)}) OR (i.kind = 'bsuid' AND i.value IN ${list(stable)})))
              OR (c.channel <> 'web_chat' AND c.external_id IN ${list(addresses)}))
       LIMIT ${MAX_SUBJECT_CONTACTS + 1}`)).rows as Array<{ id: string; party_id: string | null }>;
  }

  /**
   * As chaves de muitos clientes, com cinco consultas para o lote inteiro. Quem monta as chaves é o mesmo `buildSubject` de um cliente
   * só. Quem atende e o dono do cadastro ficam de fora: não entram na decisão.
   */
  async partySubjects(tx: DatabaseTransaction, scope: MessagingScope, targets: readonly DunningTarget[]): Promise<Map<string, ConsentSubject>> {
    const people = targets.map((target) => ({ partyId: target.partyId, phone: partyPhone(target.phone) }));
    const phones = unique(people.map((person) => person.phone).filter((phone) => phone !== null));
    const forms = phones.flatMap((phone) => storedPhoneForms(phone).map((form) => ({ phone, form })));
    const holders = groupBy(await this.phoneHolders(tx, scope, forms), (row) => row.phone);
    const linked = groupBy((await tx.execute(sql`
      SELECT c.id, c.party_id FROM public.inbox_contacts AS c WHERE ${inScope(scope, 'c')} AND c.merged_into_id IS NULL
         AND c.party_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(people.map((person) => person.partyId))}::jsonb)::uuid)`)).rows as Array<{ id: string; party_id: string }>, (row) => row.party_id);
    const families = groupBy(await this.families(tx, scope, unique([...holders.values(), ...linked.values()].flat().map((row) => row.id))), (row) => row.root);
    const siblingIds = unique([...linked.values()].flat().flatMap((row) => (families.get(row.id) ?? []).map((member) => member.id)));
    const identities = groupBy(siblingIds.length > 0 ? (await tx.execute(sql`
      SELECT i.contact_id, i.kind, i.value FROM public.inbox_contact_identities AS i WHERE ${inScope(scope, 'i')} AND i.replaced_at IS NULL
         AND i.contact_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(siblingIds)}::jsonb)::uuid)`)).rows as Array<RawIdentity & { contact_id: string }> : [], (row) => row.contact_id);

    return new Map(people.map((person) => {
      const holding = person.phone ? holders.get(person.phone) ?? [] : [];
      const membersOf = (rows: ReadonlyArray<{ id: string }>) => rows.flatMap((row) => families.get(row.id) ?? []);
      const family = membersOf(holding.filter((row) => row.party_id === person.partyId));
      const mine = new Set(family.map((row) => row.id));
      const siblings = membersOf((linked.get(person.partyId) ?? []).filter((row) => !mine.has(row.id)));
      return [person.partyId, buildSubject(scope, {
        contactId: null, partyId: person.partyId, contactIds: [...mine], livingIds: family.filter((row) => row.merged_into_id === null).map((row) => row.id),
        identities: person.phone ? [{ kind: 'telefone', value: person.phone }] : [], holders: membersOf(holding.filter((row) => !mine.has(row.id))).map((row) => row.id), assignees: [], ownerId: null,
        siblings: {
          contactIds: siblings.map((row) => row.id),
          identities: [...siblings.flatMap((row) => identities.get(row.id) ?? []),
            ...siblings.filter((row) => row.merged_into_id === null).flatMap((row) => derivedIdentities(row.channel, row.external_id, row.phone))],
        },
      })];
    }));
  }

  /** Os contatos vivos que têm cada telefone, em qualquer das formas gravadas: a mesma regra de `holders`. */
  private async phoneHolders(tx: DatabaseTransaction, scope: MessagingScope, forms: ReadonlyArray<{ phone: string; form: string }>): Promise<Array<{ phone: string; id: string; party_id: string | null }>> {
    if (forms.length === 0) return [];
    const addresses = forms.flatMap((row) => [row, { phone: row.phone, form: `+${row.form}` }]);
    return (await tx.execute(sql`
      SELECT f.phone, c.id, c.party_id FROM jsonb_to_recordset(${JSON.stringify(forms)}::jsonb) AS f(phone text, form text)
        JOIN public.inbox_contact_identities AS i ON ${inScope(scope, 'i')} AND i.replaced_at IS NULL AND i.kind = 'telefone' AND i.value = f.form
        JOIN public.inbox_contacts AS c ON ${inScope(scope, 'c')} AND c.id = i.contact_id AND c.merged_into_id IS NULL
      UNION
      SELECT f.phone, c.id, c.party_id FROM jsonb_to_recordset(${JSON.stringify(addresses)}::jsonb) AS f(phone text, form text)
        JOIN public.inbox_contacts AS c ON ${inScope(scope, 'c')} AND c.merged_into_id IS NULL AND c.channel <> 'web_chat' AND c.external_id = f.form`)).rows as Array<{ phone: string; id: string; party_id: string | null }>;
  }

  /** Como `family`, dizendo de quem é cada contato. */
  private async families(tx: DatabaseTransaction, scope: MessagingScope, roots: string[]): Promise<Array<ContactRow & { root: string }>> {
    if (roots.length === 0) return [];
    return (await tx.execute(sql`
      WITH RECURSIVE tree AS (
        SELECT c.id AS root, c.id, 1 AS depth FROM public.inbox_contacts AS c WHERE ${inScope(scope, 'c')} AND c.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(roots)}::jsonb)::uuid)
        UNION
        SELECT tree.root, c.id, tree.depth + 1 FROM tree JOIN public.inbox_contacts AS c ON ${inScope(scope, 'c')} AND c.merged_into_id = tree.id WHERE tree.depth < 20
      ) SELECT DISTINCT tree.root, c.id, c.channel, c.external_id, c.phone, c.party_id, c.merged_into_id FROM tree JOIN public.inbox_contacts AS c ON ${inScope(scope, 'c')} AND c.id = tree.id`)).rows as Array<ContactRow & { root: string }>;
  }

  async lock(tx: DatabaseTransaction, scope: MessagingScope, hashes: readonly string[]): Promise<void> {
    for (const hash of [...new Set(hashes)].sort()) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`messaging-consent:${scope.tenantId}:${scope.companyId}:${hash}`}, 0))`);
    }
  }

  async findEventByKey(tx: DatabaseTransaction, scope: MessagingScope, idempotencyKey: string): Promise<ConsentEvent | null> {
    const row = (await tx.execute(sql`SELECT ${EVENT_COLUMNS} FROM public.messaging_consent_events AS e WHERE ${inScope(scope, 'e')} AND e.idempotency_key = ${idempotencyKey}`)).rows[0];
    return row ? toEvent(row as EventRow) : null;
  }

  async append(tx: DatabaseTransaction, scope: MessagingScope, event: NewConsentEvent): Promise<ConsentEvent> {
    const row = (await tx.execute(sql`
      INSERT INTO public.messaging_consent_events AS e (id, tenant_id, company_id, contact_id, party_id, purpose, action, origin, notice_text, evidence_message_id, subject_hashes,
        idempotency_key, occurred_at, created_by)
      VALUES (${event.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${event.contactId}::uuid, ${event.partyId}::uuid, ${event.purpose}, ${event.action}, ${event.origin}, ${event.noticeText},
        ${event.evidenceMessageId}::uuid, ${JSON.stringify(event.subjectHashes)}::jsonb, ${event.idempotencyKey}, ${event.occurredAt.toISOString()}::timestamptz, ${event.createdBy})
      RETURNING ${EVENT_COLUMNS}, e.seq::text AS seq`)).rows[0] as EventRow & { seq: string };
    await tx.execute(sql`
      INSERT INTO public.messaging_consents AS s (tenant_id, company_id, subject_hash, purpose, status, last_event_id, last_event_seq, occurred_at, by_word)
      SELECT ${scope.tenantId}, ${scope.companyId}, keys.hash, ${event.purpose}, ${event.action}, ${event.id}::uuid, ${row.seq}::bigint, ${event.occurredAt.toISOString()}::timestamptz, ${event.origin === 'palavra'}::boolean
        FROM jsonb_array_elements_text(${JSON.stringify(event.subjectHashes)}::jsonb) AS keys(hash)
      ON CONFLICT (tenant_id, company_id, subject_hash, purpose) DO UPDATE SET status = EXCLUDED.status, last_event_id = EXCLUDED.last_event_id,
        last_event_seq = EXCLUDED.last_event_seq, occurred_at = EXCLUDED.occurred_at, by_word = EXCLUDED.by_word, updated_at = now()`);
    return toEvent(row);
  }

  async states(tx: DatabaseTransaction, scope: MessagingScope, hashes: readonly string[]): Promise<ConsentState[]> {
    const rows = (await tx.execute(sql`
      SELECT s.subject_hash, s.purpose, s.status, s.last_event_seq::text AS seq, s.occurred_at, s.by_word FROM public.messaging_consents AS s
       WHERE ${inScope(scope, 's')} AND s.subject_hash IN ${list(hashes)}`)).rows as Array<{ subject_hash: string; purpose: RecordedPurpose; status: ConsentAction; seq: string; occurred_at: Date | string; by_word: boolean }>;
    return rows.map((row) => ({ subjectHash: row.subject_hash, purpose: row.purpose, status: row.status, seq: Number(row.seq), occurredAt: date(row.occurred_at), byWord: row.by_word }));
  }

  async listEvents(tx: DatabaseTransaction, scope: MessagingScope, subject: ConsentSubject, limit: number): Promise<ConsentEvent[]> {
    return ((await tx.execute(sql`
      SELECT ${EVENT_COLUMNS} FROM public.messaging_consent_events AS e
       WHERE ${inScope(scope, 'e')} AND (e.contact_id::text IN ${list(subject.contactIds)} OR (${subject.contactId === null}::boolean AND e.party_id = ${subject.partyId}::uuid))
       ORDER BY e.seq DESC LIMIT ${limit}`)).rows as EventRow[]).map(toEvent);
  }

  async lastInboundAt(tx: DatabaseTransaction, scope: MessagingScope, contactIds: readonly string[], channel: MessagingChannel): Promise<Date | null> {
    if (contactIds.length === 0) return null;
    // A hora é a da mensagem, dada pelo provedor. Até 5 min à frente do banco é relógio adiantado (conta como agora); mais que
    // isso não abre janela.
    const at = (await tx.execute(sql`
      SELECT LEAST(max(m.created_at), ${CLOCK}) AS at FROM public.inbox_conversations AS v
        JOIN public.inbox_messages AS m ON m.tenant_id = v.tenant_id AND m.company_id = v.company_id AND m.conversation_id = v.id
       WHERE ${inScope(scope, 'v')} AND v.contact_id::text IN ${list(contactIds)} AND v.channel = ${channel} AND m.direction = 'inbound' AND m.kind <> 'system'
         AND m.created_at <= clock_timestamp() + interval '5 minutes'
      HAVING max(m.created_at) IS NOT NULL`)).rows[0]?.at as Date | string | undefined;
    return at ? date(at) : null;
  }

  async dunningOptOut(tx: DatabaseTransaction, scope: MessagingScope, subject: ConsentSubject): Promise<boolean> {
    // Sem cadastro ligado, vale o telefone: os 8 últimos dígitos filtram e a forma única confere.
    const tails = subject.phones.map((phone) => phone.slice(-8));
    const rows = (await tx.execute(sql`
      SELECT p.id, ARRAY_REMOVE(ARRAY[p.mobile, p.phone] || ARRAY(SELECT c.phone FROM public.party_contacts AS c WHERE c.tenant_id = p.tenant_id AND c.company_id = p.company_id
               AND c.party_id = p.id AND c.deleted_at IS NULL), NULL) AS phones
        FROM public.fin_party_dunning_prefs AS pr
        JOIN public.parties AS p ON p.tenant_id = pr.tenant_id AND p.company_id = pr.company_id AND p.id = pr.party_id
       WHERE ${inScope(scope, 'pr')} AND (pr.opted_out OR (pr.channels IS NOT NULL AND NOT ('whatsapp' = ANY (pr.channels))))
         AND (p.id = ${subject.partyId}::uuid OR EXISTS (
           SELECT 1 FROM unnest(ARRAY[p.mobile, p.phone] || ARRAY(SELECT c.phone FROM public.party_contacts AS c WHERE c.tenant_id = p.tenant_id AND c.company_id = p.company_id
             AND c.party_id = p.id AND c.deleted_at IS NULL)) AS known(phone) WHERE right(regexp_replace(known.phone, '[^0-9]', '', 'g'), 8) IN ${list(tails)}))`)).rows as Array<{ id: string; phones: string[] }>;
    return rows.some((row) => row.id === subject.partyId || row.phones.some((phone) => subject.phones.includes(partyPhone(phone) ?? '')));
  }

  async dunningOptOuts(tx: DatabaseTransaction, scope: MessagingScope): Promise<(subject: Pick<ConsentSubject, 'partyId' | 'phones'>) => boolean> {
    const rows = (await tx.execute(sql`
      SELECT p.id, ARRAY_REMOVE(ARRAY[p.mobile, p.phone] || ARRAY(SELECT c.phone FROM public.party_contacts AS c WHERE c.tenant_id = p.tenant_id AND c.company_id = p.company_id
               AND c.party_id = p.id AND c.deleted_at IS NULL), NULL) AS phones
        FROM public.fin_party_dunning_prefs AS pr
        JOIN public.parties AS p ON p.tenant_id = pr.tenant_id AND p.company_id = pr.company_id AND p.id = pr.party_id
       WHERE ${inScope(scope, 'pr')} AND (pr.opted_out OR (pr.channels IS NOT NULL AND NOT ('whatsapp' = ANY (pr.channels))))`)).rows as Array<{ id: string; phones: string[] }>;
    const people = new Set(rows.map((row) => row.id));
    const phones = new Set(rows.flatMap((row) => row.phones.map(partyPhone)));
    return (subject) => (subject.partyId !== null && people.has(subject.partyId)) || subject.phones.some((phone) => phones.has(phone));
  }

  async message(tx: DatabaseTransaction, scope: MessagingScope, messageId: string): Promise<InboundMessageRow | null> {
    const row = (await tx.execute(sql`
      SELECT m.id, v.contact_id, m.direction, m.kind, m.body, LEAST(m.created_at, ${CLOCK}) AS at FROM public.inbox_messages AS m
        JOIN public.inbox_conversations AS v ON v.tenant_id = m.tenant_id AND v.company_id = m.company_id AND v.id = m.conversation_id
       WHERE ${inScope(scope, 'm')} AND m.id = ${messageId}::uuid`)).rows[0] as { id: string; contact_id: string | null; direction: string; kind: string; body: string; at: Date | string } | undefined;
    return row ? { id: row.id, contactId: row.contact_id, direction: row.direction, kind: row.kind, body: row.body, createdAt: date(row.at) } : null;
  }
}

/** Filtro explícito da empresa, além da RLS. `alias` é sempre texto fixo deste arquivo. */
function inScope(scope: MessagingScope, alias: 'c' | 'p' | 'v' | 'i' | 'e' | 's' | 'm' | 'pr') {
  return sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;
}
