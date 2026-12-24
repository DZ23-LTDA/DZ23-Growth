-- Reversão de 20270101001000_f7_extracoes.sql (F7-C4): apaga a tabela e a conferência que a up criou. RECUSA antes de mudar qualquer
-- coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se já houver leitura gravada (ela prova quem conferiu).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7c4_down$
DECLARE
  v_rows bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_EXTRACOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_EXTRACOES_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001000_f7_extracoes.sql  depois  COMMIT;';
  END IF;
  -- Ninguém grava enquanto se conta. O RLS forçado esconderia as linhas do migrador: o FORCE sai e volta aqui dentro.
  LOCK TABLE public.sofia_extractions IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.sofia_extractions NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT pg_catalog.count(*) INTO v_rows FROM public.sofia_extractions;
  PERFORM pg_catalog.set_config('row_security', 'on', true);
  ALTER TABLE public.sofia_extractions FORCE ROW LEVEL SECURITY;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_EXTRACOES_DOWN_COM_DADOS:leituras=%', v_rows
      USING HINT = 'Há leitura gravada; sem ela, some a prova de quem conferiu e lançou.';
  END IF;
END
$f7c4_down$;

DROP TABLE public.sofia_extractions;
DROP FUNCTION dz23_private.sofia_extractions_guard();

SET LOCAL search_path TO DEFAULT;
