import { sql } from 'drizzle-orm';

import { PostgresAccountingEventRepository } from '../../accounting-events/index.js';
import { DrizzleFinanceLedgerRepository } from '../../finance/ledger/index.js';
import { PostgresFinancePartyReader } from '../../finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository } from '../../finance/setup/index.js';
import { PostgresOpenManualReceiptStore } from '../../purchases/payables/open-manual-receipts.js';
import { centsFromDb } from '../db-cents.js';
import { receivedAmountDueFrom } from './received.repository.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { InMemoryFinanceLedgerRepository } from '../../finance/ledger/index.js';
import type { InMemoryFinancePartyReader } from '../../finance/ledger/ledger.service.js';
import type { FinanceSetupRepository } from '../../finance/setup/index.js';
import type { PayableScope, ReceivedDdaCandidate, ReceivedPayableBackend, ReceivedPayableSource } from './payable-suggestion.service.js';

/**
 * F4-F3: dados da conta a pagar sugerida.
 *   public.fiscal_received_documents (F1) — a nota recebida, travada (FOR UPDATE) ao lançar; `payable_document_id` só é gravado
 *                                          uma vez (o gatilho da F1 recusa trocar; o UPDATE exige que esteja vazio).
 *   public.fiscal_document_files (G1)    — o objeto do XML completo guardado (`xml_recebido`), lido do armazenamento.
 *   public.parties (F2)                  — fornecedor pelo CNPJ/CPF do emitente; inexistente → cadastrado (papel supplier, RLS da empresa).
 *   public.fin_dda_boletos (F3)          — só LEITURA dos boletos novos do mesmo beneficiário (sugestão de vínculo).
 * O título é gravado pelo `FinanceLedgerService` da F3 (nunca SQL em fin_* aqui).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface ReceivedPayableStorage {
  getObject(key: string): Promise<{ body: Uint8Array }>;
}

type ReceivedDb = { id: string; model: ReceivedPayableSource['model']; access_key: string; issuer_cnpj: string; issuer_name: string | null; total_cents: string | number | null;
  issued_at: string | Date | null; provider_status: string; manifestation_status: string; payable_document_id: string | null; environment: string; time_zone: string | null;
  amount_due_source: string | null; amount_due_cents: string | number | null };

function documentKind(document: string): 'cpf' | 'cnpj' {
  return document.length === 11 ? 'cpf' : 'cnpj';
}

export function postgresReceivedPayableBackend(database: DatabaseService, storage?: ReceivedPayableStorage): ReceivedPayableBackend<DatabaseTransaction> {
  const openReceipts = new PostgresOpenManualReceiptStore();
  return {
    // FIX-O10B (M-03): a mesma regra da entrada por XML (e do gatilho do banco), só os recebimentos que já têm conta.
    openManualReceiptsWithPayable: async (tx, scope, receivedId) => (await openReceipts.openFor(tx, scope, receivedId, { payableOnly: true })).length,
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
    received: {
      async find(tx, scope, id, options = {}) {
        if (!UUID.test(id)) return null;
        const result = await tx.execute(sql`SELECT r.id::text AS id, r.model, r.access_key, r.issuer_cnpj, r.issuer_name, r.total_cents, r.issued_at, r.provider_status,
            r.manifestation_status, r.payable_document_id::text AS payable_document_id, r.environment, e.time_zone, r.amount_due_source, r.amount_due_cents
          FROM public.fiscal_received_documents AS r
          LEFT JOIN public.company_establishments AS e ON e.tenant_id = r.tenant_key AND e.company_id = r.company_key AND e.id = r.establishment_id
          WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid AND r.id = ${id}::uuid
          ${options.lock ? sql`FOR UPDATE OF r` : sql``}`);
        const row = result.rows[0] as ReceivedDb | undefined;
        if (!row) return null;
        return {
          id: row.id, model: row.model, accessKey: row.access_key, issuerCnpj: row.issuer_cnpj, issuerName: row.issuer_name,
          totalCents: row.total_cents === null ? null : centsFromDb(row.total_cents, 'recebidas.total_cents'),
          issuedAt: row.issued_at === null ? null : row.issued_at instanceof Date ? row.issued_at.toISOString() : new Date(row.issued_at).toISOString(),
          providerStatus: row.provider_status, manifestationStatus: row.manifestation_status, payableDocumentId: row.payable_document_id, environment: row.environment,
          ...(row.time_zone ? { timeZone: row.time_zone } : {}), amountDue: receivedAmountDueFrom(row.amount_due_source, row.amount_due_cents),
        };
      },
      async setPayable(tx, scope, id, financeDocumentId, actorId) {
        const result = await tx.execute(sql`UPDATE public.fiscal_received_documents
            SET payable_document_id = ${financeDocumentId}::uuid, updated_at = pg_catalog.now(), updated_by = ${actorId}
          WHERE tenant_id = ${scope.tenantId}::uuid AND company_id = ${scope.companyId}::uuid AND id = ${id}::uuid AND payable_document_id IS NULL
          RETURNING id`);
        return result.rows.length > 0;
      },
    },
    xml: {
      async read(scope, receivedId) {
        if (!storage || !UUID.test(receivedId)) return null;
        const result = await database.withTenantScope(scope, (tx) => tx.execute(sql`SELECT f.object_key FROM public.fiscal_document_files AS f
          WHERE f.tenant_id = ${scope.tenantId}::uuid AND f.company_id = ${scope.companyId}::uuid AND f.received_id = ${receivedId}::uuid AND f.kind = 'xml_recebido'
          ORDER BY f.created_at DESC LIMIT 1`));
        const key = (result.rows[0] as { object_key?: string } | undefined)?.object_key;
        if (!key) return null;
        return (await storage.getObject(key)).body;
      },
    },
    suppliers: {
      async findByDocument(tx, scope, document) {
        const result = await tx.execute(sql`SELECT p.id::text AS id, p.name FROM public.parties AS p
          WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.document_kind = ${documentKind(document)} AND p.document_value = ${document}
            AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
          ORDER BY p.created_at, p.id LIMIT 1`);
        const row = result.rows[0] as { id: string; name: string } | undefined;
        return row ?? null;
      },
      async create(tx, scope, input, actorId) {
        // Pessoa fornecedora com os dados do XML (o mesmo formato do cadastro da F2: documento só dígitos/letras, papel supplier).
        const kind = documentKind(input.document);
        const result = await tx.execute(sql`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, notes, owner_id, created_by, updated_by)
          VALUES (pg_catalog.gen_random_uuid(), ${scope.tenantId}, ${scope.companyId}, ${kind === 'cpf' ? 'pf' : 'pj'}, ARRAY['supplier']::text[], ${input.name.slice(0, 200)},
            ${kind}, ${input.document}, 'Cadastrado a partir de uma nota fiscal recebida.', ${actorId}, ${actorId}, ${actorId})
          RETURNING id::text AS id`);
        return { id: (result.rows[0] as { id: string }).id };
      },
    },
    dda: {
      async candidates(tx, scope, input) {
        const result = await tx.execute(sql`SELECT b.id::text AS id, b.amount_cents, b.due_date::text AS due_date, b.beneficiary_name
          FROM public.fin_dda_boletos AS b
          WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.beneficiary_document = ${input.beneficiaryDocument}
            AND b.status = 'novo' AND b.installment_id IS NULL
          ORDER BY b.due_date, b.id LIMIT 50`);
        return (result.rows as Array<{ id: string; amount_cents: string | number; due_date: string; beneficiary_name: string }>)
          .map((row) => ({ id: row.id, amountCents: centsFromDb(row.amount_cents, 'dda.amount_cents'), dueDate: row.due_date, beneficiaryName: row.beneficiary_name }));
      },
    },
    ledger: {
      ledger: new DrizzleFinanceLedgerRepository(), setup: new DrizzleFinanceSetupRepository(), parties: new PostgresFinancePartyReader(),
      savepoint: (tx, work) => tx.transaction(work), events: new PostgresAccountingEventRepository(),
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes e app de teste)
 * ---------------------------------------------------------------------------------------------- */

/** Boleto do DDA em memória; `installmentId` preenchido = já ligado a uma parcela (o SQL exige `installment_id IS NULL`). */
type MemoryDda = ReceivedDdaCandidate & { beneficiaryDocument: string; status: string; installmentId?: string | null };
/** Fornecedor em memória; excluído ou anonimizado não é usado (o SQL exige `deleted_at IS NULL AND anonymized_at IS NULL`). */
type MemorySupplier = { id: string; document: string; name: string; deletedAt?: string | null; anonymizedAt?: string | null };

export type InMemoryReceivedPayableBackend = ReceivedPayableBackend<unknown> & {
  memory: {
    addReceived(scope: PayableScope, row: ReceivedPayableSource): void;
    addXml(scope: PayableScope, receivedId: string, body: Uint8Array): void;
    addSupplier(scope: PayableScope, input: MemorySupplier): void;
    addDda(scope: PayableScope, input: MemoryDda): void;
    received(scope: PayableScope, id: string): ReceivedPayableSource | null;
    /** JUNCAO-O11 (triagem O10, T6): recebimentos manuais em aberto COM conta para a nota (padrão 0). */
    setOpenManualReceiptsWithPayable(scope: PayableScope, receivedId: string, count: number): void;
  };
};

export function inMemoryReceivedPayableBackend(options: {
  ledger: InMemoryFinanceLedgerRepository; setup: FinanceSetupRepository<unknown>; parties: InMemoryFinancePartyReader; now?: () => Date;
}): InMemoryReceivedPayableBackend {
  const received = new Map<string, ReceivedPayableSource>();
  const xmls = new Map<string, Uint8Array>();
  const suppliers = new Map<string, MemorySupplier>();
  const ddas = new Map<string, MemoryDda>();
  const openWithPayable = new Map<string, number>();
  const key = (scope: PayableScope, id: string) => `${scope.tenantId}\u0000${scope.companyId}\u0000${id.toLowerCase()}`;
  const inScope = (scope: PayableScope, entryKey: string) => entryKey.startsWith(`${scope.tenantId}\u0000${scope.companyId}\u0000`);
  const register = (scope: PayableScope, supplier: MemorySupplier) => {
    suppliers.set(key(scope, supplier.id), supplier);
    options.parties.add(scope, { id: supplier.id, kind: supplier.document.length === 11 ? 'pf' : 'pj', documentKind: supplier.document.length === 11 ? 'cpf' : 'cnpj' }, supplier.name);
  };
  let sequence = 0;
  return {
    transaction: async (_scope, work) => work(undefined),
    auditTransaction: () => undefined,
    received: {
      find: async (_tx, scope, id) => {
        const row = received.get(key(scope, id));
        return row ? { ...row } : null;
      },
      setPayable: async (_tx, scope, id, financeDocumentId) => {
        const row = received.get(key(scope, id));
        if (!row || row.payableDocumentId !== null) return false;
        received.set(key(scope, id), { ...row, payableDocumentId: financeDocumentId.toLowerCase() });
        return true;
      },
    },
    xml: { read: async (scope, receivedId) => xmls.get(key(scope, receivedId)) ?? null },
    suppliers: {
      findByDocument: async (_tx, scope, document) => {
        const found = [...suppliers.entries()].find(([entryKey, row]) => inScope(scope, entryKey) && row.document === document && !row.deletedAt && !row.anonymizedAt)?.[1];
        return found ? { id: found.id, name: found.name } : null;
      },
      create: async (_tx, scope, input) => {
        sequence += 1;
        const id = `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
        register(scope, { id, document: input.document, name: input.name });
        return { id };
      },
    },
    dda: {
      candidates: async (_tx, scope, input) => [...ddas.entries()]
        .filter(([entryKey, row]) => inScope(scope, entryKey) && row.beneficiaryDocument === input.beneficiaryDocument && row.status === 'novo' && !row.installmentId)
        .map(([, row]) => ({ id: row.id, amountCents: row.amountCents, dueDate: row.dueDate, beneficiaryName: row.beneficiaryName }))
        .sort((left, right) => left.dueDate.localeCompare(right.dueDate) || left.id.localeCompare(right.id)),
    },
    ledger: { ledger: options.ledger, setup: options.setup, parties: options.parties, savepoint: (tx, work) => work(tx), ...(options.now ? { now: options.now } : {}) },
    openManualReceiptsWithPayable: async (_tx, scope, receivedId) => openWithPayable.get(key(scope, receivedId)) ?? 0,
    memory: {
      addReceived: (scope, row) => { received.set(key(scope, row.id), { ...row, id: row.id.toLowerCase() }); },
      addXml: (scope, receivedId, body) => { xmls.set(key(scope, receivedId), body); },
      addSupplier: (scope, input) => register(scope, input),
      addDda: (scope, input) => { ddas.set(key(scope, input.id), input); },
      received: (scope, id) => received.get(key(scope, id)) ?? null,
      setOpenManualReceiptsWithPayable: (scope, receivedId, count) => { openWithPayable.set(key(scope, receivedId), count); },
    },
  };
}
