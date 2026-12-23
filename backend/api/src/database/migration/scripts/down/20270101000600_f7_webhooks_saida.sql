-- Reversão de 20270101000600_f7_webhooks_saida.sql (F7-B5): tira as quatro tabelas, as duas funções e os dois índices, nada mais. O cadastro dos
-- destinos (workspace_records) fica como está. RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação
-- explícita; e se houver entrega gravada (perderia o histórico e, na volta, o que já saiu poderia sair de novo).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7b5_down$
DECLARE
  v_deliveries bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_WEBHOOKS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_WEBHOOKS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101000600_f7_webhooks_saida.sql  depois  COMMIT;';
  END IF;
  SELECT pg_catalog.count(*) INTO v_deliveries FROM public.webhook_deliveries;
  IF v_deliveries > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_WEBHOOKS_DOWN_COM_DADOS:entregas=%', v_deliveries
      USING HINT = 'Há entregas gravadas; a reversão perderia o histórico.';
  END IF;

  -- No mesmo bloco da guarda: rodado comando a comando, a recusa não deixa os DROP seguirem sozinhos.
  DROP FUNCTION dz23_private.webhook_purge(text, text, integer, integer);
  DROP FUNCTION dz23_private.webhook_worker_companies();
  DROP INDEX public.idx_inventory_stock_movements_webhooks;
  DROP INDEX public.idx_workspace_records_webhooks;
  DROP TABLE public.webhook_capture_state;
  DROP TABLE public.webhook_deliveries;
  DROP TABLE public.webhook_outbound_events;
  DROP TABLE public.webhook_endpoints;
END
$f7b5_down$;

SET LOCAL search_path TO DEFAULT;
