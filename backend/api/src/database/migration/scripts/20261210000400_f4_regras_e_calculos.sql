-- F4-C1: regras tributárias versionadas e bi-temporais e snapshot do cálculo (ADR-0004 §2.1, §2.2, §2.3, §2.6 e
-- §2.7). Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 3 tabelas e 5 funções; não
-- altera tabela existente nem apaga dado.
--
-- 1. public.fiscal_tax_rules — catálogo NACIONAL/UF/MUNICÍPIO, sem inquilino (padrão de fiscal_reference_codes,
--    20261202000300): o app só lê, dentro de transação com escopo de inquilino; quem escreve é o migrador
--    (backend/scripts/importar-regras-fiscais.ts, a partir de backend/data/regras-fiscais/nacionais.json).
-- 2. public.fiscal_company_tax_rules — regras da EMPRESA e do ESTABELECIMENTO, RLS por dz23.tenant_id/dz23.company_id;
--    o app insere (rota com fiscal_setup.edit, auditoria fiscal_rule.* na mesma transação, de quem chama) e só pode
--    preencher superseded_at/superseded_by (fechar a versão).
--    As duas tabelas:
--    - vigência (valid_from inclusivo, valid_to exclusivo, data de negócio) × conhecimento (recorded_at, superseded_at);
--    - fonte obrigatória (CHECK): 'oficial' exige ato, URL https e SHA-256 do documento (no catálogo, também o arquivo
--      guardado); 'pendente_fonte' não traz alíquota nem MVA; 'configurada_empresa' só na tabela da empresa, com autor;
--    - alíquota e redução em ppm (integer 0..1.000.000), MVA em ppm (integer 0..10.000.000);
--    - critérios (match) em jsonb com chaves e formas conferidas (dz23_private.f4_tax_rule_match_is_valid) e a chave
--      canônica match_key = match::text (o jsonb ordena as chaves);
--    - EXCLUDE USING gist (btree_gist, baseline): mesmo escopo + imposto + critérios com vigência E conhecimento
--      sobrepostos é recusado (empate de especificidade nunca entra no banco);
--    - gatilho dz23_private.f4_tax_rule_guard: recorded_at = instante da transação (nunca o do chamador); versão 1 só
--      para regra nova; versão N > 1 só se a N−1 foi fechada NESTA transação (superseded_at = instante da transação),
--      com o mesmo imposto e escopo; UPDATE só fecha a versão corrente, uma única vez, e grava o instante da transação
--      (o valor pedido é ignorado); conteúdo nunca muda; DELETE e TRUNCATE recusados.
--    Correção (achado BAIXO da auditoria da onda 0): na MESMA transação e NESTA ordem — fecha v1 (superseded_at = T),
--    depois insere v2 (recorded_at = T). Os intervalos [T1, T) e [T, ∞) não se sobrepõem, então a exclusão não precisa
--    ser adiável; inserir antes de fechar estoura a exclusão e o gatilho.
-- 3. public.fiscal_tax_calculations — snapshot SÓ-INSERÇÃO do cálculo (RLS por empresa): input_sha256, fact_date,
--    known_at (milissegundo), engine_version, rounding_rule, rules (id+versão), result, total_cents. Gatilho
--    dz23_private.f4_tax_calculation_check: total_cents = soma das linhas de imposto de todos os itens, total de cada
--    imposto em result.totals = soma das linhas dele, toda linha cita uma regra de `rules`. Gatilho
--    dz23_private.f4_fiscal_reject_mutation recusa UPDATE, DELETE e TRUNCATE (de todos, inclusive o dono).
--    O id é determinístico no TS (deterministicUuid('dz23:fiscal-calc:v1', [empresa, inputSha256, knownAt])): mesmo
--    insumo e knownAt = replay.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, exclusões, funções (dono, search_path, ACL) e
-- dono de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- Nenhuma função desta migração é SECURITY DEFINER. lock_timeout curto: só cria objetos novos.
-- Reversão manual: scripts/down/20261210000400_f4_regras_e_calculos.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4c1_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.company_establishments') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_DEPENDENCY_MISSING:%', 'public.company_establishments'
      USING HINT = 'A migração 20261210000200 (estabelecimentos) precisa estar aplicada.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'btree_gist') THEN
    RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_DEPENDENCY_MISSING:%', 'btree_gist';
  END IF;
END
$f4c1_role$;

-- 1. Critérios (match) -------------------------------------------------------------------------------------------
-- Mesmas chaves e formas de backend/api/src/fiscal/tax-rules/tax-rule.model.ts (o teste estático confere).
-- IMMUTABLE e EXECUTE para dz23_app: o CHECK da tabela da empresa roda com o papel de quem grava.
CREATE FUNCTION dz23_private.f4_tax_rule_match_is_valid(p_match jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $match$
  SELECT p_match IS NOT NULL AND pg_catalog.jsonb_typeof(p_match) = 'object'
     AND NOT EXISTS (
       SELECT 1 FROM pg_catalog.jsonb_each(p_match) AS e(key, value)
        WHERE NOT CASE e.key
          WHEN 'ncmPrefix' THEN pg_catalog.jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') ~ '^[0-9]{2,8}$'
          WHEN 'cest' THEN pg_catalog.jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') ~ '^[0-9]{7}$'
          WHEN 'nbs' THEN pg_catalog.jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') ~ '^[0-9]{9}$'
          WHEN 'lc116' THEN pg_catalog.jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') ~ '^[0-9]{4}$'
          WHEN 'cclasstrib' THEN pg_catalog.jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') ~ '^[0-9]{6}$'
          WHEN 'cfop' THEN pg_catalog.jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') ~ '^[123567][0-9]{3}$'
          WHEN 'operationId' THEN pg_catalog.jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
          WHEN 'regime' THEN pg_catalog.jsonb_typeof(e.value) = 'string'
            AND (e.value #>> '{}') = ANY (ARRAY['simples_nacional', 'simples_excesso_sublimite', 'mei', 'lucro_presumido', 'lucro_real', 'imune_isenta'])
          WHEN 'ufOrigin' THEN pg_catalog.jsonb_typeof(e.value) = 'string'
            AND (e.value #>> '{}') = ANY (ARRAY['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO', 'EX'])
          WHEN 'ufDestination' THEN pg_catalog.jsonb_typeof(e.value) = 'string'
            AND (e.value #>> '{}') = ANY (ARRAY['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO', 'EX'])
          WHEN 'recipientIcmsTaxpayer' THEN pg_catalog.jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') = ANY (ARRAY['1', '2', '9'])
          WHEN 'finalConsumer' THEN pg_catalog.jsonb_typeof(e.value) = 'boolean'
          WHEN 'documentType' THEN pg_catalog.jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') = ANY (ARRAY['nfe', 'nfce', 'nfse'])
          ELSE false
        END)
$match$;
ALTER FUNCTION dz23_private.f4_tax_rule_match_is_valid(jsonb) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_tax_rule_match_is_valid(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_tax_rule_match_is_valid(jsonb) TO dz23_app;

-- 2. Catálogo nacional / UF / município --------------------------------------------------------------------------
CREATE TABLE public.fiscal_tax_rules (
    rule_id text NOT NULL,
    version integer NOT NULL,
    tax_kind text NOT NULL,
    scope_kind text NOT NULL,
    scope_uf text,
    scope_city_ibge text,
    scope_key text GENERATED ALWAYS AS (scope_kind || ':' || COALESCE(scope_uf, scope_city_ibge, 'BR')) STORED,
    match jsonb DEFAULT '{}'::jsonb NOT NULL,
    match_key text GENERATED ALWAYS AS (match::text) STORED,
    rate_ppm integer,
    base_reduction_ppm integer DEFAULT 0 NOT NULL,
    mva_ppm integer,
    cst text,
    csosn text,
    cst_ibs_cbs text,
    valid_from date NOT NULL,
    valid_to date,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    superseded_at timestamp with time zone,
    source_status text NOT NULL,
    source_act text NOT NULL,
    source_url text,
    source_article text,
    source_published_on date,
    source_captured_on date NOT NULL,
    source_document_sha256 text,
    source_document_file text,
    validated_by text,
    scenarios text[] DEFAULT '{}'::text[] NOT NULL,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_tax_rules_pkey PRIMARY KEY (rule_id, version),
    CONSTRAINT fiscal_tax_rules_rule_id_check CHECK (rule_id ~ '^[a-z0-9][a-z0-9._-]{2,119}$'::text),
    CONSTRAINT fiscal_tax_rules_version_check CHECK (version >= 1),
    CONSTRAINT fiscal_tax_rules_tax_kind_check CHECK (tax_kind = ANY (ARRAY['icms'::text, 'icms_st'::text, 'icms_difal'::text, 'fcp'::text, 'ipi'::text, 'pis'::text, 'cofins'::text, 'iss'::text, 'irrf'::text, 'csll'::text, 'inss'::text, 'pis_retido'::text, 'cofins_retido'::text, 'cbs'::text, 'ibs_uf'::text, 'ibs_mun'::text, 'is'::text])),
    CONSTRAINT fiscal_tax_rules_scope_check CHECK (
      (scope_kind = 'nacional'::text AND scope_uf IS NULL AND scope_city_ibge IS NULL)
      OR (scope_kind = 'uf'::text AND scope_city_ibge IS NULL AND scope_uf = ANY (ARRAY['AC'::text, 'AL'::text, 'AP'::text, 'AM'::text, 'BA'::text, 'CE'::text, 'DF'::text, 'ES'::text, 'GO'::text, 'MA'::text, 'MT'::text, 'MS'::text, 'MG'::text, 'PA'::text, 'PB'::text, 'PR'::text, 'PE'::text, 'PI'::text, 'RJ'::text, 'RN'::text, 'RS'::text, 'RO'::text, 'RR'::text, 'SC'::text, 'SP'::text, 'SE'::text, 'TO'::text]))
      OR (scope_kind = 'municipio'::text AND scope_uf IS NULL AND scope_city_ibge ~ '^[0-9]{7}$'::text)),
    CONSTRAINT fiscal_tax_rules_match_check CHECK (dz23_private.f4_tax_rule_match_is_valid(match)),
    CONSTRAINT fiscal_tax_rules_rate_ppm_check CHECK ((rate_ppm IS NULL) OR (rate_ppm BETWEEN 0 AND 1000000)),
    CONSTRAINT fiscal_tax_rules_base_reduction_ppm_check CHECK (base_reduction_ppm BETWEEN 0 AND 1000000),
    CONSTRAINT fiscal_tax_rules_mva_ppm_check CHECK ((mva_ppm IS NULL) OR (mva_ppm BETWEEN 0 AND 10000000)),
    CONSTRAINT fiscal_tax_rules_codes_check CHECK (((cst IS NULL) OR (cst ~ '^[0-9]{2}$'::text)) AND ((csosn IS NULL) OR (csosn ~ '^[0-9]{3}$'::text))
      AND ((cst_ibs_cbs IS NULL) OR (cst_ibs_cbs ~ '^[0-9]{3}$'::text))),
    CONSTRAINT fiscal_tax_rules_validity_check CHECK ((valid_to IS NULL) OR (valid_to > valid_from)),
    CONSTRAINT fiscal_tax_rules_knowledge_check CHECK ((superseded_at IS NULL) OR (superseded_at >= recorded_at)),
    CONSTRAINT fiscal_tax_rules_source_status_check CHECK (source_status = ANY (ARRAY['oficial'::text, 'pendente_fonte'::text])),
    CONSTRAINT fiscal_tax_rules_source_check CHECK (pg_catalog.btrim(source_act) <> ''::text AND pg_catalog.char_length(source_act) <= 300
      AND ((source_url IS NULL) OR (source_url ~ '^https://[^[:space:]]+$'::text AND pg_catalog.char_length(source_url) <= 1000))
      AND ((source_article IS NULL) OR (pg_catalog.btrim(source_article) <> ''::text AND pg_catalog.char_length(source_article) <= 300))
      AND ((source_document_sha256 IS NULL) OR (source_document_sha256 ~ '^[0-9a-f]{64}$'::text))
      AND ((source_document_file IS NULL) OR (pg_catalog.btrim(source_document_file) <> ''::text AND pg_catalog.char_length(source_document_file) <= 300))),
    CONSTRAINT fiscal_tax_rules_oficial_check CHECK ((source_status <> 'oficial'::text)
      OR (source_url IS NOT NULL AND source_document_sha256 IS NOT NULL AND source_document_file IS NOT NULL AND pg_catalog.btrim(source_act) <> ''::text)),
    CONSTRAINT fiscal_tax_rules_pending_check CHECK ((source_status <> 'pendente_fonte'::text) OR (rate_ppm IS NULL AND mva_ppm IS NULL)),
    CONSTRAINT fiscal_tax_rules_text_check CHECK (((validated_by IS NULL) OR (pg_catalog.btrim(validated_by) <> ''::text AND pg_catalog.char_length(validated_by) <= 200))
      AND ((notes IS NULL) OR (pg_catalog.btrim(notes) <> ''::text AND pg_catalog.char_length(notes) <= 1000))
      AND pg_catalog.cardinality(scenarios) <= 50
      AND pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT fiscal_tax_rules_no_overlap EXCLUDE USING gist (
      scope_key WITH =, tax_kind WITH =, match_key WITH =,
      pg_catalog.daterange(valid_from, valid_to, '[)'::text) WITH &&,
      pg_catalog.tstzrange(recorded_at, superseded_at, '[)'::text) WITH &&)
);

COMMENT ON TABLE public.fiscal_tax_rules IS
  'F4-C1 (ADR-0004): catálogo nacional/UF/município de regras tributárias, versionado e bi-temporal (vigência × conhecimento), com fonte oficial obrigatória. Escrito só pelo migrador; correção = versão nova.';

CREATE UNIQUE INDEX fiscal_tax_rules_current_key ON public.fiscal_tax_rules USING btree (rule_id) WHERE (superseded_at IS NULL);
CREATE INDEX fiscal_tax_rules_lookup_idx ON public.fiscal_tax_rules USING btree (tax_kind, valid_from);

-- 3. Regras da empresa e do estabelecimento ----------------------------------------------------------------------
CREATE TABLE public.fiscal_company_tax_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    rule_id uuid NOT NULL,
    version integer NOT NULL,
    tax_kind text NOT NULL,
    scope_kind text NOT NULL,
    establishment_id uuid,
    scope_key text GENERATED ALWAYS AS (scope_kind || ':' || COALESCE((establishment_id)::text, '')) STORED,
    match jsonb DEFAULT '{}'::jsonb NOT NULL,
    match_key text GENERATED ALWAYS AS (match::text) STORED,
    rate_ppm integer,
    base_reduction_ppm integer DEFAULT 0 NOT NULL,
    mva_ppm integer,
    cst text,
    csosn text,
    cst_ibs_cbs text,
    valid_from date NOT NULL,
    valid_to date,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    superseded_at timestamp with time zone,
    superseded_by text,
    source_status text NOT NULL,
    source_act text NOT NULL,
    source_url text,
    source_article text,
    source_published_on date,
    source_captured_on date NOT NULL,
    source_document_sha256 text,
    validated_by text,
    scenarios text[] DEFAULT '{}'::text[] NOT NULL,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_company_tax_rules_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_company_tax_rules_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_company_tax_rules_version_key UNIQUE (tenant_id, company_id, rule_id, version),
    CONSTRAINT fiscal_company_tax_rules_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id)
      REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_company_tax_rules_scope_ids_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fiscal_company_tax_rules_version_check CHECK (version >= 1),
    CONSTRAINT fiscal_company_tax_rules_tax_kind_check CHECK (tax_kind = ANY (ARRAY['icms'::text, 'icms_st'::text, 'icms_difal'::text, 'fcp'::text, 'ipi'::text, 'pis'::text, 'cofins'::text, 'iss'::text, 'irrf'::text, 'csll'::text, 'inss'::text, 'pis_retido'::text, 'cofins_retido'::text, 'cbs'::text, 'ibs_uf'::text, 'ibs_mun'::text, 'is'::text])),
    CONSTRAINT fiscal_company_tax_rules_scope_check CHECK ((scope_kind = 'empresa'::text AND establishment_id IS NULL)
      OR (scope_kind = 'estabelecimento'::text AND establishment_id IS NOT NULL)),
    CONSTRAINT fiscal_company_tax_rules_match_check CHECK (dz23_private.f4_tax_rule_match_is_valid(match)),
    CONSTRAINT fiscal_company_tax_rules_rate_ppm_check CHECK ((rate_ppm IS NULL) OR (rate_ppm BETWEEN 0 AND 1000000)),
    CONSTRAINT fiscal_company_tax_rules_base_reduction_ppm_check CHECK (base_reduction_ppm BETWEEN 0 AND 1000000),
    CONSTRAINT fiscal_company_tax_rules_mva_ppm_check CHECK ((mva_ppm IS NULL) OR (mva_ppm BETWEEN 0 AND 10000000)),
    CONSTRAINT fiscal_company_tax_rules_codes_check CHECK (((cst IS NULL) OR (cst ~ '^[0-9]{2}$'::text)) AND ((csosn IS NULL) OR (csosn ~ '^[0-9]{3}$'::text))
      AND ((cst_ibs_cbs IS NULL) OR (cst_ibs_cbs ~ '^[0-9]{3}$'::text))),
    CONSTRAINT fiscal_company_tax_rules_validity_check CHECK ((valid_to IS NULL) OR (valid_to > valid_from)),
    CONSTRAINT fiscal_company_tax_rules_knowledge_check CHECK (((superseded_at IS NULL) AND (superseded_by IS NULL))
      OR ((superseded_at >= recorded_at) AND (pg_catalog.btrim(superseded_by) <> ''::text) AND (pg_catalog.char_length(superseded_by) <= 200))),
    CONSTRAINT fiscal_company_tax_rules_source_status_check CHECK (source_status = ANY (ARRAY['oficial'::text, 'configurada_empresa'::text, 'pendente_fonte'::text])),
    CONSTRAINT fiscal_company_tax_rules_source_check CHECK (pg_catalog.btrim(source_act) <> ''::text AND pg_catalog.char_length(source_act) <= 300
      AND ((source_url IS NULL) OR (source_url ~ '^https://[^[:space:]]+$'::text AND pg_catalog.char_length(source_url) <= 1000))
      AND ((source_article IS NULL) OR (pg_catalog.btrim(source_article) <> ''::text AND pg_catalog.char_length(source_article) <= 300))
      AND ((source_document_sha256 IS NULL) OR (source_document_sha256 ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT fiscal_company_tax_rules_oficial_check CHECK ((source_status <> 'oficial'::text)
      OR (source_url IS NOT NULL AND source_document_sha256 IS NOT NULL AND pg_catalog.btrim(source_act) <> ''::text)),
    CONSTRAINT fiscal_company_tax_rules_configured_check CHECK ((source_status <> 'configurada_empresa'::text)
      OR (pg_catalog.btrim(created_by) <> ''::text)),
    CONSTRAINT fiscal_company_tax_rules_pending_check CHECK ((source_status <> 'pendente_fonte'::text) OR (rate_ppm IS NULL AND mva_ppm IS NULL)),
    CONSTRAINT fiscal_company_tax_rules_text_check CHECK (((validated_by IS NULL) OR (pg_catalog.btrim(validated_by) <> ''::text AND pg_catalog.char_length(validated_by) <= 200))
      AND ((notes IS NULL) OR (pg_catalog.btrim(notes) <> ''::text AND pg_catalog.char_length(notes) <= 1000))
      AND pg_catalog.cardinality(scenarios) <= 50
      AND pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT fiscal_company_tax_rules_no_overlap EXCLUDE USING gist (
      tenant_id WITH =, company_id WITH =, scope_key WITH =, tax_kind WITH =, match_key WITH =,
      pg_catalog.daterange(valid_from, valid_to, '[)'::text) WITH &&,
      pg_catalog.tstzrange(recorded_at, superseded_at, '[)'::text) WITH &&)
);

COMMENT ON TABLE public.fiscal_company_tax_rules IS
  'F4-C1 (ADR-0004): regras tributárias da empresa e do estabelecimento (alíquota interna de UF, MVA, ISS, benefícios), versionadas e bi-temporais, com fonte. Correção = versão nova; nunca apagada.';

CREATE UNIQUE INDEX fiscal_company_tax_rules_current_key ON public.fiscal_company_tax_rules USING btree (tenant_id, company_id, rule_id) WHERE (superseded_at IS NULL);
CREATE INDEX fiscal_company_tax_rules_lookup_idx ON public.fiscal_company_tax_rules USING btree (tenant_id, company_id, tax_kind, valid_from);

-- 4. Guarda das regras (as duas tabelas) -------------------------------------------------------------------------
-- SECURITY INVOKER: lê só a própria tabela (o app enxerga só a empresa dele pela RLS; o migrador, tudo).
CREATE FUNCTION dz23_private.f4_tax_rule_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_previous record;
  v_ignored constant text[] := ARRAY['superseded_at', 'superseded_by', 'scope_key', 'match_key'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'TAX_RULE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_TAX_RULE_IMMUTABLE',
      DETAIL = 'Regra tributária não é apagada: para desligar, grave uma versão nova com fim de vigência.';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.superseded_at IS NOT NULL OR NEW.superseded_at IS NULL
       OR (pg_catalog.to_jsonb(NEW) - v_ignored) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_ignored) THEN
      RAISE EXCEPTION 'TAX_RULE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_TAX_RULE_IMMUTABLE',
        DETAIL = 'O conteúdo da regra nunca muda; a versão corrente só é fechada (uma vez) quando uma versão nova a substitui.';
    END IF;
    -- O instante do fechamento é o da transação (o mesmo do recorded_at da versão nova).
    NEW.superseded_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  -- INSERT: o banco dá o instante; nunca nasce fechada.
  NEW.recorded_at := pg_catalog.now();
  NEW.superseded_at := NULL;
  NEW.created_at := pg_catalog.now();
  IF TG_TABLE_NAME = 'fiscal_company_tax_rules' THEN
    NEW.superseded_by := NULL;
    SELECT r.version, r.tax_kind, r.scope_kind, r.establishment_id::text AS scope_value, r.superseded_at INTO v_previous
      FROM public.fiscal_company_tax_rules AS r
     WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id AND r.rule_id = NEW.rule_id
     ORDER BY r.version DESC
     LIMIT 1;
    IF FOUND AND (v_previous.scope_kind IS DISTINCT FROM NEW.scope_kind OR v_previous.scope_value IS DISTINCT FROM (NEW.establishment_id)::text) THEN
      RAISE EXCEPTION 'TAX_RULE_VERSION_CHAIN' USING ERRCODE = '23514', HINT = 'DZ23_TAX_RULE_VERSION_CHAIN',
        DETAIL = 'A versão nova mantém o imposto e o escopo da regra.';
    END IF;
  ELSE
    SELECT r.version, r.tax_kind, r.scope_kind, COALESCE(r.scope_uf, r.scope_city_ibge) AS scope_value, r.superseded_at INTO v_previous
      FROM public.fiscal_tax_rules AS r
     WHERE r.rule_id = NEW.rule_id
     ORDER BY r.version DESC
     LIMIT 1;
    IF FOUND AND (v_previous.scope_kind IS DISTINCT FROM NEW.scope_kind OR v_previous.scope_value IS DISTINCT FROM COALESCE(NEW.scope_uf, NEW.scope_city_ibge)) THEN
      RAISE EXCEPTION 'TAX_RULE_VERSION_CHAIN' USING ERRCODE = '23514', HINT = 'DZ23_TAX_RULE_VERSION_CHAIN',
        DETAIL = 'A versão nova mantém o imposto e o escopo da regra.';
    END IF;
  END IF;

  IF NEW.version = 1 THEN
    IF FOUND THEN
      RAISE EXCEPTION 'TAX_RULE_VERSION_CHAIN' USING ERRCODE = '23514', HINT = 'DZ23_TAX_RULE_VERSION_CHAIN',
        DETAIL = 'A regra já existe: a correção é a versão seguinte, depois de fechar a corrente.';
    END IF;
  ELSIF NOT FOUND
     OR v_previous.version <> NEW.version - 1
     OR v_previous.tax_kind IS DISTINCT FROM NEW.tax_kind
     OR v_previous.superseded_at IS DISTINCT FROM pg_catalog.now() THEN
    RAISE EXCEPTION 'TAX_RULE_VERSION_CHAIN' USING ERRCODE = '23514', HINT = 'DZ23_TAX_RULE_VERSION_CHAIN',
      DETAIL = 'A versão N só entra depois de fechar a versão N−1 na mesma transação, com o mesmo imposto (fecha antes de inserir).';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_tax_rule_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_tax_rule_guard() FROM PUBLIC;

-- Só inserção (e TRUNCATE recusado em todas as tabelas desta migração).
CREATE FUNCTION dz23_private.f4_fiscal_reject_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'DZ23_FISCAL_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_APPEND_ONLY',
    DETAIL = pg_catalog.format('%s em %s: regras e cálculos fiscais só recebem inserção (correção = versão nova ou cálculo novo).', TG_OP, TG_TABLE_NAME);
END;
$reject$;
ALTER FUNCTION dz23_private.f4_fiscal_reject_mutation() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_reject_mutation() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_tax_rules_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_tax_rules FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_tax_rule_guard();
CREATE TRIGGER trg_fiscal_tax_rules_no_truncate BEFORE TRUNCATE ON public.fiscal_tax_rules FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_company_tax_rules_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_company_tax_rules FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_tax_rule_guard();
CREATE TRIGGER trg_fiscal_company_tax_rules_no_truncate BEFORE TRUNCATE ON public.fiscal_company_tax_rules FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 5. Snapshot do cálculo ------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_tax_calculations (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    establishment_id uuid NOT NULL,
    input_sha256 text NOT NULL,
    fact_date date NOT NULL,
    known_at timestamp with time zone NOT NULL,
    engine_version text NOT NULL,
    rounding_rule text NOT NULL,
    rules jsonb NOT NULL,
    result jsonb NOT NULL,
    total_cents bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_tax_calculations_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_tax_calculations_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_tax_calculations_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id)
      REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_tax_calculations_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fiscal_tax_calculations_input_sha256_check CHECK (input_sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fiscal_tax_calculations_engine_version_check CHECK (engine_version ~ '^fiscal-engine:v[1-9][0-9]{0,3}$'::text),
    CONSTRAINT fiscal_tax_calculations_rounding_rule_check CHECK (rounding_rule = 'nbr5891-half-even-v1'::text),
    CONSTRAINT fiscal_tax_calculations_rules_check CHECK (pg_catalog.jsonb_typeof(rules) = 'array'::text),
    CONSTRAINT fiscal_tax_calculations_result_check CHECK (pg_catalog.jsonb_typeof(result) = 'object'::text
      AND pg_catalog.jsonb_typeof(result -> 'items') = 'array'::text AND pg_catalog.jsonb_typeof(result -> 'totals') = 'object'::text),
    CONSTRAINT fiscal_tax_calculations_total_cents_check CHECK (total_cents BETWEEN 0 AND 9007199254740991),
    CONSTRAINT fiscal_tax_calculations_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.fiscal_tax_calculations IS
  'F4-C1 (ADR-0004 §2.6): snapshot só-inserção do cálculo tributário (insumo por hash, data do fato, instante de conhecimento, regras id+versão, resultado, versão do motor e regra de arredondamento). Total = soma dos itens.';

CREATE INDEX fiscal_tax_calculations_scope_idx ON public.fiscal_tax_calculations USING btree (tenant_id, company_id, created_at);

-- Conferência na inserção (SECURITY INVOKER: só lê a linha nova).
CREATE FUNCTION dz23_private.f4_tax_calculation_check() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $calc$
DECLARE
  v_sum numeric := 0;
  v_bad bigint;
BEGIN
  IF NEW.known_at <> pg_catalog.date_trunc('milliseconds', NEW.known_at) THEN
    RAISE EXCEPTION 'TAX_CALCULATION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_TAX_CALCULATION_INVALID',
      DETAIL = 'known_at tem precisão de milissegundo (a mesma do id determinístico).';
  END IF;
  -- Todo item: itemId e a lista de impostos (pode ser vazia: ex. Simples sem destaque).
  SELECT pg_catalog.count(*) INTO v_bad
    FROM pg_catalog.jsonb_array_elements(NEW.result -> 'items') AS item
   WHERE pg_catalog.jsonb_typeof(item -> 'taxes') IS DISTINCT FROM 'array'
      OR pg_catalog.jsonb_typeof(item -> 'itemId') IS DISTINCT FROM 'string';
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'TAX_CALCULATION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_TAX_CALCULATION_INVALID',
      DETAIL = 'Todo item precisa de itemId e da lista de impostos (taxes).';
  END IF;
  -- Toda linha: imposto conhecido, valor em centavos inteiros não negativos e regra listada em `rules`.
  SELECT pg_catalog.count(*) INTO v_bad
    FROM pg_catalog.jsonb_array_elements(NEW.result -> 'items') AS item, pg_catalog.jsonb_array_elements(item -> 'taxes') AS line
   WHERE pg_catalog.jsonb_typeof(line -> 'amountCents') IS DISTINCT FROM 'number'
      OR (line ->> 'amountCents') !~ '^[0-9]{1,16}$'
      OR NOT COALESCE((line ->> 'taxKind') = ANY (ARRAY['icms', 'icms_st', 'icms_difal', 'fcp', 'ipi', 'pis', 'cofins', 'iss', 'irrf', 'csll', 'inss', 'pis_retido', 'cofins_retido', 'cbs', 'ibs_uf', 'ibs_mun', 'is']), false)
      OR NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(NEW.rules) AS rule
                      WHERE (rule ->> 'id') = (line ->> 'ruleId') AND (rule ->> 'version') = (line ->> 'ruleVersion'));
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'TAX_CALCULATION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_TAX_CALCULATION_INVALID',
      DETAIL = 'Toda linha de imposto precisa de imposto conhecido, valor em centavos inteiros e regra listada em rules.';
  END IF;
  SELECT COALESCE(pg_catalog.sum((line ->> 'amountCents')::numeric), 0) INTO v_sum
    FROM pg_catalog.jsonb_array_elements(NEW.result -> 'items') AS item, pg_catalog.jsonb_array_elements(item -> 'taxes') AS line;
  IF v_sum <> NEW.total_cents THEN
    RAISE EXCEPTION 'TAX_CALCULATION_TOTAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_TAX_CALCULATION_TOTAL_MISMATCH',
      DETAIL = pg_catalog.format('total_cents (%s) diferente da soma das linhas dos itens (%s).', NEW.total_cents, v_sum);
  END IF;
  -- Total de cada imposto em result.totals = soma das linhas daquele imposto.
  SELECT pg_catalog.count(*) INTO v_bad
    FROM pg_catalog.jsonb_each(NEW.result -> 'totals') AS total(kind, value)
   WHERE total.kind = ANY (ARRAY['icms', 'icms_st', 'icms_difal', 'fcp', 'ipi', 'pis', 'cofins', 'iss', 'irrf', 'csll', 'inss', 'pis_retido', 'cofins_retido', 'cbs', 'ibs_uf', 'ibs_mun', 'is'])
     AND pg_catalog.jsonb_typeof(total.value) = 'object' AND total.value ? 'amountCents'
     AND (total.value ->> 'amountCents')::numeric IS DISTINCT FROM (
       SELECT COALESCE(pg_catalog.sum((line ->> 'amountCents')::numeric), 0)
         FROM pg_catalog.jsonb_array_elements(NEW.result -> 'items') AS item, pg_catalog.jsonb_array_elements(item -> 'taxes') AS line
        WHERE (line ->> 'taxKind') = total.kind);
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'TAX_CALCULATION_TOTAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_TAX_CALCULATION_TOTAL_MISMATCH',
      DETAIL = 'O total de um imposto em result.totals difere da soma das linhas dele nos itens.';
  END IF;
  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$calc$;
ALTER FUNCTION dz23_private.f4_tax_calculation_check() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_tax_calculation_check() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_tax_calculations_check BEFORE INSERT ON public.fiscal_tax_calculations FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_tax_calculation_check();
CREATE TRIGGER trg_fiscal_tax_calculations_append_only BEFORE UPDATE OR DELETE ON public.fiscal_tax_calculations FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_tax_calculations_no_truncate BEFORE TRUNCATE ON public.fiscal_tax_calculations FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 6. RLS e privilégios --------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_tax_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_tax_rules FORCE ROW LEVEL SECURITY;
-- Catálogo sem inquilino: o app lê tudo, mas só dentro de transação com escopo de inquilino.
CREATE POLICY fiscal_tax_rules_app_select ON public.fiscal_tax_rules FOR SELECT TO dz23_app
  USING (COALESCE(pg_catalog.current_setting('dz23.tenant_id'::text, true), ''::text) <> ''::text);
CREATE POLICY fiscal_tax_rules_migrator ON public.fiscal_tax_rules TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_company_tax_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_company_tax_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_company_tax_rules_app_select ON public.fiscal_company_tax_rules FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_company_tax_rules_app_insert ON public.fiscal_company_tax_rules FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_company_tax_rules_app_update ON public.fiscal_company_tax_rules FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_company_tax_rules_migrator ON public.fiscal_company_tax_rules TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_tax_calculations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_tax_calculations FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_tax_calculations_app_select ON public.fiscal_tax_calculations FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_tax_calculations_app_insert ON public.fiscal_tax_calculations FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_tax_calculations_migrator ON public.fiscal_tax_calculations TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do
-- GRANT mínimo.
REVOKE ALL ON TABLE public.fiscal_tax_rules, public.fiscal_company_tax_rules, public.fiscal_tax_calculations FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_tax_rules, public.fiscal_company_tax_rules, public.fiscal_tax_calculations
  FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT ON TABLE public.fiscal_tax_rules TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fiscal_company_tax_rules TO dz23_app;
GRANT UPDATE (superseded_at, superseded_by) ON TABLE public.fiscal_company_tax_rules TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fiscal_tax_calculations TO dz23_app;

-- 7. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ------------------------------------------
DO $f4c1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_table text;
  v_role text;
  v_column text;
  v_function pg_catalog.regprocedure;
  v_name text;
  v_expected_policies constant jsonb := '{
    "public.fiscal_tax_rules": ["fiscal_tax_rules_app_select", "fiscal_tax_rules_migrator"],
    "public.fiscal_company_tax_rules": ["fiscal_company_tax_rules_app_select", "fiscal_company_tax_rules_app_insert", "fiscal_company_tax_rules_app_update", "fiscal_company_tax_rules_migrator"],
    "public.fiscal_tax_calculations": ["fiscal_tax_calculations_app_select", "fiscal_tax_calculations_app_insert", "fiscal_tax_calculations_migrator"]
  }'::jsonb;
  v_policies text[];
BEGIN
  FOR v_table IN SELECT pg_catalog.jsonb_object_keys(v_expected_policies) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = v_table::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_RLS_MISSING:%', v_table;
    END IF;
    v_policies := ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v_expected_policies -> v_table));
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table::pg_catalog.regclass AND p.polname = ANY (v_policies))
         <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
        RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') THEN
      RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_PRIVILEGE:dz23_app:select:%', v_table;
    END IF;
  END LOOP;

  -- Catálogo: o app só lê. Regras da empresa: o app insere e só fecha a versão. Cálculo: só insere.
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.fiscal_tax_rules', 'INSERT,UPDATE')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_company_tax_rules', 'INSERT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_tax_calculations', 'INSERT')
     OR pg_catalog.has_any_column_privilege('dz23_app', 'public.fiscal_tax_calculations', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_PRIVILEGE:dz23_app:escrita';
  END IF;
  FOR v_column IN SELECT a.attname FROM pg_catalog.pg_attribute AS a
                   WHERE a.attrelid = 'public.fiscal_company_tax_rules'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_company_tax_rules', v_column, 'UPDATE')
       <> (v_column = ANY (ARRAY['superseded_at', 'superseded_by'])) THEN
      RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_PRIVILEGE:dz23_app:update:%', v_column;
    END IF;
  END LOOP;

  -- Gatilhos ligados.
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (('public.fiscal_tax_rules'::pg_catalog.regclass, 'trg_fiscal_tax_rules_guard'),
                                       ('public.fiscal_tax_rules'::pg_catalog.regclass, 'trg_fiscal_tax_rules_no_truncate'),
                                       ('public.fiscal_company_tax_rules'::pg_catalog.regclass, 'trg_fiscal_company_tax_rules_guard'),
                                       ('public.fiscal_company_tax_rules'::pg_catalog.regclass, 'trg_fiscal_company_tax_rules_no_truncate'),
                                       ('public.fiscal_tax_calculations'::pg_catalog.regclass, 'trg_fiscal_tax_calculations_check'),
                                       ('public.fiscal_tax_calculations'::pg_catalog.regclass, 'trg_fiscal_tax_calculations_append_only'),
                                       ('public.fiscal_tax_calculations'::pg_catalog.regclass, 'trg_fiscal_tax_calculations_no_truncate'))) <> 7 THEN
    RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_TRIGGER_MISSING';
  END IF;

  -- Exclusões (empate de especificidade com vigência e conhecimento sobrepostos).
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS c
       WHERE c.contype = 'x' AND c.conname IN ('fiscal_tax_rules_no_overlap', 'fiscal_company_tax_rules_no_overlap')
         AND NOT c.condeferrable) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_EXCLUSION_MISSING';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo, nenhuma SECURITY DEFINER, nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f4_tax_rule_match_is_valid(jsonb)',
    'dz23_private.f4_tax_rule_guard()',
    'dz23_private.f4_fiscal_reject_mutation()',
    'dz23_private.f4_tax_calculation_check()'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_FUNCTION_UNSAFE:public:%', v_function;
    END IF;
    -- Só a função do CHECK tem EXECUTE para o app (os gatilhos rodam sem EXECUTE explícito).
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl
                WHERE p.oid = v_function AND acl.grantee <> p.proowner
                  AND NOT (acl.grantee = v_app AND v_function = 'dz23_private.f4_tax_rule_match_is_valid(jsonb)'::pg_catalog.regprocedure)) THEN
      RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f4_tax_rule_match_is_valid(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_FUNCTION_UNSAFE:match:execute';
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
    RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4c1_check$;

SET LOCAL search_path TO DEFAULT;
