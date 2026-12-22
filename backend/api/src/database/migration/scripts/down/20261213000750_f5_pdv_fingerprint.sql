-- Reversão de 20261213000750_f5_pdv_fingerprint.sql (F5-D3): tira a impressão digital da venda, o terminal da venda e os campos
-- de linha (divergência de preço, pendência de estoque, lote). RECUSA antes de mudar qualquer coisa se alguma venda já tiver
-- impressão digital, divergência de preço, pendência de estoque ou lote gravados (apagar perderia a prova da idempotência e do que
-- saiu do estoque). O terminal da venda é derivado do turno (`pos_cash_registers.terminal_id`): sai sem recusa.
--
-- Padrão F5 (FIX-F5-O3, M2): a marca da transação, a guarda e TODAS as mudanças estão no MESMO bloco DO. Se a guarda recusa, nada
-- mais roda — em transação explícita, com `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel
-- ANTES da transação (quem não é migrador recebe a mensagem do papel).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5d3_down$
DECLARE
  v_fingerprints bigint;
  v_lines bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_FINGERPRINT_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_FINGERPRINT_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000750_f5_pdv_fingerprint.sql  depois  COMMIT;';
  END IF;

  -- As tabelas do PDV têm FORCE ROW LEVEL SECURITY (a política vale para o dono): a contagem desliga o FORCE só nesta transação.
  ALTER TABLE public.pos_finalize_idempotency NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.pos_sale_items NO FORCE ROW LEVEL SECURITY;
  SELECT pg_catalog.count(*) INTO v_fingerprints FROM public.pos_finalize_idempotency WHERE fingerprint IS NOT NULL;
  SELECT pg_catalog.count(*) INTO v_lines FROM public.pos_sale_items
   WHERE price_divergence_cents IS NOT NULL OR stock_pending OR lot_id IS NOT NULL;
  ALTER TABLE public.pos_finalize_idempotency FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.pos_sale_items FORCE ROW LEVEL SECURITY;
  IF v_fingerprints > 0 OR v_lines > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_PDV_FINGERPRINT_DOWN_COM_VENDAS_V2:%', pg_catalog.format('impressões=%s linhas=%s', v_fingerprints, v_lines)
      USING HINT = 'Há vendas do PDV v2 gravadas (impressão digital, divergência de preço, pendência de estoque ou lote); a reversão apagaria a prova.';
  END IF;

  ALTER TABLE public.pos_sale_items DROP CONSTRAINT IF EXISTS pos_sale_items_lot_fkey;
  ALTER TABLE public.pos_sale_items DROP COLUMN IF EXISTS lot_id;
  ALTER TABLE public.pos_sale_items DROP COLUMN IF EXISTS stock_pending;
  ALTER TABLE public.pos_sale_items DROP CONSTRAINT IF EXISTS pos_sale_items_price_divergence_check;
  ALTER TABLE public.pos_sale_items DROP COLUMN IF EXISTS price_divergence_cents;
  ALTER TABLE public.pos_sales DROP CONSTRAINT IF EXISTS pos_sales_terminal_fkey;
  ALTER TABLE public.pos_sales DROP COLUMN IF EXISTS terminal_id;
  COMMENT ON COLUMN public.pos_sales.register_id IS NULL;
  ALTER TABLE public.pos_finalize_idempotency DROP CONSTRAINT IF EXISTS pos_finalize_idempotency_fingerprint_check;
  ALTER TABLE public.pos_finalize_idempotency DROP COLUMN IF EXISTS fingerprint;
END
$f5d3_down$;

SET LOCAL search_path TO DEFAULT;
