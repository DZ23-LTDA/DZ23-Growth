-- Reversão de 20270101000900_f7_acoes_previa.sql (F7-C5): tira as duas colunas e as duas conferências que a up criou. RECUSA antes de
-- mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se já houver operação com prévia (ela é a
-- prova do que a pessoa aprovou).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7c5_down$
DECLARE
  v_previews bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_ACOES_PREVIA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_ACOES_PREVIA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101000900_f7_acoes_previa.sql  depois  COMMIT;';
  END IF;
  -- Ninguém pede nem aprova enquanto se conta. O RLS forçado esconderia as linhas do migrador: o FORCE sai e volta aqui dentro.
  LOCK TABLE public.agent_tool_operations IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.agent_tool_operations NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT pg_catalog.count(*) INTO v_previews FROM public.agent_tool_operations WHERE preview_hash IS NOT NULL;
  PERFORM pg_catalog.set_config('row_security', 'on', true);
  ALTER TABLE public.agent_tool_operations FORCE ROW LEVEL SECURITY;
  IF v_previews > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_ACOES_PREVIA_DOWN_COM_DADOS:operacoes=%', v_previews
      USING HINT = 'Há ação com prévia gravada; sem ela, some a prova do que foi aprovado.';
  END IF;
END
$f7c5_down$;

ALTER TABLE public.agent_tool_operations DROP CONSTRAINT agent_tool_operations_preview_pair_check;
ALTER TABLE public.agent_tool_operations DROP CONSTRAINT agent_tool_operations_preview_hash_check;
ALTER TABLE public.agent_tool_operations DROP COLUMN preview_hash;
ALTER TABLE public.agent_tool_operations DROP COLUMN preview_envelope;

SET LOCAL search_path TO DEFAULT;
