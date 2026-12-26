-- Desfaz a 20261229000100_seg_email_comprovado_na_credencial.sql (SEG-13). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261229000100_seg_email_comprovado_na_credencial.sql  COMMIT;
-- Depois apague a linha 20261229000100_seg_email_comprovado_na_credencial.sql de schema_migrations e volte o código de auth/.
--
-- Perde quais contas ainda não comprovaram o e-mail. Não traz de volta as chaves de acesso retiradas nem as sessões encerradas pela ida:
-- a pessoa entra de novo e cadastra a chave outra vez. Nenhuma senha ou conta muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.seg_down_xid', pg_catalog.txid_current()::text, true);
DO $segev_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_EMAIL_COMPROVADO_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.seg_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_SEG_EMAIL_COMPROVADO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita: BEGIN;  depois  \i down/20261229000100_seg_email_comprovado_na_credencial.sql  depois  COMMIT;';
  END IF;
  ALTER TABLE public.user_credentials DROP COLUMN email_verified;
END
$segev_down$;

SET LOCAL search_path TO DEFAULT;
