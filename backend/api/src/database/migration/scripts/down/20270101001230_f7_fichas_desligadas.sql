-- Reversão de 20270101001230_f7_fichas_desligadas.sql (F7-FIX-K4C): apaga as duas funções e a tabela. RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora
-- de transação explícita; e se houver ficha desligada (apagar o registro a ligaria de novo): religue antes, com dz23_private.function_card_reopen.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7fixk4c_down$
DECLARE
  v_open bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_FICHAS_DESLIGADAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_FICHAS_DESLIGADAS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001230_f7_fichas_desligadas.sql  depois  COMMIT;';
  END IF;
  -- Ninguém desliga ficha enquanto se conta. A política do dz23_migrator mostra todas as linhas.
  LOCK TABLE public.function_card_incidents IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_open FROM public.function_card_incidents WHERE resolved_at IS NULL;
  IF v_open > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_FICHAS_DESLIGADAS_DOWN_COM_DADOS:abertas=%', v_open
      USING HINT = 'Há ficha desligada. Sem a tabela, ela voltaria a ser usada.';
  END IF;

  DROP FUNCTION dz23_private.function_card_reopen(text, text, text);
  DROP FUNCTION dz23_private.function_card_state(text, text);
  DROP TABLE public.function_card_incidents;
END
$f7fixk4c_down$;

SET LOCAL search_path TO DEFAULT;
