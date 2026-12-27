-- Reversão de 20270101001860_f7_emissor_automatico.sql (F7-ON-AUTO): tira as funções, a tabela, o índice, a regra e a coluna, nada mais. RECUSA antes de mudar
-- qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se alguma empresa já tiver conta no emissor (a chave só
-- existe aqui: sem ela a empresa não alcança as próprias notas).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $onauto_down$
DECLARE
  v_accounts bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_EMISSOR_AUTOMATICO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_EMISSOR_AUTOMATICO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001860_f7_emissor_automatico.sql  depois  COMMIT;';
  END IF;
  SELECT (SELECT pg_catalog.count(*) FROM public.fiscal_issuer_accounts WHERE account_id IS NOT NULL)
       + (SELECT pg_catalog.count(*) FROM public.integration_connections WHERE managed_account_id IS NOT NULL) INTO v_accounts;
  IF v_accounts > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_EMISSOR_AUTOMATICO_DOWN_COM_DADOS:contas=%', v_accounts
      USING HINT = 'Há empresas com conta no emissor; a reversão perderia a chave delas.';
  END IF;

  -- No mesmo bloco da guarda: rodado comando a comando, a recusa não deixa os DROP seguirem sozinhos.
  DROP FUNCTION dz23_private.fiscal_issuer_late(timestamp with time zone, boolean, integer);
  DROP FUNCTION dz23_private.fiscal_issuer_queue(timestamp with time zone, text, boolean, integer, integer, integer);
  DROP FUNCTION dz23_private.fiscal_issuer_enqueue(timestamp with time zone);
  DROP TABLE public.fiscal_issuer_accounts;
  DROP INDEX public.uq_integration_connections_managed_account;
  ALTER TABLE public.integration_connections DROP CONSTRAINT integration_connections_managed_account_check;
  ALTER TABLE public.integration_connections DROP COLUMN managed_account_id;
END
$onauto_down$;

SET LOCAL search_path TO DEFAULT;
