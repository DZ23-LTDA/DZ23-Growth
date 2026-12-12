-- Desfaz a 20261210001240_f4_fix_guardas_banco.sql (F4-FIX-DS-D). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001240_f4_fix_guardas_banco.sql  COMMIT;
-- Depois apague a linha 20261210001240_f4_fix_guardas_banco.sql de schema_migrations e volte o código (fiscal/issuance,
-- fiscal/origins, fiscal/fleet, fiscal/profile/operation-rule.service.ts, integration-connections, recurring-contracts).
--
-- - Sai a conferência adiada da prova do evento de cancelamento (A2) e a trava da cobrança do contrato (item 10).
-- - Sai o CHECK do RNTRC do veículo de terceiro (M16); o CHECK antigo fica como estava.
-- - Sai a coluna fiscal_documents.provider_connection_ref (item 7): a identidade das conexões dos envios se perde.
-- - M2: as regras "Venda ao consumidor" criadas pelo backfill desta migração saem (as regras são só-inserção: o gatilho de
--   guarda é desligado só para esse DELETE, nesta transação) e o CHECK da chave padrão volta ao da 000500. Se a empresa
--   já criou versão nova dela ou se o app instalou a regra depois (outro autor), a reversão PARA (falha fechada): o código
--   antigo não conhece a chave.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $fixdsd_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_D_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$fixdsd_down_role$;

-- M2 primeiro: a falha fechada vem antes de qualquer mudança.
DO $fixdsd_down_rules$
DECLARE
  v_others bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_others FROM public.fiscal_operation_rules
   WHERE default_key = 'venda_consumidor' AND (created_by <> 'system:migracao-f4-fix-ds-d' OR version <> 1);
  IF v_others > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_DS_D_DOWN_REGRAS_EM_USO:%', v_others
      USING HINT = 'Há regras "Venda ao consumidor" gravadas depois da migração (versão nova ou instalação pelo app). Feche-as pela tela antes de reverter.';
  END IF;
END
$fixdsd_down_rules$;

ALTER TABLE public.fiscal_operation_rules DISABLE TRIGGER trg_fiscal_operation_rules_guard;
DELETE FROM public.fiscal_operation_rules WHERE default_key = 'venda_consumidor' AND created_by = 'system:migracao-f4-fix-ds-d' AND version = 1;
ALTER TABLE public.fiscal_operation_rules ENABLE TRIGGER trg_fiscal_operation_rules_guard;
ALTER TABLE public.fiscal_operation_rules DROP CONSTRAINT fiscal_operation_rules_default_key_check;
ALTER TABLE public.fiscal_operation_rules
    ADD CONSTRAINT fiscal_operation_rules_default_key_check CHECK ((default_key IS NULL) OR (default_key = ANY (ARRAY['venda_mercadoria'::text, 'venda_producao_propria'::text, 'prestacao_servico'::text, 'devolucao_venda'::text, 'remessa'::text, 'prestacao_transporte'::text, 'servico_comunicacao'::text, 'fornecimento_gas'::text])));

DROP TRIGGER trg_sales_contract_billings_fiscal_lock ON public.sales_contract_billings;
DROP FUNCTION dz23_private.f4_contract_billing_fiscal_lock();

ALTER TABLE public.fiscal_documents DROP CONSTRAINT fiscal_documents_provider_connection_ref_check;
ALTER TABLE public.fiscal_documents DROP COLUMN provider_connection_ref;

ALTER TABLE public.transport_vehicles DROP CONSTRAINT transport_vehicles_owner_rntrc_required_check;

DROP TRIGGER trg_fiscal_documents_v2_cancel_proof ON public.fiscal_documents;
DROP FUNCTION dz23_private.f4_fiscal_document_cancel_proof();

SET LOCAL search_path TO DEFAULT;
