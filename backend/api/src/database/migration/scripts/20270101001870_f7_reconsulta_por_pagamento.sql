-- F7-FILA-EXTERNA (R-F7-90): a reconsulta de pagamento passa a ser uma por PAGAMENTO, e não uma por cobrança. Uma parcela pode ter duas cobranças pagas no
-- provedor com a nossa referência, e cada aviso precisa da sua própria pergunta. Migração para a frente; roda na transação do motor, como dz23_migrator.
-- Só a chave primária de fin_charge_payment_rechecks (001750) muda: ganha o id da cobrança no provedor. Nenhuma linha muda nem some, porque a chave nova
-- aceita tudo o que a antiga aceitava. Políticas, acessos e gatilho são os da 001750: o dz23_app insere e lê, e só altera o andamento.
-- Reversão manual: scripts/down/20270101001870_f7_reconsulta_por_pagamento.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7reconsulta_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_RECONSULTA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_charge_payment_rechecks') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_RECONSULTA_DEPENDENCY_MISSING:%', 'fin_charge_payment_rechecks';
  END IF;
END
$f7reconsulta_role$;

ALTER TABLE public.fin_charge_payment_rechecks DROP CONSTRAINT fin_charge_payment_rechecks_pkey;
ALTER TABLE public.fin_charge_payment_rechecks ADD CONSTRAINT fin_charge_payment_rechecks_pkey PRIMARY KEY (tenant_id, company_id, charge_id, provider_charge_id);

DO $f7reconsulta_check$
BEGIN
  IF pg_catalog.has_column_privilege('dz23_app', 'public.fin_charge_payment_rechecks', 'provider_charge_id', 'UPDATE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.fin_charge_payment_rechecks', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_F7_RECONSULTA_PRIVILEGE:%', 'dz23_app não troca o pagamento da reconsulta nem a apaga';
  END IF;
END
$f7reconsulta_check$;

SET LOCAL search_path TO DEFAULT;
