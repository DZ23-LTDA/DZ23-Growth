-- Reversão de 20261228000400_mes_em_duvida_do_contrato.sql (CBS-MARCO-5): tira a tabela dos meses parados e devolve a lista de empresas da
-- rotina como a migração 20261228000370 deixou. RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação
-- explícita; e se houver mês esperando resposta (o contrato já seguiu para o mês seguinte, e ninguém mais cobraria o que ficou parado).
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.mes_em_duvida_down_xid', pg_catalog.txid_current()::text, true);
DO $mes_em_duvida_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_MES_EM_DUVIDA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.mes_em_duvida_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_MES_EM_DUVIDA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000400_mes_em_duvida_do_contrato.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.sales_contract_held_months IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_count FROM public.sales_contract_held_months WHERE released_at IS NULL;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_MES_EM_DUVIDA_DOWN_COM_DADOS:%', v_count
      USING HINT = 'Há mês de contrato parado esperando resposta; responda as tarefas antes, senão ele deixa de ser cobrado.';
  END IF;
END
$mes_em_duvida_down$;
CREATE OR REPLACE FUNCTION dz23_private.recurring_billing_due_companies(p_until date)
  RETURNS TABLE(tenant_id text, company_id text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO 'pg_catalog'
  AS $$
    SELECT contract.tenant_id, contract.company_id
    FROM public.sales_contracts contract
    WHERE contract.status = 'ativo'
      AND contract.deleted_at IS NULL
      AND contract.next_billing_date IS NOT NULL
      AND contract.next_billing_date <= p_until
    UNION
    SELECT hand.tenant_id, hand.company_id
    FROM public.sales_contract_hand_charges hand
    LEFT JOIN public.sales_documents sale ON sale.tenant_id = hand.tenant_id AND sale.company_id = hand.company_id AND sale.id = hand.sales_document_id
    LEFT JOIN public.fin_documents title ON title.tenant_id = hand.tenant_id AND title.company_id = hand.company_id AND title.id = hand.fin_document_id
    WHERE hand.this_month
      AND hand.reopened_at IS NULL
      AND (sale.status = 'cancelada' OR title.status = 'cancelado')
    ORDER BY 1, 2
  $$;
DROP TABLE public.sales_contract_held_months;
SET LOCAL search_path TO DEFAULT;
