-- Reversão de 20261213001000_f5_sincronizacao_offline.sql (F5-D6): tira os aparelhos do PDV, as vendas offline recebidas e a data
-- real da venda offline (pos_sales.sold_at). RECUSA antes de mudar qualquer coisa se houver aparelho registrado, venda offline
-- recebida ou venda com sold_at (apagar perderia a prova do que chegou sem internet, inclusive as recusadas guardadas).
--
-- Padrão F5 (FIX-F5-O3, M2): a marca da transação, a guarda e TODAS as mudanças estão no MESMO bloco DO. Se a guarda recusa, nada
-- mais roda — em transação explícita, com `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel
-- ANTES da transação (quem não é migrador recebe a mensagem do papel).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5d6_down$
DECLARE
  v_devices bigint := 0;
  v_offline bigint := 0;
  v_sold bigint := 0;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213001000_f5_sincronizacao_offline.sql  depois  COMMIT;';
  END IF;

  -- A política do dono (dz23_migrator) vê tudo nas tabelas novas; pos_sales tem FORCE com política sem papel: a contagem desliga
  -- o FORCE só nesta transação e liga de novo.
  IF pg_catalog.to_regclass('public.pos_devices') IS NOT NULL THEN
    SELECT pg_catalog.count(*) INTO v_devices FROM public.pos_devices;
  END IF;
  IF pg_catalog.to_regclass('public.pos_offline_sales') IS NOT NULL THEN
    SELECT pg_catalog.count(*) INTO v_offline FROM public.pos_offline_sales;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS attribute
              WHERE attribute.attrelid = 'public.pos_sales'::pg_catalog.regclass AND attribute.attname = 'sold_at' AND NOT attribute.attisdropped) THEN
    ALTER TABLE public.pos_sales NO FORCE ROW LEVEL SECURITY;
    EXECUTE 'SELECT pg_catalog.count(*) FROM public.pos_sales WHERE sold_at IS NOT NULL' INTO v_sold;
    ALTER TABLE public.pos_sales FORCE ROW LEVEL SECURITY;
  END IF;
  IF v_devices > 0 OR v_offline > 0 OR v_sold > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_DOWN_COM_DADOS:%', pg_catalog.format('aparelhos=%s vendas_offline=%s vendas_com_sold_at=%s', v_devices, v_offline, v_sold)
      USING HINT = 'Há aparelhos ou vendas feitas sem internet gravados; a reversão apagaria a prova do que chegou da fila.';
  END IF;

  DROP TABLE IF EXISTS public.pos_offline_sales;
  DROP TABLE IF EXISTS public.pos_devices;
  DROP FUNCTION IF EXISTS dz23_private.f5_pos_offline_sales_guard();
  DROP FUNCTION IF EXISTS dz23_private.f5_pos_offline_sales_no_delete();
  DROP FUNCTION IF EXISTS dz23_private.f5_pos_devices_scope();
  DROP FUNCTION IF EXISTS dz23_private.f5_pos_devices_no_delete();
  ALTER TABLE public.pos_sales DROP COLUMN IF EXISTS sold_at;
END
$f5d6_down$;

SET LOCAL search_path TO DEFAULT;
