-- Desfaz a 20261203001000_f3_migra_financeiro_legado.sql (F3-C3). NÃO é aplicado pelo motor (o motor só
-- lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001000_f3_migra_financeiro_legado.sql  COMMIT;
-- Depois apague a linha 20261203001000_f3_migra_financeiro_legado.sql de schema_migrations e volte o
-- código (o fallback para o adaptador antigo em commissions/ledger-commission-payables.adapter.ts,
-- finance/pos-finance-ledger.service.ts e pos/pos-ledger-receivables.ts).
--
-- Apaga só o que veio do legado: títulos, parcelas, rateios, categorias, centros e contas com
-- legacy_source = 'workspace', as baixas da migração (source = 'migracao') e as linhas do razão ligadas a
-- esses títulos; solta os vínculos (sales_receivable_links, commission_payouts, pos_finance_ledger_entries
-- voltam a apontar só para o registro antigo); tira a marca data.__migratedTo dos registros antigos; apaga o
-- relatório '20261203001000' e as funções. Os registros antigos nunca foram apagados, então o financeiro
-- antigo volta a ser a fonte.
--
-- ATENÇÃO: só rode antes de qualquer movimento novo sobre os títulos migrados (baixa, estorno, cobrança,
-- conciliação, renegociação); com movimento, as FKs recusam e nada muda (estorne à mão antes). A abertura
-- de conta antecipada pela migração e o evento da trilha (audit_trail, só inserção) ficam como estão.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3c3_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3c3_down_role$;

-- Vínculos: voltam a só o registro antigo (o CHECK "pelo menos um" continua valendo: o id antigo fica).
UPDATE public.sales_receivable_links AS l SET fin_installment_id = NULL
 WHERE l.workspace_record_id IS NOT NULL AND l.fin_installment_id = l.workspace_record_id
   AND l.fin_installment_id IN (SELECT i.id FROM public.fin_installments AS i WHERE i.legacy_source = 'workspace');
UPDATE public.commission_payouts AS p SET fin_installment_id = NULL
 WHERE p.fin_installment_id IN (SELECT i.id FROM public.fin_installments AS i WHERE i.legacy_source = 'workspace');
UPDATE public.pos_finance_ledger_entries AS e SET fin_installment_id = NULL
 WHERE e.workspace_record_id IS NOT NULL
   AND e.fin_installment_id IN (SELECT i.id FROM public.fin_installments AS i WHERE i.legacy_source = 'workspace');

-- Razão e títulos do legado: o só-inserção e a conferência adiada ficam desligados só aqui.
ALTER TABLE public.fin_ledger_entries DISABLE TRIGGER USER;
ALTER TABLE public.fin_settlements DISABLE TRIGGER USER;
ALTER TABLE public.fin_installments DISABLE TRIGGER USER;
ALTER TABLE public.fin_allocations DISABLE TRIGGER USER;
ALTER TABLE public.fin_documents DISABLE TRIGGER USER;

DELETE FROM public.fin_ledger_entries AS entry
 WHERE entry.document_id IN (SELECT d.id FROM public.fin_documents AS d WHERE d.legacy_source = 'workspace');
DELETE FROM public.fin_settlements AS settlement
 WHERE settlement.source = 'migracao'
   AND settlement.installment_id IN (SELECT i.id FROM public.fin_installments AS i WHERE i.legacy_source = 'workspace');
DELETE FROM public.fin_installments AS installment WHERE installment.legacy_source = 'workspace';
DELETE FROM public.fin_allocations AS allocation
 WHERE allocation.document_id IN (SELECT d.id FROM public.fin_documents AS d WHERE d.legacy_source = 'workspace');
DELETE FROM public.fin_documents AS document WHERE document.legacy_source = 'workspace';

ALTER TABLE public.fin_ledger_entries ENABLE TRIGGER USER;
ALTER TABLE public.fin_settlements ENABLE TRIGGER USER;
ALTER TABLE public.fin_installments ENABLE TRIGGER USER;
ALTER TABLE public.fin_allocations ENABLE TRIGGER USER;
ALTER TABLE public.fin_documents ENABLE TRIGGER USER;

-- Cadastros criados pela cópia (filhas antes das mães).
DELETE FROM public.fin_categories AS category
 WHERE category.legacy_source = 'workspace' AND category.parent_id IS NOT NULL;
DELETE FROM public.fin_categories AS category WHERE category.legacy_source = 'workspace';
DELETE FROM public.fin_cost_centers AS center WHERE center.legacy_source = 'workspace';
DELETE FROM public.fin_bank_accounts AS account WHERE account.legacy_source = 'workspace';

-- Registros antigos sem a marca; relatório da cópia.
ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;
UPDATE public.workspace_records AS w SET data = w.data - '__migratedTo'
 WHERE w.resource IN ('finance', 'finance-categories', 'finance-cost-centers')
   AND w.data ->> '__migratedTo' IN ('fin_installments', 'fin_categories', 'fin_cost_centers');
SET CONSTRAINTS public.trg_product_stock_ledger IMMEDIATE;
ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;
SET CONSTRAINTS public.trg_product_stock_ledger DEFERRED;
DELETE FROM public.legacy_migration_reports AS report WHERE report.migration = '20261203001000';

DROP FUNCTION dz23_private.f3_sync_legacy_finance(text, text);
DROP FUNCTION dz23_private.f3_c3_write_report(text, text, jsonb);
DROP FUNCTION dz23_private.f3_c3_category(text, text, uuid, text, text, uuid, text);
DROP FUNCTION dz23_private.f3_c3_method(text);
DROP FUNCTION dz23_private.f3_c3_cents(jsonb);
DROP FUNCTION dz23_private.f3_c3_date(jsonb);

SET LOCAL search_path TO DEFAULT;
