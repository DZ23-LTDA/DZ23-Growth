-- F4-102: valor calculado pelo DZ23 × valor apurado pela autoridade (prefeitura ou SEFIN nacional). Migração para a frente, na transação do
-- motor, como dz23_migrator. Não altera dado, tabela nem função existente.
--
-- public.fiscal_authority_divergences: uma linha por nota e campo em que os dois valores são diferentes, em centavos. O app insere e lê; só
-- muda a conferência (quem e quando), uma vez, por GRANT de coluna e política. Nada aqui altera a nota, o título ou o cálculo.
--
-- Reversão manual: scripts/down/20261229000950_f4_valor_da_autoridade.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_valor_autoridade_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_VALOR_DA_AUTORIDADE_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$f4_valor_autoridade_role$;

CREATE TABLE public.fiscal_authority_divergences (
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    document_id uuid NOT NULL,
    field text NOT NULL,
    dz23_cents bigint NOT NULL,
    authority_cents bigint NOT NULL,
    detected_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    reviewed_at timestamp with time zone,
    reviewed_by text,
    CONSTRAINT fiscal_authority_divergences_pkey PRIMARY KEY (tenant_id, company_id, document_id, field),
    CONSTRAINT fiscal_authority_divergences_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_authority_divergences_field_check CHECK (field = ANY (ARRAY['vBC'::text, 'vISSQN'::text])),
    CONSTRAINT fiscal_authority_divergences_cents_check CHECK ((dz23_cents BETWEEN 0 AND 9007199254740991) AND (authority_cents BETWEEN 0 AND 9007199254740991) AND (dz23_cents <> authority_cents)),
    CONSTRAINT fiscal_authority_divergences_review_check CHECK (((reviewed_at IS NULL) = (reviewed_by IS NULL)) AND ((reviewed_by IS NULL) OR (pg_catalog.char_length(reviewed_by) BETWEEN 1 AND 200)))
);
COMMENT ON TABLE public.fiscal_authority_divergences IS
  'F4-102: diferença entre o valor calculado pelo DZ23 e o apurado pela autoridade na nota (centavos), e quem conferiu. Não altera a nota nem o financeiro.';
CREATE INDEX fiscal_authority_divergences_open_idx ON public.fiscal_authority_divergences USING btree (tenant_id, company_id, detected_at DESC) WHERE (reviewed_at IS NULL);

ALTER TABLE public.fiscal_authority_divergences OWNER TO dz23_migrator;
ALTER TABLE public.fiscal_authority_divergences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_authority_divergences FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_authority_divergences_app_select ON public.fiscal_authority_divergences FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_authority_divergences_app_insert ON public.fiscal_authority_divergences FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)) AND (reviewed_at IS NULL));
CREATE POLICY fiscal_authority_divergences_app_review ON public.fiscal_authority_divergences FOR UPDATE TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)) AND (reviewed_at IS NULL))
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)) AND (reviewed_at IS NOT NULL));
CREATE POLICY fiscal_authority_divergences_migrator ON public.fiscal_authority_divergences TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT.
REVOKE ALL ON TABLE public.fiscal_authority_divergences FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_authority_divergences FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_authority_divergences TO dz23_app;
GRANT UPDATE (reviewed_at, reviewed_by) ON TABLE public.fiscal_authority_divergences TO dz23_app;

DO $f4_valor_autoridade_check$
DECLARE
  v_role text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.fiscal_authority_divergences'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_VALOR_DA_AUTORIDADE_RLS_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fiscal_authority_divergences', 'UPDATE')
       OR pg_catalog.has_table_privilege(v_role, 'public.fiscal_authority_divergences', 'DELETE')
       OR pg_catalog.has_table_privilege(v_role, 'public.fiscal_authority_divergences', 'TRUNCATE')
       OR pg_catalog.has_table_privilege(v_role, 'public.fiscal_authority_divergences', 'REFERENCES')
       OR pg_catalog.has_table_privilege(v_role, 'public.fiscal_authority_divergences', 'TRIGGER')
       OR (v_role <> 'dz23_app' AND (pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_authority_divergences', 'SELECT')
       OR pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_authority_divergences', 'INSERT')
       OR pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_authority_divergences', 'UPDATE')
       OR pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_authority_divergences', 'REFERENCES'))) THEN
      RAISE EXCEPTION 'DZ23_F4_VALOR_DA_AUTORIDADE_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
END
$f4_valor_autoridade_check$;

SET LOCAL search_path TO DEFAULT;
