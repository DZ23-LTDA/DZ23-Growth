-- F2-B1: pessoas (clientes, fornecedores e transportadoras) num cadastro só, com papéis. Migração para
-- a frente; roda na transação do motor, como dz23_migrator. Só cria (3 tabelas, 3 funções, gatilhos e
-- índices); não altera tabela existente nem apaga dado.
--
--   - parties: a pessoa (PF, PJ ou estrangeira) com papéis em roles (customer/supplier/carrier, ao
--     menos um), documento normalizado (CPF 11 dígitos; CNPJ 12 letras/dígitos + 2 dígitos, já no
--     formato alfanumérico), dados fiscais (IE, indIEDest), limite de crédito em numeric(14,2),
--     dono, lote de importação, demonstração, anonimização (H3) e legacy_source (E3 copia os
--     registros antigos com o mesmo id).
--   - party_addresses e party_contacts: filhos com FK COMPOSTA (tenant_id, company_id, party_id) para
--     parties(tenant_id, company_id, id) ON DELETE CASCADE — um endereço da empresa B nunca aponta
--     para pessoa da A, mesmo que alguém acerte o id.
--
-- Proteções:
--   1. RLS ligado e forçado nas 3 tabelas; políticas <tabela>_app_* pela empresa da transação
--      (dz23.tenant_id/dz23.company_id; sem escopo, nada) e <tabela>_migrator.
--   2. Privilégio mínimo: dz23_app sem TRUNCATE; em parties também sem DELETE (e sem política
--      _app_delete): pessoa só sai por exclusão lógica (deleted_at) ou anonimização, para não sumir
--      referência de venda, auditoria e o mínimo que a lei manda guardar. Filhos com DELETE (a
--      alteração troca a lista inteira). Os demais papéis de execução não alcançam as tabelas.
--   3. Documento único por empresa entre os cadastros vivos (índice parcial: exclusão lógica e
--      anonimização liberam o documento). Validação de dígito verificador e de IE é da API (B3/A4).
--   4. search_text sempre calculado pelo banco (gatilho BEFORE INSERT OR UPDATE): nome, fantasia,
--      e-mail, telefones e documento com máscara, normalizados por dz23_private.search_normalize
--      (F1-G1), mais documento e telefones só com letras e dígitos; índice GIN trigram.
--   5. Gatilho de guarda BEFORE UPDATE nas 3 tabelas (vale até para o dono): id, empresa, criação
--      e a pessoa do filho não mudam (PARTY_ROW_KEY_IMMUTABLE); updated_at carimbado pelo banco.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida; com fila de bloqueio, falha
-- rápido em vez de parar a API. Reversão manual: scripts/down/20261202000400_f2_pessoas.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_pessoas_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_PESSOAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.search_normalize(text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.search_compact(text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_opclass o JOIN pg_catalog.pg_namespace n ON n.oid = o.opcnamespace
                     WHERE o.opcname = 'gin_trgm_ops' AND n.nspname = 'public') THEN
    RAISE EXCEPTION 'DZ23_F2_PESSOAS_SEARCH_MISSING'
      USING HINT = 'A migração 20261201140000_workspace_search (busca, pg_trgm) precisa estar aplicada.';
  END IF;
END
$f2_pessoas_role$;

CREATE TABLE public.parties (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    kind text NOT NULL,
    roles text[] NOT NULL,
    name text NOT NULL,
    trade_name text,
    document_kind text,
    document_value text,
    state_registration text,
    state_registration_uf text,
    municipal_registration text,
    taxpayer_indicator text DEFAULT 'nao_contribuinte'::text NOT NULL,
    email text,
    phone text,
    mobile text,
    birth_date date,
    notes text,
    tags text[] DEFAULT '{}'::text[] NOT NULL,
    credit_limit numeric(14,2),
    credit_status text DEFAULT 'sem_consulta'::text NOT NULL,
    default_price_list_id uuid,
    default_salesperson_id uuid,
    payment_terms_days integer,
    active boolean DEFAULT true NOT NULL,
    owner_id text NOT NULL,
    import_batch_id uuid,
    is_demo boolean DEFAULT false NOT NULL,
    anonymized_at timestamp with time zone,
    retention_until date,
    search_text text,
    legacy_source text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT parties_pkey PRIMARY KEY (id),
    CONSTRAINT parties_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT parties_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT parties_kind_check CHECK (kind = ANY (ARRAY['pf'::text, 'pj'::text, 'estrangeiro'::text])),
    CONSTRAINT parties_roles_check CHECK ((roles <@ ARRAY['customer'::text, 'supplier'::text, 'carrier'::text]) AND (pg_catalog.cardinality(roles) > 0)),
    CONSTRAINT parties_name_check CHECK (pg_catalog.btrim(name) <> '' AND pg_catalog.char_length(name) <= 300),
    CONSTRAINT parties_document_pair_check CHECK ((document_kind IS NULL) = (document_value IS NULL)),
    CONSTRAINT parties_document_format_check CHECK ((document_kind IS NULL) OR (document_kind = 'cpf'::text AND document_value ~ '^[0-9]{11}$'::text) OR (document_kind = 'cnpj'::text AND document_value ~ '^[0-9A-Z]{12}[0-9]{2}$'::text)),
    CONSTRAINT parties_document_kind_check CHECK ((document_kind IS NULL) OR (kind = 'pf'::text AND document_kind = 'cpf'::text) OR (kind = 'pj'::text AND document_kind = 'cnpj'::text)),
    CONSTRAINT parties_state_registration_uf_check CHECK ((state_registration_uf IS NULL) OR (state_registration_uf ~ '^[A-Z]{2}$'::text)),
    CONSTRAINT parties_taxpayer_indicator_check CHECK (taxpayer_indicator = ANY (ARRAY['contribuinte'::text, 'isento'::text, 'nao_contribuinte'::text])),
    CONSTRAINT parties_credit_status_check CHECK (credit_status = ANY (ARRAY['sem_consulta'::text, 'ok'::text, 'atencao'::text, 'bloqueado'::text])),
    CONSTRAINT parties_credit_limit_check CHECK ((credit_limit IS NULL) OR (credit_limit >= (0)::numeric)),
    CONSTRAINT parties_payment_terms_days_check CHECK ((payment_terms_days IS NULL) OR (payment_terms_days BETWEEN 0 AND 3650)),
    CONSTRAINT parties_tags_check CHECK (pg_catalog.cardinality(tags) <= 50),
    CONSTRAINT parties_text_length_check CHECK (pg_catalog.char_length(COALESCE(notes, '')) <= 10000 AND pg_catalog.char_length(COALESCE(email, '')) <= 320 AND pg_catalog.char_length(COALESCE(legacy_source, '')) <= 200)
);

CREATE TABLE public.party_addresses (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    party_id uuid NOT NULL,
    kind text NOT NULL,
    postal_code text,
    street text,
    number text,
    complement text,
    district text,
    city text,
    city_ibge text,
    state text,
    country text DEFAULT 'BR'::text NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT party_addresses_pkey PRIMARY KEY (id),
    CONSTRAINT party_addresses_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT party_addresses_kind_check CHECK (kind = ANY (ARRAY['principal'::text, 'cobranca'::text, 'entrega'::text])),
    CONSTRAINT party_addresses_country_check CHECK (country ~ '^[A-Z]{2}$'::text),
    CONSTRAINT party_addresses_postal_code_check CHECK ((postal_code IS NULL) OR (country <> 'BR'::text) OR (postal_code ~ '^[0-9]{8}$'::text)),
    CONSTRAINT party_addresses_city_ibge_check CHECK ((city_ibge IS NULL) OR (city_ibge ~ '^[0-9]{7}$'::text))
);

CREATE TABLE public.party_contacts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    party_id uuid NOT NULL,
    name text NOT NULL,
    role text,
    email text,
    phone text,
    is_billing boolean DEFAULT false NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT party_contacts_pkey PRIMARY KEY (id),
    CONSTRAINT party_contacts_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT party_contacts_name_check CHECK (pg_catalog.btrim(name) <> '' AND pg_catalog.char_length(name) <= 200)
);

CREATE UNIQUE INDEX parties_document_unique_idx ON public.parties USING btree (tenant_id, company_id, document_value) WHERE ((document_value IS NOT NULL) AND (deleted_at IS NULL) AND (anonymized_at IS NULL));
CREATE INDEX parties_scope_name_idx ON public.parties USING btree (tenant_id, company_id, name) WHERE (deleted_at IS NULL);
CREATE INDEX parties_search_text_idx ON public.parties USING gin (search_text public.gin_trgm_ops) WHERE (deleted_at IS NULL);
CREATE INDEX party_addresses_party_idx ON public.party_addresses USING btree (tenant_id, company_id, party_id);
CREATE INDEX party_contacts_party_idx ON public.party_contacts USING btree (tenant_id, company_id, party_id);

-- Texto de busca. Mesma regra de buildPartySearchText (backend/api/src/parties/parties.repository.ts):
-- campos curtos normalizados (com o documento mascarado) e depois as formas compactas.
CREATE FUNCTION dz23_private.party_search_text(party_name text, party_trade_name text, party_document_kind text, party_document_value text, party_email text, party_phone text, party_mobile text) RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT pg_catalog.left(pg_catalog.concat_ws(' ',
    NULLIF(dz23_private.search_normalize(pg_catalog.concat_ws(' ',
      party_name, party_trade_name, party_email, party_phone, party_mobile,
      CASE party_document_kind
        WHEN 'cpf' THEN pg_catalog.substr(party_document_value, 1, 3) || '.' || pg_catalog.substr(party_document_value, 4, 3) || '.'
          || pg_catalog.substr(party_document_value, 7, 3) || '-' || pg_catalog.substr(party_document_value, 10, 2)
        WHEN 'cnpj' THEN pg_catalog.substr(party_document_value, 1, 2) || '.' || pg_catalog.substr(party_document_value, 3, 3) || '.'
          || pg_catalog.substr(party_document_value, 6, 3) || '/' || pg_catalog.substr(party_document_value, 9, 4) || '-'
          || pg_catalog.substr(party_document_value, 13, 2)
      END)), ''),
    NULLIF(dz23_private.search_compact(party_document_value), ''),
    NULLIF(dz23_private.search_compact(party_phone), ''),
    NULLIF(dz23_private.search_compact(party_mobile), '')), 4000)
$$;
REVOKE ALL ON FUNCTION dz23_private.party_search_text(text, text, text, text, text, text, text) FROM PUBLIC;

CREATE FUNCTION dz23_private.set_party_search_text() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  NEW.search_text := dz23_private.party_search_text(NEW.name, NEW.trade_name, NEW.document_kind, NEW.document_value, NEW.email, NEW.phone, NEW.mobile);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.set_party_search_text() FROM PUBLIC;

CREATE FUNCTION dz23_private.party_row_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'PARTY_ROW_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Id, empresa e dados de criação de um cadastro não mudam.';
  END IF;
  IF TG_TABLE_NAME <> 'parties' AND (pg_catalog.to_jsonb(NEW)->>'party_id') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD)->>'party_id') THEN
    RAISE EXCEPTION 'PARTY_ROW_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Endereço e contato não mudam de pessoa.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.party_row_guard() FROM PUBLIC;

CREATE TRIGGER trg_parties_search_text BEFORE INSERT OR UPDATE ON public.parties FOR EACH ROW EXECUTE FUNCTION dz23_private.set_party_search_text();
CREATE TRIGGER trg_parties_guard BEFORE UPDATE ON public.parties FOR EACH ROW EXECUTE FUNCTION dz23_private.party_row_guard();
CREATE TRIGGER trg_party_addresses_guard BEFORE UPDATE ON public.party_addresses FOR EACH ROW EXECUTE FUNCTION dz23_private.party_row_guard();
CREATE TRIGGER trg_party_contacts_guard BEFORE UPDATE ON public.party_contacts FOR EACH ROW EXECUTE FUNCTION dz23_private.party_row_guard();

ALTER TABLE public.parties ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.parties FORCE ROW LEVEL SECURITY;
CREATE POLICY parties_app_select ON public.parties FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY parties_app_insert ON public.parties FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY parties_app_update ON public.parties FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY parties_migrator ON public.parties TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.party_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.party_addresses FORCE ROW LEVEL SECURITY;
CREATE POLICY party_addresses_app_select ON public.party_addresses FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY party_addresses_app_insert ON public.party_addresses FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY party_addresses_app_update ON public.party_addresses FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY party_addresses_app_delete ON public.party_addresses FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY party_addresses_migrator ON public.party_addresses TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.party_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.party_contacts FORCE ROW LEVEL SECURITY;
CREATE POLICY party_contacts_app_select ON public.party_contacts FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY party_contacts_app_insert ON public.party_contacts FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY party_contacts_app_update ON public.party_contacts FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY party_contacts_app_delete ON public.party_contacts FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY party_contacts_migrator ON public.party_contacts TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE/TRUNCATE ao
-- app) antes do GRANT.
REVOKE ALL ON TABLE public.parties FROM PUBLIC;
REVOKE ALL ON TABLE public.parties FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.party_addresses FROM PUBLIC;
REVOKE ALL ON TABLE public.party_addresses FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.party_contacts FROM PUBLIC;
REVOKE ALL ON TABLE public.party_contacts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.parties TO dz23_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.party_addresses TO dz23_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.party_contacts TO dz23_app;

-- Conferência final: RLS forçado, políticas exatas, privilégio efetivo, gatilhos ligados e funções
-- sem PUBLIC. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_pessoas_check$
DECLARE
  party_table text;
  expected_policies text[];
  runtime_role text;
  party_function regprocedure;
BEGIN
  FOREACH party_table IN ARRAY ARRAY['parties', 'party_addresses', 'party_contacts'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.oid = ('public.' || party_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_PESSOAS_RLS_MISSING:%', party_table;
    END IF;
    expected_policies := ARRAY[party_table || '_app_select', party_table || '_app_insert', party_table || '_app_update', party_table || '_migrator']
      || CASE WHEN party_table = 'parties' THEN ARRAY[]::text[] ELSE ARRAY[party_table || '_app_delete'] END;
    IF (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
      WHERE p.polrelid = ('public.' || party_table)::pg_catalog.regclass AND p.polname = ANY (expected_policies)
    ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = ('public.' || party_table)::pg_catalog.regclass AND NOT (p.polname = ANY (expected_policies))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_PESSOAS_POLICY_MISSING:%', party_table;
    END IF;
    FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.' || party_table, 'TRUNCATE,REFERENCES,TRIGGER')
         OR (party_table = 'parties' AND pg_catalog.has_table_privilege(runtime_role, 'public.parties', 'DELETE'))
         OR (runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.' || party_table, 'SELECT,INSERT,UPDATE'))
         OR (runtime_role <> 'dz23_app' AND pg_catalog.has_table_privilege(runtime_role, 'public.' || party_table, 'DELETE')) THEN
        RAISE EXCEPTION 'DZ23_F2_PESSOAS_PRIVILEGE:%:%', runtime_role, party_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || party_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || party_table, 'INSERT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || party_table, 'UPDATE')
       OR (party_table <> 'parties' AND NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || party_table, 'DELETE')) THEN
      RAISE EXCEPTION 'DZ23_F2_PESSOAS_APP_ACCESS_MISSING:%', party_table;
    END IF;
  END LOOP;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.parties'::pg_catalog.regclass, 'trg_parties_search_text'),
           ('public.parties'::pg_catalog.regclass, 'trg_parties_guard'),
           ('public.party_addresses'::pg_catalog.regclass, 'trg_party_addresses_guard'),
           ('public.party_contacts'::pg_catalog.regclass, 'trg_party_contacts_guard'))) <> 4 THEN
    RAISE EXCEPTION 'DZ23_F2_PESSOAS_TRIGGER_MISSING';
  END IF;

  FOREACH party_function IN ARRAY ARRAY[
    'dz23_private.party_search_text(text, text, text, text, text, text, text)',
    'dz23_private.set_party_search_text()',
    'dz23_private.party_row_guard()'
  ]::pg_catalog.regprocedure[] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = party_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_PESSOAS_FUNCTION_PUBLIC:%', party_function;
    END IF;
  END LOOP;
END
$f2_pessoas_check$;

SET LOCAL search_path TO DEFAULT;
