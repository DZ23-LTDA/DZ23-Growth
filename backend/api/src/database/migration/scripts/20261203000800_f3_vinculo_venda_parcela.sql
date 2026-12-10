-- F3-C1: vínculo venda ↔ PARCELA do razão. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Altera só public.sales_receivable_links (F2-C5) e a função de guarda dela; não apaga dado.
--
-- Na F2 a venda confirmada virava títulos `finance` em workspace_records, ligados por
-- sales_receivable_links.workspace_record_id. Na F3 o LedgerReceivablesAdapter
-- (backend/api/src/finance/ledger-receivables.adapter.ts) grava UM documento no razão (fin_documents,
-- origem `venda` ou `contrato`, origin_ref = id da venda) com as parcelas da venda (fin_installments) e
-- liga cada parcela da venda à parcela do razão por esta coluna nova.
--
--   1. fin_installment_id uuid NULL, com FK COMPOSTA (tenant_id, company_id, fin_installment_id) →
--      fin_installments(tenant_id, company_id, id): nunca parcela de outra empresa. Uma parcela do razão
--      só se liga a uma parcela de venda (índice único parcial).
--   2. workspace_record_id passa a aceitar nulo (vínculo novo não tem título JSON) e
--      CHECK (num_nonnulls(workspace_record_id, fin_installment_id) >= 1): todo vínculo aponta para algo.
--      Os vínculos antigos continuam válidos; a C3 preenche fin_installment_id com o id do registro antigo
--      (a parcela migrada herda o id), como dz23_migrator.
--   3. Guarda (BEFORE INSERT e BEFORE UPDATE OF fin_installment_id): o título JSON, quando informado,
--      continua conferido como na F2 (só no INSERT); a parcela, quando informada, é da mesma empresa e de
--      um documento A RECEBER de origem `venda` ou `contrato` cujo origin_ref é a própria venda.
--      SECURITY DEFINER (dono dz23_migrator, search_path fixo) para enxergar venda, título e parcela fora
--      do RLS — por isso compara a empresa explicitamente.
--   4. Privilégio do app inalterado: só SELECT e INSERT (o vínculo não muda nem sai pelo app).
-- Bloco final (falha fechada): coluna, FK, CHECK, índice, RLS, políticas, privilégios, gatilho, função
-- (dono, search_path, ACL sem PUBLIC/app) e dono de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: ALTER TABLE pede ACCESS EXCLUSIVE em sales_receivable_links e a FK pede SHARE ROW
-- EXCLUSIVE em fin_installments — com fila de bloqueio, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261203000800_f3_vinculo_venda_parcela.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3c1_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.sales_receivable_links') IS NULL OR pg_catalog.to_regclass('public.fin_installments') IS NULL
     OR pg_catalog.to_regclass('public.fin_documents') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_DEPENDENCY_MISSING'
      USING HINT = 'As migrações 20261202001100 (vínculos da venda) e 20261203000300 (títulos e razão) precisam estar aplicadas.';
  END IF;
END
$f3c1_role$;

-- 1. Coluna nova, título JSON opcional e "pelo menos um dos dois" -----------------------------------

ALTER TABLE public.sales_receivable_links ADD COLUMN fin_installment_id uuid;
ALTER TABLE public.sales_receivable_links ALTER COLUMN workspace_record_id DROP NOT NULL;
ALTER TABLE public.sales_receivable_links
  ADD CONSTRAINT sales_receivable_links_target_check CHECK (pg_catalog.num_nonnulls(workspace_record_id, fin_installment_id) >= 1);
ALTER TABLE public.sales_receivable_links
  ADD CONSTRAINT sales_receivable_links_installment_fkey FOREIGN KEY (tenant_id, company_id, fin_installment_id)
  REFERENCES public.fin_installments(tenant_id, company_id, id);

-- Uma parcela do razão liga só uma parcela de venda; serve também a busca do vínculo pela parcela
-- (Financeiro → "Venda nº").
CREATE UNIQUE INDEX sales_receivable_links_fin_installment_key ON public.sales_receivable_links USING btree (tenant_id, company_id, fin_installment_id)
  WHERE (fin_installment_id IS NOT NULL);

-- 2. Guarda: título JSON (F2, só no INSERT) e parcela do razão (F3) ----------------------------------

CREATE OR REPLACE FUNCTION dz23_private.sales_receivable_link_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM public.sales_documents d
        WHERE d.tenant_id = NEW.tenant_id
          AND d.company_id = NEW.company_id
          AND d.id = NEW.sale_id
          AND d.kind = 'venda') THEN
    RAISE EXCEPTION 'SALES_RECEIVABLE_LINK_INVALID' USING ERRCODE = '23514',
      DETAIL = 'O vínculo liga uma venda a um título a receber da mesma venda e empresa.';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.workspace_record_id IS NOT NULL AND NOT EXISTS (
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
  IF NEW.fin_installment_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.fin_installment_id IS DISTINCT FROM OLD.fin_installment_id)
     AND NOT EXISTS (
       SELECT 1 FROM public.fin_installments i
         JOIN public.fin_documents doc
           ON doc.tenant_id = i.tenant_id AND doc.company_id = i.company_id AND doc.id = i.document_id
        WHERE i.tenant_id = NEW.tenant_id
          AND i.company_id = NEW.company_id
          AND i.id = NEW.fin_installment_id
          AND doc.direction = 'receber'
          AND doc.origin = ANY (ARRAY['venda'::text, 'contrato'::text])
          AND doc.origin_ref = (NEW.sale_id)::text) THEN
    RAISE EXCEPTION 'SALES_RECEIVABLE_LINK_INVALID' USING ERRCODE = '23514',
      DETAIL = 'O vínculo liga uma venda a uma parcela a receber do razão (origem venda ou contrato) da mesma venda e empresa.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.sales_receivable_link_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.sales_receivable_link_guard() FROM PUBLIC;

DROP TRIGGER trg_sales_receivable_links_guard ON public.sales_receivable_links;
CREATE TRIGGER trg_sales_receivable_links_guard BEFORE INSERT OR UPDATE OF fin_installment_id ON public.sales_receivable_links
  FOR EACH ROW EXECUTE FUNCTION dz23_private.sales_receivable_link_guard();

-- 3. Privilégio mínimo (reafirmado: o ADD COLUMN não dá nada a ninguém, mas o bloco final confere) ----

REVOKE ALL ON TABLE public.sales_receivable_links FROM PUBLIC;
REVOKE ALL ON TABLE public.sales_receivable_links FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.sales_receivable_links TO dz23_app;

-- 4. Conferência final (falha fechada) --------------------------------------------------------------

DO $f3c1_check$
DECLARE
  v_policies text[] := ARRAY['sales_receivable_links_app_select', 'sales_receivable_links_app_insert', 'sales_receivable_links_migrator'];
  v_migrator oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_app');
  v_role text;
  v_name text;
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute AS a
        WHERE a.attrelid = 'public.sales_receivable_links'::pg_catalog.regclass AND a.attname = 'fin_installment_id'
          AND NOT a.attisdropped AND NOT a.attnotnull AND a.atttypid = 'uuid'::pg_catalog.regtype)
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute AS a
        WHERE a.attrelid = 'public.sales_receivable_links'::pg_catalog.regclass AND a.attname = 'workspace_record_id' AND a.attnotnull) THEN
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_COLUMN_MISSING';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                  WHERE c.conrelid = 'public.sales_receivable_links'::pg_catalog.regclass AND c.conname = 'sales_receivable_links_target_check'
                    AND c.contype = 'c' AND c.convalidated)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                     WHERE c.conrelid = 'public.sales_receivable_links'::pg_catalog.regclass AND c.conname = 'sales_receivable_links_installment_fkey'
                       AND c.contype = 'f' AND c.confrelid = 'public.fin_installments'::pg_catalog.regclass AND pg_catalog.cardinality(c.conkey) = 3) THEN
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_CONSTRAINT_MISSING';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index AS i
                  WHERE i.indexrelid = 'public.sales_receivable_links_fin_installment_key'::pg_catalog.regclass AND i.indisunique AND i.indpred IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_INDEX_MISSING';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.sales_receivable_links'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
       WHERE p.polrelid = 'public.sales_receivable_links'::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                 WHERE p.polrelid = 'public.sales_receivable_links'::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_POLICY_MISSING';
  END IF;

  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.sales_receivable_links', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(v_role, 'public.sales_receivable_links', 'UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_PRIVILEGE:%', v_role;
    END IF;
    IF v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.sales_receivable_links', 'SELECT,INSERT') THEN
      RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.sales_receivable_links', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.sales_receivable_links', 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_APP_ACCESS_MISSING';
  END IF;

  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_trigger AS t
        WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
          AND t.tgrelid = 'public.sales_receivable_links'::pg_catalog.regclass AND t.tgname = 'trg_sales_receivable_links_guard'
          AND (t.tgtype::integer & 4) <> 0 AND (t.tgtype::integer & 16) <> 0) THEN
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_TRIGGER_MISSING';
  END IF;

  -- Guarda: SECURITY DEFINER, dono dz23_migrator, search_path fixo, nada para PUBLIC nem para o app.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.sales_receivable_link_guard()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND p.prosecdef
          AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_FUNCTION_UNSAFE:dz23_private.sales_receivable_link_guard()';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.sales_receivable_link_guard()'::pg_catalog.regprocedure
          AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0 OR acl.grantee = v_app))) THEN
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_FUNCTION_PUBLIC:dz23_private.sales_receivable_link_guard()';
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
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3c1_check$;

SET LOCAL search_path TO DEFAULT;
