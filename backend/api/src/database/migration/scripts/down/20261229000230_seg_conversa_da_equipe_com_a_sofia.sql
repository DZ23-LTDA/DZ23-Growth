-- Desfaz a 20261229000230_seg_conversa_da_equipe_com_a_sofia.sql (SEG-13). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261229000230_seg_conversa_da_equipe_com_a_sofia.sql  COMMIT;
-- Depois apague a linha 20261229000230_seg_conversa_da_equipe_com_a_sofia.sql de schema_migrations. Os textos voltam para as
-- tarefas e para a fila (o que foi escrito depois nelas prevalece). ATENÇÃO: conversas e tarefas da equipe com a Sofia voltam a
-- aparecer nas listas da empresa; combine com quem responde pela privacidade antes de rodar.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.seg_down_xid', pg_catalog.txid_current()::text, true);
DO $segchat_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_CONVERSA_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.seg_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_SEG_CONVERSA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita: BEGIN;  depois  \i down/20261229000230_seg_conversa_da_equipe_com_a_sofia.sql  depois  COMMIT;';
  END IF;

  DROP POLICY workspace_records_team_only ON public.workspace_records;
  DROP POLICY inbox_messages_team_only ON public.inbox_messages;
  DROP POLICY inbox_conversations_team_only ON public.inbox_conversations;
  DROP POLICY inbox_contacts_team_only ON public.inbox_contacts;

  -- Os textos voltam para todas as empresas: sem o recorte da empresa e, se sobrar política no caminho, com erro.
  LOCK TABLE public.workspace_records, public.sofia_human_queue, dz23_private.seg_team_chat_texts IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.workspace_records NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.sofia_human_queue NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE dz23_private.seg_team_chat_texts NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;
  UPDATE public.workspace_records AS w
     SET data = t.texts || w.data
    FROM dz23_private.seg_team_chat_texts AS t
   WHERE t.source = 'workspace_records' AND t.source_id = w.id;
  SET CONSTRAINTS ALL IMMEDIATE;
  ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;
  UPDATE public.sofia_human_queue AS q
     SET message_text = t.texts ->> 'message_text'
    FROM dz23_private.seg_team_chat_texts AS t
   WHERE t.source = 'sofia_human_queue' AND t.source_id = q.id AND q.message_text IS NULL;

  SET LOCAL row_security TO DEFAULT;
  ALTER TABLE public.workspace_records FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.sofia_human_queue FORCE ROW LEVEL SECURITY;
  DROP TABLE dz23_private.seg_team_chat_texts;
  ALTER TABLE public.inbox_messages DROP COLUMN private_to;
  ALTER TABLE public.inbox_conversations DROP COLUMN private_to;
  ALTER TABLE public.inbox_contacts DROP COLUMN private_to;
END
$segchat_down$;

SET LOCAL search_path TO DEFAULT;
