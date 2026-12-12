-- Desfaz a 20261210000850_f4_vinculo_origem_nota.sql (F4-H1). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210000850_f4_vinculo_origem_nota.sql  COMMIT;
-- Depois apague a linha 20261210000850_f4_vinculo_origem_nota.sql de schema_migrations e volte o código
-- (backend/api/src/fiscal/origins, plugins/sales-fiscal.ts, o fragmento route-inventory/f4-venda-nota.ts e o campo
-- fiscalOperationRuleId das vendas).
--
-- RECUSA (DZ23_F4_VINCULO_ORIGEM_NOTA_DOWN_HAS_ROWS) enquanto houver vínculo nota ↔ origem gravado ou venda com regra de
-- operação escolhida: o down apagaria de qual operação e de quais parcelas a nota saiu. Exporte e trate antes.
-- O guarda do documento de venda volta ao texto da 20261203000150 (sem a trava da nota viva).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4h1_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4h1_down_role$;

-- O migrador tem as políticas *_migrator (USING true): a contagem vê todas as empresas.
DO $f4h1_down_data$
DECLARE
  v_links bigint;
  v_rules bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_links FROM public.fiscal_document_origins;
  SELECT pg_catalog.count(*) INTO v_rules FROM public.sales_documents WHERE fiscal_operation_rule_id IS NOT NULL;
  IF v_links > 0 OR v_rules > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_VINCULO_ORIGEM_NOTA_DOWN_HAS_ROWS:vinculos=%,vendas_com_regra=%', v_links, v_rules
      USING HINT = 'Há vínculo nota ↔ origem ou venda com regra de operação escolhida; o down apagaria essa informação. Exporte e trate antes.';
  END IF;
END
$f4h1_down_data$;

-- Guarda de volta ao texto da 20261203000150 (a coluna nova sai depois; o guarda antigo não a cita).
CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_free text[] := ARRAY['status', 'notes', 'internal_notes', 'updated_at', 'updated_by', 'search_text'];
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.number IS DISTINCT FROM OLD.number
     OR NEW.origin IS DISTINCT FROM OLD.origin
     OR NEW.source_document_id IS DISTINCT FROM OLD.source_document_id
     OR NEW.is_demo IS DISTINCT FROM OLD.is_demo
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'SALES_DOCUMENT_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Id, empresa, tipo, número, origem e dados de criação de um documento de venda não mudam.';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT dz23_private.sales_transition_allowed(OLD.kind, OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'SALES_TRANSITION_INVALID' USING ERRCODE = '23514',
      DETAIL = pg_catalog.format('%s: %s → %s não é permitido.', OLD.kind, OLD.status, NEW.status);
  END IF;
  IF NOT dz23_private.sales_document_editable(OLD.kind, OLD.status) THEN
    -- F2-FIX16: o vendedor só pode ser LIGADO numa venda que ficou sem nenhum (PDV); trocar ou tirar, não.
    -- F2-FIX18: só em VENDA CONFIRMADA (como o app, sales-prepare attachingSalesperson); orçamento
    -- convertido/recusado, pedido faturado/cancelado e venda cancelada continuam travados.
    IF OLD.kind = 'venda' AND OLD.status = 'confirmada'
       AND OLD.salesperson_id IS NULL AND NEW.salesperson_id IS NOT NULL THEN
      v_free := v_free || ARRAY['salesperson_id'];
    END IF;
    -- F3-H3: o dono (owner_id) da VENDA CONFIRMADA pode mudar (carteira passada a outro vendedor; o app
    -- exige sales.approve e repassa os títulos em aberto). Junto com mudança de situação, não.
    IF OLD.kind = 'venda' AND OLD.status = 'confirmada' AND NEW.status = OLD.status
       AND NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
      v_free := v_free || ARRAY['owner_id'];
    END IF;
    -- F2-FIX13: a anonimização do titular (LGPD) também reescreve as observações fiscais do documento
    -- travado — só com a chave local da transação ligada e só de pessoa (desta empresa) já anonimizada.
    IF NEW.fiscal_notes IS DISTINCT FROM OLD.fiscal_notes
       AND pg_catalog.current_setting('dz23.privacy_sales_redaction', true) = 'on'
       AND EXISTS (SELECT 1 FROM public.parties p
                    WHERE p.tenant_id = OLD.tenant_id AND p.company_id = OLD.company_id AND p.id = OLD.party_id
                      AND p.anonymized_at IS NOT NULL) THEN
      v_free := v_free || ARRAY['fiscal_notes'];
    END IF;
    -- F2-FIX16: remoção lógica de documento de DEMONSTRAÇÃO travado (convertido/recusado/decidido), só
    -- com a chave local da transação ligada pelo repositório da demonstração; nunca de documento real.
    IF OLD.is_demo AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
       AND pg_catalog.current_setting('dz23.demo_removal', true) = 'on' THEN
      v_free := v_free || ARRAY['deleted_at'];
    END IF;
    IF (pg_catalog.to_jsonb(NEW) - v_free) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_free) THEN
      RAISE EXCEPTION 'SALE_LOCKED' USING ERRCODE = '42501',
        DETAIL = 'Documento travado: só mudam estado e observações.';
    END IF;
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.sales_document_guard() FROM PUBLIC;
ALTER FUNCTION dz23_private.sales_document_guard() OWNER TO dz23_migrator;

DROP TABLE public.fiscal_document_origins;
REVOKE UPDATE (fiscal_operation_rule_id) ON TABLE public.sales_documents FROM dz23_app;
ALTER TABLE public.sales_documents DROP COLUMN fiscal_operation_rule_id;

SET LOCAL search_path TO DEFAULT;