-- Reversão de 20270101000800_f7_cobranca_na_fila.sql (F7-B7): devolve a guarda do despacho ao texto da F3 e tira a coluna, a chave, o
-- índice e a função que a up criou. RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação
-- explícita; e se já houver cobrança ligada a uma mensagem da fila (a ligação é o que impede repetir o envio).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7b7_down$
DECLARE
  v_linked bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_COBRANCA_NA_FILA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_COBRANCA_NA_FILA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101000800_f7_cobranca_na_fila.sql  depois  COMMIT;';
  END IF;
  -- Ninguém enfileira cobrança enquanto se conta. O RLS forçado esconderia as linhas do migrador: o FORCE sai e volta aqui dentro.
  LOCK TABLE public.fin_dunning_dispatches IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.fin_dunning_dispatches NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT pg_catalog.count(*) INTO v_linked FROM public.fin_dunning_dispatches WHERE inbox_message_id IS NOT NULL;
  PERFORM pg_catalog.set_config('row_security', 'on', true);
  ALTER TABLE public.fin_dunning_dispatches FORCE ROW LEVEL SECURITY;
  IF v_linked > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_COBRANCA_NA_FILA_DOWN_COM_DADOS:despachos=%', v_linked
      USING HINT = 'Há cobrança ligada a mensagem da fila; sem a ligação, ela poderia ser enviada de novo.';
  END IF;
END
$f7b7_down$;

CREATE OR REPLACE FUNCTION dz23_private.fin_dunning_dispatch_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'enviando' OR NEW.provider_message_id IS NOT NULL OR NEW.finished_at IS NOT NULL THEN
      RAISE EXCEPTION 'DUNNING_DISPATCH_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_DISPATCH_STATUS_INVALID',
        DETAIL = 'O despacho nasce enviando.';
    END IF;
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.party_id IS DISTINCT FROM OLD.party_id OR NEW.channel IS DISTINCT FROM OLD.channel OR NEW.local_date IS DISTINCT FROM OLD.local_date
     OR NEW.provider IS DISTINCT FROM OLD.provider OR NEW.attempted_at IS DISTINCT FROM OLD.attempted_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'DUNNING_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DUNNING_KEY_IMMUTABLE',
      DETAIL = 'O despacho não muda de cliente, canal, dia nem provedor.';
  END IF;
  IF OLD.status <> 'enviando' OR NEW.status <> ALL (ARRAY['enviada', 'falhou', 'incerta']) THEN
    RAISE EXCEPTION 'DUNNING_DISPATCH_FINAL' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_DISPATCH_FINAL',
      DETAIL = pg_catalog.format('O despacho não passa de %s para %s.', OLD.status, NEW.status);
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;

DROP FUNCTION public.list_due_omnichannel_outbox_scopes(integer);
DROP INDEX public.uq_fin_dunning_dispatches_inbox_message;
ALTER TABLE public.fin_dunning_dispatches DROP CONSTRAINT fin_dunning_dispatches_inbox_message_fk;
ALTER TABLE public.fin_dunning_dispatches DROP CONSTRAINT fin_dunning_dispatches_inbox_message_check;
ALTER TABLE public.fin_dunning_dispatches DROP COLUMN inbox_message_id;

SET LOCAL search_path TO DEFAULT;
