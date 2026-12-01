-- Desfaz a 20261202000900_f2_indices_de_reajuste.sql (F2-D2). NÃO é aplicado pelo motor (o motor só
-- lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202000900_f2_indices_de_reajuste.sql  COMMIT;
-- Depois apague a linha 20261202000900_f2_indices_de_reajuste.sql de schema_migrations.
--
-- A tabela é só cache do dado público do Banco Central: pode sair com linhas; o agendador busca de
-- novo no SGS. Sem a tabela, o serviço de índices falha ao ler e o reajuste fica adiado (D4).
-- DROP TABLE leva as políticas junto.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_indices_de_reajuste_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_INDICES_DE_REAJUSTE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_indices_de_reajuste_down$;

DROP TABLE public.index_rates;

SET LOCAL search_path TO DEFAULT;
