-- F2-FIX18: última correção antes da passagem da F2 (parecer Codex da FIX15/16, observações do
-- verificador e pendência da FIX17). Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Não cria tabela e não apaga linha de negócio.
--
-- 1. Perfil pronto "vendedor" sem credit_checks (decisão do coordenador; plano F2, J2: o vendedor "não
--    vê o detalhe da consulta de crédito"). O vendedor vê só a situação de crédito da pessoa
--    (creditStatus, com customers.view); a pontuação e o histórico (GET /api/parties/:id/credit-checks)
--    exigem credit_checks.view e passam a responder 403 para ele.
--    a) As concessões credit_checks dos perfis PRONTOS (is_system, preset_key 'vendedor') já gravados
--       saem. Perfil pronto é imutável para a aplicação (gatilho trg_access_profile_grants_system_guard
--       da F1-FIX1): o que está gravado é sempre o padrão, nunca uma edição da empresa. Perfil próprio
--       (is_system = false), mesmo copiado do vendedor, NÃO muda — a empresa decidiu o que ele tem.
--    b) dz23_private.provision_company_access_presets recriada (mesma assinatura, SECURITY DEFINER,
--       dono dz23_migrator, search_path fixo, EXECUTE só para dz23_app) com a matriz de presets.ts
--       sem a linha ('vendedor', 'credit_checks'): empresa nova não ganha a concessão.
--
-- 2. Vendedor em documento travado (observação do verificador sobre a 003200): ligar o vendedor numa
--    venda que ficou sem nenhum vale SÓ para venda confirmada (como o app, sales-prepare
--    attachingSalesperson). Orçamento convertido/recusado, pedido faturado e venda cancelada seguem
--    travados (SALE_LOCKED). dz23_private.sales_document_guard recriada com a mesma assinatura e dono.
--
-- 3. Item ou variação do catálogo excluídos (o equivalente de party_reference_alive da FIX15):
--    dz23_private.catalog_reference_alive (gatilho BEFORE INSERT OR UPDATE OF item_id, variant_id em
--    sales_document_items — orçamento, pedido e venda — e sales_contract_items) trava o item (e a
--    variação) FOR KEY SHARE, a mesma trava da FK, e recusa apontar para linha com deleted_at
--    preenchido: 23503 com o nome da FK da tabela (<tabela>_item_fkey / <tabela>_variant_fkey), que os
--    repositórios já traduzem para "item não encontrado". A exclusão do item pela API trava o item
--    FOR UPDATE antes de conferir o uso (FIX17), então a corrida fecha nos dois sentidos.
--
-- 4. Título do Financeiro para pessoa excluída (pendência da FIX17): o título é workspace_records
--    (resource 'finance') com a pessoa em data.partyId (sem coluna nem FK). dz23_private.finance_party_alive
--    (gatilho BEFORE INSERT OR UPDATE OF data, resource, deleted_at, só quando NEW.resource = 'finance')
--    trava a pessoa FOR KEY SHARE (o guarda de exclusão de pessoa sobe para FOR UPDATE e espera) e recusa
--    título vivo apontando para pessoa excluída: 23503 PARTY_DELETED. partyId fora do formato uuid ou de
--    pessoa que não existe nesta empresa não é conferido aqui (registro antigo; a API valida a pessoa).
--
-- Funções novas: SECURITY INVOKER (o RLS de quem grava vale), search_path fixo, dono dz23_migrator e sem
-- EXECUTE para PUBLIC. O migrador (dz23_migrator ou superusuário: manutenção e cópia do legado) passa
-- nos dois gatilhos novos, como na FIX15. O bloco final confere tudo (falha fechada), inclusive o dono
-- (proowner) das funções SECURITY DEFINER recriadas.
--
-- Item 8 do pedido (LGPD do link): um link com decision_name preenchido e decided_at nulo NÃO existe —
-- quote_share_links_decided_check (001900) exige decided_at, decision e decision_name juntos. O filtro
-- de privacy_redact_quote_links fica como está (provado em f2-fix18.integration.test.ts).
--
-- lock_timeout curto: CREATE TRIGGER pega trava forte nas tabelas; com fila de bloqueio, falha rápido em
-- vez de parar a API. Reversão manual: scripts/down/20261202003400_f2_fix18_vendedor_credito_guardas.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_fix18_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX18_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.access_profiles', 'public.access_profile_grants', 'public.sales_documents',
    'public.sales_document_items', 'public.sales_contract_items', 'public.catalog_items', 'public.catalog_item_variants',
    'public.workspace_records', 'public.parties'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F2_FIX18_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações da F2 até a 20261202003300 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.sales_document_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.party_delete_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_FIX18_DEPENDENCY_MISSING:%', 'funções da 000100/003200/003300'
      USING HINT = 'As migrações 20261202000100, 20261202003200 e 20261202003300 precisam estar aplicadas.';
  END IF;
END
$f2_fix18_role$;

-- ------------------------------------------------------------------------------------------------
-- 1a. Perfis prontos "vendedor" já gravados perdem credit_checks (o dono da tabela passa no guarda).
-- ------------------------------------------------------------------------------------------------
DELETE FROM public.access_profile_grants AS grant_row
 USING public.access_profiles AS profile
 WHERE grant_row.profile_id = profile.id
   AND grant_row.tenant_id = profile.tenant_id
   AND grant_row.company_id = profile.company_id
   AND profile.is_system
   AND profile.preset_key = 'vendedor'
   AND grant_row.resource = 'credit_checks';

-- ------------------------------------------------------------------------------------------------
-- 1b. Provisionamento dos perfis prontos sem ('vendedor', 'credit_checks').
-- ------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION dz23_private.provision_company_access_presets(p_tenant_id text, p_company_id text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $provision$
DECLARE
  created integer;
  presets integer;
BEGIN
  -- A empresa tem de existir e ser do inquilino passado. Não lê variáveis de sessão: quem chama
  -- (dz23_app) pode defini-las. A função só cria os perfis prontos e as concessões que faltam.
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_tenant_id = '' OR p_company_id = ''
     OR NOT EXISTS (
       SELECT 1
       FROM public.companies AS company
       WHERE company.id::text = p_company_id
         AND company.tenant_id = p_tenant_id
     ) THEN
    RAISE EXCEPTION 'ACCESS_PRESETS_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A empresa pedida não existe ou não é do inquilino informado.';
  END IF;

  INSERT INTO public.access_profiles (tenant_id, company_id, name, preset_key, is_system)
  SELECT p_tenant_id, p_company_id, preset.name, preset.preset_key, true
  FROM (VALUES
      ('dono', 'Dono'),
      ('administrador', 'Administrador'),
      ('financeiro', 'Financeiro'),
      ('vendedor', 'Vendedor'),
      ('comprador', 'Comprador'),
      ('atendente', 'Atendente'),
      ('contador', 'Contador'),
      ('somente_leitura', 'Somente leitura')
  ) AS preset(preset_key, name)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS created = ROW_COUNT;

  INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only)
  SELECT profile.id, profile.tenant_id, profile.company_id, preset_grant.resource, preset_grant.actions, preset_grant.own_only
  FROM public.access_profiles AS profile
  JOIN (VALUES
      ('dono', 'customers', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'products', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'sales', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'purchases', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'inventory', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'pos', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'finance_receivables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'finance_payables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'bank_accounts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'fiscal', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'reports', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'inbox', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'tasks', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'calendar', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'documents', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'contracts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'sofia', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'settings', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'users', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'audit', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'suppliers', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'commissions', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'credit_checks', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'data_imports', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'privacy_requests', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'customers', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'products', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'sales', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'purchases', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'inventory', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'pos', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'finance_receivables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'finance_payables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'bank_accounts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'fiscal', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'reports', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'inbox', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'tasks', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'calendar', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'documents', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'contracts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'sofia', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'settings', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'users', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'audit', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'suppliers', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'commissions', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'credit_checks', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'data_imports', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'privacy_requests', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'finance_receivables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'finance_payables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'bank_accounts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('financeiro', 'purchases', ARRAY['view']::text[], false),
      ('financeiro', 'fiscal', ARRAY['view']::text[], false),
      ('financeiro', 'reports', ARRAY['view']::text[], false),
      ('financeiro', 'audit', ARRAY['view']::text[], false),
      ('financeiro', 'documents', ARRAY['view', 'create']::text[], false),
      ('financeiro', 'suppliers', ARRAY['view', 'create', 'edit']::text[], false),
      ('financeiro', 'commissions', ARRAY['view', 'approve']::text[], false),
      ('financeiro', 'credit_checks', ARRAY['view', 'create']::text[], false),
      ('vendedor', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('vendedor', 'products', ARRAY['view']::text[], false),
      ('vendedor', 'sales', ARRAY['view', 'create', 'edit']::text[], true),
      ('vendedor', 'inbox', ARRAY['view', 'create']::text[], false),
      ('vendedor', 'tasks', ARRAY['view', 'create', 'edit']::text[], false),
      ('vendedor', 'calendar', ARRAY['view', 'create', 'edit']::text[], false),
      ('vendedor', 'commissions', ARRAY['view']::text[], true),
      ('comprador', 'purchases', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'products', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'inventory', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'finance_payables', ARRAY['view', 'create']::text[], false),
      ('comprador', 'suppliers', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'inbox', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'tasks', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'calendar', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'sales', ARRAY['view']::text[], false),
      ('atendente', 'privacy_requests', ARRAY['view', 'create']::text[], false),
      ('contador', 'finance_receivables', ARRAY['view']::text[], false),
      ('contador', 'finance_payables', ARRAY['view']::text[], false),
      ('contador', 'bank_accounts', ARRAY['view']::text[], false),
      ('contador', 'fiscal', ARRAY['view']::text[], false),
      ('contador', 'reports', ARRAY['view']::text[], false),
      ('contador', 'audit', ARRAY['view']::text[], false),
      ('contador', 'customers', ARRAY['view']::text[], false),
      ('contador', 'purchases', ARRAY['view']::text[], false),
      ('contador', 'suppliers', ARRAY['view']::text[], false),
      ('contador', 'commissions', ARRAY['view']::text[], false),
      ('somente_leitura', 'customers', ARRAY['view']::text[], false),
      ('somente_leitura', 'products', ARRAY['view']::text[], false),
      ('somente_leitura', 'sales', ARRAY['view']::text[], false),
      ('somente_leitura', 'purchases', ARRAY['view']::text[], false),
      ('somente_leitura', 'inventory', ARRAY['view']::text[], false),
      ('somente_leitura', 'pos', ARRAY['view']::text[], false),
      ('somente_leitura', 'finance_receivables', ARRAY['view']::text[], false),
      ('somente_leitura', 'finance_payables', ARRAY['view']::text[], false),
      ('somente_leitura', 'bank_accounts', ARRAY['view']::text[], false),
      ('somente_leitura', 'fiscal', ARRAY['view']::text[], false),
      ('somente_leitura', 'reports', ARRAY['view']::text[], false),
      ('somente_leitura', 'inbox', ARRAY['view']::text[], false),
      ('somente_leitura', 'tasks', ARRAY['view']::text[], false),
      ('somente_leitura', 'calendar', ARRAY['view']::text[], false),
      ('somente_leitura', 'documents', ARRAY['view']::text[], false),
      ('somente_leitura', 'contracts', ARRAY['view']::text[], false),
      ('somente_leitura', 'sofia', ARRAY['view']::text[], false),
      ('somente_leitura', 'suppliers', ARRAY['view']::text[], false),
      ('somente_leitura', 'commissions', ARRAY['view']::text[], false),
      ('somente_leitura', 'data_imports', ARRAY['view']::text[], false)
  ) AS preset_grant(preset_key, resource, actions, own_only) ON preset_grant.preset_key = profile.preset_key
  WHERE profile.tenant_id = p_tenant_id
    AND profile.company_id = p_company_id
    AND profile.is_system
  ON CONFLICT (profile_id, resource) DO NOTHING;

  SELECT pg_catalog.count(*) INTO presets
  FROM public.access_profiles AS profile
  WHERE profile.tenant_id = p_tenant_id AND profile.company_id = p_company_id AND profile.is_system;
  IF presets <> 8 THEN
    RAISE EXCEPTION 'ACCESS_PRESETS_INCOMPLETE' USING ERRCODE = '23514',
      DETAIL = pg_catalog.format('A empresa ficou com %s perfis prontos em vez de 8.', presets);
  END IF;
  RETURN created;
END;
$provision$;
ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;

-- ------------------------------------------------------------------------------------------------
-- 2. Guarda do documento de venda: ligar vendedor só em venda confirmada.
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
-- 3. Linha de venda/orçamento/pedido/contrato não aponta para item ou variação excluídos.
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.catalog_reference_alive() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $catalog_alive$
DECLARE
  v_deleted_at timestamp with time zone;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.item_id IS NOT DISTINCT FROM OLD.item_id AND NEW.variant_id IS NOT DISTINCT FROM OLD.variant_id THEN
    RETURN NEW;
  END IF;
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RETURN NEW;
  END IF;
  IF NEW.item_id IS NOT NULL THEN
    -- FOR KEY SHARE: a mesma trava da FK. Exclusão em andamento (a API trava o item FOR UPDATE) faz
    -- esperar; depois do commit dela a linha é relida e já vem excluída.
    SELECT i.deleted_at INTO v_deleted_at
      FROM public.catalog_items i
     WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.id = NEW.item_id
       FOR KEY SHARE;
    IF FOUND AND v_deleted_at IS NOT NULL THEN
      RAISE EXCEPTION USING
        ERRCODE = '23503',
        MESSAGE = 'CATALOG_ITEM_DELETED',
        CONSTRAINT = TG_TABLE_NAME || '_item_fkey',
        DETAIL = 'O item foi excluído do catálogo: escolha outro item.';
    END IF;
  END IF;
  IF NEW.variant_id IS NOT NULL THEN
    SELECT v.deleted_at INTO v_deleted_at
      FROM public.catalog_item_variants v
     WHERE v.tenant_id = NEW.tenant_id AND v.company_id = NEW.company_id AND v.item_id = NEW.item_id AND v.id = NEW.variant_id
       FOR KEY SHARE;
    IF FOUND AND v_deleted_at IS NOT NULL THEN
      RAISE EXCEPTION USING
        ERRCODE = '23503',
        MESSAGE = 'CATALOG_VARIANT_DELETED',
        CONSTRAINT = TG_TABLE_NAME || '_variant_fkey',
        DETAIL = 'A variação foi excluída do catálogo: escolha outra.';
    END IF;
  END IF;
  -- Item ou variação inexistentes: a FK composta da tabela recusa (mesmo código, mesma tradução).
  RETURN NEW;
END;
$catalog_alive$;
ALTER FUNCTION dz23_private.catalog_reference_alive() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.catalog_reference_alive() FROM PUBLIC;

CREATE TRIGGER trg_sales_document_items_catalog_alive BEFORE INSERT OR UPDATE OF item_id, variant_id ON public.sales_document_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_reference_alive();
CREATE TRIGGER trg_sales_contract_items_catalog_alive BEFORE INSERT OR UPDATE OF item_id, variant_id ON public.sales_contract_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_reference_alive();

-- ------------------------------------------------------------------------------------------------
-- 4. Título do Financeiro não aponta para pessoa excluída.
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.finance_party_alive() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $finance_party$
DECLARE
  v_party text := NEW.data ->> 'partyId';
  v_deleted_at timestamp with time zone;
BEGIN
  IF NEW.resource IS DISTINCT FROM 'finance' OR NEW.deleted_at IS NOT NULL
     OR v_party IS NULL OR v_party !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.resource IS NOT DISTINCT FROM NEW.resource AND OLD.deleted_at IS NULL
     AND (OLD.data ->> 'partyId') IS NOT DISTINCT FROM v_party THEN
    RETURN NEW;
  END IF;
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RETURN NEW;
  END IF;
  -- FOR KEY SHARE: o guarda da exclusão de pessoa (party_delete_guard) sobe a trava para FOR UPDATE e
  -- espera este título; se a exclusão veio antes, a linha é relida depois do commit e vem excluída.
  SELECT p.deleted_at INTO v_deleted_at
    FROM public.parties p
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = v_party::uuid
     FOR KEY SHARE;
  IF FOUND AND v_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '23503',
      MESSAGE = 'PARTY_DELETED',
      DETAIL = 'A pessoa do título foi excluída: escolha outra pessoa.';
  END IF;
  RETURN NEW;
END;
$finance_party$;
ALTER FUNCTION dz23_private.finance_party_alive() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.finance_party_alive() FROM PUBLIC;

CREATE TRIGGER trg_workspace_records_finance_party_alive BEFORE INSERT OR UPDATE OF data, resource, deleted_at ON public.workspace_records
  FOR EACH ROW WHEN (NEW.resource = 'finance') EXECUTE FUNCTION dz23_private.finance_party_alive();

-- ------------------------------------------------------------------------------------------------
-- Conferência final (falha fechada).
-- ------------------------------------------------------------------------------------------------
DO $f2_fix18_check$
DECLARE
  v_migrator oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_app');
  v_function pg_catalog.regprocedure;
  v_trigger record;
BEGIN
  -- 1. Nenhum perfil pronto "vendedor" com credit_checks; o provisionamento não dá mais a concessão.
  -- (A política do migrador nas duas tabelas deixa ver todas as empresas; PERFORM + FOUND, sem trava de tabela.)
  PERFORM 1 FROM public.access_profile_grants g JOIN public.access_profiles p ON p.id = g.profile_id
   WHERE p.is_system AND p.preset_key = 'vendedor' AND g.resource = 'credit_checks';
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F2_FIX18_PRESET' USING DETAIL = 'vendedor ainda com credit_checks';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
              WHERE p.oid = 'dz23_private.provision_company_access_presets(text, text)'::pg_catalog.regprocedure
                AND pg_catalog.strpos(p.prosrc, '(''vendedor'', ''credit_checks''') > 0)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
              WHERE p.oid = 'dz23_private.provision_company_access_presets(text, text)'::pg_catalog.regprocedure
                AND pg_catalog.strpos(p.prosrc, '(''financeiro'', ''credit_checks''') > 0) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX18_PRESET' USING DETAIL = 'provision_company_access_presets';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                  WHERE p.oid = 'dz23_private.sales_document_guard()'::pg_catalog.regprocedure
                    AND pg_catalog.strpos(p.prosrc, 'OLD.kind = ''venda'' AND OLD.status = ''confirmada''') > 0) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX18_GUARD' USING DETAIL = 'sales_document_guard';
  END IF;

  -- SECURITY DEFINER recriadas: dono dz23_migrator (proowner), search_path fixo, sem PUBLIC.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.provision_company_access_presets(text, text)',
    'dz23_private.sales_document_guard()'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                    WHERE p.oid = v_function AND p.prosecdef AND p.proowner = v_migrator
                      AND p.proconfig @> ARRAY['search_path=pg_catalog']) THEN
      RAISE EXCEPTION 'DZ23_F2_FIX18_FUNCTION_OWNER:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                WHERE p.oid = v_function
                  AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F2_FIX18_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.provision_company_access_presets(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F2_FIX18_FUNCTION_GRANT:%', 'provision_company_access_presets';
  END IF;

  -- Funções novas: SECURITY INVOKER, dono dz23_migrator, search_path fixo, sem PUBLIC e sem o app.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.catalog_reference_alive()',
    'dz23_private.finance_party_alive()'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                    WHERE p.oid = v_function AND NOT p.prosecdef AND p.proowner = v_migrator
                      AND p.proconfig @> ARRAY['search_path=pg_catalog']) THEN
      RAISE EXCEPTION 'DZ23_F2_FIX18_FUNCTION_OWNER:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                WHERE p.oid = v_function
                  AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee IN (0, v_app)))) THEN
      RAISE EXCEPTION 'DZ23_F2_FIX18_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;

  -- Gatilhos novos ligados, na tabela e com a função certas.
  FOR v_trigger IN
    SELECT * FROM (VALUES
      ('public.sales_document_items'::pg_catalog.regclass, 'trg_sales_document_items_catalog_alive', 'dz23_private.catalog_reference_alive()'::pg_catalog.regprocedure),
      ('public.sales_contract_items'::pg_catalog.regclass, 'trg_sales_contract_items_catalog_alive', 'dz23_private.catalog_reference_alive()'::pg_catalog.regprocedure),
      ('public.workspace_records'::pg_catalog.regclass, 'trg_workspace_records_finance_party_alive', 'dz23_private.finance_party_alive()'::pg_catalog.regprocedure)
    ) AS expected(rel, name, fn)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
                    WHERE t.tgrelid = v_trigger.rel AND t.tgname = v_trigger.name AND t.tgfoid = v_trigger.fn
                      AND t.tgenabled = 'O' AND NOT t.tgisinternal) THEN
      RAISE EXCEPTION 'DZ23_F2_FIX18_TRIGGER_MISSING:%', v_trigger.name;
    END IF;
  END LOOP;
END
$f2_fix18_check$;

SET LOCAL search_path TO DEFAULT;
