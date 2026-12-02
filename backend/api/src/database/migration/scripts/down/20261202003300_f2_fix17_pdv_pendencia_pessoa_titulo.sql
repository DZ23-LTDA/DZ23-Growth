-- Desfaz a 20261202003300_f2_fix17_pdv_pendencia_pessoa_titulo.sql (F2-FIX17). NÃO é aplicado pelo motor
-- (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202003300_f2_fix17_pdv_pendencia_pessoa_titulo.sql  COMMIT;
-- Depois apague a linha 20261202003300_f2_fix17_pdv_pendencia_pessoa_titulo.sql de schema_migrations.
--
-- Volta: a pendência do PDV com a FK só por id (linha da empresa A pode apontar para venda da B) e o RLS
-- só por tenant/empresa (sem unidade); o guarda da exclusão de pessoa volta a não contar título do
-- Financeiro (a API, com o código da FIX17, continua contando). Nenhum dado é alterado.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_fix17_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX17_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_fix17_down$;

-- Políticas da pendência: de volta às da 20261202003000 (tenant/empresa).
DROP POLICY pos_sale_sales_sync_app_select ON public.pos_sale_sales_sync;
DROP POLICY pos_sale_sales_sync_app_insert ON public.pos_sale_sales_sync;
DROP POLICY pos_sale_sales_sync_app_update ON public.pos_sale_sales_sync;
CREATE POLICY pos_sale_sales_sync_app_select ON public.pos_sale_sales_sync FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY pos_sale_sales_sync_app_insert ON public.pos_sale_sales_sync FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY pos_sale_sales_sync_app_update ON public.pos_sale_sales_sync FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));

-- FK de volta a só id; a unicidade composta de pos_sales sai.
ALTER TABLE public.pos_sale_sales_sync DROP CONSTRAINT pos_sale_sales_sync_sale_fkey;
ALTER TABLE public.pos_sale_sales_sync
  ADD CONSTRAINT pos_sale_sales_sync_sale_fkey FOREIGN KEY (sale_id) REFERENCES public.pos_sales(id);
ALTER TABLE public.pos_sales DROP CONSTRAINT pos_sales_tenant_company_id_key;

-- Guarda da pessoa: o corpo da 20261202003100 (venda, contrato e oportunidade).
CREATE OR REPLACE FUNCTION dz23_private.party_delete_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $party_delete$
BEGIN
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = OLD.tenant_id AND p.company_id = OLD.company_id AND p.id = OLD.id
     FOR UPDATE;
  PERFORM 1 FROM public.sales_documents d
    WHERE d.tenant_id = OLD.tenant_id AND d.company_id = OLD.company_id AND d.party_id = OLD.id AND d.deleted_at IS NULL
  UNION ALL
  SELECT 1 FROM public.sales_contracts c
    WHERE c.tenant_id = OLD.tenant_id AND c.company_id = OLD.company_id AND c.party_id = OLD.id AND c.deleted_at IS NULL
  UNION ALL
  SELECT 1 FROM public.crm_opportunities o
    WHERE o.tenant_id = OLD.tenant_id AND o.company_id = OLD.company_id AND o.party_id = OLD.id AND o.deleted_at IS NULL
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '23503',
      MESSAGE = 'PARTY_IN_USE',
      DETAIL = 'A pessoa tem venda, contrato ou oportunidade: inative em vez de excluir.';
  END IF;
  RETURN NEW;
END;
$party_delete$;
REVOKE ALL ON FUNCTION dz23_private.party_delete_guard() FROM PUBLIC;
ALTER FUNCTION dz23_private.party_delete_guard() OWNER TO dz23_migrator;

SET LOCAL search_path TO DEFAULT;
