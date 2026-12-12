-- F4-M5 (adendo DEC-69, REQ-F4-112): NFCom (modelo 62) a partir do ciclo de contrato — tabela oficial de classificação do
-- item (cClass) e os dados fiscais da NFCom em tabelas fiscais PRÓPRIAS (decisão 8 do adendo; não o catálogo). Migração para
-- a frente; roda na transação do motor, como dz23_migrator. Cria 2 tabelas e 1 função de gatilho; muda só os CHECK de tipo
-- das tabelas de referência. Nenhuma função é SECURITY DEFINER. Fonte: MOC NFCom 1.00a Anexo I
-- (evidencias/F04/K2/fontes/nfcom-moc-nfcom-anexo-i-leiaute-e-regras-de-validacao-v1-00a) e Informe Técnico NFCom 2025.001
-- v1.01 (cClass, sha256 a19bcb82…5572).
--
-- 1. fiscal_reference_codes e fiscal_reference_loads aceitam o tipo `nfcom_cclass` (7 dígitos, campo 94 do Anexo I). Os CHECK
--    do tipo e da forma do código são os de FISCAL_CODE_TYPES/FISCAL_CODE_PATTERNS (backend/shared/src/fiscal-codes.ts; o
--    teste estático confere a igualdade). A carga é do importar-tabelas-fiscais (manifesto versionado).
-- 2. public.fiscal_nfcom_product_profiles: perfil da NFCom por serviço do catálogo — cClass (7 dígitos), pré-pago (regra G87),
--    uMed (1 minuto, 2 MB, 3 GB, 4 unidade — campo 97) e se o contador marcou FUST/FUNTTEL (o cálculo recusa sem a lei: PEND-55).
--    Um perfil por item do catálogo (FK composta para public.catalog_items).
-- 3. public.fiscal_nfcom_subscribers: assinante do contrato (grupo assinante, campos 61–73) — iCodAssinante 1-15, tpAssinante
--    (1-8, 99), tpServUtil (1-7), município IBGE da instalação, terminal principal (7-12 dígitos) com a UF. Um por contrato (FK
--    composta para public.sales_contracts).
-- Gatilho de guarda (chaves imutáveis, versão de 1 em 1), sem DELETE nem TRUNCATE (dz23_private.f4_fiscal_reject_mutation).
-- RLS ENABLE + FORCE com políticas por dz23.tenant_id/dz23.company_id; GRANT mínimo a dz23_app (sem DELETE).
--
-- Reversão manual: scripts/down/20261210001400_f4_nfcom.sql (recusa com dado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m5_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_NFCOM_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.fiscal_reference_codes', 'public.fiscal_reference_loads', 'public.catalog_items', 'public.sales_contracts'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_NFCOM_DEPENDENCY_MISSING:%', dependency;
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_NFCOM_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_reject_mutation() (20261210000400)';
  END IF;
END
$f4m5_role$;

-- 1. Tabela oficial de cClass ------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_reference_codes
  DROP CONSTRAINT fiscal_reference_codes_type_check,
  DROP CONSTRAINT fiscal_reference_codes_code_check;

ALTER TABLE public.fiscal_reference_codes
  ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib', 'cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs', 'ibge_municipio', 'uf', 'lc116', 'tipi', 'ind_op', 'ctribnac', 'cenq', 'pais_bacen', 'nfcom_cclass'));

ALTER TABLE public.fiscal_reference_codes
  ADD CONSTRAINT fiscal_reference_codes_code_check CHECK (
    (code_type = 'ncm' AND code ~ '^[0-9]{8}$')
    OR (code_type = 'cest' AND code ~ '^[0-9]{7}$')
    OR (code_type = 'nbs' AND code ~ '^[0-9]{9}$')
    OR (code_type = 'cclasstrib' AND code ~ '^[0-9]{6}$')
    OR (code_type = 'cfop' AND code ~ '^[123567][0-9]{3}$')
    OR (code_type = 'cst_icms' AND code ~ '^[0-9]{2}$')
    OR (code_type = 'csosn' AND code ~ '^[0-9]{3}$')
    OR (code_type = 'cst_ipi' AND code ~ '^[0-9]{2}$')
    OR (code_type = 'cst_pis_cofins' AND code ~ '^[0-9]{2}$')
    OR (code_type = 'cst_ibscbs' AND code ~ '^[0-9]{3}$')
    OR (code_type = 'ibge_municipio' AND code ~ '^[0-9]{7}$')
    OR (code_type = 'uf' AND code ~ '^[A-Z]{2}$')
    OR (code_type = 'lc116' AND code ~ '^[0-9]{4}$')
    OR (code_type = 'tipi' AND code ~ '^[0-9]{8}$')
    OR (code_type = 'ind_op' AND code ~ '^[0-9]{6}$')
    OR (code_type = 'ctribnac' AND code ~ '^[0-9]{6}$')
    OR (code_type = 'cenq' AND code ~ '^[0-9]{3}$')
    OR (code_type = 'pais_bacen' AND code ~ '^[0-9]{4}$')
    OR (code_type = 'nfcom_cclass' AND code ~ '^[0-9]{7}$')
  );

ALTER TABLE public.fiscal_reference_loads
  DROP CONSTRAINT fiscal_reference_loads_type_check;

ALTER TABLE public.fiscal_reference_loads
  ADD CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib', 'cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs', 'ibge_municipio', 'uf', 'lc116', 'tipi', 'ind_op', 'ctribnac', 'cenq', 'pais_bacen', 'nfcom_cclass'));

-- 2. Perfil da NFCom por serviço do catálogo ---------------------------------------------------------------------------
CREATE TABLE public.fiscal_nfcom_product_profiles (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    product_id uuid NOT NULL,
    cclass text NOT NULL,
    prepaid boolean DEFAULT false NOT NULL,
    unit text NOT NULL,
    fust_funttel boolean DEFAULT false NOT NULL,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fiscal_nfcom_product_profiles_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_nfcom_product_profiles_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_nfcom_product_profiles_product_key UNIQUE (tenant_id, company_id, product_id),
    CONSTRAINT fiscal_nfcom_product_profiles_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.catalog_items (tenant_id, company_id, id),
    CONSTRAINT fiscal_nfcom_product_profiles_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    -- cClass: 7 dígitos (Anexo I, campo 94); a existência na tabela oficial é conferida na emissão, pela data do fato.
    CONSTRAINT fiscal_nfcom_product_profiles_cclass_check CHECK (cclass ~ '^[0-9]{7}$'::text),
    -- uMed (Anexo I, campo 97, D17): 1 minuto, 2 MB, 3 GB, 4 unidade.
    CONSTRAINT fiscal_nfcom_product_profiles_unit_check CHECK (unit = ANY (ARRAY['1'::text, '2'::text, '3'::text, '4'::text])),
    CONSTRAINT fiscal_nfcom_product_profiles_text_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)),
    CONSTRAINT fiscal_nfcom_product_profiles_row_version_check CHECK (row_version BETWEEN 1 AND 1000000)
);

COMMENT ON TABLE public.fiscal_nfcom_product_profiles IS
  'F4-M5 (DEC-69): perfil da NFCom por serviço do catálogo (cClass, pré-pago, uMed, FUST/FUNTTEL marcado pelo contador). Tabela fiscal própria (decisão 8).';

-- 3. Assinante do contrato --------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_nfcom_subscribers (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    contract_id uuid NOT NULL,
    subscriber_code text NOT NULL,
    subscriber_type text NOT NULL,
    service_type text NOT NULL,
    service_city_ibge text NOT NULL,
    main_terminal text,
    main_terminal_uf text,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fiscal_nfcom_subscribers_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_nfcom_subscribers_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_nfcom_subscribers_contract_key UNIQUE (tenant_id, company_id, contract_id),
    CONSTRAINT fiscal_nfcom_subscribers_contract_fkey FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES public.sales_contracts (tenant_id, company_id, id),
    CONSTRAINT fiscal_nfcom_subscribers_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    -- iCodAssinante 1-15 (campo 62, ER57); tpAssinante (campo 63, D16); tpServUtil (campo 64, D23).
    CONSTRAINT fiscal_nfcom_subscribers_code_check CHECK (pg_catalog.char_length(pg_catalog.btrim(subscriber_code)) BETWEEN 1 AND 15
      AND subscriber_code = pg_catalog.btrim(subscriber_code)),
    CONSTRAINT fiscal_nfcom_subscribers_type_check CHECK (subscriber_type = ANY (ARRAY['1'::text, '2'::text, '3'::text, '4'::text, '5'::text, '6'::text, '7'::text, '8'::text, '99'::text])),
    CONSTRAINT fiscal_nfcom_subscribers_service_check CHECK (service_type = ANY (ARRAY['1'::text, '2'::text, '3'::text, '4'::text, '5'::text, '6'::text, '7'::text])),
    CONSTRAINT fiscal_nfcom_subscribers_city_check CHECK (service_city_ibge ~ '^[0-9]{7}$'::text),
    -- NroTermPrinc 7-12 (campo 69) e cUF (campo 70) vêm juntos.
    CONSTRAINT fiscal_nfcom_subscribers_terminal_check CHECK (((main_terminal IS NULL) AND (main_terminal_uf IS NULL))
      OR ((main_terminal IS NOT NULL) AND (main_terminal_uf IS NOT NULL) AND (main_terminal ~ '^[0-9]{7,12}$'::text) AND (main_terminal_uf ~ '^[A-Z]{2}$'::text))),
    CONSTRAINT fiscal_nfcom_subscribers_text_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)),
    CONSTRAINT fiscal_nfcom_subscribers_row_version_check CHECK (row_version BETWEEN 1 AND 1000000)
);

COMMENT ON TABLE public.fiscal_nfcom_subscribers IS
  'F4-M5 (DEC-69): assinante da NFCom por contrato (grupo assinante do MOC NFCom 1.00a Anexo I). Tabela fiscal própria (decisão 8).';

-- Guarda: chaves imutáveis e versão de 1 em 1. SECURITY INVOKER.
CREATE FUNCTION dz23_private.f4_nfcom_setup_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (TG_TABLE_NAME = 'fiscal_nfcom_product_profiles' AND (pg_catalog.to_jsonb(NEW) ->> 'product_id') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) ->> 'product_id'))
     OR (TG_TABLE_NAME = 'fiscal_nfcom_subscribers' AND (pg_catalog.to_jsonb(NEW) ->> 'contract_id') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) ->> 'contract_id')) THEN
    RAISE EXCEPTION 'NFCOM_SETUP_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_NFCOM_SETUP_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa, serviço/contrato e criação do cadastro da NFCom não mudam.';
  END IF;
  IF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
    RAISE EXCEPTION 'NFCOM_SETUP_VERSION' USING ERRCODE = '40001', HINT = 'DZ23_NFCOM_SETUP_VERSION',
      DETAIL = 'Toda alteração do cadastro da NFCom grava a versão seguinte.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_nfcom_setup_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_nfcom_setup_guard() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_nfcom_product_profiles_guard BEFORE UPDATE ON public.fiscal_nfcom_product_profiles FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_nfcom_setup_guard();
CREATE TRIGGER trg_fiscal_nfcom_product_profiles_no_delete BEFORE DELETE ON public.fiscal_nfcom_product_profiles FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_nfcom_product_profiles_no_truncate BEFORE TRUNCATE ON public.fiscal_nfcom_product_profiles FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_nfcom_subscribers_guard BEFORE UPDATE ON public.fiscal_nfcom_subscribers FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_nfcom_setup_guard();
CREATE TRIGGER trg_fiscal_nfcom_subscribers_no_delete BEFORE DELETE ON public.fiscal_nfcom_subscribers FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_nfcom_subscribers_no_truncate BEFORE TRUNCATE ON public.fiscal_nfcom_subscribers FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 4. RLS e privilégios -------------------------------------------------------------------------------------------------
DO $f4m5_rls$
DECLARE
  v_table text;
  v_using constant text := '(tenant_id = pg_catalog.current_setting(''dz23.tenant_id''::text, true)) AND (company_id = pg_catalog.current_setting(''dz23.company_id''::text, true))';
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fiscal_nfcom_product_profiles', 'fiscal_nfcom_subscribers'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR SELECT TO dz23_app USING (%s)', v_table || '_app_select', v_table, v_using);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR INSERT TO dz23_app WITH CHECK (%s)', v_table || '_app_insert', v_table, v_using);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR UPDATE TO dz23_app USING (%s) WITH CHECK (%s)', v_table || '_app_update', v_table, v_using, v_using);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I TO dz23_migrator USING (true) WITH CHECK (true)', v_table || '_migrator', v_table);
    -- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT.
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', v_table);
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker', v_table);
    EXECUTE pg_catalog.format('GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app', v_table);
  END LOOP;
END
$f4m5_rls$;

GRANT UPDATE (cclass, prepaid, unit, fust_funttel, row_version, updated_by) ON TABLE public.fiscal_nfcom_product_profiles TO dz23_app;
GRANT UPDATE (subscriber_code, subscriber_type, service_type, service_city_ibge, main_terminal, main_terminal_uf, row_version, updated_by)
  ON TABLE public.fiscal_nfcom_subscribers TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. --------------------------------------------------
DO $f4m5_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_role text;
  v_column text;
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS c
       WHERE c.contype = 'c'
         AND ((c.conrelid = 'public.fiscal_reference_codes'::pg_catalog.regclass AND c.conname IN ('fiscal_reference_codes_type_check', 'fiscal_reference_codes_code_check'))
           OR (c.conrelid = 'public.fiscal_reference_loads'::pg_catalog.regclass AND c.conname = 'fiscal_reference_loads_type_check'))
         AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%nfcom_cclass%') <> 3 THEN
    RAISE EXCEPTION 'DZ23_F4_NFCOM_CHECK_MISSING';
  END IF;
  FOREACH v_table IN ARRAY ARRAY['fiscal_nfcom_product_profiles', 'fiscal_nfcom_subscribers'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = pg_catalog.to_regclass('public.' || v_table) AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F4_NFCOM_RLS_MISSING:%', v_table;
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = pg_catalog.to_regclass('public.' || v_table)) <> 4 THEN
      RAISE EXCEPTION 'DZ23_F4_NFCOM_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
        RAISE EXCEPTION 'DZ23_F4_NFCOM_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT,INSERT') THEN
      RAISE EXCEPTION 'DZ23_F4_NFCOM_PRIVILEGE:dz23_app:select-insert:%', v_table;
    END IF;
    FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'created_at', 'created_by', 'updated_at'] LOOP
      IF pg_catalog.has_column_privilege('dz23_app', 'public.' || v_table, v_column, 'UPDATE') THEN
        RAISE EXCEPTION 'DZ23_F4_NFCOM_PRIVILEGE:dz23_app:%:%', v_table, v_column;
      END IF;
    END LOOP;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
         WHERE t.tgrelid = pg_catalog.to_regclass('public.' || v_table) AND NOT t.tgisinternal AND t.tgenabled <> 'D'
           AND t.tgname = ANY (ARRAY['trg_' || v_table || '_guard', 'trg_' || v_table || '_no_delete', 'trg_' || v_table || '_no_truncate'])) <> 3 THEN
      RAISE EXCEPTION 'DZ23_F4_NFCOM_TRIGGER_MISSING:%', v_table;
    END IF;
  END LOOP;
  IF pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_nfcom_product_profiles', 'product_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_nfcom_subscribers', 'contract_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_NFCOM_PRIVILEGE:dz23_app:chave-imutavel';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = 'dz23_private.f4_nfcom_setup_guard()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
       AND p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner)) THEN
    RAISE EXCEPTION 'DZ23_F4_NFCOM_FUNCTION_UNSAFE';
  END IF;
END
$f4m5_check$;

SET LOCAL search_path TO DEFAULT;
