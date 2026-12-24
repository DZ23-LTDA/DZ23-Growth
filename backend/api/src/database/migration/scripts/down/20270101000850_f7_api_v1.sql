-- Reversão de 20270101000850_f7_api_v1.sql (F7-C2): tira a marca de empresa de teste, a tabela de idempotência e as funções da up, e
-- devolve a lista de ações da trilha do OAuth. RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de
-- transação explícita; e se houver empresa marcada, chave de idempotência guardada ou registro "acesso_recusado" na trilha.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7c2_down$
DECLARE
  v_name text;
  v_test bigint;
  v_keys bigint;
  v_trail bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_API_V1_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_API_V1_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101000850_f7_api_v1.sql  depois  COMMIT;';
  END IF;
  -- Ninguém grava enquanto se conta. O RLS forçado esconderia as linhas do migrador: o FORCE sai e volta aqui dentro.
  LOCK TABLE public.companies, public.public_api_idempotency_keys, public.oauth_audit_events IN ACCESS EXCLUSIVE MODE;
  FOREACH v_name IN ARRAY ARRAY['companies', 'public_api_idempotency_keys', 'oauth_audit_events'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', v_name);
  END LOOP;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT pg_catalog.count(*) INTO v_test FROM public.companies WHERE is_test;
  SELECT pg_catalog.count(*) INTO v_keys FROM public.public_api_idempotency_keys;
  SELECT pg_catalog.count(*) INTO v_trail FROM public.oauth_audit_events WHERE action = 'acesso_recusado';
  PERFORM pg_catalog.set_config('row_security', 'on', true);
  FOREACH v_name IN ARRAY ARRAY['companies', 'public_api_idempotency_keys', 'oauth_audit_events'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_name);
  END LOOP;
  IF v_test + v_keys + v_trail > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_API_V1_DOWN_COM_DADOS:empresas_de_teste=%,chaves=%,trilha=%', v_test, v_keys, v_trail
      USING HINT = 'Sem a marca, a empresa de teste passaria por empresa de verdade; sem as chaves, um pedido repetido poderia gravar de novo.';
  END IF;
END
$f7c2_down$;

ALTER TABLE public.oauth_audit_events DROP CONSTRAINT oauth_audit_events_action_check;
ALTER TABLE public.oauth_audit_events ADD CONSTRAINT oauth_audit_events_action_check CHECK (action = ANY (ARRAY['cliente_cadastrado'::text, 'cliente_desativado'::text, 'autorizacao_concedida'::text, 'codigo_trocado'::text,
      'codigo_recusado'::text, 'token_renovado'::text, 'renovacao_recusada'::text, 'token_revogado'::text, 'familia_revogada'::text]));

DROP FUNCTION dz23_private.public_api_purge_idempotency(text, text, integer);
DROP TABLE public.public_api_idempotency_keys;
DROP FUNCTION dz23_private.public_api_idempotency_guard();
DROP TRIGGER trg_companies_test_mark ON public.companies;
DROP FUNCTION dz23_private.company_test_mark_guard();
ALTER TABLE public.companies DROP COLUMN is_test;

SET LOCAL search_path TO DEFAULT;
