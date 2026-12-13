-- Desfaz a 20261210001420_f4_conferencia_privilegios.sql (F4-FIX-O8, item 10). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001420_f4_conferencia_privilegios.sql  COMMIT;
-- Depois apague a linha 20261210001420_f4_conferencia_privilegios.sql de schema_migrations.
--
-- No-op documentado: a migração só CONFERE privilégios e a coluna da 20261210001345; não cria nem muda objeto, dado ou
-- privilégio. Não há nada a desfazer, nem dado que impeça a reversão.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_conferencia_privilegios_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_CONFERENCIA_PRIVILEGIOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4_conferencia_privilegios_down_role$;

SET LOCAL search_path TO DEFAULT;
