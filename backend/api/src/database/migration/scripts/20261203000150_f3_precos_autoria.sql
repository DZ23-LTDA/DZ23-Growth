-- F3-H3: dívidas da F2 que caem em preços e em vendas. Migração para a frente; roda na transação do
-- motor, como dz23_migrator. Não apaga dado.
--
-- 1. Item 34 do backlog da F2 (migração 000600): as tabelas de preço (price_lists), os itens de preço
--    (price_list_items), os vendedores (salespeople) e as regras de comissão (commission_rules) passam a
--    exigir autoria:
--    a) linhas antigas sem autor (created_by nulo ou só espaços) recebem 'sistema:migracao-f3' — o app
--       sempre gravou quem criou (pricing.repository.ts); as sem autor vieram de carga manual ou teste;
--    b) created_by NOT NULL e CHECK de texto não vazio (<tabela>_created_by_check);
--    c) gatilho BEFORE UPDATE trg_<tabela>_touch_updated_at (dz23_private.pricing_touch_updated_at,
--       SECURITY INVOKER) mantém updated_at = now() em TODO UPDATE, mesmo de quem esquecer a coluna.
--    O backfill roda antes do gatilho: o updated_at das linhas antigas não muda.
--
-- 2. "lockedPatch sem ownerId" (§10 do relatório da F2): o dono (owner_id, quem vê no "só os seus") da
--    VENDA CONFIRMADA pode mudar — a carteira de quem saiu passa a outro vendedor. O app exige
--    sales.approve (403 SALE_OWNER_CHANGE_FORBIDDEN sem ela), grava sales.owner_transfer na trilha e
--    repassa o novo dono aos títulos em aberto da venda na mesma transação. Aqui o guarda
--    dz23_private.sales_document_guard é recriado (mesma assinatura, SECURITY DEFINER, dono
--    dz23_migrator, search_path fixo) igual ao da FIX18 (20261202003400) com uma exceção a mais:
--    owner_id livre em venda confirmada que continua confirmada. Orçamento, pedido, venda cancelada e
--    todos os outros campos seguem travados (SALE_LOCKED); vendedor, LGPD e demonstração como antes.
--
-- Bloco final (falha fechada): NOT NULL e CHECK nas 4 tabelas e nenhuma linha sem autor; gatilhos
-- ligados com a função certa; o app sem UPDATE em created_by; função nova SECURITY INVOKER, dono
-- dz23_migrator, search_path fixo, sem PUBLIC nem app; guarda recriado SECURITY DEFINER do migrador; e o
-- dono (proowner) de TODA função SECURITY DEFINER de public, dz23_private e dz23_api (padrão FIX19).
--
-- lock_timeout curto: ALTER TABLE e CREATE TRIGGER pegam trava forte; com fila de bloqueio, falha rápido
-- em vez de parar a API. Reversão manual: scripts/down/20261203000150_f3_precos_autoria.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3_precos_autoria_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.price_lists', 'public.price_list_items', 'public.salespeople',
    'public.commission_rules', 'public.sales_documents', 'public.parties'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações da F2 até a 20261202003500 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.sales_document_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.sales_document_editable(text, text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.sales_transition_allowed(text, text, text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_DEPENDENCY_MISSING:%', 'funções do documento de venda (000700/003400)'
      USING HINT = 'As migrações 20261202000700 e 20261202003400 precisam estar aplicadas.';
  END IF;
END
$f3_precos_autoria_role$;

-- ------------------------------------------------------------------------------------------------
-- 1a. Linhas antigas sem autor (antes do NOT NULL e antes do gatilho de updated_at).
-- ------------------------------------------------------------------------------------------------
UPDATE public.price_lists SET created_by = 'sistema:migracao-f3'
 WHERE created_by IS NULL OR pg_catalog.btrim(created_by) = '';
UPDATE public.price_list_items SET created_by = 'sistema:migracao-f3'
 WHERE created_by IS NULL OR pg_catalog.btrim(created_by) = '';
UPDATE public.salespeople SET created_by = 'sistema:migracao-f3'
 WHERE created_by IS NULL OR pg_catalog.btrim(created_by) = '';
UPDATE public.commission_rules SET created_by = 'sistema:migracao-f3'
 WHERE created_by IS NULL OR pg_catalog.btrim(created_by) = '';

-- ------------------------------------------------------------------------------------------------
-- 1b. Autoria obrigatória.
-- ------------------------------------------------------------------------------------------------
ALTER TABLE public.price_lists ALTER COLUMN created_by SET NOT NULL;
ALTER TABLE public.price_lists
  ADD CONSTRAINT price_lists_created_by_check CHECK (pg_catalog.char_length(pg_catalog.btrim(created_by)) >= 1);
ALTER TABLE public.price_list_items ALTER COLUMN created_by SET NOT NULL;
ALTER TABLE public.price_list_items
  ADD CONSTRAINT price_list_items_created_by_check CHECK (pg_catalog.char_length(pg_catalog.btrim(created_by)) >= 1);
ALTER TABLE public.salespeople ALTER COLUMN created_by SET NOT NULL;
ALTER TABLE public.salespeople
  ADD CONSTRAINT salespeople_created_by_check CHECK (pg_catalog.char_length(pg_catalog.btrim(created_by)) >= 1);
ALTER TABLE public.commission_rules ALTER COLUMN created_by SET NOT NULL;
ALTER TABLE public.commission_rules
  ADD CONSTRAINT commission_rules_created_by_check CHECK (pg_catalog.char_length(pg_catalog.btrim(created_by)) >= 1);

-- ------------------------------------------------------------------------------------------------
-- 1c. updated_at = now() em todo UPDATE.
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.pricing_touch_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $touch$
BEGIN
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$touch$;
ALTER FUNCTION dz23_private.pricing_touch_updated_at() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.pricing_touch_updated_at() FROM PUBLIC;

CREATE TRIGGER trg_price_lists_touch_updated_at BEFORE UPDATE ON public.price_lists
  FOR EACH ROW EXECUTE FUNCTION dz23_private.pricing_touch_updated_at();
CREATE TRIGGER trg_price_list_items_touch_updated_at BEFORE UPDATE ON public.price_list_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.pricing_touch_updated_at();
CREATE TRIGGER trg_salespeople_touch_updated_at BEFORE UPDATE ON public.salespeople
  FOR EACH ROW EXECUTE FUNCTION dz23_private.pricing_touch_updated_at();
CREATE TRIGGER trg_commission_rules_touch_updated_at BEFORE UPDATE ON public.commission_rules
  FOR EACH ROW EXECUTE FUNCTION dz23_private.pricing_touch_updated_at();

-- ------------------------------------------------------------------------------------------------
-- 2. Guarda do documento de venda: dono da venda confirmada pode mudar.
-- ------------------------------------------------------------------------------------------------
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

-- ------------------------------------------------------------------------------------------------
-- Conferência final (falha fechada).
-- ------------------------------------------------------------------------------------------------
DO $f3_precos_autoria_check$
DECLARE
  v_migrator oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_app');
  v_table text;
  v_missing boolean;
  v_function text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['price_lists', 'price_list_items', 'salespeople', 'commission_rules'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                    WHERE a.attrelid = pg_catalog.to_regclass('public.' || v_table) AND a.attname = 'created_by'
                      AND a.attnotnull AND NOT a.attisdropped)
       OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
                       WHERE c.conrelid = pg_catalog.to_regclass('public.' || v_table)
                         AND c.conname = v_table || '_created_by_check' AND c.contype = 'c' AND c.convalidated) THEN
      RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_NOT_NULL:%', v_table;
    END IF;
    EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE created_by IS NULL OR pg_catalog.btrim(created_by) = %L)', v_table, '')
      INTO v_missing;
    IF v_missing THEN
      RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_BACKFILL:%', v_table;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
                    WHERE t.tgrelid = pg_catalog.to_regclass('public.' || v_table)
                      AND t.tgname = 'trg_' || v_table || '_touch_updated_at'
                      AND t.tgfoid = 'dz23_private.pricing_touch_updated_at()'::pg_catalog.regprocedure
                      AND t.tgenabled = 'O' AND NOT t.tgisinternal
                      -- BEFORE (bit 2) e UPDATE (bit 16), por linha (bit 1).
                      AND (t.tgtype & 2) = 2 AND (t.tgtype & 16) = 16 AND (t.tgtype & 1) = 1) THEN
      RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_TRIGGER_MISSING:%', v_table;
    END IF;
    IF pg_catalog.has_column_privilege('dz23_app', 'public.' || v_table, 'created_by', 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_PRIVILEGE:%', v_table;
    END IF;
  END LOOP;

  -- Função nova: SECURITY INVOKER, dono dz23_migrator, search_path fixo, sem PUBLIC e sem o app.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                  WHERE p.oid = 'dz23_private.pricing_touch_updated_at()'::pg_catalog.regprocedure
                    AND NOT p.prosecdef AND p.proowner = v_migrator
                    AND p.proconfig @> ARRAY['search_path=pg_catalog']) THEN
    RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_FUNCTION_OWNER:%', 'dz23_private.pricing_touch_updated_at()';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
              WHERE p.oid = 'dz23_private.pricing_touch_updated_at()'::pg_catalog.regprocedure
                AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee IN (0, v_app)))) THEN
    RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_FUNCTION_PUBLIC:%', 'dz23_private.pricing_touch_updated_at()';
  END IF;

  -- Guarda recriado: SECURITY DEFINER do migrador, search_path fixo, sem PUBLIC, com a regra do dono.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                  WHERE p.oid = 'dz23_private.sales_document_guard()'::pg_catalog.regprocedure
                    AND p.prosecdef AND p.proowner = v_migrator
                    AND p.proconfig @> ARRAY['search_path=pg_catalog']) THEN
    RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_FUNCTION_OWNER:%', 'dz23_private.sales_document_guard()';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
              WHERE p.oid = 'dz23_private.sales_document_guard()'::pg_catalog.regprocedure
                AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))) THEN
    RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_FUNCTION_PUBLIC:%', 'dz23_private.sales_document_guard()';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                  WHERE p.oid = 'dz23_private.sales_document_guard()'::pg_catalog.regprocedure
                    AND pg_catalog.strpos(p.prosrc, 'v_free := v_free || ARRAY[''owner_id'']') > 0
                    AND pg_catalog.strpos(p.prosrc, 'OLD.salesperson_id IS NULL AND NEW.salesperson_id IS NOT NULL') > 0
                    AND pg_catalog.strpos(p.prosrc, 'dz23.privacy_sales_redaction') > 0
                    AND pg_catalog.strpos(p.prosrc, 'dz23.demo_removal') > 0) THEN
    RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_GUARD' USING DETAIL = 'sales_document_guard';
  END IF;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_function
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_function IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_PRECOS_AUTORIA_SECURITY_DEFINER_OWNER:%', v_function;
  END IF;
END
$f3_precos_autoria_check$;

SET LOCAL search_path TO DEFAULT;
