-- Reversão de 20270101001802_f7_trilha_troca_de_fuso.sql (F7-LOTE-IA). Repõe a função da 20261222000899, igual. As linhas já gravadas na trilha
-- ficam: ela só aceita inserção. RECUSA se não for dz23_migrator e se rodar fora de transação explícita.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7fuso_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_TRILHA_FUSO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_TRILHA_FUSO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001802_f7_trilha_troca_de_fuso.sql  depois  COMMIT;';
  END IF;

CREATE OR REPLACE FUNCTION dz23_private.companies_timezone_opening_date() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $opening$
BEGIN
  UPDATE public.fin_bank_accounts AS account
     SET opening_date = (pg_catalog.now() AT TIME ZONE NEW.timezone)::date
   WHERE account.tenant_id = NEW.tenant_id
     AND account.company_id = NEW.id::text
     AND account.id = dz23_private.deterministic_uuid('dz23:f3:finance-default-account:v1', ARRAY[NEW.tenant_id, NEW.id::text, 'caixa'])
     AND account.created_by = 'sistema:padroes-financeiro-f3'
     AND account.updated_by IS NULL
     AND account.opening_balance_cents = 0
     AND account.opening_date > (pg_catalog.now() AT TIME ZONE NEW.timezone)::date;
  RETURN NULL;
END;
$opening$;
END
$f7fuso_down$;

SET LOCAL search_path TO DEFAULT;
