-- Reversão de 20270101001870_f7_reconsulta_por_pagamento.sql: a reconsulta volta a ser uma por cobrança (chave da 001750). Só com o código anterior no ar.
-- Recusa, sem mudar nada, se alguma cobrança tem mais de um pagamento esperando confirmação: a chave antiga guardaria um só, e o outro se perderia. Das
-- cobranças com mais de uma linha fica a que está esperando ou, sem nenhuma, a mais nova; as outras já terminaram, e o dinheiro delas já tem o seu lugar.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7reconsulta_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_RECONSULTA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_RECONSULTA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001870_f7_reconsulta_por_pagamento.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.fin_charge_payment_rechecks IN ACCESS EXCLUSIVE MODE;
  PERFORM 1 FROM public.fin_charge_payment_rechecks WHERE resolved_at IS NULL GROUP BY tenant_id, company_id, charge_id HAVING pg_catalog.count(*) > 1 LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F7_RECONSULTA_DOWN_COM_DADOS:%', 'uma cobrança tem mais de um pagamento esperando confirmação'
      USING HINT = 'Espere a rotina cobranca-reconsulta-pagamento terminar as reconsultas abertas, ou confira no provedor, antes de desfazer.';
  END IF;
  DELETE FROM public.fin_charge_payment_rechecks AS gone USING (
    SELECT r.tenant_id, r.company_id, r.charge_id, r.provider_charge_id,
           pg_catalog.row_number() OVER (PARTITION BY r.tenant_id, r.company_id, r.charge_id ORDER BY (r.resolved_at IS NULL) DESC, r.updated_at DESC, r.provider_charge_id) AS place
      FROM public.fin_charge_payment_rechecks AS r) AS kept
   WHERE kept.place > 1 AND gone.tenant_id = kept.tenant_id AND gone.company_id = kept.company_id AND gone.charge_id = kept.charge_id
     AND gone.provider_charge_id = kept.provider_charge_id;

ALTER TABLE public.fin_charge_payment_rechecks DROP CONSTRAINT fin_charge_payment_rechecks_pkey;
ALTER TABLE public.fin_charge_payment_rechecks ADD CONSTRAINT fin_charge_payment_rechecks_pkey PRIMARY KEY (tenant_id, company_id, charge_id);
END
$f7reconsulta_down$;

SET LOCAL search_path TO DEFAULT;
