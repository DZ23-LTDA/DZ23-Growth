-- F3-D1: extratos bancários — importações (arquivo OFX/CSV ou lote do Open Finance) e lançamentos do
-- extrato, sem duplicar. Migração para a frente; roda na transação do motor, como dz23_migrator. Só
-- cria (2 tabelas, 1 função de guarda, gatilho e índices); não altera tabela existente nem apaga dado.
--
-- Proteções:
--   1. RLS ligado e forçado nas 2 tabelas; políticas <tabela>_app_* pela empresa da transação
--      (dz23.tenant_id/dz23.company_id; sem escopo, nada) e <tabela>_migrator. Sem política nem
--      privilégio de DELETE para o app: linha de extrato é evidência da conciliação.
--   2. FK COMPOSTAS: a conta (tenant_id, company_id, bank_account_id) é da mesma empresa; o lançamento
--      aponta para a importação DA MESMA CONTA (tenant_id, company_id, bank_account_id, import_id), então
--      não dá para pendurar linha de uma conta na importação de outra. UNIQUE (tenant_id, company_id, id)
--      em cada tabela para as FKs das tarefas seguintes (conciliação D4, Open Finance D3, LGPD H1).
--   3. Sem duplicar: UNIQUE (tenant_id, company_id, bank_account_id, file_sha256) na importação (o mesmo
--      arquivo na mesma conta é a mesma importação) e UNIQUE (tenant_id, company_id, bank_account_id,
--      dedupe_key) no lançamento (FITID+valor, hash da linha com a ordem, ou id do provedor). O serviço
--      também usa ids por HKDF; o UNIQUE vale sob concorrência.
--   4. Privilégio mínimo: dz23_app com SELECT e INSERT; UPDATE só em fin_bank_transactions (status,
--      updated_at, updated_by). Nada para PUBLIC nem para os outros papéis de execução.
--   5. Regras no banco (valem até para o dono): dinheiro em bigint centavos dentro do inteiro seguro do
--      JavaScript; lançamento de valor zero recusado; origem obrigatória (importação ou conexão);
--      contagens da importação fecham (novas + repetidas = total); período em ordem; gatilho de guarda:
--      lançamento nasce 'pendente'; no UPDATE só mudam status e autoria da mudança (dz23_migrator pode
--      também apagar descrição/contraparte para a LGPD, H1); search_text e updated_at pelo banco.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilho, função (dono, search_path, ACL)
-- e dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida; com fila de bloqueio, falha rápido
-- em vez de parar a API. Reversão manual: scripts/down/20261203000400_f3_extratos.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3d1_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_EXTRATOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.search_normalize(text)') IS NULL
     OR pg_catalog.to_regclass('public.fin_bank_accounts') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_EXTRATOS_DEPENDENCY_MISSING:%', 'busca (search_normalize) e contas bancárias (fin_bank_accounts)'
      USING HINT = 'As migrações até a 20261203000200 precisam estar aplicadas.';
  END IF;
END
$f3d1_role$;

-- 1. Tabelas -----------------------------------------------------------------------------------------

CREATE TABLE public.fin_statement_imports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    bank_account_id uuid NOT NULL,
    source text NOT NULL,
    file_name text,
    file_sha256 text,
    period_from date NOT NULL,
    period_to date NOT NULL,
    total_lines integer NOT NULL,
    new_lines integer NOT NULL,
    duplicate_lines integer NOT NULL,
    statement_balance_cents bigint,
    statement_balance_on date,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fin_statement_imports_pkey PRIMARY KEY (id),
    CONSTRAINT fin_statement_imports_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_statement_imports_account_id_key UNIQUE (tenant_id, company_id, bank_account_id, id),
    CONSTRAINT fin_statement_imports_file_key UNIQUE (tenant_id, company_id, bank_account_id, file_sha256),
    CONSTRAINT fin_statement_imports_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_statement_imports_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_statement_imports_source_check CHECK (source = ANY (ARRAY['ofx'::text, 'csv'::text, 'open_finance'::text])),
    CONSTRAINT fin_statement_imports_file_check CHECK ((source = 'open_finance'::text) OR (file_sha256 IS NOT NULL AND file_name IS NOT NULL)),
    CONSTRAINT fin_statement_imports_sha_check CHECK ((file_sha256 IS NULL) OR (file_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT fin_statement_imports_file_name_check CHECK ((file_name IS NULL) OR (pg_catalog.btrim(file_name) <> '' AND pg_catalog.char_length(file_name) <= 255)),
    CONSTRAINT fin_statement_imports_period_check CHECK (period_from <= period_to),
    CONSTRAINT fin_statement_imports_counts_check CHECK (total_lines BETWEEN 0 AND 100000 AND new_lines >= 0 AND duplicate_lines >= 0 AND (new_lines + duplicate_lines) = total_lines),
    CONSTRAINT fin_statement_imports_balance_check CHECK ((statement_balance_cents IS NULL) OR (statement_balance_cents BETWEEN (-9007199254740991) AND 9007199254740991)),
    CONSTRAINT fin_statement_imports_balance_date_check CHECK ((statement_balance_cents IS NULL) = (statement_balance_on IS NULL)),
    CONSTRAINT fin_statement_imports_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.fin_bank_transactions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    bank_account_id uuid NOT NULL,
    import_id uuid,
    connection_id uuid,
    posted_on date NOT NULL,
    amount_cents bigint NOT NULL,
    description text NOT NULL,
    counterparty_name text,
    counterparty_document text,
    fitid text,
    check_number text,
    provider_tx_id text,
    dedupe_key text NOT NULL,
    balance_after_cents bigint,
    status text DEFAULT 'pendente'::text NOT NULL,
    retention_until date,
    search_text text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_bank_transactions_pkey PRIMARY KEY (id),
    CONSTRAINT fin_bank_transactions_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_bank_transactions_dedupe_key UNIQUE (tenant_id, company_id, bank_account_id, dedupe_key),
    CONSTRAINT fin_bank_transactions_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_bank_transactions_import_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id, import_id) REFERENCES public.fin_statement_imports(tenant_id, company_id, bank_account_id, id),
    CONSTRAINT fin_bank_transactions_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_bank_transactions_amount_check CHECK (amount_cents <> 0 AND amount_cents BETWEEN (-9007199254740991) AND 9007199254740991),
    CONSTRAINT fin_bank_transactions_balance_check CHECK ((balance_after_cents IS NULL) OR (balance_after_cents BETWEEN (-9007199254740991) AND 9007199254740991)),
    CONSTRAINT fin_bank_transactions_status_check CHECK (status = ANY (ARRAY['pendente'::text, 'conciliada'::text, 'ignorada'::text])),
    CONSTRAINT fin_bank_transactions_origin_check CHECK ((import_id IS NOT NULL) OR (connection_id IS NOT NULL)),
    CONSTRAINT fin_bank_transactions_provider_check CHECK ((connection_id IS NULL) = (provider_tx_id IS NULL)),
    CONSTRAINT fin_bank_transactions_dedupe_check CHECK (dedupe_key ~ '^(fitid|hash|provider):'::text AND pg_catalog.char_length(dedupe_key) <= 300),
    CONSTRAINT fin_bank_transactions_description_check CHECK (pg_catalog.btrim(description) <> '' AND pg_catalog.char_length(description) <= 500),
    CONSTRAINT fin_bank_transactions_text_length_check CHECK (
      pg_catalog.char_length(COALESCE(counterparty_name, '')) <= 200
      AND pg_catalog.char_length(COALESCE(counterparty_document, '')) <= 40
      AND pg_catalog.char_length(COALESCE(fitid, '')) <= 255
      AND pg_catalog.char_length(COALESCE(check_number, '')) <= 40
      AND pg_catalog.char_length(COALESCE(provider_tx_id, '')) <= 255),
    CONSTRAINT fin_bank_transactions_provider_tx_check CHECK ((provider_tx_id IS NULL) OR (pg_catalog.btrim(provider_tx_id) <> '')),
    CONSTRAINT fin_bank_transactions_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE INDEX fin_statement_imports_account_created_idx ON public.fin_statement_imports USING btree (tenant_id, company_id, bank_account_id, created_at DESC);
CREATE INDEX fin_bank_transactions_account_posted_idx ON public.fin_bank_transactions USING btree (tenant_id, company_id, bank_account_id, posted_on DESC);
CREATE INDEX fin_bank_transactions_pending_idx ON public.fin_bank_transactions USING btree (tenant_id, company_id, bank_account_id, posted_on) WHERE (status = 'pendente'::text);
CREATE INDEX fin_bank_transactions_import_idx ON public.fin_bank_transactions USING btree (tenant_id, company_id, bank_account_id, import_id) WHERE (import_id IS NOT NULL);
CREATE INDEX fin_bank_transactions_scope_posted_idx ON public.fin_bank_transactions USING btree (tenant_id, company_id, posted_on DESC);

-- 2. Guarda do lançamento ------------------------------------------------------------------------------

-- Nasce pendente; no UPDATE só mudam status e a autoria da mudança. dz23_migrator (função da LGPD na
-- H1) pode também apagar descrição e contraparte. SECURITY INVOKER: como dz23_app, só a empresa dele.
CREATE FUNCTION dz23_private.fin_bank_transaction_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pendente' THEN
      RAISE EXCEPTION 'BANK_TRANSACTION_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_BANK_TRANSACTION_STATUS_INVALID',
        DETAIL = 'Lançamento do extrato nasce pendente; a conciliação muda depois.';
    END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id
       OR NEW.import_id IS DISTINCT FROM OLD.import_id
       OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
       OR NEW.posted_on IS DISTINCT FROM OLD.posted_on
       OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
       OR NEW.fitid IS DISTINCT FROM OLD.fitid
       OR NEW.check_number IS DISTINCT FROM OLD.check_number
       OR NEW.provider_tx_id IS DISTINCT FROM OLD.provider_tx_id
       OR NEW.dedupe_key IS DISTINCT FROM OLD.dedupe_key
       OR NEW.balance_after_cents IS DISTINCT FROM OLD.balance_after_cents
       OR NEW.retention_until IS DISTINCT FROM OLD.retention_until
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR ((NEW.description IS DISTINCT FROM OLD.description
            OR NEW.counterparty_name IS DISTINCT FROM OLD.counterparty_name
            OR NEW.counterparty_document IS DISTINCT FROM OLD.counterparty_document)
           AND CURRENT_USER <> 'dz23_migrator') THEN
      RAISE EXCEPTION 'BANK_TRANSACTION_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_BANK_TRANSACTION_IMMUTABLE',
        DETAIL = 'Lançamento do extrato não muda: só a situação (pendente, conciliada, ignorada).';
    END IF;
    NEW.updated_at := pg_catalog.now();
  END IF;
  NEW.search_text := dz23_private.search_normalize(pg_catalog.concat_ws(' ', NEW.description, NEW.counterparty_name));
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_bank_transaction_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_bank_transaction_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_bank_transactions_guard BEFORE INSERT OR UPDATE ON public.fin_bank_transactions FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_bank_transaction_guard();

-- 3. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.fin_statement_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_statement_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_statement_imports_app_select ON public.fin_statement_imports FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_statement_imports_app_insert ON public.fin_statement_imports FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_statement_imports_migrator ON public.fin_statement_imports TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_bank_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_bank_transactions FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_bank_transactions_app_select ON public.fin_bank_transactions FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_bank_transactions_app_insert ON public.fin_bank_transactions FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_bank_transactions_app_update ON public.fin_bank_transactions FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_bank_transactions_migrator ON public.fin_bank_transactions TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE/TRUNCATE ao app)
-- antes do GRANT.
REVOKE ALL ON TABLE public.fin_statement_imports FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_statement_imports FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_bank_transactions FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_bank_transactions FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_statement_imports TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_bank_transactions TO dz23_app;
GRANT UPDATE (status, updated_at, updated_by) ON TABLE public.fin_bank_transactions TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3d1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_policies text[];
  v_role text;
  v_column text;
  v_name text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fin_statement_imports', 'fin_bank_transactions'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_EXTRATOS_RLS_MISSING:%', v_table;
    END IF;
    v_policies := CASE v_table
      WHEN 'fin_statement_imports' THEN ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_migrator']
      ELSE ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_app_update', v_table || '_migrator'] END;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F3_EXTRATOS_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F3_EXTRATOS_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F3_EXTRATOS_APP_ACCESS_MISSING:%', v_table;
    END IF;
  END LOOP;

  -- Importação: o app nunca muda nada. Lançamento: só status e a autoria da mudança.
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.fin_statement_imports', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_EXTRATOS_PRIVILEGE:dz23_app:fin_statement_imports.update';
  END IF;
  SELECT a.attname INTO v_column
    FROM pg_catalog.pg_attribute AS a
   WHERE a.attrelid = 'public.fin_bank_transactions'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
     AND a.attname NOT IN ('status', 'updated_at', 'updated_by')
     AND pg_catalog.has_column_privilege('dz23_app', 'public.fin_bank_transactions', a.attname, 'UPDATE')
   LIMIT 1;
  IF v_column IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_EXTRATOS_PRIVILEGE:dz23_app:fin_bank_transactions.%', v_column;
  END IF;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_bank_transactions', 'status', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_EXTRATOS_APP_ACCESS_MISSING:fin_bank_transactions.status';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
                    AND t.tgrelid = 'public.fin_bank_transactions'::pg_catalog.regclass AND t.tgname = 'trg_fin_bank_transactions_guard') THEN
    RAISE EXCEPTION 'DZ23_F3_EXTRATOS_TRIGGER_MISSING';
  END IF;

  -- Função de guarda: dono dz23_migrator, search_path fixo, SECURITY INVOKER e nada para PUBLIC.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.fin_bank_transaction_guard()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
          AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F3_EXTRATOS_FUNCTION_UNSAFE:dz23_private.fin_bank_transaction_guard()';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.fin_bank_transaction_guard()'::pg_catalog.regprocedure
          AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
    RAISE EXCEPTION 'DZ23_F3_EXTRATOS_FUNCTION_PUBLIC:dz23_private.fin_bank_transaction_guard()';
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
    RAISE EXCEPTION 'DZ23_F3_EXTRATOS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3d1_check$;

SET LOCAL search_path TO DEFAULT;
