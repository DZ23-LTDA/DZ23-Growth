import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { businessToday } from '../shared/src/business-date.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { createLedgerTestCompanies, deleteLedgerDataOfTenant, deleteLedgerTestCompanies } from './helpers/ledger-test-company.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor, FinanceVia } from '../api/src/finance/ledger/ledger.service.js';

/*
 * F3-FIX14 no Postgres real (banco descartável dz23_f3_c5, como dz23_app com RLS; migração
 * 20261203001901_f3_fix14_titulo_recusa_pessoa_excluida.sql). Achado da F3-FIX13: o banco aceitava título do razão
 * (fin_documents, rateio e parcelas) com pessoa EXCLUÍDA quando o app gravava direto; na F2 o banco recusava com
 * PARTY_DELETED. Agora o gatilho trg_fin_documents_party_alive (e o da renegociação) recusa, com o mesmo código:
 *   1. criar título direto no banco, como dz23_app, com pessoa excluída → 23503 PARTY_DELETED (HINT
 *      DZ23_FINANCE_PARTY_DELETED); rateio e parcelas da mesma transação não ficam. Pelo repositório do razão (com
 *      um leitor de pessoa que "acha" a excluída, como numa corrida) a recusa vira FINANCE_REF_NOT_FOUND (422).
 *      Renegociação com pessoa excluída: também recusada. Pessoa da empresa B: continua a FK composta;
 *   2. trocar a pessoa de um título para uma excluída → PARTY_DELETED, inclusive em título de venda e de comissão;
 *   3. título ANTIGO (gravado antes, pessoa excluída depois pelo migrador): mudar outra coluna, repetir a mesma
 *      pessoa, cancelar, editar e baixar pelo serviço passa; trocar para pessoa viva passa;
 *   4. pessoa viva e título sem pessoa passam; o migrador passa;
 *   5. a migração não quebra com título antigo de pessoa excluída (down + up numa transação desfeita) e o down
 *      recusa fora de transação, sem mudar nada.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const NAME = '20261203001901_f3_fix14_titulo_recusa_pessoa_excluida.sql';
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const owner = `u-dono-fix14-${run}`;
const VIVA_A = randomUUID();
const OUTRA_VIVA_A = randomUUID();
const EXCLUIDA_A = randomUUID();
const ANTIGA_A = randomUUID(); // viva ao gravar o título; excluída depois (pelo migrador)
const CLIENTE_B = randomUUID();

type PgFailure = { code?: string; message?: string; hint?: string; constraint?: string; cause?: PgFailure };

describeWithDatabase('F3-FIX14: título do razão recusa pessoa excluída no banco (PARTY_DELETED)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
  const actor = (via: FinanceVia = 'api'): FinanceActor => ({ actorId: owner, access: 'system', via });
  const VENDAS = defaultCategoryId(scopeA, 'vendas_produtos');
  const CAIXA = defaultBankAccountId(scopeA);

  const asApp = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeA, work);
  const createTitle = (partyId: string | undefined, via: FinanceVia = 'api', origin: 'manual' | 'venda' | 'comissao' = 'manual') => asApp((tx) =>
    ledger.createDocument(tx, actor(via), scopeA, {
      direction: origin === 'comissao' ? 'pagar' : 'receber', ...(partyId === undefined ? {} : { partyId }), description: `Título FIX14 ${origin}`,
      competenceDate: '2026-12-01', origin, ...(origin === 'manual' ? {} : { originRef: `fix14-${origin}-${randomUUID()}` }), ownerId: owner,
      allocations: [{ categoryId: origin === 'comissao' ? defaultCategoryId(scopeA, 'comissoes') : VENDAS, amountCents: 1000 }],
      installments: [{ dueDate: '2026-12-20', amountCents: 1000 }], idempotencyKey: `fix14-${randomUUID()}`,
    }));
  const partyOf = async (id: string) => (await admin.query<{ party: string | null }>('SELECT party_id::text AS party FROM public.fin_documents WHERE id = $1', [id])).rows[0]?.party;
  const countFor = async (party: string) => (await admin.query<{ docs: number; allocs: number; insts: number }>(`SELECT
      (SELECT count(*)::int FROM public.fin_documents WHERE tenant_id = $1 AND party_id = $2) AS docs,
      (SELECT count(*)::int FROM public.fin_allocations a JOIN public.fin_documents d ON d.id = a.document_id WHERE d.tenant_id = $1 AND d.party_id = $2) AS allocs,
      (SELECT count(*)::int FROM public.fin_installments i JOIN public.fin_documents d ON d.id = i.document_id WHERE d.tenant_id = $1 AND d.party_id = $2) AS insts`,
  [tenantId, party])).rows[0];

  async function failure(work: Promise<unknown>): Promise<PgFailure> {
    try {
      await work;
    } catch (error) {
      let current = error as PgFailure | undefined;
      for (let depth = 0; current && depth < 5; depth += 1) {
        if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
        current = current.cause;
      }
      return { message: (error as Error).message, code: (error as { code?: string }).code };
    }
    throw new Error('esperava erro');
  }

  const PARTY_DELETED = { code: '23503', message: 'PARTY_DELETED', hint: 'DZ23_FINANCE_PARTY_DELETED' };

  /** Título, rateio e parcela gravados direto (SQL), como dz23_app, na MESMA transação. */
  const insertDirect = (partyId: string | null) => asApp(async (tx) => {
    const id = randomUUID();
    await tx.execute(sql`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, total_cents, installments_count, owner_id, created_by)
      VALUES (${id}::uuid, ${tenantId}, ${companyA}, 'receber', ${partyId}::uuid, 'Direto no banco FIX14', '2026-12-01', 1000, 1, ${owner}, ${owner})`);
    await tx.execute(sql`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by)
      VALUES (${tenantId}, ${companyA}, ${id}::uuid, 1, ${VENDAS}::uuid, 1000, ${owner})`);
    await tx.execute(sql`INSERT INTO public.fin_installments (tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by)
      VALUES (${tenantId}, ${companyA}, ${id}::uuid, 1, '2026-12-20', 1000, ${owner}, ${owner})`);
    return id;
  });
  const setParty = (id: string, partyId: string | null) => asApp((tx) => tx.execute(sql`UPDATE public.fin_documents SET party_id = ${partyId}::uuid, updated_by = ${owner} WHERE id = ${id}::uuid`));

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await createLedgerTestCompanies(admin, tenantId, [companyA, companyB], `fix14-${run}`);
    for (const [id, company, name, deleted] of [
      [VIVA_A, companyA, 'Viva A FIX14', false], [OUTRA_VIVA_A, companyA, 'Outra viva A FIX14', false], [EXCLUIDA_A, companyA, 'Excluída A FIX14', true],
      [ANTIGA_A, companyA, 'Antiga A FIX14', false], [CLIENTE_B, companyB, 'Cliente B FIX14', false],
    ] as const) {
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, deleted_at)
        VALUES ($1, $2, $3, 'pj', ARRAY['customer', 'supplier'], $4, $5, $5, $5, CASE WHEN $6 THEN now() END)`, [id, tenantId, company, name, owner, deleted]);
    }
  }, 60_000);

  afterAll(async () => {
    try {
      await deleteLedgerDataOfTenant(admin, tenantId);
      await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
      await deleteLedgerTestCompanies(admin, tenantId);
    } finally {
      try {
        await database?.shutdown();
      } finally {
        await admin.end();
      }
    }
  });

  it('1. criar título direto no banco (dz23_app) com pessoa excluída → 23503 PARTY_DELETED; rateio e parcela não ficam', async () => {
    expect(await failure(insertDirect(EXCLUIDA_A))).toMatchObject(PARTY_DELETED);
    expect(await countFor(EXCLUIDA_A)).toEqual({ docs: 0, allocs: 0, insts: 0 });
    // Pessoa da empresa B: quem recusa continua sendo a FK composta (o gatilho não a acha nesta empresa).
    expect(await failure(insertDirect(CLIENTE_B))).toMatchObject({ code: '23503', constraint: 'fin_documents_party_fkey' });
    // Renegociação (só-inserção, também guarda a pessoa): recusada igual.
    expect(await failure(asApp((tx) => tx.execute(sql`INSERT INTO public.fin_renegotiations (tenant_id, company_id, direction, party_id, reason, created_by)
      VALUES (${tenantId}, ${companyA}, 'receber', ${EXCLUIDA_A}::uuid, 'Renegociação FIX14', ${owner})`)))).toMatchObject(PARTY_DELETED);
    const renegotiations = await admin.query('SELECT count(*)::int AS n FROM public.fin_renegotiations WHERE tenant_id = $1 AND party_id = $2', [tenantId, EXCLUIDA_A]);
    expect(renegotiations.rows).toEqual([{ n: 0 }]);
  });

  it('1. pelo repositório do razão (o leitor de pessoa "acha" a excluída, como numa corrida): o banco recusa e a API vê FINANCE_REF_NOT_FOUND', async () => {
    const racing = new FinanceLedgerService({
      ...postgresFinanceLedgerDeps({ audit: async () => undefined }),
      parties: { find: async (_tx, _scope, partyId) => ({ id: partyId, kind: 'pj', documentKind: null }) },
    });
    await expect(asApp((tx) => racing.createDocument(tx, actor(), scopeA, {
      direction: 'receber', partyId: EXCLUIDA_A, description: 'Corrida FIX14', competenceDate: '2026-12-01', origin: 'manual', ownerId: owner,
      allocations: [{ categoryId: VENDAS, amountCents: 1000 }], installments: [{ dueDate: '2026-12-20', amountCents: 1000 }], idempotencyKey: `fix14-${randomUUID()}`,
    }))).rejects.toMatchObject({ code: 'FINANCE_REF_NOT_FOUND' });
    expect(await countFor(EXCLUIDA_A)).toEqual({ docs: 0, allocs: 0, insts: 0 });
    // O serviço normal recusa antes (pessoa excluída não é achada): o mesmo código.
    await expect(createTitle(EXCLUIDA_A)).rejects.toMatchObject({ code: 'FINANCE_REF_NOT_FOUND' });
  });

  it('2. trocar a pessoa de um título para uma excluída → PARTY_DELETED, também em título de venda e de comissão; a pessoa não muda', async () => {
    const manual = (await createTitle(VIVA_A)).document.id;
    const venda = (await createTitle(VIVA_A, 'venda', 'venda')).document.id;
    const comissao = (await createTitle(VIVA_A, 'comissao', 'comissao')).document.id;
    const origins = await admin.query<{ origin: string }>('SELECT origin FROM public.fin_documents WHERE id = ANY ($1::uuid[]) ORDER BY origin', [[manual, venda, comissao]]);
    expect(origins.rows.map((row) => row.origin)).toEqual(['comissao', 'manual', 'venda']);
    for (const id of [manual, venda, comissao]) {
      expect(await failure(setParty(id, EXCLUIDA_A)), id).toMatchObject(PARTY_DELETED);
      // Junto com outra coluna, a troca continua recusada.
      expect(await failure(asApp((tx) => tx.execute(sql`UPDATE public.fin_documents SET party_id = ${EXCLUIDA_A}::uuid, notes = 'troca' WHERE id = ${id}::uuid`))), id)
        .toMatchObject(PARTY_DELETED);
      expect(await partyOf(id)).toBe(VIVA_A);
    }
    // Trocar para pessoa viva da empresa passa (inclusive na venda e na comissão: a guarda do título não trava a pessoa).
    for (const id of [manual, venda, comissao]) {
      await setParty(id, OUTRA_VIVA_A);
      expect(await partyOf(id)).toBe(OUTRA_VIVA_A);
    }
  });

  it('3. título ANTIGO com pessoa já excluída: outra coluna, a mesma pessoa, cancelar, editar e baixar passam; trocar para viva passa e voltar não', async () => {
    const old = await createTitle(ANTIGA_A);
    const keep = await createTitle(ANTIGA_A);
    // A pessoa é excluída depois (o migrador passa pela guarda de pessoa em uso, como numa manutenção antiga).
    await admin.query('UPDATE public.parties SET deleted_at = now() WHERE id = $1', [ANTIGA_A]);
    const id = old.document.id;
    await asApp((tx) => tx.execute(sql`UPDATE public.fin_documents SET description = 'Antigo editado', notes = 'nota', updated_by = ${owner} WHERE id = ${id}::uuid`));
    // UPDATE que cita party_id sem mudar o valor (ORM que reescreve a linha): passa.
    await setParty(id, ANTIGA_A);
    // Pelo serviço: editar (descrição) e baixar a parcela (a linha do razão leva a pessoa do título).
    await asApp((tx) => ledger.updateDocument(tx, actor(), scopeA, keep.document.id, { description: 'Antigo pelo serviço' }));
    // FIX-O15D: baixa "hoje" no relógio da empresa (fuso padrão, Brasília), não no dia UTC (das 21h às 24h já é amanhã).
    const settled = await asApp((tx) => ledger.settle(tx, actor(), scopeA, {
      installmentId: keep.installments[0]!.id, paidOn: businessToday(), bankAccountId: CAIXA, method: 'pix', source: 'manual', idempotencyKey: `fix14-baixa-${randomUUID()}`,
    }));
    expect(settled).toBeTruthy();
    const entries = await admin.query('SELECT count(*)::int AS n FROM public.fin_ledger_entries WHERE tenant_id = $1 AND party_id = $2', [tenantId, ANTIGA_A]);
    expect(entries.rows[0].n).toBeGreaterThan(0);
    // Cancelar o título antigo (situação) passa.
    await asApp((tx) => tx.execute(sql`UPDATE public.fin_documents SET status = 'cancelado', updated_by = ${owner} WHERE id = ${id}::uuid`));
    const row = await admin.query('SELECT party_id::text AS party, description, notes, status FROM public.fin_documents WHERE id = $1', [id]);
    expect(row.rows).toEqual([{ party: ANTIGA_A, description: 'Antigo editado', notes: 'nota', status: 'cancelado' }]);
    // Trocar para pessoa viva passa; voltar para a excluída, não.
    await setParty(keep.document.id, VIVA_A);
    expect(await partyOf(keep.document.id)).toBe(VIVA_A);
    expect(await failure(setParty(keep.document.id, ANTIGA_A))).toMatchObject(PARTY_DELETED);
    expect(await partyOf(keep.document.id)).toBe(VIVA_A);
  });

  it('4. pessoa viva e título sem pessoa passam (direto e pelo serviço); tirar a pessoa passa; o migrador passa', async () => {
    const direct = await insertDirect(VIVA_A);
    expect(await partyOf(direct)).toBe(VIVA_A);
    const none = await insertDirect(null);
    expect(await partyOf(none)).toBeNull();
    const served = await createTitle(OUTRA_VIVA_A);
    expect(served.document.partyId).toBe(OUTRA_VIVA_A);
    await setParty(direct, null);
    expect(await partyOf(direct)).toBeNull();
    // O migrador (manutenção, cópia do legado) não é conferido, como na F2.
    await admin.query('UPDATE public.fin_documents SET party_id = $1 WHERE id = $2', [EXCLUIDA_A, none]);
    expect(await partyOf(none)).toBe(EXCLUIDA_A);
  });

  it('5. a migração não quebra com título antigo de pessoa excluída (down + up numa transação desfeita); o down não perde dado e recusa fora de transação', async () => {
    const up = readFileSync(new URL(NAME, scripts), 'utf8');
    const down = readFileSync(new URL(`down/${NAME}`, scripts), 'utf8');
    const old = await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM public.fin_documents d JOIN public.parties p ON p.tenant_id = d.tenant_id AND p.company_id = d.company_id AND p.id = d.party_id WHERE d.tenant_id = $1 AND p.deleted_at IS NOT NULL', [tenantId]);
    expect(old.rows[0]!.n).toBeGreaterThan(0);
    const snapshot = async () => (await admin.query('SELECT id::text, party_id::text, description, status, updated_at FROM public.fin_documents WHERE tenant_id = $1 ORDER BY id', [tenantId])).rows;
    const before = await snapshot();

    // Fora de transação (o arquivo inteiro num comando só = transação implícita): recusa e nada muda.
    await expect(admin.query(down)).rejects.toThrow(/DZ23_F3_FIX14_DOWN_NOT_IN_TRANSACTION/u);
    const triggers = async () => (await admin.query<{ name: string }>(`SELECT tgname AS name FROM pg_trigger WHERE tgname IN ('trg_fin_documents_party_alive', 'trg_fin_renegotiations_party_alive') ORDER BY 1`)).rows;
    expect(await triggers()).toEqual([{ name: 'trg_fin_documents_party_alive' }, { name: 'trg_fin_renegotiations_party_alive' }]);

    await admin.query('BEGIN');
    try {
      await admin.query(down);
      expect(await triggers()).toEqual([]);
      expect((await admin.query("SELECT to_regprocedure('dz23_private.fin_party_alive()') AS fn")).rows).toEqual([{ fn: null }]);
      expect(await snapshot()).toEqual(before); // o down não muda nenhuma linha.
      await admin.query(up); // com título antigo de pessoa excluída no banco: sobe sem erro.
      expect(await triggers()).toEqual([{ name: 'trg_fin_documents_party_alive' }, { name: 'trg_fin_renegotiations_party_alive' }]);
      expect(await snapshot()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await triggers()).toEqual([{ name: 'trg_fin_documents_party_alive' }, { name: 'trg_fin_renegotiations_party_alive' }]);
    expect(await snapshot()).toEqual(before);
  });
});
