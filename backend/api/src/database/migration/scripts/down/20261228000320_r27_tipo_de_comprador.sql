-- Reversão de 20261228000320_r27_tipo_de_comprador.sql (R27-B6, P9).
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se alguém já respondeu o tipo de
-- comprador de algum cliente (sem a coluna, a resposta se perderia).
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.r27_down_xid', pg_catalog.txid_current()::text, true);
DO $r27p9_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_TIPO_DE_COMPRADOR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.r27_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_R27_TIPO_DE_COMPRADOR_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000320_r27_tipo_de_comprador.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.parties IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_count FROM public.parties WHERE buyer_type IS NOT NULL;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_R27_TIPO_DE_COMPRADOR_DOWN_COM_DADOS:%', v_count
      USING HINT = 'Há cliente com o tipo de comprador respondido. Nada foi desfeito.';
  END IF;
END
$r27p9_down$;
ALTER TABLE public.parties DROP CONSTRAINT parties_buyer_type_check, DROP COLUMN buyer_type;
SET LOCAL search_path TO DEFAULT;
