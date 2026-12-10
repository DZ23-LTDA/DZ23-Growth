-- F4-A3: estabelecimentos (matriz e filiais) com CNPJ alfanumérico, IE, IM, município, UF, endereço e fuso
-- (ADR-0005). Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 1 tabela e 3 funções e
-- faz o backfill da matriz de cada empresa; não altera tabela existente nem apaga dado.
--
-- 1. dz23_private.f4_cnpj_normalized(texto): CNPJ sem máscara e em maiúsculas, ou NULL se inválido. Mesma regra de
--    backend/shared/src/cnpj.ts (NTC 2025.001 do Portal NF-e e IN RFB 2.229/2024): 12 posições [0-9A-Z] + 2 dígitos
--    verificadores; cada caractere vale ASCII − 48; pesos 2..9 da direita, reiniciando; DV = 0 se o resto < 2,
--    senão 11 − resto; 14 caracteres iguais são recusados. IMMUTABLE, search_path fixo; EXECUTE para dz23_app
--    porque o CHECK da tabela roda com o papel de quem grava.
-- 2. public.company_establishments (padrão F4): colunas padrão, UNIQUE (tenant_id, company_id, id) para as FKs das
--    tarefas seguintes, UNIQUE (tenant_id, company_id, cnpj), uma só matriz por empresa (índice parcial), matriz
--    sempre ativa, fuso IANA (dz23_private.is_business_time_zone), IE "ISENTO" ou dígitos (SP rural com P), UF da
--    lista oficial, município IBGE de 7 dígitos, CEP de 8 dígitos. Cidade, UF e endereço podem ficar em branco SÓ
--    para a matriz criada por esta migração a partir de cadastro incompleto (a API exige tudo; o serviço aponta o
--    que falta em `missingFiscalData`).
--    RLS ENABLE + FORCE com políticas por dz23.tenant_id/dz23.company_id; sem DELETE (desativa-se); UPDATE do app só
--    nas colunas editáveis; gatilho company_establishments_guard: id, empresa, matriz, origem e criação não mudam
--    (vale até para o dono da tabela) e updated_at vem do banco.
-- 3. dz23_private.f4_a3_backfill_establishments(p_tenant_id): uma "Matriz" por empresa sem matriz, com CNPJ, IE, IM,
--    município (municipality_code), UF (state), endereço de company_settings (linha ativa) e o fuso de
--    companies.timezone. Id determinístico (HKDF, dz23_private.deterministic_uuid) + ON CONFLICT DO NOTHING:
--    repetir não duplica. Empresa sem CNPJ válido NÃO ganha estabelecimento e entra em
--    public.legacy_migration_reports (migration '20261210000200', padrão FIX16) com o motivo, sem dado pessoal;
--    dado incompleto ou fora do formato (UF por extenso, município de outra UF, IE sem UF) fica em branco e vira
--    aviso no mesmo relatório. Cada matriz criada grava 'fiscal_setup.establishment.backfill' na audit_trail.
--    SECURITY INVOKER (roda como o migrador); ninguém além do dono executa. p_tenant_id NULL = todas as empresas.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilho, funções (dono, search_path, ACL), toda empresa
-- com CNPJ válido com matriz, e dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida; com fila de bloqueio, falha rápido em vez de
-- parar a API. Reversão manual: scripts/down/20261210000200_f4_estabelecimentos.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4a3_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.companies', 'public.company_settings', 'public.audit_trail'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_DEPENDENCY_MISSING:%', dependency;
    END IF;
  END LOOP;
  IF pg_catalog.to_regclass('public.legacy_migration_reports') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.is_business_time_zone(text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.deterministic_uuid(text, text[])') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                     WHERE a.attrelid = 'public.companies'::pg_catalog.regclass AND a.attname = 'timezone' AND NOT a.attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_DEPENDENCY_MISSING:%', 'relatório do legado, fuso da empresa e id determinístico'
      USING HINT = 'As migrações até a 20261210000100 precisam estar aplicadas.';
  END IF;
END
$f4a3_role$;

-- 1. CNPJ (numérico e alfanumérico) -----------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f4_cnpj_normalized(p_raw text) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $cnpj$
DECLARE
  candidate text := pg_catalog.upper(pg_catalog.regexp_replace(COALESCE(p_raw, ''), '[-./[:space:]]', '', 'g'));
  total integer;
  weight integer;
  first_digit integer;
  second_digit integer;
  position_index integer;
BEGIN
  IF candidate !~ '^[0-9A-Z]{12}[0-9]{2}$' OR candidate ~ '^(.)\1{13}$' THEN
    RETURN NULL;
  END IF;
  total := 0;
  weight := 2;
  FOR position_index IN REVERSE 12..1 LOOP
    total := total + (pg_catalog.ascii(pg_catalog.substr(candidate, position_index, 1)) - 48) * weight;
    weight := CASE WHEN weight = 9 THEN 2 ELSE weight + 1 END;
  END LOOP;
  first_digit := CASE WHEN total % 11 < 2 THEN 0 ELSE 11 - total % 11 END;
  total := first_digit * 2;
  weight := 3;
  FOR position_index IN REVERSE 12..1 LOOP
    total := total + (pg_catalog.ascii(pg_catalog.substr(candidate, position_index, 1)) - 48) * weight;
    weight := CASE WHEN weight = 9 THEN 2 ELSE weight + 1 END;
  END LOOP;
  second_digit := CASE WHEN total % 11 < 2 THEN 0 ELSE 11 - total % 11 END;
  RETURN CASE WHEN pg_catalog.substr(candidate, 13, 2) = first_digit::text || second_digit::text THEN candidate END;
END;
$cnpj$;
ALTER FUNCTION dz23_private.f4_cnpj_normalized(text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_cnpj_normalized(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_cnpj_normalized(text) TO dz23_app;

-- 2. Tabela ------------------------------------------------------------------------------------------------------
CREATE TABLE public.company_establishments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    is_head_office boolean DEFAULT false NOT NULL,
    name text NOT NULL,
    cnpj text NOT NULL,
    state_registration text,
    state_registration_uf text,
    municipal_registration text,
    city_ibge text,
    uf text,
    street text,
    address_number text,
    district text,
    postal_code text,
    complement text,
    time_zone text NOT NULL,
    active boolean DEFAULT true NOT NULL,
    create_request_sha256 text,
    legacy_source text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT company_establishments_pkey PRIMARY KEY (id),
    CONSTRAINT company_establishments_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT company_establishments_cnpj_key UNIQUE (tenant_id, company_id, cnpj),
    CONSTRAINT company_establishments_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT company_establishments_name_check CHECK (pg_catalog.btrim(name) <> '' AND pg_catalog.char_length(name) <= 120),
    CONSTRAINT company_establishments_cnpj_check CHECK (dz23_private.f4_cnpj_normalized(cnpj) IS NOT DISTINCT FROM cnpj),
    CONSTRAINT company_establishments_state_registration_check CHECK ((state_registration IS NULL) OR (state_registration ~ '^(ISENTO|P?[0-9]{2,14})$'::text)),
    CONSTRAINT company_establishments_state_registration_uf_check CHECK ((state_registration IS NULL) = (state_registration_uf IS NULL)),
    CONSTRAINT company_establishments_state_registration_uf_value_check CHECK ((state_registration_uf IS NULL) OR (state_registration_uf = ANY (ARRAY['AC'::text, 'AL'::text, 'AP'::text, 'AM'::text, 'BA'::text, 'CE'::text, 'DF'::text, 'ES'::text, 'GO'::text, 'MA'::text, 'MT'::text, 'MS'::text, 'MG'::text, 'PA'::text, 'PB'::text, 'PR'::text, 'PE'::text, 'PI'::text, 'RJ'::text, 'RN'::text, 'RS'::text, 'RO'::text, 'RR'::text, 'SC'::text, 'SP'::text, 'SE'::text, 'TO'::text]))),
    CONSTRAINT company_establishments_municipal_registration_check CHECK ((municipal_registration IS NULL) OR (pg_catalog.btrim(municipal_registration) <> '' AND pg_catalog.char_length(municipal_registration) <= 30)),
    CONSTRAINT company_establishments_city_ibge_check CHECK ((city_ibge IS NULL) OR (city_ibge ~ '^[0-9]{7}$'::text)),
    CONSTRAINT company_establishments_uf_check CHECK ((uf IS NULL) OR (uf = ANY (ARRAY['AC'::text, 'AL'::text, 'AP'::text, 'AM'::text, 'BA'::text, 'CE'::text, 'DF'::text, 'ES'::text, 'GO'::text, 'MA'::text, 'MT'::text, 'MS'::text, 'MG'::text, 'PA'::text, 'PB'::text, 'PR'::text, 'PE'::text, 'PI'::text, 'RJ'::text, 'RN'::text, 'RS'::text, 'RO'::text, 'RR'::text, 'SC'::text, 'SP'::text, 'SE'::text, 'TO'::text]))),
    CONSTRAINT company_establishments_address_check CHECK (
      ((street IS NULL) OR (pg_catalog.btrim(street) <> '' AND pg_catalog.char_length(street) <= 200))
      AND ((address_number IS NULL) OR (pg_catalog.btrim(address_number) <> '' AND pg_catalog.char_length(address_number) <= 20))
      AND ((district IS NULL) OR (pg_catalog.btrim(district) <> '' AND pg_catalog.char_length(district) <= 120))
      AND ((complement IS NULL) OR (pg_catalog.btrim(complement) <> '' AND pg_catalog.char_length(complement) <= 120))),
    CONSTRAINT company_establishments_postal_code_check CHECK ((postal_code IS NULL) OR (postal_code ~ '^[0-9]{8}$'::text)),
    CONSTRAINT company_establishments_time_zone_check CHECK (dz23_private.is_business_time_zone(time_zone)),
    CONSTRAINT company_establishments_head_office_active_check CHECK ((NOT is_head_office) OR active),
    CONSTRAINT company_establishments_request_hash_check CHECK ((create_request_sha256 IS NULL) OR (create_request_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT company_establishments_legacy_source_check CHECK ((legacy_source IS NULL) OR (legacy_source = 'company_settings'::text)),
    CONSTRAINT company_establishments_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200))
);

COMMENT ON TABLE public.company_establishments IS
  'F4-A3 (ADR-0005): estabelecimentos da empresa (matriz e filiais) com CNPJ (alfanumérico aceito), IE, IM, município IBGE, UF, endereço e fuso de negócio. Nunca apagado: desativado.';

CREATE UNIQUE INDEX company_establishments_head_office_key ON public.company_establishments USING btree (tenant_id, company_id) WHERE is_head_office;
CREATE INDEX company_establishments_scope_name_idx ON public.company_establishments USING btree (tenant_id, company_id, name);

-- Id, empresa, matriz, origem e criação não mudam (nem pelo dono da tabela); updated_at pelo banco.
-- SECURITY INVOKER: só compara a linha velha com a nova.
CREATE FUNCTION dz23_private.company_establishments_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.is_head_office IS DISTINCT FROM OLD.is_head_office
     OR NEW.create_request_sha256 IS DISTINCT FROM OLD.create_request_sha256
     OR NEW.legacy_source IS DISTINCT FROM OLD.legacy_source
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'ESTABLISHMENT_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_ESTABLISHMENT_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa, indicação de matriz e dados de criação de um estabelecimento não mudam.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.company_establishments_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.company_establishments_guard() FROM PUBLIC;

CREATE TRIGGER trg_company_establishments_guard BEFORE UPDATE ON public.company_establishments FOR EACH ROW EXECUTE FUNCTION dz23_private.company_establishments_guard();

-- 3. RLS e privilégios ----------------------------------------------------------------------------------------------
ALTER TABLE public.company_establishments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_establishments FORCE ROW LEVEL SECURITY;
CREATE POLICY company_establishments_app_select ON public.company_establishments FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY company_establishments_app_insert ON public.company_establishments FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY company_establishments_app_update ON public.company_establishments FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY company_establishments_migrator ON public.company_establishments TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do
-- GRANT mínimo. UPDATE só nas colunas editáveis.
REVOKE ALL ON TABLE public.company_establishments FROM PUBLIC;
REVOKE ALL ON TABLE public.company_establishments FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.company_establishments TO dz23_app;
GRANT UPDATE (name, cnpj, state_registration, state_registration_uf, municipal_registration, city_ibge, uf, street, address_number, district, postal_code, complement, time_zone, active, updated_by) ON TABLE public.company_establishments TO dz23_app;

-- 4. Backfill da matriz -------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f4_a3_backfill_establishments(p_tenant_id text DEFAULT NULL) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $backfill$
DECLARE
  c_actor constant text := 'system:migracao-f4-a3';
  c_migration constant text := '20261210000200';
  -- Siglas e códigos IBGE de UF na mesma ordem (backend/shared/src/state-registration.ts e IBGE).
  c_ufs constant text[] := ARRAY['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'];
  c_uf_codes constant text[] := ARRAY['12', '27', '16', '13', '29', '23', '53', '32', '52', '21', '51', '50', '31', '15', '25', '41', '26', '22', '33', '24', '43', '11', '14', '42', '35', '28', '17'];
  v_created integer := 0;
  v_count integer;
  r record;
  v_id uuid;
  v_cnpj text;
  v_uf text;
  v_city text;
  v_ie text;
  v_im text;
  v_street text;
  v_number text;
  v_district text;
  v_postal text;
  v_complement text;
  v_items jsonb;
  v_warnings jsonb;
  v_missing jsonb;
BEGIN
  FOR r IN
    SELECT company.tenant_id, company.id::text AS company_id, company.timezone,
           settings.cnpj, settings.state_registration, settings.municipal_registration, settings.municipality_code, settings.state,
           settings.address, settings.address_number, settings.neighborhood, settings.postal_code, settings.complement
      FROM public.companies AS company
      LEFT JOIN LATERAL (
        SELECT settings.cnpj, settings.state_registration, settings.municipal_registration, settings.municipality_code, settings.state,
               settings.address, settings.address_number, settings.neighborhood, settings.postal_code, settings.complement
          FROM public.company_settings AS settings
         WHERE settings.tenant_id = company.tenant_id AND settings.company_id = company.id::text AND settings.deleted_at IS NULL
         ORDER BY settings.updated_at DESC
         LIMIT 1
      ) AS settings ON true
     WHERE (p_tenant_id IS NULL OR company.tenant_id = p_tenant_id)
       AND NOT EXISTS (SELECT 1 FROM public.company_establishments AS establishment
                        WHERE establishment.tenant_id = company.tenant_id AND establishment.company_id = company.id::text AND establishment.is_head_office)
     ORDER BY company.tenant_id, company.id
  LOOP
    v_items := '[]'::jsonb;
    v_warnings := '[]'::jsonb;
    v_cnpj := dz23_private.f4_cnpj_normalized(r.cnpj);

    IF v_cnpj IS NULL THEN
      v_items := pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'company_establishments', 'id', r.company_id,
        'reason', CASE WHEN r.cnpj IS NULL OR pg_catalog.btrim(r.cnpj) = '' THEN 'CNPJ_AUSENTE' ELSE 'CNPJ_INVALIDO' END));
    ELSE
      -- UF: só a sigla; texto por extenso ou desconhecido fica em branco (aviso).
      v_uf := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(r.state, ''))), '');
      IF v_uf IS NOT NULL AND NOT (v_uf = ANY (c_ufs)) THEN
        v_warnings := v_warnings || pg_catalog.jsonb_build_object('resource', 'company_establishments', 'id', r.company_id, 'reason', 'UF_INVALIDA');
        v_uf := NULL;
      END IF;
      -- Município: 7 dígitos e da UF (2 primeiros dígitos = código IBGE da UF).
      v_city := NULLIF(pg_catalog.btrim(COALESCE(r.municipality_code, '')), '');
      IF v_city IS NOT NULL AND (v_city !~ '^[0-9]{7}$' OR v_uf IS NULL
                                 OR pg_catalog.left(v_city, 2) <> c_uf_codes[pg_catalog.array_position(c_ufs, v_uf)]) THEN
        v_warnings := v_warnings || pg_catalog.jsonb_build_object('resource', 'company_establishments', 'id', r.company_id, 'reason', 'MUNICIPIO_INVALIDO');
        v_city := NULL;
      END IF;
      -- IE: sem máscara; precisa da UF (a IE é da UF do estabelecimento).
      v_ie := NULLIF(pg_catalog.upper(pg_catalog.regexp_replace(COALESCE(r.state_registration, ''), '[-./[:space:]]', '', 'g')), '');
      IF v_ie IS NOT NULL AND (v_ie !~ '^(ISENTO|P?[0-9]{2,14})$' OR v_uf IS NULL) THEN
        v_warnings := v_warnings || pg_catalog.jsonb_build_object('resource', 'company_establishments', 'id', r.company_id, 'reason', 'IE_NAO_COPIADA');
        v_ie := NULL;
      END IF;
      v_im := NULLIF(pg_catalog.btrim(COALESCE(r.municipal_registration, '')), '');
      IF v_im IS NOT NULL AND pg_catalog.char_length(v_im) > 30 THEN
        v_warnings := v_warnings || pg_catalog.jsonb_build_object('resource', 'company_establishments', 'id', r.company_id, 'reason', 'IM_NAO_COPIADA');
        v_im := NULL;
      END IF;
      v_street := NULLIF(pg_catalog.btrim(COALESCE(r.address, '')), '');
      v_number := NULLIF(pg_catalog.btrim(COALESCE(r.address_number, '')), '');
      v_district := NULLIF(pg_catalog.btrim(COALESCE(r.neighborhood, '')), '');
      v_complement := NULLIF(pg_catalog.btrim(COALESCE(r.complement, '')), '');
      v_postal := NULLIF(pg_catalog.regexp_replace(COALESCE(r.postal_code, ''), '[^0-9]', '', 'g'), '');
      IF (v_street IS NOT NULL AND pg_catalog.char_length(v_street) > 200) OR (v_number IS NOT NULL AND pg_catalog.char_length(v_number) > 20)
         OR (v_district IS NOT NULL AND pg_catalog.char_length(v_district) > 120) OR (v_complement IS NOT NULL AND pg_catalog.char_length(v_complement) > 120)
         OR (v_postal IS NOT NULL AND v_postal !~ '^[0-9]{8}$') THEN
        v_warnings := v_warnings || pg_catalog.jsonb_build_object('resource', 'company_establishments', 'id', r.company_id, 'reason', 'ENDERECO_NAO_COPIADO');
        v_street := NULL; v_number := NULL; v_district := NULL; v_complement := NULL; v_postal := NULL;
      END IF;

      v_id := dz23_private.deterministic_uuid('dz23:f4:establishment-head-office:v1', ARRAY[r.tenant_id, r.company_id]);
      INSERT INTO public.company_establishments AS establishment (id, tenant_id, company_id, is_head_office, name, cnpj, state_registration,
          state_registration_uf, municipal_registration, city_ibge, uf, street, address_number, district, postal_code, complement, time_zone,
          active, legacy_source, created_by, updated_by)
      VALUES (v_id, r.tenant_id, r.company_id, true, 'Matriz', v_cnpj, v_ie, CASE WHEN v_ie IS NULL THEN NULL ELSE v_uf END, v_im, v_city, v_uf,
          v_street, v_number, v_district, v_postal, v_complement, r.timezone, true, 'company_settings', c_actor, c_actor)
      ON CONFLICT DO NOTHING;
      GET DIAGNOSTICS v_count = ROW_COUNT;
      IF v_count > 0 THEN
        v_created := v_created + 1;
        v_missing := pg_catalog.to_jsonb(pg_catalog.array_remove(ARRAY[
          CASE WHEN v_city IS NULL THEN 'cityIbge' END, CASE WHEN v_uf IS NULL THEN 'uf' END, CASE WHEN v_street IS NULL THEN 'street' END,
          CASE WHEN v_number IS NULL THEN 'number' END, CASE WHEN v_district IS NULL THEN 'district' END,
          CASE WHEN v_postal IS NULL THEN 'postalCode' END], NULL));
        INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary, changes)
        VALUES (r.tenant_id, r.company_id, c_actor, 'system', 'fiscal_setup.establishment.backfill', 'company_establishments', v_id::text,
                'Matriz criada a partir dos dados da empresa (F4: estabelecimentos).',
                pg_catalog.jsonb_build_object('after', pg_catalog.jsonb_build_object('isHeadOffice', true, 'cnpj', v_cnpj, 'uf', v_uf, 'cityIbge', v_city,
                  'timeZone', r.timezone, 'missingFiscalData', v_missing), 'migration', c_migration));
      END IF;
    END IF;

    IF pg_catalog.jsonb_array_length(v_items) > 0 OR pg_catalog.jsonb_array_length(v_warnings) > 0 THEN
      INSERT INTO public.legacy_migration_reports AS report (tenant_id, company_id, migration, counts, not_migrated, not_migrated_count, warnings,
                                                            created_by, updated_by)
      VALUES (r.tenant_id, r.company_id, c_migration,
              pg_catalog.jsonb_build_object('establishmentsCreated', CASE WHEN v_cnpj IS NULL THEN 0 ELSE 1 END),
              v_items, pg_catalog.jsonb_array_length(v_items), v_warnings, c_actor, c_actor)
      ON CONFLICT (tenant_id, company_id, migration) DO UPDATE
        SET counts = EXCLUDED.counts, not_migrated = EXCLUDED.not_migrated, not_migrated_count = EXCLUDED.not_migrated_count,
            warnings = EXCLUDED.warnings, updated_at = pg_catalog.now(), updated_by = EXCLUDED.updated_by;
    END IF;
  END LOOP;
  RETURN v_created;
END;
$backfill$;
ALTER FUNCTION dz23_private.f4_a3_backfill_establishments(text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_a3_backfill_establishments(text) FROM PUBLIC;

DO $f4a3_backfill$
BEGIN
  PERFORM dz23_private.f4_a3_backfill_establishments(NULL);
END
$f4a3_backfill$;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. --------------------------------------------
DO $f4a3_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_policies text[] := ARRAY['company_establishments_app_select', 'company_establishments_app_insert', 'company_establishments_app_update',
                             'company_establishments_migrator'];
  v_role text;
  v_column text;
  v_function pg_catalog.regprocedure;
  v_name text;
  v_bad bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.company_establishments'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
       WHERE p.polrelid = 'public.company_establishments'::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> 4
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                 WHERE p.polrelid = 'public.company_establishments'::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
    RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_POLICY_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.company_establishments', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.company_establishments', 'SELECT,INSERT,UPDATE')) THEN
      RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'is_head_office', 'create_request_sha256', 'legacy_source', 'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.company_establishments', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_PRIVILEGE:dz23_app:%', v_column;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.company_establishments', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.company_establishments', 'INSERT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.company_establishments', 'cnpj', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_PRIVILEGE:dz23_app:acesso-minimo';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.company_establishments'::pg_catalog.regclass AND t.tgname = 'trg_company_establishments_guard'
                    AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
    RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_TRIGGER_MISSING';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo, nada para PUBLIC, nenhuma SECURITY DEFINER.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f4_cnpj_normalized(text)',
    'dz23_private.company_establishments_guard()',
    'dz23_private.f4_a3_backfill_establishments(text)'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_FUNCTION_UNSAFE:public:%', v_function;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f4_cnpj_normalized(text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f4_a3_backfill_establishments(text)', 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl
                 WHERE p.oid = 'dz23_private.f4_cnpj_normalized(text)'::pg_catalog.regprocedure
                   AND acl.grantee <> v_app AND acl.grantee <> p.proowner)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl
                 WHERE p.oid = 'dz23_private.f4_a3_backfill_establishments(text)'::pg_catalog.regprocedure AND acl.grantee <> p.proowner) THEN
    RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_FUNCTION_UNSAFE:acl';
  END IF;

  -- Toda empresa com CNPJ válido no cadastro ativo tem matriz.
  SELECT pg_catalog.count(*) INTO v_bad
    FROM public.companies AS company
    JOIN public.company_settings AS settings
      ON settings.tenant_id = company.tenant_id AND settings.company_id = company.id::text AND settings.deleted_at IS NULL
   WHERE dz23_private.f4_cnpj_normalized(settings.cnpj) IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.company_establishments AS establishment
                      WHERE establishment.tenant_id = company.tenant_id AND establishment.company_id = company.id::text AND establishment.is_head_office);
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_BACKFILL_INCOMPLETE:%', v_bad;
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
    RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4a3_check$;

SET LOCAL search_path TO DEFAULT;
