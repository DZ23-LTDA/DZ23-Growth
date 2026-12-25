-- Desfaz a 20261222000898_f6_dia_da_venda_do_caixa.sql (FIX-F6-RISCO, item 2). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261222000898_f6_dia_da_venda_do_caixa.sql  COMMIT;
-- Depois apague a linha 20261222000898_f6_dia_da_venda_do_caixa.sql de schema_migrations e volte o código que lê business_date.
--
-- Recusa fora de transação explícita (DZ23_F6_DIA_VENDA_DOWN_NOT_IN_TRANSACTION) e recusa se algum dia gravado já não é o que o fuso de
-- agora daria (DZ23_F6_DIA_VENDA_DOWN_HAS_ROWS): sem a coluna, o dia fechado dessas vendas mudaria e não daria para recuperar.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);
DO $f6dvc_down$
DECLARE
  v_rows bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_DIA_VENDA_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f6_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F6_DIA_VENDA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261222000898_f6_dia_da_venda_do_caixa.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.pos_sales IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_rows FROM public.pos_sales AS sale
   WHERE sale.business_date IS DISTINCT FROM (sale.created_at AT TIME ZONE COALESCE((SELECT company.timezone FROM public.companies AS company
     WHERE company.tenant_id = sale.tenant_id AND company.id::text = sale.company_id), 'America/Sao_Paulo'))::date;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F6_DIA_VENDA_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há venda do caixa com o dia gravado no fuso anterior da empresa; o down mudaria dia fechado. Exporte business_date e trate antes.';
  END IF;
  DROP TRIGGER trg_pos_sales_business_date ON public.pos_sales;
  DROP INDEX public.idx_pos_sales_scope_business_date;
  ALTER TABLE public.pos_sales DROP COLUMN business_date;
  DROP FUNCTION dz23_private.pos_sales_business_date();
END
$f6dvc_down$;

SET LOCAL search_path TO DEFAULT;
