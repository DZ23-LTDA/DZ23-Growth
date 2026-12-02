-- Desfaz a 20261202001100_f2_vinculos_venda_receber.sql (F2-C5). NÃO é aplicado pelo motor (o motor
-- só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202001100_f2_vinculos_venda_receber.sql  COMMIT;
-- Depois apague a linha 20261202001100_f2_vinculos_venda_receber.sql de schema_migrations.
--
-- Só desfaz com a tabela VAZIA: com qualquer vínculo gravado, recusa
-- (DZ23_SALES_RECEIVABLE_LINKS_NOT_EMPTY) e nada muda — apagar perderia a ligação venda ↔ título e a
-- idempotência do efeito (a venda poderia gerar a conta a receber de novo). Os títulos em `finance`
-- não são tocados. DROP TABLE leva junto políticas, índices e o gatilho; a função sai depois.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_vinculos_receber_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_VINCULOS_RECEBER_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales_receivable_links) THEN
    RAISE EXCEPTION 'DZ23_SALES_RECEIVABLE_LINKS_NOT_EMPTY'
      USING HINT = 'Há vendas ligadas a contas a receber; desfazer perderia o vínculo e a idempotência do efeito.';
  END IF;
END
$f2_vinculos_receber_down$;

DROP TABLE public.sales_receivable_links;
DROP FUNCTION dz23_private.sales_receivable_link_guard();

SET LOCAL search_path TO DEFAULT;
