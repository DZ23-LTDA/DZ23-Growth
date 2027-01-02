-- Reversão de 20261228000310_r27_base_da_comissao.sql (R27-B6, D3).
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se alguma comissão tiver saído do
-- valor sem CBS e IBS (sem a coluna, ninguém saberia por que a base é menor que o preço).
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.r27_down_xid', pg_catalog.txid_current()::text, true);
DO $r27d3_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_BASE_DA_COMISSAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.r27_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_R27_BASE_DA_COMISSAO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000310_r27_base_da_comissao.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.commission_entries IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_count FROM public.commission_entries WHERE tax_base <> 'combinado';
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_R27_BASE_DA_COMISSAO_DOWN_COM_DADOS:%', v_count
      USING HINT = 'Há comissão calculada sobre o valor sem CBS e IBS. Nada foi desfeito.';
  END IF;
END
$r27d3_down$;
ALTER TABLE public.commission_entries DROP CONSTRAINT commission_entries_tax_base_check, DROP COLUMN tax_base;
SET LOCAL search_path TO DEFAULT;
