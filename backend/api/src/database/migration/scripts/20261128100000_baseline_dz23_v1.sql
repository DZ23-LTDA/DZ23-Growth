/*
 * DZ23 — linha de base única do banco (v1).
 *
 * Substitui toda a cadeia de migrações anterior (guardada no repositório
 * arquivado). Gerada a partir de `pg_dump --schema-only --no-owner` de um banco
 * novo com a cadeia antiga aplicada pelo MigrationEngine, mais estas correções:
 *
 *  1. Grants da antiga 20261109120000 (fluxo de conta) no layout real de um
 *     banco novo: RPCs de identidade em `public`, outbox de redefinição de senha
 *     do worker em `dz23_api` (a tabela não tinha migração), tokens de
 *     redefinição para o worker e a política estreita de cadastro de credencial
 *     na tabela física `public.user_credentials`.
 *  2. F0-20: o papel da aplicação não tem privilégio direto nenhum em
 *     `dz23_api.users` — nem de tabela, nem por coluna, nem MAINTAIN (PG17),
 *     nem via PUBLIC. O bloco final revoga e falha fechado se sobrar algo.
 *
 * Sem dados. Papéis: criados aqui só se faltarem, sempre sem LOGIN e sem senha;
 * login e senha são definidos pelo operador fora do repositório.
 *
 * Cada migração roda numa transação do motor; por isso as configurações abaixo
 * são locais (SET LOCAL / set_config(..., true)) e não vazam para as próximas.
 */

SET LOCAL statement_timeout = 0;
SET LOCAL lock_timeout = 0;
SET LOCAL check_function_bodies = false;
SET LOCAL xmloption = content;
SET LOCAL client_min_messages = warning;
SET LOCAL row_security = off;

-- Papéis do DZ23. Nomes fixos: os grants abaixo usam esses nomes.
DO $roles$
DECLARE
  role_name text;
  configured_app_role text := pg_catalog.current_setting('dz23.app_role', true);
BEGIN
  IF configured_app_role IS NOT NULL AND pg_catalog.btrim(configured_app_role) <> ''
     AND configured_app_role <> 'dz23_app' THEN
    RAISE EXCEPTION 'DZ23_DATABASE_APP_ROLE_MUST_BE_dz23_app:%', configured_app_role;
  END IF;

  FOREACH role_name IN ARRAY ARRAY['dz23_migrator', 'dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier']
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      BEGIN
        EXECUTE pg_catalog.format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', role_name);
      EXCEPTION WHEN insufficient_privilege THEN
        RAISE EXCEPTION 'DZ23_DATABASE_ROLE_REQUIRED:%', role_name
          USING HINT = 'Crie o papel (NOSUPERUSER NOINHERIT NOBYPASSRLS) antes de rodar a migração.';
      END;
    END IF;
  END LOOP;

  -- Papéis de execução nunca podem ignorar RLS.
  FOREACH role_name IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier']
  LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles
      WHERE rolname = role_name AND (rolsuper OR rolbypassrls)
    ) THEN
      RAISE EXCEPTION 'DZ23_DATABASE_ROLE_MUST_NOT_BYPASS_RLS:%', role_name;
    END IF;
    -- Sem herança automática: um papel concedido a ele não amplia o que ele alcança.
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name AND rolinherit) THEN
      RAISE EXCEPTION 'DZ23_DATABASE_ROLE_MUST_BE_NOINHERIT:%', role_name;
    END IF;
  END LOOP;
END
$roles$;

SELECT pg_catalog.set_config('search_path', '', true);

-- SCHEMA: dz23_api
CREATE SCHEMA IF NOT EXISTS dz23_api;

-- SCHEMA: dz23_private
CREATE SCHEMA IF NOT EXISTS dz23_private;

-- EXTENSION: btree_gist
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;

-- FUNCTION: dz23_api.cleanup_operational_test_fixture(text)
CREATE FUNCTION dz23_api.cleanup_operational_test_fixture(p_user_id text) RETURNS TABLE(credentials integer, sessions integer, tenant_memberships integer, company_memberships integer, billing_customers integer, subscriptions integer, licenses integer, workspaces integer, companies integer, tenants integer, users integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE
  fixture_tenant_id text;
  fixture_company_id text;
  fixture_scope_count integer;
BEGIN
  SELECT min(customer.tenant_id), min(customer.company_id), count(DISTINCT (customer.tenant_id, customer.company_id))::integer
  INTO fixture_tenant_id, fixture_company_id, fixture_scope_count
  FROM dz23_api.billing_customers customer
  JOIN dz23_api.users account ON lower(account.email) = lower(customer.email)
  JOIN dz23_api.tenants tenant ON tenant.id::text = customer.tenant_id
  JOIN dz23_api.companies company
    ON company.id::text = customer.company_id
   AND company.tenant_id = customer.tenant_id
  WHERE account.id::text = p_user_id
    AND account.email ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'
    AND customer.metadata->>'source' = 'operational_test_user'
    AND tenant.slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'
    AND company.slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$';

  IF fixture_scope_count IS DISTINCT FROM 1
     OR fixture_tenant_id IS NULL
     OR fixture_company_id IS NULL THEN
    RAISE EXCEPTION 'single marked operational E2E scope required';
  END IF;

  PERFORM set_config('dz23.tenant_id', fixture_tenant_id, true);
  PERFORM set_config('dz23.company_id', fixture_company_id, true);

  RETURN QUERY
  SELECT *
  FROM dz23_api.cleanup_operational_test_fixture_scoped(p_user_id);
END
$_$;

-- FUNCTION: dz23_api.cleanup_operational_test_fixture_scoped(text)
CREATE FUNCTION dz23_api.cleanup_operational_test_fixture_scoped(p_user_id text) RETURNS TABLE(credentials integer, sessions integer, tenant_memberships integer, company_memberships integer, billing_customers integer, subscriptions integer, licenses integer, workspaces integer, companies integer, tenants integer, users integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE
  operational_email text;
  operational_user_id uuid;
  fixture_tenant_ids text[];
  fixture_company_ids text[];
  fixture_workspace_count integer;
BEGIN
  SELECT account.id, account.email
  INTO operational_user_id, operational_email
  FROM dz23_api.users account
  WHERE account.id::text = p_user_id
  FOR UPDATE;

  IF operational_email IS NULL
     OR operational_email !~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$' THEN
    RAISE EXCEPTION 'operational E2E user required';
  END IF;

  SELECT
    array_agg(DISTINCT customer.tenant_id),
    array_agg(DISTINCT customer.company_id)
  INTO fixture_tenant_ids, fixture_company_ids
  FROM dz23_api.billing_customers customer
  JOIN dz23_api.tenants tenant
    ON tenant.id::text = customer.tenant_id
  JOIN dz23_api.companies company
    ON company.id::text = customer.company_id
   AND company.tenant_id = customer.tenant_id
  WHERE lower(customer.email) = lower(operational_email)
    AND customer.metadata->>'source' = 'operational_test_user'
    AND tenant.slug ~ '^e2e-[a-z0-9]+(?:-[a-z0-9]+)*$'
    AND company.slug ~ '^e2e-[a-z0-9]+(?:-[a-z0-9]+)*$';

  IF coalesce(array_length(fixture_tenant_ids, 1), 0) = 0
     OR coalesce(array_length(fixture_company_ids, 1), 0) = 0 THEN
    RAISE EXCEPTION 'marked operational E2E scope required';
  END IF;

  -- An E2E identity must never be attached to a customer scope.  Check every
  -- membership, including inactive rows left by an earlier cleanup attempt.
  IF EXISTS (
    SELECT 1
    FROM dz23_api.tenant_memberships membership
    WHERE membership.user_id = operational_user_id::text
      AND NOT (membership.tenant_id = ANY(fixture_tenant_ids))
  ) OR EXISTS (
    SELECT 1
    FROM dz23_api.company_memberships membership
    WHERE membership.user_id = operational_user_id::text
      AND NOT (
        membership.tenant_id = ANY(fixture_tenant_ids)
        AND membership.company_id = ANY(fixture_company_ids)
      )
  ) THEN
    RAISE EXCEPTION 'operational E2E user has non-fixture memberships';
  END IF;

  -- Do not deactivate a scope that another identity or an unmarked company
  -- shares.  This is intentionally fail-closed rather than trying to guess.
  IF EXISTS (
    SELECT 1
    FROM dz23_api.tenant_memberships membership
    WHERE membership.tenant_id = ANY(fixture_tenant_ids)
      AND membership.user_id <> operational_user_id::text
  ) OR EXISTS (
    SELECT 1
    FROM dz23_api.company_memberships membership
    WHERE membership.tenant_id = ANY(fixture_tenant_ids)
      AND membership.user_id <> operational_user_id::text
  ) OR EXISTS (
    SELECT 1
    FROM dz23_api.companies company
    WHERE company.tenant_id = ANY(fixture_tenant_ids)
      AND NOT (company.id::text = ANY(fixture_company_ids))
  ) THEN
    RAISE EXCEPTION 'operational E2E scope is shared or contains unmarked companies';
  END IF;

  SELECT count(*)::integer
  INTO fixture_workspace_count
  FROM dz23_api.workspaces workspace
  WHERE workspace.tenant_id = ANY(fixture_tenant_ids)
    AND workspace.company_id = ANY(fixture_company_ids)
    AND workspace.slug ~ '^e2e-[a-z0-9]+(?:-[a-z0-9]+)*$';

  IF fixture_workspace_count = 0 OR EXISTS (
    SELECT 1
    FROM dz23_api.workspaces workspace
    WHERE workspace.tenant_id = ANY(fixture_tenant_ids)
      AND workspace.company_id = ANY(fixture_company_ids)
      AND workspace.deleted_at IS NULL
      AND workspace.slug !~ '^e2e-[a-z0-9]+(?:-[a-z0-9]+)*$'
  ) THEN
    RAISE EXCEPTION 'marked operational E2E workspace required';
  END IF;

  UPDATE dz23_api.user_credentials credential
  SET status = 'revoked', updated_at = clock_timestamp()
  WHERE credential.user_id = operational_user_id
    AND credential.status <> 'revoked';
  GET DIAGNOSTICS credentials = ROW_COUNT;

  UPDATE dz23_api.auth_sessions session
  SET status = 'revoked', revoked_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE session.user_id = operational_user_id
    AND session.status = 'active';
  GET DIAGNOSTICS sessions = ROW_COUNT;

  UPDATE dz23_api.tenant_memberships membership
  SET status = 'inactive', updated_at = clock_timestamp()
  WHERE membership.user_id = operational_user_id::text
    AND membership.tenant_id = ANY(fixture_tenant_ids)
    AND membership.status = 'active';
  GET DIAGNOSTICS tenant_memberships = ROW_COUNT;

  UPDATE dz23_api.company_memberships membership
  SET status = 'inactive', updated_at = clock_timestamp()
  WHERE membership.user_id = operational_user_id::text
    AND membership.tenant_id = ANY(fixture_tenant_ids)
    AND membership.company_id = ANY(fixture_company_ids)
    AND membership.status = 'active';
  GET DIAGNOSTICS company_memberships = ROW_COUNT;

  UPDATE dz23_api.licenses license
  SET status = 'canceled', deleted_at = coalesce(license.deleted_at, clock_timestamp()), updated_at = clock_timestamp()
  WHERE license.subscription_id IN (
    SELECT subscription.id
    FROM dz23_api.subscriptions subscription
    JOIN dz23_api.billing_customers customer
      ON customer.id = subscription.billing_customer_id
    WHERE customer.tenant_id = ANY(fixture_tenant_ids)
      AND customer.company_id = ANY(fixture_company_ids)
      AND lower(customer.email) = lower(operational_email)
      AND customer.metadata->>'source' = 'operational_test_user'
  )
    AND (license.status <> 'canceled' OR license.deleted_at IS NULL);
  GET DIAGNOSTICS licenses = ROW_COUNT;

  UPDATE dz23_api.subscriptions subscription
  SET status = 'canceled', canceled_at = coalesce(subscription.canceled_at, clock_timestamp()),
      deleted_at = coalesce(subscription.deleted_at, clock_timestamp()), updated_at = clock_timestamp()
  WHERE subscription.billing_customer_id IN (
    SELECT customer.id
    FROM dz23_api.billing_customers customer
    WHERE customer.tenant_id = ANY(fixture_tenant_ids)
      AND customer.company_id = ANY(fixture_company_ids)
      AND lower(customer.email) = lower(operational_email)
      AND customer.metadata->>'source' = 'operational_test_user'
  )
    AND (subscription.status <> 'canceled' OR subscription.deleted_at IS NULL);
  GET DIAGNOSTICS subscriptions = ROW_COUNT;

  UPDATE dz23_api.billing_customers customer
  SET status = 'inactive', deleted_at = coalesce(customer.deleted_at, clock_timestamp()), updated_at = clock_timestamp()
  WHERE customer.tenant_id = ANY(fixture_tenant_ids)
    AND customer.company_id = ANY(fixture_company_ids)
    AND lower(customer.email) = lower(operational_email)
    AND customer.metadata->>'source' = 'operational_test_user'
    AND (customer.status <> 'inactive' OR customer.deleted_at IS NULL);
  GET DIAGNOSTICS billing_customers = ROW_COUNT;

  UPDATE dz23_api.workspaces workspace
  SET status = 'inactive', deleted_at = coalesce(workspace.deleted_at, clock_timestamp()), updated_at = clock_timestamp()
  WHERE workspace.tenant_id = ANY(fixture_tenant_ids)
    AND workspace.company_id = ANY(fixture_company_ids)
    AND workspace.slug ~ '^e2e-[a-z0-9]+(?:-[a-z0-9]+)*$'
    AND (workspace.status <> 'inactive' OR workspace.deleted_at IS NULL);
  GET DIAGNOSTICS workspaces = ROW_COUNT;

  UPDATE dz23_api.companies company
  SET status = 'inactive', updated_at = clock_timestamp()
  WHERE company.id::text = ANY(fixture_company_ids)
    AND company.tenant_id = ANY(fixture_tenant_ids)
    AND company.slug ~ '^e2e-[a-z0-9]+(?:-[a-z0-9]+)*$'
    AND company.status <> 'inactive';
  GET DIAGNOSTICS companies = ROW_COUNT;

  UPDATE dz23_api.tenants tenant
  SET status = 'inactive', updated_at = clock_timestamp()
  WHERE tenant.id::text = ANY(fixture_tenant_ids)
    AND tenant.slug ~ '^e2e-[a-z0-9]+(?:-[a-z0-9]+)*$'
    AND tenant.status <> 'inactive';
  GET DIAGNOSTICS tenants = ROW_COUNT;

  UPDATE dz23_api.users account
  SET status = 'inactive', updated_at = clock_timestamp()
  WHERE account.id = operational_user_id
    AND account.status <> 'inactive';
  GET DIAGNOSTICS users = ROW_COUNT;

  RETURN NEXT;
END
$_$;

-- FUNCTION: dz23_api.list_platform_tenant_inventory()
CREATE FUNCTION dz23_api.list_platform_tenant_inventory() RETURNS TABLE(id uuid, slug text, name text, status text, created_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT tenant.id, tenant.slug, tenant.name, tenant.status, tenant.created_at
  FROM dz23_api.tenants AS tenant
  WHERE tenant.status IN ('active', 'trial', 'past_due', 'suspended')
  ORDER BY tenant.name, tenant.id
$$;

-- FUNCTION: dz23_private.enforce_inbox_message_media_asset()
CREATE FUNCTION dz23_private.enforce_inbox_message_media_asset() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NEW.media_asset_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.direction <> 'outbound' OR NEW.kind NOT IN ('audio', 'image', 'document') THEN
    RAISE EXCEPTION 'inbox media requires an outbound media message';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.tenant_assets AS asset
    WHERE asset.tenant_id = NEW.tenant_id
      AND asset.company_id = NEW.company_id
      AND asset.id = NEW.media_asset_id
      AND asset.purpose = 'attachment'
      AND asset.status = 'ready'
      AND asset.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'inbox media asset is not ready in this scope';
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: dz23_private.list_active_automation_scopes()
CREATE FUNCTION dz23_private.list_active_automation_scopes() RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
  SELECT DISTINCT registry.tenant_id, registry.company_id
  FROM dz23_private.scheduler_scope_registry AS registry
  WHERE registry.scope_kind = 'automation'
$$;

-- FUNCTION: public.activate_pending_user(uuid)
CREATE FUNCTION public.activate_pending_user(p_id uuid) RETURNS TABLE(id uuid, name text, status text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    BEGIN
      RETURN QUERY
        UPDATE public.users AS u
        SET status = 'active', updated_at = now()
        WHERE u.id = p_id AND u.status IN ('pending', 'active')
        RETURNING u.id, u.name, u.status;
    END;
    $$;

-- FUNCTION: public.audit_fiscal_provider_preference()
CREATE FUNCTION public.audit_fiscal_provider_preference() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NEW.fiscal_provider IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.fiscal_provider IS DISTINCT FROM OLD.fiscal_provider) THEN
    INSERT INTO fiscal_provider_preference_audit (
      tenant_id, company_id, previous_provider, selected_provider, actor_id
    ) VALUES (
      NEW.tenant_id, NEW.company_id,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.fiscal_provider ELSE NULL END,
      NEW.fiscal_provider, COALESCE(NEW.updated_by, NEW.created_by, 'unknown')
    );
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.audit_whatsapp_channel_preference()
CREATE FUNCTION public.audit_whatsapp_channel_preference() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NEW.whatsapp_outbound_provider IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.whatsapp_outbound_provider IS DISTINCT FROM OLD.whatsapp_outbound_provider) THEN
    INSERT INTO whatsapp_channel_preference_audit (
      tenant_id, company_id, previous_provider, selected_provider, actor_id
    ) VALUES (
      NEW.tenant_id, NEW.company_id,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.whatsapp_outbound_provider ELSE NULL END,
      NEW.whatsapp_outbound_provider, COALESCE(NEW.updated_by, NEW.created_by, 'unknown')
    );
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.cleanup_operational_test_user(text)
CREATE FUNCTION public.cleanup_operational_test_user(p_user_id text) RETURNS TABLE(credentials integer, sessions integer, tenant_memberships integer, company_memberships integer, users integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE
  operational_email text;
  operational_user_id uuid;
BEGIN
  SELECT account.id, account.email
  INTO operational_user_id, operational_email
  FROM dz23_api.users account
  WHERE account.id::text = p_user_id;

  IF operational_email IS NULL
     OR operational_email !~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$' THEN
    RAISE EXCEPTION 'operational E2E user required';
  END IF;

  UPDATE dz23_api.user_credentials credential
  SET status = 'revoked', updated_at = clock_timestamp()
  WHERE credential.user_id = operational_user_id;
  GET DIAGNOSTICS credentials = ROW_COUNT;

  UPDATE dz23_api.auth_sessions session
  SET status = 'revoked', revoked_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE session.user_id = operational_user_id AND session.status = 'active';
  GET DIAGNOSTICS sessions = ROW_COUNT;

  UPDATE dz23_api.tenant_memberships membership
  SET status = 'inactive', updated_at = clock_timestamp()
  WHERE membership.user_id = operational_user_id::text AND membership.status = 'active';
  GET DIAGNOSTICS tenant_memberships = ROW_COUNT;

  UPDATE dz23_api.company_memberships membership
  SET status = 'inactive', updated_at = clock_timestamp()
  WHERE membership.user_id = operational_user_id::text AND membership.status = 'active';
  GET DIAGNOSTICS company_memberships = ROW_COUNT;

  UPDATE dz23_api.users account
  SET status = 'inactive', updated_at = clock_timestamp()
  WHERE account.id = operational_user_id;
  GET DIAGNOSTICS users = ROW_COUNT;

  RETURN NEXT;
END
$_$;

-- FUNCTION: public.create_pending_user(uuid, text, text)
CREATE FUNCTION public.create_pending_user(p_id uuid, p_email text, p_name text) RETURNS TABLE(id uuid, name text, status text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    BEGIN
      IF NULLIF(btrim(p_email), '') IS NULL OR NULLIF(btrim(p_name), '') IS NULL
         OR p_email <> lower(btrim(p_email)) THEN
        RAISE EXCEPTION 'USER_CREATE_INPUT_INVALID' USING ERRCODE = '22023';
      END IF;
      RETURN QUERY
        INSERT INTO public.users AS u (id, email, name, status)
        VALUES (p_id, p_email, p_name, 'pending')
        RETURNING u.id, u.name, u.status;
    END;
    $$;

-- FUNCTION: public.create_provisioning_tenant(uuid, text, text)
CREATE FUNCTION public.create_provisioning_tenant(p_id uuid, p_slug text, p_name text) RETURNS TABLE(id uuid, slug text, name text, status text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
  INSERT INTO dz23_api.tenants (id, slug, name, status)
  VALUES (p_id, p_slug, p_name, 'active')
  RETURNING tenants.id, tenants.slug, tenants.name, tenants.status
$$;

-- FUNCTION: public.enforce_agent_execution_scope()
CREATE FUNCTION public.enforce_agent_execution_scope() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NEW.agent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM workspace_records record
    WHERE record.id = NEW.agent_id
      AND record.tenant_id = NEW.tenant_id
      AND record.company_id = NEW.company_id
      AND record.resource = 'agents'
      AND record.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'AGENT_EXECUTION_SCOPE_MISMATCH' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_agent_tool_agent_scope()
CREATE FUNCTION public.enforce_agent_tool_agent_scope() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM workspace_records record
    WHERE record.id = NEW.agent_id AND record.tenant_id = NEW.tenant_id
      AND record.company_id = NEW.company_id AND record.resource = 'agents' AND record.deleted_at IS NULL
  ) THEN RAISE EXCEPTION 'AGENT_TOOL_AGENT_SCOPE_MISMATCH' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_business_unit_company_scope()
CREATE FUNCTION public.enforce_business_unit_company_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM companies
    WHERE companies.tenant_id = NEW.tenant_id AND companies.id::text = NEW.company_id
  ) THEN
    RAISE EXCEPTION 'BUSINESS_UNIT_COMPANY_SCOPE_INVALID';
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_developer_api_key_audit_scope_match()
CREATE FUNCTION public.enforce_developer_api_key_audit_scope_match() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.api_key_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM developer_api_keys key
    WHERE key.id = NEW.api_key_id
      AND key.tenant_id = NEW.tenant_id
      AND key.company_id = NEW.company_id
  ) THEN
    RAISE EXCEPTION 'developer API key audit scope mismatch';
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_document_audit_scope_match()
CREATE FUNCTION public.enforce_document_audit_scope_match() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NEW.target_type = 'upload' AND EXISTS (SELECT 1 FROM document_upload_sessions target WHERE target.id = NEW.target_id AND target.tenant_id = NEW.tenant_id AND target.company_id = NEW.company_id) THEN RETURN NEW; END IF;
  IF NEW.target_type = 'document' AND EXISTS (SELECT 1 FROM tenant_documents target WHERE target.id = NEW.target_id AND target.tenant_id = NEW.tenant_id AND target.company_id = NEW.company_id) THEN RETURN NEW; END IF;
  IF NEW.target_type = 'share' AND EXISTS (SELECT 1 FROM document_shares target WHERE target.id = NEW.target_id AND target.tenant_id = NEW.tenant_id AND target.company_id = NEW.company_id) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'document audit scope mismatch';
END;
$$;

-- FUNCTION: public.enforce_document_completion_scope_match()
CREATE FUNCTION public.enforce_document_completion_scope_match() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NEW.document_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM tenant_documents document WHERE document.id = NEW.document_id AND document.tenant_id = NEW.tenant_id AND document.company_id = NEW.company_id
  ) THEN RAISE EXCEPTION 'document completion scope mismatch'; END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_document_share_scope_match()
CREATE FUNCTION public.enforce_document_share_scope_match() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM tenant_documents document WHERE document.id = NEW.document_id AND document.tenant_id = NEW.tenant_id AND document.company_id = NEW.company_id
  ) THEN RAISE EXCEPTION 'document share scope mismatch'; END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_email_delivery_operation_scope()
CREATE FUNCTION public.enforce_email_delivery_operation_scope() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM companies
    WHERE id = NEW.company_id
      AND tenant_id = NEW.tenant_id::text
  ) THEN
    RAISE foreign_key_violation
      USING MESSAGE = 'email delivery company scope mismatch';
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_evolution_tenant_company_scope()
CREATE FUNCTION public.enforce_evolution_tenant_company_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM companies
    WHERE companies.id = NEW.company_id
      AND companies.tenant_id = NEW.tenant_id::text
  ) THEN
    RAISE EXCEPTION 'EVOLUTION_TENANT_COMPANY_MISMATCH'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_external_identity_scope_match()
CREATE FUNCTION public.enforce_external_identity_scope_match() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM external_identities identity
    WHERE identity.id = NEW.identity_id
      AND identity.tenant_id = NEW.tenant_id
      AND identity.company_id = NEW.company_id
      AND identity.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'external identity scope mismatch';
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_fiscal_audit_scope()
CREATE FUNCTION public.enforce_fiscal_audit_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM companies
    WHERE companies.id = NEW.company_id
      AND companies.tenant_id = NEW.tenant_id::text
  ) THEN
    RAISE EXCEPTION 'FISCAL_TENANT_COMPANY_MISMATCH'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.document_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM fiscal_documents
    WHERE fiscal_documents.id = NEW.document_id
      AND fiscal_documents.tenant_id = NEW.tenant_id
      AND fiscal_documents.company_id = NEW.company_id
  ) THEN
    RAISE EXCEPTION 'FISCAL_AUDIT_DOCUMENT_SCOPE_MISMATCH'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_integration_audit_connection_scope()
CREATE FUNCTION public.enforce_integration_audit_connection_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.connection_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM integration_connections connection
    WHERE connection.id = NEW.connection_id
      AND connection.tenant_id = NEW.tenant_id
      AND connection.company_id = NEW.company_id
      AND connection.provider_id = NEW.provider_id
  ) THEN
    RAISE EXCEPTION 'INTEGRATION_AUDIT_CONNECTION_SCOPE_MISMATCH'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_integration_tenant_company_scope()
CREATE FUNCTION public.enforce_integration_tenant_company_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM companies
    WHERE companies.id = NEW.company_id
      AND companies.tenant_id = NEW.tenant_id::text
  ) THEN
    RAISE EXCEPTION 'INTEGRATION_TENANT_COMPANY_MISMATCH'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_observability_audit_scope_match()
CREATE FUNCTION public.enforce_observability_audit_scope_match() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM observability_incidents incident
    WHERE incident.id = NEW.incident_id
      AND incident.tenant_id = NEW.tenant_id
      AND incident.company_id = NEW.company_id
  ) THEN
    RAISE EXCEPTION 'observability audit scope mismatch';
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_observability_integration_audit_scope_match()
CREATE FUNCTION public.enforce_observability_integration_audit_scope_match() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NEW.action <> 'integration.denied' AND NOT EXISTS (
    SELECT 1 FROM observability_integrations integration
    WHERE integration.id = NEW.integration_id
      AND integration.tenant_id = NEW.tenant_id
      AND integration.company_id = NEW.company_id
  ) THEN
    RAISE EXCEPTION 'observability integration audit scope mismatch';
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_operational_onboarding_audit_scope()
CREATE FUNCTION public.enforce_operational_onboarding_audit_scope() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM billing_onboarding_requests request WHERE request.id = NEW.onboarding_request_id AND request.tenant_id = NEW.tenant_id AND request.company_id = NEW.company_id) THEN RAISE EXCEPTION 'operational onboarding audit scope mismatch'; END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_product_stock_ledger()
CREATE FUNCTION public.enforce_product_stock_ledger() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  v_previous_stock numeric(15,3);
  v_resulting_stock numeric(15,3);
BEGIN
  IF NEW.resource <> 'products' OR NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  v_previous_stock := CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE COALESCE((OLD.data->>'stock')::numeric, 0) END;
  v_resulting_stock := COALESCE((NEW.data->>'stock')::numeric, 0);

  IF v_previous_stock = v_resulting_stock THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM inventory_stock_movements movement
    WHERE movement.tenant_id = NEW.tenant_id
      AND movement.company_id = NEW.company_id
      AND movement.product_id = NEW.id
      AND movement.previous_stock = v_previous_stock
      AND movement.resulting_stock = v_resulting_stock
      AND movement.xmin = pg_current_xact_id()::text::xid
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'PRODUCT_STOCK_LEDGER_REQUIRED';
  END IF;

  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_subscription_customer_scope()
CREATE FUNCTION public.enforce_subscription_customer_scope() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE matching_customer boolean;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM current_setting('dz23.tenant_id', true)
     OR NEW.company_id IS DISTINCT FROM current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'BILLING_SUBSCRIPTION_SCOPE_REQUIRED' USING ERRCODE = '23514';
  END IF;
  EXECUTE format(
    'SELECT EXISTS (SELECT 1 FROM %I.billing_customers WHERE id = $1 AND tenant_id = $2 AND company_id = $3 AND deleted_at IS NULL)',
    TG_TABLE_SCHEMA
  ) INTO matching_customer USING NEW.billing_customer_id, NEW.tenant_id, NEW.company_id;
  IF NOT matching_customer THEN
    RAISE EXCEPTION 'BILLING_SUBSCRIPTION_CUSTOMER_SCOPE_MISMATCH' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$_$;

-- FUNCTION: public.enforce_tenant_asset_audit_scope_match()
CREATE FUNCTION public.enforce_tenant_asset_audit_scope_match() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tenant_assets asset WHERE asset.id = NEW.asset_id AND asset.tenant_id = NEW.tenant_id AND asset.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'tenant asset audit scope mismatch';
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_tenant_branding_audit_scope_match()
CREATE FUNCTION public.enforce_tenant_branding_audit_scope_match() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tenant_branding branding WHERE branding.id = NEW.branding_id AND branding.tenant_id = NEW.tenant_id AND branding.company_id = NEW.company_id) THEN RAISE EXCEPTION 'tenant branding audit scope mismatch'; END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_tenant_branding_scope_match()
CREATE FUNCTION public.enforce_tenant_branding_scope_match() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NEW.logo_asset_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tenant_assets asset WHERE asset.id = NEW.logo_asset_id AND asset.tenant_id = NEW.tenant_id AND asset.company_id = NEW.company_id AND asset.purpose = 'logo' AND asset.status = 'ready') THEN RAISE EXCEPTION 'tenant branding logo scope mismatch'; END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.enforce_tenant_document_scope_match()
CREATE FUNCTION public.enforce_tenant_document_scope_match() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM document_upload_sessions upload WHERE upload.id = NEW.upload_session_id AND upload.tenant_id = NEW.tenant_id AND upload.company_id = NEW.company_id
  ) THEN RAISE EXCEPTION 'document upload scope mismatch'; END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.find_provisioning_tenant_by_slug(text)
CREATE FUNCTION public.find_provisioning_tenant_by_slug(p_slug text) RETURNS TABLE(id uuid, slug text, name text, status text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT tenant.id, tenant.slug, tenant.name, tenant.status
  FROM dz23_api.tenants tenant
  WHERE tenant.slug = p_slug
  LIMIT 1
$$;


SET LOCAL default_tablespace = '';

SET LOCAL default_table_access_method = heap;

-- TABLE: public.billing_events
CREATE TABLE public.billing_events (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text,
    event_type text NOT NULL,
    status text NOT NULL,
    reason_code text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone
);

ALTER TABLE ONLY public.billing_events FORCE ROW LEVEL SECURITY;

-- FUNCTION: public.get_public_billing_checkout_event(uuid)
CREATE FUNCTION public.get_public_billing_checkout_event(p_event_id uuid) RETURNS SETOF public.billing_events
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
      SELECT event.* FROM public.billing_events event
      WHERE event.id = p_event_id
        AND event.tenant_id = 'public_checkout'
        AND event.company_id IS NULL
        AND event.event_type = 'public_checkout_session_created'
        AND event.deleted_at IS NULL
    $$;

-- FUNCTION: public.list_login_companies(text, text)
CREATE FUNCTION public.list_login_companies(p_user_id text, p_tenant_id text) RETURNS TABLE(company_id text, role text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT company.id::text, membership.role
  FROM dz23_api.company_memberships membership
  JOIN dz23_api.companies company
    ON company.id::text = membership.company_id
   AND company.tenant_id = membership.tenant_id
  JOIN dz23_api.tenant_memberships tenant_membership
    ON tenant_membership.tenant_id = membership.tenant_id
   AND tenant_membership.user_id = membership.user_id
   AND tenant_membership.status = 'active'
  JOIN dz23_api.tenants tenant
    ON tenant.id::text = membership.tenant_id
   AND tenant.status = 'active'
  WHERE membership.user_id = p_user_id
    AND membership.tenant_id = p_tenant_id
    AND membership.status = 'active'
    AND company.status = 'active'
  ORDER BY company.id
$$;

-- FUNCTION: public.list_login_tenants(text)
CREATE FUNCTION public.list_login_tenants(p_user_id text) RETURNS TABLE(tenant_id text, slug text, name text, role text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT tenant.id::text, tenant.slug, tenant.name, membership.role
  FROM dz23_api.tenant_memberships membership
  JOIN dz23_api.tenants tenant ON tenant.id::text = membership.tenant_id
  WHERE membership.user_id = p_user_id
    AND membership.status = 'active'
    AND tenant.status = 'active'
  ORDER BY tenant.name, tenant.id
$$;

-- FUNCTION: public.list_user_company_memberships(text)
CREATE FUNCTION public.list_user_company_memberships(p_user_id text) RETURNS TABLE(id uuid, tenant_id text, company_id text, user_id text, role text, status text, created_at timestamp with time zone, updated_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT membership.id, membership.tenant_id, membership.company_id, membership.user_id,
    membership.role, membership.status, membership.created_at, membership.updated_at
  FROM dz23_api.company_memberships membership
  WHERE membership.user_id = p_user_id
  ORDER BY membership.created_at, membership.id
$$;

-- FUNCTION: public.list_user_tenant_memberships(text)
CREATE FUNCTION public.list_user_tenant_memberships(p_user_id text) RETURNS TABLE(id uuid, tenant_id text, user_id text, role text, status text, created_at timestamp with time zone, updated_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT membership.id, membership.tenant_id, membership.user_id, membership.role,
    membership.status, membership.created_at, membership.updated_at
  FROM dz23_api.tenant_memberships membership
  WHERE membership.user_id = p_user_id
  ORDER BY membership.created_at, membership.id
$$;

-- FUNCTION: public.lookup_user_by_email(text)
CREATE FUNCTION public.lookup_user_by_email(p_email text) RETURNS TABLE(id uuid, email text, name text, status text, avatar_url text, phone text, locale text, timezone text, created_at timestamp with time zone, updated_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
      SELECT u.id, u.email, u.name, u.status, u.avatar_url, u.phone,
             u.locale, u.timezone, u.created_at, u.updated_at
      FROM public.users u
      WHERE u.email = p_email
      LIMIT 1
    $$;

-- FUNCTION: public.lookup_user_by_id(text)
CREATE FUNCTION public.lookup_user_by_id(p_user_id text) RETURNS TABLE(id uuid, email text, name text, status text, avatar_url text, phone text, locale text, timezone text, created_at timestamp with time zone, updated_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
      SELECT u.id, u.email, u.name, u.status, u.avatar_url, u.phone,
             u.locale, u.timezone, u.created_at, u.updated_at
      FROM public.users u
      WHERE u.id = CASE
        WHEN p_user_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN p_user_id::uuid ELSE NULL::uuid END
      LIMIT 1
    $_$;

-- FUNCTION: public.prevent_operational_onboarding_audit_mutation()
CREATE FUNCTION public.prevent_operational_onboarding_audit_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  RAISE EXCEPTION 'OPERATIONAL_ONBOARDING_AUDIT_APPEND_ONLY';
END;
$$;

-- FUNCTION: public.prevent_provider_webhook_evidence_mutation()
CREATE FUNCTION public.prevent_provider_webhook_evidence_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  RAISE EXCEPTION 'provider webhook evidence is append only';
END;
$$;

-- FUNCTION: public.prevent_secret_rotation_attestation_mutation()
CREATE FUNCTION public.prevent_secret_rotation_attestation_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  RAISE EXCEPTION 'secret rotation attestations are append only';
END;
$$;

-- FUNCTION: public.prevent_secret_rotation_provider_verification_mutation()
CREATE FUNCTION public.prevent_secret_rotation_provider_verification_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  RAISE EXCEPTION 'secret rotation provider verifications are append only';
END;
$$;

-- FUNCTION: public.record_unscoped_billing_event(uuid, text, text, text, text, jsonb, timestamp with time zone)
CREATE FUNCTION public.record_unscoped_billing_event(p_id uuid, p_tenant_id text, p_event_type text, p_status text, p_reason_code text, p_metadata jsonb, p_created_at timestamp with time zone) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    BEGIN
      IF p_tenant_id IS NULL OR btrim(p_tenant_id) = ''
         OR p_status NOT IN ('recorded', 'processed', 'failed')
         OR p_event_type NOT IN (
           'public_checkout_session_created', 'webhook_received',
           'webhook_processed', 'webhook_duplicate', 'webhook_failed',
           'license_admin_bypass', 'feature_checked', 'feature_denied'
         )
         OR (p_event_type = 'public_checkout_session_created' AND (
           p_tenant_id <> 'public_checkout' OR p_status <> 'recorded'
           OR NULLIF(p_metadata->>'checkoutSessionId', '') IS NULL
         ))
         OR (p_event_type <> 'public_checkout_session_created' AND p_tenant_id = 'public_checkout')
      THEN
        RAISE EXCEPTION 'BILLING_UNSCOPED_EVENT_INVALID' USING ERRCODE = '23514';
      END IF;
      INSERT INTO public.billing_events
        (id, tenant_id, company_id, event_type, status, reason_code, metadata, created_at)
      VALUES
        (p_id, p_tenant_id, NULL, p_event_type, p_status,
         p_reason_code, COALESCE(p_metadata, '{}'::jsonb), p_created_at);
      RETURN p_id;
    END;
    $$;

-- FUNCTION: public.record_workspace_activity()
CREATE FUNCTION public.record_workspace_activity() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  source public.workspace_records;
  event_action text;
  changed_fields jsonb := '[]'::jsonb;
  scheduler_scope_kind text;
BEGIN
  source := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;

  DELETE FROM dz23_private.scheduler_scope_registry WHERE record_id = source.id;
  IF TG_OP <> 'DELETE' AND source.deleted_at IS NULL THEN
    scheduler_scope_kind := CASE
      WHEN source.resource = 'automations'
        AND source.data->>'recordType' = 'automation_rule'
        AND source.data->>'status' = 'active'
        AND source.data->'trigger'->>'type' = 'schedule'
        THEN 'automation'
      ELSE NULL
    END;
    IF scheduler_scope_kind IS NOT NULL THEN
      INSERT INTO dz23_private.scheduler_scope_registry (
        record_id, tenant_id, company_id, scope_kind, updated_at
      ) VALUES (
        source.id, source.tenant_id, source.company_id, scheduler_scope_kind, now()
      );
    END IF;
  END IF;

  event_action := CASE
    WHEN TG_OP = 'INSERT' THEN 'created'
    WHEN TG_OP = 'DELETE' OR (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL) THEN 'deleted'
    ELSE 'updated'
  END;

  IF TG_OP = 'UPDATE' THEN
    SELECT COALESCE(jsonb_agg(field ORDER BY field), '[]'::jsonb)
      INTO changed_fields
    FROM (
      SELECT key AS field
      FROM (
        SELECT jsonb_object_keys(COALESCE(OLD.data, '{}'::jsonb)) AS key
        UNION
        SELECT jsonb_object_keys(COALESCE(NEW.data, '{}'::jsonb)) AS key
      ) keys
      WHERE COALESCE(OLD.data->key, 'null'::jsonb) IS DISTINCT FROM COALESCE(NEW.data->key, 'null'::jsonb)
        AND key !~* '(password|passwd|secret|token|credential|api.?key|access.?code|pin|document|cpf|cnpj|email|phone|address)'
    ) changed;
  END IF;

  INSERT INTO public.workspace_activity_events (
    tenant_id, company_id, resource, record_id, action, actor_id, snapshot, occurred_at
  ) VALUES (
    source.tenant_id,
    source.company_id,
    source.resource,
    source.id,
    event_action,
    COALESCE(source.updated_by, source.created_by),
    jsonb_strip_nulls(jsonb_build_object(
      'name', source.data->>'name',
      'title', source.data->>'title',
      'number', source.data->>'number',
      'contactName', source.data->>'contactName',
      'status', source.data->>'status',
      'changedFields', CASE WHEN TG_OP = 'UPDATE' THEN changed_fields ELSE NULL END
    )),
    COALESCE(source.updated_at, source.created_at, now())
  );
  RETURN source;
END;
$$;

-- FUNCTION: public.resolve_billing_checkout_event_scope(text)
CREATE FUNCTION public.resolve_billing_checkout_event_scope(p_checkout_session_id text) RETURNS TABLE(id uuid, tenant_id text, company_id text, event_type text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
      SELECT event.id, event.tenant_id, event.company_id, event.event_type
      FROM public.billing_events event
      WHERE event.event_type IN ('checkout_session_created', 'public_checkout_session_created')
        AND (event.metadata->>'checkoutSessionId' = p_checkout_session_id
             OR event.metadata->>'providerCorrelationId' = p_checkout_session_id)
        AND event.deleted_at IS NULL
      ORDER BY event.created_at DESC, event.id DESC
      LIMIT 1
    $$;

-- FUNCTION: public.resolve_billing_subscription_scope(text)
CREATE FUNCTION public.resolve_billing_subscription_scope(p_stripe_subscription_id text) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
      SELECT subscription.tenant_id, subscription.company_id
      FROM public.subscriptions subscription
      WHERE subscription.stripe_subscription_id = p_stripe_subscription_id
        AND subscription.deleted_at IS NULL
    $$;

-- FUNCTION: public.restrict_active_memberships_to(text, text, text)
CREATE FUNCTION public.restrict_active_memberships_to(p_user_id text, p_tenant_id text, p_company_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  UPDATE dz23_api.tenant_memberships
  SET status = 'inactive', updated_at = clock_timestamp()
  WHERE user_id = p_user_id
    AND tenant_id <> p_tenant_id
    AND status = 'active';

  UPDATE dz23_api.company_memberships
  SET status = 'inactive', updated_at = clock_timestamp()
  WHERE user_id = p_user_id
    AND (tenant_id <> p_tenant_id OR company_id <> p_company_id)
    AND status = 'active';
END
$$;

-- FUNCTION: public.update_active_user_profile(uuid, text, text, text, text, text)
CREATE FUNCTION public.update_active_user_profile(p_id uuid, p_name text, p_phone text, p_avatar_url text, p_locale text, p_timezone text) RETURNS TABLE(id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
    BEGIN
      IF p_name IS NULL OR length(btrim(p_name)) NOT BETWEEN 2 AND 120
         OR length(coalesce(p_phone, '')) > 40
         OR length(coalesce(p_avatar_url, '')) > 700000
         OR (p_avatar_url IS NOT NULL AND p_avatar_url !~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$')
         OR p_locale IS NULL OR p_locale NOT IN ('pt-BR', 'en-US', 'es-ES')
         OR p_timezone IS NULL OR p_timezone !~ '^[A-Za-z_]+(/[A-Za-z0-9_+.-]+)+$' THEN
        RAISE EXCEPTION 'USER_PROFILE_INPUT_INVALID' USING ERRCODE = '22023';
      END IF;
      RETURN QUERY
        UPDATE public.users AS u
        SET name = p_name, phone = p_phone, avatar_url = p_avatar_url,
            locale = p_locale, timezone = p_timezone, updated_at = now()
        WHERE u.id = p_id AND u.status = 'active'
        RETURNING u.id;
    END;
    $_$;

-- FUNCTION: public.validate_secret_rotation_provider_verification_complete()
CREATE FUNCTION public.validate_secret_rotation_provider_verification_complete() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  expected_components text[];
  actual_components text[];
BEGIN
  SELECT ARRAY(SELECT unnest(attestation.component_manifest) ORDER BY 1)
    INTO expected_components
    FROM public.secret_rotation_attestations AS attestation
    WHERE attestation.id = NEW.attestation_id;
  SELECT COALESCE(array_agg(component.component_key ORDER BY component.component_key), ARRAY[]::text[])
    INTO actual_components
    FROM public.secret_rotation_provider_verification_components AS component
    WHERE component.verification_id = NEW.id;
  IF expected_components IS NULL OR expected_components IS DISTINCT FROM actual_components THEN
    RAISE EXCEPTION 'secret rotation provider verification component coverage is incomplete';
  END IF;
  RETURN NEW;
END;
$$;

-- FUNCTION: public.validate_secret_rotation_provider_verification_timeline()
CREATE FUNCTION public.validate_secret_rotation_provider_verification_timeline() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE attestation public.secret_rotation_attestations%ROWTYPE;
BEGIN
  SELECT * INTO attestation FROM public.secret_rotation_attestations WHERE id = NEW.attestation_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'secret rotation attestation not found'; END IF;
  IF NEW.verified_at < attestation.attested_at OR NEW.verified_at > attestation.expires_at OR NEW.verified_at > clock_timestamp() THEN
    RAISE EXCEPTION 'secret rotation provider verification timestamp is invalid';
  END IF;
  RETURN NEW;
END;
$$;

-- TABLE: dz23_api.auth_password_reset_request_outbox
CREATE TABLE dz23_api.auth_password_reset_request_outbox (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    recipient_email text,
    state text DEFAULT 'pending'::text NOT NULL,
    attempt_count integer DEFAULT 0 NOT NULL,
    lease_id uuid,
    lease_expires_at timestamp with time zone,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    delivery_kind text DEFAULT 'password_reset'::text NOT NULL,
    otp_purpose text,
    otp_challenge_id uuid
);

-- TABLE: public.auth_sessions
CREATE TABLE public.auth_sessions (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text,
    role text NOT NULL,
    status text NOT NULL,
    refresh_token_hash text,
    refresh_token_version integer NOT NULL,
    device_label text,
    ip_hash text,
    user_agent_hash text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    last_used_at timestamp with time zone,
    rotated_at timestamp with time zone,
    previous_refresh_token_hash text,
    allowed_business_unit_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    CONSTRAINT auth_sessions_business_unit_ids_array CHECK ((jsonb_typeof(allowed_business_unit_ids) = 'array'::text))
);

ALTER TABLE ONLY public.auth_sessions FORCE ROW LEVEL SECURITY;

-- VIEW: dz23_api.auth_sessions
CREATE VIEW dz23_api.auth_sessions WITH (security_invoker='true') AS
 SELECT id,
    user_id,
    tenant_id,
    company_id,
    role,
    status,
    refresh_token_hash,
    refresh_token_version,
    device_label,
    ip_hash,
    user_agent_hash,
    created_at,
    updated_at,
    expires_at,
    revoked_at,
    last_used_at,
    rotated_at,
    previous_refresh_token_hash,
    allowed_business_unit_ids
   FROM public.auth_sessions;

-- TABLE: public.companies
CREATE TABLE public.companies (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.companies FORCE ROW LEVEL SECURITY;

-- VIEW: dz23_api.companies
CREATE VIEW dz23_api.companies WITH (security_invoker='true') AS
 SELECT id,
    tenant_id,
    slug,
    name,
    status,
    created_at,
    updated_at
   FROM public.companies;

-- TABLE: public.company_memberships
CREATE TABLE public.company_memberships (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    user_id text NOT NULL,
    role text NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.company_memberships FORCE ROW LEVEL SECURITY;

-- VIEW: dz23_api.company_memberships
CREATE VIEW dz23_api.company_memberships WITH (security_invoker='true') AS
 SELECT id,
    tenant_id,
    company_id,
    user_id,
    role,
    status,
    created_at,
    updated_at
   FROM public.company_memberships;

-- TABLE: public.tenant_memberships
CREATE TABLE public.tenant_memberships (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    user_id text NOT NULL,
    role text NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.tenant_memberships FORCE ROW LEVEL SECURITY;

-- VIEW: dz23_api.tenant_memberships
CREATE VIEW dz23_api.tenant_memberships WITH (security_invoker='true') AS
 SELECT id,
    tenant_id,
    user_id,
    role,
    status,
    created_at,
    updated_at
   FROM public.tenant_memberships;

-- TABLE: public.tenants
CREATE TABLE public.tenants (
    id uuid NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.tenants FORCE ROW LEVEL SECURITY;

-- VIEW: dz23_api.tenants
CREATE VIEW dz23_api.tenants WITH (security_invoker='true') AS
 SELECT id,
    slug,
    name,
    status,
    created_at,
    updated_at
   FROM public.tenants;

-- TABLE: public.user_credentials
CREATE TABLE public.user_credentials (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    password_hash text NOT NULL,
    password_algorithm text NOT NULL,
    password_version integer NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    rotated_at timestamp with time zone,
    last_verified_at timestamp with time zone
);

ALTER TABLE ONLY public.user_credentials FORCE ROW LEVEL SECURITY;

-- VIEW: dz23_api.user_credentials
CREATE VIEW dz23_api.user_credentials WITH (security_invoker='true') AS
 SELECT id,
    user_id,
    password_hash,
    password_algorithm,
    password_version,
    status,
    created_at,
    updated_at,
    rotated_at,
    last_verified_at
   FROM public.user_credentials;

-- TABLE: dz23_api.users
CREATE TABLE dz23_api.users (
    id uuid NOT NULL,
    email text NOT NULL,
    name text NOT NULL,
    status text NOT NULL,
    avatar_url text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    phone text,
    locale text,
    timezone text,
    CONSTRAINT users_locale_check CHECK (((locale IS NULL) OR (locale = ANY (ARRAY['pt-BR'::text, 'en-US'::text, 'es-ES'::text]))))
);

-- TABLE: dz23_private.scheduler_scope_registry
CREATE TABLE dz23_private.scheduler_scope_registry (
    record_id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    scope_kind text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT scheduler_scope_registry_scope_kind_check CHECK ((scope_kind = 'automation'::text))
);

-- TABLE: public.agent_execution_audit
CREATE TABLE public.agent_execution_audit (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    agent_id uuid,
    attempted_agent_id_hash text NOT NULL,
    actor_id text NOT NULL,
    request_id text NOT NULL,
    status text NOT NULL,
    input_hash text NOT NULL,
    output_hash text,
    provider text,
    model text,
    error_code text,
    duration_ms integer NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    input_tokens integer,
    output_tokens integer,
    total_tokens integer,
    reported_cost_usd_micros integer,
    CONSTRAINT agent_execution_audit_attempted_agent_id_hash_check CHECK ((attempted_agent_id_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT agent_execution_audit_duration_ms_check CHECK ((duration_ms >= 0)),
    CONSTRAINT agent_execution_audit_input_hash_check CHECK ((input_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT agent_execution_audit_output_hash_check CHECK (((output_hash IS NULL) OR (output_hash ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT agent_execution_audit_status_check CHECK ((status = ANY (ARRAY['completed'::text, 'failed'::text, 'denied'::text]))),
    CONSTRAINT chk_agent_execution_outcome CHECK ((((status = 'completed'::text) AND (agent_id IS NOT NULL) AND (output_hash IS NOT NULL) AND (provider IS NOT NULL) AND (error_code IS NULL)) OR ((status = 'failed'::text) AND (agent_id IS NOT NULL) AND (output_hash IS NULL) AND (error_code IS NOT NULL)) OR ((status = 'denied'::text) AND (output_hash IS NULL) AND (error_code IS NOT NULL))))
);

-- TABLE: public.agent_tool_audit_events
CREATE TABLE public.agent_tool_audit_events (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    operation_id uuid,
    agent_id uuid,
    actor_id text NOT NULL,
    request_id text NOT NULL,
    action text NOT NULL,
    outcome text NOT NULL,
    content_hash text,
    error_code text,
    occurred_at timestamp with time zone NOT NULL,
    CONSTRAINT agent_tool_audit_events_content_hash_check CHECK (((content_hash IS NULL) OR (content_hash ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT agent_tool_audit_events_outcome_check CHECK ((outcome = ANY (ARRAY['success'::text, 'rejected'::text, 'failed'::text])))
);

-- TABLE: public.agent_tool_grants
CREATE TABLE public.agent_tool_grants (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    agent_id uuid NOT NULL,
    tool_name text NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    granted_by text NOT NULL,
    granted_at timestamp with time zone NOT NULL,
    revoked_by text,
    revoked_at timestamp with time zone
);

-- TABLE: public.agent_tool_kill_switches
CREATE TABLE public.agent_tool_kill_switches (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    disabled boolean DEFAULT false NOT NULL,
    reason text NOT NULL,
    changed_by text NOT NULL,
    changed_at timestamp with time zone NOT NULL
);

-- TABLE: public.agent_tool_limits
CREATE TABLE public.agent_tool_limits (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    agent_id uuid,
    executions_per_hour integer NOT NULL,
    cost_units_per_hour integer NOT NULL,
    concurrent_tools integer NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT agent_tool_limits_concurrent_tools_check CHECK ((concurrent_tools > 0)),
    CONSTRAINT agent_tool_limits_cost_units_per_hour_check CHECK ((cost_units_per_hour > 0)),
    CONSTRAINT agent_tool_limits_executions_per_hour_check CHECK ((executions_per_hour > 0))
);

-- TABLE: public.agent_tool_operations
CREATE TABLE public.agent_tool_operations (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    agent_id uuid NOT NULL,
    tool_name text NOT NULL,
    requested_by text NOT NULL,
    request_id text NOT NULL,
    idempotency_key text NOT NULL,
    approval_class text NOT NULL,
    status text NOT NULL,
    explanation text NOT NULL,
    payload_hash text NOT NULL,
    payload_envelope jsonb NOT NULL,
    output_hash text,
    output_envelope jsonb,
    approved_by text,
    approved_at timestamp with time zone,
    expires_at timestamp with time zone,
    error_code text,
    cost_units integer NOT NULL,
    created_at timestamp with time zone NOT NULL,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    CONSTRAINT agent_tool_operations_approval_class_check CHECK ((approval_class = ANY (ARRAY['direct'::text, 'human_required'::text]))),
    CONSTRAINT agent_tool_operations_cost_units_check CHECK ((cost_units >= 0)),
    CONSTRAINT agent_tool_operations_output_hash_check CHECK (((output_hash IS NULL) OR (output_hash ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT agent_tool_operations_payload_hash_check CHECK ((payload_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT agent_tool_operations_status_check CHECK ((status = ANY (ARRAY['pending_approval'::text, 'approved'::text, 'running'::text, 'completed'::text, 'failed'::text, 'denied'::text, 'expired'::text, 'cancelled'::text])))
);

-- TABLE: public.ai_memory_audit_events
CREATE TABLE public.ai_memory_audit_events (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text,
    user_id text,
    request_id text,
    action text NOT NULL,
    status text NOT NULL,
    module text NOT NULL,
    sensitivity text NOT NULL,
    collection_name text,
    memory_document_id text,
    source_object_key text,
    query_hash text,
    result_count integer,
    top_k integer,
    score_threshold real,
    error_code text,
    metadata_keys jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

-- TABLE: public.apple_auth_identities
CREATE TABLE public.apple_auth_identities (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    subject text NOT NULL,
    email text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_login_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.apple_auth_identities FORCE ROW LEVEL SECURITY;

-- TABLE: public.auth_claim_tokens
CREATE TABLE public.auth_claim_tokens (
    id uuid NOT NULL,
    token_hash text NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    company_name text NOT NULL,
    status text NOT NULL,
    accepted_by_email_hash text,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    consumed_at timestamp with time zone,
    revoked_at timestamp with time zone
);

-- TABLE: public.auth_login_attempts
CREATE TABLE public.auth_login_attempts (
    id uuid NOT NULL,
    email_hash text NOT NULL,
    tenant_id text,
    user_id text,
    ip_hash text,
    user_agent_hash text,
    status text NOT NULL,
    reason_code text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.auth_login_attempts FORCE ROW LEVEL SECURITY;

-- TABLE: public.auth_otp_challenges
CREATE TABLE public.auth_otp_challenges (
    id uuid NOT NULL,
    email_hash text NOT NULL,
    purpose text NOT NULL,
    otp_hash text NOT NULL,
    status text NOT NULL,
    attempts integer NOT NULL,
    max_attempts integer NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    consumed_at timestamp with time zone,
    revoked_at timestamp with time zone
);

-- TABLE: public.auth_password_reset_tokens
CREATE TABLE public.auth_password_reset_tokens (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    token_hash text NOT NULL,
    status text NOT NULL,
    attempts integer NOT NULL,
    max_attempts integer NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    consumed_at timestamp with time zone,
    revoked_at timestamp with time zone
);

-- TABLE: public.auth_session_audit_events
CREATE TABLE public.auth_session_audit_events (
    id uuid NOT NULL,
    user_id uuid,
    tenant_id text,
    company_id text,
    session_id uuid,
    action text NOT NULL,
    status text NOT NULL,
    reason_code text,
    request_id text,
    ip_hash text,
    user_agent_hash text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.auth_session_audit_events FORCE ROW LEVEL SECURITY;

-- TABLE: public.auth_team_invitations
CREATE TABLE public.auth_team_invitations (
    id uuid NOT NULL,
    token_hash text NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    user_id uuid NOT NULL,
    invited_email_hash text NOT NULL,
    invited_by_user_id uuid NOT NULL,
    role text NOT NULL,
    status text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    consumed_at timestamp with time zone,
    revoked_at timestamp with time zone
);

-- TABLE: public.billing_customers
CREATE TABLE public.billing_customers (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    stripe_customer_id text,
    email text,
    name text,
    status text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT billing_customers_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'archived'::text])))
);

ALTER TABLE ONLY public.billing_customers FORCE ROW LEVEL SECURITY;

-- TABLE: public.billing_onboarding_requests
CREATE TABLE public.billing_onboarding_requests (
    id uuid NOT NULL,
    checkout_session_id text NOT NULL,
    stripe_customer_id text,
    stripe_subscription_id text,
    owner_email text NOT NULL,
    owner_name text NOT NULL,
    company_name text NOT NULL,
    tenant_slug text NOT NULL,
    company_slug text NOT NULL,
    plan_code text NOT NULL,
    "interval" text NOT NULL,
    status text NOT NULL,
    tenant_id text,
    company_id text,
    user_id text,
    workspace_id text,
    setup_token_hash text,
    setup_token_expires_at timestamp with time zone,
    setup_token_consumed_at timestamp with time zone,
    email_status text,
    error_code text,
    error_message text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    profile_onboarding_completed_at timestamp with time zone,
    profile_onboarding_completed_by text,
    CONSTRAINT billing_onboarding_requests_interval_check CHECK (("interval" = ANY (ARRAY['monthly'::text, 'sixMonth'::text, 'yearly'::text]))),
    CONSTRAINT billing_onboarding_requests_plan_code_check CHECK ((plan_code = ANY (ARRAY['starter'::text, 'professional'::text, 'business'::text, 'enterprise'::text]))),
    CONSTRAINT billing_onboarding_requests_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'provisioned'::text, 'email_sent'::text, 'email_skipped'::text, 'completed'::text, 'failed'::text])))
);

-- TABLE: public.business_unit_memberships
CREATE TABLE public.business_unit_memberships (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    business_unit_id uuid NOT NULL,
    user_id text NOT NULL,
    role text NOT NULL,
    status text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT business_unit_memberships_role_check CHECK ((role = ANY (ARRAY['UNIT_ADMIN'::text, 'MEMBER'::text, 'VIEWER'::text]))),
    CONSTRAINT business_unit_memberships_status_check CHECK ((status = ANY (ARRAY['ACTIVE'::text, 'SUSPENDED'::text, 'REVOKED'::text])))
);

ALTER TABLE ONLY public.business_unit_memberships FORCE ROW LEVEL SECURITY;

-- TABLE: public.business_units
CREATE TABLE public.business_units (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    status text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT business_units_code_check CHECK ((code ~ '^[A-Z0-9][A-Z0-9_-]{0,31}$'::text)),
    CONSTRAINT business_units_name_check CHECK (((char_length(btrim(name)) >= 1) AND (char_length(btrim(name)) <= 120))),
    CONSTRAINT business_units_status_check CHECK ((status = ANY (ARRAY['ACTIVE'::text, 'INACTIVE'::text])))
);

ALTER TABLE ONLY public.business_units FORCE ROW LEVEL SECURITY;

-- TABLE: public.channel_routing
CREATE TABLE public.channel_routing (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provider text DEFAULT 'meta_whatsapp'::text NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid,
    project text NOT NULL,
    qdrant_collection text NOT NULL,
    auto_reply_enabled boolean DEFAULT true NOT NULL,
    business_hours jsonb,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    channel_key text NOT NULL,
    display_name text,
    CONSTRAINT chk_channel_routing_provider CHECK ((provider = ANY (ARRAY['meta_whatsapp'::text, 'evolution'::text, 'web_chat'::text, 'mobile_app'::text, 'public_api'::text])))
);

-- TABLE: public.company_settings
CREATE TABLE public.company_settings (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    cnpj text,
    segment text,
    phone text,
    email text,
    website text,
    address text,
    city text,
    state text,
    country text,
    business_hours text,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    whatsapp_outbound_provider text,
    fiscal_provider text,
    legal_name text,
    trade_name text,
    state_registration text,
    municipal_registration text,
    tax_regime text,
    legal_nature text,
    cnae text,
    registration_status text,
    address_number text,
    complement text,
    neighborhood text,
    postal_code text,
    inbox_mode text,
    service_settings jsonb,
    municipality_code text,
    CONSTRAINT company_settings_fiscal_provider_check CHECK (((fiscal_provider IS NULL) OR (fiscal_provider = 'focus_nfe'::text))),
    CONSTRAINT company_settings_inbox_mode_check CHECK (((inbox_mode IS NULL) OR (inbox_mode = ANY (ARRAY['sofia'::text, 'human'::text, 'hybrid'::text])))),
    CONSTRAINT company_settings_municipality_code_format CHECK (((municipality_code IS NULL) OR (municipality_code ~ '^\d{7}$'::text))),
    CONSTRAINT company_settings_service_settings_object_check CHECK (((service_settings IS NULL) OR (jsonb_typeof(service_settings) = 'object'::text))),
    CONSTRAINT company_settings_tax_regime_check CHECK (((tax_regime IS NULL) OR (tax_regime = ANY (ARRAY['simples_nacional'::text, 'lucro_presumido'::text, 'lucro_real'::text, 'mei'::text, 'imune_isenta'::text])))),
    CONSTRAINT company_settings_whatsapp_outbound_provider_check CHECK (((whatsapp_outbound_provider IS NULL) OR (whatsapp_outbound_provider = ANY (ARRAY['meta_whatsapp'::text, 'evolution'::text]))))
);

-- TABLE: public.deployment_plans
CREATE TABLE public.deployment_plans (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    plan_id text NOT NULL,
    rules_version text NOT NULL,
    input_hash text NOT NULL,
    status text NOT NULL,
    plan jsonb NOT NULL,
    created_by text NOT NULL,
    reviewed_by text,
    applied_by text,
    created_at timestamp with time zone NOT NULL,
    reviewed_at timestamp with time zone,
    applied_at timestamp with time zone,
    expires_at timestamp with time zone NOT NULL,
    applying_by text,
    applying_at timestamp with time zone,
    CONSTRAINT deployment_plans_applying_evidence_check CHECK ((((status = 'APPLYING'::text) AND (applying_at IS NOT NULL)) OR (status <> 'APPLYING'::text))),
    CONSTRAINT deployment_plans_check CHECK ((((status = 'DRAFT'::text) AND (reviewed_at IS NULL)) OR (status <> 'DRAFT'::text))),
    CONSTRAINT deployment_plans_check1 CHECK ((((status = 'APPLIED'::text) AND (applied_at IS NOT NULL)) OR (status <> 'APPLIED'::text))),
    CONSTRAINT deployment_plans_input_hash_check CHECK ((input_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT deployment_plans_plan_id_check CHECK ((plan_id ~ '^dp_[0-9a-f]{24}$'::text)),
    CONSTRAINT deployment_plans_status_check CHECK ((status = ANY (ARRAY['DRAFT'::text, 'REVIEWED'::text, 'APPLYING'::text, 'APPLIED'::text, 'EXPIRED'::text])))
);

ALTER TABLE ONLY public.deployment_plans FORCE ROW LEVEL SECURITY;

-- TABLE: public.developer_api_key_audit_events
CREATE TABLE public.developer_api_key_audit_events (
    id uuid NOT NULL,
    tenant_id text,
    company_id text,
    api_key_id uuid,
    actor_id text,
    action text NOT NULL,
    outcome text NOT NULL,
    reason_code text,
    request_id text NOT NULL,
    permission text,
    source_ip_hash text,
    channel_key_hash text,
    route_tenant_id text,
    route_company_id text,
    occurred_at timestamp with time zone NOT NULL,
    CONSTRAINT chk_developer_api_key_audit_route_scope CHECK ((((route_tenant_id IS NULL) AND (route_company_id IS NULL)) OR ((route_tenant_id IS NOT NULL) AND (route_company_id IS NOT NULL)))),
    CONSTRAINT chk_developer_api_key_audit_scope CHECK ((((tenant_id IS NULL) AND (company_id IS NULL) AND (api_key_id IS NULL)) OR ((tenant_id IS NOT NULL) AND (company_id IS NOT NULL) AND (api_key_id IS NOT NULL)))),
    CONSTRAINT developer_api_key_audit_events_action_check CHECK ((action = ANY (ARRAY['key.created'::text, 'key.updated'::text, 'key.toggled'::text, 'key.rotated'::text, 'key.revoked'::text, 'key.authenticated'::text, 'key.denied'::text]))),
    CONSTRAINT developer_api_key_audit_events_channel_key_hash_check CHECK (((channel_key_hash IS NULL) OR (channel_key_hash ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT developer_api_key_audit_events_outcome_check CHECK ((outcome = ANY (ARRAY['success'::text, 'denied'::text]))),
    CONSTRAINT developer_api_key_audit_events_source_ip_hash_check CHECK (((source_ip_hash IS NULL) OR (source_ip_hash ~ '^[0-9a-f]{64}$'::text)))
);

-- TABLE: public.developer_api_keys
CREATE TABLE public.developer_api_keys (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    description text,
    environment text NOT NULL,
    prefix text NOT NULL,
    masked_token text NOT NULL,
    token_digest text NOT NULL,
    permissions jsonb NOT NULL,
    ip_allowlist jsonb DEFAULT '[]'::jsonb NOT NULL,
    active boolean DEFAULT true NOT NULL,
    expires_at timestamp with time zone,
    last_used_at timestamp with time zone,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT developer_api_keys_description_check CHECK (((description IS NULL) OR (length(description) <= 500))),
    CONSTRAINT developer_api_keys_environment_check CHECK ((environment = ANY (ARRAY['sandbox'::text, 'production'::text]))),
    CONSTRAINT developer_api_keys_ip_allowlist_check CHECK ((jsonb_typeof(ip_allowlist) = 'array'::text)),
    CONSTRAINT developer_api_keys_name_check CHECK (((length(name) >= 2) AND (length(name) <= 120))),
    CONSTRAINT developer_api_keys_permissions_check CHECK ((jsonb_typeof(permissions) = 'array'::text)),
    CONSTRAINT developer_api_keys_prefix_check CHECK ((prefix = ANY (ARRAY['dz23_test_'::text, 'dz23_live_'::text]))),
    CONSTRAINT developer_api_keys_token_digest_check CHECK ((token_digest ~ '^[0-9a-f]{64}$'::text))
);

-- TABLE: public.document_audit_events
CREATE TABLE public.document_audit_events (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    target_type text NOT NULL,
    target_id uuid NOT NULL,
    actor_id text NOT NULL,
    action text NOT NULL,
    request_id text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    CONSTRAINT document_audit_events_action_check CHECK ((action = ANY (ARRAY['document.upload_reserved'::text, 'document.upload_url_issued'::text, 'document.created'::text, 'document.deleted'::text, 'document.share_created'::text, 'document.share_accessed'::text, 'document.share_revoked'::text]))),
    CONSTRAINT document_audit_events_target_type_check CHECK ((target_type = ANY (ARRAY['upload'::text, 'document'::text, 'share'::text])))
);

-- TABLE: public.document_shares
CREATE TABLE public.document_shares (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    document_id uuid NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    created_by text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT document_shares_token_hash_check CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))
);

-- TABLE: public.document_upload_sessions
CREATE TABLE public.document_upload_sessions (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    idempotency_key_hash text NOT NULL,
    request_fingerprint text NOT NULL,
    object_key text NOT NULL,
    filename text NOT NULL,
    mime_type text NOT NULL,
    size_bytes bigint NOT NULL,
    sha256 text NOT NULL,
    status text NOT NULL,
    upload_url_envelope jsonb,
    upload_url_expires_at timestamp with time zone,
    document_id uuid,
    created_by text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT document_upload_sessions_idempotency_key_hash_check CHECK ((idempotency_key_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT document_upload_sessions_request_fingerprint_check CHECK ((request_fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT document_upload_sessions_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT document_upload_sessions_size_bytes_check CHECK ((size_bytes > 0)),
    CONSTRAINT document_upload_sessions_status_check CHECK ((status = ANY (ARRAY['reserved'::text, 'url_issued'::text, 'completed'::text])))
);

-- TABLE: public.email_delivery_operations
CREATE TABLE public.email_delivery_operations (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    provider_id text NOT NULL,
    idempotency_key_hash text NOT NULL,
    payload_hash text NOT NULL,
    status text NOT NULL,
    actor_id text NOT NULL,
    request_id text NOT NULL,
    lease_token uuid,
    lease_expires_at timestamp with time zone,
    provider_message_id text,
    error_code text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT ck_email_delivery_operations_state CHECK ((((status = 'accepted'::text) AND (lease_token IS NULL) AND (lease_expires_at IS NULL) AND (provider_message_id IS NULL) AND (error_code IS NULL) AND (completed_at IS NULL)) OR ((status = 'dispatching'::text) AND (lease_token IS NOT NULL) AND (lease_expires_at IS NOT NULL) AND (provider_message_id IS NULL) AND (error_code IS NULL) AND (completed_at IS NULL)) OR ((status = 'succeeded'::text) AND (lease_token IS NULL) AND (lease_expires_at IS NULL) AND (provider_message_id IS NOT NULL) AND (error_code IS NULL) AND (completed_at IS NOT NULL)) OR ((status = ANY (ARRAY['rejected'::text, 'unknown'::text])) AND (lease_token IS NULL) AND (lease_expires_at IS NULL) AND (provider_message_id IS NULL) AND (error_code IS NOT NULL) AND (completed_at IS NOT NULL)))),
    CONSTRAINT email_delivery_operations_actor_id_check CHECK (((length(actor_id) >= 1) AND (length(actor_id) <= 200))),
    CONSTRAINT email_delivery_operations_error_code_check CHECK (((error_code IS NULL) OR (error_code ~ '^[A-Z0-9_]{3,120}$'::text))),
    CONSTRAINT email_delivery_operations_idempotency_key_hash_check CHECK ((idempotency_key_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT email_delivery_operations_payload_hash_check CHECK ((payload_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT email_delivery_operations_provider_id_check CHECK ((provider_id = ANY (ARRAY['resend'::text, 'smtp'::text]))),
    CONSTRAINT email_delivery_operations_provider_message_id_check CHECK (((provider_message_id IS NULL) OR ((length(provider_message_id) >= 1) AND (length(provider_message_id) <= 998)))),
    CONSTRAINT email_delivery_operations_request_id_check CHECK (((length(request_id) >= 1) AND (length(request_id) <= 200))),
    CONSTRAINT email_delivery_operations_status_check CHECK ((status = ANY (ARRAY['accepted'::text, 'dispatching'::text, 'succeeded'::text, 'rejected'::text, 'unknown'::text])))
);

ALTER TABLE ONLY public.email_delivery_operations FORCE ROW LEVEL SECURITY;

-- TABLE: public.evolution_tenant_instances
CREATE TABLE public.evolution_tenant_instances (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    instance_name text NOT NULL,
    lifecycle_status text DEFAULT 'creating'::text NOT NULL,
    connection_state text DEFAULT 'close'::text NOT NULL,
    webhook_configured_at timestamp with time zone,
    ownership_confirmed_at timestamp with time zone,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT evolution_tenant_instances_connection_state_check CHECK ((connection_state = ANY (ARRAY['open'::text, 'connecting'::text, 'close'::text, 'unknown'::text]))),
    CONSTRAINT evolution_tenant_instances_lifecycle_status_check CHECK ((lifecycle_status = ANY (ARRAY['creating'::text, 'ready'::text, 'disconnecting'::text, 'disconnected'::text, 'deleting'::text, 'deleted'::text, 'error'::text])))
);

-- TABLE: public.external_access_grants
CREATE TABLE public.external_access_grants (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    identity_id uuid NOT NULL,
    token_hash text NOT NULL,
    scopes jsonb NOT NULL,
    status text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_by_user_id uuid NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    revoked_at timestamp with time zone,
    CONSTRAINT external_access_grants_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'consumed'::text, 'revoked'::text])))
);

-- TABLE: public.external_identities
CREATE TABLE public.external_identities (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    kind text NOT NULL,
    subject_ref text NOT NULL,
    email_hash text NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT external_identities_kind_check CHECK ((kind = ANY (ARRAY['customer'::text, 'employee'::text]))),
    CONSTRAINT external_identities_status_check CHECK ((status = ANY (ARRAY['active'::text, 'revoked'::text])))
);

-- TABLE: public.external_identity_audit_events
CREATE TABLE public.external_identity_audit_events (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    identity_id uuid NOT NULL,
    actor_type text NOT NULL,
    actor_id text NOT NULL,
    action text NOT NULL,
    outcome text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    CONSTRAINT external_identity_audit_events_action_check CHECK ((action = ANY (ARRAY['grant_issued'::text, 'grant_redeemed'::text, 'session_revoked'::text]))),
    CONSTRAINT external_identity_audit_events_actor_type_check CHECK ((actor_type = ANY (ARRAY['tenant_user'::text, 'external_identity'::text]))),
    CONSTRAINT external_identity_audit_events_outcome_check CHECK ((outcome = ANY (ARRAY['success'::text, 'rejected'::text])))
);

-- TABLE: public.external_sessions
CREATE TABLE public.external_sessions (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    identity_id uuid NOT NULL,
    token_hash text NOT NULL,
    scopes jsonb NOT NULL,
    status text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT external_sessions_status_check CHECK ((status = ANY (ARRAY['active'::text, 'revoked'::text])))
);

-- TABLE: public.feature_flags
CREATE TABLE public.feature_flags (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text,
    feature_key text NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    source text NOT NULL,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT feature_flags_source_check CHECK ((source = ANY (ARRAY['plan'::text, 'override'::text, 'system'::text])))
);

ALTER TABLE ONLY public.feature_flags FORCE ROW LEVEL SECURITY;

-- TABLE: public.fiscal_audit_events
CREATE TABLE public.fiscal_audit_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    actor_id text NOT NULL,
    request_id text,
    document_id uuid,
    type text NOT NULL,
    reference text NOT NULL,
    operation text NOT NULL,
    outcome text NOT NULL,
    provider_http_status integer,
    error_code text,
    occurred_at timestamp with time zone NOT NULL,
    provider_id text DEFAULT 'focus_nfe'::text NOT NULL,
    CONSTRAINT fiscal_audit_events_operation_check CHECK ((operation = ANY (ARRAY['issue'::text, 'consult'::text, 'cancel'::text, 'certificate_upload'::text, 'import_received'::text, 'download_artifact'::text]))),
    CONSTRAINT fiscal_audit_events_outcome_check CHECK ((outcome = ANY (ARRAY['success'::text, 'failure'::text]))),
    CONSTRAINT fiscal_audit_events_type_check CHECK ((type = ANY (ARRAY['nfe'::text, 'nfce'::text, 'nfse'::text])))
);

-- TABLE: public.fiscal_documents
CREATE TABLE public.fiscal_documents (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    type text NOT NULL,
    reference text NOT NULL,
    issue_idempotency_key_hash text NOT NULL,
    issue_request_hash text NOT NULL,
    provider_status text NOT NULL,
    provider_http_status integer NOT NULL,
    provider_response jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    cancel_idempotency_key_hash text,
    cancel_request_hash text,
    cancelled_at timestamp with time zone,
    provider_id text DEFAULT 'focus_nfe'::text NOT NULL,
    CONSTRAINT fiscal_documents_issue_idempotency_key_hash_check CHECK ((length(issue_idempotency_key_hash) = 64)),
    CONSTRAINT fiscal_documents_issue_request_hash_check CHECK ((length(issue_request_hash) = 64)),
    CONSTRAINT fiscal_documents_reference_check CHECK ((reference ~ '^[A-Za-z0-9]{1,64}$'::text)),
    CONSTRAINT fiscal_documents_type_check CHECK ((type = ANY (ARRAY['nfe'::text, 'nfce'::text, 'nfse'::text])))
);

-- TABLE: public.fiscal_provider_preference_audit
CREATE TABLE public.fiscal_provider_preference_audit (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    previous_provider text,
    selected_provider text NOT NULL,
    actor_id text NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL
);

-- TABLE: public.fiscal_received_product_imports
CREATE TABLE public.fiscal_received_product_imports (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    access_key text NOT NULL,
    provider_id text NOT NULL,
    result jsonb NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    business_unit_id uuid,
    CONSTRAINT ck_fiscal_received_import_access_key CHECK ((access_key ~ '^[0-9]{44}$'::text))
);

ALTER TABLE ONLY public.fiscal_received_product_imports FORCE ROW LEVEL SECURITY;

-- TABLE: public.google_auth_identities
CREATE TABLE public.google_auth_identities (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    subject text NOT NULL,
    email text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_login_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.google_auth_identities FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_audit_events
CREATE TABLE public.inbox_audit_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    conversation_id uuid,
    actor_id text NOT NULL,
    action text NOT NULL,
    expected_version bigint,
    resulting_version bigint,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.inbox_audit_events FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_business_hours
CREATE TABLE public.inbox_business_hours (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    queue_id uuid NOT NULL,
    weekday smallint NOT NULL,
    opens_at time without time zone NOT NULL,
    closes_at time without time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT inbox_business_hours_check CHECK ((closes_at > opens_at)),
    CONSTRAINT inbox_business_hours_weekday_check CHECK (((weekday >= 0) AND (weekday <= 6)))
);

ALTER TABLE ONLY public.inbox_business_hours FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_channel_delivery_events
CREATE TABLE public.inbox_channel_delivery_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    channel text NOT NULL,
    provider_message_id text NOT NULL,
    status text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT inbox_channel_delivery_events_status_check CHECK ((status = ANY (ARRAY['accepted'::text, 'queued'::text, 'sent'::text, 'delivered'::text, 'read'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.inbox_channel_delivery_events FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_channel_events
CREATE TABLE public.inbox_channel_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    channel text NOT NULL,
    provider_event_id text NOT NULL,
    event_type text NOT NULL,
    payload_hash text NOT NULL,
    status text DEFAULT 'accepted'::text NOT NULL,
    reason_code text,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT inbox_channel_events_channel_check CHECK ((channel = ANY (ARRAY['meta_whatsapp'::text, 'evolution'::text, 'web_chat'::text]))),
    CONSTRAINT inbox_channel_events_payload_hash_check CHECK ((payload_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT inbox_channel_events_status_check CHECK ((status = ANY (ARRAY['accepted'::text, 'processed'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.inbox_channel_events FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_channel_health
CREATE TABLE public.inbox_channel_health (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    channel text NOT NULL,
    state text NOT NULL,
    reason_code text,
    last_sync_at timestamp with time zone,
    last_event_at timestamp with time zone,
    last_delivery_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT inbox_channel_health_state_check CHECK ((state = ANY (ARRAY['never_configured'::text, 'configured'::text, 'disconnected'::text, 'degraded'::text, 'healthy'::text])))
);

ALTER TABLE ONLY public.inbox_channel_health FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_channel_outbox
CREATE TABLE public.inbox_channel_outbox (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    message_id uuid NOT NULL,
    effect text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    reason_code text,
    lease_owner text,
    lease_expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    lease_token uuid,
    correlation_id uuid NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT inbox_channel_outbox_attempts_check CHECK (((attempts >= 0) AND (attempts <= 100))),
    CONSTRAINT inbox_channel_outbox_effect_check CHECK ((effect = ANY (ARRAY['inbound_received'::text, 'outbound_send'::text]))),
    CONSTRAINT inbox_channel_outbox_lease_shape CHECK ((((status = 'processing'::text) AND (lease_owner IS NOT NULL) AND (lease_token IS NOT NULL) AND (lease_expires_at IS NOT NULL)) OR ((status <> 'processing'::text) AND (lease_owner IS NULL) AND (lease_token IS NULL) AND (lease_expires_at IS NULL)))),
    CONSTRAINT inbox_channel_outbox_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'completed'::text, 'dead_letter'::text])))
);

ALTER TABLE ONLY public.inbox_channel_outbox FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_contacts
CREATE TABLE public.inbox_contacts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    channel text NOT NULL,
    external_id text NOT NULL,
    display_name text DEFAULT 'Contato'::text NOT NULL,
    email text,
    phone text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT inbox_contacts_channel_check CHECK ((channel = ANY (ARRAY['meta_whatsapp'::text, 'evolution'::text, 'web_chat'::text])))
);

ALTER TABLE ONLY public.inbox_contacts FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_conversation_labels
CREATE TABLE public.inbox_conversation_labels (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    conversation_id uuid NOT NULL,
    label_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.inbox_conversation_labels FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_conversations
CREATE TABLE public.inbox_conversations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    contact_id uuid,
    queue_id uuid NOT NULL,
    channel text NOT NULL,
    provider_conversation_id text,
    status text DEFAULT 'open'::text NOT NULL,
    priority text DEFAULT 'normal'::text NOT NULL,
    assignee_actor_id text,
    assignee_team_id uuid,
    version bigint DEFAULT 1 NOT NULL,
    first_response_due_at timestamp with time zone,
    resolution_due_at timestamp with time zone,
    first_responded_at timestamp with time zone,
    resolved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    customer_name text NOT NULL,
    unread_count integer DEFAULT 0 NOT NULL,
    CONSTRAINT inbox_conversations_channel_check CHECK ((channel = ANY (ARRAY['meta_whatsapp'::text, 'evolution'::text, 'web_chat'::text]))),
    CONSTRAINT inbox_conversations_priority_check CHECK ((priority = ANY (ARRAY['low'::text, 'normal'::text, 'high'::text, 'urgent'::text]))),
    CONSTRAINT inbox_conversations_status_check CHECK ((status = ANY (ARRAY['open'::text, 'pending'::text, 'assigned'::text, 'resolved'::text]))),
    CONSTRAINT inbox_conversations_unread_count_check CHECK (((unread_count >= 0) AND (unread_count <= 100000))),
    CONSTRAINT inbox_conversations_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.inbox_conversations FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_holidays
CREATE TABLE public.inbox_holidays (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    queue_id uuid NOT NULL,
    holiday_date date NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.inbox_holidays FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_labels
CREATE TABLE public.inbox_labels (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    color text DEFAULT '#64748b'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.inbox_labels FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_macros
CREATE TABLE public.inbox_macros (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    active boolean DEFAULT true NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.inbox_macros FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_messages
CREATE TABLE public.inbox_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    conversation_id uuid NOT NULL,
    provider_message_id text,
    direction text NOT NULL,
    kind text DEFAULT 'text'::text NOT NULL,
    body text DEFAULT ''::text NOT NULL,
    author_actor_id text,
    delivery_status text DEFAULT 'accepted'::text NOT NULL,
    idempotency_key text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    mentions jsonb DEFAULT '[]'::jsonb NOT NULL,
    media_asset_id uuid,
    CONSTRAINT inbox_messages_delivery_status_check CHECK ((delivery_status = ANY (ARRAY['accepted'::text, 'queued'::text, 'sent'::text, 'delivered'::text, 'read'::text, 'failed'::text]))),
    CONSTRAINT inbox_messages_direction_check CHECK ((direction = ANY (ARRAY['inbound'::text, 'outbound'::text, 'internal'::text]))),
    CONSTRAINT inbox_messages_kind_check CHECK ((kind = ANY (ARRAY['text'::text, 'audio'::text, 'image'::text, 'document'::text, 'system'::text]))),
    CONSTRAINT inbox_messages_mentions_array CHECK ((jsonb_typeof(mentions) = 'array'::text))
);

ALTER TABLE ONLY public.inbox_messages FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_queues
CREATE TABLE public.inbox_queues (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    routing_mode text DEFAULT 'manual'::text NOT NULL,
    max_concurrent_per_agent integer DEFAULT 10 NOT NULL,
    timezone text DEFAULT 'America/Sao_Paulo'::text NOT NULL,
    active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT inbox_queues_max_concurrent_per_agent_check CHECK (((max_concurrent_per_agent >= 1) AND (max_concurrent_per_agent <= 100))),
    CONSTRAINT inbox_queues_routing_mode_check CHECK ((routing_mode = ANY (ARRAY['manual'::text, 'round_robin'::text, 'least_loaded'::text, 'sla'::text])))
);

ALTER TABLE ONLY public.inbox_queues FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_team_members
CREATE TABLE public.inbox_team_members (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    team_id uuid NOT NULL,
    actor_id text NOT NULL,
    capacity integer DEFAULT 10 NOT NULL,
    availability text DEFAULT 'offline'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT inbox_team_members_availability_check CHECK ((availability = ANY (ARRAY['online'::text, 'busy'::text, 'offline'::text]))),
    CONSTRAINT inbox_team_members_capacity_check CHECK (((capacity >= 1) AND (capacity <= 100)))
);

ALTER TABLE ONLY public.inbox_team_members FORCE ROW LEVEL SECURITY;

-- TABLE: public.inbox_teams
CREATE TABLE public.inbox_teams (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    queue_id uuid NOT NULL,
    name text NOT NULL,
    active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.inbox_teams FORCE ROW LEVEL SECURITY;

-- TABLE: public.integration_connection_audit_events
CREATE TABLE public.integration_connection_audit_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    actor_id text NOT NULL,
    provider_id text NOT NULL,
    operation text NOT NULL,
    outcome text NOT NULL,
    connection_id uuid,
    error_code text,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT integration_connection_audit_events_operation_check CHECK ((operation = ANY (ARRAY['save'::text, 'test'::text, 'disconnect'::text, 'list_workflows'::text, 'list_executions'::text, 'invoke_webhook'::text, 'list_channels'::text, 'send_message'::text, 'search_resources'::text, 'create_page'::text, 'list_contacts'::text, 'list_deals'::text, 'upsert_contact'::text, 'list_persons'::text, 'upsert_person'::text, 'list_products'::text, 'list_orders'::text, 'list_customers'::text, 'list_payments'::text, 'upsert_customer'::text, 'send_email'::text, 'generate_ai'::text, 'get_payment'::text, 'get_order'::text, 'create_pix'::text, 'process_webhook'::text, 'list_companies'::text, 'get_service_invoice'::text, 'sync_tracking'::text]))),
    CONSTRAINT integration_connection_audit_events_outcome_check CHECK ((outcome = ANY (ARRAY['success'::text, 'failure'::text])))
);

-- TABLE: public.integration_connections
CREATE TABLE public.integration_connections (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    provider_id text NOT NULL,
    credential_envelope jsonb NOT NULL,
    base_url text,
    status text NOT NULL,
    last_tested_at timestamp with time zone NOT NULL,
    last_error_code text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT integration_connections_status_check CHECK ((status = ANY (ARRAY['connected'::text, 'error'::text])))
);

-- TABLE: public.integration_oauth_audit_events
CREATE TABLE public.integration_oauth_audit_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    actor_id text NOT NULL,
    provider_id text NOT NULL,
    operation text NOT NULL,
    outcome text NOT NULL,
    grant_id uuid,
    error_code text,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT integration_oauth_audit_events_operation_check CHECK ((operation = ANY (ARRAY['authorize_start'::text, 'authorize_exchange'::text, 'refresh'::text, 'revoke'::text, 'list_events'::text, 'create_event'::text, 'list_messages'::text, 'send_email'::text, 'list_files'::text, 'create_folder'::text, 'upload_file'::text, 'list_sales'::text, 'list_segments'::text, 'list_contacts'::text, 'list_pages'::text]))),
    CONSTRAINT integration_oauth_audit_events_outcome_check CHECK ((outcome = ANY (ARRAY['success'::text, 'failure'::text])))
);

-- TABLE: public.integration_oauth_grants
CREATE TABLE public.integration_oauth_grants (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    provider_id text NOT NULL,
    token_envelope jsonb NOT NULL,
    scopes jsonb NOT NULL,
    token_type text NOT NULL,
    external_account_id text,
    external_account_label text,
    status text NOT NULL,
    expires_at timestamp with time zone,
    refresh_expires_at timestamp with time zone,
    last_error_code text,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT integration_oauth_grants_status_check CHECK ((status = ANY (ARRAY['active'::text, 'error'::text, 'revoked'::text]))),
    CONSTRAINT integration_oauth_grants_version_check CHECK ((version > 0))
);

-- TABLE: public.integration_oauth_states
CREATE TABLE public.integration_oauth_states (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    actor_id text NOT NULL,
    provider_id text NOT NULL,
    state_hash text NOT NULL,
    code_verifier_envelope jsonb NOT NULL,
    redirect_uri text NOT NULL,
    scopes jsonb NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT integration_oauth_states_state_hash_check CHECK ((length(state_hash) = 64))
);

-- TABLE: public.inventory_stock_balances
CREATE TABLE public.inventory_stock_balances (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    business_unit_id uuid NOT NULL,
    product_id uuid NOT NULL,
    stock numeric(15,3) NOT NULL,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT inventory_stock_balances_stock_check CHECK ((stock >= (0)::numeric))
);

ALTER TABLE ONLY public.inventory_stock_balances FORCE ROW LEVEL SECURITY;

-- TABLE: public.inventory_stock_movements
CREATE TABLE public.inventory_stock_movements (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    product_id uuid NOT NULL,
    sale_id uuid,
    movement_type text NOT NULL,
    quantity numeric(15,3) NOT NULL,
    previous_stock numeric(15,3) NOT NULL,
    resulting_stock numeric(15,3) NOT NULL,
    reason text,
    effect_key text,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    business_unit_id uuid,
    previous_unit_stock numeric(15,3),
    resulting_unit_stock numeric(15,3),
    CONSTRAINT inventory_stock_movements_check CHECK (((quantity <> (0)::numeric) OR (movement_type = 'adjustment'::text))),
    CONSTRAINT inventory_stock_movements_movement_type_check CHECK ((movement_type = ANY (ARRAY['entry'::text, 'output'::text, 'adjustment'::text, 'pos_sale'::text, 'pos_reversal'::text]))),
    CONSTRAINT inventory_stock_movements_previous_stock_check CHECK ((previous_stock >= (0)::numeric)),
    CONSTRAINT inventory_stock_movements_previous_unit_stock_check CHECK ((previous_unit_stock >= (0)::numeric)),
    CONSTRAINT inventory_stock_movements_resulting_stock_check CHECK ((resulting_stock >= (0)::numeric)),
    CONSTRAINT inventory_stock_movements_resulting_unit_stock_check CHECK ((resulting_unit_stock >= (0)::numeric)),
    CONSTRAINT inventory_stock_movements_unit_values_consistent CHECK ((((business_unit_id IS NULL) AND (previous_unit_stock IS NULL) AND (resulting_unit_stock IS NULL)) OR ((business_unit_id IS NOT NULL) AND (previous_unit_stock IS NOT NULL) AND (resulting_unit_stock IS NOT NULL))))
);

ALTER TABLE ONLY public.inventory_stock_movements FORCE ROW LEVEL SECURITY;

-- TABLE: public.invoice_history
CREATE TABLE public.invoice_history (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text,
    subscription_id uuid,
    stripe_invoice_id text,
    status text NOT NULL,
    amount_due numeric(12,2),
    amount_paid numeric(12,2),
    currency text,
    invoice_url text,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone
);

-- TABLE: public.licenses
CREATE TABLE public.licenses (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    subscription_id uuid,
    status text NOT NULL,
    starts_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone,
    grace_period_ends_at timestamp with time zone,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT licenses_status_check CHECK ((status = ANY (ARRAY['active'::text, 'trialing'::text, 'grace_period'::text, 'suspended'::text, 'expired'::text, 'canceled'::text])))
);

-- TABLE: public.mobile_push_tokens
CREATE TABLE public.mobile_push_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    user_id text NOT NULL,
    token text NOT NULL,
    platform text NOT NULL,
    app_version text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT mobile_push_tokens_platform_check CHECK ((platform = ANY (ARRAY['android'::text, 'ios'::text])))
);

ALTER TABLE ONLY public.mobile_push_tokens FORCE ROW LEVEL SECURITY;

-- TABLE: public.observability_audit_events
CREATE TABLE public.observability_audit_events (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    incident_id uuid NOT NULL,
    actor_id text NOT NULL,
    action text NOT NULL,
    outcome text NOT NULL,
    request_id text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    CONSTRAINT observability_audit_events_action_check CHECK ((action = ANY (ARRAY['incident.opened'::text, 'incident.resolved'::text]))),
    CONSTRAINT observability_audit_events_outcome_check CHECK ((outcome = 'success'::text))
);

-- TABLE: public.observability_incidents
CREATE TABLE public.observability_incidents (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    service text NOT NULL,
    severity text NOT NULL,
    message text NOT NULL,
    source text NOT NULL,
    status text NOT NULL,
    opened_at timestamp with time zone NOT NULL,
    opened_by text NOT NULL,
    resolved_at timestamp with time zone,
    resolved_by text,
    CONSTRAINT observability_incidents_check CHECK ((((status = 'open'::text) AND (resolved_at IS NULL) AND (resolved_by IS NULL)) OR ((status = 'resolved'::text) AND (resolved_at IS NOT NULL) AND (resolved_by IS NOT NULL)))),
    CONSTRAINT observability_incidents_message_check CHECK (((length(message) >= 1) AND (length(message) <= 2000))),
    CONSTRAINT observability_incidents_service_check CHECK (((length(service) >= 1) AND (length(service) <= 120))),
    CONSTRAINT observability_incidents_severity_check CHECK ((severity = ANY (ARRAY['info'::text, 'warning'::text, 'critical'::text]))),
    CONSTRAINT observability_incidents_source_check CHECK (((length(source) >= 1) AND (length(source) <= 120))),
    CONSTRAINT observability_incidents_status_check CHECK ((status = ANY (ARRAY['open'::text, 'resolved'::text])))
);

-- TABLE: public.observability_integration_audit_events
CREATE TABLE public.observability_integration_audit_events (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    integration_id uuid NOT NULL,
    actor_id text NOT NULL,
    action text NOT NULL,
    outcome text NOT NULL,
    request_id text NOT NULL,
    error_code text,
    occurred_at timestamp with time zone NOT NULL,
    CONSTRAINT observability_integration_audit_events_action_check CHECK ((action = ANY (ARRAY['integration.saved'::text, 'integration.enabled'::text, 'integration.disabled'::text, 'integration.removed'::text, 'integration.denied'::text]))),
    CONSTRAINT observability_integration_audit_events_outcome_check CHECK ((outcome = ANY (ARRAY['success'::text, 'rejected'::text])))
);

-- TABLE: public.observability_integrations
CREATE TABLE public.observability_integrations (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    provider text NOT NULL,
    label text NOT NULL,
    endpoint text NOT NULL,
    credential_envelope jsonb,
    enabled boolean DEFAULT true NOT NULL,
    status text NOT NULL,
    last_tested_at timestamp with time zone NOT NULL,
    last_error_code text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT observability_integrations_provider_check CHECK ((provider = ANY (ARRAY['uptime-kuma'::text, 'grafana'::text, 'prometheus'::text, 'datadog'::text, 'custom'::text]))),
    CONSTRAINT observability_integrations_status_check CHECK ((status = ANY (ARRAY['connected'::text, 'error'::text])))
);

-- TABLE: public.observability_metric_snapshots
CREATE TABLE public.observability_metric_snapshots (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    source text NOT NULL,
    services jsonb NOT NULL,
    queues jsonb NOT NULL,
    jobs jsonb NOT NULL,
    observed_at timestamp with time zone NOT NULL,
    ingested_at timestamp with time zone NOT NULL,
    ingested_by text NOT NULL,
    request_id text NOT NULL,
    CONSTRAINT observability_metric_snapshots_source_check CHECK ((source = ANY (ARRAY['uptime-kuma'::text, 'grafana'::text, 'prometheus'::text, 'datadog'::text, 'custom'::text])))
);

-- TABLE: public.operational_onboarding_audit_events
CREATE TABLE public.operational_onboarding_audit_events (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    onboarding_request_id uuid NOT NULL,
    actor_id text NOT NULL,
    action text NOT NULL,
    activation_status text NOT NULL,
    request_id text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    business_type text,
    activated_modules jsonb,
    unavailable_modules jsonb,
    niche_package jsonb,
    CONSTRAINT operational_onboarding_activated_modules_shape_check CHECK (((activated_modules IS NULL) OR (jsonb_typeof(activated_modules) = 'array'::text))),
    CONSTRAINT operational_onboarding_activation_status_check CHECK ((activation_status = ANY (ARRAY['channel_pending'::text, 'profile_complete'::text, 'plan_upgrade_required'::text]))),
    CONSTRAINT operational_onboarding_audit_events_action_check CHECK ((action = 'onboarding.completed'::text)),
    CONSTRAINT operational_onboarding_niche_package_shape_check CHECK (((niche_package IS NULL) OR ((jsonb_typeof(niche_package) = 'object'::text) AND (jsonb_typeof((niche_package -> 'id'::text)) = 'string'::text) AND (jsonb_typeof((niche_package -> 'version'::text)) = 'number'::text) AND (jsonb_typeof((niche_package -> 'familyName'::text)) = 'string'::text) AND (jsonb_typeof((niche_package -> 'variationName'::text)) = 'string'::text)))),
    CONSTRAINT operational_onboarding_unavailable_modules_shape_check CHECK (((unavailable_modules IS NULL) OR (jsonb_typeof(unavailable_modules) = 'array'::text)))
);

ALTER TABLE ONLY public.operational_onboarding_audit_events FORCE ROW LEVEL SECURITY;

-- TABLE: public.passkey_challenges
CREATE TABLE public.passkey_challenges (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    challenge text NOT NULL,
    purpose text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT passkey_challenges_attempts_check CHECK (((attempts >= 0) AND (attempts <= 5))),
    CONSTRAINT passkey_challenges_purpose_check CHECK ((purpose = ANY (ARRAY['registration'::text, 'authentication'::text])))
);

-- TABLE: public.payment_attempts
CREATE TABLE public.payment_attempts (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text,
    subscription_id uuid,
    stripe_payment_intent_id text,
    status text NOT NULL,
    failure_code text,
    amount numeric(12,2),
    currency text,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone
);

-- TABLE: public.plan_features
CREATE TABLE public.plan_features (
    id uuid NOT NULL,
    plan_id uuid NOT NULL,
    feature_key text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    limit_value integer,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone
);

-- TABLE: public.plans
CREATE TABLE public.plans (
    id uuid NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    status text NOT NULL,
    stripe_product_id text,
    stripe_price_monthly_id text,
    stripe_price_yearly_id text,
    limits jsonb DEFAULT '{}'::jsonb NOT NULL,
    permissions jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    stripe_price_six_month_id text,
    CONSTRAINT plans_code_check CHECK ((code = ANY (ARRAY['starter'::text, 'professional'::text, 'business'::text, 'enterprise'::text]))),
    CONSTRAINT plans_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'archived'::text])))
);

-- TABLE: public.pos_cash_movements
CREATE TABLE public.pos_cash_movements (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    register_id uuid NOT NULL,
    sale_id uuid,
    type text NOT NULL,
    amount numeric(12,2) NOT NULL,
    reason text,
    operator text NOT NULL,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    business_unit_id uuid,
    CONSTRAINT pos_cash_movements_amount_check CHECK ((amount > (0)::numeric)),
    CONSTRAINT pos_cash_movements_type_check CHECK ((type = ANY (ARRAY['sangria'::text, 'suprimento'::text, 'venda'::text, 'cancelamento'::text])))
);

ALTER TABLE ONLY public.pos_cash_movements FORCE ROW LEVEL SECURITY;

-- TABLE: public.pos_cash_registers
CREATE TABLE public.pos_cash_registers (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    operator text NOT NULL,
    status text NOT NULL,
    initial_amount numeric(12,2) NOT NULL,
    expected_amount numeric(12,2),
    informed_amount numeric(12,2),
    difference numeric(12,2),
    notes text,
    opened_at timestamp with time zone NOT NULL,
    closed_at timestamp with time zone,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    business_unit_id uuid,
    CONSTRAINT pos_cash_registers_initial_amount_check CHECK ((initial_amount >= (0)::numeric)),
    CONSTRAINT pos_cash_registers_status_check CHECK ((status = ANY (ARRAY['aberto'::text, 'fechado'::text, 'divergente'::text])))
);

ALTER TABLE ONLY public.pos_cash_registers FORCE ROW LEVEL SECURITY;

-- TABLE: public.pos_finalize_idempotency
CREATE TABLE public.pos_finalize_idempotency (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    idempotency_key text NOT NULL,
    sale_id uuid,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    business_unit_id uuid
);

ALTER TABLE ONLY public.pos_finalize_idempotency FORCE ROW LEVEL SECURITY;

-- TABLE: public.pos_finance_ledger_entries
CREATE TABLE public.pos_finance_ledger_entries (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    sale_id uuid NOT NULL,
    original_entry_id uuid,
    workspace_record_id uuid,
    movement_type text NOT NULL,
    payment_index integer NOT NULL,
    payment_method text NOT NULL,
    amount numeric(12,2) NOT NULL,
    status text NOT NULL,
    effect_key text NOT NULL,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pos_finance_ledger_entries_amount_check CHECK ((amount <> (0)::numeric)),
    CONSTRAINT pos_finance_ledger_entries_movement_type_check CHECK ((movement_type = ANY (ARRAY['pos_sale'::text, 'pos_reversal'::text]))),
    CONSTRAINT pos_finance_ledger_entries_payment_index_check CHECK ((payment_index >= 0)),
    CONSTRAINT pos_finance_ledger_entries_status_check CHECK ((status = ANY (ARRAY['paid'::text, 'receivable'::text, 'reversed'::text])))
);

-- TABLE: public.pos_sale_integration_outbox
CREATE TABLE public.pos_sale_integration_outbox (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    sale_id uuid NOT NULL,
    integration text NOT NULL,
    status text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    error_code text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    processed_at timestamp with time zone,
    effect_key text,
    business_unit_id uuid,
    CONSTRAINT pos_sale_integration_outbox_integration_check CHECK ((integration = ANY (ARRAY['inventory'::text, 'finance'::text, 'inventory_reversal'::text, 'finance_reversal'::text]))),
    CONSTRAINT pos_sale_integration_outbox_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'processed'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.pos_sale_integration_outbox FORCE ROW LEVEL SECURITY;

-- TABLE: public.pos_sale_items
CREATE TABLE public.pos_sale_items (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    sale_id uuid NOT NULL,
    product_id text NOT NULL,
    name text NOT NULL,
    unit_price numeric(12,2) NOT NULL,
    quantity numeric(12,3) NOT NULL,
    discount numeric(12,2) DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pos_sale_items_discount_check CHECK ((discount >= (0)::numeric)),
    CONSTRAINT pos_sale_items_quantity_check CHECK ((quantity > (0)::numeric)),
    CONSTRAINT pos_sale_items_unit_price_check CHECK ((unit_price >= (0)::numeric))
);

ALTER TABLE ONLY public.pos_sale_items FORCE ROW LEVEL SECURITY;

-- TABLE: public.pos_sale_payments
CREATE TABLE public.pos_sale_payments (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    sale_id uuid NOT NULL,
    method text NOT NULL,
    amount numeric(12,2) NOT NULL,
    installments numeric(3,0),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pos_sale_payments_amount_check CHECK ((amount > (0)::numeric)),
    CONSTRAINT pos_sale_payments_installments_check CHECK (((installments IS NULL) OR (installments >= (1)::numeric))),
    CONSTRAINT pos_sale_payments_method_check CHECK ((method = ANY (ARRAY['dinheiro'::text, 'pix'::text, 'debito'::text, 'credito'::text, 'vale'::text, 'voucher'::text, 'fiado'::text, 'crediario'::text, 'link'::text])))
);

ALTER TABLE ONLY public.pos_sale_payments FORCE ROW LEVEL SECURITY;

-- TABLE: public.pos_sales
CREATE TABLE public.pos_sales (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    register_id uuid NOT NULL,
    client_id text,
    vendor text,
    observations text,
    discount numeric(12,2) NOT NULL,
    subtotal numeric(12,2) NOT NULL,
    total numeric(12,2) NOT NULL,
    status text NOT NULL,
    cancel_reason text,
    canceled_at timestamp with time zone,
    canceled_by text,
    synced boolean DEFAULT true NOT NULL,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    business_unit_id uuid,
    CONSTRAINT pos_sales_discount_check CHECK ((discount >= (0)::numeric)),
    CONSTRAINT pos_sales_status_check CHECK ((status = ANY (ARRAY['concluida'::text, 'cancelada'::text]))),
    CONSTRAINT pos_sales_subtotal_check CHECK ((subtotal >= (0)::numeric)),
    CONSTRAINT pos_sales_total_check CHECK ((total >= (0)::numeric))
);

ALTER TABLE ONLY public.pos_sales FORCE ROW LEVEL SECURITY;

-- TABLE: public.privacy_audit_events
CREATE TABLE public.privacy_audit_events (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    tenant_id text NOT NULL,
    action text NOT NULL,
    status text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT privacy_audit_events_action_check CHECK ((action = ANY (ARRAY['personal_data_exported'::text, 'erasure_requested'::text, 'erasure_cancelled'::text]))),
    CONSTRAINT privacy_audit_events_status_check CHECK ((status = ANY (ARRAY['success'::text, 'accepted'::text, 'cancelled'::text])))
);

-- TABLE: public.privacy_erasure_requests
CREATE TABLE public.privacy_erasure_requests (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    tenant_id text NOT NULL,
    status text NOT NULL,
    reason text,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    review_due_at timestamp with time zone NOT NULL,
    resolved_at timestamp with time zone,
    CONSTRAINT privacy_erasure_requests_reason_check CHECK (((reason IS NULL) OR (char_length(reason) <= 500))),
    CONSTRAINT privacy_erasure_requests_status_check CHECK ((status = ANY (ARRAY['pending_review'::text, 'cancelled'::text, 'completed'::text, 'rejected'::text])))
);

-- TABLE: public.provider_webhook_evidence
CREATE TABLE public.provider_webhook_evidence (
    id uuid NOT NULL,
    scope text NOT NULL,
    credential_key text NOT NULL,
    credential_source text NOT NULL,
    authentication_method text NOT NULL,
    payload_hash text NOT NULL,
    request_id_hash text NOT NULL,
    verified_at timestamp with time zone NOT NULL,
    CONSTRAINT provider_webhook_evidence_authentication_method_check CHECK ((authentication_method = ANY (ARRAY['challenge_token'::text, 'hmac_sha256'::text, 'shared_secret_header'::text, 'signed_dispatch'::text]))),
    CONSTRAINT provider_webhook_evidence_credential_key_check CHECK ((credential_key ~ '^[A-Z][A-Z0-9_]{1,99}$'::text)),
    CONSTRAINT provider_webhook_evidence_credential_source_check CHECK ((credential_source = ANY (ARRAY['runtime_env'::text, 'managed_connection'::text]))),
    CONSTRAINT provider_webhook_evidence_payload_hash_check CHECK ((payload_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT provider_webhook_evidence_request_id_hash_check CHECK ((request_id_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT provider_webhook_evidence_verified_at_check CHECK ((verified_at <= clock_timestamp()))
);

-- TABLE: public.push_subscriptions
CREATE TABLE public.push_subscriptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    user_id text NOT NULL,
    endpoint text NOT NULL,
    p256dh text NOT NULL,
    auth_secret text NOT NULL,
    user_agent text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

-- TABLE: public.scheduler_leases
CREATE TABLE public.scheduler_leases (
    lease_key text NOT NULL,
    holder_id text NOT NULL,
    fencing_token bigint NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT scheduler_leases_fencing_token_check CHECK ((fencing_token > 0))
);

-- TABLE: public.secret_rotation_attestations
CREATE TABLE public.secret_rotation_attestations (
    id uuid NOT NULL,
    scope text NOT NULL,
    actor_id uuid NOT NULL,
    secret_fingerprint_hmac text NOT NULL,
    component_manifest text[] NOT NULL,
    rotated_at timestamp with time zone NOT NULL,
    attested_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    evidence_ref text NOT NULL,
    evidence_sha256 text NOT NULL,
    revocation_evidence_ref text NOT NULL,
    revocation_evidence_sha256 text NOT NULL,
    validation_state text NOT NULL,
    validation_evidence_ref text NOT NULL,
    validation_evidence_sha256 text NOT NULL,
    CONSTRAINT secret_rotation_attestations_check CHECK (((evidence_ref <> revocation_evidence_ref) AND (evidence_ref <> validation_evidence_ref) AND (revocation_evidence_ref <> validation_evidence_ref))),
    CONSTRAINT secret_rotation_attestations_check1 CHECK (((evidence_sha256 <> revocation_evidence_sha256) AND (evidence_sha256 <> validation_evidence_sha256) AND (revocation_evidence_sha256 <> validation_evidence_sha256))),
    CONSTRAINT secret_rotation_attestations_check2 CHECK ((rotated_at <= attested_at)),
    CONSTRAINT secret_rotation_attestations_check3 CHECK ((rotated_at >= (attested_at - '90 days'::interval))),
    CONSTRAINT secret_rotation_attestations_check4 CHECK (((expires_at > attested_at) AND (expires_at <= (attested_at + '90 days'::interval)))),
    CONSTRAINT secret_rotation_attestations_component_manifest_check CHECK ((cardinality(component_manifest) > 0)),
    CONSTRAINT secret_rotation_attestations_evidence_ref_check CHECK (((char_length(evidence_ref) >= 3) AND (char_length(evidence_ref) <= 500))),
    CONSTRAINT secret_rotation_attestations_evidence_sha256_check CHECK ((evidence_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT secret_rotation_attestations_revocation_evidence_ref_check CHECK (((char_length(revocation_evidence_ref) >= 3) AND (char_length(revocation_evidence_ref) <= 500))),
    CONSTRAINT secret_rotation_attestations_revocation_evidence_sha256_check CHECK ((revocation_evidence_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT secret_rotation_attestations_secret_fingerprint_hmac_check CHECK ((secret_fingerprint_hmac ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT secret_rotation_attestations_validation_evidence_ref_check CHECK (((char_length(validation_evidence_ref) >= 3) AND (char_length(validation_evidence_ref) <= 500))),
    CONSTRAINT secret_rotation_attestations_validation_evidence_sha256_check CHECK ((validation_evidence_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT secret_rotation_attestations_validation_state_check CHECK ((validation_state = 'operator_attested'::text))
);

-- TABLE: public.secret_rotation_provider_verification_components
CREATE TABLE public.secret_rotation_provider_verification_components (
    id uuid NOT NULL,
    verification_id uuid NOT NULL,
    component_key text NOT NULL,
    provider_account_hash text NOT NULL,
    evidence_sha256 text NOT NULL,
    outcome text NOT NULL,
    CONSTRAINT secret_rotation_provider_verificati_provider_account_hash_check CHECK ((provider_account_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT secret_rotation_provider_verification_com_evidence_sha256_check CHECK ((evidence_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT secret_rotation_provider_verification_compo_component_key_check CHECK ((component_key ~ '^[A-Z][A-Z0-9_]{1,99}$'::text)),
    CONSTRAINT secret_rotation_provider_verification_components_outcome_check CHECK ((outcome = 'verified'::text))
);

-- TABLE: public.secret_rotation_provider_verifications
CREATE TABLE public.secret_rotation_provider_verifications (
    id uuid NOT NULL,
    attestation_id uuid NOT NULL,
    verifier_id text NOT NULL,
    verification_method text NOT NULL,
    provider_event_sha256 text NOT NULL,
    receipt_sha256 text NOT NULL,
    receipt_signature text NOT NULL,
    signature_algorithm text NOT NULL,
    signing_key_id text NOT NULL,
    run_id uuid NOT NULL,
    source_commit text NOT NULL,
    image_digest text NOT NULL,
    verified_at timestamp with time zone NOT NULL,
    CONSTRAINT secret_rotation_provider_verificati_provider_event_sha256_check CHECK ((provider_event_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT secret_rotation_provider_verification_signature_algorithm_check CHECK ((signature_algorithm = 'ECDSA_SHA_256'::text)),
    CONSTRAINT secret_rotation_provider_verification_verification_method_check CHECK ((verification_method = ANY (ARRAY['provider_api'::text, 'provider_webhook'::text]))),
    CONSTRAINT secret_rotation_provider_verifications_image_digest_check CHECK ((image_digest ~ '^sha256:[0-9a-f]{64}$'::text)),
    CONSTRAINT secret_rotation_provider_verifications_receipt_sha256_check CHECK ((receipt_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT secret_rotation_provider_verifications_receipt_signature_check CHECK (((char_length(receipt_signature) >= 40) AND (char_length(receipt_signature) <= 2048))),
    CONSTRAINT secret_rotation_provider_verifications_signing_key_id_check CHECK (((char_length(signing_key_id) >= 3) AND (char_length(signing_key_id) <= 300))),
    CONSTRAINT secret_rotation_provider_verifications_source_commit_check CHECK ((source_commit ~ '^[0-9a-f]{7,40}$'::text)),
    CONSTRAINT secret_rotation_provider_verifications_verifier_id_check CHECK (((char_length(verifier_id) >= 3) AND (char_length(verifier_id) <= 200)))
);

-- TABLE: public.sofia_conversation_log
CREATE TABLE public.sofia_conversation_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid,
    project text NOT NULL,
    contact_wa_id text NOT NULL,
    direction text NOT NULL,
    message_id text NOT NULL,
    message_type text DEFAULT 'text'::text NOT NULL,
    intent text,
    confidence numeric,
    provider text,
    status text DEFAULT 'recorded'::text NOT NULL,
    latency_ms integer,
    raw_event_hash text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    llm_provider text,
    llm_model text,
    input_tokens integer,
    output_tokens integer,
    total_tokens integer,
    reported_cost_usd_micros integer
);

-- TABLE: public.sofia_forget_audit_events
CREATE TABLE public.sofia_forget_audit_events (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text,
    user_id text,
    request_id text,
    scope text NOT NULL,
    status text NOT NULL,
    target_type text NOT NULL,
    target_id text,
    module text,
    sensitivity text,
    explicit_allow_tenant_wide boolean DEFAULT false NOT NULL,
    physical_delete_requested boolean DEFAULT false NOT NULL,
    physical_delete_executed boolean DEFAULT false NOT NULL,
    reason_code text,
    error_code text,
    metadata_keys jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.sofia_forget_audit_events FORCE ROW LEVEL SECURITY;

-- TABLE: public.sofia_forget_idempotency_records
CREATE TABLE public.sofia_forget_idempotency_records (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    user_id text NOT NULL,
    scope text NOT NULL,
    target_type text NOT NULL,
    target_id text,
    idempotency_key_hash text NOT NULL,
    request_hash text NOT NULL,
    result_status text NOT NULL,
    result_payload jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone
);

ALTER TABLE ONLY public.sofia_forget_idempotency_records FORCE ROW LEVEL SECURITY;

-- TABLE: public.sofia_human_queue
CREATE TABLE public.sofia_human_queue (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid,
    project text NOT NULL,
    contact_wa_id text NOT NULL,
    contact_name text,
    message_id text NOT NULL,
    message_text text,
    reason text NOT NULL,
    intent text,
    confidence numeric,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone
);

-- TABLE: public.sofia_response_evaluations
CREATE TABLE public.sofia_response_evaluations (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    message_id text NOT NULL,
    contact_id text,
    channel text NOT NULL,
    score integer NOT NULL,
    note text,
    evaluator_id text NOT NULL,
    request_id text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT sofia_response_evaluations_score_check CHECK ((score = ANY (ARRAY['-1'::integer, 1])))
);

-- TABLE: public.storage_audit_events
CREATE TABLE public.storage_audit_events (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    user_id text,
    request_id text,
    action text NOT NULL,
    status text NOT NULL,
    module text NOT NULL,
    bucket text,
    object_key text,
    filename text,
    mime_type text,
    size_bytes bigint,
    sha256 text,
    error_code text,
    metadata_keys jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

-- TABLE: public.subscription_audit
CREATE TABLE public.subscription_audit (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    subscription_id uuid,
    action text NOT NULL,
    status text NOT NULL,
    reason_code text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone
);

-- TABLE: public.subscription_items
CREATE TABLE public.subscription_items (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    subscription_id uuid NOT NULL,
    stripe_subscription_item_id text,
    stripe_price_id text NOT NULL,
    quantity integer DEFAULT 1 NOT NULL,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT subscription_items_quantity_check CHECK ((quantity > 0))
);

-- TABLE: public.subscriptions
CREATE TABLE public.subscriptions (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    billing_customer_id uuid NOT NULL,
    plan_id uuid NOT NULL,
    stripe_subscription_id text,
    status text NOT NULL,
    "interval" text NOT NULL,
    current_period_start timestamp with time zone,
    current_period_end timestamp with time zone,
    trial_ends_at timestamp with time zone,
    canceled_at timestamp with time zone,
    cancel_at_period_end boolean DEFAULT false NOT NULL,
    grace_period_ends_at timestamp with time zone,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT subscriptions_interval_check CHECK (("interval" = ANY (ARRAY['monthly'::text, 'sixMonth'::text, 'yearly'::text]))),
    CONSTRAINT subscriptions_status_check CHECK ((status = ANY (ARRAY['trialing'::text, 'active'::text, 'past_due'::text, 'canceled'::text, 'unpaid'::text, 'incomplete'::text, 'incomplete_expired'::text, 'paused'::text])))
);

ALTER TABLE ONLY public.subscriptions FORCE ROW LEVEL SECURITY;

-- TABLE: public.tenant_asset_audit_events
CREATE TABLE public.tenant_asset_audit_events (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    asset_id uuid NOT NULL,
    actor_id text NOT NULL,
    action text NOT NULL,
    request_id text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    CONSTRAINT tenant_asset_audit_events_action_check CHECK ((action = ANY (ARRAY['asset.upload_requested'::text, 'asset.completed'::text, 'asset.deleted'::text])))
);

ALTER TABLE ONLY public.tenant_asset_audit_events FORCE ROW LEVEL SECURITY;

-- TABLE: public.tenant_assets
CREATE TABLE public.tenant_assets (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    purpose text NOT NULL,
    object_key text NOT NULL,
    filename text NOT NULL,
    mime_type text NOT NULL,
    size_bytes bigint NOT NULL,
    sha256 text NOT NULL,
    status text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone,
    deleted_at timestamp with time zone,
    CONSTRAINT tenant_assets_purpose_check CHECK ((purpose = ANY (ARRAY['logo'::text, 'onboarding'::text, 'attachment'::text]))),
    CONSTRAINT tenant_assets_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT tenant_assets_size_bytes_check CHECK ((size_bytes > 0)),
    CONSTRAINT tenant_assets_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'ready'::text, 'deleted'::text])))
);

ALTER TABLE ONLY public.tenant_assets FORCE ROW LEVEL SECURITY;

-- TABLE: public.tenant_branding
CREATE TABLE public.tenant_branding (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    brand_name text NOT NULL,
    primary_color text NOT NULL,
    logo_asset_id uuid,
    updated_by text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT tenant_branding_brand_name_check CHECK (((length(brand_name) >= 1) AND (length(brand_name) <= 80))),
    CONSTRAINT tenant_branding_primary_color_check CHECK ((primary_color ~ '^#[0-9a-f]{6}$'::text))
);

ALTER TABLE ONLY public.tenant_branding FORCE ROW LEVEL SECURITY;

-- TABLE: public.tenant_branding_audit_events
CREATE TABLE public.tenant_branding_audit_events (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    branding_id uuid NOT NULL,
    actor_id text NOT NULL,
    action text NOT NULL,
    request_id text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    CONSTRAINT tenant_branding_audit_events_action_check CHECK ((action = 'branding.updated'::text))
);

ALTER TABLE ONLY public.tenant_branding_audit_events FORCE ROW LEVEL SECURITY;

-- TABLE: public.tenant_documents
CREATE TABLE public.tenant_documents (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    upload_session_id uuid NOT NULL,
    object_key text NOT NULL,
    filename text NOT NULL,
    mime_type text NOT NULL,
    size_bytes bigint NOT NULL,
    sha256 text NOT NULL,
    status text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT tenant_documents_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT tenant_documents_size_bytes_check CHECK ((size_bytes > 0)),
    CONSTRAINT tenant_documents_status_check CHECK ((status = ANY (ARRAY['ready'::text, 'deleted'::text])))
);

-- TABLE: public.usage_counters
CREATE TABLE public.usage_counters (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    feature_key text NOT NULL,
    period_start timestamp with time zone NOT NULL,
    period_end timestamp with time zone NOT NULL,
    quantity integer DEFAULT 0 NOT NULL,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT usage_counters_quantity_check CHECK ((quantity >= 0))
);

-- TABLE: public.user_passkeys
CREATE TABLE public.user_passkeys (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    credential_id text NOT NULL,
    public_key text NOT NULL,
    counter bigint DEFAULT 0 NOT NULL,
    transports jsonb DEFAULT '[]'::jsonb NOT NULL,
    device_type text NOT NULL,
    backed_up boolean DEFAULT false NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    CONSTRAINT user_passkeys_counter_check CHECK ((counter >= 0)),
    CONSTRAINT user_passkeys_device_type_check CHECK ((device_type = ANY (ARRAY['singleDevice'::text, 'multiDevice'::text]))),
    CONSTRAINT user_passkeys_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 80)))
);

-- VIEW: public.users
CREATE VIEW public.users WITH (security_invoker='true') AS
 SELECT id,
    email,
    name,
    status,
    avatar_url,
    created_at,
    updated_at,
    phone,
    locale,
    timezone
   FROM dz23_api.users;

-- TABLE: public.webhook_events
CREATE TABLE public.webhook_events (
    id uuid NOT NULL,
    stripe_event_id text NOT NULL,
    event_type text NOT NULL,
    status text NOT NULL,
    payload_hash text NOT NULL,
    error_code text,
    processed_at timestamp with time zone,
    created_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT webhook_events_status_check CHECK ((status = ANY (ARRAY['received'::text, 'processed'::text, 'failed'::text, 'duplicate'::text])))
);

ALTER TABLE ONLY public.webhook_events FORCE ROW LEVEL SECURITY;

-- TABLE: public.whatsapp_channel_preference_audit
CREATE TABLE public.whatsapp_channel_preference_audit (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    previous_provider text,
    selected_provider text NOT NULL,
    actor_id text NOT NULL,
    changed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT whatsapp_channel_preference_audit_selected_provider_check CHECK ((selected_provider = ANY (ARRAY['meta_whatsapp'::text, 'evolution'::text])))
);

-- TABLE: public.workspace_activity_events
CREATE TABLE public.workspace_activity_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    resource text NOT NULL,
    record_id uuid NOT NULL,
    action text NOT NULL,
    actor_id text,
    snapshot jsonb DEFAULT '{}'::jsonb NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspace_activity_events_action_check CHECK ((action = ANY (ARRAY['created'::text, 'updated'::text, 'deleted'::text])))
);

ALTER TABLE ONLY public.workspace_activity_events FORCE ROW LEVEL SECURITY;

-- TABLE: public.workspace_records
CREATE TABLE public.workspace_records (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    resource text NOT NULL,
    data jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_by text,
    updated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT chk_workspace_records_resource CHECK ((resource = ANY (ARRAY['contacts'::text, 'products'::text, 'tasks'::text, 'projects'::text, 'deals'::text, 'finance'::text, 'finance-categories'::text, 'finance-cost-centers'::text, 'inventory'::text, 'calendar'::text, 'whatsapp'::text, 'automations'::text, 'documents'::text, 'contracts'::text, 'agents'::text, 'knowledge'::text, 'purchases'::text, 'modules'::text, 'reports'::text, 'health-score-settings'::text, 'companies'::text, 'users'::text, 'financial-documents'::text, 'pos-suspended-sales'::text, 'pos-quotes'::text, 'pos-returns'::text, 'pos-commission-rules'::text, 'pos-commissions'::text, 'pos-operators'::text, 'pos-audit'::text])))
);

ALTER TABLE ONLY public.workspace_records FORCE ROW LEVEL SECURITY;

-- TABLE: public.workspaces
CREATE TABLE public.workspaces (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    status text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT workspaces_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'archived'::text])))
);

-- CONSTRAINT: dz23_api.auth_password_reset_request_outbox auth_password_reset_request_outbox_pkey
ALTER TABLE ONLY dz23_api.auth_password_reset_request_outbox
    ADD CONSTRAINT auth_password_reset_request_outbox_pkey PRIMARY KEY (id);

-- CONSTRAINT: dz23_api.users users_pkey
ALTER TABLE ONLY dz23_api.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

-- CONSTRAINT: dz23_private.scheduler_scope_registry scheduler_scope_registry_pkey
ALTER TABLE ONLY dz23_private.scheduler_scope_registry
    ADD CONSTRAINT scheduler_scope_registry_pkey PRIMARY KEY (record_id);

-- CONSTRAINT: public.agent_execution_audit agent_execution_audit_pkey
ALTER TABLE ONLY public.agent_execution_audit
    ADD CONSTRAINT agent_execution_audit_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.agent_tool_audit_events agent_tool_audit_events_pkey
ALTER TABLE ONLY public.agent_tool_audit_events
    ADD CONSTRAINT agent_tool_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.agent_tool_grants agent_tool_grants_pkey
ALTER TABLE ONLY public.agent_tool_grants
    ADD CONSTRAINT agent_tool_grants_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.agent_tool_grants agent_tool_grants_tenant_id_company_id_agent_id_tool_name_key
ALTER TABLE ONLY public.agent_tool_grants
    ADD CONSTRAINT agent_tool_grants_tenant_id_company_id_agent_id_tool_name_key UNIQUE (tenant_id, company_id, agent_id, tool_name);

-- CONSTRAINT: public.agent_tool_kill_switches agent_tool_kill_switches_pkey
ALTER TABLE ONLY public.agent_tool_kill_switches
    ADD CONSTRAINT agent_tool_kill_switches_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.agent_tool_kill_switches agent_tool_kill_switches_tenant_id_company_id_key
ALTER TABLE ONLY public.agent_tool_kill_switches
    ADD CONSTRAINT agent_tool_kill_switches_tenant_id_company_id_key UNIQUE (tenant_id, company_id);

-- CONSTRAINT: public.agent_tool_limits agent_tool_limits_pkey
ALTER TABLE ONLY public.agent_tool_limits
    ADD CONSTRAINT agent_tool_limits_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.agent_tool_operations agent_tool_operations_pkey
ALTER TABLE ONLY public.agent_tool_operations
    ADD CONSTRAINT agent_tool_operations_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.agent_tool_operations agent_tool_operations_tenant_id_company_id_idempotency_key_key
ALTER TABLE ONLY public.agent_tool_operations
    ADD CONSTRAINT agent_tool_operations_tenant_id_company_id_idempotency_key_key UNIQUE (tenant_id, company_id, idempotency_key);

-- CONSTRAINT: public.ai_memory_audit_events ai_memory_audit_events_pkey
ALTER TABLE ONLY public.ai_memory_audit_events
    ADD CONSTRAINT ai_memory_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.apple_auth_identities apple_auth_identities_pkey
ALTER TABLE ONLY public.apple_auth_identities
    ADD CONSTRAINT apple_auth_identities_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.auth_claim_tokens auth_claim_tokens_pkey
ALTER TABLE ONLY public.auth_claim_tokens
    ADD CONSTRAINT auth_claim_tokens_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.auth_login_attempts auth_login_attempts_pkey
ALTER TABLE ONLY public.auth_login_attempts
    ADD CONSTRAINT auth_login_attempts_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.auth_otp_challenges auth_otp_challenges_pkey
ALTER TABLE ONLY public.auth_otp_challenges
    ADD CONSTRAINT auth_otp_challenges_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.auth_password_reset_tokens auth_password_reset_tokens_pkey
ALTER TABLE ONLY public.auth_password_reset_tokens
    ADD CONSTRAINT auth_password_reset_tokens_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.auth_session_audit_events auth_session_audit_events_pkey
ALTER TABLE ONLY public.auth_session_audit_events
    ADD CONSTRAINT auth_session_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.auth_sessions auth_sessions_pkey
ALTER TABLE ONLY public.auth_sessions
    ADD CONSTRAINT auth_sessions_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.auth_team_invitations auth_team_invitations_pkey
ALTER TABLE ONLY public.auth_team_invitations
    ADD CONSTRAINT auth_team_invitations_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.billing_customers billing_customers_pkey
ALTER TABLE ONLY public.billing_customers
    ADD CONSTRAINT billing_customers_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.billing_events billing_events_pkey
ALTER TABLE ONLY public.billing_events
    ADD CONSTRAINT billing_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.billing_onboarding_requests billing_onboarding_requests_pkey
ALTER TABLE ONLY public.billing_onboarding_requests
    ADD CONSTRAINT billing_onboarding_requests_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.business_unit_memberships business_unit_memberships_pkey
ALTER TABLE ONLY public.business_unit_memberships
    ADD CONSTRAINT business_unit_memberships_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.business_units business_units_pkey
ALTER TABLE ONLY public.business_units
    ADD CONSTRAINT business_units_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.channel_routing channel_routing_pkey
ALTER TABLE ONLY public.channel_routing
    ADD CONSTRAINT channel_routing_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.companies companies_pkey
ALTER TABLE ONLY public.companies
    ADD CONSTRAINT companies_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.company_memberships company_memberships_pkey
ALTER TABLE ONLY public.company_memberships
    ADD CONSTRAINT company_memberships_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.company_settings company_settings_pkey
ALTER TABLE ONLY public.company_settings
    ADD CONSTRAINT company_settings_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.deployment_plans deployment_plans_pkey
ALTER TABLE ONLY public.deployment_plans
    ADD CONSTRAINT deployment_plans_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.deployment_plans deployment_plans_tenant_id_company_id_plan_id_key
ALTER TABLE ONLY public.deployment_plans
    ADD CONSTRAINT deployment_plans_tenant_id_company_id_plan_id_key UNIQUE (tenant_id, company_id, plan_id);

-- CONSTRAINT: public.developer_api_key_audit_events developer_api_key_audit_events_pkey
ALTER TABLE ONLY public.developer_api_key_audit_events
    ADD CONSTRAINT developer_api_key_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.developer_api_keys developer_api_keys_pkey
ALTER TABLE ONLY public.developer_api_keys
    ADD CONSTRAINT developer_api_keys_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.document_audit_events document_audit_events_pkey
ALTER TABLE ONLY public.document_audit_events
    ADD CONSTRAINT document_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.document_shares document_shares_pkey
ALTER TABLE ONLY public.document_shares
    ADD CONSTRAINT document_shares_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.document_shares document_shares_token_hash_key
ALTER TABLE ONLY public.document_shares
    ADD CONSTRAINT document_shares_token_hash_key UNIQUE (token_hash);

-- CONSTRAINT: public.document_upload_sessions document_upload_sessions_object_key_key
ALTER TABLE ONLY public.document_upload_sessions
    ADD CONSTRAINT document_upload_sessions_object_key_key UNIQUE (object_key);

-- CONSTRAINT: public.document_upload_sessions document_upload_sessions_pkey
ALTER TABLE ONLY public.document_upload_sessions
    ADD CONSTRAINT document_upload_sessions_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.document_upload_sessions document_upload_sessions_tenant_id_company_id_idempotency_k_key
ALTER TABLE ONLY public.document_upload_sessions
    ADD CONSTRAINT document_upload_sessions_tenant_id_company_id_idempotency_k_key UNIQUE (tenant_id, company_id, idempotency_key_hash);

-- CONSTRAINT: public.email_delivery_operations email_delivery_operations_pkey
ALTER TABLE ONLY public.email_delivery_operations
    ADD CONSTRAINT email_delivery_operations_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.evolution_tenant_instances evolution_tenant_instances_pkey
ALTER TABLE ONLY public.evolution_tenant_instances
    ADD CONSTRAINT evolution_tenant_instances_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.workspace_records ex_workspace_calendar_professional_time
ALTER TABLE ONLY public.workspace_records
    ADD CONSTRAINT ex_workspace_calendar_professional_time EXCLUDE USING gist (tenant_id WITH =, company_id WITH =, ((data ->> 'professionalId'::text)) WITH =, int8range(((data ->> 'startEpochMs'::text))::bigint, ((data ->> 'endEpochMs'::text))::bigint, '[)'::text) WITH &&) WHERE (((resource = 'calendar'::text) AND (deleted_at IS NULL) AND ((data ->> 'professionalId'::text) IS NOT NULL) AND ((data ->> 'startEpochMs'::text) IS NOT NULL) AND ((data ->> 'endEpochMs'::text) IS NOT NULL) AND ((data ->> 'status'::text) = ANY (ARRAY['agendado'::text, 'confirmado'::text]))));

-- CONSTRAINT: public.external_access_grants external_access_grants_pkey
ALTER TABLE ONLY public.external_access_grants
    ADD CONSTRAINT external_access_grants_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.external_access_grants external_access_grants_token_hash_key
ALTER TABLE ONLY public.external_access_grants
    ADD CONSTRAINT external_access_grants_token_hash_key UNIQUE (token_hash);

-- CONSTRAINT: public.external_identities external_identities_pkey
ALTER TABLE ONLY public.external_identities
    ADD CONSTRAINT external_identities_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.external_identities external_identities_tenant_id_company_id_kind_subject_ref_key
ALTER TABLE ONLY public.external_identities
    ADD CONSTRAINT external_identities_tenant_id_company_id_kind_subject_ref_key UNIQUE (tenant_id, company_id, kind, subject_ref);

-- CONSTRAINT: public.external_identity_audit_events external_identity_audit_events_pkey
ALTER TABLE ONLY public.external_identity_audit_events
    ADD CONSTRAINT external_identity_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.external_sessions external_sessions_pkey
ALTER TABLE ONLY public.external_sessions
    ADD CONSTRAINT external_sessions_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.external_sessions external_sessions_token_hash_key
ALTER TABLE ONLY public.external_sessions
    ADD CONSTRAINT external_sessions_token_hash_key UNIQUE (token_hash);

-- CONSTRAINT: public.feature_flags feature_flags_pkey
ALTER TABLE ONLY public.feature_flags
    ADD CONSTRAINT feature_flags_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.fiscal_audit_events fiscal_audit_events_pkey
ALTER TABLE ONLY public.fiscal_audit_events
    ADD CONSTRAINT fiscal_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.fiscal_documents fiscal_documents_pkey
ALTER TABLE ONLY public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.fiscal_provider_preference_audit fiscal_provider_preference_audit_pkey
ALTER TABLE ONLY public.fiscal_provider_preference_audit
    ADD CONSTRAINT fiscal_provider_preference_audit_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.fiscal_received_product_imports fiscal_received_product_imports_pkey
ALTER TABLE ONLY public.fiscal_received_product_imports
    ADD CONSTRAINT fiscal_received_product_imports_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.google_auth_identities google_auth_identities_pkey
ALTER TABLE ONLY public.google_auth_identities
    ADD CONSTRAINT google_auth_identities_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_audit_events inbox_audit_events_pkey
ALTER TABLE ONLY public.inbox_audit_events
    ADD CONSTRAINT inbox_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_audit_events inbox_audit_events_tenant_id_company_id_id_key
ALTER TABLE ONLY public.inbox_audit_events
    ADD CONSTRAINT inbox_audit_events_tenant_id_company_id_id_key UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.inbox_business_hours inbox_business_hours_pkey
ALTER TABLE ONLY public.inbox_business_hours
    ADD CONSTRAINT inbox_business_hours_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_business_hours inbox_business_hours_tenant_id_company_id_id_key
ALTER TABLE ONLY public.inbox_business_hours
    ADD CONSTRAINT inbox_business_hours_tenant_id_company_id_id_key UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.inbox_business_hours inbox_business_hours_tenant_id_company_id_queue_id_weekday__key
ALTER TABLE ONLY public.inbox_business_hours
    ADD CONSTRAINT inbox_business_hours_tenant_id_company_id_queue_id_weekday__key UNIQUE (tenant_id, company_id, queue_id, weekday, opens_at);

-- CONSTRAINT: public.inbox_channel_delivery_events inbox_channel_delivery_events_pkey
ALTER TABLE ONLY public.inbox_channel_delivery_events
    ADD CONSTRAINT inbox_channel_delivery_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_channel_delivery_events inbox_channel_delivery_events_tenant_id_company_id_channel__key
ALTER TABLE ONLY public.inbox_channel_delivery_events
    ADD CONSTRAINT inbox_channel_delivery_events_tenant_id_company_id_channel__key UNIQUE (tenant_id, company_id, channel, provider_message_id, status, occurred_at);

-- CONSTRAINT: public.inbox_channel_events inbox_channel_events_pkey
ALTER TABLE ONLY public.inbox_channel_events
    ADD CONSTRAINT inbox_channel_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_channel_events inbox_channel_events_tenant_id_company_id_channel_provider__key
ALTER TABLE ONLY public.inbox_channel_events
    ADD CONSTRAINT inbox_channel_events_tenant_id_company_id_channel_provider__key UNIQUE (tenant_id, company_id, channel, provider_event_id);

-- CONSTRAINT: public.inbox_channel_health inbox_channel_health_pkey
ALTER TABLE ONLY public.inbox_channel_health
    ADD CONSTRAINT inbox_channel_health_pkey PRIMARY KEY (tenant_id, company_id, channel);

-- CONSTRAINT: public.inbox_channel_outbox inbox_channel_outbox_pkey
ALTER TABLE ONLY public.inbox_channel_outbox
    ADD CONSTRAINT inbox_channel_outbox_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_channel_outbox inbox_channel_outbox_tenant_id_company_id_id_key
ALTER TABLE ONLY public.inbox_channel_outbox
    ADD CONSTRAINT inbox_channel_outbox_tenant_id_company_id_id_key UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.inbox_channel_outbox inbox_channel_outbox_tenant_id_company_id_message_id_effect_key
ALTER TABLE ONLY public.inbox_channel_outbox
    ADD CONSTRAINT inbox_channel_outbox_tenant_id_company_id_message_id_effect_key UNIQUE (tenant_id, company_id, message_id, effect);

-- CONSTRAINT: public.inbox_contacts inbox_contacts_pkey
ALTER TABLE ONLY public.inbox_contacts
    ADD CONSTRAINT inbox_contacts_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_contacts inbox_contacts_tenant_id_company_id_channel_external_id_key
ALTER TABLE ONLY public.inbox_contacts
    ADD CONSTRAINT inbox_contacts_tenant_id_company_id_channel_external_id_key UNIQUE (tenant_id, company_id, channel, external_id);

-- CONSTRAINT: public.inbox_contacts inbox_contacts_tenant_id_company_id_id_key
ALTER TABLE ONLY public.inbox_contacts
    ADD CONSTRAINT inbox_contacts_tenant_id_company_id_id_key UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.inbox_conversation_labels inbox_conversation_labels_pkey
ALTER TABLE ONLY public.inbox_conversation_labels
    ADD CONSTRAINT inbox_conversation_labels_pkey PRIMARY KEY (tenant_id, company_id, conversation_id, label_id);

-- CONSTRAINT: public.inbox_conversations inbox_conversations_pkey
ALTER TABLE ONLY public.inbox_conversations
    ADD CONSTRAINT inbox_conversations_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_conversations inbox_conversations_tenant_id_company_id_channel_provider_c_key
ALTER TABLE ONLY public.inbox_conversations
    ADD CONSTRAINT inbox_conversations_tenant_id_company_id_channel_provider_c_key UNIQUE (tenant_id, company_id, channel, provider_conversation_id);

-- CONSTRAINT: public.inbox_conversations inbox_conversations_tenant_id_company_id_id_key
ALTER TABLE ONLY public.inbox_conversations
    ADD CONSTRAINT inbox_conversations_tenant_id_company_id_id_key UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.inbox_holidays inbox_holidays_pkey
ALTER TABLE ONLY public.inbox_holidays
    ADD CONSTRAINT inbox_holidays_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_holidays inbox_holidays_tenant_id_company_id_id_key
ALTER TABLE ONLY public.inbox_holidays
    ADD CONSTRAINT inbox_holidays_tenant_id_company_id_id_key UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.inbox_holidays inbox_holidays_tenant_id_company_id_queue_id_holiday_date_key
ALTER TABLE ONLY public.inbox_holidays
    ADD CONSTRAINT inbox_holidays_tenant_id_company_id_queue_id_holiday_date_key UNIQUE (tenant_id, company_id, queue_id, holiday_date);

-- CONSTRAINT: public.inbox_labels inbox_labels_pkey
ALTER TABLE ONLY public.inbox_labels
    ADD CONSTRAINT inbox_labels_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_labels inbox_labels_tenant_id_company_id_id_key
ALTER TABLE ONLY public.inbox_labels
    ADD CONSTRAINT inbox_labels_tenant_id_company_id_id_key UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.inbox_labels inbox_labels_tenant_id_company_id_name_key
ALTER TABLE ONLY public.inbox_labels
    ADD CONSTRAINT inbox_labels_tenant_id_company_id_name_key UNIQUE (tenant_id, company_id, name);

-- CONSTRAINT: public.inbox_macros inbox_macros_pkey
ALTER TABLE ONLY public.inbox_macros
    ADD CONSTRAINT inbox_macros_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_macros inbox_macros_tenant_id_company_id_id_key
ALTER TABLE ONLY public.inbox_macros
    ADD CONSTRAINT inbox_macros_tenant_id_company_id_id_key UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.inbox_macros inbox_macros_tenant_id_company_id_title_key
ALTER TABLE ONLY public.inbox_macros
    ADD CONSTRAINT inbox_macros_tenant_id_company_id_title_key UNIQUE (tenant_id, company_id, title);

-- CONSTRAINT: public.inbox_messages inbox_messages_pkey
ALTER TABLE ONLY public.inbox_messages
    ADD CONSTRAINT inbox_messages_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_messages inbox_messages_tenant_id_company_id_conversation_id_idempot_key
ALTER TABLE ONLY public.inbox_messages
    ADD CONSTRAINT inbox_messages_tenant_id_company_id_conversation_id_idempot_key UNIQUE (tenant_id, company_id, conversation_id, idempotency_key);

-- CONSTRAINT: public.inbox_messages inbox_messages_tenant_id_company_id_conversation_id_provide_key
ALTER TABLE ONLY public.inbox_messages
    ADD CONSTRAINT inbox_messages_tenant_id_company_id_conversation_id_provide_key UNIQUE (tenant_id, company_id, conversation_id, provider_message_id);

-- CONSTRAINT: public.inbox_messages inbox_messages_tenant_id_company_id_id_key
ALTER TABLE ONLY public.inbox_messages
    ADD CONSTRAINT inbox_messages_tenant_id_company_id_id_key UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.inbox_queues inbox_queues_pkey
ALTER TABLE ONLY public.inbox_queues
    ADD CONSTRAINT inbox_queues_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_queues inbox_queues_tenant_id_company_id_id_key
ALTER TABLE ONLY public.inbox_queues
    ADD CONSTRAINT inbox_queues_tenant_id_company_id_id_key UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.inbox_queues inbox_queues_tenant_id_company_id_name_key
ALTER TABLE ONLY public.inbox_queues
    ADD CONSTRAINT inbox_queues_tenant_id_company_id_name_key UNIQUE (tenant_id, company_id, name);

-- CONSTRAINT: public.inbox_team_members inbox_team_members_pkey
ALTER TABLE ONLY public.inbox_team_members
    ADD CONSTRAINT inbox_team_members_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_team_members inbox_team_members_tenant_id_company_id_id_key
ALTER TABLE ONLY public.inbox_team_members
    ADD CONSTRAINT inbox_team_members_tenant_id_company_id_id_key UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.inbox_team_members inbox_team_members_tenant_id_company_id_team_id_actor_id_key
ALTER TABLE ONLY public.inbox_team_members
    ADD CONSTRAINT inbox_team_members_tenant_id_company_id_team_id_actor_id_key UNIQUE (tenant_id, company_id, team_id, actor_id);

-- CONSTRAINT: public.inbox_teams inbox_teams_pkey
ALTER TABLE ONLY public.inbox_teams
    ADD CONSTRAINT inbox_teams_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.inbox_teams inbox_teams_tenant_id_company_id_id_key
ALTER TABLE ONLY public.inbox_teams
    ADD CONSTRAINT inbox_teams_tenant_id_company_id_id_key UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.inbox_teams inbox_teams_tenant_id_company_id_name_key
ALTER TABLE ONLY public.inbox_teams
    ADD CONSTRAINT inbox_teams_tenant_id_company_id_name_key UNIQUE (tenant_id, company_id, name);

-- CONSTRAINT: public.integration_connection_audit_events integration_connection_audit_events_pkey
ALTER TABLE ONLY public.integration_connection_audit_events
    ADD CONSTRAINT integration_connection_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.integration_connections integration_connections_pkey
ALTER TABLE ONLY public.integration_connections
    ADD CONSTRAINT integration_connections_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.integration_connections integration_connections_tenant_id_company_id_provider_id_key
ALTER TABLE ONLY public.integration_connections
    ADD CONSTRAINT integration_connections_tenant_id_company_id_provider_id_key UNIQUE (tenant_id, company_id, provider_id);

-- CONSTRAINT: public.integration_oauth_audit_events integration_oauth_audit_events_pkey
ALTER TABLE ONLY public.integration_oauth_audit_events
    ADD CONSTRAINT integration_oauth_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.integration_oauth_grants integration_oauth_grants_pkey
ALTER TABLE ONLY public.integration_oauth_grants
    ADD CONSTRAINT integration_oauth_grants_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.integration_oauth_grants integration_oauth_grants_tenant_id_company_id_provider_id_key
ALTER TABLE ONLY public.integration_oauth_grants
    ADD CONSTRAINT integration_oauth_grants_tenant_id_company_id_provider_id_key UNIQUE (tenant_id, company_id, provider_id);

-- CONSTRAINT: public.integration_oauth_states integration_oauth_states_pkey
ALTER TABLE ONLY public.integration_oauth_states
    ADD CONSTRAINT integration_oauth_states_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.integration_oauth_states integration_oauth_states_state_hash_key
ALTER TABLE ONLY public.integration_oauth_states
    ADD CONSTRAINT integration_oauth_states_state_hash_key UNIQUE (state_hash);

-- CONSTRAINT: public.inventory_stock_balances inventory_stock_balances_pkey
ALTER TABLE ONLY public.inventory_stock_balances
    ADD CONSTRAINT inventory_stock_balances_pkey PRIMARY KEY (tenant_id, company_id, business_unit_id, product_id);

-- CONSTRAINT: public.inventory_stock_movements inventory_stock_movements_pkey
ALTER TABLE ONLY public.inventory_stock_movements
    ADD CONSTRAINT inventory_stock_movements_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.invoice_history invoice_history_pkey
ALTER TABLE ONLY public.invoice_history
    ADD CONSTRAINT invoice_history_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.licenses licenses_pkey
ALTER TABLE ONLY public.licenses
    ADD CONSTRAINT licenses_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.mobile_push_tokens mobile_push_tokens_pkey
ALTER TABLE ONLY public.mobile_push_tokens
    ADD CONSTRAINT mobile_push_tokens_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.observability_audit_events observability_audit_events_pkey
ALTER TABLE ONLY public.observability_audit_events
    ADD CONSTRAINT observability_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.observability_incidents observability_incidents_pkey
ALTER TABLE ONLY public.observability_incidents
    ADD CONSTRAINT observability_incidents_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.observability_integration_audit_events observability_integration_audit_events_pkey
ALTER TABLE ONLY public.observability_integration_audit_events
    ADD CONSTRAINT observability_integration_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.observability_integrations observability_integrations_id_tenant_id_company_id_key
ALTER TABLE ONLY public.observability_integrations
    ADD CONSTRAINT observability_integrations_id_tenant_id_company_id_key UNIQUE (id, tenant_id, company_id);

-- CONSTRAINT: public.observability_integrations observability_integrations_pkey
ALTER TABLE ONLY public.observability_integrations
    ADD CONSTRAINT observability_integrations_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.observability_metric_snapshots observability_metric_snapshots_pkey
ALTER TABLE ONLY public.observability_metric_snapshots
    ADD CONSTRAINT observability_metric_snapshots_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.operational_onboarding_audit_events operational_onboarding_audit_e_onboarding_request_id_action_key
ALTER TABLE ONLY public.operational_onboarding_audit_events
    ADD CONSTRAINT operational_onboarding_audit_e_onboarding_request_id_action_key UNIQUE (onboarding_request_id, action);

-- CONSTRAINT: public.operational_onboarding_audit_events operational_onboarding_audit_events_pkey
ALTER TABLE ONLY public.operational_onboarding_audit_events
    ADD CONSTRAINT operational_onboarding_audit_events_pkey PRIMARY KEY (id);

-- CHECK CONSTRAINT: public.operational_onboarding_audit_events operational_onboarding_business_type_check
ALTER TABLE public.operational_onboarding_audit_events
    ADD CONSTRAINT operational_onboarding_business_type_check CHECK (((business_type IS NULL) OR (business_type = ANY (ARRAY['servicos'::text, 'comercio'::text, 'servicos_e_comercio'::text])))) NOT VALID;

-- CONSTRAINT: public.passkey_challenges passkey_challenges_challenge_key
ALTER TABLE ONLY public.passkey_challenges
    ADD CONSTRAINT passkey_challenges_challenge_key UNIQUE (challenge);

-- CONSTRAINT: public.passkey_challenges passkey_challenges_pkey
ALTER TABLE ONLY public.passkey_challenges
    ADD CONSTRAINT passkey_challenges_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.payment_attempts payment_attempts_pkey
ALTER TABLE ONLY public.payment_attempts
    ADD CONSTRAINT payment_attempts_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.plan_features plan_features_pkey
ALTER TABLE ONLY public.plan_features
    ADD CONSTRAINT plan_features_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.plans plans_pkey
ALTER TABLE ONLY public.plans
    ADD CONSTRAINT plans_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.pos_cash_movements pos_cash_movements_pkey
ALTER TABLE ONLY public.pos_cash_movements
    ADD CONSTRAINT pos_cash_movements_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.pos_cash_registers pos_cash_registers_pkey
ALTER TABLE ONLY public.pos_cash_registers
    ADD CONSTRAINT pos_cash_registers_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.pos_finalize_idempotency pos_finalize_idempotency_pkey
ALTER TABLE ONLY public.pos_finalize_idempotency
    ADD CONSTRAINT pos_finalize_idempotency_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.pos_finance_ledger_entries pos_finance_ledger_entries_pkey
ALTER TABLE ONLY public.pos_finance_ledger_entries
    ADD CONSTRAINT pos_finance_ledger_entries_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.pos_sale_integration_outbox pos_sale_integration_outbox_pkey
ALTER TABLE ONLY public.pos_sale_integration_outbox
    ADD CONSTRAINT pos_sale_integration_outbox_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.pos_sale_items pos_sale_items_pkey
ALTER TABLE ONLY public.pos_sale_items
    ADD CONSTRAINT pos_sale_items_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.pos_sale_payments pos_sale_payments_pkey
ALTER TABLE ONLY public.pos_sale_payments
    ADD CONSTRAINT pos_sale_payments_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.pos_sales pos_sales_pkey
ALTER TABLE ONLY public.pos_sales
    ADD CONSTRAINT pos_sales_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.privacy_audit_events privacy_audit_events_pkey
ALTER TABLE ONLY public.privacy_audit_events
    ADD CONSTRAINT privacy_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.privacy_erasure_requests privacy_erasure_requests_pkey
ALTER TABLE ONLY public.privacy_erasure_requests
    ADD CONSTRAINT privacy_erasure_requests_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.provider_webhook_evidence provider_webhook_evidence_pkey
ALTER TABLE ONLY public.provider_webhook_evidence
    ADD CONSTRAINT provider_webhook_evidence_pkey PRIMARY KEY (id);

-- CHECK CONSTRAINT: public.provider_webhook_evidence provider_webhook_evidence_scope_check
ALTER TABLE public.provider_webhook_evidence
    ADD CONSTRAINT provider_webhook_evidence_scope_check CHECK ((scope = ANY (ARRAY['meta-whatsapp'::text, 'evolution'::text]))) NOT VALID;

-- CONSTRAINT: public.provider_webhook_evidence provider_webhook_evidence_scope_credential_key_payload_hash_key
ALTER TABLE ONLY public.provider_webhook_evidence
    ADD CONSTRAINT provider_webhook_evidence_scope_credential_key_payload_hash_key UNIQUE (scope, credential_key, payload_hash);

-- CONSTRAINT: public.push_subscriptions push_subscriptions_pkey
ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.push_subscriptions push_subscriptions_tenant_id_company_id_user_id_endpoint_key
ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_tenant_id_company_id_user_id_endpoint_key UNIQUE (tenant_id, company_id, user_id, endpoint);

-- CONSTRAINT: public.scheduler_leases scheduler_leases_pkey
ALTER TABLE ONLY public.scheduler_leases
    ADD CONSTRAINT scheduler_leases_pkey PRIMARY KEY (lease_key);

-- CONSTRAINT: public.secret_rotation_attestations secret_rotation_attestations_pkey
ALTER TABLE ONLY public.secret_rotation_attestations
    ADD CONSTRAINT secret_rotation_attestations_pkey PRIMARY KEY (id);

-- CHECK CONSTRAINT: public.secret_rotation_attestations secret_rotation_attestations_scope_check
ALTER TABLE public.secret_rotation_attestations
    ADD CONSTRAINT secret_rotation_attestations_scope_check CHECK ((scope = ANY (ARRAY['core'::text, 'stripe'::text, 'meta-whatsapp'::text, 'evolution'::text, 'ai-providers'::text, 'oauth'::text, 'email'::text, 'qdrant'::text, 'observability'::text, 'web-push'::text]))) NOT VALID;

-- CONSTRAINT: public.secret_rotation_attestations secret_rotation_attestations_scope_secret_fingerprint_hmac__key
ALTER TABLE ONLY public.secret_rotation_attestations
    ADD CONSTRAINT secret_rotation_attestations_scope_secret_fingerprint_hmac__key UNIQUE (scope, secret_fingerprint_hmac, attested_at);

-- CONSTRAINT: public.secret_rotation_provider_verification_components secret_rotation_provider_veri_verification_id_component_key_key
ALTER TABLE ONLY public.secret_rotation_provider_verification_components
    ADD CONSTRAINT secret_rotation_provider_veri_verification_id_component_key_key UNIQUE (verification_id, component_key);

-- CONSTRAINT: public.secret_rotation_provider_verification_components secret_rotation_provider_verification_components_pkey
ALTER TABLE ONLY public.secret_rotation_provider_verification_components
    ADD CONSTRAINT secret_rotation_provider_verification_components_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.secret_rotation_provider_verifications secret_rotation_provider_verification_provider_event_sha256_key
ALTER TABLE ONLY public.secret_rotation_provider_verifications
    ADD CONSTRAINT secret_rotation_provider_verification_provider_event_sha256_key UNIQUE (provider_event_sha256);

-- CONSTRAINT: public.secret_rotation_provider_verifications secret_rotation_provider_verifications_attestation_id_key
ALTER TABLE ONLY public.secret_rotation_provider_verifications
    ADD CONSTRAINT secret_rotation_provider_verifications_attestation_id_key UNIQUE (attestation_id);

-- CONSTRAINT: public.secret_rotation_provider_verifications secret_rotation_provider_verifications_pkey
ALTER TABLE ONLY public.secret_rotation_provider_verifications
    ADD CONSTRAINT secret_rotation_provider_verifications_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.secret_rotation_provider_verifications secret_rotation_provider_verifications_receipt_sha256_key
ALTER TABLE ONLY public.secret_rotation_provider_verifications
    ADD CONSTRAINT secret_rotation_provider_verifications_receipt_sha256_key UNIQUE (receipt_sha256);

-- CONSTRAINT: public.secret_rotation_provider_verifications secret_rotation_provider_verifications_run_id_key
ALTER TABLE ONLY public.secret_rotation_provider_verifications
    ADD CONSTRAINT secret_rotation_provider_verifications_run_id_key UNIQUE (run_id);

-- CONSTRAINT: public.sofia_conversation_log sofia_conversation_log_pkey
ALTER TABLE ONLY public.sofia_conversation_log
    ADD CONSTRAINT sofia_conversation_log_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.sofia_forget_audit_events sofia_forget_audit_events_pkey
ALTER TABLE ONLY public.sofia_forget_audit_events
    ADD CONSTRAINT sofia_forget_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.sofia_forget_idempotency_records sofia_forget_idempotency_records_pkey
ALTER TABLE ONLY public.sofia_forget_idempotency_records
    ADD CONSTRAINT sofia_forget_idempotency_records_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.sofia_human_queue sofia_human_queue_pkey
ALTER TABLE ONLY public.sofia_human_queue
    ADD CONSTRAINT sofia_human_queue_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.sofia_response_evaluations sofia_response_evaluations_pkey
ALTER TABLE ONLY public.sofia_response_evaluations
    ADD CONSTRAINT sofia_response_evaluations_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.storage_audit_events storage_audit_events_pkey
ALTER TABLE ONLY public.storage_audit_events
    ADD CONSTRAINT storage_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.subscription_audit subscription_audit_pkey
ALTER TABLE ONLY public.subscription_audit
    ADD CONSTRAINT subscription_audit_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.subscription_items subscription_items_pkey
ALTER TABLE ONLY public.subscription_items
    ADD CONSTRAINT subscription_items_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.subscriptions subscriptions_pkey
ALTER TABLE ONLY public.subscriptions
    ADD CONSTRAINT subscriptions_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.tenant_asset_audit_events tenant_asset_audit_events_pkey
ALTER TABLE ONLY public.tenant_asset_audit_events
    ADD CONSTRAINT tenant_asset_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.tenant_assets tenant_assets_object_key_key
ALTER TABLE ONLY public.tenant_assets
    ADD CONSTRAINT tenant_assets_object_key_key UNIQUE (object_key);

-- CONSTRAINT: public.tenant_assets tenant_assets_pkey
ALTER TABLE ONLY public.tenant_assets
    ADD CONSTRAINT tenant_assets_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.tenant_assets tenant_assets_scope_id_uq
ALTER TABLE ONLY public.tenant_assets
    ADD CONSTRAINT tenant_assets_scope_id_uq UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.tenant_branding_audit_events tenant_branding_audit_events_pkey
ALTER TABLE ONLY public.tenant_branding_audit_events
    ADD CONSTRAINT tenant_branding_audit_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.tenant_branding tenant_branding_pkey
ALTER TABLE ONLY public.tenant_branding
    ADD CONSTRAINT tenant_branding_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.tenant_branding tenant_branding_tenant_id_company_id_key
ALTER TABLE ONLY public.tenant_branding
    ADD CONSTRAINT tenant_branding_tenant_id_company_id_key UNIQUE (tenant_id, company_id);

-- CONSTRAINT: public.tenant_documents tenant_documents_object_key_key
ALTER TABLE ONLY public.tenant_documents
    ADD CONSTRAINT tenant_documents_object_key_key UNIQUE (object_key);

-- CONSTRAINT: public.tenant_documents tenant_documents_pkey
ALTER TABLE ONLY public.tenant_documents
    ADD CONSTRAINT tenant_documents_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.tenant_documents tenant_documents_upload_session_id_key
ALTER TABLE ONLY public.tenant_documents
    ADD CONSTRAINT tenant_documents_upload_session_id_key UNIQUE (upload_session_id);

-- CONSTRAINT: public.tenant_memberships tenant_memberships_pkey
ALTER TABLE ONLY public.tenant_memberships
    ADD CONSTRAINT tenant_memberships_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.tenants tenants_pkey
ALTER TABLE ONLY public.tenants
    ADD CONSTRAINT tenants_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.business_unit_memberships uq_business_unit_memberships_unit_user
ALTER TABLE ONLY public.business_unit_memberships
    ADD CONSTRAINT uq_business_unit_memberships_unit_user UNIQUE (tenant_id, company_id, business_unit_id, user_id);

-- CONSTRAINT: public.business_units uq_business_units_scope_code
ALTER TABLE ONLY public.business_units
    ADD CONSTRAINT uq_business_units_scope_code UNIQUE (tenant_id, company_id, code);

-- CONSTRAINT: public.business_units uq_business_units_scope_id
ALTER TABLE ONLY public.business_units
    ADD CONSTRAINT uq_business_units_scope_id UNIQUE (tenant_id, company_id, id);

-- CONSTRAINT: public.email_delivery_operations uq_email_delivery_operations_scope_key
ALTER TABLE ONLY public.email_delivery_operations
    ADD CONSTRAINT uq_email_delivery_operations_scope_key UNIQUE (tenant_id, company_id, idempotency_key_hash);

-- CONSTRAINT: public.fiscal_documents uq_fiscal_documents_scope_issue_key
ALTER TABLE ONLY public.fiscal_documents
    ADD CONSTRAINT uq_fiscal_documents_scope_issue_key UNIQUE (tenant_id, company_id, issue_idempotency_key_hash);

-- CONSTRAINT: public.fiscal_documents uq_fiscal_documents_scope_reference
ALTER TABLE ONLY public.fiscal_documents
    ADD CONSTRAINT uq_fiscal_documents_scope_reference UNIQUE (tenant_id, company_id, type, reference);

-- CONSTRAINT: public.fiscal_received_product_imports uq_fiscal_received_import_scope_key
ALTER TABLE ONLY public.fiscal_received_product_imports
    ADD CONSTRAINT uq_fiscal_received_import_scope_key UNIQUE (tenant_id, company_id, access_key);

-- CONSTRAINT: public.mobile_push_tokens uq_mobile_push_tokens_scope_user_token
ALTER TABLE ONLY public.mobile_push_tokens
    ADD CONSTRAINT uq_mobile_push_tokens_scope_user_token UNIQUE (tenant_id, company_id, user_id, token);

-- CONSTRAINT: public.observability_metric_snapshots uq_observability_metrics_scope_request
ALTER TABLE ONLY public.observability_metric_snapshots
    ADD CONSTRAINT uq_observability_metrics_scope_request UNIQUE (tenant_id, company_id, request_id);

-- CONSTRAINT: public.sofia_response_evaluations uq_sofia_response_evaluation_actor
ALTER TABLE ONLY public.sofia_response_evaluations
    ADD CONSTRAINT uq_sofia_response_evaluation_actor UNIQUE (tenant_id, company_id, message_id, evaluator_id);

-- CONSTRAINT: public.usage_counters usage_counters_pkey
ALTER TABLE ONLY public.usage_counters
    ADD CONSTRAINT usage_counters_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.user_credentials user_credentials_pkey
ALTER TABLE ONLY public.user_credentials
    ADD CONSTRAINT user_credentials_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.user_passkeys user_passkeys_credential_id_key
ALTER TABLE ONLY public.user_passkeys
    ADD CONSTRAINT user_passkeys_credential_id_key UNIQUE (credential_id);

-- CONSTRAINT: public.user_passkeys user_passkeys_pkey
ALTER TABLE ONLY public.user_passkeys
    ADD CONSTRAINT user_passkeys_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.webhook_events webhook_events_pkey
ALTER TABLE ONLY public.webhook_events
    ADD CONSTRAINT webhook_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.whatsapp_channel_preference_audit whatsapp_channel_preference_audit_pkey
ALTER TABLE ONLY public.whatsapp_channel_preference_audit
    ADD CONSTRAINT whatsapp_channel_preference_audit_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.workspace_activity_events workspace_activity_events_pkey
ALTER TABLE ONLY public.workspace_activity_events
    ADD CONSTRAINT workspace_activity_events_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.workspace_records workspace_records_pkey
ALTER TABLE ONLY public.workspace_records
    ADD CONSTRAINT workspace_records_pkey PRIMARY KEY (id);

-- CONSTRAINT: public.workspaces workspaces_pkey
ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_pkey PRIMARY KEY (id);

-- INDEX: dz23_api.idx_users_created_at
CREATE INDEX idx_users_created_at ON dz23_api.users USING btree (created_at);

-- INDEX: dz23_api.idx_users_email
CREATE INDEX idx_users_email ON dz23_api.users USING btree (email);

-- INDEX: dz23_api.idx_users_status
CREATE INDEX idx_users_status ON dz23_api.users USING btree (status);

-- INDEX: dz23_api.uq_users_email
CREATE UNIQUE INDEX uq_users_email ON dz23_api.users USING btree (email);

-- INDEX: public.idx_agent_execution_audit_agent_time
CREATE INDEX idx_agent_execution_audit_agent_time ON public.agent_execution_audit USING btree (agent_id, occurred_at DESC) WHERE (agent_id IS NOT NULL);

-- INDEX: public.idx_agent_execution_audit_scope_time
CREATE INDEX idx_agent_execution_audit_scope_time ON public.agent_execution_audit USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_agent_tool_audit_scope_time
CREATE INDEX idx_agent_tool_audit_scope_time ON public.agent_tool_audit_events USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_agent_tool_operations_agent_time
CREATE INDEX idx_agent_tool_operations_agent_time ON public.agent_tool_operations USING btree (agent_id, created_at DESC);

-- INDEX: public.idx_agent_tool_operations_queue
CREATE INDEX idx_agent_tool_operations_queue ON public.agent_tool_operations USING btree (tenant_id, company_id, status, created_at DESC);

-- INDEX: public.idx_agent_tool_operations_scope_time
CREATE INDEX idx_agent_tool_operations_scope_time ON public.agent_tool_operations USING btree (tenant_id, company_id, created_at DESC);

-- INDEX: public.idx_ai_memory_audit_events_action
CREATE INDEX idx_ai_memory_audit_events_action ON public.ai_memory_audit_events USING btree (action);

-- INDEX: public.idx_ai_memory_audit_events_created_at
CREATE INDEX idx_ai_memory_audit_events_created_at ON public.ai_memory_audit_events USING btree (created_at);

-- INDEX: public.idx_ai_memory_audit_events_memory_document_id
CREATE INDEX idx_ai_memory_audit_events_memory_document_id ON public.ai_memory_audit_events USING btree (memory_document_id);

-- INDEX: public.idx_ai_memory_audit_events_module
CREATE INDEX idx_ai_memory_audit_events_module ON public.ai_memory_audit_events USING btree (module);

-- INDEX: public.idx_ai_memory_audit_events_source_object_key
CREATE INDEX idx_ai_memory_audit_events_source_object_key ON public.ai_memory_audit_events USING btree (source_object_key);

-- INDEX: public.idx_ai_memory_audit_events_status
CREATE INDEX idx_ai_memory_audit_events_status ON public.ai_memory_audit_events USING btree (status);

-- INDEX: public.idx_ai_memory_audit_events_tenant_id
CREATE INDEX idx_ai_memory_audit_events_tenant_id ON public.ai_memory_audit_events USING btree (tenant_id);

-- INDEX: public.idx_apple_auth_identities_email
CREATE INDEX idx_apple_auth_identities_email ON public.apple_auth_identities USING btree (email);

-- INDEX: public.idx_auth_claim_tokens_company_id
CREATE INDEX idx_auth_claim_tokens_company_id ON public.auth_claim_tokens USING btree (company_id);

-- INDEX: public.idx_auth_claim_tokens_created_at
CREATE INDEX idx_auth_claim_tokens_created_at ON public.auth_claim_tokens USING btree (created_at);

-- INDEX: public.idx_auth_claim_tokens_expires_at
CREATE INDEX idx_auth_claim_tokens_expires_at ON public.auth_claim_tokens USING btree (expires_at);

-- INDEX: public.idx_auth_claim_tokens_status
CREATE INDEX idx_auth_claim_tokens_status ON public.auth_claim_tokens USING btree (status);

-- INDEX: public.idx_auth_claim_tokens_tenant_id
CREATE INDEX idx_auth_claim_tokens_tenant_id ON public.auth_claim_tokens USING btree (tenant_id);

-- INDEX: public.idx_auth_login_attempts_created_at
CREATE INDEX idx_auth_login_attempts_created_at ON public.auth_login_attempts USING btree (created_at);

-- INDEX: public.idx_auth_login_attempts_email_hash
CREATE INDEX idx_auth_login_attempts_email_hash ON public.auth_login_attempts USING btree (email_hash);

-- INDEX: public.idx_auth_login_attempts_status
CREATE INDEX idx_auth_login_attempts_status ON public.auth_login_attempts USING btree (status);

-- INDEX: public.idx_auth_login_attempts_tenant_id
CREATE INDEX idx_auth_login_attempts_tenant_id ON public.auth_login_attempts USING btree (tenant_id);

-- INDEX: public.idx_auth_login_attempts_user_id
CREATE INDEX idx_auth_login_attempts_user_id ON public.auth_login_attempts USING btree (user_id);

-- INDEX: public.idx_auth_otp_challenges_created_at
CREATE INDEX idx_auth_otp_challenges_created_at ON public.auth_otp_challenges USING btree (created_at);

-- INDEX: public.idx_auth_otp_challenges_email_hash
CREATE INDEX idx_auth_otp_challenges_email_hash ON public.auth_otp_challenges USING btree (email_hash);

-- INDEX: public.idx_auth_otp_challenges_expires_at
CREATE INDEX idx_auth_otp_challenges_expires_at ON public.auth_otp_challenges USING btree (expires_at);

-- INDEX: public.idx_auth_otp_challenges_purpose
CREATE INDEX idx_auth_otp_challenges_purpose ON public.auth_otp_challenges USING btree (purpose);

-- INDEX: public.idx_auth_otp_challenges_status
CREATE INDEX idx_auth_otp_challenges_status ON public.auth_otp_challenges USING btree (status);

-- INDEX: public.idx_auth_password_reset_tokens_created_at
CREATE INDEX idx_auth_password_reset_tokens_created_at ON public.auth_password_reset_tokens USING btree (created_at);

-- INDEX: public.idx_auth_password_reset_tokens_expires_at
CREATE INDEX idx_auth_password_reset_tokens_expires_at ON public.auth_password_reset_tokens USING btree (expires_at);

-- INDEX: public.idx_auth_password_reset_tokens_status
CREATE INDEX idx_auth_password_reset_tokens_status ON public.auth_password_reset_tokens USING btree (status);

-- INDEX: public.idx_auth_password_reset_tokens_user_id
CREATE INDEX idx_auth_password_reset_tokens_user_id ON public.auth_password_reset_tokens USING btree (user_id);

-- INDEX: public.idx_auth_session_audit_action
CREATE INDEX idx_auth_session_audit_action ON public.auth_session_audit_events USING btree (action);

-- INDEX: public.idx_auth_session_audit_created_at
CREATE INDEX idx_auth_session_audit_created_at ON public.auth_session_audit_events USING btree (created_at);

-- INDEX: public.idx_auth_session_audit_session_id
CREATE INDEX idx_auth_session_audit_session_id ON public.auth_session_audit_events USING btree (session_id);

-- INDEX: public.idx_auth_session_audit_status
CREATE INDEX idx_auth_session_audit_status ON public.auth_session_audit_events USING btree (status);

-- INDEX: public.idx_auth_session_audit_tenant_id
CREATE INDEX idx_auth_session_audit_tenant_id ON public.auth_session_audit_events USING btree (tenant_id);

-- INDEX: public.idx_auth_session_audit_user_id
CREATE INDEX idx_auth_session_audit_user_id ON public.auth_session_audit_events USING btree (user_id);

-- INDEX: public.idx_auth_sessions_company_id
CREATE INDEX idx_auth_sessions_company_id ON public.auth_sessions USING btree (company_id);

-- INDEX: public.idx_auth_sessions_created_at
CREATE INDEX idx_auth_sessions_created_at ON public.auth_sessions USING btree (created_at);

-- INDEX: public.idx_auth_sessions_expires_at
CREATE INDEX idx_auth_sessions_expires_at ON public.auth_sessions USING btree (expires_at);

-- INDEX: public.idx_auth_sessions_previous_refresh_token_hash
CREATE INDEX idx_auth_sessions_previous_refresh_token_hash ON public.auth_sessions USING btree (previous_refresh_token_hash) WHERE (previous_refresh_token_hash IS NOT NULL);

-- INDEX: public.idx_auth_sessions_status
CREATE INDEX idx_auth_sessions_status ON public.auth_sessions USING btree (status);

-- INDEX: public.idx_auth_sessions_tenant_id
CREATE INDEX idx_auth_sessions_tenant_id ON public.auth_sessions USING btree (tenant_id);

-- INDEX: public.idx_auth_sessions_user_id
CREATE INDEX idx_auth_sessions_user_id ON public.auth_sessions USING btree (user_id);

-- INDEX: public.idx_auth_team_invitations_created_at
CREATE INDEX idx_auth_team_invitations_created_at ON public.auth_team_invitations USING btree (created_at);

-- INDEX: public.idx_auth_team_invitations_expires_at
CREATE INDEX idx_auth_team_invitations_expires_at ON public.auth_team_invitations USING btree (expires_at);

-- INDEX: public.idx_auth_team_invitations_status
CREATE INDEX idx_auth_team_invitations_status ON public.auth_team_invitations USING btree (status);

-- INDEX: public.idx_auth_team_invitations_tenant_company
CREATE INDEX idx_auth_team_invitations_tenant_company ON public.auth_team_invitations USING btree (tenant_id, company_id);

-- INDEX: public.idx_auth_team_invitations_user_id
CREATE INDEX idx_auth_team_invitations_user_id ON public.auth_team_invitations USING btree (user_id);

-- INDEX: public.idx_billing_customers_company_id
CREATE INDEX idx_billing_customers_company_id ON public.billing_customers USING btree (company_id);

-- INDEX: public.idx_billing_customers_tenant_id
CREATE INDEX idx_billing_customers_tenant_id ON public.billing_customers USING btree (tenant_id);

-- INDEX: public.idx_billing_events_checkout_correlation_ref
CREATE INDEX idx_billing_events_checkout_correlation_ref ON public.billing_events USING btree (((metadata ->> 'providerCorrelationId'::text))) WHERE ((event_type = ANY (ARRAY['checkout_session_created'::text, 'public_checkout_session_created'::text])) AND (deleted_at IS NULL));

-- INDEX: public.idx_billing_events_checkout_session_ref
CREATE INDEX idx_billing_events_checkout_session_ref ON public.billing_events USING btree (((metadata ->> 'checkoutSessionId'::text))) WHERE ((event_type = ANY (ARRAY['checkout_session_created'::text, 'public_checkout_session_created'::text])) AND (deleted_at IS NULL));

-- INDEX: public.idx_billing_events_company_id
CREATE INDEX idx_billing_events_company_id ON public.billing_events USING btree (company_id);

-- INDEX: public.idx_billing_events_created_at
CREATE INDEX idx_billing_events_created_at ON public.billing_events USING btree (created_at);

-- INDEX: public.idx_billing_events_event_type
CREATE INDEX idx_billing_events_event_type ON public.billing_events USING btree (event_type);

-- INDEX: public.idx_billing_events_status
CREATE INDEX idx_billing_events_status ON public.billing_events USING btree (status);

-- INDEX: public.idx_billing_events_tenant_id
CREATE INDEX idx_billing_events_tenant_id ON public.billing_events USING btree (tenant_id);

-- INDEX: public.idx_billing_onboarding_company_id
CREATE INDEX idx_billing_onboarding_company_id ON public.billing_onboarding_requests USING btree (company_id);

-- INDEX: public.idx_billing_onboarding_owner_email
CREATE INDEX idx_billing_onboarding_owner_email ON public.billing_onboarding_requests USING btree (owner_email);

-- INDEX: public.idx_billing_onboarding_profile_company
CREATE INDEX idx_billing_onboarding_profile_company ON public.billing_onboarding_requests USING btree (tenant_id, company_id, created_at DESC) WHERE ((tenant_id IS NOT NULL) AND (company_id IS NOT NULL));

-- INDEX: public.idx_billing_onboarding_status
CREATE INDEX idx_billing_onboarding_status ON public.billing_onboarding_requests USING btree (status);

-- INDEX: public.idx_billing_onboarding_tenant_id
CREATE INDEX idx_billing_onboarding_tenant_id ON public.billing_onboarding_requests USING btree (tenant_id);

-- INDEX: public.idx_business_unit_memberships_user
CREATE INDEX idx_business_unit_memberships_user ON public.business_unit_memberships USING btree (tenant_id, company_id, user_id, status);

-- INDEX: public.idx_business_units_scope_status
CREATE INDEX idx_business_units_scope_status ON public.business_units USING btree (tenant_id, company_id, status);

-- INDEX: public.idx_channel_routing_channel_key
CREATE INDEX idx_channel_routing_channel_key ON public.channel_routing USING btree (channel_key);

-- INDEX: public.idx_channel_routing_company
CREATE INDEX idx_channel_routing_company ON public.channel_routing USING btree (company_id);

-- INDEX: public.idx_channel_routing_project
CREATE INDEX idx_channel_routing_project ON public.channel_routing USING btree (project);

-- INDEX: public.idx_channel_routing_status
CREATE INDEX idx_channel_routing_status ON public.channel_routing USING btree (status);

-- INDEX: public.idx_channel_routing_tenant
CREATE INDEX idx_channel_routing_tenant ON public.channel_routing USING btree (tenant_id);

-- INDEX: public.idx_companies_status
CREATE INDEX idx_companies_status ON public.companies USING btree (status);

-- INDEX: public.idx_companies_tenant_id
CREATE INDEX idx_companies_tenant_id ON public.companies USING btree (tenant_id);

-- INDEX: public.idx_company_memberships_company_id
CREATE INDEX idx_company_memberships_company_id ON public.company_memberships USING btree (company_id);

-- INDEX: public.idx_company_memberships_role
CREATE INDEX idx_company_memberships_role ON public.company_memberships USING btree (role);

-- INDEX: public.idx_company_memberships_status
CREATE INDEX idx_company_memberships_status ON public.company_memberships USING btree (status);

-- INDEX: public.idx_company_memberships_tenant_id
CREATE INDEX idx_company_memberships_tenant_id ON public.company_memberships USING btree (tenant_id);

-- INDEX: public.idx_company_memberships_user_id
CREATE INDEX idx_company_memberships_user_id ON public.company_memberships USING btree (user_id);

-- INDEX: public.idx_company_settings_deleted_at
CREATE INDEX idx_company_settings_deleted_at ON public.company_settings USING btree (deleted_at);

-- INDEX: public.idx_company_settings_tenant_company
CREATE INDEX idx_company_settings_tenant_company ON public.company_settings USING btree (tenant_id, company_id);

-- INDEX: public.idx_deployment_plans_expiry
CREATE INDEX idx_deployment_plans_expiry ON public.deployment_plans USING btree (expires_at) WHERE (status = ANY (ARRAY['DRAFT'::text, 'REVIEWED'::text]));

-- INDEX: public.idx_deployment_plans_scope_status
CREATE INDEX idx_deployment_plans_scope_status ON public.deployment_plans USING btree (tenant_id, company_id, status);

-- INDEX: public.idx_developer_api_key_audit_key
CREATE INDEX idx_developer_api_key_audit_key ON public.developer_api_key_audit_events USING btree (api_key_id, occurred_at DESC);

-- INDEX: public.idx_developer_api_key_audit_outcome
CREATE INDEX idx_developer_api_key_audit_outcome ON public.developer_api_key_audit_events USING btree (outcome, occurred_at DESC);

-- INDEX: public.idx_developer_api_key_audit_scope
CREATE INDEX idx_developer_api_key_audit_scope ON public.developer_api_key_audit_events USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_developer_api_keys_scope
CREATE INDEX idx_developer_api_keys_scope ON public.developer_api_keys USING btree (tenant_id, company_id, created_at DESC);

-- INDEX: public.idx_document_audit_scope
CREATE INDEX idx_document_audit_scope ON public.document_audit_events USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_document_share_scope
CREATE INDEX idx_document_share_scope ON public.document_shares USING btree (tenant_id, company_id, document_id);

-- INDEX: public.idx_document_upload_scope
CREATE INDEX idx_document_upload_scope ON public.document_upload_sessions USING btree (tenant_id, company_id, created_at DESC);

-- INDEX: public.idx_email_delivery_operations_scope_created
CREATE INDEX idx_email_delivery_operations_scope_created ON public.email_delivery_operations USING btree (tenant_id, company_id, created_at DESC);

-- INDEX: public.idx_email_delivery_operations_status_lease
CREATE INDEX idx_email_delivery_operations_status_lease ON public.email_delivery_operations USING btree (status, lease_expires_at) WHERE (status = 'dispatching'::text);

-- INDEX: public.idx_evolution_tenant_instances_scope
CREATE INDEX idx_evolution_tenant_instances_scope ON public.evolution_tenant_instances USING btree (tenant_id, company_id);

-- INDEX: public.idx_evolution_tenant_instances_state
CREATE INDEX idx_evolution_tenant_instances_state ON public.evolution_tenant_instances USING btree (connection_state) WHERE (deleted_at IS NULL);

-- INDEX: public.idx_external_access_grants_expiry
CREATE INDEX idx_external_access_grants_expiry ON public.external_access_grants USING btree (status, expires_at);

-- INDEX: public.idx_external_access_grants_identity
CREATE INDEX idx_external_access_grants_identity ON public.external_access_grants USING btree (identity_id);

-- INDEX: public.idx_external_access_grants_scope
CREATE INDEX idx_external_access_grants_scope ON public.external_access_grants USING btree (tenant_id, company_id);

-- INDEX: public.idx_external_identities_email_hash
CREATE INDEX idx_external_identities_email_hash ON public.external_identities USING btree (email_hash);

-- INDEX: public.idx_external_identities_scope
CREATE INDEX idx_external_identities_scope ON public.external_identities USING btree (tenant_id, company_id);

-- INDEX: public.idx_external_identity_audit_identity
CREATE INDEX idx_external_identity_audit_identity ON public.external_identity_audit_events USING btree (identity_id, occurred_at DESC);

-- INDEX: public.idx_external_identity_audit_scope
CREATE INDEX idx_external_identity_audit_scope ON public.external_identity_audit_events USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_external_sessions_expiry
CREATE INDEX idx_external_sessions_expiry ON public.external_sessions USING btree (status, expires_at);

-- INDEX: public.idx_external_sessions_identity
CREATE INDEX idx_external_sessions_identity ON public.external_sessions USING btree (identity_id);

-- INDEX: public.idx_external_sessions_scope
CREATE INDEX idx_external_sessions_scope ON public.external_sessions USING btree (tenant_id, company_id);

-- INDEX: public.idx_feature_flags_company_id
CREATE INDEX idx_feature_flags_company_id ON public.feature_flags USING btree (company_id);

-- INDEX: public.idx_feature_flags_feature_key
CREATE INDEX idx_feature_flags_feature_key ON public.feature_flags USING btree (feature_key);

-- INDEX: public.idx_feature_flags_tenant_id
CREATE INDEX idx_feature_flags_tenant_id ON public.feature_flags USING btree (tenant_id);

-- INDEX: public.idx_fiscal_audit_document
CREATE INDEX idx_fiscal_audit_document ON public.fiscal_audit_events USING btree (document_id);

-- INDEX: public.idx_fiscal_audit_scope_occurred
CREATE INDEX idx_fiscal_audit_scope_occurred ON public.fiscal_audit_events USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_fiscal_documents_scope_created
CREATE INDEX idx_fiscal_documents_scope_created ON public.fiscal_documents USING btree (tenant_id, company_id, created_at DESC);

-- INDEX: public.idx_fiscal_documents_scope_provider
CREATE INDEX idx_fiscal_documents_scope_provider ON public.fiscal_documents USING btree (tenant_id, company_id, provider_id, created_at DESC);

-- INDEX: public.idx_fiscal_received_import_scope_created
CREATE INDEX idx_fiscal_received_import_scope_created ON public.fiscal_received_product_imports USING btree (tenant_id, company_id, created_at DESC);

-- INDEX: public.idx_fiscal_received_import_scope_unit_access_key
CREATE INDEX idx_fiscal_received_import_scope_unit_access_key ON public.fiscal_received_product_imports USING btree (tenant_id, company_id, business_unit_id, access_key) WHERE (business_unit_id IS NOT NULL);

-- INDEX: public.idx_fiscal_received_import_scope_unit_created
CREATE INDEX idx_fiscal_received_import_scope_unit_created ON public.fiscal_received_product_imports USING btree (tenant_id, company_id, business_unit_id, created_at DESC) WHERE (business_unit_id IS NOT NULL);

-- INDEX: public.idx_google_auth_identities_email
CREATE INDEX idx_google_auth_identities_email ON public.google_auth_identities USING btree (email);

-- INDEX: public.idx_inbox_channel_outbox_due
CREATE INDEX idx_inbox_channel_outbox_due ON public.inbox_channel_outbox USING btree (status, next_attempt_at) WHERE (status = ANY (ARRAY['pending'::text, 'processing'::text]));

-- INDEX: public.idx_inbox_channel_outbox_expired_lease
CREATE INDEX idx_inbox_channel_outbox_expired_lease ON public.inbox_channel_outbox USING btree (lease_expires_at) WHERE (status = 'processing'::text);

-- INDEX: public.idx_inbox_contacts_lookup
CREATE INDEX idx_inbox_contacts_lookup ON public.inbox_contacts USING btree (tenant_id, company_id, channel, external_id);

-- INDEX: public.idx_inbox_conversations_assignee_status
CREATE INDEX idx_inbox_conversations_assignee_status ON public.inbox_conversations USING btree (tenant_id, company_id, assignee_actor_id, status);

-- INDEX: public.idx_inbox_conversations_queue_status_sla
CREATE INDEX idx_inbox_conversations_queue_status_sla ON public.inbox_conversations USING btree (tenant_id, company_id, queue_id, status, first_response_due_at);

-- INDEX: public.idx_inbox_delivery_provider
CREATE INDEX idx_inbox_delivery_provider ON public.inbox_channel_delivery_events USING btree (tenant_id, company_id, channel, provider_message_id);

-- INDEX: public.idx_inbox_delivery_status_correlation
CREATE UNIQUE INDEX idx_inbox_delivery_status_correlation ON public.inbox_channel_delivery_events USING btree (tenant_id, company_id, channel, provider_message_id, status);

-- INDEX: public.idx_inbox_messages_conversation_time
CREATE INDEX idx_inbox_messages_conversation_time ON public.inbox_messages USING btree (tenant_id, company_id, conversation_id, created_at);

-- INDEX: public.idx_inbox_outbound_message_effect
CREATE INDEX idx_inbox_outbound_message_effect ON public.inbox_channel_outbox USING btree (tenant_id, company_id, message_id) WHERE (effect = 'outbound_send'::text);

-- INDEX: public.idx_integration_connection_audit_connection
CREATE INDEX idx_integration_connection_audit_connection ON public.integration_connection_audit_events USING btree (connection_id, occurred_at DESC) WHERE (connection_id IS NOT NULL);

-- INDEX: public.idx_integration_connection_audit_scope
CREATE INDEX idx_integration_connection_audit_scope ON public.integration_connection_audit_events USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_integration_connections_scope
CREATE INDEX idx_integration_connections_scope ON public.integration_connections USING btree (tenant_id, company_id);

-- INDEX: public.idx_integration_oauth_audit_scope
CREATE INDEX idx_integration_oauth_audit_scope ON public.integration_oauth_audit_events USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_integration_oauth_grants_scope
CREATE INDEX idx_integration_oauth_grants_scope ON public.integration_oauth_grants USING btree (tenant_id, company_id, status);

-- INDEX: public.idx_integration_oauth_states_scope
CREATE INDEX idx_integration_oauth_states_scope ON public.integration_oauth_states USING btree (tenant_id, company_id, provider_id, expires_at DESC);

-- INDEX: public.idx_inventory_stock_balances_scope_product
CREATE INDEX idx_inventory_stock_balances_scope_product ON public.inventory_stock_balances USING btree (tenant_id, company_id, product_id, business_unit_id);

-- INDEX: public.idx_inventory_stock_movements_sale
CREATE INDEX idx_inventory_stock_movements_sale ON public.inventory_stock_movements USING btree (tenant_id, company_id, sale_id) WHERE (sale_id IS NOT NULL);

-- INDEX: public.idx_inventory_stock_movements_scope_product_created
CREATE INDEX idx_inventory_stock_movements_scope_product_created ON public.inventory_stock_movements USING btree (tenant_id, company_id, product_id, created_at DESC);

-- INDEX: public.idx_inventory_stock_movements_scope_unit_product_created
CREATE INDEX idx_inventory_stock_movements_scope_unit_product_created ON public.inventory_stock_movements USING btree (tenant_id, company_id, business_unit_id, product_id, created_at DESC) WHERE (business_unit_id IS NOT NULL);

-- INDEX: public.idx_invoice_history_company_id
CREATE INDEX idx_invoice_history_company_id ON public.invoice_history USING btree (company_id);

-- INDEX: public.idx_invoice_history_status
CREATE INDEX idx_invoice_history_status ON public.invoice_history USING btree (status);

-- INDEX: public.idx_invoice_history_subscription_id
CREATE INDEX idx_invoice_history_subscription_id ON public.invoice_history USING btree (subscription_id);

-- INDEX: public.idx_invoice_history_tenant_id
CREATE INDEX idx_invoice_history_tenant_id ON public.invoice_history USING btree (tenant_id);

-- INDEX: public.idx_licenses_company_id
CREATE INDEX idx_licenses_company_id ON public.licenses USING btree (company_id);

-- INDEX: public.idx_licenses_status
CREATE INDEX idx_licenses_status ON public.licenses USING btree (status);

-- INDEX: public.idx_licenses_subscription_id
CREATE INDEX idx_licenses_subscription_id ON public.licenses USING btree (subscription_id);

-- INDEX: public.idx_licenses_tenant_id
CREATE INDEX idx_licenses_tenant_id ON public.licenses USING btree (tenant_id);

-- INDEX: public.idx_mobile_push_tokens_scope_user
CREATE INDEX idx_mobile_push_tokens_scope_user ON public.mobile_push_tokens USING btree (tenant_id, company_id, user_id);

-- INDEX: public.idx_observability_audit_incident
CREATE INDEX idx_observability_audit_incident ON public.observability_audit_events USING btree (incident_id, occurred_at DESC);

-- INDEX: public.idx_observability_audit_scope
CREATE INDEX idx_observability_audit_scope ON public.observability_audit_events USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_observability_incidents_scope_status
CREATE INDEX idx_observability_incidents_scope_status ON public.observability_incidents USING btree (tenant_id, company_id, status, opened_at DESC);

-- INDEX: public.idx_observability_integration_audit_scope
CREATE INDEX idx_observability_integration_audit_scope ON public.observability_integration_audit_events USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_observability_integration_audit_target
CREATE INDEX idx_observability_integration_audit_target ON public.observability_integration_audit_events USING btree (integration_id, occurred_at DESC);

-- INDEX: public.idx_observability_integrations_scope
CREATE INDEX idx_observability_integrations_scope ON public.observability_integrations USING btree (tenant_id, company_id, created_at DESC);

-- INDEX: public.idx_observability_metrics_scope_time
CREATE INDEX idx_observability_metrics_scope_time ON public.observability_metric_snapshots USING btree (tenant_id, company_id, observed_at DESC);

-- INDEX: public.idx_operational_onboarding_audit_scope
CREATE INDEX idx_operational_onboarding_audit_scope ON public.operational_onboarding_audit_events USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_passkey_challenges_user_purpose
CREATE INDEX idx_passkey_challenges_user_purpose ON public.passkey_challenges USING btree (user_id, purpose, expires_at DESC);

-- INDEX: public.idx_payment_attempts_company_id
CREATE INDEX idx_payment_attempts_company_id ON public.payment_attempts USING btree (company_id);

-- INDEX: public.idx_payment_attempts_status
CREATE INDEX idx_payment_attempts_status ON public.payment_attempts USING btree (status);

-- INDEX: public.idx_payment_attempts_subscription_id
CREATE INDEX idx_payment_attempts_subscription_id ON public.payment_attempts USING btree (subscription_id);

-- INDEX: public.idx_payment_attempts_tenant_id
CREATE INDEX idx_payment_attempts_tenant_id ON public.payment_attempts USING btree (tenant_id);

-- INDEX: public.idx_plan_features_feature_key
CREATE INDEX idx_plan_features_feature_key ON public.plan_features USING btree (feature_key);

-- INDEX: public.idx_plan_features_plan_id
CREATE INDEX idx_plan_features_plan_id ON public.plan_features USING btree (plan_id);

-- INDEX: public.idx_plans_status
CREATE INDEX idx_plans_status ON public.plans USING btree (status);

-- INDEX: public.idx_pos_cash_movements_register_id
CREATE INDEX idx_pos_cash_movements_register_id ON public.pos_cash_movements USING btree (register_id) WHERE (deleted_at IS NULL);

-- INDEX: public.idx_pos_cash_movements_scope_created_at
CREATE INDEX idx_pos_cash_movements_scope_created_at ON public.pos_cash_movements USING btree (tenant_id, company_id, created_at DESC) WHERE (deleted_at IS NULL);

-- INDEX: public.idx_pos_cash_registers_opened_at
CREATE INDEX idx_pos_cash_registers_opened_at ON public.pos_cash_registers USING btree (opened_at DESC) WHERE (deleted_at IS NULL);

-- INDEX: public.idx_pos_cash_registers_scope
CREATE INDEX idx_pos_cash_registers_scope ON public.pos_cash_registers USING btree (tenant_id, company_id) WHERE (deleted_at IS NULL);

-- INDEX: public.idx_pos_finance_ledger_sale
CREATE INDEX idx_pos_finance_ledger_sale ON public.pos_finance_ledger_entries USING btree (tenant_id, company_id, sale_id);

-- INDEX: public.idx_pos_finance_ledger_scope_created
CREATE INDEX idx_pos_finance_ledger_scope_created ON public.pos_finance_ledger_entries USING btree (tenant_id, company_id, created_at DESC);

-- INDEX: public.idx_pos_sale_integration_outbox_pending_effect_key
CREATE INDEX idx_pos_sale_integration_outbox_pending_effect_key ON public.pos_sale_integration_outbox USING btree (status, effect_key) WHERE (effect_key IS NOT NULL);

-- INDEX: public.idx_pos_sale_integration_outbox_sale_id
CREATE INDEX idx_pos_sale_integration_outbox_sale_id ON public.pos_sale_integration_outbox USING btree (sale_id);

-- INDEX: public.idx_pos_sale_integration_outbox_scope_created_at
CREATE INDEX idx_pos_sale_integration_outbox_scope_created_at ON public.pos_sale_integration_outbox USING btree (tenant_id, company_id, business_unit_id, created_at DESC);

-- INDEX: public.idx_pos_sale_integration_outbox_status
CREATE INDEX idx_pos_sale_integration_outbox_status ON public.pos_sale_integration_outbox USING btree (status, created_at);

-- INDEX: public.idx_pos_sale_items_product_id
CREATE INDEX idx_pos_sale_items_product_id ON public.pos_sale_items USING btree (product_id);

-- INDEX: public.idx_pos_sale_items_sale_id
CREATE INDEX idx_pos_sale_items_sale_id ON public.pos_sale_items USING btree (sale_id);

-- INDEX: public.idx_pos_sale_payments_sale_id
CREATE INDEX idx_pos_sale_payments_sale_id ON public.pos_sale_payments USING btree (sale_id);

-- INDEX: public.idx_pos_sales_register_id
CREATE INDEX idx_pos_sales_register_id ON public.pos_sales USING btree (register_id) WHERE (deleted_at IS NULL);

-- INDEX: public.idx_pos_sales_scope_created_at
CREATE INDEX idx_pos_sales_scope_created_at ON public.pos_sales USING btree (tenant_id, company_id, created_at DESC) WHERE (deleted_at IS NULL);

-- INDEX: public.idx_privacy_audit_user_tenant
CREATE INDEX idx_privacy_audit_user_tenant ON public.privacy_audit_events USING btree (user_id, tenant_id, occurred_at DESC);

-- INDEX: public.idx_privacy_erasure_status_due
CREATE INDEX idx_privacy_erasure_status_due ON public.privacy_erasure_requests USING btree (status, review_due_at);

-- INDEX: public.idx_privacy_erasure_user_tenant
CREATE INDEX idx_privacy_erasure_user_tenant ON public.privacy_erasure_requests USING btree (user_id, tenant_id, requested_at DESC);

-- INDEX: public.idx_push_subscriptions_scope_user
CREATE INDEX idx_push_subscriptions_scope_user ON public.push_subscriptions USING btree (tenant_id, company_id, user_id);

-- INDEX: public.idx_scheduler_leases_expires_at
CREATE INDEX idx_scheduler_leases_expires_at ON public.scheduler_leases USING btree (expires_at);

-- INDEX: public.idx_sofia_conversation_log_company
CREATE INDEX idx_sofia_conversation_log_company ON public.sofia_conversation_log USING btree (company_id);

-- INDEX: public.idx_sofia_conversation_log_contact
CREATE INDEX idx_sofia_conversation_log_contact ON public.sofia_conversation_log USING btree (contact_wa_id);

-- INDEX: public.idx_sofia_conversation_log_created_at
CREATE INDEX idx_sofia_conversation_log_created_at ON public.sofia_conversation_log USING btree (created_at);

-- INDEX: public.idx_sofia_conversation_log_direction
CREATE INDEX idx_sofia_conversation_log_direction ON public.sofia_conversation_log USING btree (direction);

-- INDEX: public.idx_sofia_conversation_log_project
CREATE INDEX idx_sofia_conversation_log_project ON public.sofia_conversation_log USING btree (project);

-- INDEX: public.idx_sofia_conversation_log_tenant
CREATE INDEX idx_sofia_conversation_log_tenant ON public.sofia_conversation_log USING btree (tenant_id);

-- INDEX: public.idx_sofia_conversation_scope_time_active
CREATE INDEX idx_sofia_conversation_scope_time_active ON public.sofia_conversation_log USING btree (tenant_id, company_id, created_at DESC) WHERE (deleted_at IS NULL);

-- INDEX: public.idx_sofia_conversation_usage_scope
CREATE INDEX idx_sofia_conversation_usage_scope ON public.sofia_conversation_log USING btree (tenant_id, company_id, created_at) WHERE ((total_tokens IS NOT NULL) OR (reported_cost_usd_micros IS NOT NULL));

-- INDEX: public.idx_sofia_forget_audit_events_company_id
CREATE INDEX idx_sofia_forget_audit_events_company_id ON public.sofia_forget_audit_events USING btree (company_id);

-- INDEX: public.idx_sofia_forget_audit_events_created_at
CREATE INDEX idx_sofia_forget_audit_events_created_at ON public.sofia_forget_audit_events USING btree (created_at);

-- INDEX: public.idx_sofia_forget_audit_events_module
CREATE INDEX idx_sofia_forget_audit_events_module ON public.sofia_forget_audit_events USING btree (module);

-- INDEX: public.idx_sofia_forget_audit_events_scope
CREATE INDEX idx_sofia_forget_audit_events_scope ON public.sofia_forget_audit_events USING btree (scope);

-- INDEX: public.idx_sofia_forget_audit_events_status
CREATE INDEX idx_sofia_forget_audit_events_status ON public.sofia_forget_audit_events USING btree (status);

-- INDEX: public.idx_sofia_forget_audit_events_target_id
CREATE INDEX idx_sofia_forget_audit_events_target_id ON public.sofia_forget_audit_events USING btree (target_id);

-- INDEX: public.idx_sofia_forget_audit_events_tenant_id
CREATE INDEX idx_sofia_forget_audit_events_tenant_id ON public.sofia_forget_audit_events USING btree (tenant_id);

-- INDEX: public.idx_sofia_forget_audit_events_user_id
CREATE INDEX idx_sofia_forget_audit_events_user_id ON public.sofia_forget_audit_events USING btree (user_id);

-- INDEX: public.idx_sofia_forget_idempotency_created_at
CREATE INDEX idx_sofia_forget_idempotency_created_at ON public.sofia_forget_idempotency_records USING btree (created_at);

-- INDEX: public.idx_sofia_forget_idempotency_expires_at
CREATE INDEX idx_sofia_forget_idempotency_expires_at ON public.sofia_forget_idempotency_records USING btree (expires_at);

-- INDEX: public.idx_sofia_forget_idempotency_scope
CREATE INDEX idx_sofia_forget_idempotency_scope ON public.sofia_forget_idempotency_records USING btree (scope);

-- INDEX: public.idx_sofia_forget_idempotency_target_id
CREATE INDEX idx_sofia_forget_idempotency_target_id ON public.sofia_forget_idempotency_records USING btree (target_id);

-- INDEX: public.idx_sofia_forget_idempotency_tenant_id
CREATE INDEX idx_sofia_forget_idempotency_tenant_id ON public.sofia_forget_idempotency_records USING btree (tenant_id);

-- INDEX: public.idx_sofia_forget_idempotency_user_id
CREATE INDEX idx_sofia_forget_idempotency_user_id ON public.sofia_forget_idempotency_records USING btree (user_id);

-- INDEX: public.idx_sofia_human_queue_company
CREATE INDEX idx_sofia_human_queue_company ON public.sofia_human_queue USING btree (company_id);

-- INDEX: public.idx_sofia_human_queue_contact
CREATE INDEX idx_sofia_human_queue_contact ON public.sofia_human_queue USING btree (contact_wa_id);

-- INDEX: public.idx_sofia_human_queue_project
CREATE INDEX idx_sofia_human_queue_project ON public.sofia_human_queue USING btree (project);

-- INDEX: public.idx_sofia_human_queue_reason
CREATE INDEX idx_sofia_human_queue_reason ON public.sofia_human_queue USING btree (reason);

-- INDEX: public.idx_sofia_human_queue_scope_time_active
CREATE INDEX idx_sofia_human_queue_scope_time_active ON public.sofia_human_queue USING btree (tenant_id, company_id, created_at DESC) WHERE (deleted_at IS NULL);

-- INDEX: public.idx_sofia_human_queue_status
CREATE INDEX idx_sofia_human_queue_status ON public.sofia_human_queue USING btree (status);

-- INDEX: public.idx_sofia_human_queue_tenant
CREATE INDEX idx_sofia_human_queue_tenant ON public.sofia_human_queue USING btree (tenant_id);

-- INDEX: public.idx_sofia_response_evaluation_scope_time
CREATE INDEX idx_sofia_response_evaluation_scope_time ON public.sofia_response_evaluations USING btree (tenant_id, company_id, created_at DESC);

-- INDEX: public.idx_storage_audit_events_action
CREATE INDEX idx_storage_audit_events_action ON public.storage_audit_events USING btree (action);

-- INDEX: public.idx_storage_audit_events_company_id
CREATE INDEX idx_storage_audit_events_company_id ON public.storage_audit_events USING btree (company_id);

-- INDEX: public.idx_storage_audit_events_created_at
CREATE INDEX idx_storage_audit_events_created_at ON public.storage_audit_events USING btree (created_at);

-- INDEX: public.idx_storage_audit_events_object_key
CREATE INDEX idx_storage_audit_events_object_key ON public.storage_audit_events USING btree (object_key);

-- INDEX: public.idx_storage_audit_events_tenant_id
CREATE INDEX idx_storage_audit_events_tenant_id ON public.storage_audit_events USING btree (tenant_id);

-- INDEX: public.idx_subscription_audit_action
CREATE INDEX idx_subscription_audit_action ON public.subscription_audit USING btree (action);

-- INDEX: public.idx_subscription_audit_company_id
CREATE INDEX idx_subscription_audit_company_id ON public.subscription_audit USING btree (company_id);

-- INDEX: public.idx_subscription_audit_created_at
CREATE INDEX idx_subscription_audit_created_at ON public.subscription_audit USING btree (created_at);

-- INDEX: public.idx_subscription_audit_subscription_id
CREATE INDEX idx_subscription_audit_subscription_id ON public.subscription_audit USING btree (subscription_id);

-- INDEX: public.idx_subscription_audit_tenant_id
CREATE INDEX idx_subscription_audit_tenant_id ON public.subscription_audit USING btree (tenant_id);

-- INDEX: public.idx_subscription_items_company_id
CREATE INDEX idx_subscription_items_company_id ON public.subscription_items USING btree (company_id);

-- INDEX: public.idx_subscription_items_subscription_id
CREATE INDEX idx_subscription_items_subscription_id ON public.subscription_items USING btree (subscription_id);

-- INDEX: public.idx_subscription_items_tenant_id
CREATE INDEX idx_subscription_items_tenant_id ON public.subscription_items USING btree (tenant_id);

-- INDEX: public.idx_subscriptions_company_id
CREATE INDEX idx_subscriptions_company_id ON public.subscriptions USING btree (company_id);

-- INDEX: public.idx_subscriptions_customer_id
CREATE INDEX idx_subscriptions_customer_id ON public.subscriptions USING btree (billing_customer_id);

-- INDEX: public.idx_subscriptions_plan_id
CREATE INDEX idx_subscriptions_plan_id ON public.subscriptions USING btree (plan_id);

-- INDEX: public.idx_subscriptions_status
CREATE INDEX idx_subscriptions_status ON public.subscriptions USING btree (status);

-- INDEX: public.idx_subscriptions_tenant_id
CREATE INDEX idx_subscriptions_tenant_id ON public.subscriptions USING btree (tenant_id);

-- INDEX: public.idx_tenant_asset_audit_scope
CREATE INDEX idx_tenant_asset_audit_scope ON public.tenant_asset_audit_events USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_tenant_assets_object_key
CREATE INDEX idx_tenant_assets_object_key ON public.tenant_assets USING btree (object_key);

-- INDEX: public.idx_tenant_assets_scope
CREATE INDEX idx_tenant_assets_scope ON public.tenant_assets USING btree (tenant_id, company_id, created_at DESC);

-- INDEX: public.idx_tenant_branding_audit_scope
CREATE INDEX idx_tenant_branding_audit_scope ON public.tenant_branding_audit_events USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_tenant_document_scope
CREATE INDEX idx_tenant_document_scope ON public.tenant_documents USING btree (tenant_id, company_id, created_at DESC);

-- INDEX: public.idx_tenant_memberships_role
CREATE INDEX idx_tenant_memberships_role ON public.tenant_memberships USING btree (role);

-- INDEX: public.idx_tenant_memberships_status
CREATE INDEX idx_tenant_memberships_status ON public.tenant_memberships USING btree (status);

-- INDEX: public.idx_tenant_memberships_tenant_id
CREATE INDEX idx_tenant_memberships_tenant_id ON public.tenant_memberships USING btree (tenant_id);

-- INDEX: public.idx_tenant_memberships_user_id
CREATE INDEX idx_tenant_memberships_user_id ON public.tenant_memberships USING btree (user_id);

-- INDEX: public.idx_tenants_status
CREATE INDEX idx_tenants_status ON public.tenants USING btree (status);

-- INDEX: public.idx_usage_counters_company_id
CREATE INDEX idx_usage_counters_company_id ON public.usage_counters USING btree (company_id);

-- INDEX: public.idx_usage_counters_feature_key
CREATE INDEX idx_usage_counters_feature_key ON public.usage_counters USING btree (feature_key);

-- INDEX: public.idx_usage_counters_tenant_id
CREATE INDEX idx_usage_counters_tenant_id ON public.usage_counters USING btree (tenant_id);

-- INDEX: public.idx_user_credentials_password_algorithm
CREATE INDEX idx_user_credentials_password_algorithm ON public.user_credentials USING btree (password_algorithm);

-- INDEX: public.idx_user_credentials_status
CREATE INDEX idx_user_credentials_status ON public.user_credentials USING btree (status);

-- INDEX: public.idx_user_credentials_user_id
CREATE INDEX idx_user_credentials_user_id ON public.user_credentials USING btree (user_id);

-- INDEX: public.idx_user_passkeys_user
CREATE INDEX idx_user_passkeys_user ON public.user_passkeys USING btree (user_id, created_at DESC);

-- INDEX: public.idx_webhook_events_created_at
CREATE INDEX idx_webhook_events_created_at ON public.webhook_events USING btree (created_at);

-- INDEX: public.idx_webhook_events_event_type
CREATE INDEX idx_webhook_events_event_type ON public.webhook_events USING btree (event_type);

-- INDEX: public.idx_webhook_events_status
CREATE INDEX idx_webhook_events_status ON public.webhook_events USING btree (status);

-- INDEX: public.idx_whatsapp_channel_preference_audit_scope_time
CREATE INDEX idx_whatsapp_channel_preference_audit_scope_time ON public.whatsapp_channel_preference_audit USING btree (tenant_id, company_id, changed_at DESC);

-- INDEX: public.idx_workspace_activity_record_time
CREATE INDEX idx_workspace_activity_record_time ON public.workspace_activity_events USING btree (record_id, occurred_at DESC);

-- INDEX: public.idx_workspace_activity_scope_time
CREATE INDEX idx_workspace_activity_scope_time ON public.workspace_activity_events USING btree (tenant_id, company_id, occurred_at DESC);

-- INDEX: public.idx_workspace_records_created_by
CREATE INDEX idx_workspace_records_created_by ON public.workspace_records USING btree (created_by) WHERE (deleted_at IS NULL);

-- INDEX: public.idx_workspace_records_tenant_company_resource
CREATE INDEX idx_workspace_records_tenant_company_resource ON public.workspace_records USING btree (tenant_id, company_id, resource) WHERE (deleted_at IS NULL);

-- INDEX: public.idx_workspace_records_updated_at
CREATE INDEX idx_workspace_records_updated_at ON public.workspace_records USING btree (updated_at DESC) WHERE (deleted_at IS NULL);

-- INDEX: public.idx_workspaces_company_id
CREATE INDEX idx_workspaces_company_id ON public.workspaces USING btree (company_id);

-- INDEX: public.idx_workspaces_status
CREATE INDEX idx_workspaces_status ON public.workspaces USING btree (status);

-- INDEX: public.idx_workspaces_tenant_id
CREATE INDEX idx_workspaces_tenant_id ON public.workspaces USING btree (tenant_id);

-- INDEX: public.ix_provider_webhook_evidence_lookup
CREATE INDEX ix_provider_webhook_evidence_lookup ON public.provider_webhook_evidence USING btree (scope, credential_source, credential_key, verified_at DESC);

-- INDEX: public.ix_secret_rotation_attestations_scope_time
CREATE INDEX ix_secret_rotation_attestations_scope_time ON public.secret_rotation_attestations USING btree (scope, attested_at DESC);

-- INDEX: public.uq_agent_tool_limits_agent
CREATE UNIQUE INDEX uq_agent_tool_limits_agent ON public.agent_tool_limits USING btree (tenant_id, company_id, agent_id) WHERE (agent_id IS NOT NULL);

-- INDEX: public.uq_agent_tool_limits_tenant
CREATE UNIQUE INDEX uq_agent_tool_limits_tenant ON public.agent_tool_limits USING btree (tenant_id, company_id) WHERE (agent_id IS NULL);

-- INDEX: public.uq_apple_auth_identities_subject
CREATE UNIQUE INDEX uq_apple_auth_identities_subject ON public.apple_auth_identities USING btree (subject);

-- INDEX: public.uq_apple_auth_identities_user
CREATE UNIQUE INDEX uq_apple_auth_identities_user ON public.apple_auth_identities USING btree (user_id);

-- INDEX: public.uq_auth_claim_tokens_token_hash
CREATE UNIQUE INDEX uq_auth_claim_tokens_token_hash ON public.auth_claim_tokens USING btree (token_hash);

-- INDEX: public.uq_auth_password_reset_tokens_token_hash
CREATE UNIQUE INDEX uq_auth_password_reset_tokens_token_hash ON public.auth_password_reset_tokens USING btree (token_hash);

-- INDEX: public.uq_auth_sessions_refresh_token_hash
CREATE UNIQUE INDEX uq_auth_sessions_refresh_token_hash ON public.auth_sessions USING btree (refresh_token_hash) WHERE (refresh_token_hash IS NOT NULL);

-- INDEX: public.uq_auth_team_invitations_token_hash
CREATE UNIQUE INDEX uq_auth_team_invitations_token_hash ON public.auth_team_invitations USING btree (token_hash);

-- INDEX: public.uq_automation_event_receipt_scope
CREATE UNIQUE INDEX uq_automation_event_receipt_scope ON public.workspace_records USING btree (tenant_id, company_id, ((data ->> 'idempotencyKey'::text))) WHERE ((resource = 'automations'::text) AND ((data ->> 'recordType'::text) = 'automation_event_receipt'::text) AND (deleted_at IS NULL));

-- INDEX: public.uq_automation_task_effect_scope
CREATE UNIQUE INDEX uq_automation_task_effect_scope ON public.workspace_records USING btree (tenant_id, company_id, ((data ->> 'idempotencyKey'::text))) WHERE ((resource = 'tasks'::text) AND ((data ->> 'recordType'::text) = 'automation_task'::text) AND ((data ->> 'idempotencyKey'::text) IS NOT NULL) AND (deleted_at IS NULL));

-- INDEX: public.uq_automation_template_installation_scope
CREATE UNIQUE INDEX uq_automation_template_installation_scope ON public.workspace_records USING btree (tenant_id, company_id, ((data ->> 'templateKey'::text))) WHERE ((resource = 'automations'::text) AND ((data ->> 'recordType'::text) = 'automation_rule'::text) AND (deleted_at IS NULL));

-- INDEX: public.uq_billing_customers_stripe_customer_id
CREATE UNIQUE INDEX uq_billing_customers_stripe_customer_id ON public.billing_customers USING btree (stripe_customer_id) WHERE (stripe_customer_id IS NOT NULL);

-- INDEX: public.uq_billing_customers_tenant_company_active
CREATE UNIQUE INDEX uq_billing_customers_tenant_company_active ON public.billing_customers USING btree (tenant_id, company_id) WHERE (deleted_at IS NULL);

-- INDEX: public.uq_billing_onboarding_checkout_session
CREATE UNIQUE INDEX uq_billing_onboarding_checkout_session ON public.billing_onboarding_requests USING btree (checkout_session_id);

-- INDEX: public.uq_billing_onboarding_setup_token_hash
CREATE UNIQUE INDEX uq_billing_onboarding_setup_token_hash ON public.billing_onboarding_requests USING btree (setup_token_hash) WHERE (setup_token_hash IS NOT NULL);

-- INDEX: public.uq_channel_routing_provider_channel_key_active
CREATE UNIQUE INDEX uq_channel_routing_provider_channel_key_active ON public.channel_routing USING btree (provider, channel_key) WHERE (deleted_at IS NULL);

-- INDEX: public.uq_companies_tenant_slug
CREATE UNIQUE INDEX uq_companies_tenant_slug ON public.companies USING btree (tenant_id, slug);

-- INDEX: public.uq_company_memberships_tenant_company_user
CREATE UNIQUE INDEX uq_company_memberships_tenant_company_user ON public.company_memberships USING btree (tenant_id, company_id, user_id);

-- INDEX: public.uq_company_settings_active_company
CREATE UNIQUE INDEX uq_company_settings_active_company ON public.company_settings USING btree (tenant_id, company_id) WHERE (deleted_at IS NULL);

-- INDEX: public.uq_company_settings_tenant_cnpj
CREATE UNIQUE INDEX uq_company_settings_tenant_cnpj ON public.company_settings USING btree (tenant_id, cnpj) WHERE ((deleted_at IS NULL) AND (cnpj IS NOT NULL));

-- INDEX: public.uq_developer_api_keys_digest
CREATE UNIQUE INDEX uq_developer_api_keys_digest ON public.developer_api_keys USING btree (token_digest);

-- INDEX: public.uq_evolution_tenant_instances_name_active
CREATE UNIQUE INDEX uq_evolution_tenant_instances_name_active ON public.evolution_tenant_instances USING btree (instance_name);

-- INDEX: public.uq_evolution_tenant_instances_scope_active
CREATE UNIQUE INDEX uq_evolution_tenant_instances_scope_active ON public.evolution_tenant_instances USING btree (tenant_id, company_id);

-- INDEX: public.uq_feature_flags_scope_feature
CREATE UNIQUE INDEX uq_feature_flags_scope_feature ON public.feature_flags USING btree (tenant_id, COALESCE(company_id, '*'::text), feature_key) WHERE (deleted_at IS NULL);

-- INDEX: public.uq_google_auth_identities_subject
CREATE UNIQUE INDEX uq_google_auth_identities_subject ON public.google_auth_identities USING btree (subject);

-- INDEX: public.uq_google_auth_identities_user
CREATE UNIQUE INDEX uq_google_auth_identities_user ON public.google_auth_identities USING btree (user_id);

-- INDEX: public.uq_integration_connections_scope_id
CREATE UNIQUE INDEX uq_integration_connections_scope_id ON public.integration_connections USING btree (tenant_id, company_id, id);

-- INDEX: public.uq_integration_connections_scope_id_provider
CREATE UNIQUE INDEX uq_integration_connections_scope_id_provider ON public.integration_connections USING btree (tenant_id, company_id, id, provider_id);

-- INDEX: public.uq_inventory_stock_movement_effect_product
CREATE UNIQUE INDEX uq_inventory_stock_movement_effect_product ON public.inventory_stock_movements USING btree (tenant_id, company_id, effect_key, product_id) WHERE (effect_key IS NOT NULL);

-- INDEX: public.uq_invoice_history_stripe_invoice_id
CREATE UNIQUE INDEX uq_invoice_history_stripe_invoice_id ON public.invoice_history USING btree (stripe_invoice_id) WHERE (stripe_invoice_id IS NOT NULL);

-- INDEX: public.uq_payment_attempts_stripe_payment_intent_id
CREATE UNIQUE INDEX uq_payment_attempts_stripe_payment_intent_id ON public.payment_attempts USING btree (stripe_payment_intent_id) WHERE (stripe_payment_intent_id IS NOT NULL);

-- INDEX: public.uq_plan_features_plan_feature
CREATE UNIQUE INDEX uq_plan_features_plan_feature ON public.plan_features USING btree (plan_id, feature_key) WHERE (deleted_at IS NULL);

-- INDEX: public.uq_plans_code
CREATE UNIQUE INDEX uq_plans_code ON public.plans USING btree (code);

-- INDEX: public.uq_pos_cash_registers_one_open_per_company_legacy
CREATE UNIQUE INDEX uq_pos_cash_registers_one_open_per_company_legacy ON public.pos_cash_registers USING btree (tenant_id, company_id) WHERE ((business_unit_id IS NULL) AND (status = 'aberto'::text) AND (closed_at IS NULL) AND (deleted_at IS NULL));

-- INDEX: public.uq_pos_cash_registers_one_open_per_unit
CREATE UNIQUE INDEX uq_pos_cash_registers_one_open_per_unit ON public.pos_cash_registers USING btree (tenant_id, company_id, business_unit_id) WHERE ((business_unit_id IS NOT NULL) AND (status = 'aberto'::text) AND (closed_at IS NULL) AND (deleted_at IS NULL));

-- INDEX: public.uq_pos_finalize_idempotency_scope_key_legacy
CREATE UNIQUE INDEX uq_pos_finalize_idempotency_scope_key_legacy ON public.pos_finalize_idempotency USING btree (tenant_id, company_id, idempotency_key) WHERE (business_unit_id IS NULL);

-- INDEX: public.uq_pos_finalize_idempotency_scope_key_unit
CREATE UNIQUE INDEX uq_pos_finalize_idempotency_scope_key_unit ON public.pos_finalize_idempotency USING btree (tenant_id, company_id, business_unit_id, idempotency_key) WHERE (business_unit_id IS NOT NULL);

-- INDEX: public.uq_pos_finance_ledger_effect_payment
CREATE UNIQUE INDEX uq_pos_finance_ledger_effect_payment ON public.pos_finance_ledger_entries USING btree (tenant_id, company_id, effect_key, payment_index);

-- INDEX: public.uq_pos_sale_integration_outbox_effect_key
CREATE UNIQUE INDEX uq_pos_sale_integration_outbox_effect_key ON public.pos_sale_integration_outbox USING btree (effect_key) WHERE (effect_key IS NOT NULL);

-- INDEX: public.uq_privacy_erasure_pending
CREATE UNIQUE INDEX uq_privacy_erasure_pending ON public.privacy_erasure_requests USING btree (user_id, tenant_id) WHERE (status = 'pending_review'::text);

-- INDEX: public.uq_sofia_conversation_log_message_direction_active
CREATE UNIQUE INDEX uq_sofia_conversation_log_message_direction_active ON public.sofia_conversation_log USING btree (message_id, direction) WHERE (deleted_at IS NULL);

-- INDEX: public.uq_sofia_forget_idempotency_scope_key
CREATE UNIQUE INDEX uq_sofia_forget_idempotency_scope_key ON public.sofia_forget_idempotency_records USING btree (tenant_id, user_id, scope, target_type, target_id, idempotency_key_hash);

-- INDEX: public.uq_sofia_human_queue_message_active
CREATE UNIQUE INDEX uq_sofia_human_queue_message_active ON public.sofia_human_queue USING btree (message_id) WHERE (deleted_at IS NULL);

-- INDEX: public.uq_subscription_items_stripe_item_id
CREATE UNIQUE INDEX uq_subscription_items_stripe_item_id ON public.subscription_items USING btree (stripe_subscription_item_id) WHERE (stripe_subscription_item_id IS NOT NULL);

-- INDEX: public.uq_subscriptions_stripe_subscription_id
CREATE UNIQUE INDEX uq_subscriptions_stripe_subscription_id ON public.subscriptions USING btree (stripe_subscription_id) WHERE (stripe_subscription_id IS NOT NULL);

-- INDEX: public.uq_tenant_memberships_tenant_user
CREATE UNIQUE INDEX uq_tenant_memberships_tenant_user ON public.tenant_memberships USING btree (tenant_id, user_id);

-- INDEX: public.uq_tenants_slug
CREATE UNIQUE INDEX uq_tenants_slug ON public.tenants USING btree (slug);

-- INDEX: public.uq_usage_counters_scope_period_feature
CREATE UNIQUE INDEX uq_usage_counters_scope_period_feature ON public.usage_counters USING btree (tenant_id, company_id, feature_key, period_start, period_end) WHERE (deleted_at IS NULL);

-- INDEX: public.uq_user_credentials_user_id
CREATE UNIQUE INDEX uq_user_credentials_user_id ON public.user_credentials USING btree (user_id);

-- INDEX: public.uq_webhook_events_stripe_event_id
CREATE UNIQUE INDEX uq_webhook_events_stripe_event_id ON public.webhook_events USING btree (stripe_event_id);

-- INDEX: public.uq_workspace_finance_catalog_name
CREATE UNIQUE INDEX uq_workspace_finance_catalog_name ON public.workspace_records USING btree (tenant_id, company_id, resource, lower(btrim((data ->> 'name'::text)))) WHERE ((deleted_at IS NULL) AND (resource = ANY (ARRAY['finance-categories'::text, 'finance-cost-centers'::text])));

-- INDEX: public.uq_workspace_health_score_settings
CREATE UNIQUE INDEX uq_workspace_health_score_settings ON public.workspace_records USING btree (tenant_id, company_id, resource) WHERE ((deleted_at IS NULL) AND (resource = 'health-score-settings'::text));

-- INDEX: public.uq_workspace_module_state
CREATE UNIQUE INDEX uq_workspace_module_state ON public.workspace_records USING btree (tenant_id, company_id, ((data ->> 'moduleId'::text))) WHERE ((resource = 'modules'::text) AND (deleted_at IS NULL) AND ((data ->> 'recordType'::text) = 'module_state'::text));

-- INDEX: public.uq_workspace_pos_idempotency_key
CREATE UNIQUE INDEX uq_workspace_pos_idempotency_key ON public.workspace_records USING btree (tenant_id, company_id, resource, ((data ->> 'idempotencyKey'::text))) WHERE ((deleted_at IS NULL) AND (resource = ANY (ARRAY['pos-suspended-sales'::text, 'pos-quotes'::text, 'pos-returns'::text, 'pos-commissions'::text])) AND ((data ->> 'idempotencyKey'::text) IS NOT NULL));

-- INDEX: public.uq_workspace_pos_single_sale_effect
CREATE UNIQUE INDEX uq_workspace_pos_single_sale_effect ON public.workspace_records USING btree (tenant_id, company_id, resource, ((data ->> 'saleId'::text))) WHERE ((deleted_at IS NULL) AND (resource = ANY (ARRAY['pos-returns'::text, 'pos-commissions'::text])) AND ((data ->> 'saleId'::text) IS NOT NULL));

-- INDEX: public.uq_workspace_product_sku
CREATE UNIQUE INDEX uq_workspace_product_sku ON public.workspace_records USING btree (tenant_id, company_id, lower((data ->> 'sku'::text))) WHERE ((resource = 'products'::text) AND (deleted_at IS NULL) AND (NULLIF(TRIM(BOTH FROM (data ->> 'sku'::text)), ''::text) IS NOT NULL));

-- INDEX: public.uq_workspace_records_scope_resource_id_active
CREATE UNIQUE INDEX uq_workspace_records_scope_resource_id_active ON public.workspace_records USING btree (tenant_id, company_id, resource, id) WHERE (deleted_at IS NULL);

-- INDEX: public.uq_workspaces_tenant_company_active
CREATE UNIQUE INDEX uq_workspaces_tenant_company_active ON public.workspaces USING btree (tenant_id, company_id) WHERE (deleted_at IS NULL);

-- INDEX: public.uq_workspaces_tenant_slug_active
CREATE UNIQUE INDEX uq_workspaces_tenant_slug_active ON public.workspaces USING btree (tenant_id, slug) WHERE (deleted_at IS NULL);

-- TRIGGER: public.agent_execution_audit trg_agent_execution_scope
CREATE TRIGGER trg_agent_execution_scope BEFORE INSERT OR UPDATE ON public.agent_execution_audit FOR EACH ROW EXECUTE FUNCTION public.enforce_agent_execution_scope();

-- TRIGGER: public.agent_tool_grants trg_agent_tool_grant_scope
CREATE TRIGGER trg_agent_tool_grant_scope BEFORE INSERT OR UPDATE ON public.agent_tool_grants FOR EACH ROW EXECUTE FUNCTION public.enforce_agent_tool_agent_scope();

-- TRIGGER: public.agent_tool_operations trg_agent_tool_operation_scope
CREATE TRIGGER trg_agent_tool_operation_scope BEFORE INSERT OR UPDATE ON public.agent_tool_operations FOR EACH ROW EXECUTE FUNCTION public.enforce_agent_tool_agent_scope();

-- TRIGGER: public.company_settings trg_audit_fiscal_provider_preference
CREATE TRIGGER trg_audit_fiscal_provider_preference AFTER INSERT OR UPDATE ON public.company_settings FOR EACH ROW EXECUTE FUNCTION public.audit_fiscal_provider_preference();

-- TRIGGER: public.company_settings trg_audit_whatsapp_channel_preference
CREATE TRIGGER trg_audit_whatsapp_channel_preference AFTER INSERT OR UPDATE ON public.company_settings FOR EACH ROW EXECUTE FUNCTION public.audit_whatsapp_channel_preference();

-- TRIGGER: public.business_units trg_business_units_company_scope
CREATE TRIGGER trg_business_units_company_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id ON public.business_units FOR EACH ROW EXECUTE FUNCTION public.enforce_business_unit_company_scope();

-- TRIGGER: public.developer_api_key_audit_events trg_developer_api_key_audit_scope
CREATE TRIGGER trg_developer_api_key_audit_scope BEFORE INSERT OR UPDATE ON public.developer_api_key_audit_events FOR EACH ROW EXECUTE FUNCTION public.enforce_developer_api_key_audit_scope_match();

-- TRIGGER: public.document_audit_events trg_document_audit_scope
CREATE TRIGGER trg_document_audit_scope BEFORE INSERT OR UPDATE ON public.document_audit_events FOR EACH ROW EXECUTE FUNCTION public.enforce_document_audit_scope_match();

-- TRIGGER: public.document_shares trg_document_share_scope
CREATE TRIGGER trg_document_share_scope BEFORE INSERT OR UPDATE ON public.document_shares FOR EACH ROW EXECUTE FUNCTION public.enforce_document_share_scope_match();

-- TRIGGER: public.document_upload_sessions trg_document_upload_completion_scope
CREATE CONSTRAINT TRIGGER trg_document_upload_completion_scope AFTER INSERT OR UPDATE ON public.document_upload_sessions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.enforce_document_completion_scope_match();

-- TRIGGER: public.email_delivery_operations trg_email_delivery_operation_scope
CREATE TRIGGER trg_email_delivery_operation_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id ON public.email_delivery_operations FOR EACH ROW EXECUTE FUNCTION public.enforce_email_delivery_operation_scope();

-- TRIGGER: public.evolution_tenant_instances trg_evolution_tenant_company_scope
CREATE TRIGGER trg_evolution_tenant_company_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id ON public.evolution_tenant_instances FOR EACH ROW EXECUTE FUNCTION public.enforce_evolution_tenant_company_scope();

-- TRIGGER: public.external_identity_audit_events trg_external_audit_scope
CREATE TRIGGER trg_external_audit_scope BEFORE INSERT OR UPDATE ON public.external_identity_audit_events FOR EACH ROW EXECUTE FUNCTION public.enforce_external_identity_scope_match();

-- TRIGGER: public.external_access_grants trg_external_grant_scope
CREATE TRIGGER trg_external_grant_scope BEFORE INSERT OR UPDATE ON public.external_access_grants FOR EACH ROW EXECUTE FUNCTION public.enforce_external_identity_scope_match();

-- TRIGGER: public.external_sessions trg_external_session_scope
CREATE TRIGGER trg_external_session_scope BEFORE INSERT OR UPDATE ON public.external_sessions FOR EACH ROW EXECUTE FUNCTION public.enforce_external_identity_scope_match();

-- TRIGGER: public.fiscal_audit_events trg_fiscal_audit_scope
CREATE TRIGGER trg_fiscal_audit_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id, document_id ON public.fiscal_audit_events FOR EACH ROW EXECUTE FUNCTION public.enforce_fiscal_audit_scope();

-- TRIGGER: public.fiscal_documents trg_fiscal_document_scope
CREATE TRIGGER trg_fiscal_document_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id ON public.fiscal_documents FOR EACH ROW EXECUTE FUNCTION public.enforce_integration_tenant_company_scope();

-- TRIGGER: public.inbox_messages trg_inbox_message_media_asset
CREATE TRIGGER trg_inbox_message_media_asset BEFORE INSERT OR UPDATE OF tenant_id, company_id, direction, kind, media_asset_id ON public.inbox_messages FOR EACH ROW EXECUTE FUNCTION dz23_private.enforce_inbox_message_media_asset();

-- TRIGGER: public.integration_connection_audit_events trg_integration_audit_connection_scope
CREATE TRIGGER trg_integration_audit_connection_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id, provider_id, connection_id ON public.integration_connection_audit_events FOR EACH ROW EXECUTE FUNCTION public.enforce_integration_audit_connection_scope();

-- TRIGGER: public.integration_connection_audit_events trg_integration_audit_scope
CREATE TRIGGER trg_integration_audit_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id ON public.integration_connection_audit_events FOR EACH ROW EXECUTE FUNCTION public.enforce_integration_tenant_company_scope();

-- TRIGGER: public.integration_connections trg_integration_connection_scope
CREATE TRIGGER trg_integration_connection_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id ON public.integration_connections FOR EACH ROW EXECUTE FUNCTION public.enforce_integration_tenant_company_scope();

-- TRIGGER: public.integration_oauth_audit_events trg_integration_oauth_audit_scope
CREATE TRIGGER trg_integration_oauth_audit_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id ON public.integration_oauth_audit_events FOR EACH ROW EXECUTE FUNCTION public.enforce_integration_tenant_company_scope();

-- TRIGGER: public.integration_oauth_grants trg_integration_oauth_grant_scope
CREATE TRIGGER trg_integration_oauth_grant_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id ON public.integration_oauth_grants FOR EACH ROW EXECUTE FUNCTION public.enforce_integration_tenant_company_scope();

-- TRIGGER: public.integration_oauth_states trg_integration_oauth_state_scope
CREATE TRIGGER trg_integration_oauth_state_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id ON public.integration_oauth_states FOR EACH ROW EXECUTE FUNCTION public.enforce_integration_tenant_company_scope();

-- TRIGGER: public.mobile_push_tokens trg_mobile_push_token_scope
CREATE TRIGGER trg_mobile_push_token_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id ON public.mobile_push_tokens FOR EACH ROW EXECUTE FUNCTION public.enforce_integration_tenant_company_scope();

-- TRIGGER: public.observability_audit_events trg_observability_audit_scope
CREATE TRIGGER trg_observability_audit_scope BEFORE INSERT OR UPDATE ON public.observability_audit_events FOR EACH ROW EXECUTE FUNCTION public.enforce_observability_audit_scope_match();

-- TRIGGER: public.observability_integration_audit_events trg_observability_integration_audit_scope
CREATE TRIGGER trg_observability_integration_audit_scope BEFORE INSERT OR UPDATE ON public.observability_integration_audit_events FOR EACH ROW EXECUTE FUNCTION public.enforce_observability_integration_audit_scope_match();

-- TRIGGER: public.operational_onboarding_audit_events trg_operational_onboarding_audit_append_only
CREATE TRIGGER trg_operational_onboarding_audit_append_only BEFORE DELETE OR UPDATE ON public.operational_onboarding_audit_events FOR EACH ROW EXECUTE FUNCTION public.prevent_operational_onboarding_audit_mutation();

-- TRIGGER: public.operational_onboarding_audit_events trg_operational_onboarding_audit_scope
CREATE TRIGGER trg_operational_onboarding_audit_scope BEFORE INSERT OR UPDATE ON public.operational_onboarding_audit_events FOR EACH ROW EXECUTE FUNCTION public.enforce_operational_onboarding_audit_scope();

-- TRIGGER: public.workspace_records trg_product_stock_ledger
CREATE CONSTRAINT TRIGGER trg_product_stock_ledger AFTER INSERT OR UPDATE OF data ON public.workspace_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.enforce_product_stock_ledger();

-- TRIGGER: public.provider_webhook_evidence trg_provider_webhook_evidence_immutable
CREATE TRIGGER trg_provider_webhook_evidence_immutable BEFORE DELETE OR UPDATE ON public.provider_webhook_evidence FOR EACH ROW EXECUTE FUNCTION public.prevent_provider_webhook_evidence_mutation();

-- TRIGGER: public.push_subscriptions trg_push_subscription_scope
CREATE TRIGGER trg_push_subscription_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id ON public.push_subscriptions FOR EACH ROW EXECUTE FUNCTION public.enforce_integration_tenant_company_scope();

-- TRIGGER: public.secret_rotation_attestations trg_secret_rotation_attestations_immutable
CREATE TRIGGER trg_secret_rotation_attestations_immutable BEFORE DELETE OR UPDATE ON public.secret_rotation_attestations FOR EACH ROW EXECUTE FUNCTION public.prevent_secret_rotation_attestation_mutation();

-- TRIGGER: public.secret_rotation_provider_verification_components trg_secret_rotation_provider_verification_components_immutable
CREATE TRIGGER trg_secret_rotation_provider_verification_components_immutable BEFORE DELETE OR UPDATE ON public.secret_rotation_provider_verification_components FOR EACH ROW EXECUTE FUNCTION public.prevent_secret_rotation_provider_verification_mutation();

-- TRIGGER: public.secret_rotation_provider_verifications trg_secret_rotation_provider_verifications_complete
CREATE CONSTRAINT TRIGGER trg_secret_rotation_provider_verifications_complete AFTER INSERT ON public.secret_rotation_provider_verifications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.validate_secret_rotation_provider_verification_complete();

-- TRIGGER: public.secret_rotation_provider_verifications trg_secret_rotation_provider_verifications_immutable
CREATE TRIGGER trg_secret_rotation_provider_verifications_immutable BEFORE DELETE OR UPDATE ON public.secret_rotation_provider_verifications FOR EACH ROW EXECUTE FUNCTION public.prevent_secret_rotation_provider_verification_mutation();

-- TRIGGER: public.secret_rotation_provider_verifications trg_secret_rotation_provider_verifications_timeline
CREATE TRIGGER trg_secret_rotation_provider_verifications_timeline BEFORE INSERT ON public.secret_rotation_provider_verifications FOR EACH ROW EXECUTE FUNCTION public.validate_secret_rotation_provider_verification_timeline();

-- TRIGGER: public.subscriptions trg_subscription_customer_scope
CREATE TRIGGER trg_subscription_customer_scope BEFORE INSERT OR UPDATE ON public.subscriptions FOR EACH ROW EXECUTE FUNCTION public.enforce_subscription_customer_scope();

-- TRIGGER: public.tenant_asset_audit_events trg_tenant_asset_audit_scope
CREATE TRIGGER trg_tenant_asset_audit_scope BEFORE INSERT OR UPDATE ON public.tenant_asset_audit_events FOR EACH ROW EXECUTE FUNCTION public.enforce_tenant_asset_audit_scope_match();

-- TRIGGER: public.tenant_branding_audit_events trg_tenant_branding_audit_scope
CREATE TRIGGER trg_tenant_branding_audit_scope BEFORE INSERT OR UPDATE ON public.tenant_branding_audit_events FOR EACH ROW EXECUTE FUNCTION public.enforce_tenant_branding_audit_scope_match();

-- TRIGGER: public.tenant_branding trg_tenant_branding_scope
CREATE TRIGGER trg_tenant_branding_scope BEFORE INSERT OR UPDATE ON public.tenant_branding FOR EACH ROW EXECUTE FUNCTION public.enforce_tenant_branding_scope_match();

-- TRIGGER: public.tenant_documents trg_tenant_document_scope
CREATE TRIGGER trg_tenant_document_scope BEFORE INSERT OR UPDATE ON public.tenant_documents FOR EACH ROW EXECUTE FUNCTION public.enforce_tenant_document_scope_match();

-- TRIGGER: public.workspace_records trg_workspace_activity
CREATE TRIGGER trg_workspace_activity AFTER INSERT OR DELETE OR UPDATE ON public.workspace_records FOR EACH ROW EXECUTE FUNCTION public.record_workspace_activity();

-- FK CONSTRAINT: public.channel_routing channel_routing_company_id_fkey
ALTER TABLE ONLY public.channel_routing
    ADD CONSTRAINT channel_routing_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

-- FK CONSTRAINT: public.channel_routing channel_routing_tenant_id_fkey
ALTER TABLE ONLY public.channel_routing
    ADD CONSTRAINT channel_routing_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

-- FK CONSTRAINT: public.document_shares document_shares_document_id_fkey
ALTER TABLE ONLY public.document_shares
    ADD CONSTRAINT document_shares_document_id_fkey FOREIGN KEY (document_id) REFERENCES public.tenant_documents(id);

-- FK CONSTRAINT: public.email_delivery_operations email_delivery_operations_company_id_fkey
ALTER TABLE ONLY public.email_delivery_operations
    ADD CONSTRAINT email_delivery_operations_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.email_delivery_operations email_delivery_operations_tenant_id_fkey
ALTER TABLE ONLY public.email_delivery_operations
    ADD CONSTRAINT email_delivery_operations_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.evolution_tenant_instances evolution_tenant_instances_company_id_fkey
ALTER TABLE ONLY public.evolution_tenant_instances
    ADD CONSTRAINT evolution_tenant_instances_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

-- FK CONSTRAINT: public.evolution_tenant_instances evolution_tenant_instances_tenant_id_fkey
ALTER TABLE ONLY public.evolution_tenant_instances
    ADD CONSTRAINT evolution_tenant_instances_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

-- FK CONSTRAINT: public.external_access_grants external_access_grants_identity_id_fkey
ALTER TABLE ONLY public.external_access_grants
    ADD CONSTRAINT external_access_grants_identity_id_fkey FOREIGN KEY (identity_id) REFERENCES public.external_identities(id);

-- FK CONSTRAINT: public.external_identity_audit_events external_identity_audit_events_identity_id_fkey
ALTER TABLE ONLY public.external_identity_audit_events
    ADD CONSTRAINT external_identity_audit_events_identity_id_fkey FOREIGN KEY (identity_id) REFERENCES public.external_identities(id);

-- FK CONSTRAINT: public.external_sessions external_sessions_identity_id_fkey
ALTER TABLE ONLY public.external_sessions
    ADD CONSTRAINT external_sessions_identity_id_fkey FOREIGN KEY (identity_id) REFERENCES public.external_identities(id);

-- FK CONSTRAINT: public.fiscal_audit_events fiscal_audit_events_company_id_fkey
ALTER TABLE ONLY public.fiscal_audit_events
    ADD CONSTRAINT fiscal_audit_events_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

-- FK CONSTRAINT: public.fiscal_audit_events fiscal_audit_events_document_id_fkey
ALTER TABLE ONLY public.fiscal_audit_events
    ADD CONSTRAINT fiscal_audit_events_document_id_fkey FOREIGN KEY (document_id) REFERENCES public.fiscal_documents(id) ON DELETE SET NULL;

-- FK CONSTRAINT: public.fiscal_audit_events fiscal_audit_events_tenant_id_fkey
ALTER TABLE ONLY public.fiscal_audit_events
    ADD CONSTRAINT fiscal_audit_events_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

-- FK CONSTRAINT: public.fiscal_documents fiscal_documents_company_id_fkey
ALTER TABLE ONLY public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

-- FK CONSTRAINT: public.fiscal_documents fiscal_documents_tenant_id_fkey
ALTER TABLE ONLY public.fiscal_documents
    ADD CONSTRAINT fiscal_documents_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

-- FK CONSTRAINT: public.business_unit_memberships fk_business_unit_memberships_company_member
ALTER TABLE ONLY public.business_unit_memberships
    ADD CONSTRAINT fk_business_unit_memberships_company_member FOREIGN KEY (tenant_id, company_id, user_id) REFERENCES public.company_memberships(tenant_id, company_id, user_id) ON DELETE CASCADE;

-- FK CONSTRAINT: public.business_unit_memberships fk_business_unit_memberships_unit
ALTER TABLE ONLY public.business_unit_memberships
    ADD CONSTRAINT fk_business_unit_memberships_unit FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units(tenant_id, company_id, id) ON DELETE CASCADE;

-- FK CONSTRAINT: public.fiscal_received_product_imports fk_fiscal_received_product_imports_business_unit
ALTER TABLE ONLY public.fiscal_received_product_imports
    ADD CONSTRAINT fk_fiscal_received_product_imports_business_unit FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units(tenant_id, company_id, id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.inventory_stock_balances fk_inventory_stock_balances_business_unit
ALTER TABLE ONLY public.inventory_stock_balances
    ADD CONSTRAINT fk_inventory_stock_balances_business_unit FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units(tenant_id, company_id, id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.inventory_stock_movements fk_inventory_stock_movements_business_unit
ALTER TABLE ONLY public.inventory_stock_movements
    ADD CONSTRAINT fk_inventory_stock_movements_business_unit FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units(tenant_id, company_id, id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.google_auth_identities google_auth_identities_user_id_fkey
ALTER TABLE ONLY public.google_auth_identities
    ADD CONSTRAINT google_auth_identities_user_id_fkey FOREIGN KEY (user_id) REFERENCES dz23_api.users(id) ON DELETE CASCADE;

-- FK CONSTRAINT: public.inbox_audit_events inbox_audit_events_tenant_id_company_id_conversation_id_fkey
ALTER TABLE ONLY public.inbox_audit_events
    ADD CONSTRAINT inbox_audit_events_tenant_id_company_id_conversation_id_fkey FOREIGN KEY (tenant_id, company_id, conversation_id) REFERENCES public.inbox_conversations(tenant_id, company_id, id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.inbox_business_hours inbox_business_hours_tenant_id_company_id_queue_id_fkey
ALTER TABLE ONLY public.inbox_business_hours
    ADD CONSTRAINT inbox_business_hours_tenant_id_company_id_queue_id_fkey FOREIGN KEY (tenant_id, company_id, queue_id) REFERENCES public.inbox_queues(tenant_id, company_id, id) ON DELETE CASCADE;

-- FK CONSTRAINT: public.inbox_channel_outbox inbox_channel_outbox_tenant_id_company_id_message_id_fkey
ALTER TABLE ONLY public.inbox_channel_outbox
    ADD CONSTRAINT inbox_channel_outbox_tenant_id_company_id_message_id_fkey FOREIGN KEY (tenant_id, company_id, message_id) REFERENCES public.inbox_messages(tenant_id, company_id, id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.inbox_conversation_labels inbox_conversation_labels_tenant_id_company_id_conversatio_fkey
ALTER TABLE ONLY public.inbox_conversation_labels
    ADD CONSTRAINT inbox_conversation_labels_tenant_id_company_id_conversatio_fkey FOREIGN KEY (tenant_id, company_id, conversation_id) REFERENCES public.inbox_conversations(tenant_id, company_id, id) ON DELETE CASCADE;

-- FK CONSTRAINT: public.inbox_conversation_labels inbox_conversation_labels_tenant_id_company_id_label_id_fkey
ALTER TABLE ONLY public.inbox_conversation_labels
    ADD CONSTRAINT inbox_conversation_labels_tenant_id_company_id_label_id_fkey FOREIGN KEY (tenant_id, company_id, label_id) REFERENCES public.inbox_labels(tenant_id, company_id, id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.inbox_conversations inbox_conversations_contact_scope_fk
ALTER TABLE ONLY public.inbox_conversations
    ADD CONSTRAINT inbox_conversations_contact_scope_fk FOREIGN KEY (tenant_id, company_id, contact_id) REFERENCES public.inbox_contacts(tenant_id, company_id, id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.inbox_conversations inbox_conversations_tenant_id_company_id_assignee_team_id_fkey
ALTER TABLE ONLY public.inbox_conversations
    ADD CONSTRAINT inbox_conversations_tenant_id_company_id_assignee_team_id_fkey FOREIGN KEY (tenant_id, company_id, assignee_team_id) REFERENCES public.inbox_teams(tenant_id, company_id, id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.inbox_conversations inbox_conversations_tenant_id_company_id_queue_id_fkey
ALTER TABLE ONLY public.inbox_conversations
    ADD CONSTRAINT inbox_conversations_tenant_id_company_id_queue_id_fkey FOREIGN KEY (tenant_id, company_id, queue_id) REFERENCES public.inbox_queues(tenant_id, company_id, id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.inbox_holidays inbox_holidays_tenant_id_company_id_queue_id_fkey
ALTER TABLE ONLY public.inbox_holidays
    ADD CONSTRAINT inbox_holidays_tenant_id_company_id_queue_id_fkey FOREIGN KEY (tenant_id, company_id, queue_id) REFERENCES public.inbox_queues(tenant_id, company_id, id) ON DELETE CASCADE;

-- FK CONSTRAINT: public.inbox_messages inbox_messages_media_asset_scope_fk
ALTER TABLE ONLY public.inbox_messages
    ADD CONSTRAINT inbox_messages_media_asset_scope_fk FOREIGN KEY (tenant_id, company_id, media_asset_id) REFERENCES public.tenant_assets(tenant_id, company_id, id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.inbox_messages inbox_messages_tenant_id_company_id_conversation_id_fkey
ALTER TABLE ONLY public.inbox_messages
    ADD CONSTRAINT inbox_messages_tenant_id_company_id_conversation_id_fkey FOREIGN KEY (tenant_id, company_id, conversation_id) REFERENCES public.inbox_conversations(tenant_id, company_id, id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.inbox_team_members inbox_team_members_tenant_id_company_id_team_id_fkey
ALTER TABLE ONLY public.inbox_team_members
    ADD CONSTRAINT inbox_team_members_tenant_id_company_id_team_id_fkey FOREIGN KEY (tenant_id, company_id, team_id) REFERENCES public.inbox_teams(tenant_id, company_id, id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.inbox_teams inbox_teams_tenant_id_company_id_queue_id_fkey
ALTER TABLE ONLY public.inbox_teams
    ADD CONSTRAINT inbox_teams_tenant_id_company_id_queue_id_fkey FOREIGN KEY (tenant_id, company_id, queue_id) REFERENCES public.inbox_queues(tenant_id, company_id, id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.integration_connection_audit_events integration_connection_audit_events_company_id_fkey
ALTER TABLE ONLY public.integration_connection_audit_events
    ADD CONSTRAINT integration_connection_audit_events_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

-- FK CONSTRAINT: public.integration_connection_audit_events integration_connection_audit_events_tenant_id_fkey
ALTER TABLE ONLY public.integration_connection_audit_events
    ADD CONSTRAINT integration_connection_audit_events_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

-- FK CONSTRAINT: public.integration_connections integration_connections_company_id_fkey
ALTER TABLE ONLY public.integration_connections
    ADD CONSTRAINT integration_connections_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

-- FK CONSTRAINT: public.integration_connections integration_connections_tenant_id_fkey
ALTER TABLE ONLY public.integration_connections
    ADD CONSTRAINT integration_connections_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

-- FK CONSTRAINT: public.integration_oauth_audit_events integration_oauth_audit_events_company_id_fkey
ALTER TABLE ONLY public.integration_oauth_audit_events
    ADD CONSTRAINT integration_oauth_audit_events_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

-- FK CONSTRAINT: public.integration_oauth_audit_events integration_oauth_audit_events_tenant_id_fkey
ALTER TABLE ONLY public.integration_oauth_audit_events
    ADD CONSTRAINT integration_oauth_audit_events_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

-- FK CONSTRAINT: public.integration_oauth_grants integration_oauth_grants_company_id_fkey
ALTER TABLE ONLY public.integration_oauth_grants
    ADD CONSTRAINT integration_oauth_grants_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

-- FK CONSTRAINT: public.integration_oauth_grants integration_oauth_grants_tenant_id_fkey
ALTER TABLE ONLY public.integration_oauth_grants
    ADD CONSTRAINT integration_oauth_grants_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

-- FK CONSTRAINT: public.integration_oauth_states integration_oauth_states_company_id_fkey
ALTER TABLE ONLY public.integration_oauth_states
    ADD CONSTRAINT integration_oauth_states_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

-- FK CONSTRAINT: public.integration_oauth_states integration_oauth_states_tenant_id_fkey
ALTER TABLE ONLY public.integration_oauth_states
    ADD CONSTRAINT integration_oauth_states_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

-- FK CONSTRAINT: public.inventory_stock_movements inventory_stock_movements_sale_id_fkey
ALTER TABLE ONLY public.inventory_stock_movements
    ADD CONSTRAINT inventory_stock_movements_sale_id_fkey FOREIGN KEY (sale_id) REFERENCES public.pos_sales(id);

-- FK CONSTRAINT: public.invoice_history invoice_history_subscription_id_fkey
ALTER TABLE ONLY public.invoice_history
    ADD CONSTRAINT invoice_history_subscription_id_fkey FOREIGN KEY (subscription_id) REFERENCES public.subscriptions(id);

-- FK CONSTRAINT: public.licenses licenses_subscription_id_fkey
ALTER TABLE ONLY public.licenses
    ADD CONSTRAINT licenses_subscription_id_fkey FOREIGN KEY (subscription_id) REFERENCES public.subscriptions(id);

-- FK CONSTRAINT: public.mobile_push_tokens mobile_push_tokens_company_id_fkey
ALTER TABLE ONLY public.mobile_push_tokens
    ADD CONSTRAINT mobile_push_tokens_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

-- FK CONSTRAINT: public.mobile_push_tokens mobile_push_tokens_tenant_id_fkey
ALTER TABLE ONLY public.mobile_push_tokens
    ADD CONSTRAINT mobile_push_tokens_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

-- FK CONSTRAINT: public.observability_audit_events observability_audit_events_incident_id_fkey
ALTER TABLE ONLY public.observability_audit_events
    ADD CONSTRAINT observability_audit_events_incident_id_fkey FOREIGN KEY (incident_id) REFERENCES public.observability_incidents(id) ON DELETE RESTRICT;

-- FK CONSTRAINT: public.operational_onboarding_audit_events operational_onboarding_audit_events_onboarding_request_id_fkey
ALTER TABLE ONLY public.operational_onboarding_audit_events
    ADD CONSTRAINT operational_onboarding_audit_events_onboarding_request_id_fkey FOREIGN KEY (onboarding_request_id) REFERENCES public.billing_onboarding_requests(id);

-- FK CONSTRAINT: public.passkey_challenges passkey_challenges_user_id_fkey
ALTER TABLE ONLY public.passkey_challenges
    ADD CONSTRAINT passkey_challenges_user_id_fkey FOREIGN KEY (user_id) REFERENCES dz23_api.users(id) ON DELETE CASCADE;

-- FK CONSTRAINT: public.payment_attempts payment_attempts_subscription_id_fkey
ALTER TABLE ONLY public.payment_attempts
    ADD CONSTRAINT payment_attempts_subscription_id_fkey FOREIGN KEY (subscription_id) REFERENCES public.subscriptions(id);

-- FK CONSTRAINT: public.plan_features plan_features_plan_id_fkey
ALTER TABLE ONLY public.plan_features
    ADD CONSTRAINT plan_features_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.plans(id);

-- FK CONSTRAINT: public.pos_cash_movements pos_cash_movements_register_id_fkey
ALTER TABLE ONLY public.pos_cash_movements
    ADD CONSTRAINT pos_cash_movements_register_id_fkey FOREIGN KEY (register_id) REFERENCES public.pos_cash_registers(id);

-- FK CONSTRAINT: public.pos_cash_movements pos_cash_movements_sale_id_fkey
ALTER TABLE ONLY public.pos_cash_movements
    ADD CONSTRAINT pos_cash_movements_sale_id_fkey FOREIGN KEY (sale_id) REFERENCES public.pos_sales(id);

-- FK CONSTRAINT: public.pos_finalize_idempotency pos_finalize_idempotency_sale_id_fkey
ALTER TABLE ONLY public.pos_finalize_idempotency
    ADD CONSTRAINT pos_finalize_idempotency_sale_id_fkey FOREIGN KEY (sale_id) REFERENCES public.pos_sales(id);

-- FK CONSTRAINT: public.pos_finance_ledger_entries pos_finance_ledger_entries_original_entry_id_fkey
ALTER TABLE ONLY public.pos_finance_ledger_entries
    ADD CONSTRAINT pos_finance_ledger_entries_original_entry_id_fkey FOREIGN KEY (original_entry_id) REFERENCES public.pos_finance_ledger_entries(id);

-- FK CONSTRAINT: public.pos_finance_ledger_entries pos_finance_ledger_entries_sale_id_fkey
ALTER TABLE ONLY public.pos_finance_ledger_entries
    ADD CONSTRAINT pos_finance_ledger_entries_sale_id_fkey FOREIGN KEY (sale_id) REFERENCES public.pos_sales(id);

-- FK CONSTRAINT: public.pos_finance_ledger_entries pos_finance_ledger_entries_workspace_record_id_fkey
ALTER TABLE ONLY public.pos_finance_ledger_entries
    ADD CONSTRAINT pos_finance_ledger_entries_workspace_record_id_fkey FOREIGN KEY (workspace_record_id) REFERENCES public.workspace_records(id);

-- FK CONSTRAINT: public.pos_sale_integration_outbox pos_sale_integration_outbox_sale_id_fkey
ALTER TABLE ONLY public.pos_sale_integration_outbox
    ADD CONSTRAINT pos_sale_integration_outbox_sale_id_fkey FOREIGN KEY (sale_id) REFERENCES public.pos_sales(id);

-- FK CONSTRAINT: public.pos_sale_items pos_sale_items_sale_id_fkey
ALTER TABLE ONLY public.pos_sale_items
    ADD CONSTRAINT pos_sale_items_sale_id_fkey FOREIGN KEY (sale_id) REFERENCES public.pos_sales(id);

-- FK CONSTRAINT: public.pos_sale_payments pos_sale_payments_sale_id_fkey
ALTER TABLE ONLY public.pos_sale_payments
    ADD CONSTRAINT pos_sale_payments_sale_id_fkey FOREIGN KEY (sale_id) REFERENCES public.pos_sales(id);

-- FK CONSTRAINT: public.pos_sales pos_sales_register_id_fkey
ALTER TABLE ONLY public.pos_sales
    ADD CONSTRAINT pos_sales_register_id_fkey FOREIGN KEY (register_id) REFERENCES public.pos_cash_registers(id);

-- FK CONSTRAINT: public.privacy_audit_events privacy_audit_events_user_id_fkey
ALTER TABLE ONLY public.privacy_audit_events
    ADD CONSTRAINT privacy_audit_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES dz23_api.users(id) ON DELETE CASCADE;

-- FK CONSTRAINT: public.privacy_erasure_requests privacy_erasure_requests_user_id_fkey
ALTER TABLE ONLY public.privacy_erasure_requests
    ADD CONSTRAINT privacy_erasure_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES dz23_api.users(id) ON DELETE CASCADE;

-- FK CONSTRAINT: public.push_subscriptions push_subscriptions_company_id_fkey
ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

-- FK CONSTRAINT: public.push_subscriptions push_subscriptions_tenant_id_fkey
ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

-- FK CONSTRAINT: public.secret_rotation_provider_verification_components secret_rotation_provider_verification_comp_verification_id_fkey
ALTER TABLE ONLY public.secret_rotation_provider_verification_components
    ADD CONSTRAINT secret_rotation_provider_verification_comp_verification_id_fkey FOREIGN KEY (verification_id) REFERENCES public.secret_rotation_provider_verifications(id);

-- FK CONSTRAINT: public.secret_rotation_provider_verifications secret_rotation_provider_verifications_attestation_id_fkey
ALTER TABLE ONLY public.secret_rotation_provider_verifications
    ADD CONSTRAINT secret_rotation_provider_verifications_attestation_id_fkey FOREIGN KEY (attestation_id) REFERENCES public.secret_rotation_attestations(id);

-- FK CONSTRAINT: public.sofia_conversation_log sofia_conversation_log_company_id_fkey
ALTER TABLE ONLY public.sofia_conversation_log
    ADD CONSTRAINT sofia_conversation_log_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

-- FK CONSTRAINT: public.sofia_conversation_log sofia_conversation_log_tenant_id_fkey
ALTER TABLE ONLY public.sofia_conversation_log
    ADD CONSTRAINT sofia_conversation_log_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

-- FK CONSTRAINT: public.sofia_human_queue sofia_human_queue_company_id_fkey
ALTER TABLE ONLY public.sofia_human_queue
    ADD CONSTRAINT sofia_human_queue_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);

-- FK CONSTRAINT: public.sofia_human_queue sofia_human_queue_tenant_id_fkey
ALTER TABLE ONLY public.sofia_human_queue
    ADD CONSTRAINT sofia_human_queue_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);

-- FK CONSTRAINT: public.subscription_audit subscription_audit_subscription_id_fkey
ALTER TABLE ONLY public.subscription_audit
    ADD CONSTRAINT subscription_audit_subscription_id_fkey FOREIGN KEY (subscription_id) REFERENCES public.subscriptions(id);

-- FK CONSTRAINT: public.subscription_items subscription_items_subscription_id_fkey
ALTER TABLE ONLY public.subscription_items
    ADD CONSTRAINT subscription_items_subscription_id_fkey FOREIGN KEY (subscription_id) REFERENCES public.subscriptions(id);

-- FK CONSTRAINT: public.subscriptions subscriptions_billing_customer_id_fkey
ALTER TABLE ONLY public.subscriptions
    ADD CONSTRAINT subscriptions_billing_customer_id_fkey FOREIGN KEY (billing_customer_id) REFERENCES public.billing_customers(id);

-- FK CONSTRAINT: public.subscriptions subscriptions_plan_id_fkey
ALTER TABLE ONLY public.subscriptions
    ADD CONSTRAINT subscriptions_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.plans(id);

-- FK CONSTRAINT: public.tenant_asset_audit_events tenant_asset_audit_events_asset_id_fkey
ALTER TABLE ONLY public.tenant_asset_audit_events
    ADD CONSTRAINT tenant_asset_audit_events_asset_id_fkey FOREIGN KEY (asset_id) REFERENCES public.tenant_assets(id);

-- FK CONSTRAINT: public.tenant_branding tenant_branding_logo_asset_id_fkey
ALTER TABLE ONLY public.tenant_branding
    ADD CONSTRAINT tenant_branding_logo_asset_id_fkey FOREIGN KEY (logo_asset_id) REFERENCES public.tenant_assets(id);

-- FK CONSTRAINT: public.tenant_documents tenant_documents_upload_session_id_fkey
ALTER TABLE ONLY public.tenant_documents
    ADD CONSTRAINT tenant_documents_upload_session_id_fkey FOREIGN KEY (upload_session_id) REFERENCES public.document_upload_sessions(id);

-- FK CONSTRAINT: public.user_passkeys user_passkeys_user_id_fkey
ALTER TABLE ONLY public.user_passkeys
    ADD CONSTRAINT user_passkeys_user_id_fkey FOREIGN KEY (user_id) REFERENCES dz23_api.users(id) ON DELETE CASCADE;

-- ROW SECURITY: public.apple_auth_identities
ALTER TABLE public.apple_auth_identities ENABLE ROW LEVEL SECURITY;

-- POLICY: public.apple_auth_identities apple_auth_identities_subject_insert
CREATE POLICY apple_auth_identities_subject_insert ON public.apple_auth_identities FOR INSERT TO dz23_app WITH CHECK ((subject = NULLIF(current_setting('dz23.federated_subject'::text, true), ''::text)));

-- POLICY: public.apple_auth_identities apple_auth_identities_subject_select
CREATE POLICY apple_auth_identities_subject_select ON public.apple_auth_identities FOR SELECT TO dz23_app USING ((subject = NULLIF(current_setting('dz23.federated_subject'::text, true), ''::text)));

-- POLICY: public.apple_auth_identities apple_auth_identities_subject_update
CREATE POLICY apple_auth_identities_subject_update ON public.apple_auth_identities FOR UPDATE TO dz23_app USING ((subject = NULLIF(current_setting('dz23.federated_subject'::text, true), ''::text))) WITH CHECK ((subject = NULLIF(current_setting('dz23.federated_subject'::text, true), ''::text)));

-- ROW SECURITY: public.auth_login_attempts
ALTER TABLE public.auth_login_attempts ENABLE ROW LEVEL SECURITY;

-- POLICY: public.auth_login_attempts auth_login_attempts_app_insert
CREATE POLICY auth_login_attempts_app_insert ON public.auth_login_attempts FOR INSERT TO dz23_app WITH CHECK ((email_hash = current_setting('dz23.login_email_hash'::text, true)));

-- POLICY: public.auth_login_attempts auth_login_attempts_app_select
CREATE POLICY auth_login_attempts_app_select ON public.auth_login_attempts FOR SELECT TO dz23_app USING ((email_hash = current_setting('dz23.login_email_hash'::text, true)));

-- POLICY: public.auth_login_attempts auth_login_attempts_migrator
CREATE POLICY auth_login_attempts_migrator ON public.auth_login_attempts TO dz23_migrator USING (true) WITH CHECK (true);

-- POLICY: public.auth_session_audit_events auth_session_audit_app_insert
CREATE POLICY auth_session_audit_app_insert ON public.auth_session_audit_events FOR INSERT TO dz23_app WITH CHECK ((((session_id IS NOT NULL) OR (user_id IS NOT NULL) OR (tenant_id IS NOT NULL)) AND ((session_id IS NULL) OR ((session_id)::text = current_setting('dz23.audit_session_id'::text, true))) AND ((user_id IS NULL) OR ((user_id)::text = current_setting('dz23.audit_user_id'::text, true))) AND ((tenant_id IS NULL) OR (tenant_id = current_setting('dz23.audit_tenant_id'::text, true))) AND (action = ANY (ARRAY['session_created'::text, 'session_validated'::text, 'session_expired'::text, 'session_revoked'::text, 'session_device_renamed'::text, 'session_revoke_all_requested'::text, 'refresh_requested'::text, 'refresh_rotated'::text, 'refresh_reused'::text, 'refresh_failed'::text, 'passkey_registered'::text, 'passkey_authenticated'::text, 'passkey_authentication_failed'::text, 'passkey_removed'::text])) AND (status = ANY (ARRAY['success'::text, 'failed'::text, 'denied'::text]))));

-- POLICY: public.auth_session_audit_events auth_session_audit_app_select
CREATE POLICY auth_session_audit_app_select ON public.auth_session_audit_events FOR SELECT TO dz23_app USING ((((session_id)::text = current_setting('dz23.audit_session_id'::text, true)) OR ((user_id)::text = current_setting('dz23.audit_user_id'::text, true)) OR (tenant_id = current_setting('dz23.audit_tenant_id'::text, true))));

-- ROW SECURITY: public.auth_session_audit_events
ALTER TABLE public.auth_session_audit_events ENABLE ROW LEVEL SECURITY;

-- POLICY: public.auth_session_audit_events auth_session_audit_migrator
CREATE POLICY auth_session_audit_migrator ON public.auth_session_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- ROW SECURITY: public.auth_sessions
ALTER TABLE public.auth_sessions ENABLE ROW LEVEL SECURITY;

-- POLICY: public.auth_sessions auth_sessions_app_insert
CREATE POLICY auth_sessions_app_insert ON public.auth_sessions FOR INSERT TO dz23_app WITH CHECK ((((user_id)::text = current_setting('dz23.session_user_id'::text, true)) AND (tenant_id = current_setting('dz23.session_tenant_id'::text, true)) AND (current_setting('dz23.session_tenant_id'::text, true) <> ''::text)));

-- POLICY: public.auth_sessions auth_sessions_app_select
CREATE POLICY auth_sessions_app_select ON public.auth_sessions FOR SELECT TO dz23_app USING ((((id)::text = current_setting('dz23.session_id'::text, true)) OR (((user_id)::text = current_setting('dz23.session_user_id'::text, true)) AND ((tenant_id = current_setting('dz23.session_tenant_id'::text, true)) OR ((current_setting('dz23.session_tenant_id'::text, true) = ''::text) AND (current_setting('dz23.session_id'::text, true) = ''::text))))));

-- POLICY: public.auth_sessions auth_sessions_app_update
CREATE POLICY auth_sessions_app_update ON public.auth_sessions FOR UPDATE TO dz23_app USING (((id)::text = current_setting('dz23.session_id'::text, true))) WITH CHECK (((id)::text = current_setting('dz23.session_id'::text, true)));

-- POLICY: public.auth_sessions auth_sessions_migrator
CREATE POLICY auth_sessions_migrator ON public.auth_sessions TO dz23_migrator USING (true) WITH CHECK (true);

-- ROW SECURITY: public.billing_customers
ALTER TABLE public.billing_customers ENABLE ROW LEVEL SECURITY;

-- POLICY: public.billing_customers billing_customers_scope
CREATE POLICY billing_customers_scope ON public.billing_customers USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.billing_events
ALTER TABLE public.billing_events ENABLE ROW LEVEL SECURITY;

-- POLICY: public.billing_events billing_events_company_scope
CREATE POLICY billing_events_company_scope ON public.billing_events USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- POLICY: public.billing_events billing_events_migrator
CREATE POLICY billing_events_migrator ON public.billing_events TO dz23_migrator USING (true) WITH CHECK (true);

-- ROW SECURITY: public.business_unit_memberships
ALTER TABLE public.business_unit_memberships ENABLE ROW LEVEL SECURITY;

-- POLICY: public.business_unit_memberships business_unit_memberships_scope
CREATE POLICY business_unit_memberships_scope ON public.business_unit_memberships USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.business_units
ALTER TABLE public.business_units ENABLE ROW LEVEL SECURITY;

-- POLICY: public.business_units business_units_scope
CREATE POLICY business_units_scope ON public.business_units USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.companies
ALTER TABLE public.companies ENABLE ROW LEVEL SECURITY;

-- POLICY: public.companies companies_app_insert
CREATE POLICY companies_app_insert ON public.companies FOR INSERT TO dz23_app WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND ((id)::text = current_setting('dz23.company_id'::text, true))));

-- POLICY: public.companies companies_app_read
CREATE POLICY companies_app_read ON public.companies FOR SELECT TO dz23_app USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND ((current_setting('dz23.company_id'::text, true) = ''::text) OR ((id)::text = current_setting('dz23.company_id'::text, true)))));

-- POLICY: public.companies companies_app_update
CREATE POLICY companies_app_update ON public.companies FOR UPDATE TO dz23_app USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND ((id)::text = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND ((id)::text = current_setting('dz23.company_id'::text, true))));

-- POLICY: public.companies companies_migrator
CREATE POLICY companies_migrator ON public.companies TO dz23_migrator USING (true) WITH CHECK (true);

-- ROW SECURITY: public.company_memberships
ALTER TABLE public.company_memberships ENABLE ROW LEVEL SECURITY;

-- POLICY: public.company_memberships company_memberships_app_insert
CREATE POLICY company_memberships_app_insert ON public.company_memberships FOR INSERT TO dz23_app WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND (current_setting('dz23.company_id'::text, true) <> ''::text)));

-- POLICY: public.company_memberships company_memberships_app_read
CREATE POLICY company_memberships_app_read ON public.company_memberships FOR SELECT TO dz23_app USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND ((current_setting('dz23.company_id'::text, true) = ''::text) OR (company_id = current_setting('dz23.company_id'::text, true)))));

-- POLICY: public.company_memberships company_memberships_app_update
CREATE POLICY company_memberships_app_update ON public.company_memberships FOR UPDATE TO dz23_app USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- POLICY: public.company_memberships company_memberships_migrator
CREATE POLICY company_memberships_migrator ON public.company_memberships TO dz23_migrator USING (true) WITH CHECK (true);

-- ROW SECURITY: public.deployment_plans
ALTER TABLE public.deployment_plans ENABLE ROW LEVEL SECURITY;

-- POLICY: public.deployment_plans deployment_plans_scope
CREATE POLICY deployment_plans_scope ON public.deployment_plans USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.email_delivery_operations
ALTER TABLE public.email_delivery_operations ENABLE ROW LEVEL SECURITY;

-- POLICY: public.email_delivery_operations email_delivery_operations_scope
CREATE POLICY email_delivery_operations_scope ON public.email_delivery_operations USING ((((tenant_id)::text = current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = current_setting('dz23.company_id'::text, true)))) WITH CHECK ((((tenant_id)::text = current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.feature_flags
ALTER TABLE public.feature_flags ENABLE ROW LEVEL SECURITY;

-- POLICY: public.feature_flags feature_flags_app_read
CREATE POLICY feature_flags_app_read ON public.feature_flags FOR SELECT TO dz23_app USING (((tenant_id = NULLIF(current_setting('dz23.tenant_id'::text, true), ''::text)) AND ((company_id IS NULL) OR (company_id = NULLIF(current_setting('dz23.company_id'::text, true), ''::text)))));

-- POLICY: public.feature_flags feature_flags_migrator
CREATE POLICY feature_flags_migrator ON public.feature_flags TO dz23_migrator USING (true) WITH CHECK (true);

-- ROW SECURITY: public.fiscal_received_product_imports
ALTER TABLE public.fiscal_received_product_imports ENABLE ROW LEVEL SECURITY;

-- POLICY: public.fiscal_received_product_imports fiscal_received_product_imports_scope
CREATE POLICY fiscal_received_product_imports_scope ON public.fiscal_received_product_imports USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[]))))));

-- ROW SECURITY: public.google_auth_identities
ALTER TABLE public.google_auth_identities ENABLE ROW LEVEL SECURITY;

-- POLICY: public.google_auth_identities google_auth_identities_subject_insert
CREATE POLICY google_auth_identities_subject_insert ON public.google_auth_identities FOR INSERT TO dz23_app WITH CHECK ((subject = NULLIF(current_setting('dz23.federated_subject'::text, true), ''::text)));

-- POLICY: public.google_auth_identities google_auth_identities_subject_select
CREATE POLICY google_auth_identities_subject_select ON public.google_auth_identities FOR SELECT TO dz23_app USING ((subject = NULLIF(current_setting('dz23.federated_subject'::text, true), ''::text)));

-- POLICY: public.google_auth_identities google_auth_identities_subject_update
CREATE POLICY google_auth_identities_subject_update ON public.google_auth_identities FOR UPDATE TO dz23_app USING ((subject = NULLIF(current_setting('dz23.federated_subject'::text, true), ''::text))) WITH CHECK ((subject = NULLIF(current_setting('dz23.federated_subject'::text, true), ''::text)));

-- ROW SECURITY: public.inbox_audit_events
ALTER TABLE public.inbox_audit_events ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_audit_events inbox_audit_events_scope
CREATE POLICY inbox_audit_events_scope ON public.inbox_audit_events USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_business_hours
ALTER TABLE public.inbox_business_hours ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_business_hours inbox_business_hours_scope
CREATE POLICY inbox_business_hours_scope ON public.inbox_business_hours USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_channel_delivery_events
ALTER TABLE public.inbox_channel_delivery_events ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_channel_delivery_events inbox_channel_delivery_events_scope
CREATE POLICY inbox_channel_delivery_events_scope ON public.inbox_channel_delivery_events USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_channel_events
ALTER TABLE public.inbox_channel_events ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_channel_events inbox_channel_events_scope
CREATE POLICY inbox_channel_events_scope ON public.inbox_channel_events USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_channel_health
ALTER TABLE public.inbox_channel_health ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_channel_health inbox_channel_health_scope
CREATE POLICY inbox_channel_health_scope ON public.inbox_channel_health USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_channel_outbox
ALTER TABLE public.inbox_channel_outbox ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_channel_outbox inbox_channel_outbox_scope
CREATE POLICY inbox_channel_outbox_scope ON public.inbox_channel_outbox USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_contacts
ALTER TABLE public.inbox_contacts ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_contacts inbox_contacts_scope
CREATE POLICY inbox_contacts_scope ON public.inbox_contacts USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_conversation_labels
ALTER TABLE public.inbox_conversation_labels ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_conversation_labels inbox_conversation_labels_scope
CREATE POLICY inbox_conversation_labels_scope ON public.inbox_conversation_labels USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_conversations
ALTER TABLE public.inbox_conversations ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_conversations inbox_conversations_scope
CREATE POLICY inbox_conversations_scope ON public.inbox_conversations USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_holidays
ALTER TABLE public.inbox_holidays ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_holidays inbox_holidays_scope
CREATE POLICY inbox_holidays_scope ON public.inbox_holidays USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_labels
ALTER TABLE public.inbox_labels ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_labels inbox_labels_scope
CREATE POLICY inbox_labels_scope ON public.inbox_labels USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_macros
ALTER TABLE public.inbox_macros ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_macros inbox_macros_scope
CREATE POLICY inbox_macros_scope ON public.inbox_macros USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_messages
ALTER TABLE public.inbox_messages ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_messages inbox_messages_scope
CREATE POLICY inbox_messages_scope ON public.inbox_messages USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_queues
ALTER TABLE public.inbox_queues ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_queues inbox_queues_scope
CREATE POLICY inbox_queues_scope ON public.inbox_queues USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_team_members
ALTER TABLE public.inbox_team_members ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_team_members inbox_team_members_scope
CREATE POLICY inbox_team_members_scope ON public.inbox_team_members USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inbox_teams
ALTER TABLE public.inbox_teams ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inbox_teams inbox_teams_scope
CREATE POLICY inbox_teams_scope ON public.inbox_teams USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inventory_stock_balances
ALTER TABLE public.inventory_stock_balances ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inventory_stock_balances inventory_stock_balances_scope
CREATE POLICY inventory_stock_balances_scope ON public.inventory_stock_balances USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.inventory_stock_movements
ALTER TABLE public.inventory_stock_movements ENABLE ROW LEVEL SECURITY;

-- POLICY: public.inventory_stock_movements inventory_stock_movements_scope
CREATE POLICY inventory_stock_movements_scope ON public.inventory_stock_movements USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.mobile_push_tokens
ALTER TABLE public.mobile_push_tokens ENABLE ROW LEVEL SECURITY;

-- POLICY: public.mobile_push_tokens mobile_push_tokens_scope
CREATE POLICY mobile_push_tokens_scope ON public.mobile_push_tokens USING ((((tenant_id)::text = current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = current_setting('dz23.company_id'::text, true)))) WITH CHECK ((((tenant_id)::text = current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = current_setting('dz23.company_id'::text, true))));

-- POLICY: public.auth_sessions operational_e2e_cleanup
CREATE POLICY operational_e2e_cleanup ON public.auth_sessions TO dz23_migrator USING (((user_id)::text IN ( SELECT (users.id)::text AS id
   FROM dz23_api.users
  WHERE (lower(users.email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text)))) WITH CHECK (((user_id)::text IN ( SELECT (users.id)::text AS id
   FROM dz23_api.users
  WHERE (lower(users.email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text))));

-- POLICY: public.billing_customers operational_e2e_cleanup
CREATE POLICY operational_e2e_cleanup ON public.billing_customers TO dz23_migrator USING (((lower(email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text) AND ((metadata ->> 'source'::text) = 'operational_test_user'::text))) WITH CHECK (((lower(email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text) AND ((metadata ->> 'source'::text) = 'operational_test_user'::text)));

-- POLICY: public.companies operational_e2e_cleanup
CREATE POLICY operational_e2e_cleanup ON public.companies TO dz23_migrator USING (((slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text) OR (tenant_id IN ( SELECT (tenants.id)::text AS id
   FROM public.tenants
  WHERE (tenants.slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text))))) WITH CHECK (((slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text) OR (tenant_id IN ( SELECT (tenants.id)::text AS id
   FROM public.tenants
  WHERE (tenants.slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text)))));

-- POLICY: public.company_memberships operational_e2e_cleanup
CREATE POLICY operational_e2e_cleanup ON public.company_memberships TO dz23_migrator USING (((user_id IN ( SELECT (users.id)::text AS id
   FROM dz23_api.users
  WHERE (lower(users.email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text))) OR (tenant_id IN ( SELECT (tenants.id)::text AS id
   FROM public.tenants
  WHERE (tenants.slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text))))) WITH CHECK (((user_id IN ( SELECT (users.id)::text AS id
   FROM dz23_api.users
  WHERE (lower(users.email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text))) OR (tenant_id IN ( SELECT (tenants.id)::text AS id
   FROM public.tenants
  WHERE (tenants.slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text)))));

-- POLICY: public.licenses operational_e2e_cleanup
CREATE POLICY operational_e2e_cleanup ON public.licenses TO dz23_migrator USING ((subscription_id IN ( SELECT subscriptions.id
   FROM public.subscriptions
  WHERE (subscriptions.billing_customer_id IN ( SELECT billing_customers.id
           FROM public.billing_customers
          WHERE ((lower(billing_customers.email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text) AND ((billing_customers.metadata ->> 'source'::text) = 'operational_test_user'::text))))))) WITH CHECK ((subscription_id IN ( SELECT subscriptions.id
   FROM public.subscriptions
  WHERE (subscriptions.billing_customer_id IN ( SELECT billing_customers.id
           FROM public.billing_customers
          WHERE ((lower(billing_customers.email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text) AND ((billing_customers.metadata ->> 'source'::text) = 'operational_test_user'::text)))))));

-- POLICY: public.subscriptions operational_e2e_cleanup
CREATE POLICY operational_e2e_cleanup ON public.subscriptions TO dz23_migrator USING ((billing_customer_id IN ( SELECT billing_customers.id
   FROM public.billing_customers
  WHERE ((lower(billing_customers.email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text) AND ((billing_customers.metadata ->> 'source'::text) = 'operational_test_user'::text))))) WITH CHECK ((billing_customer_id IN ( SELECT billing_customers.id
   FROM public.billing_customers
  WHERE ((lower(billing_customers.email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text) AND ((billing_customers.metadata ->> 'source'::text) = 'operational_test_user'::text)))));

-- POLICY: public.tenant_memberships operational_e2e_cleanup
CREATE POLICY operational_e2e_cleanup ON public.tenant_memberships TO dz23_migrator USING (((user_id IN ( SELECT (users.id)::text AS id
   FROM dz23_api.users
  WHERE (lower(users.email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text))) OR (tenant_id IN ( SELECT (tenants.id)::text AS id
   FROM public.tenants
  WHERE (tenants.slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text))))) WITH CHECK (((user_id IN ( SELECT (users.id)::text AS id
   FROM dz23_api.users
  WHERE (lower(users.email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text))) OR (tenant_id IN ( SELECT (tenants.id)::text AS id
   FROM public.tenants
  WHERE (tenants.slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text)))));

-- POLICY: public.tenants operational_e2e_cleanup
CREATE POLICY operational_e2e_cleanup ON public.tenants TO dz23_migrator USING ((slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text)) WITH CHECK ((slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text));

-- POLICY: public.user_credentials operational_e2e_cleanup
CREATE POLICY operational_e2e_cleanup ON public.user_credentials TO dz23_migrator USING (((user_id)::text IN ( SELECT (users.id)::text AS id
   FROM dz23_api.users
  WHERE (lower(users.email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text)))) WITH CHECK (((user_id)::text IN ( SELECT (users.id)::text AS id
   FROM dz23_api.users
  WHERE (lower(users.email) ~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$'::text))));

-- POLICY: public.workspaces operational_e2e_cleanup
CREATE POLICY operational_e2e_cleanup ON public.workspaces TO dz23_migrator USING (((slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text) OR (tenant_id IN ( SELECT (tenants.id)::text AS id
   FROM public.tenants
  WHERE (tenants.slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text))))) WITH CHECK (((slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text) OR (tenant_id IN ( SELECT (tenants.id)::text AS id
   FROM public.tenants
  WHERE (tenants.slug ~ '^e2e-[a-z0-9]+(-[a-z0-9]+)*$'::text)))));

-- ROW SECURITY: public.operational_onboarding_audit_events
ALTER TABLE public.operational_onboarding_audit_events ENABLE ROW LEVEL SECURITY;

-- POLICY: public.operational_onboarding_audit_events operational_onboarding_audit_scope
CREATE POLICY operational_onboarding_audit_scope ON public.operational_onboarding_audit_events USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.pos_cash_movements
ALTER TABLE public.pos_cash_movements ENABLE ROW LEVEL SECURITY;

-- POLICY: public.pos_cash_movements pos_cash_movements_scope
CREATE POLICY pos_cash_movements_scope ON public.pos_cash_movements USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[]))))));

-- ROW SECURITY: public.pos_cash_registers
ALTER TABLE public.pos_cash_registers ENABLE ROW LEVEL SECURITY;

-- POLICY: public.pos_cash_registers pos_cash_registers_scope
CREATE POLICY pos_cash_registers_scope ON public.pos_cash_registers USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[]))))));

-- ROW SECURITY: public.pos_finalize_idempotency
ALTER TABLE public.pos_finalize_idempotency ENABLE ROW LEVEL SECURITY;

-- POLICY: public.pos_finalize_idempotency pos_finalize_idempotency_scope
CREATE POLICY pos_finalize_idempotency_scope ON public.pos_finalize_idempotency USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[]))))));

-- ROW SECURITY: public.pos_sale_integration_outbox
ALTER TABLE public.pos_sale_integration_outbox ENABLE ROW LEVEL SECURITY;

-- POLICY: public.pos_sale_integration_outbox pos_sale_integration_outbox_scope
CREATE POLICY pos_sale_integration_outbox_scope ON public.pos_sale_integration_outbox USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[]))))));

-- ROW SECURITY: public.pos_sale_items
ALTER TABLE public.pos_sale_items ENABLE ROW LEVEL SECURITY;

-- POLICY: public.pos_sale_items pos_sale_items_scope
CREATE POLICY pos_sale_items_scope ON public.pos_sale_items USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.pos_sales parent
  WHERE ((parent.id = pos_sale_items.sale_id) AND (parent.tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (parent.company_id = current_setting('dz23.company_id'::text, true)) AND ((parent.business_unit_id IS NULL) OR ((parent.business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[]))))))))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.pos_sales parent
  WHERE ((parent.id = pos_sale_items.sale_id) AND (parent.tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (parent.company_id = current_setting('dz23.company_id'::text, true)) AND ((parent.business_unit_id IS NULL) OR ((parent.business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))))))));

-- ROW SECURITY: public.pos_sale_payments
ALTER TABLE public.pos_sale_payments ENABLE ROW LEVEL SECURITY;

-- POLICY: public.pos_sale_payments pos_sale_payments_scope
CREATE POLICY pos_sale_payments_scope ON public.pos_sale_payments USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.pos_sales parent
  WHERE ((parent.id = pos_sale_payments.sale_id) AND (parent.tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (parent.company_id = current_setting('dz23.company_id'::text, true)) AND ((parent.business_unit_id IS NULL) OR ((parent.business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[]))))))))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.pos_sales parent
  WHERE ((parent.id = pos_sale_payments.sale_id) AND (parent.tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (parent.company_id = current_setting('dz23.company_id'::text, true)) AND ((parent.business_unit_id IS NULL) OR ((parent.business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))))))));

-- ROW SECURITY: public.pos_sales
ALTER TABLE public.pos_sales ENABLE ROW LEVEL SECURITY;

-- POLICY: public.pos_sales pos_sales_scope
CREATE POLICY pos_sales_scope ON public.pos_sales USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)) AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(string_to_array(NULLIF(current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[]))))));

-- POLICY: public.sofia_forget_audit_events sofia_forget_audit_app_insert
CREATE POLICY sofia_forget_audit_app_insert ON public.sofia_forget_audit_events FOR INSERT TO dz23_app WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)));

-- POLICY: public.sofia_forget_audit_events sofia_forget_audit_app_select
CREATE POLICY sofia_forget_audit_app_select ON public.sofia_forget_audit_events FOR SELECT TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)));

-- ROW SECURITY: public.sofia_forget_audit_events
ALTER TABLE public.sofia_forget_audit_events ENABLE ROW LEVEL SECURITY;

-- POLICY: public.sofia_forget_audit_events sofia_forget_audit_migrator
CREATE POLICY sofia_forget_audit_migrator ON public.sofia_forget_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- POLICY: public.sofia_forget_idempotency_records sofia_forget_idempotency_app
CREATE POLICY sofia_forget_idempotency_app ON public.sofia_forget_idempotency_records TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)));

-- POLICY: public.sofia_forget_idempotency_records sofia_forget_idempotency_migrator
CREATE POLICY sofia_forget_idempotency_migrator ON public.sofia_forget_idempotency_records TO dz23_migrator USING (true) WITH CHECK (true);

-- ROW SECURITY: public.sofia_forget_idempotency_records
ALTER TABLE public.sofia_forget_idempotency_records ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: public.subscriptions
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;

-- POLICY: public.subscriptions subscriptions_migrator_lookup
CREATE POLICY subscriptions_migrator_lookup ON public.subscriptions FOR SELECT TO dz23_migrator USING (true);

-- POLICY: public.subscriptions subscriptions_scope
CREATE POLICY subscriptions_scope ON public.subscriptions USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.tenant_asset_audit_events
ALTER TABLE public.tenant_asset_audit_events ENABLE ROW LEVEL SECURITY;

-- POLICY: public.tenant_asset_audit_events tenant_asset_audit_scope_policy
CREATE POLICY tenant_asset_audit_scope_policy ON public.tenant_asset_audit_events USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.tenant_assets
ALTER TABLE public.tenant_assets ENABLE ROW LEVEL SECURITY;

-- POLICY: public.tenant_assets tenant_assets_scope_policy
CREATE POLICY tenant_assets_scope_policy ON public.tenant_assets USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.tenant_branding
ALTER TABLE public.tenant_branding ENABLE ROW LEVEL SECURITY;

-- ROW SECURITY: public.tenant_branding_audit_events
ALTER TABLE public.tenant_branding_audit_events ENABLE ROW LEVEL SECURITY;

-- POLICY: public.tenant_branding_audit_events tenant_branding_audit_scope_policy
CREATE POLICY tenant_branding_audit_scope_policy ON public.tenant_branding_audit_events USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- POLICY: public.tenant_branding tenant_branding_scope_policy
CREATE POLICY tenant_branding_scope_policy ON public.tenant_branding USING (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))));

-- ROW SECURITY: public.tenant_memberships
ALTER TABLE public.tenant_memberships ENABLE ROW LEVEL SECURITY;

-- POLICY: public.tenant_memberships tenant_memberships_app_insert
CREATE POLICY tenant_memberships_app_insert ON public.tenant_memberships FOR INSERT TO dz23_app WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)));

-- POLICY: public.tenant_memberships tenant_memberships_app_read
CREATE POLICY tenant_memberships_app_read ON public.tenant_memberships FOR SELECT TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)));

-- POLICY: public.tenant_memberships tenant_memberships_app_update
CREATE POLICY tenant_memberships_app_update ON public.tenant_memberships FOR UPDATE TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)));

-- POLICY: public.tenant_memberships tenant_memberships_migrator
CREATE POLICY tenant_memberships_migrator ON public.tenant_memberships TO dz23_migrator USING (true) WITH CHECK (true);

-- ROW SECURITY: public.tenants
ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;

-- POLICY: public.tenants tenants_app_read
CREATE POLICY tenants_app_read ON public.tenants FOR SELECT TO dz23_app USING (((id)::text = current_setting('dz23.tenant_id'::text, true)));

-- POLICY: public.tenants tenants_migrator
CREATE POLICY tenants_migrator ON public.tenants TO dz23_migrator USING (true) WITH CHECK (true);

-- ROW SECURITY: public.user_credentials
ALTER TABLE public.user_credentials ENABLE ROW LEVEL SECURITY;

-- POLICY: public.user_credentials user_credentials_app_insert
CREATE POLICY user_credentials_app_insert ON public.user_credentials FOR INSERT TO dz23_app WITH CHECK (((user_id)::text = current_setting('dz23.credential_user_id'::text, true)));

-- POLICY: public.user_credentials user_credentials_app_select
CREATE POLICY user_credentials_app_select ON public.user_credentials FOR SELECT TO dz23_app USING (((user_id)::text = current_setting('dz23.credential_user_id'::text, true)));

-- POLICY: public.user_credentials user_credentials_app_update
CREATE POLICY user_credentials_app_update ON public.user_credentials FOR UPDATE TO dz23_app USING (((user_id)::text = current_setting('dz23.credential_user_id'::text, true))) WITH CHECK (((user_id)::text = current_setting('dz23.credential_user_id'::text, true)));

-- POLICY: public.user_credentials user_credentials_migrator
CREATE POLICY user_credentials_migrator ON public.user_credentials TO dz23_migrator USING (true) WITH CHECK (true);

-- POLICY: public.user_credentials user_credentials_registration_insert
CREATE POLICY user_credentials_registration_insert ON public.user_credentials FOR INSERT TO dz23_migrator WITH CHECK ((EXISTS ( SELECT 1
   FROM dz23_api.users
  WHERE ((users.id = user_credentials.user_id) AND (users.status = 'pending'::text)))));

-- ROW SECURITY: public.webhook_events
ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;

-- POLICY: public.webhook_events webhook_events_app_insert
CREATE POLICY webhook_events_app_insert ON public.webhook_events FOR INSERT TO dz23_app WITH CHECK ((stripe_event_id = current_setting('dz23.webhook_event_id'::text, true)));

-- POLICY: public.webhook_events webhook_events_app_select
CREATE POLICY webhook_events_app_select ON public.webhook_events FOR SELECT TO dz23_app USING ((stripe_event_id = current_setting('dz23.webhook_event_id'::text, true)));

-- POLICY: public.webhook_events webhook_events_app_update
CREATE POLICY webhook_events_app_update ON public.webhook_events FOR UPDATE TO dz23_app USING ((stripe_event_id = current_setting('dz23.webhook_event_id'::text, true))) WITH CHECK ((stripe_event_id = current_setting('dz23.webhook_event_id'::text, true)));

-- POLICY: public.webhook_events webhook_events_migrator
CREATE POLICY webhook_events_migrator ON public.webhook_events TO dz23_migrator USING (true) WITH CHECK (true);

-- POLICY: public.webhook_events webhook_events_verifier
CREATE POLICY webhook_events_verifier ON public.webhook_events FOR SELECT TO dz23_rotation_verifier USING (true);

-- ROW SECURITY: public.workspace_activity_events
ALTER TABLE public.workspace_activity_events ENABLE ROW LEVEL SECURITY;

-- POLICY: public.workspace_activity_events workspace_activity_events_migrator_write
CREATE POLICY workspace_activity_events_migrator_write ON public.workspace_activity_events TO dz23_migrator USING (true) WITH CHECK (true);

-- POLICY: public.workspace_activity_events workspace_activity_events_tenant_read
CREATE POLICY workspace_activity_events_tenant_read ON public.workspace_activity_events FOR SELECT USING (((CURRENT_USER = 'dz23_migrator'::name) OR ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))));

-- ROW SECURITY: public.workspace_records
ALTER TABLE public.workspace_records ENABLE ROW LEVEL SECURITY;

-- POLICY: public.workspace_records workspace_records_tenant_scope
CREATE POLICY workspace_records_tenant_scope ON public.workspace_records USING (((CURRENT_USER = 'dz23_migrator'::name) OR ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))))) WITH CHECK (((CURRENT_USER = 'dz23_migrator'::name) OR ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))));

-- ACL autoritativa: o resultado não depende de ALTER DEFAULT PRIVILEGES do ambiente.
-- Zera o que os papéis de execução receberam ao criar os objetos acima e aplica só os grants abaixo.
REVOKE ALL ON ALL TABLES IN SCHEMA public, dz23_api, dz23_private FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public, dz23_api, dz23_private FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;

-- ACL: SCHEMA dz23_api
GRANT USAGE ON SCHEMA dz23_api TO dz23_app;
GRANT USAGE ON SCHEMA dz23_api TO dz23_scheduler;

-- ACL: SCHEMA dz23_private
GRANT USAGE ON SCHEMA dz23_private TO dz23_scheduler;
GRANT USAGE ON SCHEMA dz23_private TO dz23_app;

-- ACL: dz23_api.FUNCTION cleanup_operational_test_fixture(p_user_id text)
REVOKE ALL ON FUNCTION dz23_api.cleanup_operational_test_fixture(p_user_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION dz23_api.cleanup_operational_test_fixture(p_user_id text) TO dz23_app;

-- ACL: dz23_api.FUNCTION cleanup_operational_test_fixture_scoped(p_user_id text)
REVOKE ALL ON FUNCTION dz23_api.cleanup_operational_test_fixture_scoped(p_user_id text) FROM PUBLIC;

-- ACL: dz23_api.FUNCTION list_platform_tenant_inventory()
REVOKE ALL ON FUNCTION dz23_api.list_platform_tenant_inventory() FROM PUBLIC;
GRANT ALL ON FUNCTION dz23_api.list_platform_tenant_inventory() TO dz23_app;

-- ACL: dz23_private.FUNCTION enforce_inbox_message_media_asset()
REVOKE ALL ON FUNCTION dz23_private.enforce_inbox_message_media_asset() FROM PUBLIC;

-- ACL: dz23_private.FUNCTION list_active_automation_scopes()
REVOKE ALL ON FUNCTION dz23_private.list_active_automation_scopes() FROM PUBLIC;
GRANT ALL ON FUNCTION dz23_private.list_active_automation_scopes() TO dz23_scheduler;

-- ACL: public.FUNCTION activate_pending_user(p_id uuid)
REVOKE ALL ON FUNCTION public.activate_pending_user(p_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.activate_pending_user(p_id uuid) TO dz23_app;

-- ACL: public.FUNCTION cleanup_operational_test_user(p_user_id text)
REVOKE ALL ON FUNCTION public.cleanup_operational_test_user(p_user_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.cleanup_operational_test_user(p_user_id text) TO dz23_app;

-- ACL: public.FUNCTION create_pending_user(p_id uuid, p_email text, p_name text)
REVOKE ALL ON FUNCTION public.create_pending_user(p_id uuid, p_email text, p_name text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.create_pending_user(p_id uuid, p_email text, p_name text) TO dz23_app;

-- ACL: public.FUNCTION create_provisioning_tenant(p_id uuid, p_slug text, p_name text)
REVOKE ALL ON FUNCTION public.create_provisioning_tenant(p_id uuid, p_slug text, p_name text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.create_provisioning_tenant(p_id uuid, p_slug text, p_name text) TO dz23_app;

-- ACL: public.FUNCTION enforce_subscription_customer_scope()
REVOKE ALL ON FUNCTION public.enforce_subscription_customer_scope() FROM PUBLIC;

-- ACL: public.FUNCTION find_provisioning_tenant_by_slug(p_slug text)
REVOKE ALL ON FUNCTION public.find_provisioning_tenant_by_slug(p_slug text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.find_provisioning_tenant_by_slug(p_slug text) TO dz23_app;

-- ACL: public.TABLE billing_events
GRANT SELECT,INSERT ON TABLE public.billing_events TO dz23_app;

-- ACL: public.FUNCTION get_public_billing_checkout_event(p_event_id uuid)
REVOKE ALL ON FUNCTION public.get_public_billing_checkout_event(p_event_id uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.get_public_billing_checkout_event(p_event_id uuid) TO dz23_app;

-- ACL: public.FUNCTION list_login_companies(p_user_id text, p_tenant_id text)
REVOKE ALL ON FUNCTION public.list_login_companies(p_user_id text, p_tenant_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.list_login_companies(p_user_id text, p_tenant_id text) TO dz23_app;

-- ACL: public.FUNCTION list_login_tenants(p_user_id text)
REVOKE ALL ON FUNCTION public.list_login_tenants(p_user_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.list_login_tenants(p_user_id text) TO dz23_app;

-- ACL: public.FUNCTION list_user_company_memberships(p_user_id text)
REVOKE ALL ON FUNCTION public.list_user_company_memberships(p_user_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.list_user_company_memberships(p_user_id text) TO dz23_app;

-- ACL: public.FUNCTION list_user_tenant_memberships(p_user_id text)
REVOKE ALL ON FUNCTION public.list_user_tenant_memberships(p_user_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.list_user_tenant_memberships(p_user_id text) TO dz23_app;

-- ACL: public.FUNCTION lookup_user_by_email(p_email text)
REVOKE ALL ON FUNCTION public.lookup_user_by_email(p_email text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lookup_user_by_email(p_email text) TO dz23_app;
GRANT ALL ON FUNCTION public.lookup_user_by_email(p_email text) TO dz23_scheduler;

-- ACL: public.FUNCTION lookup_user_by_id(p_user_id text)
REVOKE ALL ON FUNCTION public.lookup_user_by_id(p_user_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.lookup_user_by_id(p_user_id text) TO dz23_app;
GRANT ALL ON FUNCTION public.lookup_user_by_id(p_user_id text) TO dz23_scheduler;

-- ACL: public.FUNCTION prevent_provider_webhook_evidence_mutation()
REVOKE ALL ON FUNCTION public.prevent_provider_webhook_evidence_mutation() FROM PUBLIC;

-- ACL: public.FUNCTION prevent_secret_rotation_attestation_mutation()
REVOKE ALL ON FUNCTION public.prevent_secret_rotation_attestation_mutation() FROM PUBLIC;

-- ACL: public.FUNCTION prevent_secret_rotation_provider_verification_mutation()
REVOKE ALL ON FUNCTION public.prevent_secret_rotation_provider_verification_mutation() FROM PUBLIC;

-- ACL: public.FUNCTION record_unscoped_billing_event(p_id uuid, p_tenant_id text, p_event_type text, p_status text, p_reason_code text, p_metadata jsonb, p_created_at timestamp with time zone)
REVOKE ALL ON FUNCTION public.record_unscoped_billing_event(p_id uuid, p_tenant_id text, p_event_type text, p_status text, p_reason_code text, p_metadata jsonb, p_created_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION public.record_unscoped_billing_event(p_id uuid, p_tenant_id text, p_event_type text, p_status text, p_reason_code text, p_metadata jsonb, p_created_at timestamp with time zone) TO dz23_app;

-- ACL: public.FUNCTION resolve_billing_checkout_event_scope(p_checkout_session_id text)
REVOKE ALL ON FUNCTION public.resolve_billing_checkout_event_scope(p_checkout_session_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.resolve_billing_checkout_event_scope(p_checkout_session_id text) TO dz23_app;

-- ACL: public.FUNCTION resolve_billing_subscription_scope(p_stripe_subscription_id text)
REVOKE ALL ON FUNCTION public.resolve_billing_subscription_scope(p_stripe_subscription_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.resolve_billing_subscription_scope(p_stripe_subscription_id text) TO dz23_app;

-- ACL: public.FUNCTION restrict_active_memberships_to(p_user_id text, p_tenant_id text, p_company_id text)
REVOKE ALL ON FUNCTION public.restrict_active_memberships_to(p_user_id text, p_tenant_id text, p_company_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.restrict_active_memberships_to(p_user_id text, p_tenant_id text, p_company_id text) TO dz23_app;

-- ACL: public.FUNCTION update_active_user_profile(p_id uuid, p_name text, p_phone text, p_avatar_url text, p_locale text, p_timezone text)
REVOKE ALL ON FUNCTION public.update_active_user_profile(p_id uuid, p_name text, p_phone text, p_avatar_url text, p_locale text, p_timezone text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.update_active_user_profile(p_id uuid, p_name text, p_phone text, p_avatar_url text, p_locale text, p_timezone text) TO dz23_app;

-- ACL: public.FUNCTION validate_secret_rotation_provider_verification_complete()
REVOKE ALL ON FUNCTION public.validate_secret_rotation_provider_verification_complete() FROM PUBLIC;

-- ACL: public.FUNCTION validate_secret_rotation_provider_verification_timeline()
REVOKE ALL ON FUNCTION public.validate_secret_rotation_provider_verification_timeline() FROM PUBLIC;

-- ACL: dz23_api.TABLE auth_password_reset_request_outbox
GRANT INSERT ON TABLE dz23_api.auth_password_reset_request_outbox TO dz23_app;
GRANT SELECT,UPDATE ON TABLE dz23_api.auth_password_reset_request_outbox TO dz23_scheduler;

-- ACL: public.TABLE auth_sessions
GRANT SELECT,INSERT,UPDATE ON TABLE public.auth_sessions TO dz23_app;

-- ACL: public.TABLE companies
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.companies TO dz23_app;

-- ACL: public.TABLE company_memberships
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.company_memberships TO dz23_app;

-- ACL: public.TABLE tenant_memberships
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tenant_memberships TO dz23_app;

-- ACL: public.TABLE tenants
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tenants TO dz23_app;

-- ACL: public.TABLE user_credentials
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.user_credentials TO dz23_app;

-- ACL: public.TABLE agent_execution_audit
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_execution_audit TO dz23_app;

-- ACL: public.TABLE agent_tool_audit_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_tool_audit_events TO dz23_app;

-- ACL: public.TABLE agent_tool_grants
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_tool_grants TO dz23_app;

-- ACL: public.TABLE agent_tool_kill_switches
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_tool_kill_switches TO dz23_app;

-- ACL: public.TABLE agent_tool_limits
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_tool_limits TO dz23_app;

-- ACL: public.TABLE agent_tool_operations
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_tool_operations TO dz23_app;

-- ACL: public.TABLE ai_memory_audit_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.ai_memory_audit_events TO dz23_app;

-- ACL: public.TABLE apple_auth_identities
GRANT SELECT,INSERT,UPDATE ON TABLE public.apple_auth_identities TO dz23_app;

-- ACL: public.TABLE auth_claim_tokens
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.auth_claim_tokens TO dz23_app;

-- ACL: public.TABLE auth_login_attempts
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.auth_login_attempts TO dz23_app;

-- ACL: public.TABLE auth_otp_challenges
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.auth_otp_challenges TO dz23_app;

-- ACL: public.TABLE auth_password_reset_tokens
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.auth_password_reset_tokens TO dz23_app;
GRANT SELECT,INSERT,UPDATE ON TABLE public.auth_password_reset_tokens TO dz23_scheduler;

-- ACL: public.TABLE auth_session_audit_events
GRANT SELECT,INSERT ON TABLE public.auth_session_audit_events TO dz23_app;

-- ACL: public.TABLE auth_team_invitations
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.auth_team_invitations TO dz23_app;

-- ACL: public.TABLE billing_customers
GRANT SELECT,INSERT,UPDATE ON TABLE public.billing_customers TO dz23_app;

-- ACL: public.TABLE billing_onboarding_requests
GRANT SELECT,INSERT,UPDATE ON TABLE public.billing_onboarding_requests TO dz23_app;

-- ACL: public.TABLE business_unit_memberships
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.business_unit_memberships TO dz23_app;

-- ACL: public.TABLE business_units
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.business_units TO dz23_app;

-- ACL: public.TABLE channel_routing
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.channel_routing TO dz23_app;

-- ACL: public.TABLE company_settings
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.company_settings TO dz23_app;

-- ACL: public.TABLE deployment_plans
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.deployment_plans TO dz23_app;

-- ACL: public.TABLE developer_api_key_audit_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.developer_api_key_audit_events TO dz23_app;

-- ACL: public.TABLE developer_api_keys
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.developer_api_keys TO dz23_app;

-- ACL: public.TABLE document_audit_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.document_audit_events TO dz23_app;

-- ACL: public.TABLE document_shares
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.document_shares TO dz23_app;

-- ACL: public.TABLE document_upload_sessions
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.document_upload_sessions TO dz23_app;

-- ACL: public.TABLE email_delivery_operations
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.email_delivery_operations TO dz23_app;

-- ACL: public.TABLE evolution_tenant_instances
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.evolution_tenant_instances TO dz23_app;

-- ACL: public.TABLE external_access_grants
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.external_access_grants TO dz23_app;

-- ACL: public.TABLE external_identities
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.external_identities TO dz23_app;

-- ACL: public.TABLE external_identity_audit_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.external_identity_audit_events TO dz23_app;

-- ACL: public.TABLE external_sessions
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.external_sessions TO dz23_app;

-- ACL: public.TABLE feature_flags
GRANT SELECT ON TABLE public.feature_flags TO dz23_app;

-- ACL: public.TABLE fiscal_audit_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.fiscal_audit_events TO dz23_app;

-- ACL: public.TABLE fiscal_documents
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.fiscal_documents TO dz23_app;

-- ACL: public.TABLE fiscal_provider_preference_audit
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.fiscal_provider_preference_audit TO dz23_app;

-- ACL: public.TABLE fiscal_received_product_imports
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.fiscal_received_product_imports TO dz23_app;

-- ACL: public.TABLE google_auth_identities
GRANT SELECT,INSERT,UPDATE ON TABLE public.google_auth_identities TO dz23_app;

-- ACL: public.TABLE inbox_audit_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_audit_events TO dz23_app;

-- ACL: public.TABLE inbox_business_hours
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_business_hours TO dz23_app;

-- ACL: public.TABLE inbox_channel_delivery_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_channel_delivery_events TO dz23_app;

-- ACL: public.TABLE inbox_channel_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_channel_events TO dz23_app;

-- ACL: public.TABLE inbox_channel_health
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_channel_health TO dz23_app;

-- ACL: public.TABLE inbox_channel_outbox
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_channel_outbox TO dz23_app;

-- ACL: public.TABLE inbox_contacts
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_contacts TO dz23_app;

-- ACL: public.TABLE inbox_conversation_labels
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_conversation_labels TO dz23_app;

-- ACL: public.TABLE inbox_conversations
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_conversations TO dz23_app;

-- ACL: public.TABLE inbox_holidays
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_holidays TO dz23_app;

-- ACL: public.TABLE inbox_labels
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_labels TO dz23_app;

-- ACL: public.TABLE inbox_macros
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_macros TO dz23_app;

-- ACL: public.TABLE inbox_messages
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_messages TO dz23_app;

-- ACL: public.TABLE inbox_queues
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_queues TO dz23_app;

-- ACL: public.TABLE inbox_team_members
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_team_members TO dz23_app;

-- ACL: public.TABLE inbox_teams
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inbox_teams TO dz23_app;

-- ACL: public.TABLE integration_connection_audit_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.integration_connection_audit_events TO dz23_app;

-- ACL: public.TABLE integration_connections
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.integration_connections TO dz23_app;

-- ACL: public.TABLE integration_oauth_audit_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.integration_oauth_audit_events TO dz23_app;

-- ACL: public.TABLE integration_oauth_grants
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.integration_oauth_grants TO dz23_app;

-- ACL: public.TABLE integration_oauth_states
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.integration_oauth_states TO dz23_app;

-- ACL: public.TABLE inventory_stock_balances
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inventory_stock_balances TO dz23_app;

-- ACL: public.TABLE inventory_stock_movements
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.inventory_stock_movements TO dz23_app;

-- ACL: public.TABLE invoice_history
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.invoice_history TO dz23_app;

-- ACL: public.TABLE licenses
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.licenses TO dz23_app;

-- ACL: public.TABLE mobile_push_tokens
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.mobile_push_tokens TO dz23_app;

-- ACL: public.TABLE observability_audit_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.observability_audit_events TO dz23_app;

-- ACL: public.TABLE observability_incidents
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.observability_incidents TO dz23_app;

-- ACL: public.TABLE observability_integration_audit_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.observability_integration_audit_events TO dz23_app;

-- ACL: public.TABLE observability_integrations
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.observability_integrations TO dz23_app;

-- ACL: public.TABLE observability_metric_snapshots
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.observability_metric_snapshots TO dz23_app;

-- ACL: public.TABLE operational_onboarding_audit_events
GRANT SELECT,INSERT ON TABLE public.operational_onboarding_audit_events TO dz23_app;

-- ACL: public.TABLE passkey_challenges
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.passkey_challenges TO dz23_app;

-- ACL: public.TABLE payment_attempts
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.payment_attempts TO dz23_app;

-- ACL: public.TABLE plan_features
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.plan_features TO dz23_app;

-- ACL: public.TABLE plans
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.plans TO dz23_app;

-- ACL: public.TABLE pos_cash_movements
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.pos_cash_movements TO dz23_app;

-- ACL: public.TABLE pos_cash_registers
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.pos_cash_registers TO dz23_app;

-- ACL: public.TABLE pos_finalize_idempotency
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.pos_finalize_idempotency TO dz23_app;

-- ACL: public.TABLE pos_finance_ledger_entries
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.pos_finance_ledger_entries TO dz23_app;

-- ACL: public.TABLE pos_sale_integration_outbox
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.pos_sale_integration_outbox TO dz23_app;

-- ACL: public.TABLE pos_sale_items
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.pos_sale_items TO dz23_app;

-- ACL: public.TABLE pos_sale_payments
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.pos_sale_payments TO dz23_app;

-- ACL: public.TABLE pos_sales
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.pos_sales TO dz23_app;

-- ACL: public.TABLE privacy_audit_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.privacy_audit_events TO dz23_app;

-- ACL: public.TABLE privacy_erasure_requests
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.privacy_erasure_requests TO dz23_app;

-- ACL: public.TABLE provider_webhook_evidence
GRANT INSERT ON TABLE public.provider_webhook_evidence TO dz23_app;
GRANT SELECT ON TABLE public.provider_webhook_evidence TO dz23_rotation_verifier;

-- ACL: public.TABLE push_subscriptions
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.push_subscriptions TO dz23_app;

-- ACL: public.TABLE scheduler_leases
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.scheduler_leases TO dz23_app;

-- ACL: public.TABLE secret_rotation_attestations
GRANT SELECT,INSERT ON TABLE public.secret_rotation_attestations TO dz23_app;
GRANT SELECT ON TABLE public.secret_rotation_attestations TO dz23_rotation_verifier;

-- ACL: public.TABLE secret_rotation_provider_verification_components
GRANT SELECT ON TABLE public.secret_rotation_provider_verification_components TO dz23_app;
GRANT SELECT,INSERT ON TABLE public.secret_rotation_provider_verification_components TO dz23_rotation_verifier;

-- ACL: public.TABLE secret_rotation_provider_verifications
GRANT SELECT ON TABLE public.secret_rotation_provider_verifications TO dz23_app;
GRANT SELECT,INSERT ON TABLE public.secret_rotation_provider_verifications TO dz23_rotation_verifier;

-- ACL: public.TABLE sofia_conversation_log
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.sofia_conversation_log TO dz23_app;

-- ACL: public.TABLE sofia_forget_audit_events
GRANT SELECT,INSERT ON TABLE public.sofia_forget_audit_events TO dz23_app;

-- ACL: public.TABLE sofia_forget_idempotency_records
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.sofia_forget_idempotency_records TO dz23_app;

-- ACL: public.TABLE sofia_human_queue
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.sofia_human_queue TO dz23_app;

-- ACL: public.TABLE sofia_response_evaluations
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.sofia_response_evaluations TO dz23_app;

-- ACL: public.TABLE storage_audit_events
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.storage_audit_events TO dz23_app;

-- ACL: public.TABLE subscription_audit
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.subscription_audit TO dz23_app;

-- ACL: public.TABLE subscription_items
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.subscription_items TO dz23_app;

-- ACL: public.TABLE subscriptions
GRANT SELECT,INSERT,UPDATE ON TABLE public.subscriptions TO dz23_app;

-- ACL: public.TABLE tenant_asset_audit_events
GRANT SELECT,INSERT ON TABLE public.tenant_asset_audit_events TO dz23_app;

-- ACL: public.TABLE tenant_assets
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tenant_assets TO dz23_app;

-- ACL: public.TABLE tenant_branding
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tenant_branding TO dz23_app;

-- ACL: public.TABLE tenant_branding_audit_events
GRANT SELECT,INSERT ON TABLE public.tenant_branding_audit_events TO dz23_app;

-- ACL: public.TABLE tenant_documents
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.tenant_documents TO dz23_app;

-- ACL: public.TABLE usage_counters
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.usage_counters TO dz23_app;

-- ACL: public.TABLE user_passkeys
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.user_passkeys TO dz23_app;

-- ACL: public.TABLE webhook_events
GRANT SELECT,INSERT,UPDATE ON TABLE public.webhook_events TO dz23_app;

-- ACL: public.COLUMN webhook_events.stripe_event_id
GRANT SELECT(stripe_event_id) ON TABLE public.webhook_events TO dz23_rotation_verifier;

-- ACL: public.COLUMN webhook_events.event_type
GRANT SELECT(event_type) ON TABLE public.webhook_events TO dz23_rotation_verifier;

-- ACL: public.COLUMN webhook_events.status
GRANT SELECT(status) ON TABLE public.webhook_events TO dz23_rotation_verifier;

-- ACL: public.COLUMN webhook_events.payload_hash
GRANT SELECT(payload_hash) ON TABLE public.webhook_events TO dz23_rotation_verifier;

-- ACL: public.COLUMN webhook_events.processed_at
GRANT SELECT(processed_at) ON TABLE public.webhook_events TO dz23_rotation_verifier;

-- ACL: public.COLUMN webhook_events.created_at
GRANT SELECT(created_at) ON TABLE public.webhook_events TO dz23_rotation_verifier;

-- ACL: public.COLUMN webhook_events.deleted_at
GRANT SELECT(deleted_at) ON TABLE public.webhook_events TO dz23_rotation_verifier;

-- ACL: public.TABLE whatsapp_channel_preference_audit
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.whatsapp_channel_preference_audit TO dz23_app;

-- ACL: public.TABLE workspace_activity_events
GRANT SELECT ON TABLE public.workspace_activity_events TO dz23_app;

-- ACL: public.TABLE workspace_records
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.workspace_records TO dz23_app;

-- ACL: public.TABLE workspaces
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.workspaces TO dz23_app;

-- F0-20: nenhum papel de execução tem privilégio direto em dz23_api.users.
-- A aplicação lê e grava usuários só pelas RPCs SECURITY DEFINER. Um grant por
-- coluna sobrevive a REVOKE de tabela e has_table_privilege não o enxerga; no
-- PG17 existe ainda MAINTAIN. Revoga tudo (tabela, colunas, PUBLIC) e falha
-- fechado se restar qualquer privilégio, inclusive herdado de outro papel.
DO $users_boundary$
DECLARE
  role_name text;
  column_list text;
BEGIN
  SELECT pg_catalog.string_agg(pg_catalog.format('%I', a.attname), ', ' ORDER BY a.attnum)
    INTO column_list
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = 'dz23_api.users'::pg_catalog.regclass
    AND a.attnum > 0 AND NOT a.attisdropped;

  IF column_list IS NULL THEN
    RAISE EXCEPTION 'DZ23_USERS_COLUMNS_REQUIRED';
  END IF;

  EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE dz23_api.users FROM PUBLIC';
  EXECUTE pg_catalog.format('REVOKE SELECT (%1$s), INSERT (%1$s), UPDATE (%1$s), REFERENCES (%1$s) ON TABLE dz23_api.users FROM PUBLIC', column_list);

  FOREACH role_name IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier']
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL PRIVILEGES ON TABLE dz23_api.users FROM %I', role_name);
    EXECUTE pg_catalog.format('REVOKE MAINTAIN ON TABLE dz23_api.users FROM %I', role_name);
    EXECUTE pg_catalog.format('REVOKE SELECT (%1$s), INSERT (%1$s), UPDATE (%1$s), REFERENCES (%1$s) ON TABLE dz23_api.users FROM %2$I', column_list, role_name);

    IF pg_catalog.has_table_privilege(role_name, 'dz23_api.users', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
       OR pg_catalog.has_any_column_privilege(role_name, 'dz23_api.users', 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'DZ23_USERS_DIRECT_PRIVILEGE_REMAINS:%', role_name;
    END IF;
  END LOOP;
END
$users_boundary$;

-- Fluxo de conta: o que a antiga 20261109120000 garantia, no layout deste banco.
DO $account_flow$
BEGIN
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'public.lookup_user_by_email(text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_scheduler', 'public.lookup_user_by_email(text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'public.lookup_user_by_id(text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_scheduler', 'public.lookup_user_by_id(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_ACCOUNT_FLOW_LOOKUP_EXECUTE_REQUIRED';
  END IF;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'public.create_pending_user(uuid, text, text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'public.activate_pending_user(uuid)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'public.update_active_user_profile(uuid, text, text, text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_ACCOUNT_FLOW_USER_RPC_EXECUTE_REQUIRED';
  END IF;
  IF NOT pg_catalog.has_schema_privilege('dz23_scheduler', 'dz23_api', 'USAGE')
     OR NOT pg_catalog.has_table_privilege('dz23_scheduler', 'dz23_api.auth_password_reset_request_outbox', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_scheduler', 'dz23_api.auth_password_reset_request_outbox', 'UPDATE')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'dz23_api.auth_password_reset_request_outbox', 'INSERT')
     OR NOT pg_catalog.has_table_privilege('dz23_scheduler', 'public.auth_password_reset_tokens', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_scheduler', 'public.auth_password_reset_tokens', 'INSERT')
     OR NOT pg_catalog.has_table_privilege('dz23_scheduler', 'public.auth_password_reset_tokens', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_ACCOUNT_FLOW_OUTBOX_GRANTS_REQUIRED';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
    WHERE schemaname = 'public' AND tablename = 'user_credentials'
      AND policyname = 'user_credentials_registration_insert'
  ) THEN
    RAISE EXCEPTION 'DZ23_ACCOUNT_FLOW_REGISTRATION_POLICY_REQUIRED';
  END IF;
END
$account_flow$;

-- Devolve o search_path da sessão: o motor grava o ledger nesta mesma transação.
SET LOCAL search_path TO DEFAULT;
