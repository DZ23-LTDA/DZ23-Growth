-- F4-M1 (adendo DEC-69, REQ-F4-105/106/107): prestações de transporte — a operação de origem do CT-e (57), do CT-e OS
-- (67) e do CT-e Simplificado (57, tpCTe 5). Migração para a frente; roda na transação do motor, como dz23_migrator. Cria
-- 6 tabelas e 2 funções; não altera tabela existente nem apaga dado. Nenhuma função é SECURITY DEFINER.
--
-- 1. public.transport_services (padrão F4): a prestação na versão atual (`row_version`). CHECK com fonte:
--    - CFOP da relação de CFOP válidos para CT-e (MOC CT-e 4.00 Visão Geral, item 12) e a matriz início/fim (Anexo I
--      G049–G052; NT CT-e 2024.002 v1.05 G044–G046): mesma UF → 5xxx; UFs diferentes → 6xxx; fim no exterior (EX) → 7xxx;
--    - UF da lista oficial (EX só no fim); município IBGE de 7 dígitos da UF (exterior = 9999999, Anexo I cMunFim);
--    - valor a receber ≤ valor da prestação (Anexo I G047, rejeição 531); prestação ≤ 999999999 centavos (G046, 650);
--    - CT-e OS (pessoas_valores) sem carga e com tpServ 6/7/8 e descrição; carga e carga simplificada com carga.
--    Gatilho transport_services_guard: id, empresa, estabelecimento, tipo, dono e criação não mudam; a versão sobe de 1 em
--    1; e a prestação com nota viva em public.fiscal_documents (origem 'prestacao_transporte', estado vivo) NÃO muda
--    (HINT DZ23_FISCAL_ORIGIN_LOCKED) — a mesma regra do serviço, conferida no banco. SECURITY INVOKER: a leitura da nota
--    passa pela RLS de fiscal_documents (a mesma empresa).
-- 2. Listas por versão, SÓ-INSERÇÃO (dz23_private.f4_fiscal_reject_mutation da C1): transport_service_parties (pessoas e
--    papéis, FK composta para public.parties), transport_service_components (Comp: nome 1–15, centavos),
--    transport_service_documents (chave de NF-e de 44 posições conferida por dz23_private.f4_access_key_is_valid(chave,
--    '55') da D4 — DV módulo 11 e CNPJ alfanumérico; sem repetir na versão) e transport_service_deliveries (entregas do
--    simplificado: destinatário, centavos, município). Editar a prestação grava um conjunto novo com a versão nova; o
--    gatilho transport_service_child_guard só aceita filhos da versão ATUAL da prestação (histórico preservado).
-- 3. public.transport_carrier_settings: por estabelecimento, se o RNTRC (e o TAF/registro do CT-e OS de passageiros)
--    está cadastrado no cofre do emissor (ONB-073). Só "sim/não": o número nunca é gravado no DZ23.
-- RLS ENABLE + FORCE com políticas por dz23.tenant_id/dz23.company_id em todas; GRANT mínimo a dz23_app (sem DELETE).
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL) e dono de TODA
-- função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: só cria objetos novos. Reversão manual: scripts/down/20261210000620_f4_prestacoes_transporte.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m1_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.company_establishments', 'public.parties', 'public.fiscal_documents'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_DEPENDENCY_MISSING:%', dependency;
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f4_access_key_is_valid(text, text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                     WHERE a.attrelid = 'public.fiscal_documents'::pg_catalog.regclass AND a.attname = 'origin_kind' AND NOT a.attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_DEPENDENCY_MISSING:%', 'documentos fiscais v2 (20261210000550) e regras (20261210000400)';
  END IF;
END
$f4m1_role$;

-- 1. Prestação ---------------------------------------------------------------------------------------------------
CREATE TABLE public.transport_services (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    establishment_id uuid NOT NULL,
    kind text NOT NULL,
    cfop text NOT NULL,
    operation_nature text NOT NULL,
    modal text NOT NULL,
    service_type text NOT NULL,
    os_service text,
    service_description text,
    start_uf text NOT NULL,
    start_city_ibge text NOT NULL,
    end_uf text NOT NULL,
    end_city_ibge text NOT NULL,
    taker text NOT NULL,
    service_value_cents bigint NOT NULL,
    receivable_cents bigint NOT NULL,
    cargo_value_cents bigint,
    cargo_product text,
    cargo_quantities jsonb,
    fact_date date NOT NULL,
    status text DEFAULT 'pronta'::text NOT NULL,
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
    CONSTRAINT transport_services_pkey PRIMARY KEY (id),
    CONSTRAINT transport_services_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT transport_services_idempotency_key UNIQUE (tenant_id, company_id, create_idempotency_key_hash),
    CONSTRAINT transport_services_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id)
      REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT transport_services_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT transport_services_kind_check CHECK (kind = ANY (ARRAY['carga'::text, 'carga_simplificado'::text, 'pessoas_valores'::text])),
    CONSTRAINT transport_services_modal_check CHECK (modal = 'rodoviario'::text),
    CONSTRAINT transport_services_service_type_check CHECK (service_type = ANY (ARRAY['normal'::text, 'subcontratacao'::text, 'redespacho'::text, 'redespacho_intermediario'::text, 'vinculado_multimodal'::text])),
    CONSTRAINT transport_services_taker_check CHECK (taker = ANY (ARRAY['remetente'::text, 'expedidor'::text, 'recebedor'::text, 'destinatario'::text, 'outro'::text])),
    CONSTRAINT transport_services_status_check CHECK (status = ANY (ARRAY['rascunho'::text, 'pronta'::text, 'faturada'::text])),
    -- Relação de CFOP válidos para CT-e (MOC CT-e 4.00 Visão Geral, item 12).
    CONSTRAINT transport_services_cfop_check CHECK (cfop = ANY (ARRAY['5351'::text, '5352'::text, '5353'::text, '5354'::text, '5355'::text, '5356'::text, '5357'::text, '5359'::text, '5360'::text, '5601'::text, '5602'::text, '5603'::text, '5605'::text, '5606'::text, '5932'::text, '5949'::text, '6351'::text, '6352'::text, '6353'::text, '6354'::text, '6355'::text, '6356'::text, '6357'::text, '6359'::text, '6360'::text, '6603'::text, '6932'::text, '6949'::text, '7358'::text, '7949'::text])),
    -- Matriz início/fim (Anexo I G049–G052; NT CT-e 2024.002 G044–G046).
    CONSTRAINT transport_services_cfop_matrix_check CHECK (
      (end_uf = 'EX'::text AND pg_catalog.left(cfop, 1) = '7'::text)
      OR (end_uf <> 'EX'::text AND start_uf = end_uf AND pg_catalog.left(cfop, 1) = '5'::text)
      OR (end_uf <> 'EX'::text AND start_uf <> end_uf AND pg_catalog.left(cfop, 1) = '6'::text)),
    CONSTRAINT transport_services_uf_check CHECK (start_uf = ANY (ARRAY['AC'::text, 'AL'::text, 'AP'::text, 'AM'::text, 'BA'::text, 'CE'::text, 'DF'::text, 'ES'::text, 'GO'::text, 'MA'::text, 'MT'::text, 'MS'::text, 'MG'::text, 'PA'::text, 'PB'::text, 'PR'::text, 'PE'::text, 'PI'::text, 'RJ'::text, 'RN'::text, 'RS'::text, 'RO'::text, 'RR'::text, 'SC'::text, 'SP'::text, 'SE'::text, 'TO'::text])
      AND end_uf = ANY (ARRAY['AC'::text, 'AL'::text, 'AP'::text, 'AM'::text, 'BA'::text, 'CE'::text, 'DF'::text, 'ES'::text, 'GO'::text, 'MA'::text, 'MT'::text, 'MS'::text, 'MG'::text, 'PA'::text, 'PB'::text, 'PR'::text, 'PE'::text, 'PI'::text, 'RJ'::text, 'RN'::text, 'RS'::text, 'RO'::text, 'RR'::text, 'SC'::text, 'SP'::text, 'SE'::text, 'TO'::text, 'EX'::text])),
    -- Município IBGE de 7 dígitos da UF (2 primeiros dígitos = código IBGE da UF); exterior = 9999999.
    CONSTRAINT transport_services_city_check CHECK (
      start_city_ibge ~ '^[0-9]{7}$'::text AND end_city_ibge ~ '^[0-9]{7}$'::text
      AND pg_catalog.left(start_city_ibge, 2) = (ARRAY['12'::text, '27'::text, '16'::text, '13'::text, '29'::text, '23'::text, '53'::text, '32'::text, '52'::text, '21'::text, '51'::text, '50'::text, '31'::text, '15'::text, '25'::text, '41'::text, '26'::text, '22'::text, '33'::text, '24'::text, '43'::text, '11'::text, '14'::text, '42'::text, '35'::text, '28'::text, '17'::text])[pg_catalog.array_position(ARRAY['AC'::text, 'AL'::text, 'AP'::text, 'AM'::text, 'BA'::text, 'CE'::text, 'DF'::text, 'ES'::text, 'GO'::text, 'MA'::text, 'MT'::text, 'MS'::text, 'MG'::text, 'PA'::text, 'PB'::text, 'PR'::text, 'PE'::text, 'PI'::text, 'RJ'::text, 'RN'::text, 'RS'::text, 'RO'::text, 'RR'::text, 'SC'::text, 'SP'::text, 'SE'::text, 'TO'::text], start_uf)]
      AND ((end_uf = 'EX'::text AND end_city_ibge = '9999999'::text)
        OR (end_uf <> 'EX'::text AND pg_catalog.left(end_city_ibge, 2) = (ARRAY['12'::text, '27'::text, '16'::text, '13'::text, '29'::text, '23'::text, '53'::text, '32'::text, '52'::text, '21'::text, '51'::text, '50'::text, '31'::text, '15'::text, '25'::text, '41'::text, '26'::text, '22'::text, '33'::text, '24'::text, '43'::text, '11'::text, '14'::text, '42'::text, '35'::text, '28'::text, '17'::text])[pg_catalog.array_position(ARRAY['AC'::text, 'AL'::text, 'AP'::text, 'AM'::text, 'BA'::text, 'CE'::text, 'DF'::text, 'ES'::text, 'GO'::text, 'MA'::text, 'MT'::text, 'MS'::text, 'MG'::text, 'PA'::text, 'PB'::text, 'PR'::text, 'PE'::text, 'PI'::text, 'RJ'::text, 'RN'::text, 'RS'::text, 'RO'::text, 'RR'::text, 'SC'::text, 'SP'::text, 'SE'::text, 'TO'::text], end_uf)]))),
    CONSTRAINT transport_services_values_check CHECK (service_value_cents BETWEEN 0 AND 999999999 AND receivable_cents >= 0 AND receivable_cents <= service_value_cents
      AND ((cargo_value_cents IS NULL) OR (cargo_value_cents >= 0))),
    CONSTRAINT transport_services_kind_shape_check CHECK (
      (kind = 'pessoas_valores'::text AND os_service = ANY (ARRAY['transporte_pessoas'::text, 'transporte_valores'::text, 'excesso_bagagem'::text])
        AND service_description IS NOT NULL AND pg_catalog.btrim(service_description) <> '' AND pg_catalog.char_length(service_description) <= 30
        AND cargo_product IS NULL AND cargo_quantities IS NULL AND cargo_value_cents IS NULL AND taker = 'outro'::text)
      OR (kind <> 'pessoas_valores'::text AND os_service IS NULL AND service_description IS NULL
        AND cargo_product IS NOT NULL AND pg_catalog.btrim(cargo_product) <> '' AND pg_catalog.char_length(cargo_product) <= 60
        AND cargo_quantities IS NOT NULL AND pg_catalog.jsonb_typeof(cargo_quantities) = 'array'::text
        AND pg_catalog.jsonb_array_length(cargo_quantities) BETWEEN 1 AND 50 AND cargo_value_cents IS NOT NULL)),
    CONSTRAINT transport_services_simplified_check CHECK ((kind <> 'carga_simplificado'::text)
      OR (service_type = ANY (ARRAY['normal'::text, 'subcontratacao'::text, 'redespacho'::text]) AND end_uf <> 'EX'::text)),
    CONSTRAINT transport_services_text_check CHECK (pg_catalog.btrim(operation_nature) <> '' AND pg_catalog.char_length(operation_nature) <= 60
      AND pg_catalog.char_length(owner_id) BETWEEN 1 AND 200 AND pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)),
    CONSTRAINT transport_services_hash_check CHECK (create_idempotency_key_hash ~ '^[0-9a-f]{64}$'::text AND create_request_hash ~ '^[0-9a-f]{64}$'::text
      AND ((last_update_key_hash IS NULL) = (last_update_request_hash IS NULL))
      AND ((last_update_key_hash IS NULL) OR (last_update_key_hash ~ '^[0-9a-f]{64}$'::text AND last_update_request_hash ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT transport_services_row_version_check CHECK (row_version BETWEEN 1 AND 1000000)
);

COMMENT ON TABLE public.transport_services IS
  'F4-M1 (DEC-69): prestação de transporte, origem do CT-e (57), CT-e OS (67) e CT-e Simplificado. Valores em centavos; regras do MOC CT-e 4.00 e da NT CT-e 2024.002 no CHECK. Com nota viva não muda.';

CREATE INDEX transport_services_scope_fact_idx ON public.transport_services USING btree (tenant_id, company_id, fact_date DESC, created_at DESC);
CREATE INDEX transport_services_owner_idx ON public.transport_services USING btree (tenant_id, company_id, owner_id);

-- Guarda: chaves imutáveis, versão sobe de 1 em 1, nota viva trava a prestação. SECURITY INVOKER.
CREATE FUNCTION dz23_private.f4_transport_service_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.establishment_id IS DISTINCT FROM OLD.establishment_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
     OR NEW.create_idempotency_key_hash IS DISTINCT FROM OLD.create_idempotency_key_hash
     OR NEW.create_request_hash IS DISTINCT FROM OLD.create_request_hash
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'TRANSPORT_SERVICE_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_TRANSPORT_SERVICE_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa, estabelecimento, tipo, dono e criação de uma prestação de transporte não mudam.';
  END IF;
  IF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
    RAISE EXCEPTION 'TRANSPORT_SERVICE_VERSION' USING ERRCODE = '40001', HINT = 'DZ23_TRANSPORT_SERVICE_VERSION',
      DETAIL = 'Toda alteração da prestação grava a versão seguinte.';
  END IF;
  -- Leitura da nota no gatilho (não é trava de migração): SECURITY INVOKER, pela RLS da empresa.
  IF EXISTS (
             SELECT 1 FROM public.fiscal_documents AS d
              WHERE d.tenant_id::text = OLD.tenant_id AND d.company_id::text = OLD.company_id AND d.model_version = 2
                AND d.origin_kind = 'prestacao_transporte' AND d.origin_id = OLD.id::text
                AND d.canonical_status = ANY (ARRAY['rascunho', 'enviando', 'processando', 'autorizada', 'cancelamento_pendente', 'situacao_incerta', 'em_contingencia'])) THEN
    RAISE EXCEPTION 'FISCAL_ORIGIN_LOCKED' USING ERRCODE = '55000', HINT = 'DZ23_FISCAL_ORIGIN_LOCKED',
      DETAIL = 'A prestação tem CT-e em andamento ou autorizado; cancele o CT-e antes de alterar.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_transport_service_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_transport_service_guard() FROM PUBLIC;

CREATE TRIGGER trg_transport_services_guard BEFORE UPDATE ON public.transport_services FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_transport_service_guard();
CREATE TRIGGER trg_transport_services_no_delete BEFORE DELETE ON public.transport_services FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_transport_services_no_truncate BEFORE TRUNCATE ON public.transport_services FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 2. Listas por versão (só-inserção) -----------------------------------------------------------------------------
CREATE TABLE public.transport_service_parties (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    transport_service_id uuid NOT NULL,
    service_version integer NOT NULL,
    position integer NOT NULL,
    party_id uuid NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT transport_service_parties_pkey PRIMARY KEY (id),
    CONSTRAINT transport_service_parties_position_key UNIQUE (tenant_id, company_id, transport_service_id, service_version, position),
    CONSTRAINT transport_service_parties_service_fkey FOREIGN KEY (tenant_id, company_id, transport_service_id) REFERENCES public.transport_services (tenant_id, company_id, id),
    CONSTRAINT transport_service_parties_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties (tenant_id, company_id, id),
    CONSTRAINT transport_service_parties_role_check CHECK (role = ANY (ARRAY['remetente'::text, 'expedidor'::text, 'recebedor'::text, 'destinatario'::text, 'tomador_outro'::text])),
    CONSTRAINT transport_service_parties_numbers_check CHECK (service_version BETWEEN 1 AND 1000000 AND position BETWEEN 1 AND 1000),
    CONSTRAINT transport_service_parties_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.transport_service_components (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    transport_service_id uuid NOT NULL,
    service_version integer NOT NULL,
    position integer NOT NULL,
    name text NOT NULL,
    value_cents bigint NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT transport_service_components_pkey PRIMARY KEY (id),
    CONSTRAINT transport_service_components_position_key UNIQUE (tenant_id, company_id, transport_service_id, service_version, position),
    CONSTRAINT transport_service_components_service_fkey FOREIGN KEY (tenant_id, company_id, transport_service_id) REFERENCES public.transport_services (tenant_id, company_id, id),
    -- Comp/xNome 1 a 15 caracteres (MOC CT-e 4.00 Anexo I); centavos ≥ 0.
    CONSTRAINT transport_service_components_name_check CHECK (pg_catalog.btrim(name) <> '' AND pg_catalog.char_length(name) <= 15),
    CONSTRAINT transport_service_components_value_check CHECK (value_cents BETWEEN 0 AND 999999999),
    CONSTRAINT transport_service_components_numbers_check CHECK (service_version BETWEEN 1 AND 1000000 AND position BETWEEN 1 AND 99),
    CONSTRAINT transport_service_components_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.transport_service_deliveries (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    transport_service_id uuid NOT NULL,
    service_version integer NOT NULL,
    position integer NOT NULL,
    recipient_party_id uuid NOT NULL,
    value_cents bigint NOT NULL,
    end_city_ibge text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT transport_service_deliveries_pkey PRIMARY KEY (id),
    CONSTRAINT transport_service_deliveries_position_key UNIQUE (tenant_id, company_id, transport_service_id, service_version, position),
    CONSTRAINT transport_service_deliveries_recipient_key UNIQUE (tenant_id, company_id, transport_service_id, service_version, recipient_party_id),
    CONSTRAINT transport_service_deliveries_service_fkey FOREIGN KEY (tenant_id, company_id, transport_service_id) REFERENCES public.transport_services (tenant_id, company_id, id),
    CONSTRAINT transport_service_deliveries_party_fkey FOREIGN KEY (tenant_id, company_id, recipient_party_id) REFERENCES public.parties (tenant_id, company_id, id),
    CONSTRAINT transport_service_deliveries_value_check CHECK (value_cents BETWEEN 0 AND 999999999),
    CONSTRAINT transport_service_deliveries_city_check CHECK (end_city_ibge ~ '^[0-9]{7}$'::text),
    -- det 1–999 (NT CT-e 2024.002 v1.05).
    CONSTRAINT transport_service_deliveries_numbers_check CHECK (service_version BETWEEN 1 AND 1000000 AND position BETWEEN 1 AND 999),
    CONSTRAINT transport_service_deliveries_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.transport_service_documents (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    transport_service_id uuid NOT NULL,
    service_version integer NOT NULL,
    position integer NOT NULL,
    delivery_position integer,
    access_key text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT transport_service_documents_pkey PRIMARY KEY (id),
    CONSTRAINT transport_service_documents_position_key UNIQUE (tenant_id, company_id, transport_service_id, service_version, position),
    -- NF-e repetida na prestação é recusada (NT CT-e 2024.002 G019, rejeição 527).
    CONSTRAINT transport_service_documents_key_key UNIQUE (tenant_id, company_id, transport_service_id, service_version, access_key),
    CONSTRAINT transport_service_documents_service_fkey FOREIGN KEY (tenant_id, company_id, transport_service_id) REFERENCES public.transport_services (tenant_id, company_id, id),
    -- Chave de NF-e (modelo 55): 44 posições, CNPJ alfanumérico (NT Conjunta 2025.001), DV módulo 11 (MOC 7.0 §2.2.6).
    CONSTRAINT transport_service_documents_access_key_check CHECK (dz23_private.f4_access_key_is_valid(access_key, '55'::text)),
    CONSTRAINT transport_service_documents_numbers_check CHECK (service_version BETWEEN 1 AND 1000000 AND position BETWEEN 1 AND 2000
      AND ((delivery_position IS NULL) OR (delivery_position BETWEEN 1 AND 999))),
    CONSTRAINT transport_service_documents_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

-- Filhos só da versão ATUAL da prestação (histórico preservado; nada é apagado). SECURITY INVOKER.
CREATE FUNCTION dz23_private.f4_transport_service_child_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $child$
BEGIN
  IF NOT EXISTS (
                 SELECT 1 FROM public.transport_services AS s
                  WHERE s.tenant_id = NEW.tenant_id AND s.company_id = NEW.company_id AND s.id = NEW.transport_service_id
                    AND s.row_version = NEW.service_version) THEN
    RAISE EXCEPTION 'TRANSPORT_SERVICE_CHILD_VERSION' USING ERRCODE = '23514', HINT = 'DZ23_TRANSPORT_SERVICE_CHILD_VERSION',
      DETAIL = 'As listas da prestação só são gravadas para a versão atual.';
  END IF;
  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$child$;
ALTER FUNCTION dz23_private.f4_transport_service_child_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_transport_service_child_guard() FROM PUBLIC;

CREATE TRIGGER trg_transport_service_parties_version BEFORE INSERT ON public.transport_service_parties FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_transport_service_child_guard();
CREATE TRIGGER trg_transport_service_parties_append_only BEFORE UPDATE OR DELETE ON public.transport_service_parties FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_transport_service_parties_no_truncate BEFORE TRUNCATE ON public.transport_service_parties FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_transport_service_components_version BEFORE INSERT ON public.transport_service_components FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_transport_service_child_guard();
CREATE TRIGGER trg_transport_service_components_append_only BEFORE UPDATE OR DELETE ON public.transport_service_components FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_transport_service_components_no_truncate BEFORE TRUNCATE ON public.transport_service_components FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_transport_service_deliveries_version BEFORE INSERT ON public.transport_service_deliveries FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_transport_service_child_guard();
CREATE TRIGGER trg_transport_service_deliveries_append_only BEFORE UPDATE OR DELETE ON public.transport_service_deliveries FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_transport_service_deliveries_no_truncate BEFORE TRUNCATE ON public.transport_service_deliveries FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_transport_service_documents_version BEFORE INSERT ON public.transport_service_documents FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_transport_service_child_guard();
CREATE TRIGGER trg_transport_service_documents_append_only BEFORE UPDATE OR DELETE ON public.transport_service_documents FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_transport_service_documents_no_truncate BEFORE TRUNCATE ON public.transport_service_documents FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 3. Credencial do modal no emissor (só sim/não) --------------------------------------------------------------------
CREATE TABLE public.transport_carrier_settings (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    establishment_id uuid NOT NULL,
    rntrc_configured boolean DEFAULT false NOT NULL,
    os_registration_configured boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT transport_carrier_settings_pkey PRIMARY KEY (id),
    CONSTRAINT transport_carrier_settings_establishment_key UNIQUE (tenant_id, company_id, establishment_id),
    CONSTRAINT transport_carrier_settings_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id)
      REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT transport_carrier_settings_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200))
);

COMMENT ON TABLE public.transport_carrier_settings IS
  'F4-M1 (ONB-073): se o RNTRC (e o TAF/registro do CT-e OS de passageiros) está cadastrado no cofre do emissor. Só sim/não; o número nunca fica no DZ23.';

-- 4. RLS e privilégios ----------------------------------------------------------------------------------------------
DO $f4m1_rls$
DECLARE
  v_table text;
  v_using constant text := '(tenant_id = pg_catalog.current_setting(''dz23.tenant_id''::text, true)) AND (company_id = pg_catalog.current_setting(''dz23.company_id''::text, true))';
BEGIN
  FOREACH v_table IN ARRAY ARRAY['transport_services', 'transport_service_parties', 'transport_service_components', 'transport_service_deliveries',
                                 'transport_service_documents', 'transport_carrier_settings'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR SELECT TO dz23_app USING (%s)', v_table || '_app_select', v_table, v_using);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR INSERT TO dz23_app WITH CHECK (%s)', v_table || '_app_insert', v_table, v_using);
    IF v_table IN ('transport_services', 'transport_carrier_settings') THEN
      EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR UPDATE TO dz23_app USING (%s) WITH CHECK (%s)', v_table || '_app_update', v_table, v_using, v_using);
    END IF;
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I TO dz23_migrator USING (true) WITH CHECK (true)', v_table || '_migrator', v_table);
    -- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT.
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', v_table);
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker', v_table);
    EXECUTE pg_catalog.format('GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app', v_table);
  END LOOP;
END
$f4m1_rls$;

GRANT UPDATE (cfop, operation_nature, service_type, os_service, service_description, start_uf, start_city_ibge, end_uf, end_city_ibge, taker,
  service_value_cents, receivable_cents, cargo_value_cents, cargo_product, cargo_quantities, fact_date, status, row_version, last_update_key_hash,
  last_update_request_hash, updated_by) ON TABLE public.transport_services TO dz23_app;
GRANT UPDATE (rntrc_configured, os_registration_configured, updated_at, updated_by) ON TABLE public.transport_carrier_settings TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. --------------------------------------------
DO $f4m1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_tables constant text[] := ARRAY['transport_services', 'transport_service_parties', 'transport_service_components', 'transport_service_deliveries',
                                    'transport_service_documents', 'transport_carrier_settings'];
  v_children constant text[] := ARRAY['transport_service_parties', 'transport_service_components', 'transport_service_deliveries', 'transport_service_documents'];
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
      RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_RLS_MISSING:%', v_table;
    END IF;
    v_expected := CASE WHEN v_table IN ('transport_services', 'transport_carrier_settings') THEN 4 ELSE 3 END;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = pg_catalog.to_regclass('public.' || v_table)) <> v_expected THEN
      RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
        RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT,INSERT') THEN
      RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_PRIVILEGE:dz23_app:select-insert:%', v_table;
    END IF;
  END LOOP;
  FOREACH v_table IN ARRAY v_children LOOP
    IF pg_catalog.has_any_column_privilege('dz23_app', 'public.' || v_table, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_PRIVILEGE:dz23_app:update:%', v_table;
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
         WHERE t.tgrelid = pg_catalog.to_regclass('public.' || v_table) AND NOT t.tgisinternal AND t.tgenabled <> 'D'
           AND t.tgname = ANY (ARRAY['trg_' || v_table || '_version', 'trg_' || v_table || '_append_only', 'trg_' || v_table || '_no_truncate'])) <> 3 THEN
      RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_TRIGGER_MISSING:%', v_table;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'establishment_id', 'kind', 'owner_id', 'create_idempotency_key_hash', 'create_request_hash',
                                  'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.transport_services', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_PRIVILEGE:dz23_app:transport_services:%', v_column;
    END IF;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE t.tgrelid = 'public.transport_services'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND t.tgname = ANY (ARRAY['trg_transport_services_guard', 'trg_transport_services_no_delete', 'trg_transport_services_no_truncate'])) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_TRIGGER_MISSING:transport_services';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo, nenhuma SECURITY DEFINER, nenhum EXECUTE além do dono.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f4_transport_service_guard()',
    'dz23_private.f4_transport_service_child_guard()'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_FUNCTION_UNSAFE:acl:%', v_function;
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
    RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4m1_check$;

SET LOCAL search_path TO DEFAULT;
