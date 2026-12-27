-- Desfaz a 20261229000220_seg_apagamento_por_etapas.sql (SEG-13). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261229000220_seg_apagamento_por_etapas.sql  COMMIT;
-- Depois apague a linha 20261229000220_seg_apagamento_por_etapas.sql de schema_migrations e volte o código de
-- privacy/subject-requests/. Recusa se houver apagamento incompleto ou dúvida sem decisão: é a única lista do
-- que ainda falta apagar.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.seg_down_xid', pg_catalog.txid_current()::text, true);
DO $segerase_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_APAGAMENTO_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.seg_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_SEG_APAGAMENTO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita: BEGIN;  depois  \i down/20261229000220_seg_apagamento_por_etapas.sql  depois  COMMIT;';
  END IF;
  -- A trava precisa ver as linhas de todas as empresas.
  LOCK TABLE public.privacy_erase_jobs, public.privacy_erase_doubts IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.privacy_erase_doubts NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.privacy_erase_jobs NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  IF EXISTS (SELECT 1 FROM public.privacy_erase_jobs WHERE status = 'incompleto') OR EXISTS (SELECT 1 FROM public.privacy_erase_doubts WHERE decision IS NULL) THEN
    RAISE EXCEPTION 'DZ23_SEG_APAGAMENTO_DOWN_COM_PENDENCIA' USING HINT = 'Decida as dúvidas dos pedidos e espere a rotina concluir os apagamentos incompletos.';
  END IF;
  SET LOCAL row_security TO DEFAULT;
  DROP INDEX public.inbox_messages_provider_message_idx;
  DROP TABLE public.privacy_erase_doubts;
  DROP TABLE public.privacy_erase_jobs;
END
$segerase_down$;

SET LOCAL search_path TO DEFAULT;
