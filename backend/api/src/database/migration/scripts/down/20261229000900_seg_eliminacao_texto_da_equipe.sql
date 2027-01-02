-- Reversão manual da 20261229000900 (não roda no motor). Tira a função que elimina o texto antigo de conversa da equipe. Recusa se ela já eliminou
-- algum: a prova (privacy_purge_events) não pode sair, e o texto eliminado não volta. Antes: volte o código da API para a versão anterior.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_texto_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_TEXTO_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_purge_events AS e WHERE e.source = 'team_chat_text') THEN
    RAISE EXCEPTION 'DZ23_SEG_TEXTO_DOWN_DATA' USING HINT = 'Já houve eliminação por esta função e a prova dela fica. Corrija para a frente.';
  END IF;
END
$seg_texto_down$;

DROP FUNCTION dz23_private.privacy_purge_team_chat_texts(text, text, text, integer);
ALTER TABLE public.privacy_purge_events DROP CONSTRAINT privacy_purge_events_source_check;
ALTER TABLE public.privacy_purge_events ADD CONSTRAINT privacy_purge_events_source_check
  CHECK (source = ANY (ARRAY['privacy_retention_record', 'fin_statement_import', 'workspace_record']));

SET LOCAL search_path TO DEFAULT;
