-- Reversão de 20270101001840_f7_envios_para_fora.sql (F7-FILA-EXTERNA): devolve a guarda do limite à definição da 001820 e tira a fila com as quatro
-- funções. RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver envio gravado (um pedido que
-- ainda não saiu se perderia, e o que já saiu ficaria sem registro).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7envios_down$
DECLARE
  v_sends bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_ENVIOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_ENVIOS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001840_f7_envios_para_fora.sql  depois  COMMIT;';
  END IF;
  -- Ninguém põe envio na fila entre a conta e a retirada.
  LOCK TABLE public.outside_sends IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_sends FROM public.outside_sends;
  IF v_sends > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_ENVIOS_DOWN_COM_DADOS:envios=%', v_sends
      USING HINT = 'Há envios gravados; a reversão perderia pedidos e histórico.';
  END IF;

  -- No mesmo bloco da guarda: rodado comando a comando, a recusa não deixa o resto seguir sozinho.
  EXECUTE $restore$
CREATE OR REPLACE FUNCTION dz23_private.connection_daily_usage_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'reservada' THEN
      RAISE EXCEPTION 'CONNECTION_USAGE_START_INVALID' USING ERRCODE = '23514', DETAIL = 'A operação começa reservada.';
    END IF;
    RETURN NEW;
  END IF;
  -- Incerta ainda pode ser esclarecida, e devolvida que a rota confirmou depois conta. Concluída é final: estorno não devolve limite.
  IF NOT (
    (OLD.status = 'reservada' AND NEW.status IN ('concluida', 'incerta', 'devolvida'))
    OR (OLD.status = 'incerta' AND NEW.status IN ('concluida', 'devolvida'))
    OR (OLD.status = 'devolvida' AND NEW.status = 'concluida')
  ) THEN
    RAISE EXCEPTION 'CONNECTION_USAGE_TRANSITION_INVALID' USING ERRCODE = '23514', DETAIL = 'Operação encerrada não muda.';
  END IF;
  -- A quantidade real só entra com a conclusão, e só para mais. Quem não contava nota, mensagem ou exclusão continua sem contar.
  IF (NEW.items, NEW.invoices, NEW.messages, NEW.deletions) IS DISTINCT FROM (OLD.items, OLD.invoices, OLD.messages, OLD.deletions)
     AND (NEW.status <> 'concluida' OR NEW.items < OLD.items
       OR NEW.invoices < OLD.invoices OR (OLD.invoices = 0 AND NEW.invoices <> 0)
       OR NEW.messages < OLD.messages OR (OLD.messages = 0 AND NEW.messages <> 0)
       OR NEW.deletions < OLD.deletions OR (OLD.deletions = 0 AND NEW.deletions <> 0)) THEN
    RAISE EXCEPTION 'CONNECTION_USAGE_COUNT_INVALID' USING ERRCODE = '23514', DETAIL = 'A quantidade só aumenta, e só quando a operação termina.';
  END IF;
  RETURN NEW;
END;
$guard$;
$restore$;
  DROP FUNCTION dz23_private.outside_send_purge(integer, integer);
  DROP FUNCTION dz23_private.outside_send_finish(uuid, uuid, text, text, integer);
  DROP FUNCTION dz23_private.outside_send_claim(uuid, text[]);
  DROP FUNCTION dz23_private.outside_operation_returned(text, text, uuid);
  DROP TABLE public.outside_sends;
END
$f7envios_down$;

SET LOCAL search_path TO DEFAULT;
