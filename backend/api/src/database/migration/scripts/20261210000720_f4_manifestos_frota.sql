-- F4-M3 (adendo DEC-69, REQ-F4-109): frota do MDF-e (veículos e condutores) e manifestos — a operação de origem do MDF-e
-- (modelo 58, rodoviário) — e os alertas de manifesto aberto. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Cria 8 tabelas e 8 funções; não altera tabela existente nem apaga dado. Nenhuma função é SECURITY DEFINER.
-- Fontes: MOC MDF-e 3.00b Visão Geral e Anexo I e PL MDF-e 3.00b NT 2025.001 v1.05 (evidencias/F04/K2/fontes/mdfe-*).
--
-- 1. public.transport_vehicles (frota por estabelecimento): placa no formato nacional (Anexo I F89, rej. 646), RENAVAM
--    9-11, tara/capacidade 0-999999 kg e 0-999 m3, tpCar 00-05, tpRod 01-06 só na tração, reboque com capacidade em kg,
--    veículo de terceiro com proprietário (FK para public.parties), RNTRC de 8 dígitos e tpProp (esquema do modal).
--    Placa única por empresa.
-- 2. public.transport_drivers (empresa inteira): nome 2-60 e CPF com DV válido (dz23_private.f4_cpf_is_valid — Anexo I
--    F100, rej. 645). CPF único por empresa e imutável. Dado pessoal: guarda e LGPD pela H5; nunca em log nem trilha.
-- 3. public.fiscal_manifests: o manifesto na versão atual (`row_version`): tpEmit (prestador/carga própria), tpTransp,
--    UF de início e de fim (sem EX nesta versão), UFs de percurso (0-25, sem repetir início/fim), municípios de
--    carregamento (1-50, da UF de início — F08 rej. 456, F10 rej. 685), veículo de tração (FK), carga (vCarga 13,2,
--    qCarga 11,4, cUnid, prodPred), seguro (jsonb). Gatilho fiscal_manifests_guard: chaves imutáveis, versão de 1 em 1 e
--    manifesto com MDF-e vivo em public.fiscal_documents (origem 'manifesto') NÃO muda (HINT DZ23_FISCAL_ORIGIN_LOCKED).
-- 4. Listas por versão, SÓ-INSERÇÃO (dz23_private.f4_fiscal_reject_mutation da C1), só da versão ATUAL do manifesto:
--    fiscal_manifest_unloadings (município de descarregamento da UF de fim — F11 rej. 612 —, sem repetir — F13 rej. 680 —,
--    chaves de CT-e 57 e de NF-e 55 com DV pela D4 e ao menos um documento — F26 rej. 616), fiscal_manifest_trailers
--    (até 3 reboques), fiscal_manifest_drivers (até 10 no manifesto; o condutor incluído pelo evento 110114 entra com
--    source 'evento' e o id do MDF-e) e fiscal_manifest_contractors (FK para public.parties).
-- 5. public.fiscal_manifest_open_alerts: alerta "manifesto aberto há N dias" (fonte do sino, I7), UM por MDF-e por dia
--    (índice único), só-inserção.
-- RLS ENABLE + FORCE com políticas por dz23.tenant_id/dz23.company_id em todas; GRANT mínimo a dz23_app (sem DELETE).
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL) e dono de TODA
-- função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: só cria objetos novos. Reversão manual: scripts/down/20261210000720_f4_manifestos_frota.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m3_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.company_establishments', 'public.parties', 'public.fiscal_documents'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_DEPENDENCY_MISSING:%', dependency;
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f4_access_key_is_valid(text, text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                     WHERE a.attrelid = 'public.fiscal_documents'::pg_catalog.regclass AND a.attname = 'origin_kind' AND NOT a.attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_DEPENDENCY_MISSING:%', 'documentos fiscais v2 (20261210000550) e regras (20261210000400)';
  END IF;
END
$f4m3_role$;

-- 0. Funções de conferência (IMMUTABLE, usadas nos CHECK) ----------------------------------------------------------
-- Código IBGE da UF (tabela do IBGE; a mesma do M1/A3). UF fora da lista → NULL.
CREATE FUNCTION dz23_private.f4_uf_ibge(p_uf text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $uf$
  SELECT (ARRAY['12', '27', '16', '13', '29', '23', '53', '32', '52', '21', '51', '50', '31', '15', '25', '41', '26', '22', '33', '24', '43', '11', '14', '42', '35', '28', '17'])[
    pg_catalog.array_position(ARRAY['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS',
                                    'RO', 'RR', 'SC', 'SP', 'SE', 'TO'], p_uf)]
$uf$;
ALTER FUNCTION dz23_private.f4_uf_ibge(text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_uf_ibge(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_uf_ibge(text) TO dz23_app;

-- CPF: 11 dígitos, não repetidos, DV módulo 11 (Receita Federal; Anexo I F100, rej. 645).
CREATE FUNCTION dz23_private.f4_cpf_is_valid(p_cpf text) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $cpf$
DECLARE
  v_sum integer;
  v_dv integer;
  i integer;
BEGIN
  IF p_cpf IS NULL OR p_cpf !~ '^[0-9]{11}$' OR p_cpf ~ '^(.)\1{10}$' THEN
    RETURN false;
  END IF;
  v_sum := 0;
  FOR i IN 1..9 LOOP
    v_sum := v_sum + (substr(p_cpf, i, 1))::integer * (11 - i);
  END LOOP;
  v_dv := (v_sum * 10) % 11;
  IF v_dv = 10 THEN v_dv := 0; END IF;
  IF v_dv <> (substr(p_cpf, 10, 1))::integer THEN
    RETURN false;
  END IF;
  v_sum := 0;
  FOR i IN 1..10 LOOP
    v_sum := v_sum + (substr(p_cpf, i, 1))::integer * (12 - i);
  END LOOP;
  v_dv := (v_sum * 10) % 11;
  IF v_dv = 10 THEN v_dv := 0; END IF;
  RETURN v_dv = (substr(p_cpf, 11, 1))::integer;
END;
$cpf$;
ALTER FUNCTION dz23_private.f4_cpf_is_valid(text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_cpf_is_valid(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_cpf_is_valid(text) TO dz23_app;

-- Lista de chaves de acesso do modelo pedido: cada uma pela D4 (DV, CNPJ alfanumérico), sem repetir, até 10000.
CREATE FUNCTION dz23_private.f4_access_keys_are_valid(p_keys text[], p_model text) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $keys$
DECLARE
  v_key text;
BEGIN
  IF p_keys IS NULL OR cardinality(p_keys) > 10000 THEN
    RETURN false;
  END IF;
  FOREACH v_key IN ARRAY p_keys LOOP
    IF v_key IS NULL OR NOT dz23_private.f4_access_key_is_valid(v_key, p_model) THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN cardinality(p_keys) = cardinality(ARRAY(SELECT DISTINCT k FROM unnest(p_keys) AS k));
END;
$keys$;
ALTER FUNCTION dz23_private.f4_access_keys_are_valid(text[], text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_access_keys_are_valid(text[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_access_keys_are_valid(text[], text) TO dz23_app;

-- Municípios IBGE (7 dígitos) da UF, sem repetir, entre p_min e p_max (Anexo I F08/F10).
CREATE FUNCTION dz23_private.f4_cities_of_uf(p_cities text[], p_uf text, p_min integer, p_max integer) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $cities$
DECLARE
  v_code text := dz23_private.f4_uf_ibge(p_uf);
  v_city text;
BEGIN
  IF v_code IS NULL OR p_cities IS NULL OR cardinality(p_cities) < p_min OR cardinality(p_cities) > p_max THEN
    RETURN false;
  END IF;
  FOREACH v_city IN ARRAY p_cities LOOP
    IF v_city IS NULL OR v_city !~ '^[0-9]{7}$' OR left(v_city, 2) <> v_code THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN cardinality(p_cities) = cardinality(ARRAY(SELECT DISTINCT c FROM unnest(p_cities) AS c));
END;
$cities$;
ALTER FUNCTION dz23_private.f4_cities_of_uf(text[], text, integer, integer) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_cities_of_uf(text[], text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_cities_of_uf(text[], text, integer, integer) TO dz23_app;

-- 1. Veículos ------------------------------------------------------------------------------------------------------
CREATE TABLE public.transport_vehicles (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    establishment_id uuid NOT NULL,
    kind text NOT NULL,
    plate text NOT NULL,
    renavam text,
    tare_kg integer NOT NULL,
    capacity_kg integer,
    capacity_m3 integer,
    body_type text NOT NULL,
    wheel_type text,
    ownership text NOT NULL,
    owner_party_id uuid,
    owner_rntrc text,
    owner_type text,
    uf text,
    active boolean DEFAULT true NOT NULL,
    row_version integer DEFAULT 1 NOT NULL,
    create_idempotency_key_hash text NOT NULL,
    create_request_hash text NOT NULL,
    last_update_key_hash text,
    last_update_request_hash text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT transport_vehicles_pkey PRIMARY KEY (id),
    CONSTRAINT transport_vehicles_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT transport_vehicles_idempotency_key UNIQUE (tenant_id, company_id, create_idempotency_key_hash),
    CONSTRAINT transport_vehicles_plate_key UNIQUE (tenant_id, company_id, plate),
    CONSTRAINT transport_vehicles_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id)
      REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT transport_vehicles_owner_fkey FOREIGN KEY (tenant_id, company_id, owner_party_id) REFERENCES public.parties (tenant_id, company_id, id),
    CONSTRAINT transport_vehicles_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT transport_vehicles_kind_check CHECK (kind = ANY (ARRAY['tracao'::text, 'reboque'::text])),
    -- Placa nacional (Anexo I F89, rej. 646).
    CONSTRAINT transport_vehicles_plate_check CHECK (plate ~ '^[A-Z]{3}[0-9][0-9A-Z][0-9]{2}$'::text),
    CONSTRAINT transport_vehicles_renavam_check CHECK ((renavam IS NULL) OR (renavam ~ '^[0-9]{9,11}$'::text)),
    CONSTRAINT transport_vehicles_weights_check CHECK (tare_kg BETWEEN 0 AND 999999 AND ((capacity_kg IS NULL) OR (capacity_kg BETWEEN 0 AND 999999))
      AND ((capacity_m3 IS NULL) OR (capacity_m3 BETWEEN 0 AND 999))),
    CONSTRAINT transport_vehicles_body_type_check CHECK (body_type = ANY (ARRAY['00'::text, '01'::text, '02'::text, '03'::text, '04'::text, '05'::text])),
    CONSTRAINT transport_vehicles_wheel_type_check CHECK ((wheel_type IS NULL) OR (wheel_type = ANY (ARRAY['01'::text, '02'::text, '03'::text, '04'::text, '05'::text, '06'::text]))),
    -- Tração com tpRod; reboque sem tpRod e com capacidade em kg (esquema do modal rodoviário).
    CONSTRAINT transport_vehicles_kind_shape_check CHECK ((kind = 'tracao'::text AND wheel_type IS NOT NULL)
      OR (kind = 'reboque'::text AND wheel_type IS NULL AND capacity_kg IS NOT NULL)),
    CONSTRAINT transport_vehicles_ownership_check CHECK (ownership = ANY (ARRAY['proprio'::text, 'terceiro'::text])),
    CONSTRAINT transport_vehicles_owner_type_check CHECK ((owner_type IS NULL) OR (owner_type = ANY (ARRAY['tac_agregado'::text, 'tac_independente'::text, 'outros'::text]))),
    CONSTRAINT transport_vehicles_owner_shape_check CHECK (
      (ownership = 'terceiro'::text AND owner_party_id IS NOT NULL AND owner_rntrc ~ '^[0-9]{8}$'::text AND owner_type IS NOT NULL)
      OR (ownership = 'proprio'::text AND owner_party_id IS NULL AND owner_rntrc IS NULL AND owner_type IS NULL)),
    CONSTRAINT transport_vehicles_uf_check CHECK ((uf IS NULL) OR (dz23_private.f4_uf_ibge(uf) IS NOT NULL)),
    CONSTRAINT transport_vehicles_text_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)),
    CONSTRAINT transport_vehicles_hash_check CHECK (create_idempotency_key_hash ~ '^[0-9a-f]{64}$'::text AND create_request_hash ~ '^[0-9a-f]{64}$'::text
      AND ((last_update_key_hash IS NULL) = (last_update_request_hash IS NULL))
      AND ((last_update_key_hash IS NULL) OR (last_update_key_hash ~ '^[0-9a-f]{64}$'::text AND last_update_request_hash ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT transport_vehicles_row_version_check CHECK (row_version BETWEEN 1 AND 1000000)
);

COMMENT ON TABLE public.transport_vehicles IS
  'F4-M3 (DEC-69): veículos do MDF-e rodoviário (tração e reboque) por estabelecimento. Regras do PL MDF-e 3.00b (mdfeModalRodoviario) e do Anexo I (F89) no CHECK.';

CREATE INDEX transport_vehicles_establishment_idx ON public.transport_vehicles USING btree (tenant_id, company_id, establishment_id, kind);

-- 2. Condutores -------------------------------------------------------------------------------------------------
CREATE TABLE public.transport_drivers (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    cpf text NOT NULL,
    active boolean DEFAULT true NOT NULL,
    row_version integer DEFAULT 1 NOT NULL,
    create_idempotency_key_hash text NOT NULL,
    create_request_hash text NOT NULL,
    last_update_key_hash text,
    last_update_request_hash text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT transport_drivers_pkey PRIMARY KEY (id),
    CONSTRAINT transport_drivers_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT transport_drivers_idempotency_key UNIQUE (tenant_id, company_id, create_idempotency_key_hash),
    CONSTRAINT transport_drivers_cpf_key UNIQUE (tenant_id, company_id, cpf),
    CONSTRAINT transport_drivers_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    -- condutor/xNome 2-60 (esquema); CPF com DV (Anexo I F100, rej. 645).
    CONSTRAINT transport_drivers_name_check CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 2 AND 60),
    CONSTRAINT transport_drivers_cpf_check CHECK (dz23_private.f4_cpf_is_valid(cpf)),
    CONSTRAINT transport_drivers_text_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)),
    CONSTRAINT transport_drivers_hash_check CHECK (create_idempotency_key_hash ~ '^[0-9a-f]{64}$'::text AND create_request_hash ~ '^[0-9a-f]{64}$'::text
      AND ((last_update_key_hash IS NULL) = (last_update_request_hash IS NULL))
      AND ((last_update_key_hash IS NULL) OR (last_update_key_hash ~ '^[0-9a-f]{64}$'::text AND last_update_request_hash ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT transport_drivers_row_version_check CHECK (row_version BETWEEN 1 AND 1000000)
);

COMMENT ON TABLE public.transport_drivers IS
  'F4-M3 (DEC-69): condutores do MDF-e. CPF é dado pessoal (LGPD, guarda pela H5): nunca em log, trilha nem resposta da API (só mascarado).';
COMMENT ON COLUMN public.transport_drivers.cpf IS 'Dado pessoal (LGPD). Só o servidor lê, para montar o MDF-e (condutor/CPF).';

-- Guardas da frota: chaves imutáveis e versão de 1 em 1. SECURITY INVOKER.
CREATE FUNCTION dz23_private.f4_transport_vehicle_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $vehicle$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.establishment_id IS DISTINCT FROM OLD.establishment_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.create_idempotency_key_hash IS DISTINCT FROM OLD.create_idempotency_key_hash
     OR NEW.create_request_hash IS DISTINCT FROM OLD.create_request_hash
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'TRANSPORT_VEHICLE_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_TRANSPORT_VEHICLE_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa, estabelecimento, tipo e criação de um veículo não mudam.';
  END IF;
  IF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
    RAISE EXCEPTION 'TRANSPORT_VEHICLE_VERSION' USING ERRCODE = '40001', HINT = 'DZ23_TRANSPORT_VEHICLE_VERSION',
      DETAIL = 'Toda alteração do veículo grava a versão seguinte.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$vehicle$;
ALTER FUNCTION dz23_private.f4_transport_vehicle_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_transport_vehicle_guard() FROM PUBLIC;

CREATE FUNCTION dz23_private.f4_transport_driver_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $driver$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.cpf IS DISTINCT FROM OLD.cpf
     OR NEW.create_idempotency_key_hash IS DISTINCT FROM OLD.create_idempotency_key_hash
     OR NEW.create_request_hash IS DISTINCT FROM OLD.create_request_hash
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'TRANSPORT_DRIVER_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_TRANSPORT_DRIVER_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa, CPF e criação de um condutor não mudam.';
  END IF;
  IF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
    RAISE EXCEPTION 'TRANSPORT_DRIVER_VERSION' USING ERRCODE = '40001', HINT = 'DZ23_TRANSPORT_DRIVER_VERSION',
      DETAIL = 'Toda alteração do condutor grava a versão seguinte.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$driver$;
ALTER FUNCTION dz23_private.f4_transport_driver_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_transport_driver_guard() FROM PUBLIC;

CREATE TRIGGER trg_transport_vehicles_guard BEFORE UPDATE ON public.transport_vehicles FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_transport_vehicle_guard();
CREATE TRIGGER trg_transport_vehicles_no_delete BEFORE DELETE ON public.transport_vehicles FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_transport_vehicles_no_truncate BEFORE TRUNCATE ON public.transport_vehicles FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_transport_drivers_guard BEFORE UPDATE ON public.transport_drivers FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_transport_driver_guard();
CREATE TRIGGER trg_transport_drivers_no_delete BEFORE DELETE ON public.transport_drivers FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_transport_drivers_no_truncate BEFORE TRUNCATE ON public.transport_drivers FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 3. Manifesto ----------------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_manifests (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    establishment_id uuid NOT NULL,
    emitter_type text NOT NULL,
    carrier_type text,
    start_uf text NOT NULL,
    end_uf text NOT NULL,
    route_ufs text[] DEFAULT ARRAY[]::text[] NOT NULL,
    loading_cities text[] NOT NULL,
    vehicle_id uuid NOT NULL,
    cargo_value_cents bigint NOT NULL,
    cargo_quantity numeric(15,4) NOT NULL,
    cargo_unit text NOT NULL,
    cargo_product text,
    cargo_type text,
    cargo_ncm text,
    insurance jsonb DEFAULT '[]'::jsonb NOT NULL,
    fact_date date NOT NULL,
    status text DEFAULT 'pronto'::text NOT NULL,
    owner_id text NOT NULL,
    row_version integer DEFAULT 1 NOT NULL,
    create_idempotency_key_hash text NOT NULL,
    create_request_hash text NOT NULL,
    last_update_key_hash text,
    last_update_request_hash text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fiscal_manifests_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_manifests_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_manifests_idempotency_key UNIQUE (tenant_id, company_id, create_idempotency_key_hash),
    CONSTRAINT fiscal_manifests_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id)
      REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_manifests_vehicle_fkey FOREIGN KEY (tenant_id, company_id, vehicle_id) REFERENCES public.transport_vehicles (tenant_id, company_id, id),
    CONSTRAINT fiscal_manifests_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fiscal_manifests_emitter_type_check CHECK (emitter_type = ANY (ARRAY['prestador_servico'::text, 'carga_propria'::text])),
    CONSTRAINT fiscal_manifests_carrier_type_check CHECK ((carrier_type IS NULL) OR (carrier_type = ANY (ARRAY['etc'::text, 'tac'::text, 'ctc'::text]))),
    CONSTRAINT fiscal_manifests_status_check CHECK (status = ANY (ARRAY['rascunho'::text, 'pronto'::text])),
    -- UF de início e de fim da tabela do IBGE (sem EX nesta versão).
    CONSTRAINT fiscal_manifests_uf_check CHECK (dz23_private.f4_uf_ibge(start_uf) IS NOT NULL AND dz23_private.f4_uf_ibge(end_uf) IS NOT NULL),
    -- infPercurso 0-25, UFs do Brasil, sem repetir a de início nem a de fim (Anexo I).
    CONSTRAINT fiscal_manifests_route_check CHECK (pg_catalog.cardinality(route_ufs) <= 25
      AND route_ufs <@ ARRAY['AC'::text, 'AL'::text, 'AP'::text, 'AM'::text, 'BA'::text, 'CE'::text, 'DF'::text, 'ES'::text, 'GO'::text, 'MA'::text, 'MT'::text, 'MS'::text,
                             'MG'::text, 'PA'::text, 'PB'::text, 'PR'::text, 'PE'::text, 'PI'::text, 'RJ'::text, 'RN'::text, 'RS'::text, 'RO'::text, 'RR'::text, 'SC'::text,
                             'SP'::text, 'SE'::text, 'TO'::text]
      AND NOT (start_uf = ANY (route_ufs)) AND NOT (end_uf = ANY (route_ufs))),
    -- infMunCarrega 1-50 da UF de carregamento, sem repetir (F08 rej. 456, F10 rej. 685).
    CONSTRAINT fiscal_manifests_loading_check CHECK (dz23_private.f4_cities_of_uf(loading_cities, start_uf, 1, 50)),
    -- vCarga 13,2 (centavos) e qCarga 11,4 > 0; cUnid 01-KG, 02-TON.
    CONSTRAINT fiscal_manifests_cargo_check CHECK (cargo_value_cents BETWEEN 0 AND 999999999999999 AND cargo_quantity > 0 AND cargo_quantity < 100000000000
      AND cargo_unit = ANY (ARRAY['KG'::text, 'TON'::text])),
    -- prodPred: tpCarga 01-11 (Resolução ANTT 5.849/2019, citada no leiaute) e xProd 1-120, juntos; NCM 8.
    CONSTRAINT fiscal_manifests_product_check CHECK (((cargo_product IS NULL) = (cargo_type IS NULL))
      AND ((cargo_type IS NULL) OR (cargo_type = ANY (ARRAY['01'::text, '02'::text, '03'::text, '04'::text, '05'::text, '06'::text, '07'::text, '08'::text, '09'::text, '10'::text, '11'::text])))
      AND ((cargo_product IS NULL) OR pg_catalog.char_length(pg_catalog.btrim(cargo_product)) BETWEEN 1 AND 120)
      AND ((cargo_ncm IS NULL) OR (cargo_ncm ~ '^[0-9]{8}$'::text))),
    CONSTRAINT fiscal_manifests_insurance_check CHECK (pg_catalog.jsonb_typeof(insurance) = 'array'::text AND pg_catalog.jsonb_array_length(insurance) <= 20),
    CONSTRAINT fiscal_manifests_text_check CHECK (pg_catalog.char_length(owner_id) BETWEEN 1 AND 200 AND pg_catalog.btrim(created_by) <> ''
      AND pg_catalog.char_length(created_by) <= 200 AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)),
    CONSTRAINT fiscal_manifests_hash_check CHECK (create_idempotency_key_hash ~ '^[0-9a-f]{64}$'::text AND create_request_hash ~ '^[0-9a-f]{64}$'::text
      AND ((last_update_key_hash IS NULL) = (last_update_request_hash IS NULL))
      AND ((last_update_key_hash IS NULL) OR (last_update_key_hash ~ '^[0-9a-f]{64}$'::text AND last_update_request_hash ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT fiscal_manifests_row_version_check CHECK (row_version BETWEEN 1 AND 1000000)
);

COMMENT ON TABLE public.fiscal_manifests IS
  'F4-M3 (DEC-69): manifesto, origem do MDF-e (58) rodoviário. Sem tributo. Regras do MOC MDF-e 3.00b Anexo I no CHECK. Com MDF-e vivo não muda.';

CREATE INDEX fiscal_manifests_scope_fact_idx ON public.fiscal_manifests USING btree (tenant_id, company_id, fact_date DESC, created_at DESC);
CREATE INDEX fiscal_manifests_owner_idx ON public.fiscal_manifests USING btree (tenant_id, company_id, owner_id);

-- Guarda: chaves imutáveis, versão de 1 em 1, MDF-e vivo trava o manifesto. SECURITY INVOKER.
CREATE FUNCTION dz23_private.f4_fiscal_manifest_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.establishment_id IS DISTINCT FROM OLD.establishment_id
     OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
     OR NEW.create_idempotency_key_hash IS DISTINCT FROM OLD.create_idempotency_key_hash
     OR NEW.create_request_hash IS DISTINCT FROM OLD.create_request_hash
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'FISCAL_MANIFEST_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_MANIFEST_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa, estabelecimento, dono e criação de um manifesto não mudam.';
  END IF;
  IF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
    RAISE EXCEPTION 'FISCAL_MANIFEST_VERSION' USING ERRCODE = '40001', HINT = 'DZ23_FISCAL_MANIFEST_VERSION',
      DETAIL = 'Toda alteração do manifesto grava a versão seguinte.';
  END IF;
  -- Leitura da nota no gatilho (não é trava de migração): SECURITY INVOKER, pela RLS da empresa.
  IF EXISTS (
             SELECT 1 FROM public.fiscal_documents AS d
              WHERE d.tenant_id::text = OLD.tenant_id AND d.company_id::text = OLD.company_id AND d.model_version = 2
                AND d.origin_kind = 'manifesto' AND d.origin_id = OLD.id::text
                AND d.canonical_status = ANY (ARRAY['rascunho', 'enviando', 'processando', 'autorizada', 'cancelamento_pendente', 'situacao_incerta', 'em_contingencia'])) THEN
    RAISE EXCEPTION 'FISCAL_ORIGIN_LOCKED' USING ERRCODE = '55000', HINT = 'DZ23_FISCAL_ORIGIN_LOCKED',
      DETAIL = 'O manifesto tem MDF-e em andamento ou autorizado; cancele (até 24 h) ou encerre o MDF-e e crie outro manifesto.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_fiscal_manifest_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_manifest_guard() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_manifests_guard BEFORE UPDATE ON public.fiscal_manifests FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_manifest_guard();
CREATE TRIGGER trg_fiscal_manifests_no_delete BEFORE DELETE ON public.fiscal_manifests FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_manifests_no_truncate BEFORE TRUNCATE ON public.fiscal_manifests FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 4. Listas por versão (só-inserção) -----------------------------------------------------------------------------
CREATE TABLE public.fiscal_manifest_unloadings (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    manifest_id uuid NOT NULL,
    manifest_version integer NOT NULL,
    position integer NOT NULL,
    city_ibge text NOT NULL,
    cte_keys text[] DEFAULT ARRAY[]::text[] NOT NULL,
    nfe_keys text[] DEFAULT ARRAY[]::text[] NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_manifest_unloadings_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_manifest_unloadings_position_key UNIQUE (tenant_id, company_id, manifest_id, manifest_version, position),
    -- Município de descarregamento sem repetir (F13, rej. 680).
    CONSTRAINT fiscal_manifest_unloadings_city_key UNIQUE (tenant_id, company_id, manifest_id, manifest_version, city_ibge),
    CONSTRAINT fiscal_manifest_unloadings_manifest_fkey FOREIGN KEY (tenant_id, company_id, manifest_id) REFERENCES public.fiscal_manifests (tenant_id, company_id, id),
    CONSTRAINT fiscal_manifest_unloadings_city_check CHECK (city_ibge ~ '^[0-9]{7}$'::text),
    -- Chaves de CT-e (57) e de NF-e (55) pela D4 (DV, CNPJ alfanumérico), sem repetir (Anexo I F05, rej. 253).
    CONSTRAINT fiscal_manifest_unloadings_keys_check CHECK (dz23_private.f4_access_keys_are_valid(cte_keys, '57'::text)
      AND dz23_private.f4_access_keys_are_valid(nfe_keys, '55'::text)),
    -- Ao menos um documento por município (F26, rej. 616; o DZ23 não emite com carregamento posterior).
    CONSTRAINT fiscal_manifest_unloadings_documents_check CHECK ((pg_catalog.cardinality(cte_keys) + pg_catalog.cardinality(nfe_keys)) >= 1),
    CONSTRAINT fiscal_manifest_unloadings_numbers_check CHECK (manifest_version BETWEEN 1 AND 1000000 AND position BETWEEN 1 AND 1000),
    CONSTRAINT fiscal_manifest_unloadings_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.fiscal_manifest_trailers (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    manifest_id uuid NOT NULL,
    manifest_version integer NOT NULL,
    position integer NOT NULL,
    vehicle_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_manifest_trailers_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_manifest_trailers_position_key UNIQUE (tenant_id, company_id, manifest_id, manifest_version, position),
    CONSTRAINT fiscal_manifest_trailers_vehicle_key UNIQUE (tenant_id, company_id, manifest_id, manifest_version, vehicle_id),
    CONSTRAINT fiscal_manifest_trailers_manifest_fkey FOREIGN KEY (tenant_id, company_id, manifest_id) REFERENCES public.fiscal_manifests (tenant_id, company_id, id),
    CONSTRAINT fiscal_manifest_trailers_vehicle_fkey FOREIGN KEY (tenant_id, company_id, vehicle_id) REFERENCES public.transport_vehicles (tenant_id, company_id, id),
    -- veicReboque 0-3 (esquema do modal rodoviário).
    CONSTRAINT fiscal_manifest_trailers_numbers_check CHECK (manifest_version BETWEEN 1 AND 1000000 AND position BETWEEN 1 AND 3),
    CONSTRAINT fiscal_manifest_trailers_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.fiscal_manifest_drivers (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    manifest_id uuid NOT NULL,
    manifest_version integer NOT NULL,
    position integer NOT NULL,
    driver_id uuid NOT NULL,
    source text NOT NULL,
    fiscal_document_id uuid,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_manifest_drivers_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_manifest_drivers_position_key UNIQUE (tenant_id, company_id, manifest_id, manifest_version, position),
    CONSTRAINT fiscal_manifest_drivers_manifest_fkey FOREIGN KEY (tenant_id, company_id, manifest_id) REFERENCES public.fiscal_manifests (tenant_id, company_id, id),
    CONSTRAINT fiscal_manifest_drivers_driver_fkey FOREIGN KEY (tenant_id, company_id, driver_id) REFERENCES public.transport_drivers (tenant_id, company_id, id),
    CONSTRAINT fiscal_manifest_drivers_source_check CHECK (source = ANY (ARRAY['manifesto'::text, 'evento'::text])),
    -- condutor 1-10 no manifesto; o incluído pelo evento 110114 leva o id do MDF-e.
    CONSTRAINT fiscal_manifest_drivers_shape_check CHECK ((source = 'manifesto'::text AND fiscal_document_id IS NULL AND position BETWEEN 1 AND 10)
      OR (source = 'evento'::text AND fiscal_document_id IS NOT NULL)),
    CONSTRAINT fiscal_manifest_drivers_numbers_check CHECK (manifest_version BETWEEN 1 AND 1000000 AND position BETWEEN 1 AND 200),
    CONSTRAINT fiscal_manifest_drivers_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.fiscal_manifest_contractors (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    manifest_id uuid NOT NULL,
    manifest_version integer NOT NULL,
    position integer NOT NULL,
    party_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_manifest_contractors_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_manifest_contractors_position_key UNIQUE (tenant_id, company_id, manifest_id, manifest_version, position),
    CONSTRAINT fiscal_manifest_contractors_party_key UNIQUE (tenant_id, company_id, manifest_id, manifest_version, party_id),
    CONSTRAINT fiscal_manifest_contractors_manifest_fkey FOREIGN KEY (tenant_id, company_id, manifest_id) REFERENCES public.fiscal_manifests (tenant_id, company_id, id),
    CONSTRAINT fiscal_manifest_contractors_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties (tenant_id, company_id, id),
    CONSTRAINT fiscal_manifest_contractors_numbers_check CHECK (manifest_version BETWEEN 1 AND 1000000 AND position BETWEEN 1 AND 20),
    CONSTRAINT fiscal_manifest_contractors_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

-- Filhos só da versão ATUAL do manifesto (histórico preservado; nada é apagado); descarregamento na UF de fim (F11,
-- rej. 612). SECURITY INVOKER.
CREATE FUNCTION dz23_private.f4_fiscal_manifest_child_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $child$
DECLARE
  v_end_uf text;
BEGIN
  SELECT m.end_uf INTO v_end_uf
    FROM public.fiscal_manifests AS m
   WHERE m.tenant_id = NEW.tenant_id AND m.company_id = NEW.company_id AND m.id = NEW.manifest_id AND m.row_version = NEW.manifest_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FISCAL_MANIFEST_CHILD_VERSION' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_MANIFEST_CHILD_VERSION',
      DETAIL = 'As listas do manifesto só são gravadas para a versão atual.';
  END IF;
  IF TG_TABLE_NAME = 'fiscal_manifest_unloadings' THEN
    IF left(NEW.city_ibge, 2) IS DISTINCT FROM dz23_private.f4_uf_ibge(v_end_uf) THEN
      RAISE EXCEPTION 'FISCAL_MANIFEST_UNLOADING_UF' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_MANIFEST_UNLOADING_UF',
        DETAIL = 'O município de descarregamento tem de ser da UF de fim do manifesto (MOC MDF-e 3.00b Anexo I, F11).';
    END IF;
  END IF;
  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$child$;
ALTER FUNCTION dz23_private.f4_fiscal_manifest_child_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_manifest_child_guard() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_manifest_unloadings_version BEFORE INSERT ON public.fiscal_manifest_unloadings FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_manifest_child_guard();
CREATE TRIGGER trg_fiscal_manifest_unloadings_append_only BEFORE UPDATE OR DELETE ON public.fiscal_manifest_unloadings FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_manifest_unloadings_no_truncate BEFORE TRUNCATE ON public.fiscal_manifest_unloadings FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_manifest_trailers_version BEFORE INSERT ON public.fiscal_manifest_trailers FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_manifest_child_guard();
CREATE TRIGGER trg_fiscal_manifest_trailers_append_only BEFORE UPDATE OR DELETE ON public.fiscal_manifest_trailers FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_manifest_trailers_no_truncate BEFORE TRUNCATE ON public.fiscal_manifest_trailers FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_manifest_drivers_version BEFORE INSERT ON public.fiscal_manifest_drivers FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_manifest_child_guard();
CREATE TRIGGER trg_fiscal_manifest_drivers_append_only BEFORE UPDATE OR DELETE ON public.fiscal_manifest_drivers FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_manifest_drivers_no_truncate BEFORE TRUNCATE ON public.fiscal_manifest_drivers FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_manifest_contractors_version BEFORE INSERT ON public.fiscal_manifest_contractors FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_manifest_child_guard();
CREATE TRIGGER trg_fiscal_manifest_contractors_append_only BEFORE UPDATE OR DELETE ON public.fiscal_manifest_contractors FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_manifest_contractors_no_truncate BEFORE TRUNCATE ON public.fiscal_manifest_contractors FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 5. Alertas de manifesto aberto (fonte do sino) ---------------------------------------------------------------------
CREATE TABLE public.fiscal_manifest_open_alerts (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    manifest_id uuid NOT NULL,
    fiscal_document_id uuid NOT NULL,
    alert_date date NOT NULL,
    open_days integer NOT NULL,
    authorized_at timestamp with time zone NOT NULL,
    access_key text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_manifest_open_alerts_pkey PRIMARY KEY (id),
    -- UM alerta por MDF-e por dia.
    CONSTRAINT fiscal_manifest_open_alerts_day_key UNIQUE (tenant_id, company_id, fiscal_document_id, alert_date),
    CONSTRAINT fiscal_manifest_open_alerts_manifest_fkey FOREIGN KEY (tenant_id, company_id, manifest_id) REFERENCES public.fiscal_manifests (tenant_id, company_id, id),
    CONSTRAINT fiscal_manifest_open_alerts_days_check CHECK (open_days BETWEEN 1 AND 100000),
    CONSTRAINT fiscal_manifest_open_alerts_key_check CHECK ((access_key IS NULL) OR dz23_private.f4_access_key_is_valid(access_key, '58'::text))
);

COMMENT ON TABLE public.fiscal_manifest_open_alerts IS
  'F4-M3: alerta "manifesto aberto há N dias" (rotina manifestos-abertos), um por MDF-e por dia; fonte do sino (I7). Só-inserção.';

CREATE TRIGGER trg_fiscal_manifest_open_alerts_append_only BEFORE UPDATE OR DELETE ON public.fiscal_manifest_open_alerts FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_manifest_open_alerts_no_truncate BEFORE TRUNCATE ON public.fiscal_manifest_open_alerts FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 6. RLS e privilégios ----------------------------------------------------------------------------------------------
DO $f4m3_rls$
DECLARE
  v_table text;
  v_using constant text := '(tenant_id = pg_catalog.current_setting(''dz23.tenant_id''::text, true)) AND (company_id = pg_catalog.current_setting(''dz23.company_id''::text, true))';
BEGIN
  FOREACH v_table IN ARRAY ARRAY['transport_vehicles', 'transport_drivers', 'fiscal_manifests', 'fiscal_manifest_unloadings', 'fiscal_manifest_trailers',
                                 'fiscal_manifest_drivers', 'fiscal_manifest_contractors', 'fiscal_manifest_open_alerts'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR SELECT TO dz23_app USING (%s)', v_table || '_app_select', v_table, v_using);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR INSERT TO dz23_app WITH CHECK (%s)', v_table || '_app_insert', v_table, v_using);
    IF v_table IN ('transport_vehicles', 'transport_drivers', 'fiscal_manifests') THEN
      EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR UPDATE TO dz23_app USING (%s) WITH CHECK (%s)', v_table || '_app_update', v_table, v_using, v_using);
    END IF;
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I TO dz23_migrator USING (true) WITH CHECK (true)', v_table || '_migrator', v_table);
    -- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT.
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', v_table);
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker', v_table);
    EXECUTE pg_catalog.format('GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app', v_table);
  END LOOP;
END
$f4m3_rls$;

GRANT UPDATE (plate, renavam, tare_kg, capacity_kg, capacity_m3, body_type, wheel_type, ownership, owner_party_id, owner_rntrc, owner_type, uf, active,
  row_version, last_update_key_hash, last_update_request_hash, updated_by) ON TABLE public.transport_vehicles TO dz23_app;
GRANT UPDATE (name, active, row_version, last_update_key_hash, last_update_request_hash, updated_by) ON TABLE public.transport_drivers TO dz23_app;
GRANT UPDATE (emitter_type, carrier_type, start_uf, end_uf, route_ufs, loading_cities, vehicle_id, cargo_value_cents, cargo_quantity, cargo_unit, cargo_product,
  cargo_type, cargo_ncm, insurance, fact_date, status, row_version, last_update_key_hash, last_update_request_hash, updated_by)
  ON TABLE public.fiscal_manifests TO dz23_app;

-- 7. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. --------------------------------------------
DO $f4m3_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_tables constant text[] := ARRAY['transport_vehicles', 'transport_drivers', 'fiscal_manifests', 'fiscal_manifest_unloadings', 'fiscal_manifest_trailers',
                                    'fiscal_manifest_drivers', 'fiscal_manifest_contractors', 'fiscal_manifest_open_alerts'];
  v_children constant text[] := ARRAY['fiscal_manifest_unloadings', 'fiscal_manifest_trailers', 'fiscal_manifest_drivers', 'fiscal_manifest_contractors'];
  v_table text;
  v_role text;
  v_expected integer;
  v_column text;
  v_function pg_catalog.regprocedure;
  v_name text;
BEGIN
  FOREACH v_table IN ARRAY v_tables LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = pg_catalog.to_regclass('public.' || v_table) AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_RLS_MISSING:%', v_table;
    END IF;
    v_expected := CASE WHEN v_table IN ('transport_vehicles', 'transport_drivers', 'fiscal_manifests') THEN 4 ELSE 3 END;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = pg_catalog.to_regclass('public.' || v_table)) <> v_expected THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
        RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT,INSERT') THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_PRIVILEGE:dz23_app:select-insert:%', v_table;
    END IF;
  END LOOP;
  FOREACH v_table IN ARRAY v_children || ARRAY['fiscal_manifest_open_alerts'] LOOP
    IF pg_catalog.has_any_column_privilege('dz23_app', 'public.' || v_table, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_PRIVILEGE:dz23_app:update:%', v_table;
    END IF;
  END LOOP;
  FOREACH v_table IN ARRAY v_children LOOP
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
         WHERE t.tgrelid = pg_catalog.to_regclass('public.' || v_table) AND NOT t.tgisinternal AND t.tgenabled <> 'D'
           AND t.tgname = ANY (ARRAY['trg_' || v_table || '_version', 'trg_' || v_table || '_append_only', 'trg_' || v_table || '_no_truncate'])) <> 3 THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_TRIGGER_MISSING:%', v_table;
    END IF;
  END LOOP;
  FOREACH v_table IN ARRAY ARRAY['transport_vehicles', 'transport_drivers', 'fiscal_manifests'] LOOP
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
         WHERE t.tgrelid = pg_catalog.to_regclass('public.' || v_table) AND NOT t.tgisinternal AND t.tgenabled <> 'D'
           AND t.tgname = ANY (ARRAY['trg_' || v_table || '_guard', 'trg_' || v_table || '_no_delete', 'trg_' || v_table || '_no_truncate'])) <> 3 THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_TRIGGER_MISSING:%', v_table;
    END IF;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE t.tgrelid = 'public.fiscal_manifest_open_alerts'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND t.tgname = ANY (ARRAY['trg_fiscal_manifest_open_alerts_append_only', 'trg_fiscal_manifest_open_alerts_no_truncate'])) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_TRIGGER_MISSING:fiscal_manifest_open_alerts';
  END IF;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'establishment_id', 'owner_id', 'create_idempotency_key_hash', 'create_request_hash',
                                  'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_manifests', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_PRIVILEGE:dz23_app:fiscal_manifests:%', v_column;
    END IF;
  END LOOP;
  IF pg_catalog.has_column_privilege('dz23_app', 'public.transport_drivers', 'cpf', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.transport_vehicles', 'kind', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.transport_vehicles', 'establishment_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_PRIVILEGE:dz23_app:frota-imutavel';
  END IF;

  -- Gatilhos: dono dz23_migrator, search_path fixo, nenhuma SECURITY DEFINER, nenhum EXECUTE além do dono.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f4_transport_vehicle_guard()',
    'dz23_private.f4_transport_driver_guard()',
    'dz23_private.f4_fiscal_manifest_guard()',
    'dz23_private.f4_fiscal_manifest_child_guard()'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;
  -- Conferências dos CHECK: dono dz23_migrator, search_path fixo, sem SECURITY DEFINER, EXECUTE só do dono e de dz23_app.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f4_uf_ibge(text)',
    'dz23_private.f4_cpf_is_valid(text)',
    'dz23_private.f4_access_keys_are_valid(text[], text)',
    'dz23_private.f4_cities_of_uf(text[], text, integer, integer)'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef AND p.provolatile = 'i'
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee NOT IN (p.proowner, v_app)))) THEN
      RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4m3_check$;

SET LOCAL search_path TO DEFAULT;
