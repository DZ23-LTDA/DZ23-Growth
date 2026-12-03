-- Desfaz a 20261203000200_f3_cadastros_financeiros.sql (F3-B1). NÃO é aplicado pelo motor (o motor só
-- lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203000200_f3_cadastros_financeiros.sql  COMMIT;
-- Depois apague a linha 20261203000200_f3_cadastros_financeiros.sql de schema_migrations e volte o
-- código (backend/api/src/finance/setup e a chamada dos padrões na criação de empresa).
--
-- ATENÇÃO: apaga TODAS as categorias, centros de custo, contas e configurações do financeiro de todas
-- as empresas. Só rode antes de qualquer migração que dependa destas tabelas (B2 em diante); com elas
-- aplicadas, o DROP falha pelas FKs e nada muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3b1_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3b1_down_role$;

DROP FUNCTION dz23_private.f3_provision_finance_defaults(text, text);
DROP TABLE public.fin_settings;
DROP TABLE public.fin_bank_accounts;
DROP TABLE public.fin_cost_centers;
DROP TABLE public.fin_categories;
DROP FUNCTION dz23_private.fin_category_guard();
DROP FUNCTION dz23_private.fin_setup_row_guard();
DROP FUNCTION dz23_private.deterministic_uuid(text, text[]);
DROP FUNCTION dz23_private.f3_hmac_sha256(bytea, bytea);

SET LOCAL search_path TO DEFAULT;
