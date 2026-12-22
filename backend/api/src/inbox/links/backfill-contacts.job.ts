import { pathToFileURL } from 'node:url';

import { ConfigService } from '../../config/config.service.js';
import { DatabaseService } from '../../database/index.js';
import { PARTY_LINK_STATUSES } from './contact-match.js';
import { PostgresLinksStore } from './links.repository.js';
import { applyAutoLink } from './links.service.js';

import type { InboxScope } from '../inbox.types.js';
import type { PartyLinkStatus } from './contact-match.js';
import type { LinksStore } from './links.repository.js';

export type BackfillContactsResult = {
  total: number;
  /** Contatos cuja situação mudou (na simulação: mudaria). */
  changed: number;
  identitiesAdded: number;
  /** Quantos contatos ficam em cada situação. */
  counts: Record<PartyLinkStatus, number>;
};

/**
 * F7-A1 (REQ-F7-006): ligação inicial dos contatos antigos de uma empresa. Repetível: a segunda rodada não muda nada, e o que
 * uma pessoa confirmou ou recusou não é tocado. Uma transação por lote; a queda no meio perde só o lote, e rodar de novo continua.
 */
export async function backfillContacts<Tx>(store: LinksStore<Tx>, scope: InboxScope, options: { dryRun: boolean; batchSize?: number; now?: () => Date }): Promise<BackfillContactsResult> {
  const batchSize = Math.min(Math.max(Math.trunc(options.batchSize ?? 200), 1), 1000);
  const result: BackfillContactsResult = { total: 0, changed: 0, identitiesAdded: 0, counts: Object.fromEntries(PARTY_LINK_STATUSES.map((status) => [status, 0])) as Record<PartyLinkStatus, number> };
  let after: string | null = null;
  for (;;) {
    const batch: { last: string | null; statuses: PartyLinkStatus[]; changed: number; added: number } = await store.transaction(scope, async (tx) => {
      const page = await store.contactPage(tx, scope, after, batchSize);
      const done = { last: page.at(-1)?.id ?? null, statuses: [] as PartyLinkStatus[], changed: 0, added: 0 };
      if (!options.dryRun) {
        // A mesma fila do aviso do canal: o contato não é juntado nem criado enquanto o lote o lê.
        for (const channel of new Set(page.map((contact) => contact.channel))) {
          await store.lockIdentities(tx, scope, channel, page.filter((contact) => contact.channel === channel).flatMap((contact) => contact.identities.map((identity) => identity.value)));
        }
      }
      for (const { id } of page) {
        const contact = await store.contact(tx, scope, id, { lock: !options.dryRun });
        if (!contact) continue;
        const now = options.now?.() ?? new Date();
        for (const identity of contact.identities.filter((known) => known.id === undefined)) {
          if (await store.identityOwner(tx, scope, contact.channel, identity)) continue;
          if (!options.dryRun) await store.addIdentity(tx, scope, { contactId: contact.id, channel: contact.channel, identity, source: 'derivada', at: now });
          done.added += 1;
        }
        const { status, changed } = await applyAutoLink(store, tx, contact, { now, dryRun: options.dryRun });
        done.statuses.push(status);
        if (changed) done.changed += 1;
      }
      return done;
    });
    for (const status of batch.statuses) result.counts[status] += 1;
    result.total += batch.statuses.length;
    result.changed += batch.changed;
    result.identitiesAdded += batch.added;
    if (!batch.last) return result;
    after = batch.last;
  }
}

/**
 * Uso, uma empresa por vez (sem `--gravar` só simula):
 *   node dist/api/src/inbox/links/backfill-contacts.job.js --tenant=<id> --company=<id> [--gravar]
 */
async function main(args: readonly string[]): Promise<void> {
  const option = (name: string) => args.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3).trim();
  const [tenantId, companyId] = [option('tenant'), option('company')];
  if (!tenantId || !companyId) throw new Error('INBOX_BACKFILL_SCOPE_REQUIRED: informe --tenant=<id> e --company=<id>.');
  const database = new DatabaseService(ConfigService.fromEnv());
  try {
    const dryRun = !args.includes('--gravar');
    console.log(JSON.stringify({ dryRun, ...await backfillContacts(new PostgresLinksStore(database), { tenantId, companyId }, { dryRun }) }));
  } finally {
    await database.shutdown();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
