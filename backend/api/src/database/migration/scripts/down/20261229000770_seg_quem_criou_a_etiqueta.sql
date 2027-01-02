-- Reversão manual da 20261229000770 (não roda no motor). Volte antes o código da API.
-- Recusa se alguma etiqueta já guarda quem a criou: a coluna sai e isso se perderia. As etiquetas ficam.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $inbox_label_author_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_INBOX_LABEL_AUTHOR_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$inbox_label_author_down$;

LOCK TABLE public.inbox_labels IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.inbox_labels NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $inbox_label_author_data$
BEGIN
  IF EXISTS (SELECT 1 FROM public.inbox_labels AS l WHERE l.created_by IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_SEG_INBOX_LABEL_AUTHOR_DOWN_DATA' USING HINT = 'Há etiqueta com quem a criou. Corrija para a frente.';
  END IF;
END
$inbox_label_author_data$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.inbox_labels FORCE ROW LEVEL SECURITY;

ALTER TABLE public.inbox_labels DROP COLUMN created_by;
SET LOCAL search_path TO DEFAULT;
