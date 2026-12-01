-- Desfaz a 20261202000300_f2_tabelas_fiscais_referencia.sql (F2-A5). NÃO é aplicado pelo motor (o
-- motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como
-- dz23_migrator:
--   BEGIN; \i down/20261202000300_f2_tabelas_fiscais_referencia.sql  COMMIT;
-- Depois apague a linha 20261202000300_f2_tabelas_fiscais_referencia.sql de schema_migrations.
--
-- A tabela só tem dado público, recarregável do manifesto versionado (backend/data/tabelas-fiscais)
-- pelo script importar-tabelas-fiscais: pode sair com linhas. Sem a tabela, a consulta responde
-- erro e quem cadastra valida só o formato. DROP TABLE leva políticas, índice e gatilho; a função
-- sai depois.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_tabelas_fiscais_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_TABELAS_FISCAIS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_tabelas_fiscais_down$;

DROP TABLE public.fiscal_reference_codes;
DROP FUNCTION dz23_private.fiscal_reference_codes_search_text();

SET LOCAL search_path TO DEFAULT;
