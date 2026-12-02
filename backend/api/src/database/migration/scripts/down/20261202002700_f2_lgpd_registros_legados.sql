-- Desfaz a 20261202002700_f2_lgpd_registros_legados.sql (F2-FIX10). NÃO é aplicado pelo motor (o motor
-- só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202002700_f2_lgpd_registros_legados.sql  COMMIT;
-- Depois apague a linha 20261202002700_f2_lgpd_registros_legados.sql de schema_migrations.
--
-- ATENÇÃO: só a função sai. A cópia antiga já limpa NÃO volta (o dado pessoal apagado não existe mais).
-- Sem a função, a anonimização da H3 falha (o repositório a chama): reverta junto o código da FIX10.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_lgpd_legados_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_LEGADOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_lgpd_legados_down$;

DROP FUNCTION IF EXISTS dz23_private.privacy_purge_party_legacy_records(text, text, uuid);

SET LOCAL search_path TO DEFAULT;
