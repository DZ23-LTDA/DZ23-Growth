-- Desfaz a 20261229000200_seg_atividade_de_conversa_apagada.sql (SEG-13). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261229000200_seg_atividade_de_conversa_apagada.sql  COMMIT;
-- Depois apague a linha 20261229000200_seg_atividade_de_conversa_apagada.sql de schema_migrations e volte o código de
-- privacy/subject-requests/. Nenhum dado muda (o que já foi limpo continua limpo).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.seg_down_xid', pg_catalog.txid_current()::text, true);
DO $segatv_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_ATIVIDADE_CONVERSA_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.seg_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_SEG_ATIVIDADE_CONVERSA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita: BEGIN;  depois  \i down/20261229000200_seg_atividade_de_conversa_apagada.sql  depois  COMMIT;';
  END IF;
  DROP FUNCTION dz23_private.privacy_purge_conversation_activity(text, text, uuid[]);
END
$segatv_down$;

SET LOCAL search_path TO DEFAULT;
