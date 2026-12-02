-- Desfaz a 20261202003100_f2_fix15_cadastros_integridade.sql (F2-FIX15). NÃO é aplicado pelo motor (o
-- motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202003100_f2_fix15_cadastros_integridade.sql  COMMIT;
-- Depois apague a linha 20261202003100_f2_fix15_cadastros_integridade.sql de schema_migrations.
--
-- Volta: sem os gatilhos de pessoa excluída (venda/contrato/oportunidade voltam a poder apontar para
-- pessoa excluída numa corrida) e de pessoa em uso, e sem o gatilho de ciclo de categoria (A→B→A volta
-- a passar no banco; a API continua conferindo). Nenhum dado é alterado. Reverta junto o código da FIX15
-- se quiser o comportamento antigo inteiro.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_fix15_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX15_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_fix15_down$;

DROP TRIGGER IF EXISTS trg_catalog_categories_cycle_guard ON public.catalog_categories;
DROP TRIGGER IF EXISTS trg_parties_delete_guard ON public.parties;
DROP TRIGGER IF EXISTS trg_crm_opportunities_party_alive ON public.crm_opportunities;
DROP TRIGGER IF EXISTS trg_sales_contracts_party_alive ON public.sales_contracts;
DROP TRIGGER IF EXISTS trg_sales_documents_party_alive ON public.sales_documents;

DROP FUNCTION IF EXISTS dz23_private.catalog_category_cycle_guard();
DROP FUNCTION IF EXISTS dz23_private.party_delete_guard();
DROP FUNCTION IF EXISTS dz23_private.party_reference_alive();

SET LOCAL search_path TO DEFAULT;
