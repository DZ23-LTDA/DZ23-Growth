-- Desfaz a 20261202001700_f2_lgpd_titular.sql (F2-H3). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202001700_f2_lgpd_titular.sql  COMMIT;
-- Depois apague a linha 20261202001700_f2_lgpd_titular.sql de schema_migrations.
--
-- ATENÇÃO: os pedidos do titular (protocolos, prazos e respostas — prova do atendimento à LGPD) e os
-- registros de guarda legal (nome e documento guardados por venda/título) saem junto. Exporte antes.
-- A anonimização já feita NÃO volta: o cadastro anonimizado continua anonimizado e as consultas de
-- crédito e linhas de importação limpas continuam limpas. DROP TABLE leva políticas, índices e o
-- gatilho junto; ordem inversa da criação.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_lgpd_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_lgpd_down$;

DROP FUNCTION IF EXISTS dz23_private.privacy_purge_party_traces(text, text, uuid, text);
DROP TABLE IF EXISTS public.privacy_retention_records;
DROP TABLE IF EXISTS public.privacy_subject_requests;
DROP FUNCTION IF EXISTS dz23_private.privacy_subject_request_guard();

SET LOCAL search_path TO DEFAULT;
