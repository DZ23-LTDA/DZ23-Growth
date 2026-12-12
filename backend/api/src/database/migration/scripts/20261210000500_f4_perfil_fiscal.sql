-- F4-C2: perfil fiscal do estabelecimento, versionado e bi-temporal, e regras por operação (natureza de operação)
-- (ADR-0004 §2.1–§2.3; DEC-69). Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 2 tabelas
-- e 4 funções e faz o backfill; não altera tabela existente nem apaga dado.
--
-- 1. public.fiscal_profile_versions — perfil fiscal por ESTABELECIMENTO (RLS por dz23.tenant_id/dz23.company_id):
--    regime (mesma lista de TaxRegime da C1), CRT, regime de PIS/COFINS, regime de IBS/CBS, retenção padrão de ISS,
--    "CSC da NFC-e configurado" (só sim/não; o CSC fica cifrado na conexão, D6), provedor reserva (DEC-69:
--    fiscal_provider_override NULL = open_notas_br; 'focus_nfe' = reserva) e ambiente de emissão (homologacao/producao).
--    Vigência (valid_from inclusivo, valid_to exclusivo) × conhecimento (recorded_at, superseded_at); EXCLUDE USING gist
--    (btree_gist, baseline): o mesmo estabelecimento não tem duas versões com vigência E conhecimento sobrepostos.
--    CHECK de coerência: CRT 3 ⇔ regime normal; PIS/COFINS 'simples' e IBS/CBS ≠ 'regular' ⇔ Simples/MEI.
-- 2. public.fiscal_operation_rules — regras por operação da EMPRESA (RLS): nome, modelo, finalidade, CFOP por
--    abrangência (interno 1/5, interestadual 2/6, exportação 3/7; NFS-e sem CFOP), tributos (taxes jsonb conferido por
--    dz23_private.f4_operation_rule_taxes_is_valid: CST/CSOSN, alíquota e redução em ppm inteiro 0..1.000.000,
--    cBenef, LC 116, cClassTrib, CST IBS/CBS), vigência × conhecimento, versão por regra (rule_id, version). EXCLUDE:
--    duas regras com o mesmo nome (sem caixa) e vigência e conhecimento sobrepostos.
--    Gatilho dz23_private.f4_fiscal_profile_guard (as duas tabelas): recorded_at = instante da transação; versão de
--    regra N > 1 só se a N−1 foi fechada NESTA transação; UPDATE só fecha a versão corrente, uma vez, com o instante da
--    transação (o valor pedido é ignorado); conteúdo nunca muda; DELETE recusado; TRUNCATE recusado
--    (dz23_private.f4_fiscal_reject_mutation, da C1).
--    Correção: na MESMA transação e NESTA ordem — fecha a corrente (superseded_at = T), depois insere (recorded_at = T).
-- 3. dz23_private.f4_c2_backfill_fiscal_profiles(p_tenant_id): uma versão por estabelecimento a partir de
--    company_settings.tax_regime (linha ativa), válida desde 2026-01-01 (o cadastro não tem data de abertura), motivo
--    'migracao F4', homologação e sem reserva. Estabelecimento de empresa sem regime NÃO ganha versão: entra em
--    public.legacy_migration_reports (migration '20261210000500') com o aviso REGIME_AUSENTE ("Configure o regime
--    tributário"; a emissão recusa com FISCAL_PROFILE_MISSING). E as regras por operação PADRÃO de toda empresa, SEM
--    alíquota e SEM CST (só nome, modelo, finalidade e o CFOP do texto oficial da tabela CFOP), com id determinístico
--    (dz23_private.deterministic_uuid('dz23:f4:operation-rule-default:v1', tenant, empresa, chave)), o mesmo do TS.
--    Repetir não duplica. Cada versão criada grava 'fiscal_rule.profile.backfill' e cada empresa com regras criadas
--    grava 'fiscal_rule.operation_rule.backfill' na audit_trail. SECURITY INVOKER (roda como o migrador); ninguém além
--    do dono executa.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, exclusões, funções (dono, search_path, ACL) e dono
-- de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- Nenhuma função desta migração é SECURITY DEFINER. Nenhuma alíquota legal: os ppm são configuração da empresa.
-- lock_timeout curto: só cria objetos novos. Reversão manual: scripts/down/20261210000500_f4_perfil_fiscal.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4c2_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.company_establishments', 'public.company_settings', 'public.companies', 'public.audit_trail',
                                    'public.legacy_migration_reports', 'public.fiscal_company_tax_rules'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210000400 (regras e cálculos) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.deterministic_uuid(text, text[])') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_DEPENDENCY_MISSING:%', 'id determinístico e gatilho só-inserção da C1';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'btree_gist') THEN
    RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_DEPENDENCY_MISSING:%', 'btree_gist';
  END IF;
END
$f4c2_role$;

-- 1. Tributos da regra por operação ---------------------------------------------------------------------------------
-- Mesmas chaves e formas de backend/api/src/fiscal/profile/operation-rule.service.ts (o teste estático confere).
-- IMMUTABLE e EXECUTE para dz23_app: o CHECK da tabela roda com o papel de quem grava.
CREATE FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(p_taxes jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $taxes$
DECLARE
  v_group text;
  v_groups constant jsonb := '{
    "icms": ["cst", "csosn", "ratePpm", "baseReductionPpm", "cBenef"],
    "ipi": ["cst", "useTipi"],
    "pisCofins": ["cst"],
    "iss": ["lc116", "ratePpm", "retained", "municipalTaxCode"],
    "ibsCbs": ["cstIbsCbs", "cclasstrib"]
  }'::jsonb;
  v_keys text[];
  v_value jsonb;
BEGIN
  IF p_taxes IS NULL OR jsonb_typeof(p_taxes) <> 'object'
     OR (SELECT count(*) FROM jsonb_object_keys(p_taxes)) <> 5 OR NOT (p_taxes ?& ARRAY['icms', 'ipi', 'pisCofins', 'iss', 'ibsCbs']) THEN
    RETURN false;
  END IF;
  FOR v_group IN SELECT jsonb_object_keys(v_groups) LOOP
    v_keys := ARRAY(SELECT jsonb_array_elements_text(v_groups -> v_group));
    IF jsonb_typeof(p_taxes -> v_group) <> 'object'
       OR (SELECT count(*) FROM jsonb_object_keys(p_taxes -> v_group)) <> cardinality(v_keys)
       OR NOT ((p_taxes -> v_group) ?& v_keys) THEN
      RETURN false;
    END IF;
  END LOOP;

  -- Códigos: texto com a forma do leiaute ou null.
  FOREACH v_value IN ARRAY ARRAY[p_taxes #> '{icms,cst}', p_taxes #> '{ipi,cst}', p_taxes #> '{pisCofins,cst}'] LOOP
    IF NOT (jsonb_typeof(v_value) = 'null' OR (jsonb_typeof(v_value) = 'string' AND (v_value #>> '{}') ~ '^[0-9]{2}$')) THEN RETURN false; END IF;
  END LOOP;
  FOREACH v_value IN ARRAY ARRAY[p_taxes #> '{icms,csosn}', p_taxes #> '{ibsCbs,cstIbsCbs}'] LOOP
    IF NOT (jsonb_typeof(v_value) = 'null' OR (jsonb_typeof(v_value) = 'string' AND (v_value #>> '{}') ~ '^[0-9]{3}$')) THEN RETURN false; END IF;
  END LOOP;
  v_value := p_taxes #> '{ibsCbs,cclasstrib}';
  IF NOT (jsonb_typeof(v_value) = 'null' OR (jsonb_typeof(v_value) = 'string' AND (v_value #>> '{}') ~ '^[0-9]{6}$')) THEN RETURN false; END IF;
  v_value := p_taxes #> '{iss,lc116}';
  IF NOT (jsonb_typeof(v_value) = 'null' OR (jsonb_typeof(v_value) = 'string' AND (v_value #>> '{}') ~ '^[0-9]{4}$')) THEN RETURN false; END IF;
  v_value := p_taxes #> '{icms,cBenef}';
  IF NOT (jsonb_typeof(v_value) = 'null' OR (jsonb_typeof(v_value) = 'string' AND (v_value #>> '{}') ~ '^[A-Z]{2}[A-Z0-9]{6}$')) THEN RETURN false; END IF;
  v_value := p_taxes #> '{iss,municipalTaxCode}';
  IF NOT (jsonb_typeof(v_value) = 'null' OR (jsonb_typeof(v_value) = 'string' AND btrim(v_value #>> '{}') <> '' AND char_length(v_value #>> '{}') <= 20)) THEN
    RETURN false;
  END IF;

  -- Alíquotas em ppm inteiro (null = sem alíquota configurada); redução sempre número.
  FOREACH v_value IN ARRAY ARRAY[p_taxes #> '{icms,ratePpm}', p_taxes #> '{iss,ratePpm}'] LOOP
    IF NOT (jsonb_typeof(v_value) = 'null'
            OR (jsonb_typeof(v_value) = 'number' AND (v_value #>> '{}') ~ '^[0-9]{1,7}$' AND (v_value #>> '{}')::integer <= 1000000)) THEN
      RETURN false;
    END IF;
  END LOOP;
  v_value := p_taxes #> '{icms,baseReductionPpm}';
  IF NOT (jsonb_typeof(v_value) = 'number' AND (v_value #>> '{}') ~ '^[0-9]{1,7}$' AND (v_value #>> '{}')::integer <= 1000000) THEN RETURN false; END IF;

  -- Booleanos.
  IF jsonb_typeof(p_taxes #> '{ipi,useTipi}') <> 'boolean' THEN RETURN false; END IF;
  IF jsonb_typeof(p_taxes #> '{iss,retained}') NOT IN ('boolean', 'null') THEN RETURN false; END IF;
  RETURN true;
END;
$taxes$;
ALTER FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(jsonb) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(jsonb) TO dz23_app;

-- 2. Perfil fiscal por estabelecimento ----------------------------------------------------------------------------
CREATE TABLE public.fiscal_profile_versions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    establishment_id uuid NOT NULL,
    regime text NOT NULL,
    crt text NOT NULL,
    pis_cofins_regime text NOT NULL,
    ibs_cbs_regime text NOT NULL,
    iss_retention_default boolean DEFAULT false NOT NULL,
    nfce_csc_configured boolean DEFAULT false NOT NULL,
    fiscal_provider_override text,
    emission_environment text DEFAULT 'homologacao'::text NOT NULL,
    valid_from date NOT NULL,
    valid_to date,
    reason text NOT NULL,
    request_key uuid,
    request_sha256 text,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    superseded_at timestamp with time zone,
    superseded_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_profile_versions_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_profile_versions_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_profile_versions_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id)
      REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_profile_versions_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fiscal_profile_versions_regime_check CHECK (regime = ANY (ARRAY['simples_nacional'::text, 'simples_excesso_sublimite'::text, 'mei'::text, 'lucro_presumido'::text, 'lucro_real'::text, 'imune_isenta'::text])),
    CONSTRAINT fiscal_profile_versions_crt_check CHECK (crt = ANY (ARRAY['1'::text, '2'::text, '3'::text, '4'::text])),
    CONSTRAINT fiscal_profile_versions_pis_cofins_regime_check CHECK (pis_cofins_regime = ANY (ARRAY['cumulativo'::text, 'nao_cumulativo'::text, 'simples'::text])),
    CONSTRAINT fiscal_profile_versions_ibs_cbs_regime_check CHECK (ibs_cbs_regime = ANY (ARRAY['regular'::text, 'simples'::text, 'simples_hibrido'::text])),
    CONSTRAINT fiscal_profile_versions_coherence_check CHECK (
      ((regime = ANY (ARRAY['simples_nacional'::text, 'simples_excesso_sublimite'::text, 'mei'::text])) = (crt <> '3'::text))
      AND ((regime <> 'simples_nacional'::text) OR (crt = '1'::text))
      AND ((regime <> 'simples_excesso_sublimite'::text) OR (crt = '2'::text))
      AND ((regime = ANY (ARRAY['simples_nacional'::text, 'simples_excesso_sublimite'::text, 'mei'::text])) = (pis_cofins_regime = 'simples'::text))
      AND ((regime = ANY (ARRAY['simples_nacional'::text, 'simples_excesso_sublimite'::text, 'mei'::text])) = (ibs_cbs_regime <> 'regular'::text))),
    CONSTRAINT fiscal_profile_versions_provider_check CHECK ((fiscal_provider_override IS NULL) OR (fiscal_provider_override = 'focus_nfe'::text)),
    CONSTRAINT fiscal_profile_versions_environment_check CHECK (emission_environment = ANY (ARRAY['homologacao'::text, 'producao'::text])),
    CONSTRAINT fiscal_profile_versions_validity_check CHECK ((valid_to IS NULL) OR (valid_to > valid_from)),
    CONSTRAINT fiscal_profile_versions_knowledge_check CHECK (((superseded_at IS NULL) AND (superseded_by IS NULL))
      OR ((superseded_at >= recorded_at) AND (pg_catalog.btrim(superseded_by) <> ''::text) AND (pg_catalog.char_length(superseded_by) <= 200))),
    CONSTRAINT fiscal_profile_versions_request_check CHECK (((request_key IS NULL) AND (request_sha256 IS NULL))
      OR ((request_key IS NOT NULL) AND (request_sha256 ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT fiscal_profile_versions_text_check CHECK (pg_catalog.btrim(reason) <> ''::text AND pg_catalog.char_length(reason) <= 500
      AND pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT fiscal_profile_versions_no_overlap EXCLUDE USING gist (
      tenant_id WITH =, company_id WITH =, ((establishment_id)::text) WITH =,
      pg_catalog.daterange(valid_from, valid_to, '[)'::text) WITH &&,
      pg_catalog.tstzrange(recorded_at, superseded_at, '[)'::text) WITH &&)
);

COMMENT ON TABLE public.fiscal_profile_versions IS
  'F4-C2 (ADR-0004, DEC-69): perfil fiscal do estabelecimento (regime, CRT, PIS/COFINS, IBS/CBS, ISS, provedor reserva, ambiente), versionado e bi-temporal (vigência × conhecimento). Mudança = versão nova; nunca apagado.';

CREATE INDEX fiscal_profile_versions_lookup_idx ON public.fiscal_profile_versions USING btree (tenant_id, company_id, establishment_id, valid_from);
CREATE UNIQUE INDEX fiscal_profile_versions_request_key ON public.fiscal_profile_versions USING btree (tenant_id, company_id, request_key) WHERE (request_key IS NOT NULL);

-- 3. Regras por operação ------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_operation_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    rule_id uuid NOT NULL,
    version integer NOT NULL,
    default_key text,
    name text NOT NULL,
    name_key text GENERATED ALWAYS AS (pg_catalog.lower(pg_catalog.btrim(name))) STORED,
    document_type text NOT NULL,
    purpose text NOT NULL,
    cfop_internal text,
    cfop_interstate text,
    cfop_export text,
    taxes jsonb NOT NULL,
    valid_from date NOT NULL,
    valid_to date,
    validated_by text,
    request_key uuid,
    request_sha256 text,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    superseded_at timestamp with time zone,
    superseded_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_operation_rules_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_operation_rules_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_operation_rules_version_key UNIQUE (tenant_id, company_id, rule_id, version),
    CONSTRAINT fiscal_operation_rules_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fiscal_operation_rules_version_check CHECK (version >= 1),
    CONSTRAINT fiscal_operation_rules_default_key_check CHECK ((default_key IS NULL) OR (default_key = ANY (ARRAY['venda_mercadoria'::text, 'venda_producao_propria'::text, 'prestacao_servico'::text, 'devolucao_venda'::text, 'remessa'::text, 'prestacao_transporte'::text, 'servico_comunicacao'::text, 'fornecimento_gas'::text]))),
    CONSTRAINT fiscal_operation_rules_name_check CHECK (pg_catalog.btrim(name) <> ''::text AND pg_catalog.char_length(name) <= 120),
    CONSTRAINT fiscal_operation_rules_document_type_check CHECK (document_type = ANY (ARRAY['nfe'::text, 'nfce'::text, 'nfse'::text, 'nfse_nacional'::text, 'cte'::text, 'cteos'::text, 'cte_simplificado'::text, 'nfcom'::text, 'nfgas'::text])),
    CONSTRAINT fiscal_operation_rules_purpose_check CHECK (purpose = ANY (ARRAY['normal'::text, 'devolucao'::text, 'complementar'::text, 'ajuste'::text, 'remessa'::text])),
    CONSTRAINT fiscal_operation_rules_cfop_check CHECK (((cfop_internal IS NULL) OR (cfop_internal ~ '^[15][0-9]{3}$'::text))
      AND ((cfop_interstate IS NULL) OR (cfop_interstate ~ '^[26][0-9]{3}$'::text))
      AND ((cfop_export IS NULL) OR (cfop_export ~ '^[37][0-9]{3}$'::text))),
    CONSTRAINT fiscal_operation_rules_nfse_cfop_check CHECK ((document_type <> ALL (ARRAY['nfse'::text, 'nfse_nacional'::text]))
      OR (cfop_internal IS NULL AND cfop_interstate IS NULL AND cfop_export IS NULL)),
    CONSTRAINT fiscal_operation_rules_taxes_check CHECK (dz23_private.f4_operation_rule_taxes_is_valid(taxes)),
    CONSTRAINT fiscal_operation_rules_validity_check CHECK ((valid_to IS NULL) OR (valid_to > valid_from)),
    CONSTRAINT fiscal_operation_rules_knowledge_check CHECK (((superseded_at IS NULL) AND (superseded_by IS NULL))
      OR ((superseded_at >= recorded_at) AND (pg_catalog.btrim(superseded_by) <> ''::text) AND (pg_catalog.char_length(superseded_by) <= 200))),
    CONSTRAINT fiscal_operation_rules_request_check CHECK (((request_key IS NULL) AND (request_sha256 IS NULL))
      OR ((request_key IS NOT NULL) AND (request_sha256 ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT fiscal_operation_rules_text_check CHECK (((validated_by IS NULL) OR (pg_catalog.btrim(validated_by) <> ''::text AND pg_catalog.char_length(validated_by) <= 200))
      AND pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT fiscal_operation_rules_no_name_overlap EXCLUDE USING gist (
      tenant_id WITH =, company_id WITH =, name_key WITH =,
      pg_catalog.daterange(valid_from, valid_to, '[)'::text) WITH &&,
      pg_catalog.tstzrange(recorded_at, superseded_at, '[)'::text) WITH &&)
);

COMMENT ON TABLE public.fiscal_operation_rules IS
  'F4-C2: regras por operação (natureza de operação) da empresa — CFOP por abrangência, CST/CSOSN, cClassTrib e alíquotas da empresa em ppm —, versionadas e bi-temporais. Gravar = versão nova; nunca apagada.';

CREATE UNIQUE INDEX fiscal_operation_rules_current_key ON public.fiscal_operation_rules USING btree (tenant_id, company_id, rule_id) WHERE (superseded_at IS NULL);
CREATE UNIQUE INDEX fiscal_operation_rules_request_key ON public.fiscal_operation_rules USING btree (tenant_id, company_id, request_key) WHERE (request_key IS NOT NULL);
CREATE INDEX fiscal_operation_rules_lookup_idx ON public.fiscal_operation_rules USING btree (tenant_id, company_id, valid_from);

-- 4. Guarda (as duas tabelas) --------------------------------------------------------------------------------------
-- SECURITY INVOKER: lê só a própria tabela (o app enxerga só a empresa dele pela RLS; o migrador, tudo).
CREATE FUNCTION dz23_private.f4_fiscal_profile_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_previous record;
  v_ignored constant text[] := ARRAY['superseded_at', 'superseded_by', 'name_key'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FISCAL_PROFILE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_PROFILE_IMMUTABLE',
      DETAIL = 'Perfil fiscal e regra de operação não são apagados: para mudar, grave uma versão nova (ou um fim de vigência).';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.superseded_at IS NOT NULL OR NEW.superseded_at IS NULL
       OR (to_jsonb(NEW) - v_ignored) IS DISTINCT FROM (to_jsonb(OLD) - v_ignored) THEN
      RAISE EXCEPTION 'FISCAL_PROFILE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_PROFILE_IMMUTABLE',
        DETAIL = 'O conteúdo nunca muda; a versão corrente só é fechada (uma vez) quando uma versão nova a substitui.';
    END IF;
    -- O instante do fechamento é o da transação (o mesmo do recorded_at da versão nova).
    NEW.superseded_at := now();
    RETURN NEW;
  END IF;

  -- INSERT: o banco dá o instante; nunca nasce fechada.
  NEW.recorded_at := now();
  NEW.superseded_at := NULL;
  NEW.superseded_by := NULL;
  NEW.created_at := now();
  IF TG_TABLE_NAME = 'fiscal_operation_rules' THEN
    SELECT r.version, r.superseded_at INTO v_previous
      FROM public.fiscal_operation_rules AS r
     WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id AND r.rule_id = NEW.rule_id
     ORDER BY r.version DESC
     LIMIT 1;
    IF NEW.version = 1 THEN
      IF FOUND THEN
        RAISE EXCEPTION 'OPERATION_RULE_VERSION_CHAIN' USING ERRCODE = '23514', HINT = 'DZ23_OPERATION_RULE_VERSION_CHAIN',
          DETAIL = 'A regra já existe: a correção é a versão seguinte, depois de fechar a corrente.';
      END IF;
    ELSIF NOT FOUND OR v_previous.version <> NEW.version - 1 OR v_previous.superseded_at IS DISTINCT FROM now() THEN
      RAISE EXCEPTION 'OPERATION_RULE_VERSION_CHAIN' USING ERRCODE = '23514', HINT = 'DZ23_OPERATION_RULE_VERSION_CHAIN',
        DETAIL = 'A versão N só entra depois de fechar a versão N−1 na mesma transação (fecha antes de inserir).';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_fiscal_profile_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_profile_guard() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_profile_versions_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_profile_versions FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_profile_guard();
CREATE TRIGGER trg_fiscal_profile_versions_no_truncate BEFORE TRUNCATE ON public.fiscal_profile_versions FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_operation_rules_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_operation_rules FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_profile_guard();
CREATE TRIGGER trg_fiscal_operation_rules_no_truncate BEFORE TRUNCATE ON public.fiscal_operation_rules FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 5. RLS e privilégios --------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_profile_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_profile_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_profile_versions_app_select ON public.fiscal_profile_versions FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_profile_versions_app_insert ON public.fiscal_profile_versions FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_profile_versions_app_update ON public.fiscal_profile_versions FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_profile_versions_migrator ON public.fiscal_profile_versions TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_operation_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_operation_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_operation_rules_app_select ON public.fiscal_operation_rules FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_operation_rules_app_insert ON public.fiscal_operation_rules FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_operation_rules_app_update ON public.fiscal_operation_rules FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_operation_rules_migrator ON public.fiscal_operation_rules TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do
-- GRANT mínimo.
REVOKE ALL ON TABLE public.fiscal_profile_versions, public.fiscal_operation_rules FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_profile_versions, public.fiscal_operation_rules
  FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_profile_versions, public.fiscal_operation_rules TO dz23_app;
GRANT UPDATE (superseded_at, superseded_by) ON TABLE public.fiscal_profile_versions, public.fiscal_operation_rules TO dz23_app;

-- 6. Backfill: perfil a partir do regime da empresa e regras por operação padrão ------------------------------------
CREATE FUNCTION dz23_private.f4_c2_backfill_fiscal_profiles(p_tenant_id text DEFAULT NULL) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $backfill$
DECLARE
  c_actor constant text := 'system:migracao-f4-c2';
  c_migration constant text := '20261210000500';
  c_valid_from constant date := DATE '2026-01-01';
  c_reason constant text := 'migracao F4';
  c_regimes constant text[] := ARRAY['simples_nacional', 'simples_excesso_sublimite', 'mei', 'lucro_presumido', 'lucro_real', 'imune_isenta'];
  c_simples constant text[] := ARRAY['simples_nacional', 'simples_excesso_sublimite', 'mei'];
  -- Mesmas regras padrão de operation-rule.service.ts (DEFAULT_OPERATION_RULES): sem alíquota, sem CST.
  c_empty_taxes constant jsonb := '{"icms": {"cst": null, "csosn": null, "ratePpm": null, "baseReductionPpm": 0, "cBenef": null},
    "ipi": {"cst": null, "useTipi": false}, "pisCofins": {"cst": null},
    "iss": {"lc116": null, "ratePpm": null, "retained": null, "municipalTaxCode": null},
    "ibsCbs": {"cstIbsCbs": null, "cclasstrib": null}}'::jsonb;
  v_created integer := 0;
  v_count integer;
  v_rules integer;
  r record;
  d record;
  v_id uuid;
  v_crt text;
  v_pis text;
  v_ibs text;
  v_warnings jsonb;
BEGIN
  -- 6.1 Uma versão por estabelecimento sem perfil, a partir do regime da linha ativa de company_settings.
  FOR r IN
    SELECT establishment.tenant_id, establishment.company_id, establishment.id AS establishment_id, settings.tax_regime
      FROM public.company_establishments AS establishment
      LEFT JOIN LATERAL (
        SELECT settings.tax_regime
          FROM public.company_settings AS settings
         WHERE settings.tenant_id = establishment.tenant_id AND settings.company_id = establishment.company_id AND settings.deleted_at IS NULL
         ORDER BY settings.updated_at DESC
         LIMIT 1
      ) AS settings ON true
     WHERE (p_tenant_id IS NULL OR establishment.tenant_id = p_tenant_id)
       AND NOT EXISTS (SELECT 1 FROM public.fiscal_profile_versions AS profile
                        WHERE profile.tenant_id = establishment.tenant_id AND profile.company_id = establishment.company_id
                          AND profile.establishment_id = establishment.id)
     ORDER BY establishment.tenant_id, establishment.company_id, establishment.id
  LOOP
    IF r.tax_regime IS NULL OR NOT (r.tax_regime = ANY (c_regimes)) THEN
      CONTINUE;
    END IF;
    -- Os mesmos padrões de profileDefaultsFor (fiscal-profile.service.ts).
    v_crt := CASE r.tax_regime WHEN 'simples_nacional' THEN '1' WHEN 'simples_excesso_sublimite' THEN '2' WHEN 'mei' THEN '4' ELSE '3' END;
    v_pis := CASE WHEN r.tax_regime = ANY (c_simples) THEN 'simples' WHEN r.tax_regime = 'lucro_real' THEN 'nao_cumulativo' ELSE 'cumulativo' END;
    v_ibs := CASE WHEN r.tax_regime = ANY (c_simples) THEN 'simples' ELSE 'regular' END;
    v_id := dz23_private.deterministic_uuid('dz23:f4:fiscal-profile-backfill:v1', ARRAY[r.tenant_id, r.company_id, r.establishment_id::text]);
    INSERT INTO public.fiscal_profile_versions (id, tenant_id, company_id, establishment_id, regime, crt, pis_cofins_regime, ibs_cbs_regime,
        iss_retention_default, nfce_csc_configured, fiscal_provider_override, emission_environment, valid_from, valid_to, reason, created_by)
    VALUES (v_id, r.tenant_id, r.company_id, r.establishment_id, r.tax_regime, v_crt, v_pis, v_ibs, false, false, NULL, 'homologacao',
        c_valid_from, NULL, c_reason, c_actor)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count > 0 THEN
      v_created := v_created + 1;
      INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary, changes)
      VALUES (r.tenant_id, r.company_id, c_actor, 'system', 'fiscal_rule.profile.backfill', 'fiscal_profile_versions', v_id::text,
              'Perfil fiscal criado a partir do regime tributário da empresa (F4: perfil fiscal).',
              jsonb_build_object('after', jsonb_build_object('establishmentId', r.establishment_id, 'regime', r.tax_regime, 'crt', v_crt,
                'pisCofinsRegime', v_pis, 'ibsCbsRegime', v_ibs, 'emissionEnvironment', 'homologacao', 'validFrom', c_valid_from), 'migration', c_migration));
    END IF;
  END LOOP;

  -- 6.2 Aviso no relatório do legado: estabelecimento sem perfil porque a empresa não tem regime.
  FOR r IN
    SELECT establishment.tenant_id, establishment.company_id,
           jsonb_agg(jsonb_build_object('resource', 'fiscal_profile_versions', 'id', establishment.id::text, 'reason', 'REGIME_AUSENTE',
                                        'nextAction', 'Configure o regime tributário em Configurações fiscais')
                     ORDER BY establishment.id) AS warnings
      FROM public.company_establishments AS establishment
     WHERE (p_tenant_id IS NULL OR establishment.tenant_id = p_tenant_id)
       AND NOT EXISTS (SELECT 1 FROM public.fiscal_profile_versions AS profile
                        WHERE profile.tenant_id = establishment.tenant_id AND profile.company_id = establishment.company_id
                          AND profile.establishment_id = establishment.id)
     GROUP BY establishment.tenant_id, establishment.company_id
  LOOP
    INSERT INTO public.legacy_migration_reports AS report (tenant_id, company_id, migration, counts, not_migrated, not_migrated_count, warnings,
                                                          created_by, updated_by)
    VALUES (r.tenant_id, r.company_id, c_migration, jsonb_build_object('fiscalProfilesCreated', 0), '[]'::jsonb, 0, r.warnings, c_actor, c_actor)
    ON CONFLICT (tenant_id, company_id, migration) DO UPDATE
      SET warnings = EXCLUDED.warnings, updated_at = now(), updated_by = EXCLUDED.updated_by;
  END LOOP;

  -- 6.3 Regras por operação padrão de toda empresa (sem alíquota, sem CST; CFOP só do texto oficial).
  FOR r IN
    SELECT company.tenant_id, company.id::text AS company_id
      FROM public.companies AS company
     WHERE (p_tenant_id IS NULL OR company.tenant_id = p_tenant_id)
     ORDER BY company.tenant_id, company.id
  LOOP
    v_rules := 0;
    FOR d IN
      SELECT * FROM (VALUES
        ('venda_mercadoria', 'Venda de mercadoria', 'nfe', 'normal', '5102', '6102', '7102'),
        ('venda_producao_propria', 'Venda de produção própria', 'nfe', 'normal', '5101', '6101', '7101'),
        ('prestacao_servico', 'Prestação de serviço', 'nfse', 'normal', NULL, NULL, NULL),
        ('devolucao_venda', 'Devolução de venda', 'nfe', 'devolucao', '1202', '2202', '3202'),
        ('remessa', 'Remessa', 'nfe', 'remessa', NULL, NULL, NULL),
        ('prestacao_transporte', 'Prestação de serviço de transporte', 'cte', 'normal', NULL, NULL, NULL),
        ('servico_comunicacao', 'Serviço de comunicação', 'nfcom', 'normal', NULL, NULL, NULL),
        ('fornecimento_gas', 'Fornecimento de gás', 'nfgas', 'normal', NULL, NULL, NULL)
      ) AS defaults(key, name, document_type, purpose, cfop_internal, cfop_interstate, cfop_export)
    LOOP
      v_id := dz23_private.deterministic_uuid('dz23:f4:operation-rule-default:v1', ARRAY[r.tenant_id, r.company_id, d.key]);
      -- Já existe (em qualquer versão): não recria. PERFORM, não "IF EXISTS (SELECT 1 FROM tabela)": a guarda da F0-E1b
      -- reserva essa forma para as travas com LOCK.
      PERFORM 1 FROM public.fiscal_operation_rules AS rule
        WHERE rule.tenant_id = r.tenant_id AND rule.company_id = r.company_id AND rule.rule_id = v_id
        LIMIT 1;
      IF FOUND THEN
        CONTINUE;
      END IF;
      INSERT INTO public.fiscal_operation_rules (tenant_id, company_id, rule_id, version, default_key, name, document_type, purpose, cfop_internal,
          cfop_interstate, cfop_export, taxes, valid_from, valid_to, validated_by, created_by)
      VALUES (r.tenant_id, r.company_id, v_id, 1, d.key, d.name, d.document_type, d.purpose, d.cfop_internal, d.cfop_interstate, d.cfop_export,
          c_empty_taxes, c_valid_from, NULL, NULL, c_actor);
      v_rules := v_rules + 1;
    END LOOP;
    IF v_rules > 0 THEN
      INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary, changes)
      VALUES (r.tenant_id, r.company_id, c_actor, 'system', 'fiscal_rule.operation_rule.backfill', 'fiscal_operation_rules', NULL,
              pg_catalog.format('Regras de operação padrão criadas (%s), sem alíquota: o contador completa CST e alíquotas.', v_rules),
              jsonb_build_object('after', jsonb_build_object('created', v_rules), 'migration', c_migration));
    END IF;
  END LOOP;
  RETURN v_created;
END;
$backfill$;
ALTER FUNCTION dz23_private.f4_c2_backfill_fiscal_profiles(text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_c2_backfill_fiscal_profiles(text) FROM PUBLIC;

DO $f4c2_backfill$
BEGIN
  PERFORM dz23_private.f4_c2_backfill_fiscal_profiles(NULL);
END
$f4c2_backfill$;

-- 7. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ------------------------------------------
DO $f4c2_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_table text;
  v_role text;
  v_column text;
  v_function pg_catalog.regprocedure;
  v_name text;
  v_bad bigint;
  v_expected_policies constant jsonb := '{
    "public.fiscal_profile_versions": ["fiscal_profile_versions_app_select", "fiscal_profile_versions_app_insert", "fiscal_profile_versions_app_update", "fiscal_profile_versions_migrator"],
    "public.fiscal_operation_rules": ["fiscal_operation_rules_app_select", "fiscal_operation_rules_app_insert", "fiscal_operation_rules_app_update", "fiscal_operation_rules_migrator"]
  }'::jsonb;
  v_policies text[];
BEGIN
  FOR v_table IN SELECT pg_catalog.jsonb_object_keys(v_expected_policies) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = v_table::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_RLS_MISSING:%', v_table;
    END IF;
    v_policies := ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v_expected_policies -> v_table));
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table::pg_catalog.regclass AND p.polname = ANY (v_policies))
         <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
        RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_PRIVILEGE:dz23_app:acesso-minimo:%', v_table;
    END IF;
    -- O app só fecha a versão: UPDATE só em superseded_at e superseded_by.
    FOR v_column IN SELECT a.attname FROM pg_catalog.pg_attribute AS a
                     WHERE a.attrelid = v_table::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
      IF pg_catalog.has_column_privilege('dz23_app', v_table, v_column, 'UPDATE') <> (v_column = ANY (ARRAY['superseded_at', 'superseded_by'])) THEN
        RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_PRIVILEGE:dz23_app:update:%:%', v_table, v_column;
      END IF;
    END LOOP;
  END LOOP;

  -- Gatilhos ligados.
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (('public.fiscal_profile_versions'::pg_catalog.regclass, 'trg_fiscal_profile_versions_guard'),
                                       ('public.fiscal_profile_versions'::pg_catalog.regclass, 'trg_fiscal_profile_versions_no_truncate'),
                                       ('public.fiscal_operation_rules'::pg_catalog.regclass, 'trg_fiscal_operation_rules_guard'),
                                       ('public.fiscal_operation_rules'::pg_catalog.regclass, 'trg_fiscal_operation_rules_no_truncate'))) <> 4 THEN
    RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_TRIGGER_MISSING';
  END IF;

  -- Exclusões (vigência e conhecimento sobrepostos) não adiáveis.
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS c
       WHERE c.contype = 'x' AND c.conname IN ('fiscal_profile_versions_no_overlap', 'fiscal_operation_rules_no_name_overlap')
         AND NOT c.condeferrable) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_EXCLUSION_MISSING';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo, nenhuma SECURITY DEFINER, nada para PUBLIC; só a do CHECK para o app.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f4_operation_rule_taxes_is_valid(jsonb)',
    'dz23_private.f4_fiscal_profile_guard()',
    'dz23_private.f4_c2_backfill_fiscal_profiles(text)'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_FUNCTION_UNSAFE:public:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl
                WHERE p.oid = v_function AND acl.grantee <> p.proowner
                  AND NOT (acl.grantee = v_app AND v_function = 'dz23_private.f4_operation_rule_taxes_is_valid(jsonb)'::pg_catalog.regprocedure)) THEN
      RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f4_operation_rule_taxes_is_valid(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_FUNCTION_UNSAFE:taxes:execute';
  END IF;

  -- Backfill completo: todo estabelecimento de empresa com regime válido tem perfil; nenhuma regra padrão com alíquota.
  SELECT pg_catalog.count(*) INTO v_bad
    FROM public.company_establishments AS establishment
    JOIN public.company_settings AS settings
      ON settings.tenant_id = establishment.tenant_id AND settings.company_id = establishment.company_id AND settings.deleted_at IS NULL
   WHERE settings.tax_regime IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.fiscal_profile_versions AS profile
                      WHERE profile.tenant_id = establishment.tenant_id AND profile.company_id = establishment.company_id
                        AND profile.establishment_id = establishment.id);
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_BACKFILL_INCOMPLETE:%', v_bad;
  END IF;
  SELECT pg_catalog.count(*) INTO v_bad
    FROM public.fiscal_operation_rules AS rule
   WHERE rule.default_key IS NOT NULL AND rule.version = 1
     AND (rule.taxes #> '{icms,ratePpm}' <> 'null'::jsonb OR rule.taxes #> '{iss,ratePpm}' <> 'null'::jsonb);
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_DEFAULT_RULE_WITH_RATE:%', v_bad;
  END IF;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4c2_check$;

SET LOCAL search_path TO DEFAULT;
