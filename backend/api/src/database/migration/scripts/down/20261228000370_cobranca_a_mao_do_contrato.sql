-- Reversão de 20261228000370_cobranca_a_mao_do_contrato.sql (CBS-MARCO): tira a tabela das respostas e devolve a lista de empresas da rotina como era.
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver resposta gravada (sem ela,
-- a mesma venda poderia valer por dois meses, e o mês ligado não reabriria).
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.cobranca_a_mao_down_xid', pg_catalog.txid_current()::text, true);
DO $cobranca_a_mao_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_COBRANCA_A_MAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.cobranca_a_mao_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_COBRANCA_A_MAO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000370_cobranca_a_mao_do_contrato.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.sales_contract_hand_charges IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_count FROM public.sales_contract_hand_charges;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_COBRANCA_A_MAO_DOWN_COM_DADOS:%', v_count
      USING HINT = 'Há resposta gravada sobre cobrança feita à mão; a reversão perderia o vínculo com o mês do contrato.';
  END IF;
END
$cobranca_a_mao_down$;
CREATE OR REPLACE FUNCTION dz23_private.recurring_billing_due_companies(p_until date)
  RETURNS TABLE(tenant_id text, company_id text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO 'pg_catalog'
  AS $$
    SELECT DISTINCT contract.tenant_id, contract.company_id
    FROM public.sales_contracts contract
    WHERE contract.status = 'ativo'
      AND contract.deleted_at IS NULL
      AND contract.next_billing_date IS NOT NULL
      AND contract.next_billing_date <= p_until
    ORDER BY contract.tenant_id, contract.company_id
  $$;
DROP TABLE public.sales_contract_hand_charges;
SET LOCAL search_path TO DEFAULT;
