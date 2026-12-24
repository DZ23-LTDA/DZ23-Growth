-- Reversão de 20270101001200_f7_conexoes_permissoes.sql (F7-K2): apaga as três tabelas, a conferência e a unicidade que a up criou. RECUSA
-- antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se já houver escolha, limite ou reserva
-- gravada (sem elas, some o que a pessoa autorizou e o que já foi gasto no dia).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7k2_down$
DECLARE
  v_settings bigint;
  v_permissions bigint;
  v_usage bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_CONEXOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_CONEXOES_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001200_f7_conexoes_permissoes.sql  depois  COMMIT;';
  END IF;
  -- Ninguém grava enquanto se conta. O RLS forçado esconderia as linhas do migrador: o FORCE sai e volta aqui dentro.
  LOCK TABLE public.connection_company_settings, public.connection_permissions, public.connection_daily_usage IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.connection_company_settings NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.connection_permissions NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.connection_daily_usage NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT pg_catalog.count(*) INTO v_settings FROM public.connection_company_settings;
  SELECT pg_catalog.count(*) INTO v_permissions FROM public.connection_permissions;
  SELECT pg_catalog.count(*) INTO v_usage FROM public.connection_daily_usage;
  PERFORM pg_catalog.set_config('row_security', 'on', true);
  ALTER TABLE public.connection_company_settings FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.connection_permissions FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.connection_daily_usage FORCE ROW LEVEL SECURITY;
  IF v_settings + v_permissions + v_usage > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_CONEXOES_DOWN_COM_DADOS:empresas=%,conexoes=%,reservas=%', v_settings, v_permissions, v_usage
      USING HINT = 'Há escolha, limite ou reserva gravada; sem ela, some o que a pessoa autorizou e o que já foi gasto.';
  END IF;
END
$f7k2_down$;

DROP TABLE public.connection_daily_usage;
DROP TABLE public.connection_permissions;
DROP TABLE public.connection_company_settings;
DROP FUNCTION dz23_private.connection_daily_usage_guard();
ALTER TABLE public.developer_api_keys DROP CONSTRAINT developer_api_keys_tenant_company_id_key;

SET LOCAL search_path TO DEFAULT;
