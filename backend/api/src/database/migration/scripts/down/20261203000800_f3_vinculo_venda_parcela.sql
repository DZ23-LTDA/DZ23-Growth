-- Desfaz a 20261203000800_f3_vinculo_venda_parcela.sql (F3-C1). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203000800_f3_vinculo_venda_parcela.sql  COMMIT;
-- Depois apague a linha 20261203000800_f3_vinculo_venda_parcela.sql de schema_migrations e volte o código
-- (backend/api/src/finance/ledger-receivables.adapter.ts, ledger-finance-refs.ts e a ligação no app.ts para
-- o SalesReceivablesAdapter da F2).
--
-- ATENÇÃO: vínculo que só aponta para a parcela do razão (sem título JSON) não cabe na tabela antiga.
-- Se existir algum, a reversão FALHA de propósito (DZ23_F3_VINCULO_VENDA_PARCELA_DOWN_HAS_LEDGER_LINKS) e
-- nada muda: as vendas confirmadas depois da C1 perderiam o vínculo com os títulos. Só rode antes de
-- qualquer venda confirmada pelo adaptador novo (ou depois de decidir, à mão, o que fazer com elas).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3c1_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales_receivable_links WHERE workspace_record_id IS NULL) THEN
    RAISE EXCEPTION 'DZ23_F3_VINCULO_VENDA_PARCELA_DOWN_HAS_LEDGER_LINKS'
      USING HINT = 'Há vínculos só com a parcela do razão; a tabela antiga exige o título JSON.';
  END IF;
END
$f3c1_down_role$;

DROP TRIGGER trg_sales_receivable_links_guard ON public.sales_receivable_links;
DROP INDEX public.sales_receivable_links_fin_installment_key;
ALTER TABLE public.sales_receivable_links DROP CONSTRAINT sales_receivable_links_installment_fkey;
ALTER TABLE public.sales_receivable_links DROP CONSTRAINT sales_receivable_links_target_check;
ALTER TABLE public.sales_receivable_links DROP COLUMN fin_installment_id;
ALTER TABLE public.sales_receivable_links ALTER COLUMN workspace_record_id SET NOT NULL;

-- A guarda volta a ser a da F2 (só o título JSON).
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
ALTER FUNCTION dz23_private.sales_receivable_link_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.sales_receivable_link_guard() FROM PUBLIC;
CREATE TRIGGER trg_sales_receivable_links_guard BEFORE INSERT ON public.sales_receivable_links FOR EACH ROW EXECUTE FUNCTION dz23_private.sales_receivable_link_guard();

SET LOCAL search_path TO DEFAULT;
