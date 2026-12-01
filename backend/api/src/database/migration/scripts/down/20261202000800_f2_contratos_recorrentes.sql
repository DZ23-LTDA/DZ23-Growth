-- Desfaz a 20261202000800_f2_contratos_recorrentes.sql (F2-D1). NÃO é aplicado pelo motor (o
-- motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como
-- dz23_migrator:
--   BEGIN; \i down/20261202000800_f2_contratos_recorrentes.sql  COMMIT;
-- Depois apague a linha 20261202000800_f2_contratos_recorrentes.sql de schema_migrations.
--
-- Só desfaz com as 4 tabelas VAZIAS (inclusive contratos marcados como apagados): com qualquer
-- dado, recusa (DZ23_CONTRACTS_NOT_EMPTY) e nada muda — cobranças geradas viraram vendas e contas
-- a receber. Se a D4 (20261202001500) já tiver posto a FK de sales_contract_billings para
-- sales_documents, desfaça a D4 antes. Apaga dos filhos para o pai; DROP TABLE leva junto
-- políticas, índices e o gatilho; por fim a função do search_text.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_contratos_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_CONTRATOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales_contract_adjustments) THEN
    RAISE EXCEPTION 'DZ23_CONTRACTS_NOT_EMPTY:%', 'sales_contract_adjustments';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales_contract_billings) THEN
    RAISE EXCEPTION 'DZ23_CONTRACTS_NOT_EMPTY:%', 'sales_contract_billings';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales_contract_items) THEN
    RAISE EXCEPTION 'DZ23_CONTRACTS_NOT_EMPTY:%', 'sales_contract_items';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales_contracts) THEN
    RAISE EXCEPTION 'DZ23_CONTRACTS_NOT_EMPTY:%', 'sales_contracts';
  END IF;
END
$f2_contratos_down$;

DROP TABLE public.sales_contract_items;
DROP TABLE public.sales_contract_billings;
DROP TABLE public.sales_contract_adjustments;
DROP TABLE public.sales_contracts;
DROP FUNCTION dz23_private.set_sales_contract_search_text();

SET LOCAL search_path TO DEFAULT;
