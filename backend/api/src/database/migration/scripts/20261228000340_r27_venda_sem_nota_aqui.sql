-- R27 (PEND-226): a venda que não vai ter nota pelo DZ23, porque a nota saiu por outro sistema ou porque a venda é dispensada de nota.
-- public.fiscal_sale_note_marks guarda quem marcou, quando e por quê, com o número ou a chave da nota quando a pessoa tem. Uma marcação
-- valendo por venda; desfazer preenche os campos undone_* da mesma linha, uma vez só, e a linha nunca se apaga: a tabela é o histórico.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não muda nenhuma tabela que já existe.
-- Reversão manual: scripts/down/20261228000340_r27_venda_sem_nota_aqui.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $r27p226_role$
DECLARE
  v_name text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_VENDA_SEM_NOTA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['sales_documents_scope_id_key', 'pos_sales_tenant_company_id_key'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = v_name AND contype = 'u') THEN
      RAISE EXCEPTION 'DZ23_R27_VENDA_SEM_NOTA_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
END
$r27p226_role$;

CREATE TABLE public.fiscal_sale_note_marks (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    sales_document_id uuid,
    pos_sale_id uuid,
    kind text NOT NULL,
    reason text NOT NULL,
    document_number text,
    access_key text,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    undone_by text,
    undone_at timestamp with time zone,
    undone_reason text,
    CONSTRAINT fiscal_sale_note_marks_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_sale_note_marks_sale_fkey FOREIGN KEY (tenant_id, company_id, sales_document_id) REFERENCES public.sales_documents(tenant_id, company_id, id),
    CONSTRAINT fiscal_sale_note_marks_pos_fkey FOREIGN KEY (tenant_id, company_id, pos_sale_id) REFERENCES public.pos_sales(tenant_id, company_id, id),
    CONSTRAINT fiscal_sale_note_marks_scope_check CHECK (char_length(tenant_id) BETWEEN 1 AND 200 AND char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fiscal_sale_note_marks_target_check CHECK ((sales_document_id IS NULL) <> (pos_sale_id IS NULL)),
    CONSTRAINT fiscal_sale_note_marks_kind_check CHECK (kind = ANY (ARRAY['outro_sistema'::text, 'dispensada'::text])),
    CONSTRAINT fiscal_sale_note_marks_note_check CHECK (kind = 'outro_sistema' OR (document_number IS NULL AND access_key IS NULL)),
    CONSTRAINT fiscal_sale_note_marks_text_check CHECK (char_length(btrim(reason)) BETWEEN 5 AND 500 AND char_length(created_by) BETWEEN 1 AND 200
        AND (document_number IS NULL OR char_length(btrim(document_number)) BETWEEN 1 AND 60) AND (access_key IS NULL OR access_key ~ '^[0-9A-Z]{44}$' OR access_key ~ '^[0-9]{50}$')),
    CONSTRAINT fiscal_sale_note_marks_undone_check CHECK ((undone_at IS NULL) = (undone_by IS NULL) AND (undone_at IS NULL) = (undone_reason IS NULL)
        AND (undone_by IS NULL OR char_length(undone_by) BETWEEN 1 AND 200) AND (undone_reason IS NULL OR char_length(btrim(undone_reason)) BETWEEN 5 AND 500))
);
CREATE UNIQUE INDEX fiscal_sale_note_marks_sale_live_key ON public.fiscal_sale_note_marks (tenant_id, company_id, sales_document_id) WHERE undone_at IS NULL AND sales_document_id IS NOT NULL;
CREATE UNIQUE INDEX fiscal_sale_note_marks_pos_live_key ON public.fiscal_sale_note_marks (tenant_id, company_id, pos_sale_id) WHERE undone_at IS NULL AND pos_sale_id IS NOT NULL;
CREATE INDEX fiscal_sale_note_marks_sale_idx ON public.fiscal_sale_note_marks (tenant_id, company_id, sales_document_id) WHERE sales_document_id IS NOT NULL;
CREATE INDEX fiscal_sale_note_marks_pos_idx ON public.fiscal_sale_note_marks (tenant_id, company_id, pos_sale_id) WHERE pos_sale_id IS NOT NULL;
COMMENT ON TABLE public.fiscal_sale_note_marks IS 'R27 (PEND-226): venda sem nota pelo DZ23 (nota por outro sistema ou dispensada), com quem marcou, o motivo e quem desfez.';

-- A linha só muda uma vez, para ser desfeita, e nunca se apaga.
CREATE FUNCTION dz23_private.fiscal_sale_note_mark_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_free constant text[] := ARRAY['undone_by', 'undone_at', 'undone_reason'];
BEGIN
  IF TG_OP = 'DELETE' OR OLD.undone_at IS NOT NULL OR NEW.undone_at IS NULL
     OR (pg_catalog.to_jsonb(NEW) - v_free) <> (pg_catalog.to_jsonb(OLD) - v_free) THEN
    RAISE EXCEPTION 'FISCAL_APPEND_ONLY' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_APPEND_ONLY';
  END IF;
  RETURN NEW;
END
$$;
ALTER FUNCTION dz23_private.fiscal_sale_note_mark_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fiscal_sale_note_mark_guard() FROM PUBLIC;
CREATE TRIGGER trg_fiscal_sale_note_marks_guard BEFORE DELETE OR UPDATE ON public.fiscal_sale_note_marks
    FOR EACH ROW EXECUTE FUNCTION dz23_private.fiscal_sale_note_mark_guard();

ALTER TABLE public.fiscal_sale_note_marks OWNER TO dz23_migrator;
ALTER TABLE public.fiscal_sale_note_marks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_sale_note_marks FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_sale_note_marks_app_select ON public.fiscal_sale_note_marks FOR SELECT TO dz23_app
  USING (tenant_id = current_setting('dz23.tenant_id'::text, true) AND company_id = current_setting('dz23.company_id'::text, true));
CREATE POLICY fiscal_sale_note_marks_app_insert ON public.fiscal_sale_note_marks FOR INSERT TO dz23_app
  WITH CHECK (tenant_id = current_setting('dz23.tenant_id'::text, true) AND company_id = current_setting('dz23.company_id'::text, true));
CREATE POLICY fiscal_sale_note_marks_app_update ON public.fiscal_sale_note_marks FOR UPDATE TO dz23_app
  USING (tenant_id = current_setting('dz23.tenant_id'::text, true) AND company_id = current_setting('dz23.company_id'::text, true))
  WITH CHECK (tenant_id = current_setting('dz23.tenant_id'::text, true) AND company_id = current_setting('dz23.company_id'::text, true));
CREATE POLICY fiscal_sale_note_marks_migrator ON public.fiscal_sale_note_marks TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.fiscal_sale_note_marks FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_sale_note_marks FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_sale_note_marks TO dz23_app;
GRANT UPDATE (undone_by, undone_at, undone_reason) ON TABLE public.fiscal_sale_note_marks TO dz23_app;

DO $r27p226_check$
DECLARE
  v_table constant pg_catalog.regclass := 'public.fiscal_sale_note_marks'::pg_catalog.regclass;
  v_role text;
  v_privilege text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = v_table AND relrowsecurity AND relforcerowsecurity)
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy WHERE polrelid = v_table) <> 4 THEN
    RAISE EXCEPTION 'DZ23_R27_VENDA_SEM_NOTA_CHECK:%', 'RLS';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege) IS DISTINCT FROM (v_role = 'dz23_app' AND v_privilege IN ('SELECT', 'INSERT')) THEN
        RAISE EXCEPTION 'DZ23_R27_VENDA_SEM_NOTA_CHECK:%', pg_catalog.format('privilégio %s de %s', v_privilege, v_role);
      END IF;
    END LOOP;
  END LOOP;
  IF pg_catalog.has_column_privilege('dz23_app', v_table, 'reason', 'UPDATE') OR NOT pg_catalog.has_column_privilege('dz23_app', v_table, 'undone_at', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_R27_VENDA_SEM_NOTA_CHECK:%', 'colunas';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = v_table AND tgname = 'trg_fiscal_sale_note_marks_guard' AND tgenabled = 'O'
                   AND tgfoid = 'dz23_private.fiscal_sale_note_mark_guard()'::pg_catalog.regprocedure) THEN
    RAISE EXCEPTION 'DZ23_R27_VENDA_SEM_NOTA_CHECK:%', 'gatilho';
  END IF;
END
$r27p226_check$;

SET LOCAL search_path TO DEFAULT;