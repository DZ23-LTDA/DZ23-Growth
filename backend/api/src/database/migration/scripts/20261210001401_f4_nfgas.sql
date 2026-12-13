-- F4-M6 (adendo DEC-69, REQ-F4-113): NFGas (modelo 76) a partir do ciclo de contrato e das leituras do medidor — unidade
-- consumidora (instalação + medidor) e leituras em tabelas fiscais PRÓPRIAS (decisão 8 do adendo). Migração para a frente;
-- roda na transação do motor, como dz23_migrator. Cria 2 tabelas e 1 função de gatilho; não altera tabela existente.
-- Nenhuma função é SECURITY DEFINER. Fonte: MOC NFGas 1.00g Anexo I
-- (evidencias/F04/K2/fontes/nfgas-moc-nfgas-anexo-i-leiaute-e-regras-de-valida-o-v1-00g): grupo instalacao (campos 63–73),
-- gMed (campos 88–96) e as regras G180 (rej. 520: medidor exige tpMedidor), G181 (rej. 521: conversor não informa tpMedidor)
-- e G180/rej. 522 (classe 99 exige a descrição).
--
-- 1. public.fiscal_gas_units: unidade consumidora do contrato (uma por contrato) — idInstalacao 1-15, tpInstalacao (1 cativo,
--    2 livre, 3 parcialmente livre), tpClasse (01-10, 99) com xClasse só e sempre na 99, município IBGE da instalação, o
--    serviço do catálogo que fatura o gás, o cClass do item (7 dígitos, informado pela empresa: a tabela de classificação do
--    item da NFGas não está publicada para download — PEND nova) e o equipamento (idEqp 2-20, tpEqp 1 medidor/2 conversor,
--    tpMedidor 1-4 exigido no medidor e proibido no conversor).
-- 2. public.fiscal_gas_readings: leituras, SÓ-INSERÇÃO — data da leitura anterior e da atual, valores com até 4 casas
--    (numeric(17,4); vMedAnt/vMedAtu "13 inteiras e 2 a 4 casas"), atual ≥ anterior, fator de correção opcional (> 0), data
--    prevista da próxima leitura (gFat/dProxLeitura), chave de envio (idempotência). Uma leitura por unidade e data.
-- RLS ENABLE + FORCE com políticas por dz23.tenant_id/dz23.company_id; GRANT mínimo a dz23_app (sem DELETE).
--
-- Reversão manual: scripts/down/20261210001401_f4_nfgas.sql (recusa com dado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m6_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_NFGAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.catalog_items', 'public.sales_contracts'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_NFGAS_DEPENDENCY_MISSING:%', dependency;
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_NFGAS_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_reject_mutation() (20261210000400)';
  END IF;
END
$f4m6_role$;

-- 1. Unidade consumidora ----------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_gas_units (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    contract_id uuid NOT NULL,
    product_id uuid NOT NULL,
    unit_code text NOT NULL,
    installation_type text NOT NULL,
    consumption_class text NOT NULL,
    class_description text,
    service_city_ibge text NOT NULL,
    cclass text NOT NULL,
    equipment_type text NOT NULL,
    meter_type text,
    meter_serial text NOT NULL,
    row_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fiscal_gas_units_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_gas_units_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_gas_units_contract_key UNIQUE (tenant_id, company_id, contract_id),
    CONSTRAINT fiscal_gas_units_code_key UNIQUE (tenant_id, company_id, unit_code),
    CONSTRAINT fiscal_gas_units_contract_fkey FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES public.sales_contracts (tenant_id, company_id, id),
    CONSTRAINT fiscal_gas_units_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.catalog_items (tenant_id, company_id, id),
    CONSTRAINT fiscal_gas_units_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    -- idInstalacao 1-15 (campo 64); tpInstalacao (campo 66, D30); tpClasse (campo 68, D31); xClasse 1-200 só na classe 99 (rej. 522).
    CONSTRAINT fiscal_gas_units_code_check CHECK (pg_catalog.char_length(unit_code) BETWEEN 1 AND 15 AND unit_code = pg_catalog.btrim(unit_code)),
    CONSTRAINT fiscal_gas_units_installation_check CHECK (installation_type = ANY (ARRAY['1'::text, '2'::text, '3'::text])),
    CONSTRAINT fiscal_gas_units_class_check CHECK (consumption_class = ANY (ARRAY['01'::text, '02'::text, '03'::text, '04'::text, '05'::text, '06'::text,
      '07'::text, '08'::text, '09'::text, '10'::text, '99'::text])),
    CONSTRAINT fiscal_gas_units_class_description_check CHECK ((consumption_class = '99'::text) = (class_description IS NOT NULL)
      AND ((class_description IS NULL) OR pg_catalog.char_length(pg_catalog.btrim(class_description)) BETWEEN 1 AND 200)),
    CONSTRAINT fiscal_gas_units_city_check CHECK (service_city_ibge ~ '^[0-9]{7}$'::text),
    CONSTRAINT fiscal_gas_units_cclass_check CHECK (cclass ~ '^[0-9]{7}$'::text),
    -- tpEqp (campo 95): 1 medidor, 2 conversor; tpMedidor (campo 96) 1-4: exigido no medidor (G180, rej. 520) e proibido no
    -- conversor (G181, rej. 521); idEqp 2-20 (campo 90).
    CONSTRAINT fiscal_gas_units_equipment_check CHECK (equipment_type = ANY (ARRAY['1'::text, '2'::text])),
    CONSTRAINT fiscal_gas_units_meter_type_check CHECK (((equipment_type = '1'::text) AND (meter_type IS NOT NULL) AND (meter_type = ANY (ARRAY['1'::text, '2'::text, '3'::text, '4'::text])))
      OR ((equipment_type = '2'::text) AND (meter_type IS NULL))),
    CONSTRAINT fiscal_gas_units_serial_check CHECK (pg_catalog.char_length(meter_serial) BETWEEN 2 AND 20 AND meter_serial = pg_catalog.btrim(meter_serial)),
    CONSTRAINT fiscal_gas_units_text_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)),
    CONSTRAINT fiscal_gas_units_row_version_check CHECK (row_version BETWEEN 1 AND 1000000)
);

COMMENT ON TABLE public.fiscal_gas_units IS
  'F4-M6 (DEC-69): unidade consumidora de gás canalizado (instalação + medidor) por contrato, para a NFGas. Tabela fiscal própria (decisão 8).';

-- 2. Leituras (só-inserção) -------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_gas_readings (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    unit_id uuid NOT NULL,
    previous_read_on date NOT NULL,
    previous_value numeric(17,4) NOT NULL,
    read_on date NOT NULL,
    current_value numeric(17,4) NOT NULL,
    correction_factor numeric(15,4),
    next_read_on date NOT NULL,
    idempotency_key_hash text NOT NULL,
    request_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_gas_readings_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_gas_readings_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_gas_readings_unit_date_key UNIQUE (tenant_id, company_id, unit_id, read_on),
    CONSTRAINT fiscal_gas_readings_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key_hash),
    CONSTRAINT fiscal_gas_readings_unit_fkey FOREIGN KEY (tenant_id, company_id, unit_id) REFERENCES public.fiscal_gas_units (tenant_id, company_id, id),
    CONSTRAINT fiscal_gas_readings_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    -- Leitura atual maior ou igual à anterior (GAS_READING_BACKWARDS no serviço; o banco confere de novo).
    CONSTRAINT fiscal_gas_readings_values_check CHECK (previous_value >= 0 AND current_value >= previous_value AND current_value <= 9999999999999.9999),
    CONSTRAINT fiscal_gas_readings_dates_check CHECK (previous_read_on < read_on AND next_read_on > read_on),
    CONSTRAINT fiscal_gas_readings_factor_check CHECK ((correction_factor IS NULL) OR (correction_factor > 0)),
    CONSTRAINT fiscal_gas_readings_hash_check CHECK (idempotency_key_hash ~ '^[0-9a-f]{64}$'::text AND request_hash ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fiscal_gas_readings_text_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.fiscal_gas_readings IS
  'F4-M6 (DEC-69): leituras do medidor da unidade consumidora (grupo gMed da NFGas). Só-inserção: leitura errada se corrige com outra leitura em outra data.';

CREATE INDEX fiscal_gas_readings_unit_idx ON public.fiscal_gas_readings USING btree (tenant_id, company_id, unit_id, read_on);

-- Guarda da unidade: chaves imutáveis e versão de 1 em 1. SECURITY INVOKER.
CREATE FUNCTION dz23_private.f4_gas_unit_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.contract_id IS DISTINCT FROM OLD.contract_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'GAS_UNIT_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_GAS_UNIT_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa, contrato e criação da unidade consumidora não mudam.';
  END IF;
  IF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
    RAISE EXCEPTION 'GAS_UNIT_VERSION' USING ERRCODE = '40001', HINT = 'DZ23_GAS_UNIT_VERSION',
      DETAIL = 'Toda alteração da unidade consumidora grava a versão seguinte.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_gas_unit_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_gas_unit_guard() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_gas_units_guard BEFORE UPDATE ON public.fiscal_gas_units FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_gas_unit_guard();
CREATE TRIGGER trg_fiscal_gas_units_no_delete BEFORE DELETE ON public.fiscal_gas_units FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_gas_units_no_truncate BEFORE TRUNCATE ON public.fiscal_gas_units FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_gas_readings_append_only BEFORE UPDATE OR DELETE ON public.fiscal_gas_readings FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_gas_readings_no_truncate BEFORE TRUNCATE ON public.fiscal_gas_readings FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 3. RLS e privilégios -------------------------------------------------------------------------------------------------
DO $f4m6_rls$
DECLARE
  v_table text;
  v_using constant text := '(tenant_id = pg_catalog.current_setting(''dz23.tenant_id''::text, true)) AND (company_id = pg_catalog.current_setting(''dz23.company_id''::text, true))';
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fiscal_gas_units', 'fiscal_gas_readings'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR SELECT TO dz23_app USING (%s)', v_table || '_app_select', v_table, v_using);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR INSERT TO dz23_app WITH CHECK (%s)', v_table || '_app_insert', v_table, v_using);
    IF v_table = 'fiscal_gas_units' THEN
      EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR UPDATE TO dz23_app USING (%s) WITH CHECK (%s)', v_table || '_app_update', v_table, v_using, v_using);
    END IF;
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I TO dz23_migrator USING (true) WITH CHECK (true)', v_table || '_migrator', v_table);
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', v_table);
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker', v_table);
    EXECUTE pg_catalog.format('GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app', v_table);
  END LOOP;
END
$f4m6_rls$;

GRANT UPDATE (product_id, unit_code, installation_type, consumption_class, class_description, service_city_ibge, cclass, equipment_type, meter_type,
  meter_serial, row_version, updated_by) ON TABLE public.fiscal_gas_units TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. --------------------------------------------------
DO $f4m6_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_role text;
  v_expected integer;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fiscal_gas_units', 'fiscal_gas_readings'] LOOP
    v_expected := 3;
    IF v_table = 'fiscal_gas_units' THEN v_expected := 4; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = pg_catalog.to_regclass('public.' || v_table) AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F4_NFGAS_RLS_MISSING:%', v_table;
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = pg_catalog.to_regclass('public.' || v_table)) <> v_expected THEN
      RAISE EXCEPTION 'DZ23_F4_NFGAS_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
        RAISE EXCEPTION 'DZ23_F4_NFGAS_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT,INSERT') THEN
      RAISE EXCEPTION 'DZ23_F4_NFGAS_PRIVILEGE:dz23_app:select-insert:%', v_table;
    END IF;
  END LOOP;
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.fiscal_gas_readings', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_gas_units', 'contract_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_gas_units', 'id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_NFGAS_PRIVILEGE:dz23_app:imutavel';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE t.tgrelid = 'public.fiscal_gas_units'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND t.tgname = ANY (ARRAY['trg_fiscal_gas_units_guard', 'trg_fiscal_gas_units_no_delete', 'trg_fiscal_gas_units_no_truncate'])) <> 3
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE t.tgrelid = 'public.fiscal_gas_readings'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND t.tgname = ANY (ARRAY['trg_fiscal_gas_readings_append_only', 'trg_fiscal_gas_readings_no_truncate'])) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_NFGAS_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = 'dz23_private.f4_gas_unit_guard()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
       AND p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner)) THEN
    RAISE EXCEPTION 'DZ23_F4_NFGAS_FUNCTION_UNSAFE';
  END IF;
END
$f4m6_check$;

SET LOCAL search_path TO DEFAULT;
