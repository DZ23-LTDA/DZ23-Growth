-- Desfaz a 20261202003000_f2_fix13_lgpd_pdv_legado.sql (F2-FIX13). NÃO é aplicado pelo motor (o motor
-- só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202003000_f2_fix13_lgpd_pdv_legado.sql  COMMIT;
-- Depois apague a linha 20261202003000_f2_fix13_lgpd_pdv_legado.sql de schema_migrations.
--
-- Volta: o gatilho do legado só para INSERT/UPDATE (o DELETE volta a passar), a função do histórico de
-- etapas sem a regra do motivo em branco, o guarda do documento de venda sem a exceção das observações
-- fiscais e remove a tabela da pendência do PDV (as pendências que estiverem lá somem: confira antes
-- com SELECT * FROM public.pos_sale_sales_sync WHERE status = 'pendente'). Os donos das funções
-- (dz23_migrator) ficam — voltar para superusuário seria o defeito que a FIX13 corrigiu. O texto já
-- limpo pela anonimização NÃO volta. Reverta junto o código da FIX13 (o PDV grava na tabela).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_fix13_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX13_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_fix13_down$;

DROP TABLE IF EXISTS public.pos_sale_sales_sync;

DROP TRIGGER IF EXISTS trg_workspace_records_moved_resources ON public.workspace_records;
CREATE OR REPLACE FUNCTION dz23_private.refuse_moved_workspace_resource() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_moved CONSTANT text[] := ARRAY['contacts', 'products', 'deals', 'contracts', 'pos-quotes', 'pos-commission-rules', 'pos-commissions'];
  v_resource text;
BEGIN
  IF NEW.resource = ANY (v_moved) THEN
    v_resource := NEW.resource;
  ELSIF TG_OP = 'UPDATE' AND OLD.resource = ANY (v_moved) THEN
    v_resource := OLD.resource;
  ELSE
    RETURN NEW;
  END IF;
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.resource = OLD.resource AND NEW.data = OLD.data
     AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
     AND (OLD.data -> '__demo') = 'true'::jsonb THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING
    ERRCODE = '42501',
    MESSAGE = 'WORKSPACE_RESOURCE_MOVED',
    DETAIL = 'O recurso ' || v_resource || ' saiu de workspace_records na F2 (domínio próprio).',
    HINT = CASE v_resource
      WHEN 'contacts' THEN 'Use /api/parties.'
      WHEN 'products' THEN 'Use /api/catalog/items.'
      WHEN 'deals' THEN 'Use /api/crm/opportunities.'
      WHEN 'contracts' THEN 'Use /api/sales/contracts.'
      WHEN 'pos-quotes' THEN 'Use /api/sales/documents.'
      WHEN 'pos-commission-rules' THEN 'Use /api/commission-rules.'
      ELSE 'Use /api/commissions.' END;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.refuse_moved_workspace_resource() FROM PUBLIC;
CREATE TRIGGER trg_workspace_records_moved_resources BEFORE INSERT OR UPDATE ON public.workspace_records
  FOR EACH ROW EXECUTE FUNCTION dz23_private.refuse_moved_workspace_resource();

CREATE OR REPLACE FUNCTION dz23_private.privacy_redact_stage_history(p_tenant_id text, p_company_id text, p_party_id uuid, p_kept_reasons text[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $redact$
DECLARE
  v_removed CONSTANT text := 'Motivo removido (LGPD)';
  v_kept text[];
  redacted integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_party_id IS NULL
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A limpeza só vale para a empresa da transação.';
  END IF;
  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = p_party_id
     AND p.anonymized_at IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED' USING ERRCODE = '42501',
      DETAIL = 'Só a pessoa já anonimizada desta empresa tem o histórico de etapas limpo.';
  END IF;
  SELECT COALESCE(pg_catalog.array_agg(pg_catalog.lower(pg_catalog.btrim(k.reason))), ARRAY[]::text[]) INTO v_kept
    FROM pg_catalog.unnest(COALESCE(p_kept_reasons, ARRAY[]::text[])) AS k(reason)
   WHERE k.reason IS NOT NULL;
  v_kept := v_kept || pg_catalog.lower(v_removed);
  PERFORM pg_catalog.set_config('dz23.privacy_stage_history_redaction', 'on', true);
  UPDATE public.crm_stage_history h
     SET reason = v_removed
   WHERE h.tenant_id = p_tenant_id AND h.company_id = p_company_id
     AND h.reason IS NOT NULL
     AND pg_catalog.lower(pg_catalog.btrim(h.reason)) <> ALL (v_kept)
     AND EXISTS (SELECT 1 FROM public.crm_opportunities o
                  WHERE o.tenant_id = p_tenant_id AND o.company_id = p_company_id
                    AND o.id = h.opportunity_id AND o.party_id = p_party_id);
  GET DIAGNOSTICS redacted = ROW_COUNT;
  PERFORM pg_catalog.set_config('dz23.privacy_stage_history_redaction', '', true);
  RETURN redacted;
END;
$redact$;
REVOKE ALL ON FUNCTION dz23_private.privacy_redact_stage_history(text, text, uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_redact_stage_history(text, text, uuid, text[]) TO dz23_app;

CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $guard$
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
  IF NOT dz23_private.sales_document_editable(OLD.kind, OLD.status)
     AND (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'notes', 'internal_notes', 'salesperson_id', 'updated_at', 'updated_by', 'search_text'])
         IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'notes', 'internal_notes', 'salesperson_id', 'updated_at', 'updated_by', 'search_text']) THEN
    RAISE EXCEPTION 'SALE_LOCKED' USING ERRCODE = '42501',
      DETAIL = 'Documento travado: só mudam estado, observações e vendedor.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.sales_document_guard() FROM PUBLIC;

SET LOCAL search_path TO DEFAULT;
