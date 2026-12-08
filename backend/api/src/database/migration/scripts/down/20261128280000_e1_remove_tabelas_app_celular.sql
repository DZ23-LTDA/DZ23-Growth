-- Desfaz a 20261128280000_e1_remove_tabelas_app_celular.sql (F0-E1, DEC-54: tabelas do app de celular).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128280000_e1_remove_tabelas_app_celular.sql  COMMIT;
-- Depois apague a linha 20261128280000_e1_remove_tabelas_app_celular.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- Recria VAZIAS public.apple_auth_identities e public.mobile_push_tokens, com o esquema, RLS, políticas,
-- gatilho e privilégios da linha de base. O dado NÃO volta: a up só apagava as tabelas vazias (recusava
-- com linha), então não havia dado a perder. O app de celular continua fora da v1 (DEC-54).
--
-- Não recusa por dado: não apaga nem altera dado.
-- O que se perde: nada (as tabelas voltam vazias, como estavam quando a up as apagou).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0e1_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0e1_down_role$;

-- public.apple_auth_identities, como na linha de base.
CREATE TABLE public.apple_auth_identities (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    subject text NOT NULL,
    email text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_login_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE ONLY public.apple_auth_identities FORCE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.apple_auth_identities
    ADD CONSTRAINT apple_auth_identities_pkey PRIMARY KEY (id);
CREATE INDEX idx_apple_auth_identities_email ON public.apple_auth_identities USING btree (email);
CREATE UNIQUE INDEX uq_apple_auth_identities_subject ON public.apple_auth_identities USING btree (subject);
CREATE UNIQUE INDEX uq_apple_auth_identities_user ON public.apple_auth_identities USING btree (user_id);
ALTER TABLE public.apple_auth_identities ENABLE ROW LEVEL SECURITY;
CREATE POLICY apple_auth_identities_subject_insert ON public.apple_auth_identities FOR INSERT TO dz23_app WITH CHECK ((subject = NULLIF(current_setting('dz23.federated_subject'::text, true), ''::text)));
CREATE POLICY apple_auth_identities_subject_select ON public.apple_auth_identities FOR SELECT TO dz23_app USING ((subject = NULLIF(current_setting('dz23.federated_subject'::text, true), ''::text)));
CREATE POLICY apple_auth_identities_subject_update ON public.apple_auth_identities FOR UPDATE TO dz23_app USING ((subject = NULLIF(current_setting('dz23.federated_subject'::text, true), ''::text))) WITH CHECK ((subject = NULLIF(current_setting('dz23.federated_subject'::text, true), ''::text)));
-- Os privilégios padrão do migrador dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova; fica o da base.
REVOKE ALL ON TABLE public.apple_auth_identities FROM dz23_app;
GRANT SELECT,INSERT,UPDATE ON TABLE public.apple_auth_identities TO dz23_app;

-- public.mobile_push_tokens, como na linha de base.
CREATE TABLE public.mobile_push_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    user_id text NOT NULL,
    token text NOT NULL,
    platform text NOT NULL,
    app_version text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT mobile_push_tokens_platform_check CHECK ((platform = ANY (ARRAY['android'::text, 'ios'::text])))
);
ALTER TABLE ONLY public.mobile_push_tokens FORCE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.mobile_push_tokens
    ADD CONSTRAINT mobile_push_tokens_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.mobile_push_tokens
    ADD CONSTRAINT uq_mobile_push_tokens_scope_user_token UNIQUE (tenant_id, company_id, user_id, token);
ALTER TABLE ONLY public.mobile_push_tokens
    ADD CONSTRAINT mobile_push_tokens_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);
ALTER TABLE ONLY public.mobile_push_tokens
    ADD CONSTRAINT mobile_push_tokens_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);
CREATE INDEX idx_mobile_push_tokens_scope_user ON public.mobile_push_tokens USING btree (tenant_id, company_id, user_id);
CREATE TRIGGER trg_mobile_push_token_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id ON public.mobile_push_tokens FOR EACH ROW EXECUTE FUNCTION public.enforce_integration_tenant_company_scope();
ALTER TABLE public.mobile_push_tokens ENABLE ROW LEVEL SECURITY;
CREATE POLICY mobile_push_tokens_scope ON public.mobile_push_tokens USING ((((tenant_id)::text = current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = current_setting('dz23.company_id'::text, true)))) WITH CHECK ((((tenant_id)::text = current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = current_setting('dz23.company_id'::text, true))));
REVOKE ALL ON TABLE public.mobile_push_tokens FROM dz23_app;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.mobile_push_tokens TO dz23_app;

SET LOCAL search_path TO DEFAULT;
