-- F2-FIX16: correções da revisão final da F2 (vendas, LGPD do link do orçamento, remoção da demonstração
-- e relatório do corte do legado). Migração para a frente; roda na transação do motor, como dz23_migrator.
-- Não apaga dado.
--
-- 1. Documento de venda travado (I-2 e I-4): dz23_private.sales_document_guard recriado (mesma
--    assinatura, mesmo dono dz23_migrator, SECURITY DEFINER, search_path fixo) com duas mudanças:
--    a) o vendedor (salesperson_id) NÃO muda mais em documento travado — a venda confirmada já gerou
--       comissão e conta no relatório "por vendedor". Única exceção: LIGAR o vendedor numa venda que
--       ficou sem nenhum (OLD.salesperson_id IS NULL), o que o PDV faz quando o vendedor é cadastrado
--       depois da venda (gera a comissão na mesma transação). Trocar ou tirar: SALE_LOCKED.
--    b) remover a demonstração (DELETE /api/demo-data, F2-I1): orçamento de DEMONSTRAÇÃO (is_demo) que
--       foi convertido, recusado ou decidido pelo link fica travado e o UPDATE de deleted_at era recusado
--       (SALE_LOCKED) — a remoção inteira desfazia. Exceção fechada, no padrão da FIX13: deleted_at pode
--       passar de NULL para preenchido quando a chave local da transação dz23.demo_removal está 'on' (o
--       repositório da demonstração liga só em volta desse UPDATE e desliga logo depois) E OLD.is_demo.
--       Documento real (is_demo = false) nunca usa a exceção; nada mais muda nela.
--    A exceção da LGPD (fiscal_notes com dz23.privacy_sales_redaction) continua igual.
--
-- 2. LGPD do link do orçamento (I-3 e M-4): a anonimização do titular passa a chamar
--    dz23_private.privacy_redact_quote_links(tenant, empresa, pessoa) (SECURITY DEFINER, dono
--    dz23_migrator, search_path fixo, EXECUTE só para dz23_app), que confere a empresa da transação e a
--    pessoa já anonimizada (como privacy_redact_stage_history) e, para os documentos da pessoa:
--      - revoga todo link ainda ativo (revoked_at; revogado é final e a página pública para de servir);
--      - troca decision_name por "Titular anonimizado" e apaga decision_comment e decision_ip_hash;
--      - troca quote_share_email_sends.recipient_masked por "removido (LGPD)" (o hash fica: só serve para
--        contar o limite de envios e não é reversível);
--      - troca o motivo dos eventos gerados pela decisão pelo link (sales_document_events com created_by
--        'cliente-link:<id>' e motivo "Decisão do cliente pelo link: <nome> — <comentário>") por
--        "Decisão do cliente pelo link (titular anonimizado)".
--    O app continua sem UPDATE em sales_document_events e quote_share_email_sends (só a função grava,
--    com o papel do dono). O gatilho dz23_private.quote_share_link_guard (decisão final) ganha a mesma
--    exceção fechada: os campos da decisão só mudam com a chave local dz23.privacy_quote_link_redaction
--    ligada (a função liga em volta do UPDATE) E a pessoa do documento já anonimizada. Devolve as contagens.
--
-- 3. Relatório do corte do legado (I-5): as migrações 001800 e 002600 chamavam
--    dz23_private.f2_sync_legacy_records com PERFORM e jogavam fora o retorno (contagens e a lista do que
--    não migrou). Nenhum ambiente de produção recebeu essas migrações; para não alterar migração já
--    aplicada, esta roda a cópia de novo (idempotente: o que já migrou conta como "sem mudança") para toda
--    empresa com registro antigo e GRAVA o retorno em public.legacy_migration_reports (RLS ligado e
--    forçado; o app só lê a da empresa da transação). Se algum registro sair com 'erro_banco', a migração
--    FALHA (RAISE) com a contagem por empresa — erro de banco engolido some com dado do cliente sem aviso;
--    seguir exige decisão da dona (corrigir o dado antigo e rodar de novo). A leitura é
--    GET /api/legacy-migration-report (F2-FIX16) e a tela de Importação mostra o aviso.
--
-- lock_timeout curto: CREATE TABLE/TRIGGER e ALTER TABLE ... DISABLE TRIGGER pegam trava forte; com fila
-- de bloqueio, falha rápido em vez de parar a API. Reversão manual: scripts/down/20261202003200_f2_fix16_vendas_lgpd_demo_legado.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_fix16_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX16_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.sales_documents', 'public.sales_document_events', 'public.parties', 'public.quote_share_links',
    'public.quote_share_email_sends', 'public.workspace_records'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F2_FIX16_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações da F2 até a 20261202003000 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.sales_document_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.quote_share_link_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f2_sync_legacy_records(text, text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_FIX16_DEPENDENCY_MISSING:%', 'funções da 000700/001800/001900/003000'
      USING HINT = 'As migrações 20261202000700, 20261202001800, 20261202001900 e 20261202003000 precisam estar aplicadas.';
  END IF;
END
$f2_fix16_role$;

-- ------------------------------------------------------------------------------------------------
-- 1. Guarda do documento de venda: vendedor travado; remoção lógica da demonstração.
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
    IF OLD.salesperson_id IS NULL AND NEW.salesperson_id IS NOT NULL THEN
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

-- ------------------------------------------------------------------------------------------------
-- 2. LGPD do link do orçamento.
-- ------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.quote_share_link_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_redaction boolean := false;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.document_id IS DISTINCT FROM OLD.document_id
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'QUOTE_LINK_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Documento, hash do token, validade e dados de criação de um link não mudam.';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'QUOTE_LINK_REVOKED_FINAL' USING ERRCODE = '42501',
      DETAIL = 'Link revogado continua revogado.';
  END IF;
  IF OLD.viewed_at IS NOT NULL AND NEW.viewed_at IS DISTINCT FROM OLD.viewed_at THEN
    RAISE EXCEPTION 'QUOTE_LINK_VIEW_FINAL' USING ERRCODE = '42501',
      DETAIL = 'A primeira visualização é gravada uma vez só.';
  END IF;
  -- F2-FIX16: a anonimização do titular redige nome, comentário e IP da decisão — só com a chave local da
  -- transação ligada (privacy_redact_quote_links) e só de documento de pessoa já anonimizada; o momento
  -- e o sentido da decisão (decided_at, decision) nunca mudam.
  IF pg_catalog.current_setting('dz23.privacy_quote_link_redaction', true) = 'on'
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
     AND NEW.decision IS NOT DISTINCT FROM OLD.decision
     AND EXISTS (SELECT 1 FROM public.sales_documents d
                   JOIN public.parties p ON p.tenant_id = d.tenant_id AND p.company_id = d.company_id AND p.id = d.party_id
                  WHERE d.tenant_id = OLD.tenant_id AND d.company_id = OLD.company_id AND d.id = OLD.document_id
                    AND p.anonymized_at IS NOT NULL) THEN
    v_redaction := true;
  END IF;
  IF OLD.decided_at IS NOT NULL AND NOT v_redaction
     AND (NEW.decided_at IS DISTINCT FROM OLD.decided_at
          OR NEW.decision IS DISTINCT FROM OLD.decision
          OR NEW.decision_name IS DISTINCT FROM OLD.decision_name
          OR NEW.decision_comment IS DISTINCT FROM OLD.decision_comment
          OR NEW.decision_ip_hash IS DISTINCT FROM OLD.decision_ip_hash) THEN
    RAISE EXCEPTION 'QUOTE_LINK_DECISION_FINAL' USING ERRCODE = '42501',
      DETAIL = 'A decisão do cliente pelo link é final.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.quote_share_link_guard() FROM PUBLIC;

CREATE FUNCTION dz23_private.privacy_redact_quote_links(p_tenant_id text, p_company_id text, p_party_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $redact$
DECLARE
  v_actor CONSTANT text := 'system:lgpd-anonimizacao';
  v_name CONSTANT text := 'Titular anonimizado';
  v_event_reason CONSTANT text := 'Decisão do cliente pelo link (titular anonimizado)';
  v_links integer := 0;
  v_emails integer := 0;
  v_events integer := 0;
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
      DETAIL = 'Só a pessoa já anonimizada desta empresa tem os links de orçamento limpos.';
  END IF;

  -- A exceção do gatilho da decisão final: chave local da transação, ligada só em volta deste UPDATE.
  PERFORM pg_catalog.set_config('dz23.privacy_quote_link_redaction', 'on', true);
  UPDATE public.quote_share_links l
     SET revoked_at = COALESCE(l.revoked_at, pg_catalog.now()),
         decision_name = CASE WHEN l.decided_at IS NULL THEN NULL ELSE v_name END,
         decision_comment = NULL,
         decision_ip_hash = NULL,
         updated_by = v_actor
   WHERE l.tenant_id = p_tenant_id AND l.company_id = p_company_id
     AND (l.revoked_at IS NULL OR l.decision_comment IS NOT NULL OR l.decision_ip_hash IS NOT NULL
          OR (l.decided_at IS NOT NULL AND l.decision_name IS DISTINCT FROM v_name))
     AND EXISTS (SELECT 1 FROM public.sales_documents d
                  WHERE d.tenant_id = l.tenant_id AND d.company_id = l.company_id AND d.id = l.document_id
                    AND d.party_id = p_party_id);
  GET DIAGNOSTICS v_links = ROW_COUNT;
  PERFORM pg_catalog.set_config('dz23.privacy_quote_link_redaction', '', true);

  UPDATE public.quote_share_email_sends s
     SET recipient_masked = 'removido (LGPD)', updated_at = pg_catalog.now(), updated_by = v_actor
   WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id
     AND s.recipient_masked <> 'removido (LGPD)'
     AND EXISTS (SELECT 1 FROM public.sales_documents d
                  WHERE d.tenant_id = s.tenant_id AND d.company_id = s.company_id AND d.id = s.document_id
                    AND d.party_id = p_party_id);
  GET DIAGNOSTICS v_emails = ROW_COUNT;

  UPDATE public.sales_document_events e
     SET reason = v_event_reason, updated_by = v_actor
   WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id
     AND e.created_by LIKE 'cliente-link:%'
     AND e.reason IS NOT NULL AND e.reason <> v_event_reason
     AND EXISTS (SELECT 1 FROM public.sales_documents d
                  WHERE d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.id = e.document_id
                    AND d.party_id = p_party_id);
  GET DIAGNOSTICS v_events = ROW_COUNT;

  RETURN pg_catalog.jsonb_build_object('links', v_links, 'emails', v_emails, 'events', v_events);
END;
$redact$;
ALTER FUNCTION dz23_private.privacy_redact_quote_links(text, text, uuid) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.privacy_redact_quote_links(text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_redact_quote_links(text, text, uuid) TO dz23_app;

-- ------------------------------------------------------------------------------------------------
-- 3. Relatório do corte do legado.
-- ------------------------------------------------------------------------------------------------
CREATE TABLE public.legacy_migration_reports (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    migration text NOT NULL,
    counts jsonb DEFAULT '{}'::jsonb NOT NULL,
    not_migrated jsonb DEFAULT '[]'::jsonb NOT NULL,
    not_migrated_count integer DEFAULT 0 NOT NULL,
    warnings jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text DEFAULT 'system:migracao-f2-fix16'::text NOT NULL,
    updated_by text DEFAULT 'system:migracao-f2-fix16'::text NOT NULL,
    CONSTRAINT legacy_migration_reports_pkey PRIMARY KEY (id),
    CONSTRAINT legacy_migration_reports_scope_key UNIQUE (tenant_id, company_id, migration),
    CONSTRAINT legacy_migration_reports_scope_check CHECK ((pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200) AND (pg_catalog.char_length(company_id) BETWEEN 1 AND 200)),
    CONSTRAINT legacy_migration_reports_migration_check CHECK (pg_catalog.char_length(migration) BETWEEN 1 AND 200),
    CONSTRAINT legacy_migration_reports_shape_check CHECK (pg_catalog.jsonb_typeof(counts) = 'object' AND pg_catalog.jsonb_typeof(not_migrated) = 'array'
      AND pg_catalog.jsonb_typeof(warnings) = 'array' AND not_migrated_count = pg_catalog.jsonb_array_length(not_migrated)),
    CONSTRAINT legacy_migration_reports_actor_check CHECK ((pg_catalog.char_length(created_by) BETWEEN 1 AND 200) AND (pg_catalog.char_length(updated_by) BETWEEN 1 AND 200))
);

COMMENT ON TABLE public.legacy_migration_reports IS 'F2-FIX16: retorno da cópia do legado (dz23_private.f2_sync_legacy_records) por empresa — contagens, o que não migrou (recurso, id, motivo; sem dado pessoal) e avisos. Gravado só pela migração; o app só lê a da empresa da transação.';

ALTER TABLE public.legacy_migration_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.legacy_migration_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY legacy_migration_reports_app_select ON public.legacy_migration_reports FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY legacy_migration_reports_migrator ON public.legacy_migration_reports TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente antes do GRANT; o app só lê.
REVOKE ALL ON TABLE public.legacy_migration_reports FROM PUBLIC;
REVOKE ALL ON TABLE public.legacy_migration_reports FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT ON TABLE public.legacy_migration_reports TO dz23_app;

-- A cópia de novo (idempotente), gravando o retorno. O gatilho de atividade fica desligado só aqui (a
-- marca __migratedTo não é edição de usuário), como na 001800 e na 002600.
ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;
DO $f2_fix16_legacy$
DECLARE
  scope record;
  v_result jsonb;
  v_not jsonb;
  v_errors integer;
  v_failed text[] := ARRAY[]::text[];
BEGIN
  FOR scope IN
    SELECT DISTINCT w.tenant_id, w.company_id FROM public.workspace_records w
     WHERE w.resource IN ('contacts', 'products', 'pos-commission-rules', 'deals', 'pos-quotes', 'contracts') AND w.deleted_at IS NULL
     ORDER BY w.tenant_id, w.company_id
  LOOP
    v_result := dz23_private.f2_sync_legacy_records(scope.tenant_id, scope.company_id);
    v_not := COALESCE(v_result -> 'notMigrated', '[]'::jsonb);
    IF pg_catalog.jsonb_typeof(v_not) <> 'array' THEN
      v_not := '[]'::jsonb;
    END IF;
    INSERT INTO public.legacy_migration_reports AS r (tenant_id, company_id, migration, counts, not_migrated, not_migrated_count, warnings)
    VALUES (scope.tenant_id, scope.company_id, '20261202003200_f2_fix16_vendas_lgpd_demo_legado',
            COALESCE(v_result -> 'counts', '{}'::jsonb), v_not, pg_catalog.jsonb_array_length(v_not),
            CASE WHEN pg_catalog.jsonb_typeof(v_result -> 'warnings') = 'array' THEN v_result -> 'warnings' ELSE '[]'::jsonb END)
    ON CONFLICT (tenant_id, company_id, migration) DO UPDATE
      SET counts = EXCLUDED.counts, not_migrated = EXCLUDED.not_migrated, not_migrated_count = EXCLUDED.not_migrated_count,
          warnings = EXCLUDED.warnings, updated_at = pg_catalog.now();
    SELECT pg_catalog.count(*)::integer INTO v_errors
      FROM pg_catalog.jsonb_array_elements(v_not) AS item(value)
     WHERE item.value ->> 'reason' = 'erro_banco';
    IF v_errors > 0 THEN
      v_failed := v_failed || pg_catalog.format('%s/%s: %s', scope.tenant_id, scope.company_id, v_errors);
    END IF;
  END LOOP;
  IF pg_catalog.cardinality(v_failed) > 0 THEN
    RAISE EXCEPTION 'DZ23_F2_FIX16_LEGACY_DB_ERRORS' USING ERRCODE = '23514',
      DETAIL = 'Registros antigos com erro de banco na cópia (empresa: quantidade): ' || pg_catalog.array_to_string(v_failed, '; '),
      HINT = 'Nada desta migração foi gravado. Rode SELECT dz23_private.f2_sync_legacy_records(inquilino, empresa) como dz23_migrator para ver a lista (id, SQLSTATE, restrição), corrija o registro antigo e rode as migrações de novo.';
  END IF;
  -- A marca nos produtos enfileira o gatilho adiado de estoque (só confere e sai); com evento pendente o
  -- ALTER TABLE abaixo é recusado (55006): dispara agora e volta a adiar na conferência final.
  SET CONSTRAINTS public.trg_product_stock_ledger IMMEDIATE;
END
$f2_fix16_legacy$;
ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;

-- Conferência final: guardas e função com o dono, o modo e o search_path certos, sem EXECUTE público; a
-- tabela do relatório com RLS forçado, políticas exatas e o app só lendo. Falta ou sobra: a migração falha.
DO $f2_fix16_check$
DECLARE
  v_migrator oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_migrator');
  runtime_role text;
  expected_policies text[] := ARRAY['legacy_migration_reports_app_select', 'legacy_migration_reports_migrator'];
BEGIN
  SET CONSTRAINTS public.trg_product_stock_ledger DEFERRED;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid IN ('dz23_private.sales_document_guard()'::pg_catalog.regprocedure, 'dz23_private.privacy_redact_quote_links(text, text, uuid)'::pg_catalog.regprocedure)
       AND p.prosecdef AND p.proowner = v_migrator AND p.proconfig @> ARRAY['search_path=pg_catalog']
    HAVING pg_catalog.count(*) = 2
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX16_FUNCTION_INVALID' USING DETAIL = 'sales_document_guard/privacy_redact_quote_links';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'dz23_private.quote_share_link_guard()'::pg_catalog.regprocedure
       AND (p.prosecdef OR NOT (p.proconfig @> ARRAY['search_path=pg_catalog']))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX16_FUNCTION_INVALID' USING DETAIL = 'quote_share_link_guard precisa ser SECURITY INVOKER com search_path fixo';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid IN ('dz23_private.sales_document_guard()'::pg_catalog.regprocedure, 'dz23_private.quote_share_link_guard()'::pg_catalog.regprocedure,
                     'dz23_private.privacy_redact_quote_links(text, text, uuid)'::pg_catalog.regprocedure)
       AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX16_FUNCTION_PUBLIC';
  END IF;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.privacy_redact_quote_links(text, text, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F2_FIX16_APP_ACCESS_MISSING' USING DETAIL = 'privacy_redact_quote_links';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_redact_quote_links(text, text, uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F2_FIX16_FUNCTION_EXPOSED:%', runtime_role;
    END IF;
  END LOOP;
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.sales_document_events', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('dz23_app', 'public.quote_share_email_sends', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F2_FIX16_PRIVILEGE:dz23_app' USING DETAIL = 'sales_document_events/quote_share_email_sends continuam sem UPDATE para o app';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
     WHERE c.oid = 'public.legacy_migration_reports'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX16_RLS_MISSING' USING DETAIL = 'legacy_migration_reports';
  END IF;
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
     WHERE p.polrelid = 'public.legacy_migration_reports'::pg_catalog.regclass AND p.polname = ANY (expected_policies)
  ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
     WHERE p.polrelid = 'public.legacy_migration_reports'::pg_catalog.regclass AND NOT (p.polname = ANY (expected_policies))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX16_POLICY_MISSING' USING DETAIL = 'legacy_migration_reports';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(runtime_role, 'public.legacy_migration_reports', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'public.legacy_migration_reports', 'INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'DZ23_F2_FIX16_PRIVILEGE:%', runtime_role USING DETAIL = 'legacy_migration_reports';
    END IF;
    IF runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.legacy_migration_reports', 'SELECT') THEN
      RAISE EXCEPTION 'DZ23_F2_FIX16_PRIVILEGE:%', runtime_role USING DETAIL = 'legacy_migration_reports';
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.legacy_migration_reports', 'SELECT') THEN
    RAISE EXCEPTION 'DZ23_F2_FIX16_APP_ACCESS_MISSING' USING DETAIL = 'legacy_migration_reports';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.workspace_records'::pg_catalog.regclass AND t.tgname = 'trg_workspace_activity' AND t.tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX16_TRIGGER_MISSING' USING DETAIL = 'trg_workspace_activity';
  END IF;
END
$f2_fix16_check$;

SET LOCAL search_path TO DEFAULT;
