-- F1-A4: ramo da empresa gravado e editável. Migração para a frente; roda na transação do motor,
-- como dz23_migrator. Só acrescenta colunas e constraints; não apaga nem reescreve dado.
--
-- 1. company_settings ganha o ramo (business_branch), o subtipo (business_subtype, sempre do
--    próprio ramo), a origem (branch_source: sugerido pelo CNAE ou escolhido na mão), a data em
--    que o dono confirmou (branch_confirmed_at), os CNAEs secundários (cnae_secondary) e o estado
--    do primeiro uso (onboarding_state). O ramo só muda ordem e destaque (DEC-63): nada aqui
--    bloqueia acesso.
-- 2. companies ganha type, que acompanha o ramo gravado (comercio/industria → commerce,
--    servicos → services, misto → services_and_commerce). Até hoje o tipo não era gravado e a API
--    devolvia services_and_commerce para toda empresa; NULL continua significando isso.
--
-- As duas tabelas já têm RLS forçado e as políticas <tabela>_app_* da C4 e da linha de base, por
-- empresa (dz23.tenant_id + dz23.company_id). Colunas novas herdam o GRANT de tabela existente;
-- nenhum GRANT novo. A conferência final falha (e desfaz tudo) se o RLS ou as políticas tiverem
-- saído do lugar, ou se PUBLIC tiver qualquer privilégio nas duas tabelas.
--
-- lock_timeout curto: ADD COLUMN/ADD CONSTRAINT pegam ACCESS EXCLUSIVE; com fila de bloqueio,
-- falha rápido em vez de parar a API. As constraints novas só aceitam NULL nas linhas antigas.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f1a4_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F1A4_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.company_settings') IS NULL OR pg_catalog.to_regclass('public.companies') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F1A4_TABLE_MISSING';
  END IF;
END
$f1a4_role$;

ALTER TABLE public.company_settings
  ADD COLUMN business_branch text,
  ADD COLUMN business_subtype text,
  ADD COLUMN branch_source text,
  ADD COLUMN branch_confirmed_at timestamp with time zone,
  ADD COLUMN cnae_secondary text[] DEFAULT '{}'::text[] NOT NULL,
  ADD COLUMN onboarding_state jsonb DEFAULT '{}'::jsonb NOT NULL;

ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_business_branch_check CHECK ((business_branch IS NULL) OR (business_branch = ANY (ARRAY['comercio', 'servicos', 'industria', 'misto']::text[]))),
  ADD CONSTRAINT company_settings_business_subtype_check CHECK ((business_subtype IS NULL) OR
    ((business_branch = 'comercio') AND (business_subtype = ANY (ARRAY['varejo', 'atacado', 'alimentacao_varejo', 'loja_virtual']::text[]))) OR
    ((business_branch = 'servicos') AND (business_subtype = ANY (ARRAY['servicos_profissionais', 'assistencia_tecnica', 'obras_instalacoes', 'servicos_gerais']::text[]))) OR
    ((business_branch = 'industria') AND (business_subtype = ANY (ARRAY['fabricacao_leve']::text[])))),
  ADD CONSTRAINT company_settings_branch_source_check CHECK ((branch_source IS NULL) OR (branch_source = ANY (ARRAY['cnae', 'manual']::text[]))),
  ADD CONSTRAINT company_settings_onboarding_state_object_check CHECK (jsonb_typeof(onboarding_state) = 'object');

ALTER TABLE public.companies
  ADD COLUMN type text;

ALTER TABLE public.companies
  ADD CONSTRAINT companies_type_check CHECK ((type IS NULL) OR (type = ANY (ARRAY['services', 'commerce', 'services_and_commerce', 'internal']::text[])));

-- Conferência final, falha fechada: colunas no lugar, RLS ligado e forçado, as políticas por
-- empresa intactas e nenhum privilégio para PUBLIC. Qualquer desvio desfaz a migração inteira.
DO $f1a4_check$
DECLARE
  missing text;
  target text;
BEGIN
  SELECT pg_catalog.string_agg(expected.name, ', ')
    INTO missing
    FROM (VALUES ('business_branch', 'text'), ('business_subtype', 'text'), ('branch_source', 'text'),
                 ('branch_confirmed_at', 'timestamp with time zone'), ('cnae_secondary', 'text[]'),
                 ('onboarding_state', 'jsonb')) AS expected(name, type_name)
   WHERE NOT EXISTS (
     SELECT 1
       FROM pg_catalog.pg_attribute attribute
      WHERE attribute.attrelid = 'public.company_settings'::pg_catalog.regclass
        AND attribute.attname = expected.name
        AND NOT attribute.attisdropped
        AND pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) = expected.type_name);
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F1A4_COLUMN_MISSING:%', missing;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute attribute
     WHERE attribute.attrelid = 'public.companies'::pg_catalog.regclass
       AND attribute.attname = 'type' AND NOT attribute.attisdropped
       AND pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) = 'text') THEN
    RAISE EXCEPTION 'DZ23_F1A4_COLUMN_MISSING:companies.type';
  END IF;

  FOREACH target IN ARRAY ARRAY['public.company_settings', 'public.companies'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class relation
       WHERE relation.oid = pg_catalog.to_regclass(target)
         AND relation.relrowsecurity AND relation.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F1A4_RLS_NOT_FORCED:%', target;
    END IF;
    IF EXISTS (
      SELECT 1
        FROM pg_catalog.pg_class relation
             CROSS JOIN LATERAL pg_catalog.aclexplode(relation.relacl) acl
       WHERE relation.oid = pg_catalog.to_regclass(target)
         AND acl.grantee = 0) THEN
      RAISE EXCEPTION 'DZ23_F1A4_PUBLIC_PRIVILEGE:%', target;
    END IF;
  END LOOP;

  -- company_settings_app_scope: dz23_app, todos os comandos, tenant E empresa no USING e no CHECK.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies policy
     WHERE policy.schemaname = 'public' AND policy.tablename = 'company_settings'
       AND policy.policyname = 'company_settings_app_scope'
       AND policy.cmd = 'ALL' AND policy.roles = ARRAY['dz23_app']::name[]
       AND pg_catalog.strpos(policy.qual, 'current_setting(''dz23.tenant_id''::text, true)') > 0
       AND pg_catalog.strpos(policy.qual, 'current_setting(''dz23.company_id''::text, true)') > 0
       AND pg_catalog.strpos(policy.with_check, 'current_setting(''dz23.tenant_id''::text, true)') > 0
       AND pg_catalog.strpos(policy.with_check, 'current_setting(''dz23.company_id''::text, true)') > 0) THEN
    RAISE EXCEPTION 'DZ23_F1A4_POLICY_CHANGED:company_settings_app_scope';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies policy
     WHERE policy.schemaname = 'public' AND policy.tablename = 'company_settings'
       AND policy.policyname = 'company_settings_migrator' AND policy.roles = ARRAY['dz23_migrator']::name[]) THEN
    RAISE EXCEPTION 'DZ23_F1A4_POLICY_CHANGED:company_settings_migrator';
  END IF;
  -- companies_app_update: a escrita do tipo só passa na empresa do escopo.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies policy
     WHERE policy.schemaname = 'public' AND policy.tablename = 'companies'
       AND policy.policyname = 'companies_app_update'
       AND policy.cmd = 'UPDATE' AND policy.roles = ARRAY['dz23_app']::name[]
       AND pg_catalog.strpos(policy.qual, 'current_setting(''dz23.company_id''::text, true)') > 0
       AND pg_catalog.strpos(policy.with_check, 'current_setting(''dz23.company_id''::text, true)') > 0) THEN
    RAISE EXCEPTION 'DZ23_F1A4_POLICY_CHANGED:companies_app_update';
  END IF;
  -- Nenhuma política permissiva nova de dz23_app (FOR ALL/UPDATE) sem escopo de empresa nas duas tabelas.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies policy
     WHERE policy.schemaname = 'public' AND policy.tablename IN ('company_settings', 'companies')
       AND 'dz23_app' = ANY (policy.roles)
       AND policy.cmd IN ('ALL', 'UPDATE')
       AND (policy.qual IS NULL OR pg_catalog.strpos(policy.qual, 'current_setting(''dz23.company_id''::text, true)') = 0)) THEN
    RAISE EXCEPTION 'DZ23_F1A4_POLICY_WITHOUT_COMPANY_SCOPE';
  END IF;
END
$f1a4_check$;

SET LOCAL search_path TO DEFAULT;
