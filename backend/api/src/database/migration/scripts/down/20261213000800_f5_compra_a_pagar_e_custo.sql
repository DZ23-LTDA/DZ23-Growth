-- Desfaz a 20261213000800_f5_compra_a_pagar_e_custo.sql (F5-C4). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261213000800_f5_compra_a_pagar_e_custo.sql  COMMIT;
-- Depois apague a linha 20261213000800_f5_compra_a_pagar_e_custo.sql de schema_migrations e volte o código
-- (backend/api/src/purchases/payables, plugins/purchases-payables.ts, o fragmento route-inventory/f5-compra-a-pagar.ts, a
-- origem 'compra' em backend/shared/src/finance.ts e as linhas de junção).
--
-- Recusa fora de transação explícita (DZ23_F5_COMPRA_A_PAGAR_DOWN_NOT_IN_TRANSACTION), antes de mudar qualquer coisa.
-- Recusa se houver título de origem 'compra', alerta de custo ou último custo de compra gravado no catálogo
-- (DZ23_F5_COMPRA_A_PAGAR_DOWN_HAS_ROWS): sem a origem, o CHECK e o índice, a conta a pagar do recebimento perderia a regra
-- de uma conta por recebimento; o último custo se perderia sem aviso.
-- Sem dado: apaga a tabela de alertas, as 3 funções de gatilho e os gatilhos do catálogo, as colunas do último custo (item e
-- variação), o índice único e o CHECK da compra, e volta fin_documents_origin_check à lista da 20261210001370 (sem 'compra').

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Padrão do FIX-F5-O2/FIX-F5-O3 (M2): marca a transação; a guarda e TODAS as mudanças estão no MESMO bloco DO (se a guarda
-- recusa, nada mais roda — em transação explícita, com `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit). A
-- guarda confere o papel ANTES da transação.
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5c4_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000800_f5_compra_a_pagar_e_custo.sql  depois  COMMIT;';
  END IF;

-- O migrador tem as políticas <tabela>_migrator (USING true): a contagem vê todas as empresas.
DECLARE
  v_rows bigint;
BEGIN
  SELECT (SELECT pg_catalog.count(*) FROM public.fin_documents AS document WHERE document.origin = 'compra')
       + (SELECT pg_catalog.count(*) FROM public.purchase_cost_alerts)
       + (SELECT pg_catalog.count(*) FROM public.catalog_items AS item WHERE item.last_purchase_receipt_id IS NOT NULL)
       + (SELECT pg_catalog.count(*) FROM public.catalog_item_variants AS variant WHERE variant.last_purchase_receipt_id IS NOT NULL)
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há conta a pagar de origem compra, alerta de custo ou último custo de compra gravado; o down apagaria a regra de uma conta por recebimento e o último custo. Exporte e trate antes.';
  END IF;
END;

DROP TABLE IF EXISTS public.purchase_cost_alerts;
DROP FUNCTION IF EXISTS dz23_private.purchase_cost_alert_append_only();
DROP FUNCTION IF EXISTS dz23_private.purchase_cost_alert_guard();
DROP TRIGGER IF EXISTS trg_catalog_items_last_purchase_guard ON public.catalog_items;
DROP TRIGGER IF EXISTS trg_catalog_item_variants_last_purchase_guard ON public.catalog_item_variants;
DROP FUNCTION IF EXISTS dz23_private.catalog_last_purchase_guard();
ALTER TABLE public.catalog_items DROP CONSTRAINT IF EXISTS catalog_items_last_purchase_check;
ALTER TABLE public.catalog_items DROP COLUMN IF EXISTS last_purchase_cost_cents;
ALTER TABLE public.catalog_items DROP COLUMN IF EXISTS last_purchase_at;
ALTER TABLE public.catalog_items DROP COLUMN IF EXISTS last_purchase_receipt_id;
ALTER TABLE public.catalog_item_variants DROP CONSTRAINT IF EXISTS catalog_item_variants_last_purchase_check;
ALTER TABLE public.catalog_item_variants DROP COLUMN IF EXISTS last_purchase_cost_cents;
ALTER TABLE public.catalog_item_variants DROP COLUMN IF EXISTS last_purchase_at;
ALTER TABLE public.catalog_item_variants DROP COLUMN IF EXISTS last_purchase_receipt_id;
DROP INDEX IF EXISTS public.fin_documents_purchase_receipt_payable_key;
ALTER TABLE public.fin_documents DROP CONSTRAINT IF EXISTS fin_documents_purchase_ref_check;
ALTER TABLE public.fin_documents DROP CONSTRAINT IF EXISTS fin_documents_origin_check;
ALTER TABLE public.fin_documents
  ADD CONSTRAINT fin_documents_origin_check CHECK (origin = ANY (ARRAY['manual'::text, 'venda'::text, 'contrato'::text, 'pdv'::text, 'comissao'::text, 'conciliacao'::text, 'dda'::text, 'importacao'::text, 'migracao'::text, 'renegociacao'::text, 'recorrencia'::text, 'agente'::text, 'cobranca'::text, 'nota_fiscal'::text, 'nota_recebida'::text]));
END
$f5c4_down$;

SET LOCAL search_path TO DEFAULT;
