-- Desfaz a 20261203001900_f3_corte_financeiro_legado.sql (F3-C5). NÃO é aplicado pelo motor (o motor só lê os .sql
-- da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator, no psql com cada comando na SUA
-- linha (o \i consome a linha inteira; COMMIT na mesma linha não roda):
--   BEGIN;
--   \i down/20261203001900_f3_corte_financeiro_legado.sql
--   COMMIT;
-- Depois apague a linha 20261203001900_f3_corte_financeiro_legado.sql de schema_migrations e volte o código do corte
-- (sem ele, as rotas antigas continuam respondendo 410 — o banco volta a aceitar, o app não grava).
--
-- O que volta: o gatilho trg_workspace_records_cut_legacy_finance e a função dz23_private.f3_c5_refuse_legacy_finance()
-- saem (os dados antigos nunca saíram de workspace_records); as seis FKs compostas da venda e do contrato para os
-- cadastros do razão saem e as referências voltam a ser texto, com as restrições de texto EXATAS da 20261202000700 e
-- da 20261202000800; as restrições "vínculo com o razão obrigatório" de sales_receivable_links e commission_payouts saem.
--
-- RECUSA, sem mudar nada:
--   - DZ23_F3_CORTE_FINANCEIRO_LEGADO_DOWN_NOT_IN_TRANSACTION: rodado fora de uma transação explícita;
--   - DZ23_F3_CORTE_FINANCEIRO_LEGADO_DOWN_HAS_ROWS:legacy_migration_reports: alguma empresa tem o relatório do corte
--     (migration '20261203001900') — ele é o ÚNICO registro do valor antigo das referências que o corte deixou em branco
--     e dos vínculos que ficaram sem parcela no razão. Desfazer apagaria esse registro. Guarde o relatório (exporte a
--     lista), apague as linhas dele à mão se aceitar perder a lista, e rode de novo.
-- A conferência é à prova de RLS (trava exclusiva + NO FORCE + row_security off): "nenhuma" não mente. Toda a mudança é
-- um ÚNICO comando (DO) que confere a transação de novo: mesmo no psql em autocommit e sem ON_ERROR_STOP, nada muda.
--
-- Não desfaz a última sincronização da C3 (a reversão da cópia é o down da 20261203001000) nem devolve o valor antigo
-- das referências que ficaram em branco (o valor está no relatório, que este down não deixa apagar).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3c5_down_tx$
BEGIN
  -- Fora de BEGIN (cada comando na sua transação, ou o arquivo inteiro numa transação implícita de um comando só) o
  -- início da transação é o início do comando: recusa.
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001900_f3_corte_financeiro_legado.sql  depois  COMMIT;';
  END IF;
END
$f3c5_down_tx$;

DO $f3c5_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.f3_c5_refuse_legacy_finance()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_DOWN_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203001900_f3_corte_financeiro_legado.sql não está aplicada.';
  END IF;
END
$f3c5_down_role$;

DO $f3c5_down_apply$
BEGIN
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001900_f3_corte_financeiro_legado.sql  depois  COMMIT;';
  END IF;

  LOCK TABLE public.legacy_migration_reports, public.sales_documents, public.sales_contracts, public.sales_receivable_links,
    public.commission_payouts, public.workspace_records IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.legacy_migration_reports NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);

  IF EXISTS (SELECT 1 FROM public.legacy_migration_reports AS report WHERE report.migration = '20261203001900') THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_DOWN_HAS_ROWS:legacy_migration_reports'
      USING HINT = 'O relatório do corte guarda o valor antigo das referências que ficaram em branco e os vínculos sem parcela no razão; desfazer o apagaria. Exporte a lista, apague as linhas migration = ''20261203001900'' à mão se aceitar perder, e rode de novo.';
  END IF;

  SET LOCAL row_security TO DEFAULT;
  ALTER TABLE public.legacy_migration_reports FORCE ROW LEVEL SECURITY;

  -- 1. O banco volta a aceitar gravação do financeiro antigo.
  DROP TRIGGER trg_workspace_records_cut_legacy_finance ON public.workspace_records;
  DROP FUNCTION dz23_private.f3_c5_refuse_legacy_finance();

  -- 2. Vínculo com o razão deixa de ser obrigatório.
  ALTER TABLE public.sales_receivable_links DROP CONSTRAINT sales_receivable_links_fin_installment_required;
  ALTER TABLE public.commission_payouts DROP CONSTRAINT commission_payouts_fin_installment_required;

  -- 3. Venda e contrato: sem FK para os cadastros do razão; as referências voltam a ser texto, com as restrições
  --    EXATAS de antes (uuid em texto tem 36 caracteres: toda linha de hoje continua válida).
  ALTER TABLE public.sales_documents
    DROP CONSTRAINT sales_documents_finance_category_fkey,
    DROP CONSTRAINT sales_documents_cost_center_fkey,
    DROP CONSTRAINT sales_documents_bank_account_fkey,
    DROP CONSTRAINT sales_documents_reference_check;
  ALTER TABLE public.sales_contracts
    DROP CONSTRAINT sales_contracts_finance_category_fkey,
    DROP CONSTRAINT sales_contracts_cost_center_fkey,
    DROP CONSTRAINT sales_contracts_bank_account_fkey,
    DROP CONSTRAINT sales_contracts_text_check;

  ALTER TABLE public.sales_documents
    ALTER COLUMN finance_category_id TYPE text USING finance_category_id::text,
    ALTER COLUMN cost_center_id TYPE text USING cost_center_id::text,
    ALTER COLUMN bank_account_id TYPE text USING bank_account_id::text;
  ALTER TABLE public.sales_contracts
    ALTER COLUMN finance_category_id TYPE text USING finance_category_id::text,
    ALTER COLUMN cost_center_id TYPE text USING cost_center_id::text,
    ALTER COLUMN bank_account_id TYPE text USING bank_account_id::text;

  ALTER TABLE public.sales_documents
    ADD CONSTRAINT sales_documents_reference_check CHECK ((((finance_category_id IS NULL) OR ((pg_catalog.char_length(finance_category_id) >= 1) AND (pg_catalog.char_length(finance_category_id) <= 200))) AND ((cost_center_id IS NULL) OR ((pg_catalog.char_length(cost_center_id) >= 1) AND (pg_catalog.char_length(cost_center_id) <= 200))) AND ((bank_account_id IS NULL) OR ((pg_catalog.char_length(bank_account_id) >= 1) AND (pg_catalog.char_length(bank_account_id) <= 200))) AND ((pg_catalog.char_length(owner_id) >= 1) AND (pg_catalog.char_length(owner_id) <= 200)) AND ((approved_discount_by IS NULL) OR ((pg_catalog.char_length(approved_discount_by) >= 1) AND (pg_catalog.char_length(approved_discount_by) <= 200)))));
  ALTER TABLE public.sales_contracts
    ADD CONSTRAINT sales_contracts_text_check CHECK (((pg_catalog.char_length(pg_catalog.btrim(owner_id)) >= 1) AND (pg_catalog.char_length(owner_id) <= 200) AND (pg_catalog.char_length(COALESCE(notes, ''::text)) <= 10000) AND (pg_catalog.char_length(COALESCE(finance_category_id, ''::text)) <= 200) AND (pg_catalog.char_length(COALESCE(cost_center_id, ''::text)) <= 200) AND (pg_catalog.char_length(COALESCE(bank_account_id, ''::text)) <= 200)));
END
$f3c5_down_apply$;

SET LOCAL search_path TO DEFAULT;
