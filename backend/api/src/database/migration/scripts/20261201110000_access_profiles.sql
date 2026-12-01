-- F1-C1: perfis de acesso por empresa (controle de acesso fino, Parte C do plano da F1).
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga dado.
--
-- 1. access_profiles: perfis da empresa. Os 8 perfis prontos (presets) têm is_system = true e
--    preset_key; perfis criados pela empresa têm preset_key nulo. Nome único por empresa.
-- 2. access_profile_grants: ações (view, create, edit, delete, approve) por recurso; own_only
--    limita aos registros do próprio usuário. Sem linha para um recurso = sem acesso a ele.
-- 3. access_profile_scopes: contas bancárias e centros de custo que o perfil enxerga. Sem
--    linha de um tipo = todas daquele tipo ("all").
-- 4. company_memberships.access_profile_id: perfil de cada membro na empresa.
--
-- Filhos e vínculo apontam para o perfil por FK composta (tenant_id, company_id, id): um membro
-- ou uma concessão nunca aponta para perfil de outra empresa. RLS forçado nas 3 tabelas, no
-- padrão <tabela>_app_* lendo dz23.tenant_id e dz23.company_id (sem eles, nada é visível).
--
-- Dados: cria os 8 perfis prontos em toda empresa existente (de companies e as que só aparecem
-- em company_memberships) com as concessões de backend/api/src/access-control/presets.ts, e liga
-- cada membro ao perfil do papel atual (papel ATIVO do inquilino dono/administrador vale em toda
-- empresa, como effectiveMembershipRole; senão o papel da empresa; papel desconhecido cai em
-- somente_leitura). Empresa nova depois desta migração ganha os perfis pela aplicação (C3/C4).
--
-- Reversão manual: scripts/down/20261201110000_access_profiles.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f1c1_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F1C1_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.company_memberships') IS NULL
     OR pg_catalog.to_regclass('public.tenant_memberships') IS NULL
     OR pg_catalog.to_regclass('public.companies') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F1C1_BASELINE_MISSING'
      USING HINT = 'Aplique a linha de base (20261128100000) antes.';
  END IF;
END
$f1c1_role$;

-- 1. Perfis.
CREATE TABLE public.access_profiles (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    preset_key text,
    is_system boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT access_profiles_pkey PRIMARY KEY (id),
    CONSTRAINT access_profiles_scope_name_key UNIQUE (tenant_id, company_id, name),
    CONSTRAINT access_profiles_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT access_profiles_scope_check CHECK ((tenant_id <> '') AND (company_id <> '')),
    CONSTRAINT access_profiles_name_check CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 80),
    CONSTRAINT access_profiles_preset_key_check CHECK ((preset_key IS NULL) OR (preset_key IN ('dono', 'administrador', 'financeiro', 'vendedor', 'comprador', 'atendente', 'contador', 'somente_leitura'))),
    CONSTRAINT access_profiles_system_preset_check CHECK ((NOT is_system) OR (preset_key IS NOT NULL))
);

-- No máximo um perfil pronto de cada tipo por empresa.
CREATE UNIQUE INDEX uq_access_profiles_system_preset
  ON public.access_profiles USING btree (tenant_id, company_id, preset_key) WHERE is_system;

-- 2. Concessões.
CREATE TABLE public.access_profile_grants (
    profile_id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    resource text NOT NULL,
    actions text[] NOT NULL,
    own_only boolean DEFAULT false NOT NULL,
    CONSTRAINT access_profile_grants_pkey PRIMARY KEY (profile_id, resource),
    CONSTRAINT access_profile_grants_profile_fkey FOREIGN KEY (tenant_id, company_id, profile_id) REFERENCES public.access_profiles(tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT access_profile_grants_resource_check CHECK (resource IN ('customers', 'products', 'sales', 'purchases', 'inventory', 'pos', 'finance_receivables', 'finance_payables', 'bank_accounts', 'fiscal', 'reports', 'inbox', 'tasks', 'calendar', 'documents', 'contracts', 'sofia', 'settings', 'users', 'audit')),
    CONSTRAINT access_profile_grants_actions_check CHECK ((pg_catalog.cardinality(actions) > 0) AND (actions OPERATOR(pg_catalog.<@) ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[]))
);

CREATE INDEX idx_access_profile_grants_scope
  ON public.access_profile_grants USING btree (tenant_id, company_id, profile_id);

-- 3. Escopos (conta bancária e centro de custo).
CREATE TABLE public.access_profile_scopes (
    profile_id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    scope_type text NOT NULL,
    scope_id text NOT NULL,
    CONSTRAINT access_profile_scopes_pkey PRIMARY KEY (profile_id, scope_type, scope_id),
    CONSTRAINT access_profile_scopes_profile_fkey FOREIGN KEY (tenant_id, company_id, profile_id) REFERENCES public.access_profiles(tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT access_profile_scopes_scope_type_check CHECK (scope_type IN ('bank_account', 'cost_center')),
    CONSTRAINT access_profile_scopes_scope_id_check CHECK (pg_catalog.char_length(scope_id) BETWEEN 1 AND 200)
);

CREATE INDEX idx_access_profile_scopes_scope
  ON public.access_profile_scopes USING btree (tenant_id, company_id, profile_id);

-- 4. Perfil de cada membro. Sem ON DELETE: perfil em uso não sai (C4 responde 409 PROFILE_IN_USE).
ALTER TABLE public.company_memberships ADD COLUMN access_profile_id uuid;
ALTER TABLE public.company_memberships
  ADD CONSTRAINT company_memberships_access_profile_fkey FOREIGN KEY (tenant_id, company_id, access_profile_id) REFERENCES public.access_profiles(tenant_id, company_id, id);
CREATE INDEX idx_company_memberships_access_profile
  ON public.company_memberships USING btree (access_profile_id) WHERE (access_profile_id IS NOT NULL);

-- RLS por empresa nas 3 tabelas (padrão da 20261128110000). Preset do sistema não sai por DELETE.
ALTER TABLE public.access_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.access_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY access_profiles_app_read ON public.access_profiles FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY access_profiles_app_insert ON public.access_profiles FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY access_profiles_app_update ON public.access_profiles FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY access_profiles_app_delete ON public.access_profiles FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)) AND (NOT is_system));
CREATE POLICY access_profiles_migrator ON public.access_profiles TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.access_profile_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.access_profile_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY access_profile_grants_app_read ON public.access_profile_grants FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY access_profile_grants_app_insert ON public.access_profile_grants FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY access_profile_grants_app_update ON public.access_profile_grants FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY access_profile_grants_app_delete ON public.access_profile_grants FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY access_profile_grants_migrator ON public.access_profile_grants TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.access_profile_scopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.access_profile_scopes FORCE ROW LEVEL SECURITY;
CREATE POLICY access_profile_scopes_app_read ON public.access_profile_scopes FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY access_profile_scopes_app_insert ON public.access_profile_scopes FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY access_profile_scopes_app_update ON public.access_profile_scopes FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY access_profile_scopes_app_delete ON public.access_profile_scopes FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY access_profile_scopes_migrator ON public.access_profile_scopes TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: nada para PUBLIC; o app lê e mantém perfis (C4), sem TRUNCATE/REFERENCES/TRIGGER.
REVOKE ALL ON TABLE public.access_profiles FROM PUBLIC;
REVOKE ALL ON TABLE public.access_profiles FROM dz23_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.access_profiles TO dz23_app;
REVOKE ALL ON TABLE public.access_profile_grants FROM PUBLIC;
REVOKE ALL ON TABLE public.access_profile_grants FROM dz23_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.access_profile_grants TO dz23_app;
REVOKE ALL ON TABLE public.access_profile_scopes FROM PUBLIC;
REVOKE ALL ON TABLE public.access_profile_scopes FROM dz23_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.access_profile_scopes TO dz23_app;

-- 5. Os 8 perfis prontos em toda empresa existente.
INSERT INTO public.access_profiles (tenant_id, company_id, name, preset_key, is_system)
WITH company_scope AS (
  SELECT company.tenant_id, company.id::text AS company_id
  FROM public.companies AS company
  UNION
  SELECT membership.tenant_id, membership.company_id
  FROM public.company_memberships AS membership
)
SELECT company_scope.tenant_id, company_scope.company_id, preset.name, preset.preset_key, true
FROM company_scope
CROSS JOIN (VALUES
  ('dono', 'Dono'),
  ('administrador', 'Administrador'),
  ('financeiro', 'Financeiro'),
  ('vendedor', 'Vendedor'),
  ('comprador', 'Comprador'),
  ('atendente', 'Atendente'),
  ('contador', 'Contador'),
  ('somente_leitura', 'Somente leitura')
) AS preset(preset_key, name)
ORDER BY company_scope.tenant_id, company_scope.company_id, preset.preset_key;

-- 6. Concessões dos perfis prontos (iguais a backend/api/src/access-control/presets.ts).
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
  ('financeiro', 'finance_receivables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
  ('financeiro', 'finance_payables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
  ('financeiro', 'bank_accounts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
  ('financeiro', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
  ('financeiro', 'purchases', ARRAY['view']::text[], false),
  ('financeiro', 'fiscal', ARRAY['view']::text[], false),
  ('financeiro', 'reports', ARRAY['view']::text[], false),
  ('financeiro', 'audit', ARRAY['view']::text[], false),
  ('financeiro', 'documents', ARRAY['view', 'create']::text[], false),
  ('vendedor', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
  ('vendedor', 'products', ARRAY['view']::text[], false),
  ('vendedor', 'sales', ARRAY['view', 'create', 'edit']::text[], true),
  ('vendedor', 'inbox', ARRAY['view', 'create']::text[], false),
  ('vendedor', 'tasks', ARRAY['view', 'create', 'edit']::text[], false),
  ('vendedor', 'calendar', ARRAY['view', 'create', 'edit']::text[], false),
  ('comprador', 'purchases', ARRAY['view', 'create', 'edit']::text[], false),
  ('comprador', 'products', ARRAY['view', 'create', 'edit']::text[], false),
  ('comprador', 'inventory', ARRAY['view', 'create', 'edit']::text[], false),
  ('comprador', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
  ('comprador', 'finance_payables', ARRAY['view', 'create']::text[], false),
  ('atendente', 'inbox', ARRAY['view', 'create', 'edit']::text[], false),
  ('atendente', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
  ('atendente', 'tasks', ARRAY['view', 'create', 'edit']::text[], false),
  ('atendente', 'calendar', ARRAY['view', 'create', 'edit']::text[], false),
  ('atendente', 'sales', ARRAY['view']::text[], false),
  ('contador', 'finance_receivables', ARRAY['view']::text[], false),
  ('contador', 'finance_payables', ARRAY['view']::text[], false),
  ('contador', 'bank_accounts', ARRAY['view']::text[], false),
  ('contador', 'fiscal', ARRAY['view']::text[], false),
  ('contador', 'reports', ARRAY['view']::text[], false),
  ('contador', 'audit', ARRAY['view']::text[], false),
  ('contador', 'customers', ARRAY['view']::text[], false),
  ('contador', 'purchases', ARRAY['view']::text[], false),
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
  ('somente_leitura', 'sofia', ARRAY['view']::text[], false)
) AS preset_grant(preset_key, resource, actions, own_only) ON preset_grant.preset_key = profile.preset_key
WHERE profile.is_system;

-- 7. Cada membro ganha o perfil pronto do papel atual.
UPDATE public.company_memberships AS membership
   SET access_profile_id = profile.id
FROM (
  SELECT company_membership.id AS membership_id,
    CASE
      WHEN tenant_membership.role = 'tenant_owner' THEN 'dono'
      WHEN tenant_membership.role = 'tenant_admin' THEN 'administrador'
      WHEN company_membership.role = 'tenant_owner' THEN 'dono'
      WHEN company_membership.role = 'company_owner' THEN 'dono'
      WHEN company_membership.role = 'tenant_admin' THEN 'administrador'
      WHEN company_membership.role = 'company_admin' THEN 'administrador'
      WHEN company_membership.role = 'manager' THEN 'administrador'
      WHEN company_membership.role = 'financial' THEN 'financeiro'
      WHEN company_membership.role = 'sales' THEN 'vendedor'
      WHEN company_membership.role = 'operator' THEN 'atendente'
      WHEN company_membership.role = 'accountant' THEN 'contador'
      WHEN company_membership.role = 'viewer' THEN 'somente_leitura'
      WHEN company_membership.role = 'lawyer' THEN 'somente_leitura'
      ELSE 'somente_leitura'
    END AS preset_key
  FROM public.company_memberships AS company_membership
  LEFT JOIN public.tenant_memberships AS tenant_membership
    ON tenant_membership.tenant_id = company_membership.tenant_id
   AND tenant_membership.user_id = company_membership.user_id
   AND tenant_membership.status = 'active'
) AS mapped,
public.access_profiles AS profile
WHERE membership.id = mapped.membership_id
  AND membership.access_profile_id IS NULL
  AND profile.tenant_id = membership.tenant_id
  AND profile.company_id = membership.company_id
  AND profile.is_system
  AND profile.preset_key = mapped.preset_key;

-- Conferência final: falha (e desfaz tudo) se o resultado não for o esperado.
DO $f1c1_check$
DECLARE
  checked_table text;
  qualified text;
  bad bigint;
BEGIN
  FOREACH checked_table IN ARRAY ARRAY['access_profiles', 'access_profile_grants', 'access_profile_scopes'] LOOP
    qualified := 'public.' || checked_table;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class AS relation
      JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname = 'public' AND relation.relname = checked_table
        AND relation.relrowsecurity AND relation.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'DZ23_F1C1_RLS_NOT_FORCED:%', checked_table;
    END IF;
    SELECT pg_catalog.count(*) INTO bad
    FROM pg_catalog.pg_policies AS policy
    WHERE policy.schemaname = 'public' AND policy.tablename = checked_table
      AND policy.policyname IN (checked_table || '_app_read', checked_table || '_app_insert',
        checked_table || '_app_update', checked_table || '_app_delete', checked_table || '_migrator');
    IF bad <> 5 THEN
      RAISE EXCEPTION 'DZ23_F1C1_POLICIES_MISSING:%', checked_table;
    END IF;
    IF pg_catalog.has_table_privilege('public', qualified, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION 'DZ23_F1C1_PUBLIC_PRIVILEGE:%', checked_table;
    END IF;
    IF pg_catalog.has_table_privilege('dz23_app', qualified, 'TRUNCATE,REFERENCES,TRIGGER')
       OR NOT pg_catalog.has_table_privilege('dz23_app', qualified, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', qualified, 'INSERT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', qualified, 'UPDATE')
       OR NOT pg_catalog.has_table_privilege('dz23_app', qualified, 'DELETE') THEN
      RAISE EXCEPTION 'DZ23_F1C1_APP_PRIVILEGE:%', checked_table;
    END IF;
  END LOOP;

  SELECT pg_catalog.count(*) INTO bad
  FROM (
    SELECT company.tenant_id, company.id::text AS company_id FROM public.companies AS company
    UNION
    SELECT membership.tenant_id, membership.company_id FROM public.company_memberships AS membership
  ) AS company_scope
  WHERE (
    SELECT pg_catalog.count(*) FROM public.access_profiles AS profile
    WHERE profile.tenant_id = company_scope.tenant_id AND profile.company_id = company_scope.company_id
      AND profile.is_system
  ) <> 8;
  IF bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F1C1_PRESETS_MISSING:%', bad;
  END IF;

  SELECT pg_catalog.count(*) INTO bad
  FROM public.access_profiles AS profile
  JOIN (VALUES
    ('dono', 20),
    ('administrador', 20),
    ('financeiro', 9),
    ('vendedor', 6),
    ('comprador', 5),
    ('atendente', 5),
    ('contador', 8),
    ('somente_leitura', 17)
  ) AS expected(preset_key, grant_count) ON expected.preset_key = profile.preset_key
  WHERE profile.is_system
    AND (SELECT pg_catalog.count(*) FROM public.access_profile_grants AS profile_grant
         WHERE profile_grant.profile_id = profile.id) <> expected.grant_count;
  IF bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F1C1_PRESET_GRANTS_MISMATCH:%', bad;
  END IF;

  SELECT pg_catalog.count(*) INTO bad FROM public.company_memberships WHERE access_profile_id IS NULL;
  IF bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F1C1_MEMBER_WITHOUT_PROFILE:%', bad;
  END IF;
END
$f1c1_check$;

SET LOCAL search_path TO DEFAULT;
