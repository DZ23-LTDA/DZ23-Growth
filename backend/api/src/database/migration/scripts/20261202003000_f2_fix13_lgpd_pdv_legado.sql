-- F2-FIX13: correções da auditoria da F2 (LGPD, PDV, legado e donos das funções). Migração para a frente;
-- roda na transação do motor, como dz23_migrator. Não apaga dado.
--
-- 1. Legado (item 4): o gatilho trg_workspace_records_moved_resources (20261202002600) recusava INSERT e
--    UPDATE dos recursos movidos (contacts, products, deals, contracts, pos-quotes, pos-commission-rules,
--    pos-commissions), mas o DELETE passava: o app podia apagar de vez a cópia antiga. Agora o DELETE
--    também é recusado (WORKSPACE_RESOURCE_MOVED, 42501) para todo papel de execução. Só o migrador
--    (dz23_migrator ou superusuário) passa — é o mesmo caminho da exceção da LGPD: a limpeza da cópia
--    legada roda pela função SECURITY DEFINER dz23_private.privacy_purge_party_legacy_records (dono
--    dz23_migrator) e só faz UPDATE. A função do gatilho continua SECURITY INVOKER (CURRENT_USER = quem grava).
--
-- 2. Histórico de etapas (item 6): dz23_private.privacy_redact_stage_history (20261202002900) trocava o
--    motivo em branco ('' ou só espaços) por "Motivo removido (LGPD)". Em branco não cita ninguém: fica.
--    Recriada com a mesma assinatura, o mesmo dono e as mesmas permissões (CREATE OR REPLACE).
--
-- 3. Documento de venda travado (item 1): a anonimização do titular reescreve as observações do
--    documento (orçamento: zeradas; venda e pedido: nome, documento, e-mail, telefone e endereço
--    trocados). Em documento travado o gatilho dz23_private.sales_document_guard só deixava mudar estado,
--    observações, internas e vendedor — as observações FISCAIS eram recusadas (SALE_LOCKED). Exceção
--    fechada: fiscal_notes também muda quando a chave local da transação dz23.privacy_sales_redaction
--    está 'on' (o repositório da anonimização liga só em volta da gravação e desliga logo depois) E a
--    pessoa do documento (da mesma empresa) já está anonimizada. Todo o resto do guarda fica igual.
--
-- 4. PDV (item 3): public.pos_sale_sales_sync — a pendência de levar a venda do caixa para Vendas (espelho
--    + comissão da C6) ou de cancelar o espelho. Gravada na MESMA transação que conclui/cancela a venda do
--    PDV (status 'pendente'); depois do commit o servidor tenta e marca 'feito'. Falhou: fica pendente,
--    conta a tentativa, grava o código do erro (sem dado pessoal) e abre uma tarefa (Tarefas) para quem
--    opera; a próxima venda, o cancelamento ou o fechamento do caixa tentam de novo (idempotente: a venda
--    em Vendas usa a chave pdv-venda:<id>). RLS ligado e forçado; o app lê, grava e atualiza só as colunas
--    de andamento; não apaga.
--
-- 5. Donos (item 5): toda função SECURITY DEFINER criada nas migrações da F2 fica com dono dz23_migrator
--    (ALTER FUNCTION ... OWNER TO): se uma migração rodou como superusuário, a função não roda mais com
--    poder de superusuário. O bloco final confere proowner de cada uma (falha fechada).
--
-- lock_timeout curto: DROP/CREATE TRIGGER pega trava forte em workspace_records; com fila de bloqueio,
-- falha rápido em vez de parar a API. Reversão manual: scripts/down/20261202003000_f2_fix13_lgpd_pdv_legado.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_fix13_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX13_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.workspace_records', 'public.sales_documents', 'public.parties', 'public.crm_stage_history',
    'public.crm_opportunities', 'public.pos_sales'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F2_FIX13_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações da F2 até a 20261202002900 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.refuse_moved_workspace_resource()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.privacy_redact_stage_history(text, text, uuid, text[])') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.sales_document_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_FIX13_DEPENDENCY_MISSING:%', 'funções da 002600/002900/000700'
      USING HINT = 'As migrações 20261202000700, 20261202002600 e 20261202002900 precisam estar aplicadas.';
  END IF;
END
$f2_fix13_role$;

-- ------------------------------------------------------------------------------------------------
-- 1. Recursos movidos: o DELETE também é recusado (menos para o migrador).
-- ------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.refuse_moved_workspace_resource() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_moved CONSTANT text[] := ARRAY['contacts', 'products', 'deals', 'contracts', 'pos-quotes', 'pos-commission-rules', 'pos-commissions'];
  v_resource text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT (OLD.resource = ANY (v_moved)) THEN
      RETURN OLD;
    END IF;
    v_resource := OLD.resource;
  ELSIF NEW.resource = ANY (v_moved) THEN
    v_resource := NEW.resource;
  ELSIF TG_OP = 'UPDATE' AND OLD.resource = ANY (v_moved) THEN
    v_resource := OLD.resource;
  ELSE
    RETURN NEW;
  END IF;
  -- Só o migrador (manutenção, reversão, a marca __migratedTo da E3 e a limpeza da LGPD, que roda pela
  -- função privacy_purge_party_legacy_records com o papel do dono e só faz UPDATE) grava ou apaga no legado.
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  -- Única exceção do app: tirar (remoção lógica) uma linha de DEMONSTRAÇÃO de um lote carregado antes
  -- da F2 (DELETE /api/demo-data, F2-I1) — só deleted_at muda; o conteúdo fica como estava. Apagar de
  -- vez (DELETE) nunca.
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

DROP TRIGGER trg_workspace_records_moved_resources ON public.workspace_records;
CREATE TRIGGER trg_workspace_records_moved_resources BEFORE INSERT OR UPDATE OR DELETE ON public.workspace_records
  FOR EACH ROW EXECUTE FUNCTION dz23_private.refuse_moved_workspace_resource();

-- ------------------------------------------------------------------------------------------------
-- 2. Histórico de etapas: motivo em branco fica.
-- ------------------------------------------------------------------------------------------------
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

  -- Motivos que ficam, sem caixa e sem espaço nas pontas (o próprio texto de removido também fica).
  SELECT COALESCE(pg_catalog.array_agg(pg_catalog.lower(pg_catalog.btrim(k.reason))), ARRAY[]::text[]) INTO v_kept
    FROM pg_catalog.unnest(COALESCE(p_kept_reasons, ARRAY[]::text[])) AS k(reason)
   WHERE k.reason IS NOT NULL;
  v_kept := v_kept || pg_catalog.lower(v_removed);

  -- A exceção do gatilho só-inserção: chave local da transação, ligada só em volta deste UPDATE.
  PERFORM pg_catalog.set_config('dz23.privacy_stage_history_redaction', 'on', true);
  UPDATE public.crm_stage_history h
     SET reason = v_removed
   WHERE h.tenant_id = p_tenant_id AND h.company_id = p_company_id
     AND h.reason IS NOT NULL
     -- F2-FIX13: em branco ('' ou só espaços) não cita ninguém: fica como está.
     AND pg_catalog.btrim(h.reason) <> ''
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

-- ------------------------------------------------------------------------------------------------
-- 3. Documento de venda travado: observações fiscais só na anonimização do titular.
-- ------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_free text[] := ARRAY['status', 'notes', 'internal_notes', 'salesperson_id', 'updated_at', 'updated_by', 'search_text'];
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
    -- F2-FIX13: a anonimização do titular (LGPD) também reescreve as observações fiscais do documento
    -- travado — só com a chave local da transação ligada e só de pessoa (desta empresa) já anonimizada.
    IF NEW.fiscal_notes IS DISTINCT FROM OLD.fiscal_notes
       AND pg_catalog.current_setting('dz23.privacy_sales_redaction', true) = 'on'
       AND EXISTS (SELECT 1 FROM public.parties p
                    WHERE p.tenant_id = OLD.tenant_id AND p.company_id = OLD.company_id AND p.id = OLD.party_id
                      AND p.anonymized_at IS NOT NULL) THEN
      v_free := v_free || ARRAY['fiscal_notes'];
    END IF;
    IF (pg_catalog.to_jsonb(NEW) - v_free) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_free) THEN
      RAISE EXCEPTION 'SALE_LOCKED' USING ERRCODE = '42501',
        DETAIL = 'Documento travado: só mudam estado, observações e vendedor.';
    END IF;
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.sales_document_guard() FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- 4. Pendência da venda do PDV para Vendas/comissão.
-- ------------------------------------------------------------------------------------------------
CREATE TABLE public.pos_sale_sales_sync (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    business_unit_id uuid,
    sale_id uuid NOT NULL,
    action text NOT NULL,
    status text DEFAULT 'pendente'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_error_code text,
    processed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    CONSTRAINT pos_sale_sales_sync_pkey PRIMARY KEY (id),
    CONSTRAINT pos_sale_sales_sync_sale_action_key UNIQUE (tenant_id, company_id, sale_id, action),
    CONSTRAINT pos_sale_sales_sync_sale_fkey FOREIGN KEY (sale_id) REFERENCES public.pos_sales(id),
    CONSTRAINT pos_sale_sales_sync_scope_check CHECK ((pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200) AND (pg_catalog.char_length(company_id) BETWEEN 1 AND 200)),
    CONSTRAINT pos_sale_sales_sync_action_check CHECK (action IN ('espelhar', 'cancelar')),
    CONSTRAINT pos_sale_sales_sync_status_check CHECK ((status = 'pendente' AND processed_at IS NULL) OR (status = 'feito' AND processed_at IS NOT NULL)),
    CONSTRAINT pos_sale_sales_sync_attempts_check CHECK (attempts >= 0),
    CONSTRAINT pos_sale_sales_sync_error_check CHECK ((last_error_code IS NULL) OR (pg_catalog.char_length(last_error_code) BETWEEN 1 AND 100)),
    CONSTRAINT pos_sale_sales_sync_actor_check CHECK (((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200)))
);

COMMENT ON TABLE public.pos_sale_sales_sync IS 'F2-FIX13: pendência da venda do PDV para Vendas (espelho e comissão) ou do cancelamento do espelho; gravada na transação do caixa, feita depois do commit, refeita até dar certo.';

CREATE INDEX idx_pos_sale_sales_sync_pending ON public.pos_sale_sales_sync USING btree (tenant_id, company_id, created_at) WHERE (status = 'pendente');

ALTER TABLE public.pos_sale_sales_sync ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sale_sales_sync FORCE ROW LEVEL SECURITY;
CREATE POLICY pos_sale_sales_sync_app_select ON public.pos_sale_sales_sync FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY pos_sale_sales_sync_app_insert ON public.pos_sale_sales_sync FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY pos_sale_sales_sync_app_update ON public.pos_sale_sales_sync FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY pos_sale_sales_sync_migrator ON public.pos_sale_sales_sync TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE ao app) antes do
-- GRANT; UPDATE só nas colunas de andamento.
REVOKE ALL ON TABLE public.pos_sale_sales_sync FROM PUBLIC;
REVOKE ALL ON TABLE public.pos_sale_sales_sync FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.pos_sale_sales_sync TO dz23_app;
GRANT UPDATE (status, attempts, last_error_code, processed_at, updated_at, updated_by) ON TABLE public.pos_sale_sales_sync TO dz23_app;

-- ------------------------------------------------------------------------------------------------
-- 5. Dono de toda função SECURITY DEFINER criada na F2: dz23_migrator.
-- ------------------------------------------------------------------------------------------------
ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.set_party_search_text() OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.sales_document_child_guard() OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.sales_document_guard() OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.sales_document_reconcile() OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.set_sales_document_search_text() OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.sales_receivable_link_guard() OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.set_crm_opportunity_search_text() OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.sales_contract_guard() OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.recurring_billing_due_companies(date) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.privacy_purge_party_traces(text, text, uuid, text) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.f2_sync_legacy_records(text, text) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.quote_share_link_scope(text) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.privacy_purge_party_legacy_records(text, text, uuid) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.privacy_redact_stage_history(text, text, uuid, text[]) OWNER TO dz23_migrator;

-- Conferência final: gatilho do legado com DELETE; funções com o dono certo, SECURITY DEFINER com
-- search_path fixo e sem EXECUTE público; a tabela da pendência com RLS forçado, políticas exatas e
-- privilégio mínimo. Se algo faltar ou sobrar, a migração falha e desfaz tudo.
DO $f2_fix13_check$
DECLARE
  v_migrator oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_migrator');
  v_function regprocedure;
  runtime_role text;
  expected_policies text[] := ARRAY['pos_sale_sales_sync_app_select', 'pos_sale_sales_sync_app_insert', 'pos_sale_sales_sync_app_update', 'pos_sale_sales_sync_migrator'];
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.workspace_records'::pg_catalog.regclass AND t.tgname = 'trg_workspace_records_moved_resources'
       AND NOT t.tgisinternal AND t.tgenabled = 'O'
       AND t.tgfoid = 'dz23_private.refuse_moved_workspace_resource()'::pg_catalog.regprocedure
       AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4 AND (t.tgtype & 8) = 8 AND (t.tgtype & 16) = 16
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX13_TRIGGER_INVALID' USING DETAIL = 'trg_workspace_records_moved_resources (INSERT, UPDATE e DELETE)';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'dz23_private.refuse_moved_workspace_resource()'::pg_catalog.regprocedure AND p.prosecdef
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX13_FUNCTION_INVALID' USING DETAIL = 'refuse_moved_workspace_resource precisa ser SECURITY INVOKER';
  END IF;

  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.provision_company_access_presets(text, text)',
    'dz23_private.set_party_search_text()',
    'dz23_private.sales_document_child_guard()',
    'dz23_private.sales_document_guard()',
    'dz23_private.sales_document_reconcile()',
    'dz23_private.set_sales_document_search_text()',
    'dz23_private.sales_receivable_link_guard()',
    'dz23_private.set_crm_opportunity_search_text()',
    'dz23_private.sales_contract_guard()',
    'dz23_private.recurring_billing_due_companies(date)',
    'dz23_private.privacy_purge_party_traces(text, text, uuid, text)',
    'dz23_private.f2_sync_legacy_records(text, text)',
    'dz23_private.quote_share_link_scope(text)',
    'dz23_private.privacy_purge_party_legacy_records(text, text, uuid)',
    'dz23_private.privacy_redact_stage_history(text, text, uuid, text[])'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = v_function AND p.prosecdef AND p.proowner = v_migrator
         AND p.proconfig @> ARRAY['search_path=pg_catalog']
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_FIX13_FUNCTION_OWNER:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_FIX13_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.privacy_redact_stage_history(text, text, uuid, text[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F2_FIX13_APP_ACCESS_MISSING' USING DETAIL = 'privacy_redact_stage_history';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
     WHERE c.oid = 'public.pos_sale_sales_sync'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX13_RLS_MISSING' USING DETAIL = 'pos_sale_sales_sync';
  END IF;
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
     WHERE p.polrelid = 'public.pos_sale_sales_sync'::pg_catalog.regclass AND p.polname = ANY (expected_policies)
  ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
     WHERE p.polrelid = 'public.pos_sale_sales_sync'::pg_catalog.regclass AND NOT (p.polname = ANY (expected_policies))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX13_POLICY_MISSING' USING DETAIL = 'pos_sale_sales_sync';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(runtime_role, 'public.pos_sale_sales_sync', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_table_privilege(runtime_role, 'public.pos_sale_sales_sync', 'UPDATE')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'public.pos_sale_sales_sync', 'REFERENCES')
       OR pg_catalog.has_column_privilege(runtime_role, 'public.pos_sale_sales_sync', 'sale_id', 'UPDATE')
       OR pg_catalog.has_column_privilege(runtime_role, 'public.pos_sale_sales_sync', 'tenant_id', 'UPDATE')
       OR pg_catalog.has_column_privilege(runtime_role, 'public.pos_sale_sales_sync', 'company_id', 'UPDATE')
       OR pg_catalog.has_column_privilege(runtime_role, 'public.pos_sale_sales_sync', 'action', 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F2_FIX13_PRIVILEGE:%', runtime_role USING DETAIL = 'pos_sale_sales_sync';
    END IF;
    IF runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.pos_sale_sales_sync', 'SELECT,INSERT,UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F2_FIX13_PRIVILEGE:%', runtime_role USING DETAIL = 'pos_sale_sales_sync';
    END IF;
  END LOOP;
  IF NOT (pg_catalog.has_table_privilege('dz23_app', 'public.pos_sale_sales_sync', 'SELECT')
          AND pg_catalog.has_table_privilege('dz23_app', 'public.pos_sale_sales_sync', 'INSERT')
          AND pg_catalog.has_column_privilege('dz23_app', 'public.pos_sale_sales_sync', 'status', 'UPDATE')) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX13_APP_ACCESS_MISSING' USING DETAIL = 'pos_sale_sales_sync';
  END IF;
END
$f2_fix13_check$;

SET LOCAL search_path TO DEFAULT;
