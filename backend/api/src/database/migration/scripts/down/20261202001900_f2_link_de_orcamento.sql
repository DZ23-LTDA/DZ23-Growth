-- Desfaz a 20261202001900_f2_link_de_orcamento.sql (F2-C9). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202001900_f2_link_de_orcamento.sql  COMMIT;
-- Depois apague a linha 20261202001900_f2_link_de_orcamento.sql de schema_migrations.
--
-- ATENÇÃO: os links públicos (todos param de abrir), as decisões registradas pelo link (nome, comentário
-- e data — a mudança de situação do orçamento e a trilha de auditoria ficam) e o registro dos e-mails
-- enviados saem junto. Exporte antes. DROP TABLE leva políticas, índices e o gatilho junto; ordem inversa
-- da criação.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_quote_link_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_QUOTE_LINK_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_quote_link_down$;

DROP FUNCTION IF EXISTS dz23_private.quote_share_link_scope(text);
DROP TABLE IF EXISTS public.quote_share_email_sends;
DROP TABLE IF EXISTS public.quote_share_links;
DROP FUNCTION IF EXISTS dz23_private.quote_share_link_guard();

SET LOCAL search_path TO DEFAULT;
