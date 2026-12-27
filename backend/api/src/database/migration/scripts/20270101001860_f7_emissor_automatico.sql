-- F7-ON-AUTO (DEC-79): o emissor próprio fica pronto para toda empresa, sem chave digitada. Migração para a frente; roda na transação do motor,
-- como dz23_migrator. Só cria: não muda nem apaga linha.
--
--   integration_connections.managed_account_id  a conta no emissor, quando foi o DZ23 que ligou. Vazio = conexão feita pela pessoa.
--                                               É também a identidade que a nota guarda: trocar a chave da conta não muda a identidade.
--   fiscal_issuer_accounts                      o andamento por empresa: tentativas, próxima hora, último código de erro, o aviso, a última
--                                               conferência da chave e a última leitura da produção. É também a fila do preparo. Chave e segredo só cifrados, no mesmo formato das conexões.
-- Reversão manual: scripts/down/20270101001860_f7_emissor_automatico.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $onauto_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_EMISSOR_AUTOMATICO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.integration_connections') IS NULL
     OR pg_catalog.to_regprocedure('public.enforce_integration_tenant_company_scope()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_EMISSOR_AUTOMATICO_DEPENDENCY_MISSING:%', 'public.integration_connections';
  END IF;
END
$onauto_role$;

ALTER TABLE public.integration_connections ADD COLUMN managed_account_id text;
ALTER TABLE public.integration_connections
  ADD CONSTRAINT integration_connections_managed_account_check
  CHECK ((managed_account_id IS NULL) OR (provider_id = 'open_notas_br'::text AND managed_account_id ~ '^[A-Za-z0-9-]{1,64}$'::text));
-- Uma conta do emissor nunca serve a duas empresas.
CREATE UNIQUE INDEX uq_integration_connections_managed_account ON public.integration_connections USING btree (managed_account_id)
  WHERE (managed_account_id IS NOT NULL);
COMMENT ON COLUMN public.integration_connections.managed_account_id IS 'F7-ON-AUTO: conta no emissor ligada pelo DZ23. Preenchida = a pessoa não troca nem remove a conexão.';

CREATE TABLE public.fiscal_issuer_accounts (
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    slug text NOT NULL,
    connection_id uuid NOT NULL,
    status text DEFAULT 'preparando'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    last_error_code text,
    account_id text,
    first_key_envelope jsonb,
    notice_base_url text,
    notice_attempted_at timestamp with time zone,
    notice_secret_envelope jsonb,
    production jsonb,
    production_checked_at timestamp with time zone,
    key_checked_at timestamp with time zone,
    next_check_at timestamp with time zone,
    production_tried_at timestamp with time zone,
    vault_version text,
    waiting_alert_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT fiscal_issuer_accounts_pkey PRIMARY KEY (tenant_id, company_id),
    CONSTRAINT fiscal_issuer_accounts_slug_key UNIQUE (slug),
    CONSTRAINT fiscal_issuer_accounts_connection_key UNIQUE (connection_id),
    CONSTRAINT fiscal_issuer_accounts_company_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id),
    -- O nome na conta é o id da empresa: nunca CNPJ nem nome. O final numerado é a segunda conta, quando a chave da primeira se perdeu.
    CONSTRAINT fiscal_issuer_accounts_slug_check CHECK (slug ~ ('^dz23-' || pg_catalog.replace(company_id::text, '-', '') || '(-[1-9][0-9]?)?$')),
    CONSTRAINT fiscal_issuer_accounts_status_check CHECK (status = ANY (ARRAY['preparando'::text, 'pronto'::text, 'falhou'::text])),
    CONSTRAINT fiscal_issuer_accounts_attempts_check CHECK (attempts >= 0),
    CONSTRAINT fiscal_issuer_accounts_error_check CHECK ((last_error_code IS NULL) OR (last_error_code ~ '^[A-Z][A-Z_]{2,59}$'::text)),
    CONSTRAINT fiscal_issuer_accounts_account_check CHECK ((account_id IS NULL) OR (account_id ~ '^[A-Za-z0-9-]{1,64}$'::text)),
    CONSTRAINT fiscal_issuer_accounts_key_check CHECK ((first_key_envelope IS NULL)
      OR (account_id IS NOT NULL AND first_key_envelope ?& ARRAY['algorithm'::text, 'ciphertext'::text, 'authTag'::text])),
    CONSTRAINT fiscal_issuer_accounts_notice_check CHECK (((notice_secret_envelope IS NULL) = (notice_base_url IS NULL))
      AND ((notice_secret_envelope IS NULL) OR (notice_secret_envelope ?& ARRAY['algorithm'::text, 'ciphertext'::text, 'authTag'::text]))),
    -- Marca do par de segredos do servidor, nunca o segredo.
    CONSTRAINT fiscal_issuer_accounts_vault_check CHECK ((vault_version IS NULL) OR (vault_version ~ '^[0-9a-f]{16}([+][0-9a-f]{16})?$'::text)),
    CONSTRAINT fiscal_issuer_accounts_production_check CHECK ((production IS NULL) = (production_checked_at IS NULL))
);
COMMENT ON TABLE public.fiscal_issuer_accounts IS 'F7-ON-AUTO: conta de cada empresa no emissor próprio. Chave e segredo só cifrados; a chave em uso fica em integration_connections.';

CREATE TRIGGER trg_fiscal_issuer_accounts_scope BEFORE INSERT OR UPDATE OF tenant_id, company_id ON public.fiscal_issuer_accounts
  FOR EACH ROW EXECUTE FUNCTION public.enforce_integration_tenant_company_scope();

ALTER TABLE public.fiscal_issuer_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_issuer_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_issuer_accounts_app_select ON public.fiscal_issuer_accounts FOR SELECT TO dz23_app USING ((tenant_id::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_issuer_accounts_app_insert ON public.fiscal_issuer_accounts FOR INSERT TO dz23_app WITH CHECK ((tenant_id::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_issuer_accounts_app_update ON public.fiscal_issuer_accounts FOR UPDATE TO dz23_app USING ((tenant_id::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = pg_catalog.current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_issuer_accounts_migrator ON public.fiscal_issuer_accounts TO dz23_migrator USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.fiscal_issuer_accounts FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_issuer_accounts TO dz23_app;
GRANT UPDATE (status, attempts, next_attempt_at, last_error_code, account_id, first_key_envelope, notice_base_url, notice_attempted_at,
  notice_secret_envelope, production, production_checked_at, key_checked_at, next_check_at, production_tried_at, vault_version, waiting_alert_at, updated_at) ON TABLE public.fiscal_issuer_accounts TO dz23_app;

-- A fila do preparo. Cruza empresas, então são funções do dono, só para o agendador e só com ids e fuso: nunca nome, CNPJ, situação nem chave.
-- `enqueue` põe na fila toda empresa ativa que ainda não está nela; a espera conta daí.
CREATE FUNCTION dz23_private.fiscal_issuer_enqueue(p_now timestamp with time zone) RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $onauto_enqueue$
  INSERT INTO public.fiscal_issuer_accounts (tenant_id, company_id, slug, connection_id, next_attempt_at, created_at, updated_at)
  SELECT company.tenant_id::uuid, company.id, 'dz23-' || pg_catalog.replace(company.id::text, '-', ''), pg_catalog.gen_random_uuid(), p_now, p_now, p_now
    FROM public.companies AS company
   WHERE company.status = 'active' AND company.tenant_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
     AND NOT EXISTS (SELECT 1 FROM public.fiscal_issuer_accounts AS account WHERE account.company_id = company.id)
  ON CONFLICT DO NOTHING
$onauto_enqueue$;

-- Primeiro quem não tem emissor (nunca tentadas, da mais antiga para a mais nova; depois as que falharam, pela hora de tentar); depois as prontas cuja
-- chave precisa ser aberta com o cofre em uso; por último as prontas na hora da conferência, da mais atrasada para a mais recente. Limite NULL = todas.
CREATE FUNCTION dz23_private.fiscal_issuer_queue(p_now timestamp with time zone, p_vault text, p_force boolean, p_waiting integer, p_vaults integer, p_checks integer)
  RETURNS TABLE (tenant_id text, company_id text, timezone text, waiting boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $onauto_queue$
  WITH turn AS (
    SELECT company.tenant_id, company.id, company.timezone, account.attempts, account.next_attempt_at, account.created_at, account.next_check_at,
           CASE
             WHEN link.id IS NULL THEN CASE WHEN p_force OR account.next_attempt_at <= p_now THEN 1 END
             WHEN account.status <> 'pronto' THEN 2
             WHEN link.status <> 'connected' THEN NULL
             WHEN p_vault IS NOT NULL AND account.vault_version IS DISTINCT FROM p_vault THEN 2
             WHEN account.key_checked_at IS NOT NULL AND link.updated_at > account.key_checked_at THEN 3
             WHEN account.production_tried_at IS NULL AND EXISTS (SELECT 1 FROM public.company_establishments AS office
                    WHERE office.tenant_id = company.tenant_id AND office.company_id = company.id::text AND office.is_head_office AND office.active) THEN 3
             WHEN p_force OR account.next_check_at IS NULL OR account.next_check_at <= p_now THEN 4
           END AS part
      FROM public.companies AS company
      JOIN public.fiscal_issuer_accounts AS account ON account.company_id = company.id
      LEFT JOIN public.integration_connections AS link ON link.company_id = company.id AND link.provider_id = 'open_notas_br'
     WHERE company.status = 'active'
  ), ranked AS (
    SELECT turn.*, pg_catalog.row_number() OVER (PARTITION BY LEAST(turn.part, 3)
             ORDER BY turn.part, CASE WHEN turn.part = 1 THEN turn.attempts > 0 END, CASE WHEN turn.part = 1 THEN turn.next_attempt_at ELSE turn.next_check_at END NULLS FIRST,
                      turn.created_at, turn.id) AS place
      FROM turn WHERE turn.part IS NOT NULL
  )
  SELECT ranked.tenant_id, ranked.id::text, ranked.timezone, ranked.part = 1
    FROM ranked
   WHERE ranked.place <= COALESCE(CASE ranked.part WHEN 1 THEN p_waiting WHEN 2 THEN p_vaults ELSE p_checks END, 2147483647)
   ORDER BY LEAST(ranked.part, 3), ranked.place
$onauto_queue$;

-- Sem emissor há mais de 1 hora, seja qual for o motivo, e sem alerta na última hora.
CREATE FUNCTION dz23_private.fiscal_issuer_late(p_now timestamp with time zone, p_force boolean, p_limit integer)
  RETURNS TABLE (tenant_id text, company_id text, timezone text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $onauto_late$
  SELECT company.tenant_id, company.id::text, company.timezone
    FROM public.companies AS company
    JOIN public.fiscal_issuer_accounts AS account ON account.company_id = company.id
   WHERE company.status = 'active'
     AND CASE WHEN account.status = 'pronto' THEN account.updated_at ELSE account.created_at END <= p_now - interval '1 hour'
     AND (p_force OR account.waiting_alert_at IS NULL OR account.waiting_alert_at <= p_now - interval '1 hour')
     AND NOT EXISTS (SELECT 1 FROM public.integration_connections AS link WHERE link.company_id = company.id AND link.provider_id = 'open_notas_br')
   ORDER BY account.waiting_alert_at NULLS FIRST, account.created_at, company.id
   LIMIT p_limit
$onauto_late$;

DO $onauto_queue_grants$
DECLARE
  v_function text;
BEGIN
  FOREACH v_function IN ARRAY ARRAY['dz23_private.fiscal_issuer_enqueue(timestamp with time zone)',
      'dz23_private.fiscal_issuer_queue(timestamp with time zone, text, boolean, integer, integer, integer)',
      'dz23_private.fiscal_issuer_late(timestamp with time zone, boolean, integer)'] LOOP
    EXECUTE pg_catalog.format('ALTER FUNCTION %s OWNER TO dz23_migrator', v_function);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, dz23_app', v_function);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO dz23_scheduler', v_function);
    IF NOT pg_catalog.has_function_privilege('dz23_scheduler', v_function, 'EXECUTE') OR pg_catalog.has_function_privilege('dz23_app', v_function, 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F7_EMISSOR_AUTOMATICO_PRIVILEGE:%', v_function;
    END IF;
  END LOOP;
END
$onauto_queue_grants$;

DO $onauto_check$
DECLARE
  v_table oid := pg_catalog.to_regclass('public.fiscal_issuer_accounts');
  v_role text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_table AND c.relrowsecurity AND c.relforcerowsecurity)
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table) <> 4 THEN
    RAISE EXCEPTION 'DZ23_F7_EMISSOR_AUTOMATICO_RLS:%', 'fiscal_issuer_accounts';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, v_table, 'DELETE') OR pg_catalog.has_table_privilege(v_role, v_table, 'TRUNCATE')
       OR (v_role <> 'dz23_app' AND (pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT') OR pg_catalog.has_any_column_privilege(v_role, v_table, 'INSERT')
                                     OR pg_catalog.has_any_column_privilege(v_role, v_table, 'UPDATE'))) THEN
      RAISE EXCEPTION 'DZ23_F7_EMISSOR_AUTOMATICO_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  IF pg_catalog.has_column_privilege('dz23_app', v_table, 'slug', 'UPDATE') OR pg_catalog.has_column_privilege('dz23_app', v_table, 'connection_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F7_EMISSOR_AUTOMATICO_PRIVILEGE:%', 'identidade';
  END IF;
END
$onauto_check$;

SET LOCAL search_path TO DEFAULT;
