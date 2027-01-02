-- Migração para a frente, na transação do motor. Não altera dado.
--
-- public.inbox_labels.created_by: quem criou a etiqueta, como já é nas respostas prontas. Com "só os seus" em conversas, a pessoa usa todas
--   as etiquetas da empresa e muda ou apaga as que criou. Etiqueta antiga fica nula: é da empresa.
-- Mesma tabela, mesmas políticas e mesmos privilégios. Coluna nula e sem valor padrão: não reescreve a tabela, e a versão anterior da API
-- continua gravando sem ela.
--
-- Reversão manual: scripts/down/20261229000770_seg_quem_criou_a_etiqueta.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $inbox_label_author$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_INBOX_LABEL_AUTHOR_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$inbox_label_author$;

ALTER TABLE public.inbox_labels ADD COLUMN created_by text;
COMMENT ON COLUMN public.inbox_labels.created_by IS 'Quem criou a etiqueta; nulo nas anteriores a esta coluna (são da empresa).';
SET LOCAL search_path TO DEFAULT;
