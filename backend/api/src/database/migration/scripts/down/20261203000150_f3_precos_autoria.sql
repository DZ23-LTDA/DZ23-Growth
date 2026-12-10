-- Desfaz a 20261203000150_f3_precos_autoria.sql (F3-H3). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203000150_f3_precos_autoria.sql  COMMIT;
-- Depois apague a linha 20261203000150_f3_precos_autoria.sql de schema_migrations.
--
-- Volta: tira os gatilhos de updated_at (antes de mexer em dado, para não tocar no updated_at), devolve
-- NULL às linhas que o backfill marcou com 'sistema:migracao-f3' (o app nunca grava esse autor; uma linha
-- que tinha autor só com espaços volta como NULL), solta o NOT NULL e o CHECK de created_by e recria o
-- guarda do documento de venda igual ao da FIX18 (20261202003400): o dono da venda confirmada volta a
-- ficar travado. Donos já trocados ficam como estão (são usuários válidos). Reverta junto o código da
-- F3-H3 (ownerId no PATCH de vendas e ReceivablesPort.transferOwner).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3_precos_autoria_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3_precos_autoria_down$;

DROP TRIGGER trg_price_lists_touch_updated_at ON public.price_lists;
DROP TRIGGER trg_price_list_items_touch_updated_at ON public.price_list_items;
DROP TRIGGER trg_salespeople_touch_updated_at ON public.salespeople;
DROP TRIGGER trg_commission_rules_touch_updated_at ON public.commission_rules;
DROP FUNCTION dz23_private.pricing_touch_updated_at();

ALTER TABLE public.price_lists DROP CONSTRAINT price_lists_created_by_check;
ALTER TABLE public.price_lists ALTER COLUMN created_by DROP NOT NULL;
UPDATE public.price_lists SET created_by = NULL WHERE created_by = 'sistema:migracao-f3';
ALTER TABLE public.price_list_items DROP CONSTRAINT price_list_items_created_by_check;
ALTER TABLE public.price_list_items ALTER COLUMN created_by DROP NOT NULL;
UPDATE public.price_list_items SET created_by = NULL WHERE created_by = 'sistema:migracao-f3';
ALTER TABLE public.salespeople DROP CONSTRAINT salespeople_created_by_check;
ALTER TABLE public.salespeople ALTER COLUMN created_by DROP NOT NULL;
UPDATE public.salespeople SET created_by = NULL WHERE created_by = 'sistema:migracao-f3';
ALTER TABLE public.commission_rules DROP CONSTRAINT commission_rules_created_by_check;
ALTER TABLE public.commission_rules ALTER COLUMN created_by DROP NOT NULL;
UPDATE public.commission_rules SET created_by = NULL WHERE created_by = 'sistema:migracao-f3';

-- Guarda do documento de venda como na 20261202003400.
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

SET LOCAL search_path TO DEFAULT;
