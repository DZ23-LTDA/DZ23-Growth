-- SEG-13: pedido de quem não reconhece o segundo fator da própria conta. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Não apaga nem altera dado.
--
-- public.auth_second_factor_requests: um pedido aberto por pessoa. O pedido não libera nada; a administração master recusa ou libera, com
--   motivo escrito, e ao liberar diz como conferiu quem pediu. A própria pessoa só cancela. A tabela é o histórico das decisões: origem,
--   dono e data do pedido não mudam depois de gravados (privilégio por coluna).
--   refusal, só na recusa: not_confirmed = não deu para conferir quem pediu; not_recognized = quem pediu não é a pessoa da conta.
-- public.auth_session_audit_events: a política de gravação passa a aceitar credential_removed e second_factor_request.
--   O painel da administração master passa a ler só as linhas internas da conferência das próprias contas (EMAIL_PROOF_*).
-- public.developer_api_keys: a pessoa passa a ler, pela própria conta, as chaves que criou (a recuperação da conta as suspende em todas
--   as empresas). Só leitura: suspender continua no escopo de cada empresa.
--
-- Reversão manual: scripts/down/20261229000101_seg_pedido_de_revisao_do_segundo_fator.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $segsf_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_SEGUNDO_FATOR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$segsf_role$;
CREATE TABLE public.auth_second_factor_requests (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    origin text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    resolved_by text,
    reason text,
    identity_check text,
    refusal text,
    CONSTRAINT auth_second_factor_requests_pkey PRIMARY KEY (id),
    CONSTRAINT auth_second_factor_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES dz23_api.users(id) ON DELETE CASCADE,
    CONSTRAINT auth_second_factor_requests_origin_check CHECK (origin IN ('login', 'google', 'password_reset')),
    CONSTRAINT auth_second_factor_requests_status_check CHECK (status IN ('open', 'released', 'refused', 'cancelled')),
    CONSTRAINT auth_second_factor_requests_resolution_check
      CHECK ((status = 'open') = (resolved_at IS NULL) AND (status = 'open') = (resolved_by IS NULL)),
    CONSTRAINT auth_second_factor_requests_decision_check
      CHECK ((status IN ('released', 'refused')) = (reason IS NOT NULL)
             AND (reason IS NULL OR (pg_catalog.char_length(reason) BETWEEN 10 AND 500 AND resolved_by <> user_id::text))),
    CONSTRAINT auth_second_factor_requests_identity_check
      CHECK ((status = 'released') = (identity_check IS NOT NULL)
             AND (identity_check IS NULL OR identity_check IN ('phone_call', 'video_call', 'in_person'))),
    CONSTRAINT auth_second_factor_requests_refusal_check
      CHECK ((status = 'refused') = (refusal IS NOT NULL) AND (refusal IS NULL OR refusal IN ('not_confirmed', 'not_recognized')))
);

CREATE UNIQUE INDEX uq_auth_second_factor_requests_open
  ON public.auth_second_factor_requests USING btree (user_id) WHERE (status = 'open');
CREATE INDEX idx_auth_second_factor_requests_user ON public.auth_second_factor_requests USING btree (user_id, created_at DESC);

ALTER TABLE public.auth_second_factor_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_second_factor_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_second_factor_requests_own_select ON public.auth_second_factor_requests FOR SELECT TO dz23_app
  USING (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)));
CREATE POLICY auth_second_factor_requests_own_insert ON public.auth_second_factor_requests FOR INSERT TO dz23_app
  WITH CHECK (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)) AND status = 'open');
CREATE POLICY auth_second_factor_requests_own_cancel ON public.auth_second_factor_requests FOR UPDATE TO dz23_app
  USING (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)) AND status = 'open')
  WITH CHECK (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)) AND status = 'cancelled' AND resolved_by = user_id::text);
CREATE POLICY auth_second_factor_requests_platform_select ON public.auth_second_factor_requests FOR SELECT TO dz23_app
  USING (NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.platform_actor_id'::text, true)), ''::text) IS NOT NULL);
CREATE POLICY auth_second_factor_requests_platform_update ON public.auth_second_factor_requests FOR UPDATE TO dz23_app
  USING (NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.platform_actor_id'::text, true)), ''::text) IS NOT NULL AND status = 'open')
  WITH CHECK (resolved_by = NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.platform_actor_id'::text, true)), ''::text) AND status IN ('released', 'refused'));
CREATE POLICY auth_second_factor_requests_migrator ON public.auth_second_factor_requests TO dz23_migrator
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.auth_second_factor_requests FROM PUBLIC;
REVOKE ALL ON TABLE public.auth_second_factor_requests FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT ON TABLE public.auth_second_factor_requests TO dz23_app;
GRANT INSERT (id, user_id, origin, status) ON TABLE public.auth_second_factor_requests TO dz23_app;
GRANT UPDATE (status, resolved_at, resolved_by, reason, identity_check, refusal) ON TABLE public.auth_second_factor_requests TO dz23_app;

DROP POLICY auth_session_audit_app_insert ON public.auth_session_audit_events;
CREATE POLICY auth_session_audit_app_insert ON public.auth_session_audit_events FOR INSERT TO dz23_app WITH CHECK ((((session_id IS NOT NULL) OR (user_id IS NOT NULL) OR (tenant_id IS NOT NULL)) AND ((session_id IS NULL) OR ((session_id)::text = pg_catalog.current_setting('dz23.audit_session_id'::text, true))) AND ((user_id IS NULL) OR ((user_id)::text = pg_catalog.current_setting('dz23.audit_user_id'::text, true))) AND ((tenant_id IS NULL) OR (tenant_id = pg_catalog.current_setting('dz23.audit_tenant_id'::text, true))) AND (action = ANY (ARRAY['session_created'::text, 'session_validated'::text, 'session_expired'::text, 'session_revoked'::text, 'session_device_renamed'::text, 'session_revoke_all_requested'::text, 'refresh_requested'::text, 'refresh_rotated'::text, 'refresh_reused'::text, 'refresh_failed'::text, 'passkey_registered'::text, 'passkey_authenticated'::text, 'passkey_authentication_failed'::text, 'passkey_removed'::text, 'credential_removed'::text, 'second_factor_request'::text])) AND (status = ANY (ARRAY['success'::text, 'failed'::text, 'denied'::text]))));

CREATE POLICY auth_session_audit_platform_review_select ON public.auth_session_audit_events FOR SELECT TO dz23_app
  USING (NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.platform_actor_id'::text, true)), ''::text) IS NOT NULL
         AND reason_code IN ('EMAIL_PROOF_REVIEW_PENDING', 'EMAIL_PROOF_RECORDED'));

CREATE POLICY developer_api_keys_app_creator_select ON public.developer_api_keys FOR SELECT TO dz23_app
  USING (created_by = NULLIF(pg_catalog.current_setting('dz23.credential_user_id'::text, true), ''::text));

-- Conferência final: privilégio efetivo e RLS forçado. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $segsf_check$
DECLARE
  qualified constant text := 'public.auth_second_factor_requests';
  runtime_role text;
  privilege text;
  column_name text;
BEGIN
  -- Um privilégio por chamada: a lista separada por vírgula responde verdadeiro com qualquer um deles.
  FOREACH privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF pg_catalog.has_table_privilege('dz23_app', qualified, privilege) <> (privilege = 'SELECT') THEN
      RAISE EXCEPTION 'DZ23_SEG_SEGUNDO_FATOR_APP_PRIVILEGE:%', privilege;
    END IF;
    FOREACH runtime_role IN ARRAY ARRAY['public', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, qualified, privilege) THEN
        RAISE EXCEPTION 'DZ23_SEG_SEGUNDO_FATOR_RUNTIME_ACCESS:%:%', runtime_role, privilege;
      END IF;
    END LOOP;
  END LOOP;
  FOR column_name IN SELECT a.attname FROM pg_catalog.pg_attribute a
                      WHERE a.attrelid = qualified::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped LOOP
    IF pg_catalog.has_column_privilege('dz23_app', qualified, column_name, 'INSERT') <> (column_name IN ('id', 'user_id', 'origin', 'status'))
       OR pg_catalog.has_column_privilege('dz23_app', qualified, column_name, 'UPDATE')
          <> (column_name IN ('status', 'resolved_at', 'resolved_by', 'reason', 'identity_check', 'refusal')) THEN
      RAISE EXCEPTION 'DZ23_SEG_SEGUNDO_FATOR_APP_COLUMN_PRIVILEGE:%', column_name;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
                  WHERE c.oid = qualified::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity)
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p WHERE p.polrelid = qualified::pg_catalog.regclass) <> 6 THEN
    RAISE EXCEPTION 'DZ23_SEG_SEGUNDO_FATOR_RLS_MISSING';
  END IF;
END
$segsf_check$;

SET LOCAL search_path TO DEFAULT;
