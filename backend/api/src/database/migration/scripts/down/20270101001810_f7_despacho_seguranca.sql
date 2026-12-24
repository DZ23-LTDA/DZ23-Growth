-- Reversão de 20270101001810_f7_despacho_seguranca.sql (F7-FIX-SEG-K3): tira as colunas novas e devolve a conferência da reserva como era.
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; se a trilha já disser que algo veio de
-- uma conexão (apagar isso esconderia que foi a IA); e se houver reserva aberta com o resumo do pedido (sem ele, a repetição com outro conteúdo
-- passaria).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7segk3_down$
DECLARE
  v_trail bigint;
  v_open bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_DESPACHO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_DESPACHO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001810_f7_despacho_seguranca.sql  depois  COMMIT;';
  END IF;
  -- Ninguém grava enquanto se conta. O RLS forçado esconderia as linhas do migrador: o FORCE sai e volta aqui dentro.
  LOCK TABLE public.audit_trail, public.connection_daily_usage IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.audit_trail NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.connection_daily_usage NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT pg_catalog.count(*) INTO v_trail FROM public.audit_trail WHERE via_connection_id IS NOT NULL;
  SELECT pg_catalog.count(*) INTO v_open FROM public.connection_daily_usage WHERE request_hash IS NOT NULL AND status IN ('reservada', 'incerta');
  PERFORM pg_catalog.set_config('row_security', 'on', true);
  ALTER TABLE public.audit_trail FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.connection_daily_usage FORCE ROW LEVEL SECURITY;
  IF v_trail + v_open > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_DESPACHO_DOWN_COM_DADOS:trilha=%,reservas=%', v_trail, v_open
      USING HINT = 'A trilha diz o que veio de uma conexão, ou há reserva aberta com o resumo do pedido. Sem as colunas, isso se perde.';
  END IF;
END
$f7segk3_down$;

ALTER TABLE public.audit_trail DROP CONSTRAINT audit_trail_via_check;
ALTER TABLE public.audit_trail DROP COLUMN via_operation_id, DROP COLUMN via_function_key, DROP COLUMN via_client_name, DROP COLUMN via_connection_id;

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
  -- Incerta ainda pode ser esclarecida. Concluída e devolvida são finais: estorno não devolve limite.
  IF NOT (
    (OLD.status = 'reservada' AND NEW.status IN ('concluida', 'incerta', 'devolvida'))
    OR (OLD.status = 'incerta' AND NEW.status IN ('concluida', 'devolvida'))
  ) THEN
    RAISE EXCEPTION 'CONNECTION_USAGE_TRANSITION_INVALID' USING ERRCODE = '23514', DETAIL = 'Operação encerrada não muda.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER TABLE public.connection_daily_usage DROP CONSTRAINT connection_daily_usage_request_hash_check;
ALTER TABLE public.connection_daily_usage DROP COLUMN request_hash;

SET LOCAL search_path TO DEFAULT;
