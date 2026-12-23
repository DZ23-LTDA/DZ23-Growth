import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';

/*
 * F2-H3 no Postgres real (banco descartável dz23_f2_h3, como dz23_app):
 *   - protocolo sequencial por empresa (B começa do 1), sem repetição com pedidos simultâneos; prazo
 *     de 15 dias conferido pelo banco; guarda do pedido (fechado é final; app não muda protocolo/prazo);
 *   - exportação só da pessoa pedida (endereços, venda, título, consulta de crédito, linhas de importação);
 *   - anonimizar com título em aberto: 409 e nada muda;
 *   - anonimizar: contatos/endereços apagados, nome trocado, some da busca (pessoa e venda), documento e
 *     nome guardados por venda/título com retention_until, consultas de crédito apagadas, linhas brutas
 *     de importação esvaziadas (pelo id e pelo documento), contato da oportunidade apagado — e nada da
 *     outra pessoa nem da empresa B muda;
 *   - falha da auditoria desfaz a anonimização inteira;
 *   - a função de limpeza recusa pessoa não anonimizada e empresa que não é a da transação;
 *   - F2-FIX12: contrato recorrente ativo ou suspenso (não removido) recusa a anonimização com 409
 *     PARTY_HAS_ACTIVE_CONTRACTS (com os números) e nada muda; o motivo livre do histórico de etapas
 *     (crm_stage_history.reason, só-inserção) vira "Motivo removido (LGPD)" pela função da
 *     anonimização — e o app direto, o dono sem a chave e o dono com a chave fora da regra continuam
 *     recusados.
 *
 * F3-H1: o título da Maria (e o da Outra) estava em workspace_records (recurso `finance`, JSON antigo); a C3
 * copiou o financeiro para o razão com o MESMO id de parcela e a LGPD passou a ler só o razão. O exemplo foi
 * trocado (título em fin_documents + parcela com o id RECEIVABLE), mantendo cada asserção: exportação do título,
 * título aberto bloqueia (agora 409 PARTY_HAS_OPEN_FINANCE, código do plano da F3), título pago libera e entra
 * na guarda (fonte fin_document). O comportamento novo do financeiro está em privacy-finance.integration.test.ts.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-h3-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const MARIA = randomUUID();
const OUTRA = randomUUID();
const MARIA_B = randomUUID();
const ITEM_A = randomUUID();
const RECEIVABLE = randomUUID();
const OUTRA_RECEIVABLE = randomUUID();
// F3-H1: o título no razão (documento + parcela com o id antigo) e os cadastros mínimos do financeiro.
const RECEIVABLE_DOC = randomUUID();
const OUTRA_RECEIVABLE_DOC = randomUUID();
const FIN_CATEGORY = randomUUID();
const FIN_ACCOUNT = randomUUID();
const FIN_TABLES = ['fin_settlements', 'fin_installments', 'fin_allocations', 'fin_documents'] as const;
const PIPELINE = randomUUID();
const STAGE = randomUUID();
const OPPORTUNITY = randomUUID();
const BATCH = randomUUID();
// F2-FIX11: contratos da Maria (com cobrança → guarda; rascunho e removido sem cobrança → limpos) e perdas no funil.
const CONTRACT_BILLED = randomUUID();
const CONTRACT_DRAFT = randomUUID();
const CONTRACT_REMOVED = randomUUID();
const CONTRACT_OUTRA = randomUUID();
const LOST_FREE = randomUUID();
const LOST_STANDARD = randomUUID();
const LOST_OUTRA = randomUUID();
// F2-FIX12: contratos que bloqueiam (ativo e suspenso) e o que não bloqueia (ativo removido); histórico de etapas.
const CONTRACT_ACTIVE = randomUUID();
const CONTRACT_SUSPENDED = randomUUID();
const CONTRACT_ACTIVE_REMOVED = randomUUID();
const HISTORY_FREE = randomUUID();
const HISTORY_OLD_DEFAULT = randomUUID();
const HISTORY_STANDARD = randomUUID();
const HISTORY_NULL = randomUUID();
const HISTORY_OUTRA = randomUUID();
// F2-FIX13: motivo em branco no histórico (não é sobrescrito); reajuste do contrato com observação.
const HISTORY_EMPTY = randomUUID();
const ADJUSTMENT = randomUUID();
const FREE_REASON = 'A Maria Souza achou caro (529.982.247-25)';
/** Tudo o que identifica a Maria em texto livre (nome, partes do nome, documento com e sem máscara, e-mail, telefone e endereço — F2-FIX13). */
const MARIA_TRACES = /maria|souza|52998224725|529\.982\.247-25|maria@exemplo|titular@exemplo|3333-4444|99999-0000|flores/iu;
/** F2-FIX13: texto livre das vendas da Maria (cópia com nome, documento, e-mail, telefone e endereço). */
// F2-FIX17: com complemento, bairro e cidade/UF do endereço da pessoa (saem também).
const SALE_NOTES = 'Entregar para Maria Souza na Rua das Flores, 10 — ligar (11) 3333-4444 (Apto 42, Cambuí, Campinas/SP)';
const SALE_FISCAL = 'CPF 529.982.247-25 — titular@exemplo.test';
const MARIA_CPF = '52998224725';
const OUTRA_CPF = '11144477735';
const owner = 'user-h3-dono';

describeWithDatabase('F2-H3: LGPD do titular no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let service: PrivacySubjectsService<DatabaseTransaction>;
  let sales: DrizzleSalesRepository;
  let saleId = '';
  const quotes: Record<'quoteOpen' | 'quoteLocked', string> = { quoteOpen: '', quoteLocked: '' };
  let failAudit = false;
  const events: AuditEvent[] = [];

  const context = (scope = scopeA): PrivacyContext => ({
    scope,
    actorId: owner,
    authorizeParty: () => undefined,
    audit: async (event, transaction) => {
      if (failAudit) throw new Error('trilha fora do ar');
      events.push(event);
      if (transaction) {
        await transaction.execute(sql`
          INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary)
          VALUES (${scope.tenantId}, ${scope.companyId}, ${owner}, 'user', ${event.action}, ${event.resource}, ${event.recordId ?? null}, ${event.summary})
        `);
      }
    },
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    service = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-10T12:00:00.000Z'));
    sales = new DrizzleSalesRepository(database);
    await cleanup();
    const party = (id: string, company: string, name: string, cpf: string) => admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, document_kind, document_value, email, phone, birth_date, notes, tags)
       VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, $5, $5, 'cpf', $6, 'titular@exemplo.test', '1133334444', '1990-05-01', 'observação pessoal', ARRAY['vip'])`,
      [id, tenantId, company, name, owner, cpf],
    );
    await party(MARIA, companyA, 'Maria Titular Souza', MARIA_CPF);
    await party(OUTRA, companyA, 'Outra Pessoa Lima', OUTRA_CPF);
    await party(MARIA_B, companyB, 'Maria Titular Souza', MARIA_CPF);
    for (const id of [MARIA, OUTRA, MARIA_B]) {
      const company = id === MARIA_B ? companyB : companyA;
      await admin.query(`INSERT INTO public.party_addresses (tenant_id, company_id, party_id, kind, street, number, complement, district, city, state, created_by, updated_by)
        VALUES ($1, $2, $3, 'principal', $4, '10', 'Apto 42', 'Cambuí', 'Campinas', 'SP', $5, $5)`, [tenantId, company, id, id === OUTRA ? 'Avenida Secreta' : 'Rua das Flores', owner]);
      await admin.query(`INSERT INTO public.party_contacts (tenant_id, company_id, party_id, name, phone, created_by, updated_by)
        VALUES ($1, $2, $3, 'Pedro Parente', '11999990000', $4, $4)`, [tenantId, company, id, owner]);
    }
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço', $4, 'dono')`,
      [ITEM_A, tenantId, companyA, `SKU-H3-${randomUUID()}`]);
    const draft: SalesDocumentDraft = {
      kind: 'venda', number: 1, partyId: MARIA, issueDate: '2025-05-10', ownerId: owner,
      items: [{ itemId: ITEM_A, description: 'Serviço', quantity: '1', unitPriceCents: 100000 }],
      discount: { type: 'valor', value: 0 }, freightCents: 0,
      installments: [{ number: 1, dueDate: '2025-06-10', amountCents: 100000, method: 'pix' }],
      notes: SALE_NOTES, internalNotes: 'Maria pediu nota com o CPF', fiscalNotes: SALE_FISCAL,
    } as SalesDocumentDraft;
    saleId = (await database.withTenantScope(scopeA, (tx) => sales.create(tx, scopeA, draft, owner))).id;
    // F2-FIX13: dois orçamentos da Maria (um aberto e um expirado, travado) com observações e a marca do PDV.
    const quoteMarker = JSON.stringify({ pdvQuote: { vendor: 'Carla', clientName: 'Maria Souza', note: 'Maria pediu desconto' } });
    for (const [number, key] of [[1, 'quoteOpen'], [2, 'quoteLocked']] as const) {
      const quote = {
        kind: 'orcamento', number, partyId: MARIA, issueDate: '2025-05-01', validUntil: '2025-05-20', ownerId: owner,
        items: [{ itemId: ITEM_A, description: 'Serviço', quantity: '1', unitPriceCents: 50000 }],
        discount: { type: 'valor', value: 0 }, freightCents: 0,
        notes: SALE_NOTES, internalNotes: quoteMarker, fiscalNotes: SALE_FISCAL,
      } as unknown as SalesDocumentDraft;
      quotes[key] = (await database.withTenantScope(scopeA, (tx) => sales.create(tx, scopeA, quote, owner))).id;
    }
    await admin.query(`UPDATE public.sales_documents SET status = 'expirado' WHERE id = $1`, [quotes.quoteLocked]);
    // F3-H1: títulos a receber da Maria e da Outra no razão (parcela com o mesmo id do título antigo, C3), em aberto.
    await admin.query('BEGIN');
    try {
      await admin.query(`INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, created_by) VALUES ($1, $2, $3, 'Vendas', 'receita', 'receita_bruta', $4)`,
        [FIN_CATEGORY, tenantId, companyA, owner]);
      await admin.query(`INSERT INTO public.fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_date, created_by) VALUES ($1, $2, $3, 'Banco H3', 'corrente', '2025-01-01', $4)`,
        [FIN_ACCOUNT, tenantId, companyA, owner]);
      for (const [doc, installment, party] of [[RECEIVABLE_DOC, RECEIVABLE, MARIA], [OUTRA_RECEIVABLE_DOC, OUTRA_RECEIVABLE, OUTRA]] as const) {
        await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, origin, total_cents, installments_count, owner_id, created_by)
          VALUES ($1, $2, $3, 'receber', $4, 'Venda nº 1 · parcela 1/1', '2025-05-10', 'manual', 100000, 1, $5, $5)`, [doc, tenantId, companyA, party, owner]);
        await admin.query(`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by) VALUES ($1, $2, $3, 1, $4, 100000, $5)`,
          [tenantId, companyA, doc, FIN_CATEGORY, owner]);
        await admin.query(`INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by)
          VALUES ($1, $2, $3, $4, 1, '2025-06-10', 100000, $5, $5)`, [installment, tenantId, companyA, doc, owner]);
      }
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    for (const [party, company] of [[MARIA, companyA], [OUTRA, companyA], [MARIA_B, companyB]] as const) {
      await admin.query(`INSERT INTO public.credit_checks (id, tenant_id, company_id, party_id, provider, protocol, checked_at, score, risk_band, negative_count, negative_total, protest_count, protest_total, recommendation, requested_by, idempotency_key, created_by, updated_by)
        VALUES ($1, $2, $3, $4, 'simulador', 'proto-h3', now(), 830, 'baixo', 0, 0, 0, 0, 'aprovar', $5, $6, $5, $5)`, [randomUUID(), tenantId, company, party, owner, `chave-h3-${randomUUID()}`]);
    }
    await admin.query(`INSERT INTO public.data_import_batches (id, tenant_id, company_id, target, source, status, file_name, file_sha256, total, created_by)
      VALUES ($1, $2, $3, 'clientes', 'planilha', 'concluida', 'clientes.csv', $4, 4, $5)`, [BATCH, tenantId, companyA, 'a'.repeat(64), owner]);
    const row = (n: number, status: string, raw: string[], normalized: unknown, recordId: string | null) => admin.query(
      `INSERT INTO public.data_import_rows (tenant_id, company_id, batch_id, row_number, status, raw, normalized, record_id, errors, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9::jsonb, $10)`,
      [tenantId, companyA, BATCH, n, status, JSON.stringify(raw), normalized === null ? null : JSON.stringify(normalized), recordId, JSON.stringify(status === 'invalida' ? [{ column: 'email', message: 'e-mail inválido ("maria@")' }] : []), owner],
    );
    await row(2, 'criada', ['Maria Titular Souza', '529.982.247-25', 'maria@exemplo.test'], { name: 'Maria Titular Souza', document: { kind: 'cpf', value: MARIA_CPF } }, MARIA);
    await row(3, 'invalida', ['Maria T. Souza', '529.982.247-25', 'maria@'], null, null);
    await row(4, 'criada', ['Outra Pessoa Lima', '111.444.777-35', ''], { name: 'Outra Pessoa Lima', document: { kind: 'cpf', value: OUTRA_CPF } }, OUTRA);
    await row(5, 'invalida', ['Sem documento', '', 'x@'], null, null);
    await admin.query(`INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name, is_default) VALUES ($1, $2, $3, 'Funil H3', true)`, [PIPELINE, tenantId, companyA]);
    await admin.query(`INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, kind) VALUES ($1, $2, $3, $4, 'Contato', 'aberta')`, [STAGE, tenantId, companyA, PIPELINE]);
    await admin.query(`INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, party_id, contact_name, title, owner_id, notes)
      VALUES ($1, $2, $3, $4, $5, $6, 'Maria Titular Souza', 'Proposta para Maria Titular Souza', $7, 'ligar à noite')`, [OPPORTUNITY, tenantId, companyA, PIPELINE, STAGE, MARIA, owner]);
    // F2-FIX11: perdas com motivo livre (cita a pessoa) e com motivo padrão da tela; a da Outra fica.
    for (const [id, party, reason] of [[LOST_FREE, MARIA, FREE_REASON], [LOST_STANDARD, MARIA, 'Preço'], [LOST_OUTRA, OUTRA, 'Outra Pessoa sumiu']] as const) {
      await admin.query(`INSERT INTO public.crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, party_id, title, owner_id, status, lost_reason, lost_at)
        VALUES ($1, $2, $3, $4, $5, $6, 'Perdida', $7, 'perdida', $8, now())`, [id, tenantId, companyA, PIPELINE, STAGE, party, owner, reason]);
    }
    // F2-FIX12: o histórico de etapas guarda cópia do motivo (só-inserção).
    for (const [id, opportunity, toStatus, reason] of [
      [HISTORY_FREE, LOST_FREE, 'perdida', FREE_REASON],
      [HISTORY_OLD_DEFAULT, LOST_FREE, 'perdida', 'Motivo não informado no funil antigo'],
      [HISTORY_STANDARD, LOST_STANDARD, 'perdida', 'Preço'],
      [HISTORY_NULL, OPPORTUNITY, 'aberta', null],
      [HISTORY_OUTRA, LOST_OUTRA, 'perdida', 'Outra Pessoa sumiu'],
      [HISTORY_EMPTY, LOST_FREE, 'perdida', ''],
    ] as const) {
      await admin.query(`INSERT INTO public.crm_stage_history (id, tenant_id, company_id, opportunity_id, to_stage_id, from_status, to_status, reason, created_by)
        VALUES ($1, $2, $3, $4, $5, 'aberta', $6, $7, $8)`, [id, tenantId, companyA, opportunity, STAGE, toStatus, reason, owner]);
    }
    // F2-FIX11: contratos. Termos no formato da cópia da E3 (nome, seções com documento, título com o nome).
    const terms = JSON.stringify({
      origem: 'workspace:contracts', titulo: 'Contrato Maria Souza', valor: 300, clienteNome: 'Maria Titular Souza', envelopeId: 'env-1',
      secoes: [{ title: 'Partes', content: 'Maria Titular Souza, CPF 529.982.247-25, maria@exemplo.test' },
        { title: 'Contato', content: 'titular@exemplo.test, (11) 3333-4444, recado com Pedro no 11 99999-0000; Rua das Flores, 10' }],
      versoes: [{ v: 1, by: 'Maria' }], eventos: [{ message: 'Maria assinou' }],
    });
    const contract = (id: string, party: string, number: number, status: string, deleted: boolean) => admin.query(
      `INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, billing_day, start_date, terms, notes, owner_id, created_by, updated_by, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $6 = 'rascunho' THEN NULL ELSE 5 END, '2025-01-01', $7::jsonb, $8, $9, $9, $9, CASE WHEN $10 THEN now() END)`,
      [id, tenantId, companyA, number, party, status, terms, 'Contrato antigo: Contrato Maria Souza\n\nMaria prefere boleto', owner, deleted],
    );
    await contract(CONTRACT_BILLED, MARIA, 1, 'encerrado', false);
    await contract(CONTRACT_DRAFT, MARIA, 2, 'rascunho', false);
    await contract(CONTRACT_REMOVED, MARIA, 3, 'rascunho', true);
    await contract(CONTRACT_OUTRA, OUTRA, 4, 'rascunho', false);
    await contract(CONTRACT_ACTIVE, MARIA, 5, 'ativo', false);
    await contract(CONTRACT_SUSPENDED, MARIA, 6, 'suspenso', false);
    await contract(CONTRACT_ACTIVE_REMOVED, MARIA, 7, 'ativo', true);
    for (const [competence, due] of [['2025-02', '2025-02-05'], ['2025-03', '2025-03-05']]) {
      await admin.query(`INSERT INTO public.sales_contract_billings (tenant_id, company_id, contract_id, competence, due_date, amount, status) VALUES ($1, $2, $3, $4, $5, 300, 'gerada')`,
        [tenantId, companyA, CONTRACT_BILLED, competence, due]);
    }
    await admin.query(`INSERT INTO public.sales_contract_adjustments (id, tenant_id, company_id, contract_id, competence, mode, before_amount, status, note)
      VALUES ($1, $2, $3, $4, '2025-12', 'percentual_fixo', 300, 'recusado', 'Maria pediu para segurar o reajuste')`, [ADJUSTMENT, tenantId, companyA, CONTRACT_BILLED]);
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.privacy_retention_records WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.privacy_subject_requests WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.credit_checks WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.data_import_rows WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.data_import_batches WHERE tenant_id = $1', [tenantId]);
    // Histórico só-inserção: só a limpeza do teste, como dono, desliga o gatilho na própria transação.
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.crm_stage_history DISABLE TRIGGER trg_crm_stage_history_append_only');
      await admin.query('DELETE FROM public.crm_stage_history WHERE tenant_id = $1', [tenantId]);
      await admin.query('ALTER TABLE public.crm_stage_history ENABLE TRIGGER trg_crm_stage_history_append_only');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM public.crm_opportunities WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.sales_contract_billings WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.sales_contract_adjustments WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.sales_contracts WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.crm_stages WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.crm_pipelines WHERE tenant_id = $1', [tenantId]);
    // F3-H1: o razão é só-inserção (baixas): só a limpeza do teste, como dono, desliga os gatilhos na própria transação.
    await admin.query('BEGIN');
    try {
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of FIN_TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of FIN_TABLES) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of FIN_TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM public.fin_bank_accounts WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.fin_categories WHERE tenant_id = $1', [tenantId]);
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    for (const table of ['catalog_items', 'party_contacts', 'party_addresses', 'parties']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
  }

  /** F3-H1: paga o título da Maria (baixa no razão; o banco recalcula a parcela). De novo: nada. */
  const payReceivable = () => admin.query(`
    INSERT INTO public.fin_settlements (tenant_id, company_id, installment_id, kind, paid_on, bank_account_id, principal_cents, total_cents, method, source, created_by)
    SELECT $1, $2, $3, 'baixa', '2025-06-12', $4, 100000, 100000, 'pix', 'manual', $5
     WHERE NOT EXISTS (SELECT 1 FROM public.fin_installments WHERE id = $3 AND status = 'paga')`, [tenantId, companyA, RECEIVABLE, FIN_ACCOUNT, owner]);

  const asApp = <T>(scope: typeof scopeA, statement: ReturnType<typeof sql>) => database.withTenantScope(scope, async (tx) => (await tx.execute(statement)).rows as T[]);

  async function pgCode(work: Promise<unknown>): Promise<string | undefined> {
    try {
      await work;
      return undefined;
    } catch (error) {
      let current: unknown = error;
      for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
        const { code, message } = current as { code?: unknown; message?: unknown };
        if (typeof message === 'string' && /PRIVACY_[A-Z_]+/u.test(message)) return message.match(/PRIVACY_[A-Z_]+/u)![0];
        if (typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code)) return code;
        current = (current as { cause?: unknown }).cause;
      }
      return (error as Error).message;
    }
  }

  const open = (scope = scopeA, overrides: Record<string, unknown> = {}) => service.open(context(scope), {
    requesterName: 'Maria Titular Souza', channel: 'email', type: 'anonimizacao', ...overrides,
  });

  it('protocolo sequencial por empresa (B começa do 1), sem repetir com pedidos simultâneos; prazo de 15 dias pelo banco', async () => {
    const first = (await open(scopeA, { type: 'acesso', partyId: MARIA })).request;
    const parallel = await Promise.all(Array.from({ length: 5 }, () => open(scopeA, { type: 'acesso' })));
    const inB = (await open(scopeB, { type: 'acesso', partyId: MARIA_B })).request;
    expect(first.protocol).toBe('LGPD-2026-000001');
    const numbers = parallel.map((item) => item.request.protocol).sort();
    expect(numbers).toEqual(['LGPD-2026-000002', 'LGPD-2026-000003', 'LGPD-2026-000004', 'LGPD-2026-000005', 'LGPD-2026-000006']);
    expect(inB.protocol).toBe('LGPD-2026-000001');
    expect(first.dueAt).toBe('2026-12-25T12:00:00.000Z');
    // Prazo diferente de abertura + 15 dias: o banco recusa (mesmo para o dono).
    const forged = admin.query(`INSERT INTO public.privacy_subject_requests (tenant_id, company_id, protocol, requester_name, channel, type, opened_at, due_at, created_by, updated_by)
      VALUES ($1, $2, 'LGPD-2026-999999', 'x', 'email', 'acesso', now(), now() + interval '30 days', 'x', 'x')`, [tenantId, companyA]);
    expect(await pgCode(forged)).toBe('23514');
    // B não vê os pedidos da A.
    const seenByB = await asApp<{ n: number }>(scopeB, sql`SELECT count(*)::int AS n FROM public.privacy_subject_requests WHERE company_id = ${companyA}`);
    expect(seenByB[0]!.n).toBe(0);
  });

  it('guarda do pedido: app não muda protocolo nem prazo; fechado é final; transição para trás recusada', async () => {
    const { request } = await open(scopeA, { type: 'correcao', partyId: MARIA });
    expect(await pgCode(asApp(scopeA, sql`UPDATE public.privacy_subject_requests SET due_at = now() WHERE id = ${request.id}::uuid`))).toBe('42501');
    expect(await pgCode(asApp(scopeA, sql`UPDATE public.privacy_subject_requests SET status = 'em_andamento' WHERE id = ${request.id}::uuid`))).toBeUndefined();
    expect(await pgCode(asApp(scopeA, sql`UPDATE public.privacy_subject_requests SET status = 'aberto' WHERE id = ${request.id}::uuid`))).toBe('PRIVACY_REQUEST_TRANSITION_INVALID');
    await service.close(context(), request.id, 'concluido', 'Cadastro corrigido.');
    expect(await pgCode(asApp(scopeA, sql`UPDATE public.privacy_subject_requests SET response = 'outra' WHERE id = ${request.id}::uuid`))).toBe('PRIVACY_REQUEST_CLOSED');
    expect(await pgCode(asApp(scopeA, sql`DELETE FROM public.privacy_subject_requests WHERE id = ${request.id}::uuid`))).toBe('42501');
    await expect(service.close(context(), request.id, 'recusado', 'x')).rejects.toMatchObject({ code: 'PRIVACY_REQUEST_CLOSED', statusCode: 409 });
  });

  it('exportação: só a pessoa pedida, com endereços, venda, título, consulta de crédito (resumo) e linhas de importação', async () => {
    const exported = await service.exportPersonalData(context(), MARIA);
    expect(exported.subject).toMatchObject({ id: MARIA, name: 'Maria Titular Souza', document: { kind: 'cpf', value: MARIA_CPF }, email: 'titular@exemplo.test', birthDate: '1990-05-01' });
    expect(exported.addresses).toEqual([expect.objectContaining({ street: 'Rua das Flores', city: 'Campinas' })]);
    expect(exported.contacts).toEqual([expect.objectContaining({ name: 'Pedro Parente' })]);
    // F2-FIX13: a venda e os dois orçamentos (o total soma só a venda confirmada).
    expect(exported.sales).toMatchObject({ count: 3, totalCents: 100000 });
    expect(exported.receivables).toMatchObject({ count: 1, openCount: 1, items: [expect.objectContaining({ id: RECEIVABLE, amountCents: 100000, dueDate: '2025-06-10' })] });
    expect(exported.creditChecks.count).toBe(1);
    // F2-FIX11: a Maria também tem duas oportunidades perdidas (a da Outra não aparece).
    expect(exported.opportunities).toHaveLength(3);
    expect(exported.opportunities).toEqual(expect.arrayContaining([expect.objectContaining({ id: OPPORTUNITY, contactName: 'Maria Titular Souza' })]));
    expect(exported.opportunities.map((item) => item.id)).not.toContain(LOST_OUTRA);
    expect(exported.importRows.count).toBe(1);
    const text = JSON.stringify(exported);
    expect(text).not.toMatch(/Outra Pessoa|Avenida Secreta|11144477735/u);
    expect(text).not.toContain('proto-h3');
  });

  it('com título em aberto: 409 PARTY_HAS_OPEN_FINANCE (F3-H1; antes PARTY_HAS_OPEN_RECEIVABLES) e nada muda', async () => {
    const { request } = await open(scopeA, { partyId: MARIA });
    await expect(service.anonymize(context(), MARIA, { requestId: request.id, confirm: true }))
      .rejects.toMatchObject({ code: 'PARTY_HAS_OPEN_FINANCE', statusCode: 409, details: { openReceivables: 1 } });
    const [party] = (await admin.query('SELECT name, anonymized_at FROM public.parties WHERE id = $1', [MARIA])).rows;
    expect(party).toEqual({ name: 'Maria Titular Souza', anonymized_at: null });
    expect((await admin.query('SELECT status FROM public.privacy_subject_requests WHERE id = $1', [request.id])).rows[0]).toEqual({ status: 'aberto' });
  });

  it('F2-FIX12: com contrato recorrente ativo ou suspenso: 409 PARTY_HAS_ACTIVE_CONTRACTS com os números (o removido não conta) e nada muda', async () => {
    await payReceivable();
    const { request } = await open(scopeA, { partyId: MARIA });
    const failure = await service.anonymize(context(), MARIA, { requestId: request.id, confirm: true }).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'PARTY_HAS_ACTIVE_CONTRACTS', statusCode: 409, details: { contracts: [5, 6] },
      message: 'Há contratos recorrentes ativos deste cliente. Encerre os contratos antes de anonimizar.',
    });
    expect((await admin.query('SELECT name, anonymized_at FROM public.parties WHERE id = $1', [MARIA])).rows[0]).toEqual({ name: 'Maria Titular Souza', anonymized_at: null });
    expect((await admin.query('SELECT status FROM public.privacy_subject_requests WHERE id = $1', [request.id])).rows[0]).toEqual({ status: 'aberto' });
    expect((await admin.query('SELECT reason FROM public.crm_stage_history WHERE id = $1', [HISTORY_FREE])).rows[0]).toEqual({ reason: FREE_REASON });
    // Encerrar os contratos libera a anonimização (os testes seguintes).
    await admin.query(`UPDATE public.sales_contracts SET status = 'encerrado', ended_on = '2026-11-30' WHERE id = ANY ($1::uuid[])`, [[CONTRACT_ACTIVE, CONTRACT_SUSPENDED]]);
  });

  it('falha da auditoria desfaz a anonimização inteira', async () => {
    await payReceivable();
    const { request } = await open(scopeA, { partyId: MARIA });
    failAudit = true;
    try {
      await expect(service.anonymize(context(), MARIA, { requestId: request.id, confirm: true })).rejects.toThrow('trilha fora do ar');
    } finally {
      failAudit = false;
    }
    expect((await admin.query('SELECT name, document_value FROM public.parties WHERE id = $1', [MARIA])).rows[0]).toEqual({ name: 'Maria Titular Souza', document_value: MARIA_CPF });
    expect((await admin.query('SELECT count(*)::int AS n FROM public.credit_checks WHERE party_id = $1', [MARIA])).rows[0]).toEqual({ n: 1 });
    expect((await admin.query('SELECT count(*)::int AS n FROM public.party_addresses WHERE party_id = $1', [MARIA])).rows[0]).toEqual({ n: 1 });
    expect((await admin.query('SELECT count(*)::int AS n FROM public.privacy_retention_records WHERE party_id = $1', [MARIA])).rows[0]).toEqual({ n: 0 });
  });

  it('anonimiza: apaga contatos e endereços, troca o nome, some da busca, guarda documento e nome por venda/título com retention_until, limpa crédito, importação e funil — e só da pessoa pedida', async () => {
    const { request } = await open(scopeA, { partyId: MARIA });
    // FIX-REV-D: a versão do contrato anda com a anonimização; tela aberta antes não devolve a observação apagada.
    const contractVersions = async () => Object.fromEntries((await admin.query<{ id: string; version: string }>(
      'SELECT id::text AS id, updated_at::text AS version FROM public.sales_contracts WHERE tenant_id = $1', [tenantId])).rows.map((row) => [row.id, row.version]));
    const versionsBefore = await contractVersions();
    const result = await service.anonymize(context(), MARIA, { requestId: request.id, confirm: true });
    expect(result.party).toMatchObject({ id: MARIA, name: `Titular anonimizado ${request.protocol}`, retentionUntil: '2030-12-31' });
    expect(result.cleared).toMatchObject({ addresses: 1, contacts: 1, creditChecks: 1, importRows: 2, opportunities: 3 });
    expect(result.request).toMatchObject({ status: 'concluido', legalBasis: expect.stringMatching(/art\. 16, I/u) });

    const [party] = (await admin.query(`SELECT name, document_kind, document_value, email, phone, birth_date, notes, tags, anonymized_at IS NOT NULL AS anonymized,
      retention_until::text AS retention_until, active FROM public.parties WHERE id = $1`, [MARIA])).rows;
    expect(party).toEqual({ name: `Titular anonimizado ${request.protocol}`, document_kind: null, document_value: null, email: null, phone: null, birth_date: null, notes: null, tags: [], anonymized: true, retention_until: '2030-12-31', active: false });
    expect((await admin.query('SELECT (SELECT count(*) FROM public.party_addresses WHERE party_id = $1)::int AS a, (SELECT count(*) FROM public.party_contacts WHERE party_id = $1)::int AS c', [MARIA])).rows[0]).toEqual({ a: 0, c: 0 });

    // Busca (pessoa e venda) pelo nome antigo: nada, como dz23_app.
    const found = await asApp<{ parties: number; sales: number }>(scopeA, sql`
      SELECT (SELECT count(*) FROM public.parties WHERE id = ${MARIA}::uuid AND search_text LIKE '%' || dz23_private.search_normalize('Maria Titular') || '%')::int AS parties,
             (SELECT count(*) FROM public.sales_documents WHERE id = ${saleId}::uuid AND search_text LIKE '%' || dz23_private.search_normalize('Maria Titular') || '%')::int AS sales`);
    expect(found[0]).toEqual({ parties: 0, sales: 0 });

    // Guarda legal: a venda e o título continuam, com nome e documento só no registro de guarda.
    const retained = await asApp<{ source: string; source_id: string; retained_name: string; retained_document_value: string; retention_until: string }>(scopeA, sql`
      SELECT source, source_id, retained_name, retained_document_value, retention_until::text AS retention_until
        FROM public.privacy_retention_records WHERE party_id = ${MARIA}::uuid ORDER BY source, source_id`);
    expect(retained).toEqual([
      // F3-H1: o título (no razão) entra na guarda pela fonte fin_document (paga em 12/06/2025 → 31/12/2030).
      { source: 'fin_document', source_id: RECEIVABLE_DOC, retained_name: 'Maria Titular Souza', retained_document_value: MARIA_CPF, retention_until: '2030-12-31' },
      // F2-FIX11: contrato com cobrança gerada entra na guarda (última cobrança em 2025 → 31/12/2030).
      { source: 'sales_contract', source_id: CONTRACT_BILLED, retained_name: 'Maria Titular Souza', retained_document_value: MARIA_CPF, retention_until: '2030-12-31' },
      { source: 'sales_document', source_id: saleId, retained_name: 'Maria Titular Souza', retained_document_value: MARIA_CPF, retention_until: '2030-12-31' },
    ]);
    expect(result.retained.join(' ')).toMatch(/1 contrato\(s\) com cobrança/u);

    // F2-FIX11: contratos. Com cobrança: o texto fica, mas o nome e o documento viram o genérico (só a guarda os tem).
    const contracts = Object.fromEntries((await admin.query<{ id: string; terms: Record<string, unknown> | null; notes: string | null; search_text: string | null }>(
      'SELECT id::text AS id, terms, notes, search_text FROM public.sales_contracts WHERE tenant_id = $1', [tenantId])).rows.map((row) => [row.id, row]));
    const billed = contracts[CONTRACT_BILLED]!;
    expect(JSON.stringify(billed.terms) + (billed.notes ?? '') + (billed.search_text ?? '')).not.toMatch(MARIA_TRACES);
    expect(billed.terms).toMatchObject({ clienteNome: `Titular anonimizado ${request.protocol}`, valor: 300, origem: 'workspace:contracts' });
    expect((billed.terms!.secoes as Array<{ content: string }>)[0]!.content).toContain(`Titular anonimizado ${request.protocol}`);
    // Sem cobrança (rascunho e removido): nome, contato, seções, versões, eventos e observações saem.
    for (const id of [CONTRACT_DRAFT, CONTRACT_REMOVED]) {
      const row = contracts[id]!;
      expect(JSON.stringify(row.terms) + (row.notes ?? '') + (row.search_text ?? '')).not.toMatch(MARIA_TRACES);
      expect(row.terms).toEqual({ origem: 'workspace:contracts', titulo: 'Contrato de titular anonimizado', valor: 300 });
      expect(row.notes).toBeNull();
    }
    // O contrato da Outra fica como estava.
    expect(contracts[CONTRACT_OUTRA]!.terms).toMatchObject({ clienteNome: 'Maria Titular Souza' });
    const versionsAfter = await contractVersions();
    for (const id of [CONTRACT_BILLED, CONTRACT_DRAFT, CONTRACT_REMOVED]) expect(versionsAfter[id]).not.toBe(versionsBefore[id]);
    expect(versionsAfter[CONTRACT_OUTRA]).toBe(versionsBefore[CONTRACT_OUTRA]);

    // F2-FIX11: motivo de perda livre sai; o motivo padrão da tela fica; o da Outra fica.
    const lost = Object.fromEntries((await admin.query<{ id: string; lost_reason: string }>('SELECT id::text AS id, lost_reason FROM public.crm_opportunities WHERE id = ANY ($1::uuid[])',
      [[LOST_FREE, LOST_STANDARD, LOST_OUTRA]])).rows.map((row) => [row.id, row.lost_reason]));
    expect(lost).toEqual({ [LOST_FREE]: 'Motivo removido (LGPD)', [LOST_STANDARD]: 'Preço', [LOST_OUTRA]: 'Outra Pessoa sumiu' });
    // F2-FIX12: o histórico de etapas também — só o motivo livre da pessoa; o resto da linha fica igual.
    const history = Object.fromEntries((await admin.query<{ id: string; reason: string | null; to_status: string; created_by: string }>(
      'SELECT id::text AS id, reason, to_status, created_by FROM public.crm_stage_history WHERE tenant_id = $1', [tenantId])).rows.map((row) => [row.id, row]));
    expect(history).toEqual({
      [HISTORY_FREE]: { id: HISTORY_FREE, reason: 'Motivo removido (LGPD)', to_status: 'perdida', created_by: owner },
      [HISTORY_OLD_DEFAULT]: { id: HISTORY_OLD_DEFAULT, reason: 'Motivo não informado no funil antigo', to_status: 'perdida', created_by: owner },
      [HISTORY_STANDARD]: { id: HISTORY_STANDARD, reason: 'Preço', to_status: 'perdida', created_by: owner },
      [HISTORY_NULL]: { id: HISTORY_NULL, reason: null, to_status: 'aberta', created_by: owner },
      [HISTORY_OUTRA]: { id: HISTORY_OUTRA, reason: 'Outra Pessoa sumiu', to_status: 'perdida', created_by: owner },
      // F2-FIX13: em branco não cita ninguém — fica em branco.
      [HISTORY_EMPTY]: { id: HISTORY_EMPTY, reason: '', to_status: 'perdida', created_by: owner },
    });
    expect(result.cleared).toMatchObject({ stageHistoryReasons: 1 });
    expect((await admin.query('SELECT party_id::text, status FROM public.sales_documents WHERE id = $1', [saleId])).rows[0]).toEqual({ party_id: MARIA, status: 'confirmada' });
    // F2-FIX13: observações das vendas. Venda (guardada, travada): o texto fica, sem nome, documento, e-mail,
    // telefone e endereço. Orçamentos (aberto e expirado/travado): observações e fiscais zeradas; da marca do
    // PDV fica só o vendedor e o nome digitado vira o genérico.
    const docs = Object.fromEntries((await admin.query<{ id: string; notes: string | null; internal_notes: string | null; fiscal_notes: string | null; status: string }>(
      'SELECT id::text AS id, notes, internal_notes, fiscal_notes, status FROM public.sales_documents WHERE id = ANY ($1::uuid[])', [[saleId, quotes.quoteOpen, quotes.quoteLocked]])).rows.map((row) => [row.id, row]));
    const anonymizedName = `Titular anonimizado ${request.protocol}`;
    expect(docs[saleId]).toEqual({
      id: saleId, status: 'confirmada',
      // "Maria Souza" = duas partes do nome: cada uma vira o genérico (regra da FIX11, uma passada só).
      notes: `Entregar para ${anonymizedName} ${anonymizedName} na endereço removido — ligar telefone removido (endereço removido, endereço removido, endereço removido)`,
      internal_notes: `${anonymizedName} pediu nota com o CPF`,
      fiscal_notes: 'CPF documento guardado no registro de guarda — e-mail removido',
    });
    for (const [id, status] of [[quotes.quoteOpen, 'rascunho'], [quotes.quoteLocked, 'expirado']] as const) {
      expect(docs[id]).toEqual({ id, status, notes: null, fiscal_notes: null, internal_notes: JSON.stringify({ pdvQuote: { vendor: 'Carla', clientName: anonymizedName } }) });
    }
    expect(result.cleared).toMatchObject({ salesDocuments: 3, contractAdjustments: 1 });
    // F2-FIX13: a observação do reajuste do contrato sai.
    expect((await admin.query('SELECT note FROM public.sales_contract_adjustments WHERE id = $1', [ADJUSTMENT])).rows[0]).toEqual({ note: null });
    // F3-H1: o título fica (guarda legal), com a guarda gravada no próprio título.
    expect((await admin.query('SELECT description, retention_until::text AS retention_until FROM public.fin_documents WHERE id = $1', [RECEIVABLE_DOC])).rows[0])
      .toEqual({ description: 'Venda nº 1 · parcela 1/1', retention_until: '2030-12-31' });

    // Crédito, importação e funil da pessoa limpos; os da outra pessoa e da empresa B intactos.
    const credit = (await admin.query('SELECT party_id::text AS party FROM public.credit_checks WHERE tenant_id = $1 ORDER BY company_id, party_id', [tenantId])).rows.map((row) => row.party).sort();
    expect(credit).toEqual([OUTRA, MARIA_B].sort());
    const rows = (await admin.query('SELECT row_number, raw, normalized, errors FROM public.data_import_rows WHERE batch_id = $1 ORDER BY row_number', [BATCH])).rows;
    expect(rows.map((item) => [item.row_number, item.raw.length, item.normalized === null, item.errors.length])).toEqual([[2, 0, true, 0], [3, 0, true, 0], [4, 3, false, 0], [5, 3, true, 1]]);
    expect((await admin.query('SELECT contact_name, notes, title FROM public.crm_opportunities WHERE id = $1', [OPPORTUNITY])).rows[0])
      .toEqual({ contact_name: null, notes: null, title: 'Oportunidade de titular anonimizado' });
    expect((await admin.query('SELECT name, document_value FROM public.parties WHERE id IN ($1, $2) ORDER BY company_id DESC, name', [OUTRA, MARIA_B])).rows.length).toBe(2);
    expect((await admin.query('SELECT name FROM public.parties WHERE id = $1', [MARIA_B])).rows[0]).toEqual({ name: 'Maria Titular Souza' });
    expect((await admin.query('SELECT count(*)::int AS n FROM public.party_addresses WHERE party_id = $1', [OUTRA])).rows[0]).toEqual({ n: 1 });

    // Pedido concluído com a base legal e a trilha gravada na transação, sem dado pessoal.
    const audit = (await admin.query("SELECT summary FROM public.audit_trail WHERE tenant_id = $1 AND action = 'privacy.subject.anonymize'", [tenantId])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].summary).not.toMatch(/Maria|52998224725/u);

    // Repetir: o pedido já está fechado; a pessoa não anonimiza duas vezes.
    await expect(service.anonymize(context(), MARIA, { requestId: request.id, confirm: true })).rejects.toMatchObject({ code: 'PRIVACY_REQUEST_CLOSED' });
    const second = await open(scopeA, { partyId: MARIA, type: 'eliminacao' });
    await expect(service.anonymize(context(), MARIA, { requestId: second.request.id, confirm: true })).rejects.toMatchObject({ code: 'PARTY_ALREADY_ANONYMIZED' });
    // B não vê a guarda da A.
    expect((await asApp<{ n: number }>(scopeB, sql`SELECT count(*)::int AS n FROM public.privacy_retention_records`))[0]!.n).toBe(0);
    // App não altera nem apaga a guarda.
    expect(await pgCode(asApp(scopeA, sql`UPDATE public.privacy_retention_records SET retention_until = '2026-01-01' WHERE party_id = ${MARIA}::uuid`))).toBe('42501');
    expect(await pgCode(asApp(scopeA, sql`DELETE FROM public.privacy_retention_records WHERE party_id = ${MARIA}::uuid`))).toBe('42501');
  });

  it('F2-FIX12: a exceção do histórico só-inserção vale só para a função — app direto, dono sem a chave e dono com a chave fora da regra continuam recusados', async () => {
    // App direto: sem privilégio de UPDATE/DELETE (42501), nem com a chave ligada por ele mesmo.
    for (const statement of [
      sql`UPDATE public.crm_stage_history SET reason = 'Motivo removido (LGPD)' WHERE id = ${HISTORY_OUTRA}::uuid`,
      sql`DELETE FROM public.crm_stage_history WHERE id = ${HISTORY_OUTRA}::uuid`,
    ]) {
      expect(await pgCode(asApp(scopeA, statement))).toBe('42501');
      expect(await pgCode(database.withTenantScope(scopeA, async (tx) => {
        await tx.execute(sql`SELECT pg_catalog.set_config('dz23.privacy_stage_history_redaction', 'on', true)`);
        await tx.execute(statement);
      }))).toBe('42501');
    }
    // Dono (migrador) sem a chave: o gatilho só-inserção recusa, até trocando pelo texto de removido.
    const asOwner = async (statements: string[]): Promise<string | undefined> => {
      await admin.query('BEGIN');
      try {
        for (const statement of statements) await admin.query(statement);
        return undefined;
      } catch (error) {
        return (error as Error).message;
      } finally {
        await admin.query('ROLLBACK');
      }
    };
    const on = "SELECT pg_catalog.set_config('dz23.privacy_stage_history_redaction', 'on', true)";
    expect(await asOwner([`UPDATE public.crm_stage_history SET reason = 'Motivo removido (LGPD)' WHERE id = '${HISTORY_STANDARD}'`])).toMatch(/DZ23_AUDIT_APPEND_ONLY/u);
    expect(await asOwner([`DELETE FROM public.crm_stage_history WHERE id = '${HISTORY_STANDARD}'`])).toMatch(/DZ23_AUDIT_APPEND_ONLY/u);
    // Dono com a chave, fora da regra: apagar, trocar por outro texto, mexer em outra coluna ou em pessoa não anonimizada.
    expect(await asOwner([on, `DELETE FROM public.crm_stage_history WHERE id = '${HISTORY_STANDARD}'`])).toMatch(/DZ23_AUDIT_APPEND_ONLY/u);
    expect(await asOwner([on, `UPDATE public.crm_stage_history SET reason = 'Outro texto' WHERE id = '${HISTORY_STANDARD}'`])).toMatch(/DZ23_AUDIT_APPEND_ONLY/u);
    expect(await asOwner([on, `UPDATE public.crm_stage_history SET reason = 'Motivo removido (LGPD)', to_status = 'ganha' WHERE id = '${HISTORY_STANDARD}'`])).toMatch(/DZ23_AUDIT_APPEND_ONLY/u);
    expect(await asOwner([on, `UPDATE public.crm_stage_history SET reason = 'Motivo removido (LGPD)' WHERE id = '${HISTORY_OUTRA}'`])).toMatch(/DZ23_AUDIT_APPEND_ONLY/u);
    expect(await asOwner([on, `UPDATE public.crm_stage_history SET reason = 'Motivo removido (LGPD)' WHERE id = '${HISTORY_NULL}'`])).toMatch(/DZ23_AUDIT_APPEND_ONLY/u);
    // A função: recusa pessoa não anonimizada e empresa que não é a da transação; de novo na anonimizada, nada muda.
    expect(await pgCode(asApp(scopeA, sql`SELECT dz23_private.privacy_redact_stage_history(${tenantId}, ${companyA}, ${OUTRA}::uuid, ARRAY[]::text[])`))).toBe('PRIVACY_PARTY_NOT_ANONYMIZED');
    expect(await pgCode(asApp(scopeB, sql`SELECT dz23_private.privacy_redact_stage_history(${tenantId}, ${companyA}, ${MARIA}::uuid, ARRAY[]::text[])`))).toBe('PRIVACY_PURGE_SCOPE_MISMATCH');
    const again = await asApp<{ n: number }>(scopeA, sql`SELECT dz23_private.privacy_redact_stage_history(${tenantId}, ${companyA}, ${MARIA}::uuid, ARRAY['Preço', 'Motivo não informado no funil antigo']::text[]) AS n`);
    expect(again[0]!.n).toBe(0);
    // A chave volta a vazio depois da função (nada fica ligado na transação do app).
    const after = await database.withTenantScope(scopeA, async (tx) => {
      await tx.execute(sql`SELECT dz23_private.privacy_redact_stage_history(${tenantId}, ${companyA}, ${MARIA}::uuid, ARRAY['Preço', 'Motivo não informado no funil antigo']::text[])`);
      return (await tx.execute(sql`SELECT coalesce(pg_catalog.current_setting('dz23.privacy_stage_history_redaction', true), '') AS flag`)).rows[0];
    });
    expect(after).toEqual({ flag: '' });
    expect((await admin.query('SELECT reason FROM public.crm_stage_history WHERE id = ANY ($1::uuid[]) ORDER BY reason', [[HISTORY_STANDARD, HISTORY_OUTRA]])).rows)
      .toEqual([{ reason: 'Outra Pessoa sumiu' }, { reason: 'Preço' }]);
    const grants = (await admin.query(`
      SELECT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.privacy_redact_stage_history(text, text, uuid, text[])', 'EXECUTE') AS app,
             pg_catalog.has_function_privilege('dz23_scheduler', 'dz23_private.privacy_redact_stage_history(text, text, uuid, text[])', 'EXECUTE') AS scheduler,
             pg_catalog.has_function_privilege('dz23_omnichannel_worker', 'dz23_private.privacy_redact_stage_history(text, text, uuid, text[])', 'EXECUTE') AS worker`)).rows[0];
    expect(grants).toEqual({ app: true, scheduler: false, worker: false });
  });

  it('função de limpeza: recusa pessoa não anonimizada e empresa que não é a da transação', async () => {
    expect(await pgCode(asApp(scopeA, sql`SELECT dz23_private.privacy_purge_party_traces(${tenantId}, ${companyA}, ${OUTRA}::uuid, ${OUTRA_CPF})`))).toBe('PRIVACY_PARTY_NOT_ANONYMIZED');
    expect(await pgCode(asApp(scopeB, sql`SELECT dz23_private.privacy_purge_party_traces(${tenantId}, ${companyA}, ${MARIA}::uuid, ${MARIA_CPF})`))).toBe('PRIVACY_PURGE_SCOPE_MISMATCH');
    expect((await admin.query('SELECT count(*)::int AS n FROM public.credit_checks WHERE party_id = $1', [OUTRA])).rows[0]).toEqual({ n: 1 });
  });
});
