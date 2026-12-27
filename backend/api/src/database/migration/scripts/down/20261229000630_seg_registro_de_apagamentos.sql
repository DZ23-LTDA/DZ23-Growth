-- Reversão manual da 20261229000630 (não roda no motor). Tira o registro de apagamentos. Recusa se ele já guarda algum: sem o registro, uma cópia
-- restaurada traria de volta o que foi apagado.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_apagamentos_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_APAGAMENTOS_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM dz23_private.privacy_erasures) THEN
    RAISE EXCEPTION 'DZ23_SEG_APAGAMENTOS_DOWN_DATA' USING HINT = 'O registro já tem apagamentos e não pode sair. Corrija para a frente.';
  END IF;
END
$seg_apagamentos_down$;

DROP TRIGGER trg_parties_note_erasure ON public.parties;
DROP TRIGGER trg_sofia_response_evaluations_note_erasure ON public.sofia_response_evaluations;
DROP TRIGGER trg_sofia_human_queue_note_erasure ON public.sofia_human_queue;
DROP TRIGGER trg_sofia_conversation_log_note_erasure ON public.sofia_conversation_log;
DROP TRIGGER trg_inbox_conversations_note_erasure ON public.inbox_conversations;
DROP TRIGGER trg_tenant_assets_note_name_erasure ON public.tenant_assets;
DROP TRIGGER trg_tenant_assets_note_erasure ON public.tenant_assets;
DROP TRIGGER trg_tenant_documents_note_erasure ON public.tenant_documents;
DROP TRIGGER trg_workspace_records_note_content_erasure ON public.workspace_records;
DROP TRIGGER trg_workspace_records_note_erasure ON public.workspace_records;
DROP FUNCTION dz23_private.note_privacy_erasure();
DROP TABLE dz23_private.privacy_erasures;

SET LOCAL search_path TO DEFAULT;
