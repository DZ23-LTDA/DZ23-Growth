-- F7-A3 (REQ-F7-007, REQ-F7-008, REQ-F7-009, REQ-F7-065; ADR-0010 §3.4): política de mensagens. Migração para a frente; roda na
-- transação do motor, como dz23_migrator. Só cria (3 tabelas, 1 função de gatilho, gatilhos, índices e políticas); não muda
-- tabela existente nem apaga dado. Número reservado pelo plano da F7 para a A3 (20270101000200).
--
-- Tabelas:
--   messaging_consent_events  trilha só-inserção (dz23_private.reject_audit_mutation): finalidade, ação, quando, como, por quem e
--                             o texto mostrado. Nunca guarda o texto do cliente, telefone nem nome: a prova é o id da mensagem.
--   messaging_consents        situação atual por chave da pessoa (contato, telefone, BSUID, cadastro) e finalidade. A chave é só
--                             o SHA-256 com a empresa dentro; o último evento manda (last_event_seq só anda para a frente).
--   messaging_templates       modelos lidos da Meta: a situação é a que ela informou. Sumiu de lá → 'REMOVIDO', sem apagar.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos e função.
--
-- lock_timeout curto: objetos novos e vazios. Reversão manual: scripts/down/20270101000200_f7_politica_mensagens.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7a3_role$
DECLARE
  v_name text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.reject_audit_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_DEPENDENCY_MISSING:%', 'reject_audit_mutation';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['inbox_contacts', 'inbox_messages', 'parties'] LOOP
    IF pg_catalog.to_regclass('public.' || v_name) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_name) THEN
      RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
END
$f7a3_role$;

-- 1. Situação só anda para a frente -------------------------------------------------------------------------------------------

CREATE FUNCTION dz23_private.messaging_consent_forward_only() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $forward$
BEGIN
  IF NEW.last_event_seq <= OLD.last_event_seq THEN
    RAISE EXCEPTION 'DZ23_MESSAGING_CONSENT_FORWARD_ONLY' USING ERRCODE = '23514', HINT = 'A situação só muda com um evento mais novo.';
  END IF;
  RETURN NEW;
END;
$forward$;
ALTER FUNCTION dz23_private.messaging_consent_forward_only() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.messaging_consent_forward_only() FROM PUBLIC;

-- 2. Tabelas ------------------------------------------------------------------------------------------------------------------

CREATE TABLE public.messaging_consent_events (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    seq bigint GENERATED ALWAYS AS IDENTITY,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    contact_id uuid,
    party_id uuid,
    purpose text NOT NULL,
    action text NOT NULL,
    origin text NOT NULL,
    notice_text text,
    evidence_message_id uuid,
    subject_hashes jsonb NOT NULL,
    idempotency_key text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.clock_timestamp() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT messaging_consent_events_pkey PRIMARY KEY (id),
    CONSTRAINT messaging_consent_events_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT messaging_consent_events_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key),
    CONSTRAINT messaging_consent_events_contact_fkey FOREIGN KEY (tenant_id, company_id, contact_id)
      REFERENCES public.inbox_contacts (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT messaging_consent_events_party_fkey FOREIGN KEY (tenant_id, company_id, party_id)
      REFERENCES public.parties (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT messaging_consent_events_evidence_fkey FOREIGN KEY (tenant_id, company_id, evidence_message_id)
      REFERENCES public.inbox_messages (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT messaging_consent_events_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT messaging_consent_events_target_check CHECK (pg_catalog.num_nonnulls(contact_id, party_id) = 1),
    CONSTRAINT messaging_consent_events_purpose_check CHECK (purpose = ANY (ARRAY['utilidade'::text, 'marketing'::text, 'todas'::text])),
    CONSTRAINT messaging_consent_events_action_check CHECK (action = ANY (ARRAY['concedido'::text, 'revogado'::text])),
    CONSTRAINT messaging_consent_events_origin_check CHECK (origin = ANY (ARRAY['palavra'::text, 'mensagem'::text, 'presencial'::text, 'telefone'::text, 'formulario'::text, 'email'::text, 'outro'::text])),
    CONSTRAINT messaging_consent_events_word_check CHECK (origin <> 'palavra'::text OR (action = 'revogado'::text AND evidence_message_id IS NOT NULL)),
    CONSTRAINT messaging_consent_events_notice_check CHECK (action <> 'concedido'::text OR pg_catalog.btrim(COALESCE(notice_text, ''::text)) <> ''::text),
    CONSTRAINT messaging_consent_events_notice_size_check CHECK (pg_catalog.char_length(COALESCE(notice_text, ''::text)) <= 2000),
    CONSTRAINT messaging_consent_events_hashes_check CHECK (pg_catalog.jsonb_typeof(subject_hashes) = 'array'::text AND pg_catalog.jsonb_array_length(subject_hashes) BETWEEN 1 AND 1000),
    CONSTRAINT messaging_consent_events_key_check CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 8 AND 300),
    CONSTRAINT messaging_consent_events_time_check CHECK (occurred_at <= created_at),
    CONSTRAINT messaging_consent_events_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.messaging_consents (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    subject_hash text NOT NULL,
    purpose text NOT NULL,
    status text NOT NULL,
    last_event_id uuid NOT NULL,
    last_event_seq bigint NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    by_word boolean NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT messaging_consents_pkey PRIMARY KEY (tenant_id, company_id, subject_hash, purpose),
    CONSTRAINT messaging_consents_event_fkey FOREIGN KEY (tenant_id, company_id, last_event_id)
      REFERENCES public.messaging_consent_events (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT messaging_consents_hash_check CHECK (subject_hash ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT messaging_consents_purpose_check CHECK (purpose = ANY (ARRAY['utilidade'::text, 'marketing'::text, 'todas'::text])),
    CONSTRAINT messaging_consents_status_check CHECK (status = ANY (ARRAY['concedido'::text, 'revogado'::text]))
);

CREATE TABLE public.messaging_templates (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    language text NOT NULL,
    category text NOT NULL,
    body_text text NOT NULL,
    variables jsonb NOT NULL,
    supported boolean NOT NULL,
    status text NOT NULL,
    meta_template_id text NOT NULL,
    synced_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT messaging_templates_pkey PRIMARY KEY (id),
    CONSTRAINT messaging_templates_name_key UNIQUE (tenant_id, company_id, name, language),
    CONSTRAINT messaging_templates_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT messaging_templates_name_check CHECK (name ~ '^[a-z0-9_]+$'::text AND pg_catalog.char_length(name) <= 512),
    CONSTRAINT messaging_templates_language_check CHECK (language ~ '^[a-z]{2,3}(_[A-Z]{2})?$'::text),
    CONSTRAINT messaging_templates_category_check CHECK (category = ANY (ARRAY['utilidade'::text, 'marketing'::text, 'autenticacao'::text])),
    CONSTRAINT messaging_templates_body_check CHECK (pg_catalog.char_length(body_text) <= 4096),
    CONSTRAINT messaging_templates_variables_check CHECK (pg_catalog.jsonb_typeof(variables) = 'array'::text AND pg_catalog.jsonb_array_length(variables) <= 100),
    CONSTRAINT messaging_templates_status_check CHECK (status ~ '^[A-Z_]{2,40}$'::text),
    CONSTRAINT messaging_templates_meta_id_check CHECK (pg_catalog.char_length(meta_template_id) BETWEEN 1 AND 100)
);

COMMENT ON TABLE public.messaging_consent_events IS 'F7-A3: trilha do consentimento de mensagens, só inserção. Sem telefone, nome nem texto do cliente. ADR-0010.';
COMMENT ON COLUMN public.messaging_consent_events.notice_text IS 'Texto que a empresa mostrou à pessoa ao pedir o consentimento.';
COMMENT ON TABLE public.messaging_consents IS 'F7-A3: situação atual por chave da pessoa (só o SHA-256) e finalidade. ADR-0010.';
COMMENT ON TABLE public.messaging_templates IS 'F7-A3: modelos de mensagem com a situação informada pela Meta. ADR-0010.';

-- 3. Índices e gatilhos ---------------------------------------------------------------------------------------------------------

CREATE INDEX idx_messaging_consent_events_contact ON public.messaging_consent_events USING btree (tenant_id, company_id, contact_id, seq DESC) WHERE (contact_id IS NOT NULL);
CREATE INDEX idx_messaging_consent_events_party ON public.messaging_consent_events USING btree (tenant_id, company_id, party_id, seq DESC) WHERE (party_id IS NOT NULL);
CREATE INDEX idx_messaging_consent_events_evidence ON public.messaging_consent_events USING btree (tenant_id, company_id, evidence_message_id) WHERE (evidence_message_id IS NOT NULL);
CREATE INDEX idx_messaging_consents_event ON public.messaging_consents USING btree (tenant_id, company_id, last_event_id);

CREATE TRIGGER trg_messaging_consent_events_append_only BEFORE UPDATE OR DELETE ON public.messaging_consent_events
  FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_messaging_consent_events_no_truncate BEFORE TRUNCATE ON public.messaging_consent_events
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_messaging_consents_forward_only BEFORE UPDATE ON public.messaging_consents
  FOR EACH ROW EXECUTE FUNCTION dz23_private.messaging_consent_forward_only();

-- 4. RLS e privilégios ------------------------------------------------------------------------------------------------------------

ALTER TABLE public.messaging_consent_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messaging_consent_events FORCE ROW LEVEL SECURITY;
CREATE POLICY messaging_consent_events_app_select ON public.messaging_consent_events FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY messaging_consent_events_app_insert ON public.messaging_consent_events FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY messaging_consent_events_migrator ON public.messaging_consent_events TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.messaging_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messaging_consents FORCE ROW LEVEL SECURITY;
CREATE POLICY messaging_consents_app_select ON public.messaging_consents FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY messaging_consents_app_insert ON public.messaging_consents FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY messaging_consents_app_update ON public.messaging_consents FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY messaging_consents_migrator ON public.messaging_consents TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.messaging_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messaging_templates FORCE ROW LEVEL SECURITY;
CREATE POLICY messaging_templates_app_select ON public.messaging_templates FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY messaging_templates_app_insert ON public.messaging_templates FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY messaging_templates_app_update ON public.messaging_templates FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY messaging_templates_migrator ON public.messaging_templates TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE ao dz23_app em tabela nova: tira tudo antes do mínimo.
REVOKE ALL ON TABLE public.messaging_consent_events FROM PUBLIC;
REVOKE ALL ON TABLE public.messaging_consent_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.messaging_consents FROM PUBLIC;
REVOKE ALL ON TABLE public.messaging_consents FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.messaging_templates FROM PUBLIC;
REVOKE ALL ON TABLE public.messaging_templates FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;

GRANT SELECT, INSERT ON TABLE public.messaging_consent_events TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.messaging_consents TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.messaging_templates TO dz23_app;
GRANT UPDATE (status, last_event_id, last_event_seq, occurred_at, by_word, updated_at) ON TABLE public.messaging_consents TO dz23_app;
GRANT UPDATE (category, body_text, variables, supported, status, meta_template_id, synced_at) ON TABLE public.messaging_templates TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. -------------------------------------------------------------
DO $f7a3_check$
DECLARE
  v_name text;
  v_table pg_catalog.regclass;
  v_policies text[];
  v_role text;
  v_privilege text;
  v_column text;
  v_updatable text[];
BEGIN
  FOREACH v_name IN ARRAY ARRAY['messaging_consent_events', 'messaging_consents', 'messaging_templates'] LOOP
    v_table := pg_catalog.to_regclass('public.' || v_name);
    IF v_table IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_table AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_RLS_MISSING:%', v_name;
    END IF;
    v_policies := ARRAY[v_name || '_app_select', v_name || '_app_insert', v_name || '_migrator'];
    v_updatable := CASE v_name
      WHEN 'messaging_consents' THEN ARRAY['status', 'last_event_id', 'last_event_seq', 'occurred_at', 'by_word', 'updated_at']
      WHEN 'messaging_templates' THEN ARRAY['category', 'body_text', 'variables', 'supported', 'status', 'meta_template_id', 'synced_at']
      ELSE ARRAY[]::text[] END;
    IF v_name <> 'messaging_consent_events' THEN v_policies := v_policies || (v_name || '_app_update'); END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table AND NOT (p.polname = ANY (v_policies)))
       OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table) <> pg_catalog.array_length(v_policies, 1) THEN
      RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_POLICY:%', v_name;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      FOREACH v_privilege IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege)
           OR (v_privilege = 'REFERENCES' AND pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege)) THEN
          RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_PRIVILEGE:%:%:%', v_name, v_role, v_privilege;
        END IF;
      END LOOP;
      IF v_role <> 'dz23_app' AND (pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT') OR pg_catalog.has_any_column_privilege(v_role, v_table, 'INSERT')
                                    OR pg_catalog.has_any_column_privilege(v_role, v_table, 'UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_PRIVILEGE:%:%:acesso', v_name, v_role;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_PRIVILEGE:%:dz23_app:acesso-minimo', v_name;
    END IF;
    FOR v_column IN SELECT a.attname::text FROM pg_catalog.pg_attribute AS a WHERE a.attrelid = v_table AND a.attnum > 0 AND NOT a.attisdropped LOOP
      IF pg_catalog.has_column_privilege('dz23_app', v_table, v_column, 'UPDATE') <> (v_column = ANY (v_updatable)) THEN
        RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_PRIVILEGE:%:dz23_app:UPDATE:%', v_name, v_column;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_catalog.aclexplode((SELECT c.relacl FROM pg_catalog.pg_class AS c WHERE c.oid = v_table)) AS acl WHERE acl.grantee = 0) THEN
      RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_PRIVILEGE:%:PUBLIC', v_name;
    END IF;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
        AND ((t.tgrelid = 'public.messaging_consent_events'::pg_catalog.regclass AND t.tgfoid = 'dz23_private.reject_audit_mutation()'::pg_catalog.regprocedure
              AND t.tgname IN ('trg_messaging_consent_events_append_only', 'trg_messaging_consent_events_no_truncate'))
          OR (t.tgrelid = 'public.messaging_consents'::pg_catalog.regclass AND t.tgfoid = 'dz23_private.messaging_consent_forward_only()'::pg_catalog.regprocedure
              AND t.tgname = 'trg_messaging_consents_forward_only'))) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = 'dz23_private.messaging_consent_forward_only()'::pg_catalog.regprocedure AND NOT p.prosecdef
         AND p.proowner = (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator')
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
         AND p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner)) THEN
    RAISE EXCEPTION 'DZ23_F7_POLITICA_MENSAGENS_FUNCTION_UNSAFE:%', 'messaging_consent_forward_only';
  END IF;
END
$f7a3_check$;

SET LOCAL search_path TO DEFAULT;
