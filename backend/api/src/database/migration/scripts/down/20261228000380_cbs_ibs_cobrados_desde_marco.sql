-- Reversão de 20261228000380_cbs_ibs_cobrados_desde_marco.sql (CBS-MARCO): tira a trava do banco sobre o início da cobrança da CBS e do IBS.
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e antes de 01/03/2027, porque sem ela um
-- programa anterior cobraria o imposto fora do prazo. Só com ordem da dona, na mesma transação, antes deste arquivo:
--   SELECT pg_catalog.set_config('dz23.allow_weaker_security_down', 'on', true);
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.inicio_da_cobranca_down_xid', pg_catalog.txid_current()::text, true);
DO $inicio_da_cobranca_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_INICIO_DA_COBRANCA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.inicio_da_cobranca_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_INICIO_DA_COBRANCA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000380_cbs_ibs_cobrados_desde_marco.sql  depois  COMMIT;';
  END IF;
  IF (pg_catalog.now() AT TIME ZONE 'America/Sao_Paulo')::date < '2027-03-01'::date
     AND pg_catalog.current_setting('dz23.allow_weaker_security_down', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'DZ23_INICIO_DA_COBRANCA_DOWN_ANTES_DE_MARCO'
      USING HINT = 'Até a cobrança começar, a trava fica. Veja docs/operacao/roteiro-regras-fiscais.md antes de tirar.';
  END IF;
  DROP TRIGGER trg_fiscal_price_compositions_charge_start ON public.fiscal_price_compositions;
  DROP FUNCTION dz23_private.fiscal_price_compositions_charge_start_guard();
END
$inicio_da_cobranca_down$;
SET LOCAL search_path TO DEFAULT;
