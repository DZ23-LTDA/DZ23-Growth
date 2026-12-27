-- Reversão de 20270101001820_f7_origem_trilhas.sql (F7-FIX-SEG-2): tira a origem das trilhas do atendimento, do fiscal e do OAuth e volta a
-- contagem do limite a ser fixa. RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se uma
-- dessas trilhas já disser que algo veio de uma conexão (apagar isso esconderia que foi a IA).
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7seg2_down$
DECLARE
  v_name text;
  v_rows bigint;
  v_total bigint := 0;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_ORIGEM_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_ORIGEM_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001820_f7_origem_trilhas.sql  depois  COMMIT;';
  END IF;
  -- Ninguém grava enquanto se conta. O RLS forçado esconderia as linhas do migrador: o FORCE sai e volta aqui dentro.
  LOCK TABLE public.audit_trail, public.inbox_audit_events, public.fiscal_audit_events, public.oauth_audit_events IN ACCESS EXCLUSIVE MODE;
  FOREACH v_name IN ARRAY ARRAY['inbox_audit_events', 'fiscal_audit_events', 'oauth_audit_events'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', v_name);
    PERFORM pg_catalog.set_config('row_security', 'off', true);
    EXECUTE pg_catalog.format('SELECT pg_catalog.count(*) FROM public.%I WHERE via_connection_id IS NOT NULL', v_name) INTO v_rows;
    PERFORM pg_catalog.set_config('row_security', 'on', true);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_name);
    v_total := v_total + v_rows;
  END LOOP;
  IF v_total > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_ORIGEM_DOWN_COM_DADOS:trilhas=%', v_total
      USING HINT = 'Há evento que diz ter vindo de uma conexão. Sem as colunas, isso se perde.';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['inbox_audit_events', 'fiscal_audit_events', 'oauth_audit_events'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I DROP CONSTRAINT %I', v_name, v_name || '_via_check');
    EXECUTE pg_catalog.format('ALTER TABLE public.%I DROP COLUMN via_operation_id, DROP COLUMN via_function_key, DROP COLUMN via_client_name, DROP COLUMN via_connection_id', v_name);
  END LOOP;

ALTER TABLE public.audit_trail
  ALTER COLUMN via_connection_id DROP DEFAULT,
  ALTER COLUMN via_client_name DROP DEFAULT,
  ALTER COLUMN via_function_key DROP DEFAULT,
  ALTER COLUMN via_operation_id DROP DEFAULT;

REVOKE UPDATE (items, invoices, messages, deletions) ON public.connection_daily_usage FROM dz23_app;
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
  RETURN NEW;
END;
$guard$;
END
$f7seg2_down$;

SET LOCAL search_path TO DEFAULT;
