-- F2-C9: orçamento por link — aprovação online e envio por e-mail. Migração para a frente; roda na
-- transação do motor, como dz23_migrator. Só cria (2 tabelas, 2 funções, 1 gatilho e índices); não
-- altera tabela existente, não mexe em privilégio de tabela de outra tarefa e não apaga dado.
--
--   - quote_share_links: link público de um orçamento (sales_documents). O token (32 bytes aleatórios,
--     base64url) só existe na resposta de criação; aqui fica só o SHA-256 (token_hash, único). Expira na
--     validade do orçamento, no máximo 60 dias depois da criação (conferido pelo banco). Um link ativo
--     (não revogado) por documento: gerar de novo revoga o anterior. Guarda quando o cliente abriu
--     (viewed_at) e a decisão (aprovado|recusado), com o nome informado, o comentário e o IP só como
--     HMAC (decision_ip_hash). Decidido é final; revogado é final.
--   - quote_share_email_sends: registro de cada e-mail enviado pelo sistema com o link (limite de 20 por
--     hora por empresa, contado aqui). O destinatário fica só como hash (recipient_hash); a chave de envio
--     (idempotency_key) é única por empresa e por quem enviou (repetir não envia de novo).
--   - dz23_private.quote_share_link_scope(hash): a página pública não tem sessão nem empresa; esta função
--     (SECURITY DEFINER, dono dz23_migrator) devolve SÓ a empresa (tenant_id, company_id) do link ATIVO
--     (não revogado, não apagado, não vencido) com aquele hash. O resto (link, orçamento) é lido depois
--     pelo app dentro do escopo da empresa, pelo RLS normal. Hash fora do formato: nada.
--
-- Proteções:
--   1. RLS ligado e forçado nas 2 tabelas; políticas <tabela>_app_* pela empresa da transação e
--      <tabela>_migrator. Sem política _app_delete.
--   2. Privilégio mínimo: dz23_app sem DELETE nem TRUNCATE; no link, UPDATE só das colunas de
--      andamento (revogação, visualização, decisão); nos envios, nada de UPDATE.
--   3. Gatilho de guarda BEFORE UPDATE no link (vale até para o dono): chave imutável
--      (QUOTE_LINK_KEY_IMMUTABLE), revogação só uma vez (QUOTE_LINK_REVOKED_FINAL), primeira
--      visualização só uma vez (QUOTE_LINK_VIEW_FINAL) e decisão só uma vez (QUOTE_LINK_DECISION_FINAL);
--      updated_at carimbado pelo banco.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida em tabela nova; a FK para
-- sales_documents pede SHARE ROW EXCLUSIVE nela — com fila de bloqueio, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261202001900_f2_link_de_orcamento.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_quote_link_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_QUOTE_LINK_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.sales_documents') IS NULL
     OR pg_catalog.to_regnamespace('dz23_private') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_QUOTE_LINK_DEPENDENCY_MISSING'
      USING HINT = 'A migração 20261202000700_f2_documentos_de_venda precisa estar aplicada.';
  END IF;
END
$f2_quote_link_role$;

-- 1. Links públicos do orçamento.
CREATE TABLE public.quote_share_links (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    document_id uuid NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    viewed_at timestamp with time zone,
    decided_at timestamp with time zone,
    decision text,
    decision_name text,
    decision_comment text,
    decision_ip_hash text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT quote_share_links_pkey PRIMARY KEY (id),
    CONSTRAINT quote_share_links_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT quote_share_links_token_hash_key UNIQUE (token_hash),
    CONSTRAINT quote_share_links_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.sales_documents(tenant_id, company_id, id),
    CONSTRAINT quote_share_links_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT quote_share_links_token_hash_check CHECK ((token_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT quote_share_links_expiry_check CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '60 days'::interval)))),
    CONSTRAINT quote_share_links_decision_check CHECK (((decision IS NULL) OR (decision = ANY (ARRAY['aprovado'::text, 'recusado'::text])))),
    CONSTRAINT quote_share_links_decided_check CHECK ((((decided_at IS NULL) AND (decision IS NULL) AND (decision_name IS NULL) AND (decision_comment IS NULL) AND (decision_ip_hash IS NULL)) OR ((decided_at IS NOT NULL) AND (decision IS NOT NULL) AND (decision_name IS NOT NULL) AND ((pg_catalog.char_length(pg_catalog.btrim(decision_name)) >= 2) AND (pg_catalog.char_length(decision_name) <= 200)) AND ((decision_comment IS NULL) OR (pg_catalog.char_length(decision_comment) <= 1000)) AND ((decision_ip_hash IS NULL) OR (decision_ip_hash ~ '^[a-f0-9]{64}$'::text))))),
    CONSTRAINT quote_share_links_actor_check CHECK ((((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200)) AND ((pg_catalog.char_length(updated_by) >= 1) AND (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE UNIQUE INDEX uq_quote_share_links_active ON public.quote_share_links USING btree (tenant_id, company_id, document_id) WHERE ((revoked_at IS NULL) AND (deleted_at IS NULL));
CREATE INDEX idx_quote_share_links_document ON public.quote_share_links USING btree (tenant_id, company_id, document_id, created_at);

-- 2. E-mails enviados com o link.
CREATE TABLE public.quote_share_email_sends (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    document_id uuid NOT NULL,
    link_id uuid NOT NULL,
    recipient_hash text NOT NULL,
    recipient_masked text NOT NULL,
    provider text NOT NULL,
    provider_message_id text NOT NULL,
    idempotency_key text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT quote_share_email_sends_pkey PRIMARY KEY (id),
    CONSTRAINT quote_share_email_sends_idempotency_key UNIQUE (tenant_id, company_id, created_by, idempotency_key),
    CONSTRAINT quote_share_email_sends_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.sales_documents(tenant_id, company_id, id),
    CONSTRAINT quote_share_email_sends_link_fkey FOREIGN KEY (tenant_id, company_id, link_id) REFERENCES public.quote_share_links(tenant_id, company_id, id),
    CONSTRAINT quote_share_email_sends_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT quote_share_email_sends_recipient_check CHECK (((recipient_hash ~ '^[a-f0-9]{64}$'::text) AND (pg_catalog.char_length(recipient_masked) >= 3) AND (pg_catalog.char_length(recipient_masked) <= 260))),
    CONSTRAINT quote_share_email_sends_provider_check CHECK ((((pg_catalog.char_length(provider) >= 1) AND (pg_catalog.char_length(provider) <= 40)) AND ((pg_catalog.char_length(provider_message_id) >= 1) AND (pg_catalog.char_length(provider_message_id) <= 998)))),
    CONSTRAINT quote_share_email_sends_idempotency_key_check CHECK (((idempotency_key IS NULL) OR ((pg_catalog.char_length(idempotency_key) >= 8) AND (pg_catalog.char_length(idempotency_key) <= 200)))),
    CONSTRAINT quote_share_email_sends_actor_check CHECK ((((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200)) AND ((pg_catalog.char_length(updated_by) >= 1) AND (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE INDEX idx_quote_share_email_sends_hour ON public.quote_share_email_sends USING btree (tenant_id, company_id, created_at);
CREATE INDEX idx_quote_share_email_sends_document ON public.quote_share_email_sends USING btree (tenant_id, company_id, document_id);

-- 3. Guarda do link.
CREATE FUNCTION dz23_private.quote_share_link_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.document_id IS DISTINCT FROM OLD.document_id
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'QUOTE_LINK_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Documento, hash do token, validade e dados de criação de um link não mudam.';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'QUOTE_LINK_REVOKED_FINAL' USING ERRCODE = '42501',
      DETAIL = 'Link revogado continua revogado.';
  END IF;
  IF OLD.viewed_at IS NOT NULL AND NEW.viewed_at IS DISTINCT FROM OLD.viewed_at THEN
    RAISE EXCEPTION 'QUOTE_LINK_VIEW_FINAL' USING ERRCODE = '42501',
      DETAIL = 'A primeira visualização é gravada uma vez só.';
  END IF;
  IF OLD.decided_at IS NOT NULL
     AND (NEW.decided_at IS DISTINCT FROM OLD.decided_at
          OR NEW.decision IS DISTINCT FROM OLD.decision
          OR NEW.decision_name IS DISTINCT FROM OLD.decision_name
          OR NEW.decision_comment IS DISTINCT FROM OLD.decision_comment
          OR NEW.decision_ip_hash IS DISTINCT FROM OLD.decision_ip_hash) THEN
    RAISE EXCEPTION 'QUOTE_LINK_DECISION_FINAL' USING ERRCODE = '42501',
      DETAIL = 'A decisão do cliente pelo link é final.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.quote_share_link_guard() FROM PUBLIC;

CREATE TRIGGER trg_quote_share_links_guard BEFORE UPDATE ON public.quote_share_links FOR EACH ROW EXECUTE FUNCTION dz23_private.quote_share_link_guard();

-- 4. Resolução da empresa pelo hash do token (página pública, sem sessão).
CREATE FUNCTION dz23_private.quote_share_link_scope(p_token_hash text) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $resolve$
BEGIN
  IF p_token_hash IS NULL OR NOT (p_token_hash ~ '^[a-f0-9]{64}$') THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT l.tenant_id, l.company_id
      FROM public.quote_share_links l
     WHERE l.token_hash = p_token_hash
       AND l.revoked_at IS NULL
       AND l.deleted_at IS NULL
       AND l.expires_at > pg_catalog.now()
     LIMIT 1;
END;
$resolve$;
REVOKE ALL ON FUNCTION dz23_private.quote_share_link_scope(text) FROM PUBLIC;

-- 5. RLS por empresa.
ALTER TABLE public.quote_share_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quote_share_links FORCE ROW LEVEL SECURITY;
CREATE POLICY quote_share_links_app_select ON public.quote_share_links FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY quote_share_links_app_insert ON public.quote_share_links FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY quote_share_links_app_update ON public.quote_share_links FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY quote_share_links_migrator ON public.quote_share_links TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.quote_share_email_sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quote_share_email_sends FORCE ROW LEVEL SECURITY;
CREATE POLICY quote_share_email_sends_app_select ON public.quote_share_email_sends FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY quote_share_email_sends_app_insert ON public.quote_share_email_sends FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY quote_share_email_sends_migrator ON public.quote_share_email_sends TO dz23_migrator
  USING (true) WITH CHECK (true);

-- 6. Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE ao app) antes
-- do GRANT.
REVOKE ALL ON TABLE public.quote_share_links FROM PUBLIC;
REVOKE ALL ON TABLE public.quote_share_links FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.quote_share_email_sends FROM PUBLIC;
REVOKE ALL ON TABLE public.quote_share_email_sends FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.quote_share_links TO dz23_app;
GRANT UPDATE (revoked_at, viewed_at, decided_at, decision, decision_name, decision_comment, decision_ip_hash, updated_at, updated_by) ON TABLE public.quote_share_links TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.quote_share_email_sends TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.quote_share_link_scope(text) TO dz23_app;

-- Conferência final: RLS forçado, políticas exatas, privilégio efetivo, gatilho ligado e funções sem
-- PUBLIC (a de resolução só para o app). Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_quote_link_check$
DECLARE
  link_table text;
  expected_policies text[];
  runtime_role text;
  link_function regprocedure;
BEGIN
  FOREACH link_table IN ARRAY ARRAY['quote_share_links', 'quote_share_email_sends'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.oid = ('public.' || link_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_QUOTE_LINK_RLS_MISSING:%', link_table;
    END IF;
    expected_policies := ARRAY[link_table || '_app_select', link_table || '_app_insert', link_table || '_migrator']
      || CASE WHEN link_table = 'quote_share_links' THEN ARRAY[link_table || '_app_update'] ELSE ARRAY[]::text[] END;
    IF (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
      WHERE p.polrelid = ('public.' || link_table)::pg_catalog.regclass AND p.polname = ANY (expected_policies)
    ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = ('public.' || link_table)::pg_catalog.regclass AND NOT (p.polname = ANY (expected_policies))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_QUOTE_LINK_POLICY_MISSING:%', link_table;
    END IF;
    FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.' || link_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (link_table = 'quote_share_email_sends' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.' || link_table, 'UPDATE'))
         OR (runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.' || link_table, 'SELECT,INSERT,UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F2_QUOTE_LINK_PRIVILEGE:%:%', runtime_role, link_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || link_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || link_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F2_QUOTE_LINK_APP_ACCESS_MISSING:%', link_table;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.quote_share_links', 'decision', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.quote_share_links', 'token_hash', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.quote_share_links', 'expires_at', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.quote_share_links', 'document_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F2_QUOTE_LINK_PRIVILEGE:dz23_app:quote_share_links_columns';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
       AND t.tgrelid = 'public.quote_share_links'::pg_catalog.regclass AND t.tgname = 'trg_quote_share_links_guard'
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_QUOTE_LINK_TRIGGER_MISSING';
  END IF;

  FOREACH link_function IN ARRAY ARRAY[
    'dz23_private.quote_share_link_guard()',
    'dz23_private.quote_share_link_scope(text)'
  ]::pg_catalog.regprocedure[] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = link_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_QUOTE_LINK_FUNCTION_PUBLIC:%', link_function;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.quote_share_link_scope(text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_scheduler', 'dz23_private.quote_share_link_scope(text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_omnichannel_worker', 'dz23_private.quote_share_link_scope(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F2_QUOTE_LINK_FUNCTION_PUBLIC:quote_share_link_scope';
  END IF;
END
$f2_quote_link_check$;

SET LOCAL search_path TO DEFAULT;
