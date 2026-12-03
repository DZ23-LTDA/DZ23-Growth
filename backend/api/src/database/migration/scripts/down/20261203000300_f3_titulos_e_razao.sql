-- Desfaz a 20261203000300_f3_titulos_e_razao.sql (F3-B2). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203000300_f3_titulos_e_razao.sql  COMMIT;
-- Depois apague a linha 20261203000300_f3_titulos_e_razao.sql de schema_migrations e volte o código
-- (backend/api/src/finance/ledger).
--
-- ATENÇÃO: apaga TODOS os títulos, parcelas, baixas, lançamentos do razão, transferências,
-- renegociações e anexos (registro) de todas as empresas. Só rode antes de qualquer migração que dependa
-- destas tabelas (D1 em diante); com elas aplicadas, o DROP falha pelas FKs e nada muda. Não mexe nas
-- tabelas da B1 (só tira o gatilho trg_fin_categories_in_use que esta migração pôs em fin_categories).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3b2_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_TITULOS_E_RAZAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3b2_down_role$;

DROP TRIGGER trg_fin_categories_in_use ON public.fin_categories;
DROP TABLE public.fin_ledger_entries;
DROP TABLE public.fin_transfers;
DROP TABLE public.fin_settlements;
DROP TABLE public.fin_renegotiation_items;
DROP TABLE public.fin_document_attachments;
DROP TABLE public.fin_installments;
DROP TABLE public.fin_allocations;
DROP TABLE public.fin_documents;
DROP TABLE public.fin_renegotiations;
DROP FUNCTION dz23_private.fin_category_in_use_guard();
DROP FUNCTION dz23_private.fin_document_balance_check();
DROP FUNCTION dz23_private.fin_transfer_guard();
DROP FUNCTION dz23_private.fin_ledger_entry_guard();
DROP FUNCTION dz23_private.fin_settlement_apply();
DROP FUNCTION dz23_private.fin_installment_guard();
DROP FUNCTION dz23_private.fin_document_guard();
DROP FUNCTION dz23_private.fin_reject_mutation();

SET LOCAL search_path TO DEFAULT;
