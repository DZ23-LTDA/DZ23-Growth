import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { validEnv } from './helpers/env.js';
import { createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DunningConsentService } from '../api/src/dunning/whatsapp-consent.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import * as messaging from '../api/src/messaging-policy/index.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';

/*
 * PONTOS-W2 (item 1): a contagem de quem deixa de receber cobrança por WhatsApp em consulta agrupada, no Postgres real.
 *   1. 5.000 clientes em aberto: o número de consultas não cresce com o número de clientes, e a resposta é a mesma;
 *   2. massa variada (junção, outro contato, telefone dividido, nono dígito, saída da régua, contato antigo sem identidade): a resposta
 *      agrupada é a mesma da política da régua, cliente a cliente;
 *   3. a empresa vizinha, com os mesmos telefones e o contrário registrado, não muda a conta;
 *   4. pessoa com contatos demais continua sendo erro, e não permissão.
 * Dados SINTETICOS; nenhuma rede.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

type Scope = { tenantId: string; companyId: string };
type Person = { id: string; phone: string };
type Contact = { id: string; channel: string; externalId: string; phone: string | null; partyId: string | null; mergedInto: string | null; identities: Array<{ kind: string; value: string }> };
const CUSTOMERS = 5_000;
/** Teto folgado para 5.000 clientes: antes eram cerca de oito por cliente. */
const MAX_QUERIES = 60;
const template = { name: '-', language: 'pt_BR', params: [] };
const mobile = (index: number) => `119${String(60_000_000 + index)}`;

/** Sorteio com semente: a massa é sempre a mesma. */
function dice(seed: number) {
  let state = seed;
  const next = () => { state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0; return state / 2 ** 32; };
  return { chance: (value: number) => next() < value, pick: <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]! };
}

describeWithDatabase('PONTOS-W2: contagem da régua em consulta agrupada, no Postgres real', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let big: Scope;
  let mixed: Scope;
  let neighbour: Scope;
  let queries = 0;

  const run = <T>(scope: Scope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, (tx) => work(new Proxy(tx, {
    get: (target, key) => {
      if (key === 'execute') queries += 1;
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  })));
  const as = async <T>(scope: Scope, work: () => Promise<T>): Promise<T> => {
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await admin.query('COMMIT');
      return result;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  };
  const service = new DunningConsentService((scope, work) => run(scope, work));
  const consents = new messaging.ConsentService<DatabaseTransaction>({ repository: new messaging.DrizzleMessagingPolicyRepository(), transaction: (scope, work) => run(scope, work) });
  const single = messaging.dunningWhatsappPolicy(new messaging.MessagingPolicyService<DatabaseTransaction>(new messaging.DrizzleMessagingPolicyRepository()));
  const many = (tx: DatabaseTransaction, scope: Scope, people: Person[]) => messaging.dunningWhatsappPolicyMany(new messaging.DrizzleMessagingPolicyRepository())(tx, scope, people.map((person) => ({ partyId: person.id, phone: `55${person.phone}` })));

  /** Clientes, cada um com um título em aberto. */
  async function customers(scope: Scope, people: Person[]) {
    await run(scope, (tx) => provisionFinanceDefaults(tx, scope));
    const input = JSON.stringify(people.map((person) => ({ ...person, doc: randomUUID() })));
    await as(scope, async () => {
      const values = [scope.tenantId, scope.companyId, input];
      const from = 'FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, phone text, doc uuid)';
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, mobile, owner_id, created_by, updated_by)
        SELECT x.id, $1, $2, 'pf', ARRAY['customer']::text[], 'Cliente SINTETICO', x.phone, 'dono', 'teste:pw2', 'teste:pw2' ${from}`, values);
      await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, total_cents, installments_count, owner_id, created_by)
        SELECT x.doc, $1, $2, 'receber', x.id, 'Titulo SINTETICO', '2026-12-01', 1000, 1, 'dono', 'teste:pw2' ${from}`, values);
      await admin.query(`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by)
        SELECT $1, $2, x.doc, 1, (SELECT c.id FROM public.fin_categories AS c WHERE c.tenant_id = $1 AND c.company_id = $2 AND c.kind = 'receita'
          AND NOT EXISTS (SELECT 1 FROM public.fin_categories AS s WHERE s.tenant_id = c.tenant_id AND s.company_id = c.company_id AND s.parent_id = c.id) ORDER BY c.id LIMIT 1), 1000, 'teste:pw2' ${from}`, values);
      await admin.query(`INSERT INTO public.fin_installments (tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by)
        SELECT $1, $2, x.doc, 1, '2026-12-01', 1000, 'dono', 'teste:pw2' ${from}`, values);
    });
  }

  async function contacts(scope: Scope, list: Contact[]) {
    await as(scope, async () => {
      // Primeiro o destino da junção, depois quem foi juntado: a ligação é preenchida no segundo passo.
      await admin.query(`INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, phone, display_name, party_id, party_link_status, party_linked_by, party_linked_at)
        SELECT x.id, $1, $2, x.channel, x."externalId", x.phone, 'Contato SINTETICO', x."partyId", CASE WHEN x."partyId" IS NULL THEN 'sem_vinculo' ELSE 'confirmado' END,
               CASE WHEN x."partyId" IS NULL THEN NULL ELSE 'dono' END, CASE WHEN x."partyId" IS NULL THEN NULL ELSE now() END
          FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, channel text, "externalId" text, phone text, "partyId" uuid)`, [scope.tenantId, scope.companyId, JSON.stringify(list)]);
      await admin.query(`UPDATE public.inbox_contacts AS c SET merged_into_id = x."mergedInto", merged_at = now() FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, "mergedInto" uuid)
        WHERE c.id = x.id AND x."mergedInto" IS NOT NULL`, [JSON.stringify(list)]);
      await admin.query(`INSERT INTO public.inbox_contact_identities (tenant_id, company_id, contact_id, channel, kind, value, source, replaced_at)
        SELECT $1, $2, x.id, x.channel, x.kind, x.value, 'derivada', CASE WHEN x.old THEN now() ELSE NULL END FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, channel text, kind text, value text, old boolean)`,
      [scope.tenantId, scope.companyId, JSON.stringify(list.flatMap((contact) => contact.identities.map((identity) => ({ id: contact.id, channel: contact.channel, ...identity }))))]);
    });
  }

  /** Registros em massa, gravados como o serviço grava: um evento e a situação de cada chave. */
  async function records(scope: Scope, events: Array<{ contactId?: string; partyId?: string; action: string; hashes: string[] }>) {
    const input = JSON.stringify(events.map((event) => ({ ...event, id: randomUUID() })));
    await as(scope, async () => {
      await admin.query(`INSERT INTO public.messaging_consent_events (id, tenant_id, company_id, contact_id, party_id, purpose, action, origin, notice_text, subject_hashes, idempotency_key, occurred_at, created_by)
        SELECT x.id, $1, $2, x."contactId", x."partyId", 'todas', x.action, 'presencial', 'Aceite SINTETICO', x.hashes, 'massa:' || x.id, now(), 'teste:pw2'
          FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, "contactId" uuid, "partyId" uuid, action text, hashes jsonb)`, [scope.tenantId, scope.companyId, input]);
      await admin.query(`INSERT INTO public.messaging_consents (tenant_id, company_id, subject_hash, purpose, status, last_event_id, last_event_seq, occurred_at, by_word)
        SELECT $1, $2, k.hash, 'todas', e.action, e.id, e.seq, e.occurred_at, false FROM jsonb_to_recordset($3::jsonb) AS x(id uuid)
          JOIN public.messaging_consent_events AS e ON e.id = x.id, jsonb_array_elements_text(e.subject_hashes) AS k(hash)`, [scope.tenantId, scope.companyId, input]);
    });
  }
  const contactOf = (person: Person, over: Partial<Contact> = {}): Contact => ({ id: randomUUID(), channel: 'meta_whatsapp', externalId: `55${person.phone}`, phone: `55${person.phone}`, partyId: person.id, mergedInto: null, identities: [{ kind: 'telefone', value: `55${person.phone}` }], ...over });

  beforeAll(async () => {
    await admin.connect();
    [big, mixed, neighbour] = (await createTenantWithCompanies(admin, 'pw2-regua', 3)).scopes as [Scope, Scope, Scope];
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '30000' })));
  });
  // Consentimento é só-inserção: o banco da integração é descartável.
  afterAll(async () => { await Promise.allSettled([admin.end(), database?.shutdown()]); });

  it(`1. ${CUSTOMERS} clientes em aberto: a conta certa, com consultas que não crescem com os clientes`, async () => {
    const people = Array.from({ length: CUSTOMERS }, (_, index) => ({ id: randomUUID(), phone: mobile(index) }));
    await customers(big, people);
    // De cada cinco: autorizou no contato; saiu no contato; tem contato e nada registrado; autorizou no cadastro; nunca falou com a empresa.
    const linked = people.map((person, index) => ({ person, index, contact: contactOf(person) })).filter(({ index }) => index % 5 !== 4);
    await contacts(big, linked.map((item) => item.contact));
    await records(big, linked.filter(({ index }) => index % 5 !== 2).map(({ person, index, contact }) => {
      const phone = messaging.subjectHash(big, 'telefone', `55${person.phone}`);
      return index % 5 === 3
        ? { partyId: person.id, action: 'concedido', hashes: [phone, messaging.subjectHash(big, 'cadastro_telefone', `${person.id}:55${person.phone}`), messaging.subjectHash(big, 'cadastro', person.id)] }
        : { contactId: contact.id, action: index % 5 === 0 ? 'concedido' : 'revogado', hashes: [phone, messaging.subjectHash(big, 'contato', contact.id)] };
    }));
    await admin.query('ANALYZE public.inbox_contacts, public.inbox_contact_identities, public.messaging_consents, public.messaging_consent_events, public.parties, public.fin_documents, public.fin_installments').catch(() => undefined);

    queries = 0;
    const started = performance.now();
    const { customers: total, withoutConsent } = await service.situation(big);
    const elapsed = Math.round(performance.now() - started);
    console.info(`PONTOS-W2 contagem: ${CUSTOMERS} clientes, ${queries} consultas, ${elapsed} ms, customers=${total}, withoutConsent=${withoutConsent}`);
    // Saíram 1.000; dos 4.000 que ficam, 2.000 não têm autorização.
    expect({ total, withoutConsent }).toEqual({ total: 4_000, withoutConsent: 2_000 });
    expect(queries).toBeLessThanOrEqual(MAX_QUERIES);
  });

  it('2. massa variada: a resposta agrupada é a da régua, cliente a cliente, e a empresa vizinha não interfere', async () => {
    const { chance, pick } = dice(20_261_223);
    // Poucos telefones para muita gente: telefone dividido é a regra aqui, não a exceção.
    const numbers = Array.from({ length: 160 }, (_, index) => mobile(900_000 + index));
    const people = Array.from({ length: 320 }, () => ({ id: randomUUID(), phone: pick(numbers) }));
    await customers(mixed, people);
    const twins = people.map((person) => ({ id: randomUUID(), phone: person.phone }));
    await customers(neighbour, twins);

    const list: Contact[] = [];
    const taken = new Set<string>();
    const claim = (key: string) => !taken.has(key) && Boolean(taken.add(key));
    for (let index = 0; index < 420; index += 1) {
      const channel = pick(['meta_whatsapp', 'meta_whatsapp', 'evolution', 'web_chat']);
      const phone = `55${pick(numbers)}`;
      const old = `${phone.slice(0, 4)}${phone.slice(5)}`; // sem o nono dígito
      const bsuid = `BR.${index}SINTETICO`;
      const externalId = pick(channel === 'meta_whatsapp' ? [phone, old, `+${phone}`, bsuid] : channel === 'evolution' ? [phone, old, `+${old}`, `${phone}@s.whatsapp.net`] : [phone, `visitante-${index}`]);
      if (!claim(`${channel}:${externalId}`)) continue;
      const identities = [
        ...(chance(0.6) ? [{ kind: 'telefone', value: pick([phone, old]) }] : []), ...(externalId === bsuid && chance(0.7) ? [{ kind: 'bsuid', value: bsuid }] : []),
      ].filter((identity) => claim(`${channel}:${identity.kind}:${identity.value}`)).map((identity) => ({ ...identity, old: chance(0.15) }));
      const same = people.filter((person) => `55${person.phone}` === phone);
      const partyId = chance(0.65) ? (chance(0.8) && same.length > 0 ? pick(same) : pick(people)).id : null;
      const mergedInto = list.length > 20 && chance(0.2) ? pick(list).id : null;
      list.push({ id: randomUUID(), channel, externalId, phone: chance(0.8) ? phone : null, partyId, mergedInto, identities });
    }
    await contacts(mixed, list);
    const actor = { actorId: 'dono' };
    for (let index = 0; index < 330; index += 1) {
      const target = chance(0.5) ? { contactId: pick(list).id } : { partyId: pick(people).id };
      const purpose = pick(['todas', 'todas', 'utilidade', 'marketing'] as const);
      await consents.record(mixed, target, chance(0.7) ? { action: 'concedido', purpose, origin: 'presencial', noticeText: 'Aceite SINTETICO' } : { action: 'revogado', purpose, origin: 'telefone' }, actor);
    }
    const leaving = people.filter(() => chance(0.06));
    await as(mixed, () => admin.query(`INSERT INTO public.fin_party_dunning_prefs (tenant_id, company_id, party_id, opted_out, opted_out_at, opted_out_via, created_by)
      SELECT $1, $2, x.id, true, now(), 'usuario', 'teste:pw2' FROM jsonb_to_recordset($3::jsonb) AS x(id uuid)`, [mixed.tenantId, mixed.companyId, JSON.stringify(leaving)]));

    const oneByOne = await run(mixed, async (tx) => {
      const answers: Array<[string, string | null]> = [];
      for (const person of people) answers.push([person.id, await single(tx, mixed, { partyId: person.id, phone: `55${person.phone}`, template })]);
      return answers;
    });
    const tally = Object.groupBy(oneByOne, ([, reason]) => reason ?? 'pode');
    // A massa exercita as três respostas; sem isto a igualdade não provaria nada.
    for (const reason of ['cliente_optou_por_nao_receber', 'whatsapp_sem_consentimento', 'whatsapp_sem_modelo_aprovado'] as const) expect(tally[reason]?.length ?? 0, reason).toBeGreaterThan(25);
    expect([...await run(mixed, (tx) => many(tx, mixed, people))]).toEqual(oneByOne);

    const out = new Set(leaving.map((person) => person.id));
    // A regra da contagem, a mesma de antes: quem não tem registro nem contato ligado conta como "sem autorização", sem abrir a pessoa.
    const known = new Set((await as(mixed, () => admin.query<{ id: string }>(`SELECT s.party_id AS id FROM public.messaging_consent_events AS s WHERE s.company_id = $1 AND s.party_id IS NOT NULL
      UNION SELECT c.party_id FROM public.inbox_contacts AS c WHERE c.company_id = $1 AND c.party_id IS NOT NULL`, [mixed.companyId]))).rows.map((row) => row.id));
    const counted = oneByOne.map(([id, reason]) => [id, known.has(id) ? reason : 'whatsapp_sem_consentimento'] as const).filter(([id, reason]) => !out.has(id) && reason !== 'cliente_optou_por_nao_receber');
    const expected = { customers: counted.length, withoutConsent: counted.filter(([, reason]) => reason === 'whatsapp_sem_consentimento').length };
    expect(await service.situation(mixed)).toMatchObject(expected);

    // A vizinha tem os mesmos telefones e nenhum registro: ninguém autorizou e ninguém saiu. Lida de dentro da outra empresa, não aparece nada dela.
    expect(await service.situation(neighbour)).toMatchObject({ customers: twins.length, withoutConsent: twins.length });
    for (const twin of twins.slice(0, 160)) await consents.record(neighbour, { partyId: twin.id }, { action: 'concedido', purpose: 'todas', origin: 'presencial', noticeText: 'Aceite SINTETICO' }, actor);
    expect(await service.situation(mixed)).toMatchObject(expected);
    const crossed = await run(neighbour, (tx) => many(tx, mixed, people));
    expect(new Set(crossed.values())).toEqual(new Set(['whatsapp_sem_consentimento']));
  });

  it('3. número com contatos demais: erro nas duas formas, nunca permissão', async () => {
    const person = { id: randomUUID(), phone: mobile(990_000) };
    const scope = neighbour;
    await customers(scope, [person]);
    const root = contactOf(person);
    await contacts(scope, [root, ...Array.from({ length: messaging.MAX_SUBJECT_CONTACTS }, (_, index) => contactOf(person, { externalId: `BR.excesso${index}`, identities: [], mergedInto: root.id, partyId: null }))]);
    await expect(run(scope, (tx) => single(tx, scope, { partyId: person.id, phone: `55${person.phone}`, template }))).rejects.toThrow('MESSAGING_SUBJECT_TOO_LARGE');
    await expect(run(scope, (tx) => many(tx, scope, [person]))).rejects.toThrow('MESSAGING_SUBJECT_TOO_LARGE');
    await expect(service.situation(scope)).rejects.toThrow('MESSAGING_SUBJECT_TOO_LARGE');
  });
});
