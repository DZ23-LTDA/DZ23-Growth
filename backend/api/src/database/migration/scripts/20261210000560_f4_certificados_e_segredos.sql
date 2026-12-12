-- F4-D6: metadados do certificado A1, alertas de vencimento e segredos fiscais por estabelecimento (CSC da NFC-e).
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 3 tabelas e 2 funções de gatilho;
-- não altera tabela existente nem apaga dado.
--
-- Regra que manda nesta migração (Plano §18, Segredos): o certificado A1 e a senha só atravessam a memória do backend
-- até o emissor fiscal; o DZ23 guarda SÓ metadados. Nenhuma coluna aqui recebe a senha, o arquivo .pfx/.p12 ou a chave
-- privada. O CSC da NFC-e fica só como envelope cifrado (AES-256-GCM, chave derivada por HKDF — a mesma cripto de
-- integration_connections, chave 'integration-v1'); o identificador público do CSC (idToken, impresso no QR Code da
-- NFC-e) fica em claro em public_ref.
--
-- 1. public.fiscal_certificates (só inserção): um registro por envio aceito pelo emissor, ligado ao estabelecimento
--    (FK composta (tenant_id, company_id, establishment_id) → company_establishments). CNPJ do titular conferido no
--    banco pela regra da A3 (dz23_private.f4_cnpj_normalized, alfanumérico aceito), impressão digital SHA-256 do
--    certificado público, validade (not_after > not_before), cadeia (autoassinado/completa/incompleta), provedor
--    (focus_nfe/open_notas_br), hash do pedido (idempotência). O certificado "atual" é o último enviado.
-- 2. public.fiscal_certificate_expiry_alerts (só inserção): um alerta por (certificado, 30/15/7/1 dias) — fonte do sino
--    "certificado vence em breve" (I7); a rotina `certificados-vencendo` grava uma vez cada (UNIQUE).
-- 3. public.fiscal_establishment_secrets: um segredo por (estabelecimento, tipo) — hoje só 'nfce_csc'. O envelope tem de
--    ter a forma do cofre (version, algorithm = AES-256-GCM, keyId, salt, iv, ciphertext, authTag). UPDATE do app só do
--    envelope, do identificador público, da chave e de quem mudou; gatilho trava id, empresa, estabelecimento, tipo e
--    criação e carimba updated_at. Sem DELETE.
-- RLS ENABLE + FORCE com políticas por dz23.tenant_id/dz23.company_id nas três; REVOKE ALL de PUBLIC e dos outros papéis;
-- GRANT mínimo a dz23_app. Nenhuma função SECURITY DEFINER nova.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL) e dono
-- (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER e a FK em company_establishments pegam trava rápida; com fila de
-- bloqueio, falha rápido em vez de parar a API. Reversão manual: scripts/down/20261210000560_f4_certificados_e_segredos.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4d6_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.company_establishments', 'public.fiscal_audit_events', 'public.audit_trail'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_DEPENDENCY_MISSING:%', dependency;
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_cnpj_normalized(text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_DEPENDENCY_MISSING:%', 'dz23_private.f4_cnpj_normalized(text)'
      USING HINT = 'A migração 20261210000200 (estabelecimentos) precisa estar aplicada.';
  END IF;
END
$f4d6_role$;

-- 1. Metadados do certificado A1 ------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_certificates (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    establishment_id uuid NOT NULL,
    provider_id text NOT NULL,
    provider_certificate_ref text,
    cnpj text NOT NULL,
    subject text NOT NULL,
    issuer text NOT NULL,
    serial_number text NOT NULL,
    not_before timestamp with time zone NOT NULL,
    not_after timestamp with time zone NOT NULL,
    sha256_fingerprint text NOT NULL,
    chain_status text NOT NULL,
    chain_length integer NOT NULL,
    root_subject text,
    request_sha256 text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_certificates_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_certificates_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_certificates_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id) REFERENCES public.company_establishments(tenant_id, company_id, id),
    CONSTRAINT fiscal_certificates_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fiscal_certificates_provider_check CHECK (provider_id = ANY (ARRAY['focus_nfe'::text, 'open_notas_br'::text])),
    CONSTRAINT fiscal_certificates_provider_ref_check CHECK ((provider_certificate_ref IS NULL) OR (provider_certificate_ref ~ '^[A-Za-z0-9._:-]{1,100}$'::text)),
    CONSTRAINT fiscal_certificates_cnpj_check CHECK (dz23_private.f4_cnpj_normalized(cnpj) IS NOT DISTINCT FROM cnpj),
    CONSTRAINT fiscal_certificates_names_check CHECK (pg_catalog.btrim(subject) <> '' AND pg_catalog.char_length(subject) <= 500
      AND pg_catalog.btrim(issuer) <> '' AND pg_catalog.char_length(issuer) <= 500
      AND ((root_subject IS NULL) OR pg_catalog.char_length(root_subject) BETWEEN 1 AND 500)),
    CONSTRAINT fiscal_certificates_serial_check CHECK (serial_number ~ '^[0-9A-F]{1,128}$'::text),
    CONSTRAINT fiscal_certificates_validity_check CHECK (not_after > not_before),
    CONSTRAINT fiscal_certificates_fingerprint_check CHECK (sha256_fingerprint ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fiscal_certificates_chain_check CHECK (chain_status = ANY (ARRAY['autoassinado'::text, 'completa'::text, 'incompleta'::text])),
    CONSTRAINT fiscal_certificates_chain_length_check CHECK (chain_length BETWEEN 1 AND 10 AND ((chain_status <> 'autoassinado'::text) OR (chain_length = 1))),
    CONSTRAINT fiscal_certificates_request_hash_check CHECK (request_sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fiscal_certificates_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.fiscal_certificates IS
  'F4-D6: metadados do certificado A1 enviado ao emissor fiscal (CNPJ, titular, validade, impressão digital SHA-256, cadeia). Nunca a senha nem o arquivo. Só inserção; o atual é o último do estabelecimento.';

CREATE INDEX fiscal_certificates_establishment_idx ON public.fiscal_certificates USING btree (tenant_id, company_id, establishment_id, created_at DESC);
CREATE INDEX fiscal_certificates_not_after_idx ON public.fiscal_certificates USING btree (tenant_id, company_id, not_after);

-- 2. Alertas de vencimento ------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_certificate_expiry_alerts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    certificate_id uuid NOT NULL,
    establishment_id uuid NOT NULL,
    threshold_days integer NOT NULL,
    not_after timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_certificate_expiry_alerts_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_certificate_expiry_alerts_once_key UNIQUE (tenant_id, company_id, certificate_id, threshold_days),
    CONSTRAINT fiscal_certificate_expiry_alerts_certificate_fkey FOREIGN KEY (tenant_id, company_id, certificate_id) REFERENCES public.fiscal_certificates(tenant_id, company_id, id),
    CONSTRAINT fiscal_certificate_expiry_alerts_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id) REFERENCES public.company_establishments(tenant_id, company_id, id),
    CONSTRAINT fiscal_certificate_expiry_alerts_threshold_check CHECK (threshold_days = ANY (ARRAY[30, 15, 7, 1])),
    CONSTRAINT fiscal_certificate_expiry_alerts_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.fiscal_certificate_expiry_alerts IS
  'F4-D6: alerta "certificado vence em breve" (30, 15, 7 e 1 dia), uma vez por certificado e limiar. Fonte do sino (I7). Só inserção.';

-- 3. Segredos fiscais por estabelecimento (CSC da NFC-e) ------------------------------------------------------------
CREATE TABLE public.fiscal_establishment_secrets (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    establishment_id uuid NOT NULL,
    kind text NOT NULL,
    public_ref text NOT NULL,
    credential_envelope jsonb NOT NULL,
    key_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    CONSTRAINT fiscal_establishment_secrets_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_establishment_secrets_kind_key UNIQUE (tenant_id, company_id, establishment_id, kind),
    CONSTRAINT fiscal_establishment_secrets_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id) REFERENCES public.company_establishments(tenant_id, company_id, id),
    CONSTRAINT fiscal_establishment_secrets_kind_check CHECK (kind = 'nfce_csc'::text),
    CONSTRAINT fiscal_establishment_secrets_public_ref_check CHECK ((kind <> 'nfce_csc'::text) OR (public_ref ~ '^[0-9]{6}$'::text)),
    CONSTRAINT fiscal_establishment_secrets_envelope_check CHECK (pg_catalog.jsonb_typeof(credential_envelope) = 'object'::text
      AND credential_envelope ?& ARRAY['version'::text, 'algorithm'::text, 'keyId'::text, 'salt'::text, 'iv'::text, 'ciphertext'::text, 'authTag'::text]
      AND (credential_envelope ->> 'algorithm'::text) = 'AES-256-GCM'::text
      AND (credential_envelope ->> 'keyId'::text) = key_id),
    CONSTRAINT fiscal_establishment_secrets_key_id_check CHECK (key_id ~ '^[A-Za-z0-9._:-]{1,64}$'::text),
    CONSTRAINT fiscal_establishment_secrets_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.btrim(updated_by) <> '' AND pg_catalog.char_length(updated_by) <= 200)
);

COMMENT ON TABLE public.fiscal_establishment_secrets IS
  'F4-D6: segredo fiscal do estabelecimento (CSC da NFC-e) só como envelope AES-256-GCM do cofre de integration_connections; o identificador público fica em public_ref. Nunca devolvido pela API.';

-- Só inserção: nenhum UPDATE, DELETE ou TRUNCATE (nem do dono da tabela). SECURITY INVOKER.
CREATE FUNCTION dz23_private.f4_certificates_reject_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'DZ23_FISCAL_CERTIFICATE_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_CERTIFICATE_APPEND_ONLY',
    DETAIL = pg_catalog.format('%s em %s: metadados de certificado e alertas só recebem inserção (certificado novo = linha nova).', TG_OP, TG_TABLE_NAME);
END;
$reject$;
ALTER FUNCTION dz23_private.f4_certificates_reject_mutation() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_certificates_reject_mutation() FROM PUBLIC;

-- Segredo: id, empresa, estabelecimento, tipo e criação não mudam; updated_at pelo banco. SECURITY INVOKER.
CREATE FUNCTION dz23_private.fiscal_establishment_secrets_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.establishment_id IS DISTINCT FROM OLD.establishment_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'FISCAL_SECRET_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FISCAL_SECRET_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa, estabelecimento, tipo e dados de criação de um segredo fiscal não mudam.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fiscal_establishment_secrets_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fiscal_establishment_secrets_guard() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_certificates_append_only BEFORE UPDATE OR DELETE ON public.fiscal_certificates FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_certificates_reject_mutation();
CREATE TRIGGER trg_fiscal_certificates_no_truncate BEFORE TRUNCATE ON public.fiscal_certificates FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_certificates_reject_mutation();
CREATE TRIGGER trg_fiscal_certificate_expiry_alerts_append_only BEFORE UPDATE OR DELETE ON public.fiscal_certificate_expiry_alerts FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_certificates_reject_mutation();
CREATE TRIGGER trg_fiscal_certificate_expiry_alerts_no_truncate BEFORE TRUNCATE ON public.fiscal_certificate_expiry_alerts FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_certificates_reject_mutation();
CREATE TRIGGER trg_fiscal_establishment_secrets_guard BEFORE UPDATE ON public.fiscal_establishment_secrets FOR EACH ROW EXECUTE FUNCTION dz23_private.fiscal_establishment_secrets_guard();

-- 4. RLS e privilégios ----------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_certificates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_certificates FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_certificates_app_select ON public.fiscal_certificates FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_certificates_app_insert ON public.fiscal_certificates FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_certificates_migrator ON public.fiscal_certificates TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_certificate_expiry_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_certificate_expiry_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_certificate_expiry_alerts_app_select ON public.fiscal_certificate_expiry_alerts FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_certificate_expiry_alerts_app_insert ON public.fiscal_certificate_expiry_alerts FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_certificate_expiry_alerts_migrator ON public.fiscal_certificate_expiry_alerts TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_establishment_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_establishment_secrets FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_establishment_secrets_app_select ON public.fiscal_establishment_secrets FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_establishment_secrets_app_insert ON public.fiscal_establishment_secrets FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_establishment_secrets_app_update ON public.fiscal_establishment_secrets FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_establishment_secrets_migrator ON public.fiscal_establishment_secrets TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do
-- GRANT mínimo.
REVOKE ALL ON TABLE public.fiscal_certificates FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_certificates FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fiscal_certificate_expiry_alerts FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_certificate_expiry_alerts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fiscal_establishment_secrets FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_establishment_secrets FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_certificates TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fiscal_certificate_expiry_alerts TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fiscal_establishment_secrets TO dz23_app;
GRANT UPDATE (public_ref, credential_envelope, key_id, updated_by) ON TABLE public.fiscal_establishment_secrets TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. --------------------------------------------
DO $f4d6_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_tables text[] := ARRAY['public.fiscal_certificates', 'public.fiscal_certificate_expiry_alerts', 'public.fiscal_establishment_secrets'];
  v_policies text[] := ARRAY[
    'fiscal_certificates_app_select', 'fiscal_certificates_app_insert', 'fiscal_certificates_migrator',
    'fiscal_certificate_expiry_alerts_app_select', 'fiscal_certificate_expiry_alerts_app_insert', 'fiscal_certificate_expiry_alerts_migrator',
    'fiscal_establishment_secrets_app_select', 'fiscal_establishment_secrets_app_insert', 'fiscal_establishment_secrets_app_update',
    'fiscal_establishment_secrets_migrator'];
  v_triggers text[] := ARRAY['trg_fiscal_certificates_append_only', 'trg_fiscal_certificates_no_truncate',
    'trg_fiscal_certificate_expiry_alerts_append_only', 'trg_fiscal_certificate_expiry_alerts_no_truncate', 'trg_fiscal_establishment_secrets_guard'];
  v_table text;
  v_role text;
  v_column text;
  v_trigger text;
  v_function pg_catalog.regprocedure;
  v_name text;
BEGIN
  FOREACH v_table IN ARRAY v_tables LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = v_table::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_RLS_MISSING:%', v_table;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                WHERE p.polrelid = v_table::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_POLICY_MISSING:extra:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT,INSERT,UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_PRIVILEGE:dz23_app:acesso-minimo:%', v_table;
    END IF;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
       WHERE p.polrelid = ANY (ARRAY['public.fiscal_certificates'::pg_catalog.regclass, 'public.fiscal_certificate_expiry_alerts'::pg_catalog.regclass,
                                     'public.fiscal_establishment_secrets'::pg_catalog.regclass])
         AND p.polname = ANY (v_policies)) <> pg_catalog.array_length(v_policies, 1) THEN
    RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_POLICY_MISSING';
  END IF;
  -- Certificado e alerta: nenhuma coluna atualizável pelo app. Segredo: só o envelope, o identificador, a chave e o autor.
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.fiscal_certificates', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('dz23_app', 'public.fiscal_certificate_expiry_alerts', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_PRIVILEGE:dz23_app:update-so-insercao';
  END IF;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'establishment_id', 'kind', 'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_establishment_secrets', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_PRIVILEGE:dz23_app:%', v_column;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_establishment_secrets', 'credential_envelope', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_PRIVILEGE:dz23_app:envelope';
  END IF;

  FOREACH v_trigger IN ARRAY v_triggers LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE t.tgname = v_trigger AND NOT t.tgisinternal AND t.tgenabled <> 'D'
                      AND t.tgrelid = ANY (ARRAY['public.fiscal_certificates'::pg_catalog.regclass, 'public.fiscal_certificate_expiry_alerts'::pg_catalog.regclass,
                                                 'public.fiscal_establishment_secrets'::pg_catalog.regclass])) THEN
      RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_TRIGGER_MISSING:%', v_trigger;
    END IF;
  END LOOP;

  -- Funções: dono dz23_migrator, search_path fixo, nada para PUBLIC nem para outro papel, nenhuma SECURITY DEFINER.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f4_certificates_reject_mutation()',
    'dz23_private.fiscal_establishment_secrets_guard()'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;

  -- Nenhuma coluna de segredo em claro nas tabelas novas.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
              WHERE a.attrelid = ANY (ARRAY['public.fiscal_certificates'::pg_catalog.regclass, 'public.fiscal_certificate_expiry_alerts'::pg_catalog.regclass,
                                            'public.fiscal_establishment_secrets'::pg_catalog.regclass])
                AND a.attnum > 0 AND NOT a.attisdropped
                AND a.attname ~ '(senha|password|pfx|base64|private|plain|csc$)') THEN
    RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_PRIVILEGE:coluna-de-segredo';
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
    RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4d6_check$;

SET LOCAL search_path TO DEFAULT;
