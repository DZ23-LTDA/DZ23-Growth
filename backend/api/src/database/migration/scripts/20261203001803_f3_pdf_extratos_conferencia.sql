-- F3-PDF (REQ-F3-012, Plano §18.17): rascunho do extrato bancário em PDF, conferido por uma pessoa antes de entrar no
-- extrato. Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 2 tabelas (o LOTE de um PDF lido
-- numa conta e as LINHAS extraídas), 2 funções de guarda com gatilhos e índices, e refaz UMA restrição de
-- fin_statement_imports (a origem passa a aceitar 'pdf'). Não apaga dado.
--
-- Proteções:
--   1. RLS ligado e FORÇADO nas 2 tabelas; políticas <tabela>_app_* pela empresa da transação (dz23.tenant_id /
--      dz23.company_id; sem escopo, nada) e <tabela>_migrator. Lote: sem DELETE para o app (fica como trilha: hash, rótulo,
--      números, quem conferiu). Linha: o app apaga só quando o lote FECHOU (importado ou descartado) — o texto do extrato
--      (nome de quem pagou/recebeu) não fica guardado em duplicidade depois da conferência.
--   2. FK COMPOSTAS: conta da mesma empresa; linha → lote DA MESMA CONTA (tenant_id, company_id, bank_account_id,
--      batch_id); lote → importação da MESMA CONTA (tenant_id, company_id, bank_account_id, import_id). Sem CASCADE.
--   3. Sem duplicar: um lote VIVO (não descartado) por (conta, SHA-256 do arquivo) — índice único parcial; descartado
--      libera o reenvio do mesmo arquivo. A importação usa a chave de repetição de sempre (fin_bank_transactions).
--   4. O PDF não é gravado: nenhuma coluna de conteúdo; só file_sha256 (64 hex) e file_label (rótulo sem dado pessoal,
--      como a guarda define para a classe 3).
--   5. Regras no banco (valem até para o dono): dinheiro em bigint centavos dentro do inteiro seguro do JavaScript; valor
--      da linha nulo (ilegível) ou diferente de zero; motivos de dúvida só da lista; linha a importar com data e valor;
--      estados extraido → conferido → importado, ou extraido → descartado (gatilho); lote nasce extraido; conteúdo do
--      lote (hash, rótulo, leiaute, saldos, contagens) não muda; linha só nasce e só muda com o lote extraido, e só
--      data, valor, descrição, decisão e "corrigida"; apagar linha só com o lote fechado (dz23_migrator sempre pode).
--   6. Privilégio mínimo: dz23_app com SELECT/INSERT nas duas, UPDATE só das colunas da conferência e DELETE só na linha.
--      Nada para PUBLIC nem para os outros papéis de execução.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL), a restrição de
-- origem e o dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER e a troca da restrição pegam trava rápida; com fila de bloqueio, falha
-- rápido em vez de parar a API. Reversão manual: scripts/down/20261203001803_f3_pdf_extratos_conferencia.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3pdf_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_statement_imports') IS NULL
     OR pg_catalog.to_regclass('public.fin_bank_accounts') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                     WHERE c.conrelid = 'public.fin_statement_imports'::pg_catalog.regclass AND c.conname = 'fin_statement_imports_account_id_key') THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_DEPENDENCY_MISSING:%', 'extratos (fin_statement_imports, 20261203000400) e contas bancárias (fin_bank_accounts)'
      USING HINT = 'As migrações até a 20261203001801 precisam estar aplicadas.';
  END IF;
END
$f3pdf_role$;

-- 1. A importação aceita a origem 'pdf' -------------------------------------------------------------------------------

ALTER TABLE public.fin_statement_imports DROP CONSTRAINT fin_statement_imports_source_check;
ALTER TABLE public.fin_statement_imports ADD CONSTRAINT fin_statement_imports_source_check CHECK (source = ANY (ARRAY['ofx'::text, 'csv'::text, 'open_finance'::text, 'pdf'::text]));

-- 2. Tabelas ---------------------------------------------------------------------------------------------------------

CREATE TABLE public.fin_statement_pdf_batches (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    bank_account_id uuid NOT NULL,
    status text DEFAULT 'extraido'::text NOT NULL,
    layout text NOT NULL,
    file_sha256 text NOT NULL,
    file_label text NOT NULL,
    page_count integer NOT NULL,
    period_from date,
    period_to date,
    opening_balance_cents bigint,
    closing_balance_cents bigint,
    total_lines integer NOT NULL,
    flagged_lines integer NOT NULL,
    skipped_zero_lines integer DEFAULT 0 NOT NULL,
    lines_sum_cents bigint NOT NULL,
    review_difference_cents bigint,
    difference_accepted boolean DEFAULT false NOT NULL,
    import_id uuid,
    imported_lines integer,
    excluded_lines integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    reviewed_at timestamp with time zone,
    reviewed_by text,
    concluded_at timestamp with time zone,
    concluded_by text,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT fin_statement_pdf_batches_pkey PRIMARY KEY (id),
    CONSTRAINT fin_statement_pdf_batches_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_statement_pdf_batches_account_id_key UNIQUE (tenant_id, company_id, bank_account_id, id),
    CONSTRAINT fin_statement_pdf_batches_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_statement_pdf_batches_import_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id, import_id) REFERENCES public.fin_statement_imports(tenant_id, company_id, bank_account_id, id),
    CONSTRAINT fin_statement_pdf_batches_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_statement_pdf_batches_status_check CHECK (status = ANY (ARRAY['extraido'::text, 'conferido'::text, 'importado'::text, 'descartado'::text])),
    CONSTRAINT fin_statement_pdf_batches_layout_check CHECK (layout = ANY (ARRAY['valor-cd'::text, 'credito-debito'::text, 'agrupado-por-dia'::text])),
    CONSTRAINT fin_statement_pdf_batches_sha_check CHECK (file_sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fin_statement_pdf_batches_label_check CHECK (pg_catalog.btrim(file_label) <> '' AND pg_catalog.char_length(file_label) <= 255),
    CONSTRAINT fin_statement_pdf_batches_pages_check CHECK (page_count BETWEEN 1 AND 30),
    CONSTRAINT fin_statement_pdf_batches_period_check CHECK ((period_from IS NULL) = (period_to IS NULL) AND (period_from IS NULL OR period_from <= period_to)),
    CONSTRAINT fin_statement_pdf_batches_money_check CHECK (
      (opening_balance_cents IS NULL OR opening_balance_cents BETWEEN (-9007199254740991) AND 9007199254740991)
      AND (closing_balance_cents IS NULL OR closing_balance_cents BETWEEN (-9007199254740991) AND 9007199254740991)
      AND lines_sum_cents BETWEEN (-9007199254740991) AND 9007199254740991
      AND (review_difference_cents IS NULL OR review_difference_cents BETWEEN (-9007199254740991) AND 9007199254740991)),
    CONSTRAINT fin_statement_pdf_batches_counts_check CHECK (
      total_lines BETWEEN 1 AND 5000 AND flagged_lines BETWEEN 0 AND total_lines AND skipped_zero_lines >= 0
      AND (imported_lines IS NULL OR imported_lines BETWEEN 1 AND total_lines)
      AND (excluded_lines IS NULL OR excluded_lines BETWEEN 0 AND total_lines)),
    CONSTRAINT fin_statement_pdf_batches_import_check CHECK ((status = 'importado'::text) = (import_id IS NOT NULL)
      AND (status = 'importado'::text) = (imported_lines IS NOT NULL AND excluded_lines IS NOT NULL)),
    CONSTRAINT fin_statement_pdf_batches_review_check CHECK ((status = ANY (ARRAY['conferido'::text, 'importado'::text])) = (reviewed_at IS NOT NULL AND reviewed_by IS NOT NULL)),
    CONSTRAINT fin_statement_pdf_batches_concluded_check CHECK ((status = ANY (ARRAY['importado'::text, 'descartado'::text])) = (concluded_at IS NOT NULL AND concluded_by IS NOT NULL)),
    CONSTRAINT fin_statement_pdf_batches_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(reviewed_by, '')) <= 200 AND pg_catalog.char_length(COALESCE(concluded_by, '')) <= 200)
);

CREATE TABLE public.fin_statement_pdf_lines (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    bank_account_id uuid NOT NULL,
    batch_id uuid NOT NULL,
    line_no integer NOT NULL,
    posted_on date,
    amount_cents bigint,
    description text NOT NULL,
    extracted_description text NOT NULL,
    document text,
    balance_after_cents bigint,
    reasons text[] DEFAULT '{}'::text[] NOT NULL,
    decision text DEFAULT 'pendente'::text NOT NULL,
    edited boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by text,
    CONSTRAINT fin_statement_pdf_lines_pkey PRIMARY KEY (id),
    CONSTRAINT fin_statement_pdf_lines_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_statement_pdf_lines_line_no_key UNIQUE (tenant_id, company_id, batch_id, line_no),
    CONSTRAINT fin_statement_pdf_lines_batch_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id, batch_id) REFERENCES public.fin_statement_pdf_batches(tenant_id, company_id, bank_account_id, id),
    CONSTRAINT fin_statement_pdf_lines_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_statement_pdf_lines_line_no_check CHECK (line_no BETWEEN 1 AND 5000),
    CONSTRAINT fin_statement_pdf_lines_amount_check CHECK (amount_cents IS NULL OR (amount_cents <> 0 AND amount_cents BETWEEN (-9007199254740991) AND 9007199254740991)),
    CONSTRAINT fin_statement_pdf_lines_balance_check CHECK (balance_after_cents IS NULL OR balance_after_cents BETWEEN (-9007199254740991) AND 9007199254740991),
    CONSTRAINT fin_statement_pdf_lines_text_check CHECK (pg_catalog.btrim(description) <> '' AND pg_catalog.char_length(description) <= 500
      AND pg_catalog.char_length(extracted_description) <= 500 AND pg_catalog.char_length(COALESCE(document, '')) <= 40),
    CONSTRAINT fin_statement_pdf_lines_reasons_check CHECK (pg_catalog.cardinality(reasons) <= 6
      AND reasons <@ ARRAY['sinal_incerto'::text, 'data_fora_do_periodo'::text, 'saldo_da_linha_nao_bate'::text, 'valor_ilegivel'::text, 'data_ilegivel'::text, 'sem_descricao'::text]),
    CONSTRAINT fin_statement_pdf_lines_decision_check CHECK (decision = ANY (ARRAY['pendente'::text, 'importar'::text, 'excluir'::text])
      AND (decision <> 'importar'::text OR (posted_on IS NOT NULL AND amount_cents IS NOT NULL))),
    CONSTRAINT fin_statement_pdf_lines_author_check CHECK (pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

CREATE UNIQUE INDEX fin_statement_pdf_batches_file_key ON public.fin_statement_pdf_batches USING btree (tenant_id, company_id, bank_account_id, file_sha256) WHERE (status <> 'descartado'::text);
CREATE INDEX fin_statement_pdf_batches_account_created_idx ON public.fin_statement_pdf_batches USING btree (tenant_id, company_id, bank_account_id, created_at DESC);
CREATE INDEX fin_statement_pdf_batches_open_expiry_idx ON public.fin_statement_pdf_batches USING btree (tenant_id, company_id, expires_at) WHERE (status = 'extraido'::text);
CREATE INDEX fin_statement_pdf_batches_import_idx ON public.fin_statement_pdf_batches USING btree (tenant_id, company_id, bank_account_id, import_id) WHERE (import_id IS NOT NULL);
CREATE INDEX fin_statement_pdf_lines_batch_idx ON public.fin_statement_pdf_lines USING btree (tenant_id, company_id, bank_account_id, batch_id);

-- 3. Guardas ---------------------------------------------------------------------------------------------------------

-- Lote: nasce extraido e vazio de conferência; o conteúdo lido nunca muda; só extraido → conferido → importado ou
-- extraido → descartado. SECURITY INVOKER: como dz23_app, só a empresa dele.
CREATE FUNCTION dz23_private.fin_statement_pdf_batch_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'extraido' OR NEW.import_id IS NOT NULL OR NEW.reviewed_at IS NOT NULL OR NEW.reviewed_by IS NOT NULL
       OR NEW.concluded_at IS NOT NULL OR NEW.concluded_by IS NOT NULL OR NEW.difference_accepted OR NEW.review_difference_cents IS NOT NULL
       OR NEW.imported_lines IS NOT NULL OR NEW.excluded_lines IS NOT NULL THEN
      RAISE EXCEPTION 'STATEMENT_PDF_BATCH_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_STATEMENT_PDF_BATCH_TRANSITION_INVALID',
        DETAIL = 'O lote do PDF nasce extraido, sem conferência.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id OR NEW.layout IS DISTINCT FROM OLD.layout OR NEW.file_sha256 IS DISTINCT FROM OLD.file_sha256
     OR NEW.file_label IS DISTINCT FROM OLD.file_label OR NEW.page_count IS DISTINCT FROM OLD.page_count OR NEW.period_from IS DISTINCT FROM OLD.period_from
     OR NEW.period_to IS DISTINCT FROM OLD.period_to OR NEW.opening_balance_cents IS DISTINCT FROM OLD.opening_balance_cents
     OR NEW.closing_balance_cents IS DISTINCT FROM OLD.closing_balance_cents OR NEW.total_lines IS DISTINCT FROM OLD.total_lines
     OR NEW.flagged_lines IS DISTINCT FROM OLD.flagged_lines OR NEW.skipped_zero_lines IS DISTINCT FROM OLD.skipped_zero_lines
     OR NEW.lines_sum_cents IS DISTINCT FROM OLD.lines_sum_cents OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'STATEMENT_PDF_BATCH_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_STATEMENT_PDF_BATCH_IMMUTABLE',
      DETAIL = 'O que foi lido do PDF não muda: só a conferência (estado, quem, quando, diferença aceita, importação).';
  END IF;
  IF NOT ((OLD.status = 'extraido' AND NEW.status = 'conferido' AND NEW.import_id IS NULL AND NEW.concluded_at IS NULL)
       OR (OLD.status = 'conferido' AND NEW.status = 'importado' AND NEW.import_id IS NOT NULL
           AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
           AND NEW.review_difference_cents IS NOT DISTINCT FROM OLD.review_difference_cents AND NEW.difference_accepted = OLD.difference_accepted)
       OR (OLD.status = 'extraido' AND NEW.status = 'descartado' AND NEW.import_id IS NULL AND NEW.reviewed_at IS NULL AND NOT NEW.difference_accepted)) THEN
    RAISE EXCEPTION 'STATEMENT_PDF_BATCH_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_STATEMENT_PDF_BATCH_TRANSITION_INVALID',
      DETAIL = 'Só extraido → conferido → importado, ou extraido → descartado.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_statement_pdf_batch_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_statement_pdf_batch_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_statement_pdf_batches_guard BEFORE INSERT OR UPDATE ON public.fin_statement_pdf_batches FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_statement_pdf_batch_guard();

-- Linha: nasce e muda só com o lote extraido (e só data, valor, descrição, decisão, "corrigida" e a autoria); apagar só
-- com o lote fechado. dz23_migrator sempre pode apagar (limpeza e LGPD). Lote que a transação não enxerga (outra
-- empresa) → a FK composta e o RLS recusam depois.
CREATE FUNCTION dz23_private.fin_statement_pdf_line_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_row public.fin_statement_pdf_lines%ROWTYPE;
  v_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_row := OLD;
  ELSE
    v_row := NEW;
  END IF;
  SELECT b.status INTO v_status
    FROM public.fin_statement_pdf_batches AS b
   WHERE b.tenant_id = v_row.tenant_id AND b.company_id = v_row.company_id AND b.bank_account_id = v_row.bank_account_id AND b.id = v_row.batch_id;
  IF TG_OP = 'DELETE' THEN
    IF v_status = ANY (ARRAY['extraido', 'conferido']) AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'STATEMENT_PDF_LINE_BATCH_OPEN' USING ERRCODE = '42501', HINT = 'DZ23_STATEMENT_PDF_LINE_BATCH_OPEN',
        DETAIL = 'A linha do rascunho só sai quando o lote foi importado ou descartado.';
    END IF;
    RETURN OLD;
  END IF;
  IF v_status IS NOT NULL AND v_status <> 'extraido' THEN
    RAISE EXCEPTION 'STATEMENT_PDF_LINE_BATCH_CLOSED' USING ERRCODE = '42501', HINT = 'DZ23_STATEMENT_PDF_LINE_BATCH_CLOSED',
      DETAIL = 'O lote do PDF já foi conferido ou descartado: as linhas não mudam mais.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.decision IS DISTINCT FROM 'pendente' OR NEW.edited OR NEW.updated_by IS NOT NULL THEN
      RAISE EXCEPTION 'STATEMENT_PDF_LINE_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_STATEMENT_PDF_LINE_INVALID',
        DETAIL = 'A linha nasce como foi lida: pendente e sem correção.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id OR NEW.batch_id IS DISTINCT FROM OLD.batch_id OR NEW.line_no IS DISTINCT FROM OLD.line_no
     OR NEW.extracted_description IS DISTINCT FROM OLD.extracted_description OR NEW.document IS DISTINCT FROM OLD.document
     OR NEW.balance_after_cents IS DISTINCT FROM OLD.balance_after_cents OR NEW.reasons IS DISTINCT FROM OLD.reasons
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'STATEMENT_PDF_LINE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_STATEMENT_PDF_LINE_IMMUTABLE',
      DETAIL = 'Da linha lida, a conferência muda só data, valor, descrição e a decisão.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_statement_pdf_line_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_statement_pdf_line_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_statement_pdf_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fin_statement_pdf_lines FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_statement_pdf_line_guard();

-- 4. RLS e privilégios -----------------------------------------------------------------------------------------------

ALTER TABLE public.fin_statement_pdf_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_statement_pdf_batches FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_statement_pdf_batches_app_select ON public.fin_statement_pdf_batches FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_statement_pdf_batches_app_insert ON public.fin_statement_pdf_batches FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_statement_pdf_batches_app_update ON public.fin_statement_pdf_batches FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_statement_pdf_batches_migrator ON public.fin_statement_pdf_batches TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_statement_pdf_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_statement_pdf_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_statement_pdf_lines_app_select ON public.fin_statement_pdf_lines FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_statement_pdf_lines_app_insert ON public.fin_statement_pdf_lines FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_statement_pdf_lines_app_update ON public.fin_statement_pdf_lines FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_statement_pdf_lines_app_delete ON public.fin_statement_pdf_lines FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_statement_pdf_lines_migrator ON public.fin_statement_pdf_lines TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE/TRUNCATE ao app) antes do GRANT.
REVOKE ALL ON TABLE public.fin_statement_pdf_batches FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_statement_pdf_batches FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_statement_pdf_lines FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_statement_pdf_lines FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_statement_pdf_batches TO dz23_app;
GRANT UPDATE (status, review_difference_cents, difference_accepted, import_id, imported_lines, excluded_lines, reviewed_at, reviewed_by, concluded_at, concluded_by)
  ON TABLE public.fin_statement_pdf_batches TO dz23_app;
GRANT SELECT, INSERT, DELETE ON TABLE public.fin_statement_pdf_lines TO dz23_app;
GRANT UPDATE (posted_on, amount_cents, description, decision, edited, updated_at, updated_by) ON TABLE public.fin_statement_pdf_lines TO dz23_app;

COMMENT ON TABLE public.fin_statement_pdf_batches IS
  'F3-PDF: extrato em PDF lido numa conta (rascunho). Sem o arquivo: só SHA-256 e rótulo. extraido → conferido → importado, ou extraido → descartado.';
COMMENT ON TABLE public.fin_statement_pdf_lines IS
  'F3-PDF: linhas lidas do PDF, conferidas por uma pessoa antes de entrar em fin_bank_transactions; apagadas quando o lote fecha.';

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. -----------------------------------------------
DO $f3pdf_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_policies text[];
  v_role text;
  v_column text;
  v_allowed text[];
  v_function text;
  v_name text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fin_statement_pdf_batches', 'fin_statement_pdf_lines'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_PDF_RLS_MISSING:%', v_table;
    END IF;
    v_policies := CASE v_table
      WHEN 'fin_statement_pdf_batches' THEN ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_app_update', v_table || '_migrator']
      ELSE ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_app_update', v_table || '_app_delete', v_table || '_migrator'] END;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F3_PDF_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND (pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE')
                                       OR pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE'))) THEN
        RAISE EXCEPTION 'DZ23_F3_PDF_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F3_PDF_APP_ACCESS_MISSING:%', v_table;
    END IF;
    v_allowed := CASE v_table
      WHEN 'fin_statement_pdf_batches' THEN ARRAY['status', 'review_difference_cents', 'difference_accepted', 'import_id', 'imported_lines', 'excluded_lines',
                                                   'reviewed_at', 'reviewed_by', 'concluded_at', 'concluded_by']
      ELSE ARRAY['posted_on', 'amount_cents', 'description', 'decision', 'edited', 'updated_at', 'updated_by'] END;
    SELECT a.attname INTO v_column
      FROM pg_catalog.pg_attribute AS a
     WHERE a.attrelid = ('public.' || v_table)::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND NOT (a.attname = ANY (v_allowed))
       AND pg_catalog.has_column_privilege('dz23_app', 'public.' || v_table, a.attname, 'UPDATE')
     LIMIT 1;
    IF v_column IS NOT NULL THEN
      RAISE EXCEPTION 'DZ23_F3_PDF_PRIVILEGE:dz23_app:%.%', v_table, v_column;
    END IF;
  END LOOP;

  -- O app nunca apaga lote; apaga linha (só de lote fechado, pelo gatilho).
  IF pg_catalog.has_table_privilege('dz23_app', 'public.fin_statement_pdf_batches', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_PRIVILEGE:dz23_app:fin_statement_pdf_batches.delete';
  END IF;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fin_statement_pdf_lines', 'DELETE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_statement_pdf_batches', 'status', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_statement_pdf_lines', 'decision', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_APP_ACCESS_MISSING:conferencia';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND ((t.tgrelid = 'public.fin_statement_pdf_batches'::pg_catalog.regclass AND t.tgname = 'trg_fin_statement_pdf_batches_guard')
           OR (t.tgrelid = 'public.fin_statement_pdf_lines'::pg_catalog.regclass AND t.tgname = 'trg_fin_statement_pdf_lines_guard'))) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_TRIGGER_MISSING';
  END IF;

  -- Funções de guarda: dono dz23_migrator, search_path fixo, SECURITY INVOKER e nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.fin_statement_pdf_batch_guard()', 'dz23_private.fin_statement_pdf_line_guard()'] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F3_PDF_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure
            AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F3_PDF_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                  WHERE c.conrelid = 'public.fin_statement_imports'::pg_catalog.regclass AND c.conname = 'fin_statement_imports_source_check'
                    AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%''pdf''::text%') THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_SOURCE_CHECK_MISSING';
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
    RAISE EXCEPTION 'DZ23_F3_PDF_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3pdf_check$;

SET LOCAL search_path TO DEFAULT;
