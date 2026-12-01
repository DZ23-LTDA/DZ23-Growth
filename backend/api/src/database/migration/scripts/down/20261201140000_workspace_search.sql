-- Desfaz a 20261201140000_workspace_search.sql (F1-G1). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261201140000_workspace_search.sql  COMMIT;
-- Depois apague a linha 20261201140000_workspace_search.sql de schema_migrations.
--
-- search_text é só derivado (recalculável a qualquer momento a partir de data, provider_response e do
-- contato): tirar a coluna não perde dado de negócio. As extensões pg_trgm e unaccent FICAM: podem ter
-- outros usos, e tirá-las não é necessário para voltar ao estado anterior.
-- DROP COLUMN leva junto o índice da coluna; os gatilhos saem antes das funções que eles chamam.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $workspace_search_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEARCH_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$workspace_search_down_role$;

DROP TRIGGER trg_inbox_contacts_search_text ON public.inbox_contacts;
DROP TRIGGER trg_inbox_conversations_search_text ON public.inbox_conversations;
DROP TRIGGER trg_fiscal_documents_search_text ON public.fiscal_documents;
DROP TRIGGER trg_workspace_records_search_text ON public.workspace_records;

DROP INDEX public.idx_inbox_conversations_search_text;
DROP INDEX public.idx_fiscal_documents_search_text;
DROP INDEX public.idx_workspace_records_search_text;

ALTER TABLE public.inbox_conversations DROP COLUMN search_text;
ALTER TABLE public.fiscal_documents DROP COLUMN search_text;
ALTER TABLE public.workspace_records DROP COLUMN search_text;

DROP FUNCTION dz23_private.refresh_inbox_contact_search_text();
DROP FUNCTION dz23_private.set_inbox_conversation_search_text();
DROP FUNCTION dz23_private.set_fiscal_document_search_text();
DROP FUNCTION dz23_private.set_workspace_record_search_text();
DROP FUNCTION dz23_private.inbox_conversation_search_text(text, text, uuid, text);
DROP FUNCTION dz23_private.fiscal_document_search_text(text, jsonb);
DROP FUNCTION dz23_private.workspace_record_search_text(jsonb);
DROP FUNCTION dz23_private.search_compact(text);
DROP FUNCTION dz23_private.search_normalize(text);

SET LOCAL search_path TO DEFAULT;
