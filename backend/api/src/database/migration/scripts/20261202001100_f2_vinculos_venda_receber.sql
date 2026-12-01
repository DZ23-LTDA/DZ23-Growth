-- F2-C5: vínculo venda ↔ conta a receber. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Não altera tabela existente nem apaga dado.
--
-- Na F2 a venda confirmada vira contas a receber no recurso `finance` de workspace_records (o que o
-- Financeiro já mostra), uma por parcela, pelo SalesReceivablesAdapter
-- (backend/api/src/finance/sales-receivables.adapter.ts), no mesmo padrão idempotente do
-- PosFinanceLedgerService (effect_key). Esta tabela guarda a ligação: venda, parcela, título e a
-- chave do efeito. A F3 troca o adaptador pelo razão financeiro sem tocar em vendas.
--
-- Proteções:
--   1. Uma linha por (empresa, venda, parcela) e por (empresa, efeito, parcela): efeito repetido ou
--      corrida não cria segunda parcela; um título só se liga a uma parcela (workspace_record_id único).
--   2. FK composta (tenant_id, company_id, sale_id) para sales_documents: nunca venda de outra empresa.
--      FK de workspace_record_id para workspace_records(id), e o gatilho de guarda confere que o título
--      é `finance`, da mesma empresa, da mesma venda (data.saleId) e de origem `venda`, e que o
--      documento é do tipo venda.
--   3. RLS ligado e forçado; políticas sales_receivable_links_app_select/insert pela empresa da
--      transação (sem escopo, nada) e sales_receivable_links_migrator.
--   4. Privilégio mínimo: o app só lê e insere. Vínculo não muda nem sai (cancelar a venda muda a
--      situação do título, não o vínculo). Os demais papéis de execução não alcançam a tabela.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida; com fila de bloqueio, falha
-- rápido em vez de parar a API.
--
-- Reversão manual: scripts/down/20261202001100_f2_vinculos_venda_receber.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_vinculos_receber_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_VINCULOS_RECEBER_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.sales_documents') IS NULL OR pg_catalog.to_regclass('public.workspace_records') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_VINCULOS_RECEBER_DEPENDENCY_MISSING'
      USING HINT = 'A migração 20261202000700_f2_documentos_de_venda (vendas) precisa estar aplicada.';
  END IF;
END
$f2_vinculos_receber_role$;

CREATE TABLE public.sales_receivable_links (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    sale_id uuid NOT NULL,
    installment integer NOT NULL,
    workspace_record_id uuid NOT NULL,
    effect_key text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT sales_receivable_links_pkey PRIMARY KEY (id),
    CONSTRAINT sales_receivable_links_sale_installment_key UNIQUE (tenant_id, company_id, sale_id, installment),
    CONSTRAINT sales_receivable_links_effect_installment_key UNIQUE (tenant_id, company_id, effect_key, installment),
    CONSTRAINT sales_receivable_links_record_key UNIQUE (workspace_record_id),
    CONSTRAINT sales_receivable_links_sale_fkey FOREIGN KEY (tenant_id, company_id, sale_id) REFERENCES public.sales_documents(tenant_id, company_id, id),
    CONSTRAINT sales_receivable_links_record_fkey FOREIGN KEY (workspace_record_id) REFERENCES public.workspace_records(id),
    CONSTRAINT sales_receivable_links_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT sales_receivable_links_installment_check CHECK (((installment >= 1) AND (installment <= 120))),
    CONSTRAINT sales_receivable_links_effect_key_check CHECK (((pg_catalog.char_length(effect_key) >= 8) AND (pg_catalog.char_length(effect_key) <= 200))),
    CONSTRAINT sales_receivable_links_actor_check CHECK ((((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

-- O único (tenant_id, company_id, sale_id, installment) já serve a leitura por venda; este serve a
-- busca do vínculo pelo título (Financeiro → "Venda nº").
CREATE INDEX idx_sales_receivable_links_record ON public.sales_receivable_links USING btree (tenant_id, company_id, workspace_record_id);

-- Guarda: o título ligado é `finance` da mesma empresa, desta venda e de origem `venda`; o documento
-- é uma venda. SECURITY DEFINER (dono: dz23_migrator) para enxergar o título e a venda mesmo fora do
-- RLS — por isso compara empresa explicitamente.
CREATE FUNCTION dz23_private.sales_receivable_link_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM public.sales_documents d
        WHERE d.tenant_id = NEW.tenant_id
          AND d.company_id = NEW.company_id
          AND d.id = NEW.sale_id
          AND d.kind = 'venda')
     OR NOT EXISTS (
       SELECT 1 FROM public.workspace_records r
        WHERE r.id = NEW.workspace_record_id
          AND r.tenant_id = NEW.tenant_id
          AND r.company_id = NEW.company_id
          AND r.resource = 'finance'
          AND r.deleted_at IS NULL
          AND (r.data ->> 'saleId') = (NEW.sale_id)::text
          AND (r.data ->> 'origin') = 'venda') THEN
    RAISE EXCEPTION 'SALES_RECEIVABLE_LINK_INVALID' USING ERRCODE = '23514',
      DETAIL = 'O vínculo liga uma venda a um título a receber (finance, origem venda) da mesma venda e empresa.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.sales_receivable_link_guard() FROM PUBLIC;

CREATE TRIGGER trg_sales_receivable_links_guard BEFORE INSERT ON public.sales_receivable_links FOR EACH ROW EXECUTE FUNCTION dz23_private.sales_receivable_link_guard();

ALTER TABLE public.sales_receivable_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_receivable_links FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_receivable_links_app_select ON public.sales_receivable_links FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_receivable_links_app_insert ON public.sales_receivable_links FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_receivable_links_migrator ON public.sales_receivable_links TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria UPDATE/DELETE ao app)
-- antes do GRANT.
REVOKE ALL ON TABLE public.sales_receivable_links FROM PUBLIC;
REVOKE ALL ON TABLE public.sales_receivable_links FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.sales_receivable_links TO dz23_app;

-- Conferência final: RLS forçado, políticas exatas, privilégio efetivo, gatilho ligado e função fora
-- do PUBLIC. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_vinculos_receber_check$
DECLARE
  expected_policies text[] := ARRAY['sales_receivable_links_app_select', 'sales_receivable_links_app_insert', 'sales_receivable_links_migrator'];
  runtime_role text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = pg_catalog.to_regclass('public.sales_receivable_links') AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_VINCULOS_RECEBER_RLS_MISSING';
  END IF;

  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
    WHERE p.polrelid = pg_catalog.to_regclass('public.sales_receivable_links') AND p.polname = ANY (expected_policies)
  ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    WHERE p.polrelid = pg_catalog.to_regclass('public.sales_receivable_links') AND NOT (p.polname = ANY (expected_policies))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_VINCULOS_RECEBER_POLICY_MISSING';
  END IF;

  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(runtime_role, 'public.sales_receivable_links', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'public.sales_receivable_links', 'UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'DZ23_F2_VINCULOS_RECEBER_PRIVILEGE:%', runtime_role;
    END IF;
    IF runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.sales_receivable_links', 'SELECT,INSERT') THEN
      RAISE EXCEPTION 'DZ23_F2_VINCULOS_RECEBER_PRIVILEGE:%', runtime_role;
    END IF;
  END LOOP;

  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.sales_receivable_links', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.sales_receivable_links', 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_F2_VINCULOS_RECEBER_APP_ACCESS_MISSING';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
       AND t.tgrelid = 'public.sales_receivable_links'::pg_catalog.regclass
       AND t.tgname = 'trg_sales_receivable_links_guard'
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_VINCULOS_RECEBER_TRIGGER_MISSING';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'dz23_private.sales_receivable_link_guard()'::pg_catalog.regprocedure
       AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_VINCULOS_RECEBER_FUNCTION_PUBLIC';
  END IF;
END
$f2_vinculos_receber_check$;

SET LOCAL search_path TO DEFAULT;
